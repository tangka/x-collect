import { PostData, ContextRepairState, QuotedPost, ReplyToPost } from "./types";
import { createTweetJsonFetcher, TweetJsonFetcher } from "./tweet-fetch-client";
import { extract, extractQuotedTarget, extractReplyToPost } from "./tweet-extract";
import { TweetUnavailableError } from "./tweet-json-fetcher";
import { replyToNeedsTranslation, translate, translateReplyToPost } from "./post-content";
import { fetchPublicContext, isRateLimitError } from "./context-public-provider";
import { isExplicitXRound, recordXRateLimit, rethrowXRoundStop } from "./x-round-traffic";
import {
  acquireContextLock, asQuotedPost, ContextKind, contextDue, libraryRoot, listStoredPosts,
  localReferenceIndex, mergeContext, missingContextKinds, preserveContextReference, readStoredPost, referenceComplete, validTweetId,
} from "./context-repair-store";

export interface ContextRepairOptions {
  root: string;
  searchRoots?: string[];
  handles?: string[];
  postIds?: string[];
  limit?: number;
  recentDays?: number;
  forceDue?: boolean;
  publicFallback?: boolean;
  fetcher?: TweetJsonFetcher;
}

export interface ContextRepairSummary {
  candidates: number;
  processed: number;
  repaired: number;
  pending: number;
  unavailable: number;
  locked: boolean;
  stopped: boolean;
}

function normalizeHandle(handle: string): string {
  return handle.replace(/^@/, "").toLowerCase();
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 500);
}

class PersistentRateLimitError extends Error {}

function pendingState(previous: ContextRepairState | undefined, error?: unknown): ContextRepairState {
  const attempts = (previous?.attempts || 0) + 1;
  const unavailable = error instanceof TweetUnavailableError;
  const delay = unavailable ? 24 * 60 * 60 * 1000
    : Math.min(6 * 60 * 60 * 1000, 5 * 60 * 1000 * 2 ** Math.min(attempts - 1, 7));
  return { status: unavailable ? "unavailable" : "pending", attempts,
    attempted_at: new Date().toISOString(), next_retry_at: new Date(Date.now() + delay).toISOString(),
    ...(error ? { error: errorMessage(error) } : {}) };
}

// All entry points use this queue. post.json remains the only durable work record.
export async function repairContextBatch(options: ContextRepairOptions): Promise<ContextRepairSummary> {
  const summary: ContextRepairSummary = { candidates: 0, processed: 0, repaired: 0,
    pending: 0, unavailable: 0, locked: false, stopped: false };
  const limit = options.limit ?? 8;
  if (!Number.isInteger(limit) || limit <= 0) throw new Error("补齐批次 limit 必须是正整数");
  const root = libraryRoot(options.root);
  const unlock = acquireContextLock(root);
  if (!unlock) return { ...summary, locked: true };
  let fetcher = options.fetcher;
  let consecutiveFailures = 0;
  let publicRateLimitObserved = false;
  async function requestJson(id: string): Promise<unknown> {
    // One retry here only; callers and the queue never wrap another retry loop.
    let previousRateLimited = false;
    for (let attempt = 0; ; attempt += 1) {
      try {
        fetcher ??= await createTweetJsonFetcher();
        return await fetcher.fetch(`https://x.com/i/status/${id}`);
      } catch (error) {
        const rateLimited = isRateLimitError(error);
        rethrowXRoundStop(error);
        if (isExplicitXRound() && rateLimited) throw recordXRateLimit();
        if (error instanceof TweetUnavailableError) throw error;
        if (attempt >= 1) {
          if (previousRateLimited && rateLimited) throw new PersistentRateLimitError(errorMessage(error));
          throw error;
        }
        previousRateLimited = rateLimited;
        await new Promise(resolve => setTimeout(resolve, rateLimited ? 5000 : 1000));
      }
    }
  }
  async function fetchTarget(id: string): Promise<{ json?: unknown; publicPost?: Awaited<ReturnType<typeof fetchPublicContext>> }> {
    if (options.publicFallback && publicRateLimitObserved) return { publicPost: await fetchPublicContext(id) };
    try { return { json: await requestJson(id) }; }
    catch (error) {
      if (!options.publicFallback || !(error instanceof PersistentRateLimitError)) throw error;
      publicRateLimitObserved = true;
      console.warn("已确认 X 限流；本轮显式公开备用只发送帖子 ID，不发送 Cookie。");
      return { publicPost: await fetchPublicContext(id) };
    }
  }
  try {
    const stored = listStoredPosts(root);
    const handles = options.handles && new Set(options.handles.map(normalizeHandle));
    const ids = options.postIds && new Set(options.postIds);
    const cutoff = options.recentDays ? Date.now() - options.recentDays * 86400000 : -Infinity;
    const candidates = stored.filter(({ post }) => (!handles || handles.has(normalizeHandle(post.author.handle)))
      && (!ids || ids.has(post.tweet_id)) && (!options.recentDays || Date.parse(post.created_at) >= cutoff)
      && missingContextKinds(post).some(kind => contextDue(post, kind, Boolean(options.forceDue))))
      .sort((a, b) => Date.parse(a.post.created_at) - Date.parse(b.post.created_at));
    summary.candidates = candidates.length;
    if (!candidates.length) return summary;
    const searchPosts = [...stored];
    for (const searchRoot of new Set((options.searchRoots || []).map(libraryRoot))) {
      if (searchRoot !== root) searchPosts.push(...listStoredPosts(searchRoot));
    }
    const local = localReferenceIndex(searchPosts);
    const locallyRepairable = (post: PostData): boolean => missingContextKinds(post).every(kind => {
      if (kind === "relations") return false;
      const id = kind === "reply" ? post.reply_to_tweet_id || post.reply_to?.tweet_id : post.quoted_tweet_id || post.quoted?.tweet_id;
      const existing = kind === "reply" ? post.reply_to : post.quoted;
      return Boolean(validTweetId(id) && ((existing?.tweet_id === id && referenceComplete(existing))
        || referenceComplete(local.get(id)?.[kind])));
    });
    // Finish reusable originals before a failing upstream can stop this bounded batch.
    candidates.sort((a, b) => Number(locallyRepairable(b.post)) - Number(locallyRepairable(a.post)));
    for (const { file } of candidates.slice(0, limit)) {
      let post = readStoredPost(file);
      let failed = false;
      let unavailable = false;
      let changed = false;
      const save = (update: (next: PostData) => void): void => {
        const next = structuredClone(post);
        update(next);
        const merged = mergeContext(file, post, next);
        if (!merged) throw new Error("补齐期间上下文被其他写入更新；保留最新素材，下轮重读");
        post = merged;
      };
      const run = async (kind: ContextKind, repair: () => Promise<void>): Promise<void> => {
        if (!contextDue(post, kind, Boolean(options.forceDue))) return;
        const previous = post.context_repair?.[kind];
        save(next => { next.context_repair = { ...next.context_repair, [kind]: pendingState(previous) }; });
        let failure: unknown;
        try { await repair(); }
        catch (error) { failure = error; }
        if (failure) {
          try {
            save(next => { next.context_repair = { ...next.context_repair, [kind]: pendingState(previous, failure) }; });
          } finally { rethrowXRoundStop(failure); }
          failed = true;
          unavailable ||= failure instanceof TweetUnavailableError;
          console.warn(`上下文待补 ${post.tweet_id}/${kind}: ${errorMessage(failure)}`);
        } else {
          save(next => { next.context_repair = { ...next.context_repair,
            [kind]: { status: "complete", attempts: (previous?.attempts || 0) + 1, attempted_at: new Date().toISOString() } }; });
          changed = true;
        }
      };
      if (missingContextKinds(post).includes("relations")) {
        await run("relations", async () => {
          const target = await fetchTarget(post.tweet_id);
          const refreshed = target.json ? extract(target.json, post.tweet_id, post.url).post : null;
          const replyId = refreshed?.reply_to_tweet_id ?? target.publicPost?.replyId;
          const quoteId = refreshed?.quoted_tweet_id ?? target.publicPost?.quoteId;
          save(next => {
            if (!validTweetId(next.reply_to_tweet_id) && validTweetId(replyId)) next.reply_to_tweet_id = replyId;
            if (!validTweetId(next.quoted_tweet_id) && validTweetId(quoteId)) next.quoted_tweet_id = quoteId;
            if (!next.reply_to && refreshed?.reply_to) next.reply_to = refreshed.reply_to;
            if (refreshed?.quoted && !referenceComplete(next.quoted)) next.quoted = preserveContextReference(next.quoted, refreshed.quoted);
          });
          if (missingContextKinds(post).includes("relations")) throw new Error("主帖响应未提供完整的回复/引用关系");
        });
      }
      for (const kind of ["reply", "quote"] as const) {
        if (!missingContextKinds(post).includes(kind)) continue;
        await run(kind, async () => {
          const id = kind === "reply" ? post.reply_to_tweet_id || post.reply_to?.tweet_id
            : post.quoted_tweet_id || post.quoted?.tweet_id;
          if (!validTweetId(id)) throw new Error("上下文目标 ID 缺失");
          let reference: ReplyToPost | QuotedPost | null = kind === "reply" ? post.reply_to : post.quoted;
          if (!referenceComplete(reference) || reference?.tweet_id !== id) {
            const reusable = local.get(id);
            if (reusable && referenceComplete(reusable[kind])) reference = structuredClone(reusable[kind]);
            else {
              const target = await fetchTarget(id);
              if (target.publicPost) reference = kind === "reply" ? target.publicPost.post : asQuotedPost(target.publicPost.post);
              else reference = kind === "reply" ? extractReplyToPost(target.json, id) : extractQuotedTarget(target.json, id);
              if (!referenceComplete(reference) || reference?.tweet_id !== id) throw new Error("目标响应缺少完整的上下文内容");
            }
            reference = kind === "quote" ? preserveContextReference(post.quoted, reference as QuotedPost)
              : preserveContextReference(post.reply_to, reference as ReplyToPost);
            // Persist the fetched original first. A translation retry never needs to refetch it.
            save(next => {
              if (kind === "reply") { next.reply_to_tweet_id = id; next.reply_to = reference as ReplyToPost; }
              else { next.quoted_tweet_id = id; next.quoted = reference as QuotedPost; }
            });
          }
          if (kind === "reply") {
            const translated = await translateReplyToPost(reference as ReplyToPost);
            save(next => { next.reply_to_tweet_id = id; next.reply_to = translated; });
          } else {
            const quoted = reference as QuotedPost;
            const translated = replyToNeedsTranslation(quoted) ? { ...quoted, text_zh: await translate(quoted.text_en) } : quoted;
            save(next => { next.quoted_tweet_id = id; next.quoted = translated; });
          }
        });
      }
      summary.processed += 1;
      const stillMissing = missingContextKinds(post).length > 0;
      if (changed && !stillMissing) summary.repaired += 1;
      if (stillMissing) summary.pending += 1;
      if (unavailable) summary.unavailable += 1;
      consecutiveFailures = failed ? consecutiveFailures + 1 : 0;
      if (consecutiveFailures >= 3) { summary.stopped = true; break; }
    }
    return summary;
  } finally {
    try { if (fetcher && fetcher !== options.fetcher) await fetcher.close(); }
    finally { unlock(); }
  }
}
