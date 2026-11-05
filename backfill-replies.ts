import "dotenv/config";
import * as path from "path";
import { repairContextBatch } from "./context-repair";
import { validTweetId } from "./context-repair-store";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const root = args.shift();
  if (!root || root.startsWith("--")) throw new Error(
    "用法: backfill-replies <素材库目录> [handle] [--post-ids=id,id] [--search-root=目录] [--limit=N] [--force-due] [--public-fallback]",
  );
  const searchRoots: string[] = [];
  let handle: string | undefined;
  let postIds: string[] | undefined;
  let limit = 8;
  let forceDue = false;
  let publicFallback = false;
  for (let i = 0; i < args.length; i += 1) {
    const argument = args[i];
    if (argument === "--force-due") forceDue = true;
    else if (argument === "--public-fallback") publicFallback = true;
    else if (argument === "--search-root" || argument.startsWith("--search-root=")) {
      const directory = argument.includes("=") ? argument.slice("--search-root=".length) : args[++i];
      if (!directory || directory.startsWith("--")) throw new Error("--search-root 缺少目录");
      searchRoots.push(path.resolve(directory));
    } else if (argument.startsWith("--post-ids=")) {
      postIds = argument.slice("--post-ids=".length).split(",");
      if (!postIds.length || postIds.some(id => !validTweetId(id))) throw new Error("--post-ids 必须是逗号分隔的帖子 ID");
    } else if (argument.startsWith("--limit=")) limit = Number(argument.slice("--limit=".length));
    else if (!argument.startsWith("--") && !handle) handle = argument;
    else throw new Error(`未知参数: ${argument}`);
  }
  const result = await repairContextBatch({ root: path.resolve(root), searchRoots,
    handles: handle ? [handle] : undefined, postIds, limit, forceDue, publicFallback });
  console.log(`上下文补齐: 候选 ${result.candidates}，处理 ${result.processed}，补齐 ${result.repaired}，`
    + `待重试 ${result.pending}（明确不可用 ${result.unavailable}）${result.locked ? "，其他进程持锁，本轮跳过" : ""}`
    + `${result.stopped ? "，连续三条失败已停止" : ""}`);
  if (result.pending || result.stopped) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
