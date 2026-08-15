import "dotenv/config";
import * as fs from "fs";
import * as path from "path";
import { createTweetJsonFetcher, extract, fetchReplyToPost, TweetJsonFetcher } from "./collect";
import { PostData } from "./types";

const RETRY_BACKOFF_MS = [5000, 15000];
const MAX_CONSECUTIVE_FAILURES = 3;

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

async function backfillFile(
  file: string,
  fetcher: TweetJsonFetcher,
): Promise<"filled" | "unavailable" | "skipped"> {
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
  writeJsonAtomic(file, {
    ...existing,
    reply_to_tweet_id: refreshed.reply_to_tweet_id,
    reply_to: replyTo,
  });
  return replyTo ? "filled" : "unavailable";
}

async function backfillFileWithRetry(
  file: string,
  fetcher: TweetJsonFetcher,
): Promise<"filled" | "unavailable" | "skipped"> {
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
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error("用法: node dist/backfill-replies/index.js <素材库目录> [handle]");
  }

  const candidates = listPostFiles(root).filter(file => {
    try {
      const post = JSON.parse(fs.readFileSync(file, "utf8")) as PostData;
      return post.is_reply === true
        && !post.reply_to
        && normalizedHandle(post.author?.handle) === handle;
    } catch {
      return false;
    }
  });
  console.log(`待回填 @${handle} 回复 ${candidates.length} 条`);

  let filled = 0;
  let unavailable = 0;
  let failed = 0;
  let consecutiveFailures = 0;
  let stoppedForRateLimit = false;
  const fetcher = await createTweetJsonFetcher();
  try {
    for (const [index, file] of candidates.entries()) {
      console.log(`[${index + 1}/${candidates.length}] ${file}`);
      try {
        const result = await backfillFileWithRetry(file, fetcher);
        if (result === "filled") filled += 1;
        else if (result === "unavailable") unavailable += 1;
        consecutiveFailures = 0;
      } catch (error) {
        failed += 1;
        consecutiveFailures += 1;
        console.error(`  回填失败: ${error}`);
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          stoppedForRateLimit = true;
          console.error(`  连续失败 ${consecutiveFailures} 条，停止本轮以保护 X 登录态；稍后重跑只处理剩余项。`);
          break;
        }
      }
      if (index + 1 < candidates.length) await new Promise(resolve => setTimeout(resolve, 1000));
    }
  } finally {
    await fetcher.close();
  }
  console.log(`完成: 已回填 ${filled}，原帖不可用 ${unavailable}，失败 ${failed}${stoppedForRateLimit ? '，已提前停止' : ''}`);
  if (failed > 0 || stoppedForRateLimit) process.exitCode = 1;
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
