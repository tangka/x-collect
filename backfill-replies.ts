import "dotenv/config";
import * as fs from "fs";
import * as path from "path";
import {
  createTweetJsonFetcher,
  extract,
  fetchReplyToPost,
  replyToNeedsTranslation,
  translateReplyToPost,
  TweetJsonFetcher,
} from "./collect";
import { PostData, ReplyToPost } from "./types";

const RETRY_BACKOFF_MS = [5000, 15000];
const MAX_CONSECUTIVE_FAILURES = 3;
type BackfillResult = "filled" | "translated" | "unavailable" | "skipped";

function listPostFiles(root: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...listPostFiles(target));
    else if (entry.name === "post.json") files.push(target);
  }
  return files;
}

function normalizedHandle(value: unknown): string {
  return String(value ?? "").trim().replace(/^@/, "").toLowerCase();
}

function writeJsonAtomic(file: string, value: unknown): void {
  const mode = fs.statSync(file).mode;
  const temporary = `${file}.reply-context-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(temporary, file);
}

interface PublicTweet {
  id: string;
  author: { name: string; handle: string };
  text: string;
  createdAt: string;
  replyingToStatus: string | null;
}

async function fetchPublicTweet(tweetId: string): Promise<PublicTweet> {
  const id = String(tweetId ?? "").trim();
  if (!/^\d{1,20}$/.test(id)) throw new Error("公开回填的帖子 id 无效");
  const response = await fetch(`https://api.fxtwitter.com/status/${id}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`公开回填 HTTP ${response.status}`);
  const payload = await response.json() as any;
  const tweet = payload?.tweet;
  const handle = String(tweet?.author?.screen_name ?? "").trim().replace(/^@/, "");
  const text = String(tweet?.raw_text?.text ?? tweet?.text ?? "").trim();
  const createdAt = String(tweet?.created_at ?? "").trim();
  if (
    String(tweet?.id ?? "") !== id
    || !/^[A-Za-z0-9_]{1,15}$/.test(handle)
    || !text
    || !Number.isFinite(Date.parse(createdAt))
  ) throw new Error("公开回填响应不完整");
  const replyingToStatus = String(tweet?.replying_to_status ?? "").trim();
  return {
    id,
    author: {
      name: String(tweet?.author?.name ?? handle).trim().slice(0, 80) || handle,
      handle: `@${handle}`,
    },
    text,
    createdAt,
    replyingToStatus: /^\d{1,20}$/.test(replyingToStatus) ? replyingToStatus : null,
  };
}

async function backfillFileFromPublicProxy(
  file: string,
): Promise<BackfillResult> {
  const existing = JSON.parse(fs.readFileSync(file, "utf8")) as PostData;
  if (existing.is_reply !== true || existing.reply_to) return "skipped";
  const tweetId = String(existing.tweet_id ?? "");
  if (!tweetId) return "skipped";

  const reply = await fetchPublicTweet(tweetId);
  const replyToTweetId = reply.replyingToStatus ?? existing.reply_to_tweet_id;
  if (!replyToTweetId) return "skipped";
  let replyTo: ReplyToPost | null = null;
  try {
    const parent = await fetchPublicTweet(replyToTweetId);
    replyTo = {
      tweet_id: parent.id,
      url: `https://x.com/${parent.author.handle.slice(1)}/status/${parent.id}`,
      created_at: parent.createdAt,
      author: parent.author,
      text_en: [parent.text],
      text_zh: [],
    };
  } catch {
    replyTo = null;
  }
  const translatedReplyTo = await translateReplyToPost(replyTo);
  writeJsonAtomic(file, {
    ...existing,
    reply_to_tweet_id: replyToTweetId,
    reply_to: translatedReplyTo,
  });
  return translatedReplyTo ? "filled" : "unavailable";
}

async function backfillFile(
  file: string,
  fetcher: TweetJsonFetcher,
): Promise<BackfillResult> {
  const existing = JSON.parse(fs.readFileSync(file, "utf8")) as PostData;
  if (existing.is_reply !== true || existing.reply_to) return "skipped";
  const tweetId = String(existing.tweet_id ?? "");
  const url = String(existing.url ?? "");
  if (!tweetId || !/^https:\/\/(?:www\.)?(?:x|twitter)\.com\//i.test(url)) return "skipped";

  const json = await fetcher.fetch(url);
  const refreshed = extract(json, tweetId, url).post;
  if (!refreshed.reply_to_tweet_id) return "skipped";
  let replyTo = refreshed.reply_to;
  if (!replyTo) {
    try {
      replyTo = await fetchReplyToPost(refreshed.reply_to_tweet_id, fetcher.fetch.bind(fetcher));
    } catch {
      // The reply remains useful even when its parent was deleted, made private,
      // or X refuses the lookup. Preserve the parent id so downstream can show
      // an explicit unavailable state and a later run can retry it.
      replyTo = null;
    }
  }
  const translatedReplyTo = await translateReplyToPost(replyTo);
  writeJsonAtomic(file, {
    ...existing,
    reply_to_tweet_id: refreshed.reply_to_tweet_id,
    reply_to: translatedReplyTo,
  });
  return translatedReplyTo ? "filled" : "unavailable";
}

async function translateStoredReplyTo(file: string): Promise<BackfillResult> {
  const existing = JSON.parse(fs.readFileSync(file, "utf8")) as PostData;
  if (existing.is_reply !== true || !existing.reply_to) return "skipped";
  if (!replyToNeedsTranslation(existing.reply_to)) return "skipped";
  const replyTo = await translateReplyToPost(existing.reply_to);
  writeJsonAtomic(file, { ...existing, reply_to: replyTo });
  return "translated";
}

async function backfillFileWithRetry(
  file: string,
  fetcher: TweetJsonFetcher,
): Promise<BackfillResult> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await backfillFile(file, fetcher);
    } catch (error) {
      const backoff = RETRY_BACKOFF_MS[attempt];
      if (backoff === undefined) throw error;
      console.warn(`  抓取失败，${backoff / 1000} 秒后重试: ${error}`);
      await new Promise(resolve => setTimeout(resolve, backoff));
    }
  }
}

async function main(): Promise<void> {
  const suppliedRoot = process.argv[2];
  const root = suppliedRoot ? path.resolve(suppliedRoot) : "";
  const handle = normalizedHandle(process.argv[3] || "thsottiaux");
  const publicFallback = process.argv.includes("--public-fallback");
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error("用法: node dist/backfill-replies/index.js <素材库目录> [handle] [--public-fallback]");
  }

  const candidates = listPostFiles(root).filter(file => {
    try {
      const post = JSON.parse(fs.readFileSync(file, "utf8")) as PostData;
      return post.is_reply === true
        && (!post.reply_to || replyToNeedsTranslation(post.reply_to))
        && normalizedHandle(post.author?.handle) === handle;
    } catch {
      return false;
    }
  });
  const contextCandidates = candidates.filter(file => {
    const post = JSON.parse(fs.readFileSync(file, "utf8")) as PostData;
    return !post.reply_to;
  });
  console.log(`待补齐 @${handle} 回复 ${candidates.length} 条（缺原帖 ${contextCandidates.length}，待翻译 ${candidates.length - contextCandidates.length}）`);

  let filled = 0;
  let translated = 0;
  let unavailable = 0;
  let failed = 0;
  let consecutiveFailures = 0;
  let stoppedForRateLimit = false;
  const fetcher = !publicFallback && contextCandidates.length > 0
    ? await createTweetJsonFetcher()
    : null;
  if (publicFallback && contextCandidates.length > 0) {
    console.warn("公开备用通道已启用：只向 api.fxtwitter.com 发送公开帖子 id，不发送 X Cookie。");
  }
  try {
    for (const [index, file] of candidates.entries()) {
      console.log(`[${index + 1}/${candidates.length}] ${file}`);
      try {
        const post = JSON.parse(fs.readFileSync(file, "utf8")) as PostData;
        const needsContext = !post.reply_to;
        const result = needsContext
          ? publicFallback
            ? await backfillFileFromPublicProxy(file)
            : await backfillFileWithRetry(file, fetcher!)
          : await translateStoredReplyTo(file);
        if (result === "filled") filled += 1;
        else if (result === "translated") translated += 1;
        else if (result === "unavailable") unavailable += 1;
        consecutiveFailures = 0;
      } catch (error) {
        failed += 1;
        consecutiveFailures += 1;
        console.error(`  回填失败: ${error}`);
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          stoppedForRateLimit = true;
          console.error(`  连续失败 ${consecutiveFailures} 条，停止本轮以避免持续请求上游；稍后重跑只处理剩余项。`);
          break;
        }
      }
      if (contextCandidates.includes(file) && index + 1 < candidates.length) {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
  } finally {
    if (fetcher) await fetcher.close();
  }
  console.log(`完成: 已回填 ${filled}，已补译 ${translated}，原帖不可用 ${unavailable}，失败 ${failed}${stoppedForRateLimit ? '，已提前停止' : ''}`);
  if (failed > 0 || stoppedForRateLimit) process.exitCode = 1;
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
