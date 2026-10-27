import "dotenv/config";
import { execSync, spawnSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import puppeteer, { CookieParam } from "puppeteer-core";
import { translateWithCodex } from "./codex-translator";
import { captureTweetJson, TweetUnavailableError, TWEET_UNAVAILABLE_EXIT_CODE } from "./tweet-json-fetcher";
import { MediaItem, PostData, QuotedPost, ReplyToPost } from "./types";
import { referenceAuthor, extractQuotedPost, downloadQuotedMedia } from "./referenced-post";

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

function findRoot(dir: string): string {
  if (fs.existsSync(path.join(dir, ".env.example"))) return dir;
  const parent = path.dirname(dir);
  return parent !== dir ? findRoot(parent) : dir;
}
const ROOT = findRoot(__dirname);

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const COOKIES_DB =
  process.env.COOKIES_DB ?? path.join(process.env.HOME!, "Library/Application Support/Google/Chrome/Default/Cookies");
const LIBRARY_ROOT = process.env.LIBRARY ?? path.join(process.env.HOME!, "wechat-vault/微信公众号/素材库");
const TARGET_LANG = process.env.TARGET_LANG ?? "zh";
const DEFAULT_MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const MAX_VIDEO_BYTES = (() => {
  const raw = process.env.X_COLLECT_MAX_VIDEO_BYTES ?? process.env.X_COLLECT_MAX_VIDEO_MB;
  if (!raw) return DEFAULT_MAX_VIDEO_BYTES;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_VIDEO_BYTES;
  return raw === process.env.X_COLLECT_MAX_VIDEO_MB ? Math.floor(n * 1024 * 1024) : Math.floor(n);
})();

// ---------- cookie(macOS Chrome 解密 / 或 cookies.json)----------

export function getXCookies(): CookieParam[] {
  const cookiesJson = path.join(ROOT, "cookies.json");
  if (fs.existsSync(cookiesJson)) {
    return JSON.parse(fs.readFileSync(cookiesJson, "utf8")) as CookieParam[];
  }
  const password = execSync("security find-generic-password -wa 'Chrome'", {
    stdio: ["pipe", "pipe", "ignore"],
  }).toString().trim();
  const key = crypto.pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
  const iv = Buffer.alloc(16, 0x20);
  function decrypt(buf: Buffer): string {
    if (!buf || buf.length < 4) return "";
    if (buf.slice(0, 3).toString() !== "v10") return buf.toString("utf8");
    try {
      const d = crypto.createDecipheriv("aes-128-cbc", key, iv);
      const dec = Buffer.concat([d.update(buf.slice(3)), d.final()]);
      const text = dec.slice(32).toString("utf8");
      return text || dec.toString("utf8");
    } catch { return ""; }
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "x-collect-cookies-"));
  try {
    const tmp = path.join(tmpDir, "Cookies");
    fs.copyFileSync(COOKIES_DB, tmp);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Database = require("better-sqlite3") as typeof import("better-sqlite3");
    const db = new Database(tmp, { readonly: true });
    try {
      const rows = db.prepare(`
        SELECT name, encrypted_value, host_key, path, is_secure, is_httponly, samesite
        FROM cookies WHERE host_key LIKE '%.x.com' OR host_key = 'x.com'
          OR host_key LIKE '%.twitter.com' OR host_key = 'twitter.com'`).all() as any[];
      const ss: Record<number | string, "Strict" | "Lax" | "None"> = { "-1": "None", 0: "None", 1: "Lax", 2: "Strict" };
      return rows
        .map((r: any) => ({
          name: r.name, value: decrypt(r.encrypted_value), domain: r.host_key,
          path: r.path || "/", httpOnly: Boolean(r.is_httponly), secure: Boolean(r.is_secure),
          sameSite: ss[r.samesite] ?? "None",
        } as CookieParam))
        .filter((c: CookieParam) => c.value && c.name);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------- 工具 ----------

// 用 curl 下载:它认 http(s)_proxy(国内 pbs.twimg.com 直连被墙,必须走代理),-L 跟跳转。
function download(url: string, dest: string, maxBytes?: number): void {
  const r = spawnSync("curl", ["-fsL", "--max-time", "60",
    ...(maxBytes ? ["--max-filesize", String(maxBytes)] : []), url, "-o", dest], { stdio: "ignore" });
  if (r.status !== 0 || !fs.existsSync(dest) || fs.statSync(dest).size === 0
    || (maxBytes !== undefined && fs.statSync(dest).size > maxBytes)) {
    throw new Error(`下载失败:${url}`);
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

function shouldDownloadVideo(base: string[], cookieFile: string, url: string): boolean {
  const r = spawnSync(base[0], [
    ...base.slice(1),
    "--cookies", cookieFile,
    ...ytdlpProxyArgs(),
    "--no-playlist", "--dump-single-json", "--skip-download", url,
  ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function deepFind(obj: any, tweetId: string): any {
  if (!obj || typeof obj !== "object") return null;
  if (obj.__typename === "Tweet" && obj.rest_id === tweetId) return obj;
  if (obj.__typename === "TweetWithVisibilityResults" && obj.tweet?.rest_id === tweetId) return obj.tweet;
  for (const v of Object.values(obj)) {
    const f = deepFind(v, tweetId);
    if (f) return f;
  }
  return null;
}

function toParagraphs(fullText: string): string[] {
  return fullText
    .replace(/https:\/\/t\.co\/\S+/g, "")
    .trim()
    .split(/\n\n+/)
    .map(s => s.replace(/\n/g, " ").trim())
    .filter(Boolean);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function unwrap(result: any): any {
  return result?.tweet ?? result;
}

// 长推优先 note_tweet 全文,否则 legacy.full_text(短推)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function tweetText(tw: any): string {
  return tw?.note_tweet?.note_tweet_results?.result?.text ?? tw?.legacy?.full_text ?? "";
}

interface RawMediaDownload {
  url: string;
  file: string;
  avatar?: boolean;
}

interface ArticleExtracted {
  text_en: string[];
  content_md: string[];
  cover_text_zh: string[];
  media: MediaItem[];
  rawMediaUrls: RawMediaDownload[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function articleResult(tw: any): any {
  return tw?.article?.article_results?.result ?? null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function draftEntity(entityMap: any, key: number | string): any {
  if (!entityMap) return null;
  if (Array.isArray(entityMap)) {
    const item = entityMap.find((e: any) => String(e?.key) === String(key));
    return item?.value ?? item ?? null;
  }
  return entityMap[String(key)]?.value ?? entityMap[String(key)] ?? entityMap[key] ?? null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function firstEntity(block: any, entityMap: any): any {
  const key = block?.entityRanges?.[0]?.key;
  return key === undefined ? null : draftEntity(entityMap, key);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mediaIdsFromEntity(entity: any): string[] {
  const data = entity?.data ?? {};
  const items = Array.isArray(data.mediaItems) ? data.mediaItems : [];
  const ids: string[] = items
    .map((item: any) => item?.mediaId ?? item?.media_id ?? item?.mediaKey ?? item?.media_key)
    .filter(Boolean)
    .map(String);
  const direct = data.mediaId ?? data.media_id ?? data.mediaKey ?? data.media_key ?? data.id;
  if (direct) ids.push(String(direct));
  return [...new Set(ids)];
}

function articleImageFile(idx: number): string {
  return `media/article${idx}.jpg`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function articleMediaMap(article: any): Map<string, string> {
  const map = new Map<string, string>();
  const entries = [article?.cover_media, ...(article?.media_entities ?? [])];
  for (const item of entries) {
    const url = item?.media_info?.original_img_url;
    if (!url) continue;
    for (const key of [item.media_id, item.media_key, item.id]) {
      if (key) map.set(String(key), url);
    }
  }
  return map;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractArticle(article: any): ArticleExtracted | null {
  if (!article) return null;

  const text_en: string[] = [];
  const content_md: string[] = [];
  const cover_text_zh: string[] = [];
  const media: MediaItem[] = [];
  const rawMediaUrls: RawMediaDownload[] = [];
  const mediaById = articleMediaMap(article);
  const fileByMediaId = new Map<string, string>();
  let articleImageIdx = 0;

  const title = String(article.title ?? "").trim();
  if (title) {
    text_en.push(title);
    content_md.push(`### ${title}`);
    cover_text_zh.push(title);
  }

  const coverUrl = article.cover_media?.media_info?.original_img_url;
  if (coverUrl) {
    const file = "media/article-cover.jpg";
    media.push({ type: "article_cover", file, source_url: coverUrl });
    rawMediaUrls.push({ url: coverUrl, file });
    content_md.push(`![article_cover](${file})`);
  }

  const entityMap = article.content_state?.entityMap;
  const blocks: any[] = Array.isArray(article.content_state?.blocks) ? article.content_state.blocks : [];
  const pushArticleImage = (mediaId: string, url: string): string => {
    const existing = fileByMediaId.get(mediaId);
    if (existing) return existing;
    const file = articleImageFile(++articleImageIdx);
    fileByMediaId.set(mediaId, file);
    media.push({ type: "article_image", file, source_url: url });
    rawMediaUrls.push({ url, file });
    return file;
  };

  for (const block of blocks) {
    const type = String(block?.type ?? "");
    const text = String(block?.text ?? "").trim();
    if (type === "atomic") {
      const entity = firstEntity(block, entityMap);
      if (entity?.type === "MEDIA") {
        for (const mediaId of mediaIdsFromEntity(entity)) {
          const url = mediaById.get(mediaId) ?? mediaById.get(`3_${mediaId}`);
          if (!url) continue;
          const file = pushArticleImage(mediaId, url);
          content_md.push(`![article_image-${articleImageIdx}](${file})`);
        }
      } else if (entity?.type === "MARKDOWN") {
        const markdown = String(entity?.data?.markdown ?? "").trim();
        if (markdown) content_md.push(markdown);
      }
      continue;
    }
    if (!text) continue;

    text_en.push(text);
    if (cover_text_zh.length < 5) cover_text_zh.push(text);

    if (type === "header-one" || type === "header-two") {
      content_md.push(`### ${text}`);
    } else if (type === "unordered-list-item") {
      content_md.push(`- ${text}`);
    } else if (type === "ordered-list-item") {
      content_md.push(`1. ${text}`);
    } else {
      content_md.push(text);
    }
  }

  for (const item of article.media_entities ?? []) {
    const mediaId = item?.media_id ? String(item.media_id) : "";
    const url = item?.media_info?.original_img_url;
    if (!mediaId || !url || fileByMediaId.has(mediaId)) continue;
    const file = pushArticleImage(mediaId, url);
    content_md.push(`![article_image-${articleImageIdx}](${file})`);
  }

  if (text_en.length === 0 && content_md.length === 0 && media.length === 0) return null;
  return { text_en, content_md, cover_text_zh, media, rawMediaUrls };
}

async function translate(paragraphs: string[]): Promise<string[]> {
  if (paragraphs.length === 0) return [];
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await translateWithCodex(paragraphs, { targetLang: TARGET_LANG });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("翻译失败");
}

// ---------- 抓取 ----------

export interface TweetJsonFetcher {
  fetch(url: string): Promise<unknown>;
  close(): Promise<void>;
}

export async function createTweetJsonFetcher(): Promise<TweetJsonFetcher> {
  const cookies = getXCookies();
  console.log(`注入 ${cookies.length} 个 x.com cookie`);
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  return {
    async fetch(url: string): Promise<unknown> {
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 900 });
      for (const cookie of cookies) { try { await page.setCookie(cookie); } catch { /* skip */ } }

      try {
        return await captureTweetJson(page, url, deepFind);
      } finally {
        await page.close().catch(() => {});
      }
    },
    close: () => browser.close(),
  };
}

export async function fetchTweetJson(url: string): Promise<unknown> {
  const fetcher = await createTweetJsonFetcher();
  try {
    return await fetcher.fetch(url);
  } finally {
    await fetcher.close();
  }
}

// ---------- 解析(漏点修复都在这)----------

interface Extracted {
  post: PostData;
  hasVideo: boolean;
  rawMediaUrls: RawMediaDownload[]; // 待下载的图
}

// X 的回复对象本身带直接父帖 id；TweetDetail 通常还会把父帖对象放在同一响应中。
// 这里只保留展示原文和原帖图片所需字段，避免把整份 GraphQL 响应写进素材库。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extractReplyToPost(rootJson: any, tweetId: string): ReplyToPost | null {
  const node = deepFind(rootJson, tweetId);
  if (!node) return null;
  const source = unwrap(node);
  const legacy = source?.legacy ?? {};
  const author = referenceAuthor(source?.core?.user_results?.result);
  const article = extractArticle(articleResult(source));
  const text = article?.text_en ?? toParagraphs(tweetText(source));
  const parentMedia: unknown = legacy.extended_entities?.media ?? legacy.entities?.media ?? [];
  const photoUrls = Array.isArray(parentMedia)
    ? parentMedia.filter(item => item?.type === "photo")
      .map(item => item.media_url_https)
      .filter((url): url is string => typeof url === "string"
        && /^https:\/\/pbs\.twimg\.com\/media\/[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp)$/.test(url))
    : [];
  const media = [...new Set(photoUrls)].slice(0, 4)
    .map(source_url => ({ type: "photo" as const, source_url }));
  if (!author || (text.length === 0 && media.length === 0)) return null;
  return {
    tweet_id: String(source.rest_id ?? tweetId),
    url: `https://x.com/${author.handle.slice(1)}/status/${source.rest_id ?? tweetId}`,
    created_at: String(legacy.created_at ?? ""),
    author,
    text_en: text,
    text_zh: [],
    source_lang: String(legacy.lang ?? ""),
    ...(media.length ? { media } : {}),
  };
}

export async function fetchReplyToPost(
  tweetId: string,
  fetchJson: (url: string) => Promise<unknown> = fetchTweetJson,
): Promise<ReplyToPost | null> {
  const id = String(tweetId ?? "").trim();
  if (!/^\d{1,20}$/.test(id)) return null;
  const json = await fetchJson(`https://x.com/i/status/${id}`);
  return extractReplyToPost(json, id);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extract(rootJson: any, tweetId: string, url: string): Extracted {
  const node = deepFind(rootJson, tweetId);
  if (!node) throw new Error("响应里找不到该推文");

  // 转推:解包成原推(内容/媒体/指标都用原推)
  const rtResult = node.legacy?.retweeted_status_result?.result;
  const isRetweet = !!rtResult;
  const src = isRetweet ? unwrap(rtResult) : node;

  const userResult = src.core?.user_results?.result ?? node.core?.user_results?.result;
  const user = userResult?.core ?? userResult?.legacy ?? {};
  const avatarUrl: string =
    userResult?.avatar?.image_url ?? userResult?.legacy?.profile_image_url_https ?? "";

  const legacy = src.legacy ?? {};
  const article = extractArticle(articleResult(src));
  const text_en = article?.text_en ?? toParagraphs(tweetText(src));
  const replyToTweetId = legacy.in_reply_to_status_id_str
    ? String(legacy.in_reply_to_status_id_str)
    : null;

  // 引用推
  const qResult = src.quoted_status_result?.result;
  let quoted: QuotedPost | null = null;
  if (qResult) {
    const q = unwrap(qResult);
    const quotedArticle = extractArticle(articleResult(q));
    quoted = extractQuotedPost(q, quotedArticle?.text_en ?? toParagraphs(tweetText(q)), quotedArticle?.media);
  }

  // 媒体:图记 url 待下;视频/GIF 标记走 yt-dlp
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mediaArr: any[] = legacy.extended_entities?.media ?? legacy.entities?.media ?? [];
  const media: MediaItem[] = [];
  const rawMediaUrls: RawMediaDownload[] = [];
  let hasVideo = false;
  let photoIdx = 0;
  for (const m of mediaArr) {
    if (m.type === "photo") {
      photoIdx += 1;
      const file = `media/photo${photoIdx}.jpg`;
      media.push({ type: "photo", file, source_url: m.media_url_https });
      rawMediaUrls.push({ url: m.media_url_https, file });
    } else if (m.type === "video" || m.type === "animated_gif") {
      hasVideo = true;
      media.push({ type: m.type, file: "media/video.mp4" });
    }
  }

  if (article) {
    media.push(...article.media);
    rawMediaUrls.push(...article.rawMediaUrls);
  }

  const post: PostData = {
    // 转推用原推的 rest_id(而非 URL 里的转推 id),让转推与原推落到同一文件夹去重;非转推时 src 即本推,二者一致
    tweet_id: src.rest_id ?? node.rest_id ?? tweetId,
    url,
    created_at: legacy.created_at ?? "",
    author: { name: user.name ?? "", handle: "@" + (user.screen_name ?? ""), avatar: "media/avatar.jpg" },
    text_en,
    text_zh: [],
    content_md: article?.content_md,
    cover_text_zh: article?.cover_text_zh,
    source_lang: legacy.lang ?? "",
    metrics: {
      views: parseInt(src.views?.count ?? "0", 10) || 0,
      reply: legacy.reply_count ?? 0,
      retweet: legacy.retweet_count ?? 0,
      like: legacy.favorite_count ?? 0,
    },
    is_retweet: isRetweet,
    is_reply: Boolean(replyToTweetId),
    reply_to_tweet_id: replyToTweetId,
    reply_to: replyToTweetId ? extractReplyToPost(rootJson, replyToTweetId) : null,
    quoted,
    media,
    target_lang: TARGET_LANG,
  };
  return { post, hasVideo, rawMediaUrls: [...rawMediaUrls, { url: avatarUrl, file: "media/avatar.jpg", avatar: true }] };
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

function resolveFolder(post: PostData): string {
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

function writeContentMd(post: PostData, folder: string): void {
  const labels = { time: "时间", views: "浏览", replies: "回复", retweets: "转发", likes: "点赞" };
  const originalBody = (post.content_md?.length ? post.content_md : post.text_en).join("\n\n");
  const translatedBody = post.text_zh.length
    ? post.text_zh.join("\n\n")
    : (isSameTargetLang(post.source_lang, TARGET_LANG, post.text_en) && TARGET_LANG === "zh"
      ? "原文已是中文。"
      : (post.translation?.status === "pending" ? "（译文待补，英文原文已保存。）" : ""));
  const replyToOriginal = post.reply_to?.text_en.join("\n\n") ?? "";
  const replyToTranslation = post.reply_to?.text_zh?.join("\n\n") ?? "";
  const md = `# ${post.author.name} (${post.author.handle})${post.is_retweet ? "  · 转推" : ""}

**${labels.time}：** ${post.created_at}
**${labels.views}：** ${post.metrics.views} · **${labels.replies}：** ${post.metrics.reply} · **${labels.retweets}：** ${post.metrics.retweet} · **${labels.likes}：** ${post.metrics.like}
**URL：** ${post.url}

---

## 原文

${originalBody}

${post.reply_to ? `## 回复的原帖（原文）${post.reply_to.author.handle}\n\n${replyToOriginal}\n\n${replyToTranslation ? `## 回复的原帖（译文）\n\n${replyToTranslation}\n\n` : ""}` : ""}

## 译文

${translatedBody}
${post.quoted ? `\n## 引用推 ${post.quoted.author}\n\n${post.quoted.text_en.join("\n\n")}\n${
    post.quoted.text_zh?.length ? `\n### 引用推译文\n\n${post.quoted.text_zh.join("\n\n")}\n` : ""}${
    post.quoted.media?.length ? `\n### 引用推媒体\n\n${post.quoted.media.map(item => `- ${item.type}: ${item.file || item.source_url || "暂不可用"}`).join("\n")}\n` : ""}` : ""}${
    post.media.length ? `\n## 媒体\n\n${post.media.map(m => `- ${m.type}: ${m.file}`).join("\n")}\n` : ""
  }`;
  fs.writeFileSync(path.join(folder, "content.md"), md);
}

function writePostFiles(post: PostData, folder: string): void {
  const postPath = path.join(folder, "post.json");
  const tempPath = path.join(folder, `.post.json.${process.pid}.tmp`);
  fs.writeFileSync(tempPath, `${JSON.stringify(post, null, 2)}\n`);
  fs.renameSync(tempPath, postPath);
  writeContentMd(post, folder);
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

function renderCover(folder: string): void {
  const entry = findCoverEntry();
  if (!entry) {
    console.warn("   未找到 x-cover(可设 X_COVER_DIR 指向其目录),跳过封面");
    return;
  }
  console.log("生成封面...");
  const r = spawnSync("node", [entry, folder], { stdio: "inherit", env: process.env });
  if (r.status === 0 && fs.existsSync(path.join(folder, "cover.png"))) {
    console.log("   cover.png ✅");
  } else {
    console.warn("   封面生成失败(跳过,不影响采集)");
  }
}

function isSameTargetLang(sourceLang: string | undefined, targetLang: string, paragraphs: string[]): boolean {
  const source = (sourceLang ?? "").toLowerCase();
  const target = targetLang.toLowerCase();
  if (source && (source === target || source.startsWith(`${target}-`))) return true;
  if (target === "zh" && ["zh", "zh-cn", "zh-hans", "zh-hant", "zho", "chi"].includes(source)) return true;
  if (target !== "zh") return false;

  const sample = paragraphs.slice(0, 8).join("");
  const hanCount = (sample.match(/[\u3400-\u9fff]/g) ?? []).length;
  return hanCount >= 20;
}

export function replyToNeedsTranslation(replyTo: ReplyToPost | QuotedPost | null | undefined): boolean {
  if (!replyTo || !Array.isArray(replyTo.text_en) || replyTo.text_en.length === 0) return false;
  const translated = Array.isArray(replyTo.text_zh) ? replyTo.text_zh : [];
  if (
    translated.length === replyTo.text_en.length
    && translated.every(paragraph => String(paragraph ?? "").trim().length > 0)
  ) return false;
  return !isSameTargetLang(replyTo.source_lang, TARGET_LANG, replyTo.text_en);
}

export async function translateReplyToPost(
  replyTo: ReplyToPost | null,
  translateParagraphs: (paragraphs: string[]) => Promise<string[]> = translate,
): Promise<ReplyToPost | null> {
  if (!replyTo) return null;
  if (!replyToNeedsTranslation(replyTo)) {
    return {
      ...replyTo,
      text_zh: Array.isArray(replyTo.text_zh) ? replyTo.text_zh : [],
    };
  }
  return {
    ...replyTo,
    text_zh: await translateParagraphs(replyTo.text_en),
  };
}

function hasCompleteTranslation(source: string[], translated: string[]): boolean {
  return source.length > 0
    && translated.length === source.length
    && translated.every(paragraph => String(paragraph ?? "").trim().length > 0);
}

function postBodyNeedsTranslation(post: PostData): boolean {
  if (post.text_en.length === 0 || isSameTargetLang(post.source_lang, TARGET_LANG, post.text_en)) return false;
  return !hasCompleteTranslation(post.text_en, post.text_zh);
}

function translationErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/\s+/g, " ").trim().slice(0, 500) || "翻译失败";
}

export async function translateAndPersistPost(
  post: PostData,
  folder: string,
  translateParagraphs: (paragraphs: string[]) => Promise<string[]> = translate,
): Promise<void> {
  const bodyNeedsTranslation = postBodyNeedsTranslation(post);
  const parentNeedsTranslation = replyToNeedsTranslation(post.reply_to);
  const quoteNeedsTranslation = replyToNeedsTranslation(post.quoted);
  const alreadyTranslated = hasCompleteTranslation(post.text_en, post.text_zh)
    || Boolean(post.reply_to && hasCompleteTranslation(post.reply_to.text_en, post.reply_to.text_zh))
    || Boolean(post.quoted && hasCompleteTranslation(post.quoted.text_en, post.quoted.text_zh || []));
  const needsTranslation = bodyNeedsTranslation || parentNeedsTranslation || quoteNeedsTranslation;
  const translationRequired = needsTranslation || alreadyTranslated;

  post.translation = {
    status: needsTranslation ? "pending" : (translationRequired ? "complete" : "not_required"),
    target_lang: TARGET_LANG,
    ...(needsTranslation ? { attempted_at: new Date().toISOString() } : {}),
  };
  writePostFiles(post, folder);

  if (!needsTranslation) return;

  try {
    if (bodyNeedsTranslation) post.text_zh = await translateParagraphs(post.text_en);
    if (parentNeedsTranslation && post.reply_to) {
      post.reply_to = await translateReplyToPost(post.reply_to, translateParagraphs);
    }
    if (quoteNeedsTranslation && post.quoted) post.quoted.text_zh = await translateParagraphs(post.quoted.text_en);
    post.translation = {
      status: "complete",
      target_lang: TARGET_LANG,
      attempted_at: new Date().toISOString(),
    };
    writePostFiles(post, folder);
  } catch (error) {
    post.translation = {
      status: "pending",
      target_lang: TARGET_LANG,
      attempted_at: new Date().toISOString(),
      error: translationErrorMessage(error),
    };
    writePostFiles(post, folder);
    throw error;
  }
}

export async function collect(url: string): Promise<string> {
  const tweetId = url.match(/status\/(\d+)/)?.[1];
  if (!tweetId) throw new Error("URL 里没有 status/<id>");

  console.log("抓取推文...");
  const json = await fetchTweetJson(url);
  const { post, hasVideo, rawMediaUrls } = extract(json, tweetId, url);

  if (post.reply_to_tweet_id && !post.reply_to) {
    console.log("抓取回复原帖...");
    try {
      post.reply_to = await fetchReplyToPost(post.reply_to_tweet_id);
    } catch (error) {
      console.warn(`   原帖暂不可用: ${error}`);
    }
  }

  const folder = resolveFolder(post);
  const shouldTranslate = postBodyNeedsTranslation(post);
  const replyToParagraphs = replyToNeedsTranslation(post.reply_to) ? post.reply_to!.text_en.length : 0;
  console.log(`翻译 ${shouldTranslate ? post.text_en.length : 0} 段...`);
  console.log(`翻译回复原帖 ${replyToParagraphs} 段...`);
  console.log(`翻译引用原帖 ${replyToNeedsTranslation(post.quoted) ? post.quoted!.text_en.length : 0} 段...`);
  await translateAndPersistPost(post, folder);

  // 下图片 + 头像
  for (const { url: u, file, avatar } of rawMediaUrls) {
    if (!u) continue;
    const dest = path.join(folder, file);
    const src = avatar ? u.replace(/_normal\./, "_400x400.") : u;
    try { download(src, dest); } catch { /* 跳过单张失败 */ }
  }
  downloadQuotedMedia(post.quoted, folder, download, MAX_VIDEO_BYTES);

  // 下视频(yt-dlp,自动跟随转推/合并 HLS)
  if (hasVideo) {
    console.log("yt-dlp 下载视频...");
    const base = ytdlpBase();
    const cookieFile = writeYtdlpCookies(getXCookies(), folder);
    const shouldDownload = shouldDownloadVideo(base, cookieFile, url);
    const r = shouldDownload
      ? spawnSync(base[0], [
        ...base.slice(1),
        "--cookies", cookieFile,
        ...ytdlpProxyArgs(),
        "--max-filesize", String(MAX_VIDEO_BYTES),
        "--no-progress", "--no-playlist", "--merge-output-format", "mp4", "-f", "bv*+ba/best",
        "-o", path.join(folder, "media/video.%(ext)s"), url,
      ], { stdio: "inherit" })
      : { status: 1, error: undefined };
    try { fs.unlinkSync(cookieFile); } catch { /* ignore */ }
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

  writePostFiles(post, folder);

  console.log(`\n✅ 采集完成:${folder}`);
  const imageCount = post.media.filter(m => m.type === "photo" || m.type === "article_cover" || m.type === "article_image").length;
  console.log(`   content.md / post.json / media/(图 ${imageCount}${hasVideo ? " + 视频" : ""})`);

  renderCover(folder);
  return folder;
}

// 注意:不用 `require.main === module`——collect.ts 既被 monitor import、又经 ncc 单独打包成
// dist/collect/index.js;ncc 打包后该守卫会失稳(入口模块判断不准 → 整包静默空转、exit 0
// 不采集,monitor 却当成功推进水位 → 丢素材)。改判「被执行的脚本是不是 collect 入口」,稳。
if (/collect[/\\]index/.test(process.argv[1] ?? "")) {
  const url = process.argv[2];
  if (!url || !/x\.com|twitter\.com/.test(url)) {
    console.error("用法: node collect.js <x.com 推文 URL>");
    process.exit(1);
  }
  collect(url).catch(e => { console.error(e); process.exit(e instanceof TweetUnavailableError ? TWEET_UNAVAILABLE_EXIT_CODE : 1); });
}
