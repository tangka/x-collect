import "dotenv/config";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { CookieParam } from "puppeteer-core";
import { TweetUnavailableError, TWEET_UNAVAILABLE_EXIT_CODE } from "./tweet-json-fetcher";
import { PostData } from "./types";
import { downloadQuotedMedia } from "./referenced-post";
import { extract } from "./tweet-extract";
import { getXCookies, createTweetJsonFetcher } from "./tweet-fetch-client";
import { postBodyNeedsTranslation, translateAndPersistPost, writePostFiles } from "./post-content";
import { repairContextBatch } from "./context-repair";
import { assertXCooldown, isExplicitXRound, rethrowXRoundStop, XCooldownError, X_RATE_LIMIT_EXIT_CODE } from "./x-round-traffic";
import { checkMediaRateLimit, runVideoDownload, MediaDownloadError } from "./x-media-download";

export { extract, extractReplyToPost } from "./tweet-extract";
export { launchCollectorBrowser } from "./collector-browser";
export { getXCookies, createTweetJsonFetcher, fetchTweetJson, fetchReplyToPost, TweetJsonFetcher } from "./tweet-fetch-client";
export { replyToNeedsTranslation, translateReplyToPost, translateAndPersistPost, writeContentMd, writePostFiles } from "./post-content";

export { captureTweetJson, TweetUnavailableError, TWEET_UNAVAILABLE_EXIT_CODE } from "./tweet-json-fetcher";
export {
  buildTranslationPrompt,
  DEFAULT_CODEX_TRANSLATION_MODEL,
  translateWithCodex,
  translationOutputSchema,
} from "./codex-translator";

// x-collect:X 源采集通道。抓推 → 翻译 → 下媒体 → 写 <LIBRARY>/<YYYY-MM-DD>/<date>_<handle>_<id>/{content.md, post.json, media/}。
// 手动 collect 与 monitor 都按当天目录合并。
// 修复了旧 x-post-cover 的漏点:媒体(图/视频)、转推全文、长推 note_tweet、引用推。

const LIBRARY_ROOT = process.env.LIBRARY ?? path.join(process.env.HOME!, "wechat-vault/微信公众号/素材库");
const DEFAULT_MAX_VIDEO_BYTES = 100 * 1024 * 1024;
export const MAX_VIDEO_BYTES = (() => {
  const raw = process.env.X_COLLECT_MAX_VIDEO_BYTES ?? process.env.X_COLLECT_MAX_VIDEO_MB;
  if (!raw) return DEFAULT_MAX_VIDEO_BYTES;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_VIDEO_BYTES;
  return Math.min(DEFAULT_MAX_VIDEO_BYTES,
    raw === process.env.X_COLLECT_MAX_VIDEO_MB ? Math.floor(n * 1024 * 1024) : Math.floor(n));
})();

// ---------- 工具 ----------

// 用 curl 下载:它认 http(s)_proxy(国内 pbs.twimg.com 直连被墙,必须走代理),-L 跟跳转。
export function download(url: string, dest: string, maxBytes?: number): void {
  const round = isExplicitXRound();
  if (round) assertXCooldown();
  const r = spawnSync("curl", [...(round ? ["-q", "--retry", "0"] : []), "-D", "-", "-fsL", "--max-time", "60",
    ...(maxBytes ? ["--max-filesize", String(maxBytes)] : []), url, "-o", dest],
    { encoding: "utf8", maxBuffer: 64 * 1024 });
  if (round) { checkMediaRateLimit(r.stdout || ""); assertXCooldown(); }
  if (r.status !== 0 || !fs.existsSync(dest) || fs.statSync(dest).size === 0
    || (maxBytes !== undefined && fs.statSync(dest).size > maxBytes)) {
    const status = [...(r.stdout || "").matchAll(/^HTTP\/\S+\s+(\d+)/gm)].at(-1)?.[1];
    const oversized = r.status === 63 || /maximum file size exceeded/i.test(r.stderr || "")
      || maxBytes !== undefined && fs.existsSync(dest) && fs.statSync(dest).size > maxBytes;
    throw new MediaDownloadError(oversized ? "media_over_limit" : r.status === 28 ? "media_download_timeout"
      : status && Number(status) >= 400 ? `media_http_${status}` : "media_download_failed");
  }
}

// yt-dlp 调用方式:优先 PATH 上的 yt-dlp(Docker 容器装的),否则 uvx yt-dlp(本机)
function ytdlpBase(): string[] {
  if (spawnSync("which", ["yt-dlp"], { stdio: "ignore" }).status === 0) return ["yt-dlp"];
  if (spawnSync("which", ["uvx"], { stdio: "ignore" }).status === 0) return ["uvx", "yt-dlp"];
  const localUvx = path.join(os.homedir(), ".local/bin/uvx");
  return fs.existsSync(localUvx) ? [localUvx, "yt-dlp"] : ["uvx", "yt-dlp"];
}

function ytdlpProxyArgs(): string[] {
  const proxy =
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy ??
    process.env.ALL_PROXY ??
    process.env.all_proxy;
  return proxy ? ["--proxy", proxy] : [];
}

function formatBytes(bytes: number): string {
  return `${Math.round(bytes / 1024 / 1024)}MB`;
}

function cleanupVideoFiles(folder: string): void {
  const mediaDir = path.join(folder, "media");
  if (!fs.existsSync(mediaDir)) return;
  for (const name of fs.readdirSync(mediaDir)) {
    if (/^video\..*\.(mp4|webm|mkv|mov|part|ytdl)$/.test(name) || /^video\./.test(name)) {
      try { fs.rmSync(path.join(mediaDir, name), { force: true }); } catch { /* ignore */ }
    }
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function estimateVideoBytes(info: any): number | null {
  const formats: any[] = Array.isArray(info?.formats) ? info.formats : [];
  const duration = typeof info?.duration === "number" && Number.isFinite(info.duration) ? info.duration : null;
  const videoFormats = formats.filter(f => f?.vcodec && f.vcodec !== "none");
  if (videoFormats.length === 0) return null;

  const direct = videoFormats
    .map(f => Number(f.filesize ?? f.filesize_approx ?? 0))
    .filter(n => Number.isFinite(n) && n > 0);
  if (direct.length > 0) return Math.max(...direct);

  if (duration === null) return null;
  const bestVideoTbr = Math.max(...videoFormats.map(f => Number(f.tbr ?? f.vbr ?? 0)).filter(n => Number.isFinite(n)));
  const audioFormats = formats.filter(f => (!f.vcodec || f.vcodec === "none") && f?.acodec && f.acodec !== "none");
  const bestAudioTbr = Math.max(0, ...audioFormats.map(f => Number(f.tbr ?? f.abr ?? 0)).filter(n => Number.isFinite(n)));
  if (!Number.isFinite(bestVideoTbr) || bestVideoTbr <= 0) return null;
  return Math.ceil((bestVideoTbr + bestAudioTbr) * 1000 / 8 * duration);
}

async function shouldDownloadVideo(base: string[], cookieFile: string, url: string): Promise<boolean> {
  const r = await runVideoDownload(base, [
    "--cookies", cookieFile,
    ...ytdlpProxyArgs(),
    "--no-playlist", "--dump-single-json", "--skip-download", url,
  ], true);
  if (r.status !== 0 || !r.stdout.trim()) {
    console.warn("视频大小预检失败,改用 yt-dlp --max-filesize 兜底");
    return true;
  }
  try {
    const estimated = estimateVideoBytes(JSON.parse(r.stdout));
    if (estimated !== null && estimated > MAX_VIDEO_BYTES) {
      console.warn(`视频预计 ${formatBytes(estimated)},超过上限 ${formatBytes(MAX_VIDEO_BYTES)},跳过下载`);
      return false;
    }
  } catch {
    console.warn("视频大小预检解析失败,改用 yt-dlp --max-filesize 兜底");
  }
  return true;
}

function cookieExpires(cookie: CookieParam): number {
  return typeof cookie.expires === "number" && Number.isFinite(cookie.expires) && cookie.expires > 0
    ? Math.floor(cookie.expires)
    : 0;
}

function cookieField(value: unknown): string {
  return String(value ?? "").replace(/[\t\r\n]/g, "");
}

function writeYtdlpCookies(cookies: CookieParam[], folder: string): string {
  const cookieFile = path.join(folder, "media/.x-cookies.txt");
  const lines = [
    "# Netscape HTTP Cookie File",
    "# Generated by x-collect for yt-dlp; safe to delete after this run.",
    ...cookies
      .filter(c => c.name && c.value && c.domain)
      .map(c => {
        const domain = cookieField(c.domain);
        const includeSubdomains = domain.startsWith(".") ? "TRUE" : "FALSE";
        const pathValue = cookieField(c.path || "/");
        const secure = c.secure ? "TRUE" : "FALSE";
        return [
          domain,
          includeSubdomains,
          pathValue,
          secure,
          cookieExpires(c),
          cookieField(c.name),
          cookieField(c.value),
        ].join("\t");
      }),
    "",
  ];
  fs.writeFileSync(cookieFile, lines.join("\n"), { mode: 0o600 });
  return cookieFile;
}

// ---------- 文件夹(按 _<id> 后缀复用,跨 skill 收敛)----------

let runLibrary: string | null = null;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function dayName(d = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function isDayLibrary(dir: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(path.basename(dir));
}

function getRunLibrary(): string {
  if (runLibrary) return runLibrary;
  if (isDayLibrary(LIBRARY_ROOT)) {
    runLibrary = LIBRARY_ROOT;
    return runLibrary;
  }

  runLibrary = path.join(LIBRARY_ROOT, dayName());
  fs.mkdirSync(runLibrary, { recursive: true });
  return runLibrary;
}

export function resolveFolder(post: PostData): string {
  const library = getRunLibrary();
  const date = (() => {
    const d = new Date(post.created_at);
    return isNaN(d.getTime()) ? "0000-00-00" : d.toISOString().slice(0, 10);
  })();
  const handle = post.author.handle.replace(/^@/, "") || "x";
  const existing = fs.existsSync(library)
    ? fs.readdirSync(library).filter(n => n.endsWith(`_${post.tweet_id}`))
    : [];
  const name = existing[0] ?? `${date}_${handle}_${post.tweet_id}`;
  const folder = path.join(library, name);
  fs.mkdirSync(path.join(folder, "media"), { recursive: true });
  return folder;
}

// ---------- 主流程 ----------

// 采完一条后自动渲染封面(x-cover):谁采集谁出封面,自动监控与手动 /x-collect 都覆盖。
// 失败仅告警,不影响采集结果(monitor 靠 exit code 判定成功)。x-cover 路径走 env 或惯例位置,禁硬编码绝对路径。
function findCoverEntry(): string | null {
  const candidates = [
    process.env.X_COVER_DIR,
    path.join(os.homedir(), ".claude/skills/x-cover"),
    path.join(os.homedir(), "Code/scripts/x-cover"),
  ].filter((c): c is string => Boolean(c));
  for (const dir of candidates) {
    const entry = path.join(dir, "dist/index.js");
    if (fs.existsSync(entry)) return entry;
  }
  return null;
}

export function renderCover(folder: string): void {
  const entry = findCoverEntry();
  if (!entry) {
    console.warn("   未找到 x-cover(可设 X_COVER_DIR 指向其目录),跳过封面");
    return;
  }
  console.log("生成封面...");
  const r = spawnSync(process.execPath, [entry, folder], {
    stdio: "inherit", timeout: 90_000, killSignal: "SIGKILL",
    env: { ...process.env, X_COLLECT_COVER_PARENT: String(process.pid) },
  });
  if (r.status === 0 && fs.existsSync(path.join(folder, "cover.png"))) {
    console.log("   cover.png ✅");
  } else {
    console.warn("   封面生成失败(跳过,不影响采集)");
  }
}

export async function collect(url: string): Promise<string> {
  const tweetId = url.match(/status\/(\d+)/)?.[1];
  if (!tweetId) throw new Error("URL 里没有 status/<id>");

  let fetcher: Awaited<ReturnType<typeof createTweetJsonFetcher>> | undefined;
  try {
    console.log("抓取推文...");
    fetcher = await createTweetJsonFetcher();
    const json = await fetcher.fetch(url);
    const { post, hasVideo, rawMediaUrls } = extract(json, tweetId, url);

    const folder = resolveFolder(post);
    const shouldTranslate = postBodyNeedsTranslation(post);
    console.log(`翻译 ${shouldTranslate ? post.text_en.length : 0} 段...`);
    await translateAndPersistPost(post, folder, undefined, { bodyOnly: true });

    // 下图片 + 头像
    for (const { url: u, file, avatar } of rawMediaUrls) {
      if (!u) continue;
      const dest = path.join(folder, file);
      const src = avatar ? u.replace(/_normal\./, "_400x400.") : u;
      try { download(src, dest); } catch (error) { rethrowXRoundStop(error); /* 跳过普通单张失败 */ }
    }
    downloadQuotedMedia(post.quoted, folder, download, MAX_VIDEO_BYTES);

    // 下视频(yt-dlp,自动跟随转推/合并 HLS)
    if (hasVideo) {
      console.log("yt-dlp 下载视频...");
      const base = ytdlpBase();
      const cookieFile = writeYtdlpCookies(getXCookies(), folder);
      let r: Awaited<ReturnType<typeof runVideoDownload>>;
      try {
        const shouldDownload = await shouldDownloadVideo(base, cookieFile, url);
        r = shouldDownload
        ? await runVideoDownload(base, [
          "--cookies", cookieFile,
          ...ytdlpProxyArgs(),
          "--max-filesize", String(MAX_VIDEO_BYTES),
          "--no-progress", "--no-playlist", "--merge-output-format", "mp4", "-f", "bv*+ba/best",
          "-o", path.join(folder, "media/video.%(ext)s"), url,
        ])
        : { status: 1, stdout: "", stderr: "" };
      } finally {
        try { fs.unlinkSync(cookieFile); } catch { /* ignore */ }
      }
      if (r.error) {
        console.warn(`yt-dlp 启动失败:${r.error.message}; PATH=${process.env.PATH ?? ""}`);
      }
      const videoFile = path.join(folder, "media/video.mp4");
      const downloaded = r.status === 0 && fs.existsSync(videoFile);
      if (downloaded && fs.statSync(videoFile).size > MAX_VIDEO_BYTES) {
        console.warn(`视频实际大小 ${formatBytes(fs.statSync(videoFile).size)},超过上限 ${formatBytes(MAX_VIDEO_BYTES)},删除并跳过`);
        cleanupVideoFiles(folder);
      }
      if (r.status !== 0 || !fs.existsSync(videoFile)) {
        post.media = post.media.filter(m => m.type !== "video" && m.type !== "animated_gif");
        cleanupVideoFiles(folder);
        console.warn("视频下载失败或超过大小上限,已跳过本地视频并从 post.json media 中移除");
      }
    }

    writePostFiles(post, folder, { preserveContext: true });

    try {
      const repaired = await repairContextBatch({ root: LIBRARY_ROOT, postIds: [post.tweet_id], limit: 1, fetcher });
      console.log(`上下文补齐: ${JSON.stringify(repaired)}`);
    } catch (error) {
      rethrowXRoundStop(error);
      console.warn(`正文已保存，上下文留待后续补齐: ${error}`);
    }

    console.log(`\n✅ 采集完成:${folder}`);
    const imageCount = post.media.filter(m => m.type === "photo" || m.type === "article_cover" || m.type === "article_image").length;
    console.log(`   content.md / post.json / media/(图 ${imageCount}${hasVideo ? " + 视频" : ""})`);

    // Rendering starts a separate process. Don't keep a finished capture
    // browser open during synchronous cover work.
    await fetcher.close();
    fetcher = undefined;
    renderCover(folder);
    return folder;
  } finally {
    if (fetcher) await fetcher.close();
  }
}

// 注意:不用 `require.main === module`——collect.ts 既被 monitor import、又经 ncc 单独打包成
// dist/collect/index.js;ncc 打包后该守卫会失稳(入口模块判断不准 → 整包静默空转、exit 0
// 不采集,monitor 却当成功推进水位 → 丢素材)。改判「被执行的脚本是不是 collect 入口」,稳。
if (/collect[/\\]index/.test(process.argv[1] ?? "")) {
  // monitor owns the IPC pipe. Even SIGKILL of monitor closes its end.
  if (process.channel) {
    process.once("disconnect", () => process.exit(1));
    process.channel.unref();
  }
  const url = process.argv[2];
  if (!url || !/x\.com|twitter\.com/.test(url)) {
    console.error("用法: node collect.js <x.com 推文 URL>");
    process.exit(1);
  }
  collect(url).catch(e => {
    console.error(e);
    process.exit(e instanceof XCooldownError ? X_RATE_LIMIT_EXIT_CODE
      : e instanceof TweetUnavailableError ? TWEET_UNAVAILABLE_EXIT_CODE : 1);
  });
}
