import { ApiMedia, ApiTweet, ApiUser, OfficialApiError } from "./official-api-client";
import { type ApiSource } from "./official-api-post";
import { requestApi } from "./api-transport";
import { recordXRateLimit } from "./x-round-traffic";

interface Profile { id: string; screen_name: string; name: string; avatar_url?: string }
interface Attachment {
  type: string; url: string;
  formats?: { container: string; url: string; bitrate?: number }[];
}
interface Status {
  type: string; id: string; text: string; author: Profile;
  created_at: string; lang?: string; views?: number; replies?: number; likes?: number; reposts?: number;
  reposted_by?: Profile | null; replying_to?: { status: string; screen_name?: string } | null; quote?: Status | null;
  media?: { all?: Attachment[] }; article?: { title?: string; content?: { blocks?: { text?: string }[] } };
}
interface Page {
  code: number; status?: Status; results?: Status[]; cursor?: { bottom?: string };
}

const idValid = (s: unknown): s is string => typeof s === "string" && /^[1-9]\d{0,19}$/.test(s);
function incomplete(reason: string): never {
  throw new OfficialApiError("partial", "fx_" + reason);
}

function read(route: string, params: URLSearchParams, operation: string): Page {
  const { status, body, headers, transportOk } = requestApi({ provider: "fxtwitter" }, route, params, operation);
  if (!transportOk || status !== 200) incomplete("request_failed_" + status);
  let value: Page;
  try { value = JSON.parse(body); } catch { incomplete("invalid_json"); }
  if (value?.code === 429) throw recordXRateLimit(headers);
  if (value?.code !== 200) incomplete("invalid_response");
  return value;
}

function author(profile: Profile): ApiUser {
  if (!idValid(profile?.id) || typeof profile.screen_name !== "string"
    || !/^[a-z0-9_]{1,15}$/i.test(profile.screen_name) || typeof profile.name !== "string") {
    incomplete("invalid_author");
  }
  return { id: profile.id, name: profile.name, username: profile.screen_name, profile_image_url: profile.avatar_url };
}

function attachment(item: Attachment, media_key: string): ApiMedia {
  if (!item || typeof item.url !== "string") incomplete("invalid_media");
  if (item.type === "photo") return { media_key, type: "photo", url: item.url };
  if (!["video", "gif", "animated_gif"].includes(item.type)) incomplete("invalid_media");
  if (item.formats && !Array.isArray(item.formats)) incomplete("invalid_media");
  const variants = (item.formats || []).filter(f => f?.container === "mp4" && typeof f.url === "string")
    .map(f => ({ url: f.url, content_type: "video/mp4", bit_rate: f.bitrate || 0 }));
  if (!variants.some(v => v.url === item.url)) {
    variants.push({ url: item.url, content_type: "video/mp4", bit_rate: 0 });
  }
  return { media_key, type: item.type === "video" ? "video" : "animated_gif", variants };
}

// Convert public responses once; the same author, media and context validation
// and the same downstream capture queue serve both sources.
export class FxTwitterClient implements ApiSource {
  readonly provider = "fxtwitter";
  readonly tweets = new Map<string, ApiTweet>();
  readonly users = new Map<string, ApiUser>();
  readonly media = new Map<string, ApiMedia>();
  readonly unavailable = new Set<string>();
  observedUsername?: string;

  constructor(private readonly expectedUser: ApiUser, private readonly knownPost: (id: string) => string | undefined,
    private readonly initialFloor?: string) {
    if (!idValid(expectedUser.id)) throw Error("missing verified X author id");
  }

  private add(value: Status, nested = false): ApiTweet {
    if (value?.type !== "status" || !idValid(value.id) || typeof value.text !== "string"
        || !Number.isFinite(Date.parse(value.created_at))) incomplete("invalid_post");
    const created = Date.parse(value.created_at);
    if (created > Date.now() + 60_000 || (value.id.length >= 16 &&
      Math.abs(Number((BigInt(value.id) >> 22n) + 1288834974657n) - created) > 60_000)) {
      incomplete("invalid_post_time");
    }
    const user = author(value.author);
    // The material registry is keyed by the watched handle. Only a verified
    // numeric identity may inherit that key, never a fuzzy username match.
    this.users.set(user.id, user.id === this.expectedUser.id
      ? { ...user, username: this.expectedUser.username } : user);
    const refs: NonNullable<ApiTweet["referenced_tweets"]> = [];
    if (value.replying_to) {
      if (!idValid(value.replying_to.status)) incomplete("missing_parent_id");
      refs.push({ type: "replied_to", id: value.replying_to.status });
    }
    if (value.quote) {
      if (!idValid(value.quote.id)) incomplete("missing_quote_id");
      refs.push({ type: "quoted", id: value.quote.id });
      if (!nested && !this.tweets.has(value.quote.id)) this.add(value.quote, true);
    }
    const all = value.media?.all ?? [];
    if (!Array.isArray(all)) incomplete("invalid_media");
    const keys = all.map((item, offset) => {
      const key = value.id + ":" + offset;
      this.media.set(key, attachment(item, key));
      return key;
    });
    let text = value.text;
    const blocks = value.article?.content?.blocks;
    if (Array.isArray(blocks) && blocks.length) {
      text = [value.article?.title, ...blocks.map(block => block?.text)]
        .filter(s => typeof s === "string" && s.trim()).join("\n\n") || text;
    }
    if (!text.trim() && !keys.length && !value.quote) incomplete("empty_post");
    const tweet: ApiTweet = {
      id: value.id, author_id: user.id, text, created_at: new Date(value.created_at).toISOString(),
      lang: value.lang, attachments: { media_keys: keys }, referenced_tweets: refs,
      public_metrics: { impression_count: value.views, reply_count: value.replies,
        retweet_count: value.reposts, like_count: value.likes },
    };
    this.tweets.set(tweet.id, tweet);
    return tweet;
  }

  lookup(ids: string[]): void {
    for (const id of new Set(ids)) {
      if (!idValid(id)) incomplete("invalid_lookup_id");
      if (this.tweets.has(id)) continue;
      const response = read("/2/status/" + id, new URLSearchParams(), "post_lookup");
      if (response.status?.id !== id) incomplete("missing_lookup_result");
      this.add(response.status);
    }
  }

  // A conversation response may collapse the middle of an author's thread.
  // Resolve the missing links by status ID and keep verified self-replies.
  private completeThreads(posts: Map<string, ApiTweet>, replies: boolean, since: string): ApiTweet[] {
    let reads = 0;
    for (const [id, post] of posts) {
      const parent = post.referenced_tweets?.find(ref => ref.type === "replied_to")?.id;
      if (!parent) continue;
      if (BigInt(parent) >= BigInt(id)) incomplete("invalid_parent_id");
      if (!this.tweets.has(parent)) {
        if (++reads > 24) incomplete("thread_limit");
        this.lookup([parent]);
      }
      const prior = this.tweets.get(parent)!;
      if (prior.author_id === this.expectedUser.id) {
        if (BigInt(parent) > BigInt(since)) posts.set(parent, prior);
      } else if (!replies) posts.delete(id);
    }
    return [...posts.values()];
  }

  timeline(handle: string, replies: boolean, since: string): ApiTweet[] {
    if (!/^[a-z0-9_]{1,15}$/.test(handle) || !idValid(since)) throw Error("invalid FxTwitter source");
    let boundary = this.knownPost(since);
    const cursorHistory = new Set<string>();
    const posts = new Map<string, ApiTweet>();
    if (this.expectedUser.username.toLowerCase() !== handle) incomplete("identity_mismatch");
    // Use the conversation feed: the posts-only upstream returned 404/500
    // for active authors. Apply each watchlist's reply policy locally.
    const params = new URLSearchParams({ with_replies: "1" });
    for (let page = 0; page < 20; page++) {
      // Handles can change. Query the ID verified by the official API.
      const data = read("/2/profile/id:" + this.expectedUser.id + "/statuses", params, "timeline");
      if (!Array.isArray(data.results) || !data.results.length) incomplete("empty_timeline");
      let reached = false;
      const before = posts.size;
      let older = 0;
      for (const value of data.results) {
        if (value?.type !== "status" || !idValid(value.id)) incomplete("invalid_timeline");
        const owner = author(value.reposted_by ?? value.author);
        if (owner.id !== this.expectedUser.id) {
          // Reply timelines contain other participants' original posts.
          if (owner.username.toLowerCase() === handle) incomplete("identity_mismatch");
          continue;
        }
        this.observedUsername ??= owner.username;
        if (value.reposted_by) {
          // Fx returns the *original* ID, not the repost's source ID. A
          // verified boundary is safe; an unseen repost requires reconciliation.
          if (reached || (since === this.initialFloor && older >= 2)) continue;
          if (!boundary && since !== this.initialFloor) {
            const prior = read("/2/status/" + since, new URLSearchParams(), "repost_lookup").status;
            if (prior?.reposted_by?.id === owner.id && idValid(prior.id)) boundary = prior.id;
          }
          if (boundary && boundary !== since && value.id === boundary) reached = true;
          else incomplete("missing_repost_id");
          continue;
        }
        if (value.id === since) reached = true;
        if (BigInt(value.id) <= BigInt(since)) {
          // A pinned first post cannot by itself establish coverage.
          if (value !== data.results[0] || page > 0) older++;
          continue;
        }
        const replyName = value.replying_to?.screen_name;
        if (replyName != null && typeof replyName !== "string") incomplete("invalid_reply");
        const target = replyName?.toLowerCase();
        if (!replies && target && target !== handle && target !== owner.username.toLowerCase()) continue;
        posts.set(value.id, this.add(value));
      }
      // An older result alone can be a stale response from the upstream.
      // Only a brand-new synthetic start floor cannot exist as a real post.
      if (reached || (since === this.initialFloor && older >= 2)) return this.completeThreads(posts, replies, since);
      if (older >= 2 || (page > 0 && before === posts.size)) incomplete("unverified_boundary");
      const cursor = data.cursor?.bottom;
      if (!cursor || typeof cursor !== "string" || cursor.length > 4096 || cursorHistory.has(cursor)) {
        incomplete("unverified_boundary");
      }
      cursorHistory.add(cursor);
      params.set("cursor", cursor);
    }
    incomplete("pagination_limit");
  }
}
