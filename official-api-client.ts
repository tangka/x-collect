import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { assertXCooldown, recordXRateLimit } from "./x-round-traffic";

export interface ApiUser { id: string; username: string; name: string; profile_image_url?: string }
export interface ApiMedia {
  media_key: string; type: "photo" | "video" | "animated_gif"; url?: string;
  preview_image_url?: string; variants?: { bit_rate?: number; content_type: string; url: string }[];
}
export interface ApiTweet {
  id: string; author_id: string; created_at: string; text: string; lang?: string;
  note_tweet?: { text: string; entities?: ApiTweet["entities"] };
  entities?: { urls?: { start: number; end: number; url: string; expanded_url?: string }[] };
  attachments?: { media_keys?: string[] };
  referenced_tweets?: { type: "replied_to" | "quoted" | "retweeted"; id: string }[];
  public_metrics?: { impression_count?: number; reply_count?: number; retweet_count?: number; like_count?: number };
  withheld?: unknown;
}
interface ApiResponse {
  data?: ApiTweet[] | ApiUser;
  includes?: { tweets?: ApiTweet[]; users?: ApiUser[]; media?: ApiMedia[] };
  errors?: { resource_id?: string; value?: string; title?: string; type?: string; parameter?: string }[];
  meta?: { next_token?: string; result_count?: number };
}
export class OfficialApiError extends Error {
  constructor(readonly status: "budget_exhausted" | "auth_required" | "partial", readonly reason: string) {
    super(`X official API: ${reason}`);
  }
}
const TWEET_FIELDS = "author_id,created_at,lang,public_metrics,referenced_tweets,attachments,entities,note_tweet,withheld";
const fields = () => new URLSearchParams({ "tweet.fields": TWEET_FIELDS,
  expansions: "author_id,attachments.media_keys,referenced_tweets.id,referenced_tweets.id.author_id",
  "user.fields": "name,username,profile_image_url", "media.fields": "type,url,preview_image_url,variants" });
const idValid = (id: unknown): id is string => typeof id === "string" && /^\d{1,25}$/.test(id);

function privateFile(file: string): string {
  if (!path.isAbsolute(file)) throw new Error("API private path must be absolute");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.()
      || stat.size > 128 * 1024) throw new Error("API private file permissions invalid");
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}
function writeCache(file: string, value: unknown): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  try { fs.writeFileSync(temp, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" }); fs.renameSync(temp, file); }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}

export class OfficialApiClient {
  readonly tweets = new Map<string, ApiTweet>();
  readonly users = new Map<string, ApiUser>();
  readonly media = new Map<string, ApiMedia>();
  readonly unavailable = new Set<string>();
  private readonly token: string;
  private readonly cacheFile: string;
  constructor() {
    const credentials = privateFile(process.env.X_API_CREDENTIALS_FILE || "");
    const tokens = [...credentials.matchAll(/^X_API_BEARER_TOKEN=([A-Za-z0-9_%+\/=.-]+)\s*$/gm)];
    if (tokens.length !== 1 || tokens[0][1].length < 40) throw new Error("API credential missing or malformed");
    this.token = tokens[0][1];
    const directory = process.env.X_API_STATE_DIRECTORY || "";
    if (!path.isAbsolute(directory)) throw new Error("API state directory must be absolute");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700
      || stat.uid !== process.getuid?.()) throw new Error("API state directory permissions invalid");
    this.cacheFile = path.join(directory, "user-cache.json");
  }
  private traffic(value: Record<string, unknown>): void {
    const file = process.env.X_TRAFFIC_FILE;
    if (!file || !path.isAbsolute(file)) throw new Error("API traffic path missing");
    const fd = fs.openSync(file, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY
      | fs.constants.O_NOFOLLOW, 0o600);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.()) throw new Error("unsafe API traffic file");
      fs.writeSync(fd, JSON.stringify({ at: new Date().toISOString(), resource: "api", provider: "official-api", ...value }) + "\n");
    } finally { fs.closeSync(fd); }
  }
  private request(route: string, params: URLSearchParams, operation: string): ApiResponse {
    assertXCooldown();
    const deadline = Date.parse(process.env.X_ROUND_END_AT || "");
    if (!Number.isFinite(deadline) || Date.now() >= deadline - 5000) throw new OfficialApiError("partial", "round_deadline");
    const url = new URL(route, "https://api.x.com"); url.search = params.toString();
    this.traffic({ event: "request", operation });
    // Credential stays on stdin, never in command arguments, console or receipts.
    const result = spawnSync("curl", ["-q", "--silent", "--show-error", "--include", "--retry", "0",
      "--proto", "=https", "--max-time", "30", "--connect-timeout", "10", "--config", "-", url.href],
    { input: `header = "Authorization: Bearer ${this.token}"\n`, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
      timeout: Math.min(35_000, deadline - Date.now()) });
    let body = result.stdout || "", status = 0;
    let headers: Record<string, string> = {};
    while (/^HTTP\//.test(body)) {
      const boundary = body.search(/\r?\n\r?\n/);
      if (boundary < 0) break;
      const block = body.slice(0, boundary);
      status = Number(block.match(/^HTTP\/\S+\s+(\d{3})/)?.[1]); headers = {};
      for (const line of block.split(/\r?\n/).slice(1)) {
        const match = /^([^:]+):\s*(.*)$/.exec(line); if (match) headers[match[1].toLowerCase()] = match[2];
      }
      body = body.slice(boundary).replace(/^\r?\n\r?\n/, "");
    }
    this.traffic({ event: "response", operation, status, transportOk: result.status === 0 });
    if (status === 429) throw recordXRateLimit(headers);
    if (status === 402) throw new OfficialApiError("budget_exhausted", "credits_depleted");
    if (status === 401 || status === 403) throw new OfficialApiError("auth_required", "access_denied");
    if (result.status !== 0 || status < 200 || status >= 300) throw new OfficialApiError("partial", `request_failed_${status}`);
    let response: ApiResponse;
    try { response = JSON.parse(body); } catch { throw new OfficialApiError("partial", "invalid_json"); }
    if (!response || typeof response !== "object") throw new OfficialApiError("partial", "invalid_response");
    const posts = Array.isArray(response.data) ? response.data : [];
    for (const post of [...posts, ...(response.includes?.tweets || [])]) {
      if (!idValid(post.id)) throw new OfficialApiError("partial", "invalid_post_id");
      this.tweets.set(post.id, post);
    }
    for (const user of response.includes?.users || []) this.users.set(user.id, user);
    for (const media of response.includes?.media || []) this.media.set(media.media_key, media);
    for (const error of response.errors || []) {
      const id = error.resource_id || error.value;
      if (idValid(id) && /resource-not-found|not-authorized-for-resource/.test(error.type || "")) this.unavailable.add(id);
    }
    this.traffic({ event: "resources", operation, posts: posts.length,
      includedPosts: response.includes?.tweets?.length || 0, users: (response.includes?.users?.length || 0)
        + (!Array.isArray(response.data) && response.data?.id ? 1 : 0), media: response.includes?.media?.length || 0 });
    return response;
  }
  userId(handle: string): string {
    let cache: Record<string, ApiUser> = {};
    if (fs.existsSync(this.cacheFile)) {
      try { cache = JSON.parse(privateFile(this.cacheFile)); }
      catch { throw new Error("API user cache invalid; not reinitializing"); }
      if (!cache || typeof cache !== "object" || Array.isArray(cache)) throw new Error("API user cache invalid");
    }
    const cached = cache[handle];
    if (cached && idValid(cached.id) && cached.username.toLowerCase() === handle) {
      this.users.set(cached.id, cached); return cached.id;
    }
    const result = this.request(`/2/users/by/username/${handle}`, new URLSearchParams({ "user.fields": "name,username,profile_image_url" }), "user_lookup");
    const user = result.data;
    if (!user || Array.isArray(user) || !idValid(user.id) || user.username?.toLowerCase() !== handle) {
      throw new OfficialApiError("partial", "user_identity_mismatch");
    }
    cache[handle] = user; writeCache(this.cacheFile, cache); this.users.set(user.id, user); return user.id;
  }
  timeline(handle: string, replies: boolean, since: string): ApiTweet[] {
    const user = this.userId(handle), posts = new Map<string, ApiTweet>();
    const params = fields(); params.set("max_results", "100");
    if (!idValid(since) || since === "0") throw new Error("API requires existing source watermark");
    params.set("since_id", since); if (!replies) params.set("exclude", "replies");
    const tokens = new Set<string>();
    for (let page = 0; page < 20; page++) {
      const response = this.request(`/2/users/${user}/tweets`, params, "timeline");
      if (response.data && !Array.isArray(response.data)) throw new OfficialApiError("partial", "invalid_timeline_data");
      if (!Number.isSafeInteger(response.meta?.result_count) || response.meta!.result_count !== (response.data?.length || 0)) {
        throw new OfficialApiError("partial", "invalid_timeline_coverage");
      }
      const references = new Set((response.data || []).flatMap(tweet=>tweet.referenced_tweets?.map(ref=>ref.id) || []));
      if (response.errors?.some(error=>{
        const id = error.resource_id || error.value || "";
        return !references.has(id) || !this.unavailable.has(id);
      })) throw new OfficialApiError("partial", "timeline_partial_errors");
      for (const tweet of response.data || []) {
        if (tweet.author_id !== user || BigInt(tweet.id) <= BigInt(since)) throw new OfficialApiError("partial", "timeline_identity_or_cursor_mismatch");
        posts.set(tweet.id, tweet);
      }
      const token = response.meta?.next_token;
      if (!token) return [...posts.values()];
      if (tokens.has(token)) throw new OfficialApiError("partial", "repeated_pagination_token");
      tokens.add(token); params.set("pagination_token", token);
    }
    throw new OfficialApiError("partial", "pagination_limit");
  }
  lookup(ids: string[]): void {
    const unique = [...new Set(ids)];
    if (unique.some(id => !idValid(id))) throw new Error("invalid requested API post id");
    for (let start = 0; start < unique.length; start += 100) {
      const batch = unique.slice(start, start + 100), params = fields(); params.set("ids", batch.join(","));
      const response = this.request("/2/tweets", params, "post_lookup");
      if (response.errors?.some(error => !this.unavailable.has(error.resource_id || error.value || ""))) {
        throw new OfficialApiError("partial", "post_lookup_partial_errors");
      }
      if (batch.some(id => !this.tweets.has(id) && !this.unavailable.has(id))) throw new OfficialApiError("partial", "missing_lookup_result");
    }
  }
}
