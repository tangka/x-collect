import { ReplyToPost } from "./types";
import { validTweetId } from "./context-repair-store";

// Explicit CLI fallback only, and only after a real GraphQL rate-limit response.
export function isRateLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /HTTP=429(?:[,;]|$)/.test(message) || /X_codes=\[(?:\d+,)*88(?:,\d+)*\]/.test(message);
}

export async function fetchPublicContext(tweetId: string): Promise<{ post: ReplyToPost; replyId: string | null; quoteId: string | null }> {
  if (!validTweetId(tweetId)) throw new Error("公开回填的帖子 id 无效");
  const response = await fetch(`https://api.fxtwitter.com/status/${tweetId}`, {
    headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`公开回填 HTTP ${response.status}`);
  const payload = await response.json() as any;
  const tweet = payload?.tweet;
  const handle = String(tweet?.author?.screen_name ?? "").trim().replace(/^@/, "");
  const text = String(tweet?.raw_text?.text ?? tweet?.text ?? "").trim();
  const createdAt = String(tweet?.created_at ?? "").trim();
  if (String(tweet?.id ?? "") !== tweetId || !/^[A-Za-z0-9_]{1,15}$/.test(handle)
    || !text || !Number.isFinite(Date.parse(createdAt))) throw new Error("公开回填响应不完整");
  const replyId = String(tweet?.replying_to_status ?? "");
  const quoteId = String(tweet?.quote?.id ?? "");
  return {
    post: { tweet_id: tweetId, url: `https://x.com/${handle}/status/${tweetId}`, created_at: createdAt,
      author: { name: String(tweet?.author?.name ?? handle).trim().slice(0, 80) || handle, handle: `@${handle}` },
      text_en: [text], text_zh: [] },
    replyId: validTweetId(replyId) ? replyId : null, quoteId: validTweetId(quoteId) ? quoteId : null,
  };
}
