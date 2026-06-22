import "dotenv/config";
import puppeteer from "puppeteer-core";
import * as path from "path";
import * as fs from "fs";
import { spawn } from "child_process";
import { getXCookies } from "./collect";

// Walk up from __dirname until we find .env.example (works for both dev and dist/monitor/)
function findRoot(dir: string): string {
  if (fs.existsSync(path.join(dir, ".env.example"))) return dir;
  const parent = path.dirname(dir);
  return parent !== dir ? findRoot(parent) : dir;
}
const ROOT = findRoot(__dirname);

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
// 订阅清单优先读 X_WATCHLIST(主项目持有),否则回退 skill 本地 watchlist.json
const WATCHLIST_FILE = process.env.X_WATCHLIST || path.join(ROOT, "watchlist.json");
// 主项目多账号运行时会传 X_SEEN_FILE,避免两个账号或旧独立 monitor 共用水位。
const SEEN_FILE = process.env.X_SEEN_FILE || path.join(ROOT, "data/seen.json");
const LIBRARY = process.env.LIBRARY ?? path.join(process.env.HOME!, "wechat-vault/微信公众号/素材库");
const KEEP_RECENT_DAYS = Number(process.env.X_COLLECT_KEEP_RECENT_DAYS ?? "7");

interface WatchlistEntry {
  username: string;
  note?: string;
}

interface Watchlist {
  accounts: WatchlistEntry[];
}

interface Tweet {
  id: string;
  url: string;
}

function normalizeUsername(raw: string): string {
  // Accept "https://x.com/username", "x.com/username", "@username", or plain "username"
  const match = raw.match(/(?:https?:\/\/)?(?:x|twitter)\.com\/([A-Za-z0-9_]+)/);
  if (match) return match[1];
  return raw.replace(/^@/, "");
}

function sameUsername(a: string, b: string): boolean {
  return normalizeUsername(a).toLowerCase() === normalizeUsername(b).toLowerCase();
}

function loadWatchlist(): Watchlist {
  if (!fs.existsSync(WATCHLIST_FILE)) {
    const example: Watchlist = {
      accounts: [
        { username: "ClaudeAI", note: "example — edit watchlist.json to add real accounts" },
      ],
    };
    fs.writeFileSync(WATCHLIST_FILE, JSON.stringify(example, null, 2));
    console.log("Created watchlist.json — edit it to add accounts, then re-run.");
    process.exit(0);
  }
  const wl = JSON.parse(fs.readFileSync(WATCHLIST_FILE, "utf8")) as Watchlist;
  wl.accounts = wl.accounts.map(a => ({ ...a, username: normalizeUsername(a.username) }));
  return wl;
}

function loadSeen(): Record<string, string> {
  try { return JSON.parse(fs.readFileSync(SEEN_FILE, "utf8")); } catch { return {}; }
}

function saveSeen(seen: Record<string, string>): void {
  fs.mkdirSync(path.dirname(SEEN_FILE), { recursive: true });
  fs.writeFileSync(SEEN_FILE, JSON.stringify(seen, null, 2));
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function dayName(d = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function createDayLibrary(): string {
  const dir = path.join(LIBRARY, dayName());
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cutoffDay(d = new Date()): string {
  const cutoff = new Date(d);
  cutoff.setHours(0, 0, 0, 0);
  cutoff.setDate(cutoff.getDate() - Math.max(KEEP_RECENT_DAYS - 1, 0));
  return dayName(cutoff);
}

function archiveOldDayLibraries(): void {
  if (!fs.existsSync(LIBRARY)) return;
  const cutoff = cutoffDay();
  const olderDir = path.join(LIBRARY, "_older");
  let moved = 0;

  for (const entry of fs.readdirSync(LIBRARY, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name) || entry.name >= cutoff) continue;
    const dayDir = path.join(LIBRARY, entry.name);
    fs.mkdirSync(olderDir, { recursive: true });
    for (const child of fs.readdirSync(dayDir)) {
      const src = path.join(dayDir, child);
      const dest = path.join(olderDir, child);
      if (fs.existsSync(dest)) {
        console.warn(`  archive skip existing: ${dest}`);
        continue;
      }
      fs.renameSync(src, dest);
      moved += 1;
    }
    if (fs.readdirSync(dayDir).length === 0) fs.rmdirSync(dayDir);
  }

  if (moved > 0) console.log(`Archived ${moved} old material folder(s) before ${cutoff} into _older`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function tweetFromResult(result: any, username: string): Tweet | null {
  if (!result) return null;
  const tweet = result.__typename === "TweetWithVisibilityResults" ? result.tweet : result;
  const id: string = tweet?.rest_id ?? tweet?.legacy?.id_str;
  const screenName: string =
    tweet?.core?.user_results?.result?.core?.screen_name ??
    tweet?.core?.user_results?.result?.legacy?.screen_name ??
    "";
  if (!id || (screenName && !sameUsername(screenName, username))) return null;
  return { id, url: `https://x.com/${screenName || username}/status/${id}` };
}

// X timeline entries are not stable: ordinary tweets usually sit at
// entry.content.itemContent.tweet_results, while media/module entries can be
// nested deeper. Walk each entry recursively, then filter back to the watched
// account so quoted tweets from other authors do not get pulled as top-level
// work.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function collectTweetsFromNode(node: any, username: string, tweets: Tweet[], seenIds: Set<string>): void {
  if (!node || typeof node !== "object") return;

  const tweet = tweetFromResult(node.tweet_results?.result, username);
  if (tweet && !seenIds.has(tweet.id)) {
    seenIds.add(tweet.id);
    tweets.push(tweet);
  }

  for (const value of Object.values(node)) {
    collectTweetsFromNode(value, username, tweets, seenIds);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractTweets(json: any, username: string): Tweet[] {
  const tweets: Tweet[] = [];
  const seenIds = new Set<string>();
  // X uses both timeline_v2 and timeline depending on endpoint variant
  const tl = json?.data?.user?.result;
  const instructions: unknown[] =
    (tl?.timeline_v2?.timeline ?? tl?.timeline?.timeline)?.instructions ?? [];

  for (const inst of instructions) collectTweetsFromNode(inst, username, tweets, seenIds);
  return tweets;
}

async function fetchTimeline(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  username: string
): Promise<{ tweets: Tweet[]; navFailed: boolean }> {
  const tweets: Tweet[] = [];
  let navFailed = false;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handler = async (response: any) => {
    const url: string = response.url();
    if (!url.includes("UserTweets") && !url.includes("UserTweetsAndReplies")) return;
    try {
      const json = await response.json();
      tweets.push(...extractTweets(json, username));
    } catch { /* ignore */ }
  };

  page.on("response", handler);
  // x.com keeps background requests alive, so "networkidle2" often never settles and
  // times out. "domcontentloaded" is enough — the response handler above captures the
  // UserTweets payload regardless, and the wait loop below gives it time to arrive.
  // A goto timeout must not abort: we may already have the data we need.
  try {
    await page.goto(`https://x.com/${username}`, { waitUntil: "domcontentloaded", timeout: 60000 });
  } catch (e) {
    navFailed = true;
    console.error(`  goto warning for @${username}: ${e}`);
  }

  // Switch to "Latest" tab to get chronological order instead of "Top" tweets
  try {
    const tabs = await page.$$('[role="tab"]');
    for (const tab of tabs) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const text: string = await tab.evaluate((el: any) => el.textContent ?? "");
      if (/latest|最新/i.test(text)) {
        tweets.length = 0; // discard top-tweets already captured
        await tab.click();
        await new Promise(r => setTimeout(r, 2000));
        break;
      }
    }
  } catch { /* no tabs, proceed */ }

  for (let i = 0; i < 20 && tweets.length === 0; i++) {
    await new Promise(r => setTimeout(r, 500));
  }
  page.off("response", handler);

  return { tweets, navFailed };
}

function processUrl(url: string, library: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [path.join(ROOT, "dist/collect/index.js"), url], {
      cwd: ROOT,
      stdio: "inherit",
      env: { ...process.env, LIBRARY: library },
    });
    child.on("close", code =>
      code === 0 ? resolve() : reject(new Error(`exit ${code}`))
    );
  });
}

const PROCESS_RETRIES = 3;                       // attempts after the first try
const RETRY_BACKOFF_MS = [5000, 15000, 30000];   // wait before each retry
const THROTTLE_MS = 4000;                        // pause between tweets to ease rate limits

// x.com intermittently drops connections (ERR_CONNECTION_CLOSED / nav timeout),
// especially under the burst of requests this monitor generates. Retry with
// backoff so a transient failure doesn't permanently drop a tweet.
async function processWithRetry(url: string, library: string): Promise<boolean> {
  for (let attempt = 0; attempt <= PROCESS_RETRIES; attempt++) {
    try {
      await processUrl(url, library);
      return true;
    } catch (e) {
      if (attempt < PROCESS_RETRIES) {
        const wait = RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)];
        console.error(`  attempt ${attempt + 1} failed (${e}); retrying in ${wait / 1000}s`);
        await new Promise(r => setTimeout(r, wait));
      } else {
        console.error(`  gave up after ${attempt + 1} attempts: ${e}`);
      }
    }
  }
  return false;
}

async function main() {
  // --init: mark all current tweets as seen without processing them
  const initMode = process.argv.includes("--init");

  archiveOldDayLibraries();

  const watchlist = loadWatchlist();
  const seen = loadSeen();

  console.log("Reading Chrome cookies...");
  const cookies = getXCookies();
  console.log(`Injecting ${cookies.length} x.com cookies`);

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ["--no-sandbox"],
  });

  interface AccountWork { username: string; lastSeen: string; fresh: Tweet[]; }
  const work: AccountWork[] = [];
  let checked = 0;       // accounts whose timeline we attempted
  let navFailures = 0;   // of those, how many failed to even load (DNS/network)

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    for (const c of cookies) {
      try { await page.setCookie(c); } catch { /* skip invalid */ }
    }

    for (const account of watchlist.accounts) {
      const { username } = account;
      console.log(`\nChecking @${username}...`);
      const lastSeen = seen[username] ?? "0";

      let tweets: Tweet[];
      try {
        const res = await fetchTimeline(page, username);
        tweets = res.tweets;
        checked++;
        if (res.navFailed) navFailures++;
      } catch (e) {
        // One account's timeline failing must not abort the whole run — leave its
        // watermark untouched and move on; it'll be retried next cycle.
        checked++;
        navFailures++;
        console.error(`  skip @${username}: ${e}`);
        continue;
      }

      // First time seeing this account, or explicit --init: mark as seen, skip processing
      if (initMode || lastSeen === "0") {
        const maxId = tweets.reduce(
          (max, t) => BigInt(t.id) > BigInt(max) ? t.id : max,
          lastSeen
        );
        seen[username] = maxId;
        console.log(`  init: marked ${tweets.length} tweet(s) as seen (latest: ${maxId})`);
        continue;
      }

      // Process oldest-first so the seen watermark can advance contiguously.
      const fresh = tweets
        .filter(t => BigInt(t.id) > BigInt(lastSeen))
        .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));

      if (fresh.length === 0) {
        console.log("  no new tweets");
        continue;
      }
      console.log(`  ${fresh.length} new tweet(s)`);
      work.push({ username, lastSeen, fresh });
    }
  } finally {
    await browser.close();
  }

  // If every account we checked failed to even load, this is a systemic network/DNS
  // outage (e.g. Docker's embedded resolver dropping after host sleep), not "no new
  // tweets". Make it loud so it isn't silently mistaken for a quiet cycle.
  if (checked > 0 && navFailures === checked) {
    console.error(
      `\n!!! NETWORK/DNS FAILURE: all ${checked} account(s) failed to load x.com — ` +
      `nothing was checked this cycle. If this persists, restart the container ` +
      `(docker restart x-post-cover-monitor-1).`
    );
  }

  // Persist init / first-time marks before the slow processing phase.
  saveSeen(seen);

  const dayLibrary = work.length > 0 ? createDayLibrary() : "";
  if (dayLibrary) {
    console.log(`\nDay library: ${dayLibrary}`);
  }

  for (const w of work) {
    // Advance the watermark only across a leading run of successes. As soon as a
    // tweet fails, freeze it so that tweet (and any newer ones) are re-fetched next
    // run instead of being silently skipped.
    let watermark = w.lastSeen;
    let blocked = false;
    for (const tweet of w.fresh) {
      console.log(`\nProcessing ${tweet.url}`);
      const ok = await processWithRetry(tweet.url, dayLibrary);
      if (ok) {
        if (!blocked) watermark = tweet.id;
      } else {
        blocked = true;
        console.error(`  Failed: ${tweet.url} — will retry next run`);
      }
      await new Promise(r => setTimeout(r, THROTTLE_MS));
    }
    seen[w.username] = watermark;
    saveSeen(seen);
  }

  console.log("\nDone.");
}

main().catch(e => { console.error(e); process.exit(1); });
