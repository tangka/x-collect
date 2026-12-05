import * as fs from "node:fs";
import * as path from "node:path";

export interface TimelineTweet { id: string; url: string; }
export interface MonitorSeen {
  [username: string]: string | Record<string, string> | Record<string, string[]> | undefined;
  _initializedBefore?: Record<string, string>;
  _pending?: Record<string, string[]>;
}

export const MONITOR_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const X_EPOCH_MS = 1288834974657n;
const validId = (value: unknown): value is string => typeof value === "string" && /^\d+$/.test(value);

export function accountWatermark(seen: MonitorSeen, username: string): string {
  const value = seen[username];
  return validId(value) ? value : "0";
}

export function advanceWatermark(current: string, succeededId: string): string {
  return BigInt(succeededId) > BigInt(current) ? succeededId : current;
}

export function initializeAccount(seen: MonitorSeen, username: string, tweets: TimelineTweet[]): string {
  const latest = tweets.reduce((id, tweet) => advanceWatermark(id, tweet.id), accountWatermark(seen, username));
  seen[username] = latest;
  seen._initializedBefore = { ...seen._initializedBefore, [username]: latest };
  rememberPendingTweets(seen, username, []);
  return latest;
}

export function accountCandidates(tweets: TimelineTweet[], seen: MonitorSeen, username: string): TimelineTweet[] {
  const pending = (seen._pending?.[username] || []).filter(validId).map(id => ({
    id, url: `https://x.com/${username}/status/${id}`,
  }));
  return [...new Map([...pending, ...tweets].map(tweet => [tweet.id, tweet])).values()];
}

export function rememberPendingTweets(seen: MonitorSeen, username: string, tweets: TimelineTweet[]): void {
  seen._pending = { ...seen._pending, [username]: tweets.map(tweet => tweet.id) };
}

export function completePendingTweet(seen: MonitorSeen, username: string, id: string): void {
  if (seen._pending?.[username]) {
    seen._pending[username] = seen._pending[username].filter(pendingId => pendingId !== id);
  }
}

export function selectUncollectedTweets(
  tweets: TimelineTweet[], seen: MonitorSeen, username: string,
  completedIds: ReadonlySet<string>, nowMs = Date.now(),
): TimelineTweet[] {
  const watermark = accountWatermark(seen, username);
  // A first run is still an initialization, never an implicit history import.
  if (watermark === "0") return [];
  const floor = seen._initializedBefore?.[username];
  const pending = new Set(seen._pending?.[username] || []);
  return accountCandidates(tweets, seen, username).filter(tweet => {
    if (!validId(tweet.id) || completedIds.has(tweet.id)) return false;
    if (validId(floor) && BigInt(tweet.id) <= BigInt(floor)) return false;
    if (pending.has(tweet.id) || BigInt(tweet.id) > BigInt(watermark)) return true;
    const createdAt = Number((BigInt(tweet.id) >> 22n) + X_EPOCH_MS);
    // Recover recently omitted posts even after a later post advanced the watermark.
    return createdAt >= nowMs - MONITOR_LOOKBACK_MS && createdAt <= nowMs;
  }).sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
}

interface SavedPost {
  collection?: { status?: unknown };
  tweet_id?: unknown;
  url?: unknown;
  is_retweet?: unknown;
  created_at?: unknown;
  text_en?: unknown;
  text_zh?: unknown;
  source_lang?: unknown;
  translation?: { status?: unknown };
}

function isCompletedPost(post: SavedPost, id: string): boolean {
  if (post.collection && post.collection.status !== "complete") return false;
  if (post.tweet_id !== id || typeof post.created_at !== "string"
    || !Number.isFinite(Date.parse(post.created_at))) return false;
  if (!Array.isArray(post.text_en) || !Array.isArray(post.text_zh)) return false;
  const status = post.translation?.status;
  if (status === "pending") return false;
  if (status === "complete" || status === "not_required") return true;
  // Old collector output predates the translation status field.
  return !status && (post.text_zh.some((text: unknown) => typeof text === "string" && text.trim())
    || /^zh(?:-|$)/i.test(String(post.source_lang || "")));
}

export function readCompletedPostIds(library: string, candidateIds: readonly string[], aliases?: ReadonlyMap<string,string>): Set<string> {
  const requested = new Map<string,string[]>();
  for (const id of candidateIds) {
    const materialId = aliases?.get(id) || id;
    requested.set(materialId,[...(requested.get(materialId) || []),id]);
  }
  const completed = new Set<string>();
  const candidates = new Set(candidateIds);
  const unmatched: { folder: string; id: string }[] = [];
  function recordCompleted(post: SavedPost, id: string): void {
    if (!isCompletedPost(post, id)) return;
    for (const sourceId of requested.get(id) || []) completed.add(sourceId);
    // Browser collection unwraps a repost into its original ID and folder, but
    // retains the requested source URL. Mentions and quoted URLs are not evidence.
    if (post.is_retweet !== true || typeof post.url !== "string") return;
    const sourceId = post.url.match(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[a-z0-9_]{1,15}\/status\/(\d+)(?:[/?#]|$)/i)?.[1];
    if (sourceId && candidates.has(sourceId)) completed.add(sourceId);
  }
  function scan(directory: string, nested = false): void {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const folder = path.join(directory, entry.name);
      if (!nested && (entry.name === "_older" || /^\d{4}-\d{2}-\d{2}$/.test(entry.name))) {
        scan(folder, true);
        continue;
      }
      const id = entry.name.match(/_(\d+)$/)?.[1];
      if (!id) continue;
      if (!requested.has(id)) {
        unmatched.push({ folder, id });
        continue;
      }
      try {
        const post = JSON.parse(fs.readFileSync(path.join(folder, "post.json"), "utf8"));
        recordCompleted(post, id);
      } catch { /* Missing, partial or invalid output must remain retryable. */ }
    }
  }
  scan(library);
  // Only inspect other material IDs if direct IDs or API aliases left work.
  for (const { folder, id } of unmatched) {
    if (completed.size === candidates.size) break;
    try {
      const post: SavedPost = JSON.parse(fs.readFileSync(path.join(folder, "post.json"), "utf8"));
      recordCompleted(post, id);
    } catch { /* Unverified repost identities remain pending. */ }
  }
  return completed;
}
