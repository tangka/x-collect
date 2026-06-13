import "dotenv/config";
import { execSync, spawnSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as https from "https";
import * as os from "os";
import * as path from "path";
import puppeteer, { CookieParam } from "puppeteer-core";
import { MediaItem, PostData, QuotedPost } from "./types";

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
const LANG_NAMES: Record<string, string> = {
  zh: "Chinese", ja: "Japanese", ko: "Korean", fr: "French",
  de: "German", es: "Spanish", pt: "Portuguese", ru: "Russian", ar: "Arabic",
};
const TARGET_LANG_NAME = LANG_NAMES[TARGET_LANG] ?? TARGET_LANG;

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
  const tmp = "/tmp/_chrome_cookies_collect.db";
  fs.copyFileSync(COOKIES_DB, tmp);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require("better-sqlite3") as typeof import("better-sqlite3");
  const db = new Database(tmp, { readonly: true });
  const rows = db.prepare(`
    SELECT name, encrypted_value, host_key, path, is_secure, is_httponly, samesite
    FROM cookies WHERE host_key LIKE '%.x.com' OR host_key = 'x.com'
      OR host_key LIKE '%.twitter.com' OR host_key = 'twitter.com'`).all() as any[];
  db.close();
  const ss: Record<number | string, "Strict" | "Lax" | "None"> = { "-1": "None", 0: "None", 1: "Lax", 2: "Strict" };
  return rows
    .map((r: any) => ({
      name: r.name, value: decrypt(r.encrypted_value), domain: r.host_key,
      path: r.path || "/", httpOnly: Boolean(r.is_httponly), secure: Boolean(r.is_secure),
      sameSite: ss[r.samesite] ?? "None",
    } as CookieParam))
    .filter((c: CookieParam) => c.value && c.name);
}

// ---------- 工具 ----------

// 用 curl 下载:它认 http(s)_proxy(国内 pbs.twimg.com 直连被墙,必须走代理),-L 跟跳转。
function download(url: string, dest: string): void {
  const r = spawnSync("curl", ["-sL", "--max-time", "60", url, "-o", dest], { stdio: "ignore" });
  if (r.status !== 0 || !fs.existsSync(dest) || fs.statSync(dest).size === 0) {
    throw new Error(`下载失败:${url}`);
  }
}

// yt-dlp 调用方式:优先 PATH 上的 yt-dlp(Docker 容器装的),否则 uvx yt-dlp(本机)
function ytdlpBase(): string[] {
  return spawnSync("which", ["yt-dlp"]).status === 0 ? ["yt-dlp"] : ["uvx", "yt-dlp"];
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

async function translate(paragraphs: string[]): Promise<string[]> {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey || paragraphs.length === 0) return [];
  const input = paragraphs.map((p, i) => `[${i + 1}] ${p}`).join("\n\n");
  const body = JSON.stringify({
    model: "deepseek-chat",
    max_tokens: 2048,
    messages: [{
      role: "user",
      content: `Translate the following tweet paragraphs into ${TARGET_LANG_NAME}. Keep paragraph numbers. Leave technical terms (Codex, ChatGPT, token, etc.) in English. Output only the translation, no explanations.\n\n${input}`,
    }],
  });
  const raw = await new Promise<string>((resolve, reject) => {
    const req = https.request(
      { hostname: "api.deepseek.com", path: "/chat/completions", method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` } },
      res => { const chunks: Buffer[] = []; res.on("data", (c: Buffer) => { chunks.push(c); }); res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8"))); });
    req.on("error", reject); req.write(body); req.end();
  });
  const text: string = JSON.parse(raw).choices?.[0]?.message?.content ?? "";
  return text.split(/(?=\[\d+\])/).map(s => s.replace(/^\[\d+\]\s*/, "").trim()).filter(Boolean);
}

// ---------- 抓取 ----------

async function fetchTweetJson(url: string): Promise<unknown> {
  const cookies = getXCookies();
  console.log(`注入 ${cookies.length} 个 x.com cookie`);
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  for (const c of cookies) { try { await page.setCookie(c); } catch { /* skip */ } }

  let data: unknown = null;
  page.on("response", async (resp) => {
    const u = resp.url();
    if (!u.includes("TweetDetail") && !u.includes("TweetResultByRestId")) return;
    try { const j = await resp.json(); if (!data) data = j; } catch { /* ignore */ }
  });
  await page.goto(url, { waitUntil: "networkidle2", timeout: 30000 }).catch(() => {});
  for (let i = 0; i < 20 && !data; i++) await new Promise(r => setTimeout(r, 500));
  await browser.close();
  if (!data) throw new Error("没截获到 GraphQL 数据(登录态/限流?)");
  return data;
}

// ---------- 解析(漏点修复都在这)----------

interface Extracted {
  post: PostData;
  hasVideo: boolean;
  rawMediaUrls: { url: string; idx: number }[]; // 待下的图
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
  const text_en = toParagraphs(tweetText(src));

  // 引用推
  const qResult = src.quoted_status_result?.result ?? node.quoted_status_result?.result;
  let quoted: QuotedPost | null = null;
  if (qResult) {
    const q = unwrap(qResult);
    const qUser = q.core?.user_results?.result?.core ?? {};
    quoted = { author: "@" + (qUser.screen_name ?? ""), text_en: toParagraphs(tweetText(q)) };
  }

  // 媒体:图记 url 待下;视频/GIF 标记走 yt-dlp
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mediaArr: any[] = legacy.extended_entities?.media ?? legacy.entities?.media ?? [];
  const media: MediaItem[] = [];
  const rawMediaUrls: { url: string; idx: number }[] = [];
  let hasVideo = false;
  let photoIdx = 0;
  for (const m of mediaArr) {
    if (m.type === "photo") {
      photoIdx += 1;
      const file = `media/photo${photoIdx}.jpg`;
      media.push({ type: "photo", file, source_url: m.media_url_https });
      rawMediaUrls.push({ url: m.media_url_https, idx: photoIdx });
    } else if (m.type === "video" || m.type === "animated_gif") {
      hasVideo = true;
      media.push({ type: m.type, file: "media/video.mp4" });
    }
  }

  const post: PostData = {
    // 转推用原推的 rest_id(而非 URL 里的转推 id),让转推与原推落到同一文件夹去重;非转推时 src 即本推,二者一致
    tweet_id: src.rest_id ?? node.rest_id ?? tweetId,
    url,
    created_at: legacy.created_at ?? "",
    author: { name: user.name ?? "", handle: "@" + (user.screen_name ?? ""), avatar: "media/avatar.jpg" },
    text_en,
    text_zh: [],
    metrics: {
      views: parseInt(src.views?.count ?? "0", 10) || 0,
      reply: legacy.reply_count ?? 0,
      retweet: legacy.retweet_count ?? 0,
      like: legacy.favorite_count ?? 0,
    },
    is_retweet: isRetweet,
    quoted,
    media,
    target_lang: TARGET_LANG,
  };
  return { post, hasVideo, rawMediaUrls: [...rawMediaUrls, { url: avatarUrl, idx: -1 }] };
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
  const md = `# ${post.author.name} (${post.author.handle})${post.is_retweet ? "  · 转推" : ""}

**${labels.time}：** ${post.created_at}
**${labels.views}：** ${post.metrics.views} · **${labels.replies}：** ${post.metrics.reply} · **${labels.retweets}：** ${post.metrics.retweet} · **${labels.likes}：** ${post.metrics.like}
**URL：** ${post.url}

---

## 原文

${post.text_en.join("\n\n")}

## 译文

${post.text_zh.join("\n\n")}
${post.quoted ? `\n## 引用推 ${post.quoted.author}\n\n${post.quoted.text_en.join("\n\n")}\n` : ""}${
    post.media.length ? `\n## 媒体\n\n${post.media.map(m => `- ${m.type}: ${m.file}`).join("\n")}\n` : ""
  }`;
  fs.writeFileSync(path.join(folder, "content.md"), md);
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

export async function collect(url: string): Promise<string> {
  const tweetId = url.match(/status\/(\d+)/)?.[1];
  if (!tweetId) throw new Error("URL 里没有 status/<id>");

  console.log("抓取推文...");
  const json = await fetchTweetJson(url);
  const { post, hasVideo, rawMediaUrls } = extract(json, tweetId, url);

  console.log(`翻译 ${post.text_en.length} 段...`);
  post.text_zh = await translate(post.text_en);

  const folder = resolveFolder(post);

  // 下图片 + 头像
  for (const { url: u, idx } of rawMediaUrls) {
    if (!u) continue;
    const dest = idx === -1
      ? path.join(folder, "media/avatar.jpg")
      : path.join(folder, `media/photo${idx}.jpg`);
    const src = idx === -1 ? u.replace(/_normal\./, "_400x400.") : u;
    try { download(src, dest); } catch { /* 跳过单张失败 */ }
  }

  // 下视频(yt-dlp,自动跟随转推/合并 HLS)
  if (hasVideo) {
    console.log("yt-dlp 下载视频...");
    const base = ytdlpBase();
    const r = spawnSync(base[0], [
      ...base.slice(1),
      "--no-playlist", "--merge-output-format", "mp4", "-f", "bv*+ba/best",
      "-o", path.join(folder, "media/video.%(ext)s"), url,
    ], { stdio: "inherit" });
    if (r.status !== 0 || !fs.existsSync(path.join(folder, "media/video.mp4"))) {
      console.warn("视频下载失败(私有视频需 Chrome 登录态 / 检查代理);post.json 仍保留 media 记录");
    }
  }

  fs.writeFileSync(path.join(folder, "post.json"), JSON.stringify(post, null, 2));
  writeContentMd(post, folder);

  console.log(`\n✅ 采集完成:${folder}`);
  console.log(`   content.md / post.json / media/(图 ${post.media.filter(m => m.type === "photo").length}${hasVideo ? " + 视频" : ""})`);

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
  collect(url).catch(e => { console.error(e); process.exit(1); });
}
