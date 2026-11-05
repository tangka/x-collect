import "dotenv/config";
import puppeteer from "puppeteer-core";
import * as path from "path";
import * as fs from "fs";
import { spawn } from "child_process";
import { getXCookies } from "./collect";
import { repairContextBatch } from "./context-repair";
import { TweetUnavailableError, TWEET_UNAVAILABLE_EXIT_CODE } from "./tweet-json-fetcher";
export { TweetUnavailableError } from "./tweet-json-fetcher";
import {
  accountCandidates, accountWatermark, advanceWatermark, completePendingTweet,
  initializeAccount, readCompletedPostIds, rememberPendingTweets, selectUncollectedTweets, type MonitorSeen,
} from "./monitor-progress";
export { accountCandidates, accountWatermark, advanceWatermark, completePendingTweet,
  initializeAccount, readCompletedPostIds, rememberPendingTweets,
  selectUncollectedTweets, MONITOR_LOOKBACK_MS } from "./monitor-progress";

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
  includeReplies?: boolean;
}

interface Watchlist {
  accounts: WatchlistEntry[];
}

interface Tweet {
  id: string;
  url: string;
}

interface TimelineResult {
  tweets: Tweet[];
  navFailed: boolean;
  timelineResponses: number;
  responseParseFailures: number;
  statusLinks: number;
  searchAttempted: boolean;
  finalUrl: string;
  pageTitle: string;
}

type TimelineFetcher = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  username: string,
  includeReplies?: boolean
) => Promise<TimelineResult>;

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

function loadSeen(): MonitorSeen {
  try { return JSON.parse(fs.readFileSync(SEEN_FILE, "utf8")); } catch { return {}; }
}

function saveSeen(seen: MonitorSeen): void {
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

  // The profile timeline response has changed shape several times. Keep the
  // known-path fast path above, then scan the complete response as a fallback
  // so a schema move cannot silently turn a populated timeline into 0 tweets.
  collectTweetsFromNode(json?.data?.user?.result ?? json, username, tweets, seenIds);
  return tweets;
}

function tweetsFromStatusLinks(hrefs: string[], username: string): Tweet[] {
  const tweets: Tweet[] = [];
  const seenIds = new Set<string>();

  for (const href of hrefs) {
    const match = href.match(/(?:https?:\/\/(?:x|twitter)\.com)?\/([^/?#]+)\/status\/(\d+)/i);
    if (!match || !sameUsername(match[1], username) || seenIds.has(match[2])) continue;
    seenIds.add(match[2]);
    tweets.push({ id: match[2], url: `https://x.com/${username}/status/${match[2]}` });
  }

  return tweets;
}

export async function fetchTimeline(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  username: string,
  includeReplies = false
): Promise<TimelineResult> {
  const tweets: Tweet[] = [];
  const seenIds = new Set<string>();
  const responseTasks = new Set<Promise<void>>();
  let navFailed = false;
  let timelineResponses = 0;
  let responseParseFailures = 0;
  let statusLinks = 0;
  let searchAttempted = false;

  const addTweets = (items: Tweet[]) => {
    for (const tweet of items) {
      if (seenIds.has(tweet.id)) continue;
      seenIds.add(tweet.id);
      tweets.push(tweet);
    }
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handler = (response: any) => {
    const url: string = response.url();
    const isTimelineResponse =
      /UserTweets|SearchTimeline|SearchAdaptive/i.test(url) ||
      (/\/search\//i.test(url) && /(?:x|twitter)\.com\/i\/api\//i.test(url));
    if (!isTimelineResponse) return;
    timelineResponses += 1;
    const task = (async () => {
      try {
        const json = await Promise.race([
          response.json(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("timeline response timeout")), 10000)
          ),
        ]);
        addTweets(extractTweets(json, username));
      } catch {
        responseParseFailures += 1;
      }
    })();
    responseTasks.add(task);
    void task.finally(() => responseTasks.delete(task));
  };

  page.on("response", handler);
  // x.com keeps background requests alive, so "networkidle2" often never settles and
  // times out. "domcontentloaded" is enough — the response handler above captures the
  // UserTweets payload regardless, and the wait loop below gives it time to arrive.
  // A goto timeout must not abort: we may already have the data we need.
  try {
    const timelinePath = includeReplies ? `${username}/with_replies` : username;
    await page.goto(`https://x.com/${timelinePath}`, { waitUntil: "domcontentloaded", timeout: 60000 });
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
        seenIds.clear();
        await tab.click();
        await new Promise(r => setTimeout(r, 2000));
        break;
      }
    }
  } catch { /* no tabs, proceed */ }

  for (let i = 0; i < 20 && tweets.length === 0; i++) {
    await new Promise(r => setTimeout(r, 500));
  }

  if (responseTasks.size > 0) {
    await Promise.allSettled([...responseTasks]);
  }

  const collectRenderedStatusLinks = async () => {
    try {
      const hrefs: string[] = await page.$$eval(
        'a[href*="/status/"]',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (anchors: any[]) => anchors.map(anchor => String(anchor.href ?? anchor.getAttribute?.("href") ?? ""))
      );
      statusLinks += hrefs.length;
      addTweets(tweetsFromStatusLinks(hrefs, username));
    } catch { /* handled as an explicit timeline failure by the caller */ }
  };

  // Partial API responses are not a complete timeline. Merge rendered links too.
  await collectRenderedStatusLinks();

  // Some X sessions currently render a blank profile timeline while live
  // search still works. Reuse the same authenticated page and collect only
  // links whose author matches the watched account.
  if (tweets.length === 0) {
    searchAttempted = true;
    const query = encodeURIComponent(`from:${username}`);
    try {
      await page.goto(`https://x.com/search?q=${query}&src=typed_query&f=live`, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });
    } catch (e) {
      console.error(`  search fallback warning for @${username}: ${e}`);
    }

    for (let i = 0; i < 20 && tweets.length === 0; i++) {
      await new Promise(r => setTimeout(r, 500));
    }
    if (responseTasks.size > 0) {
      await Promise.allSettled([...responseTasks]);
    }
    if (tweets.length === 0) {
      await collectRenderedStatusLinks();
    }
  }

  page.off("response", handler);
  let pageTitle = "";
  try { pageTitle = await page.title(); } catch { /* diagnostic only */ }

  return {
    tweets,
    navFailed,
    timelineResponses,
    responseParseFailures,
    statusLinks,
    searchAttempted,
    finalUrl: page.url(),
    pageTitle,
  };
}

// X serves the profile's Posts and Replies tabs from different timeline feeds.
// The Replies feed can contain recent replies while omitting recent main posts,
// so an account configured with includeReplies must merge both feeds.
export async function fetchWatchedTimeline(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  username: string,
  includeReplies = false,
  fetcher: TimelineFetcher = fetchTimeline
): Promise<TimelineResult> {
  const repliesOrPosts = await fetcher(page, username, includeReplies);
  if (!includeReplies) return repliesOrPosts;

  const posts = await fetcher(page, username, false);
  const tweets = new Map<string, Tweet>();
  for (const tweet of [...repliesOrPosts.tweets, ...posts.tweets]) {
    if (!tweets.has(tweet.id)) tweets.set(tweet.id, tweet);
  }

  return {
    tweets: [...tweets.values()],
    navFailed: repliesOrPosts.navFailed && posts.navFailed,
    timelineResponses: repliesOrPosts.timelineResponses + posts.timelineResponses,
    responseParseFailures:
      repliesOrPosts.responseParseFailures + posts.responseParseFailures,
    statusLinks: repliesOrPosts.statusLinks + posts.statusLinks,
    searchAttempted: repliesOrPosts.searchAttempted || posts.searchAttempted,
    finalUrl: posts.finalUrl || repliesOrPosts.finalUrl,
    pageTitle: posts.pageTitle || repliesOrPosts.pageTitle,
  };
}

function processUrl(url: string, library: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [path.join(ROOT, "dist/collect/index.js"), url], {
      cwd: ROOT,
      stdio: "inherit",
      env: { ...process.env, LIBRARY: library },
    });
    child.on("close", code => {
      if (code === 0) resolve();
      else reject(code === TWEET_UNAVAILABLE_EXIT_CODE
        ? new TweetUnavailableError("X目标帖子不可用") : new Error(`exit ${code}`));
    });
  });
}

const PROCESS_RETRIES = 3;                       // attempts after the first try
const RETRY_BACKOFF_MS = [5000, 15000, 30000];   // wait before each retry
const THROTTLE_MS = 4000;                        // pause between tweets to ease rate limits

// x.com intermittently drops connections (ERR_CONNECTION_CLOSED / nav timeout),
// especially under the burst of requests this monitor generates. Retry with
// backoff so a transient failure doesn't permanently drop a tweet.
export async function processWithRetry(url: string, library: string, run = processUrl): Promise<boolean> {
  for (let attempt = 0; attempt <= PROCESS_RETRIES; attempt++) {
    try {
      await run(url, library);
      return true;
    } catch (e) {
      if (e instanceof TweetUnavailableError) {
        console.error("  X目标帖子不可用；本轮不重复尝试，下一轮再检查");
        return false;
      }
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
  let timelineFailures = 0; // loaded, but no tweet could be parsed from response or DOM

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    for (const c of cookies) {
      try { await page.setCookie(c); } catch { /* skip invalid */ }
    }

    for (const account of watchlist.accounts) {
      const { username, includeReplies = false } = account;
      console.log(`\nChecking @${username}${includeReplies ? " (posts + replies)" : ""}...`);
      const lastSeen = accountWatermark(seen, username);

      let tweets: Tweet[];
      try {
        const res = await fetchWatchedTimeline(page, username, includeReplies);
        tweets = res.tweets;
        checked++;
        if (res.navFailed) navFailures++;

        if (tweets.length === 0) {
          timelineFailures++;
          console.error(
            `  timeline parse failed for @${username} ` +
            `(responses=${res.timelineResponses}, responseErrors=${res.responseParseFailures}, ` +
            `statusLinks=${res.statusLinks}, search=${res.searchAttempted ? "yes" : "no"}, ` +
            `url=${res.finalUrl}, title=${JSON.stringify(res.pageTitle)}); watermark preserved`
          );
          if (!seen._pending?.[username]?.length) continue;
        }
        console.log(
          `  timeline: parsed ${tweets.length} tweet(s) ` +
          `(responses=${res.timelineResponses}, statusLinks=${res.statusLinks}, ` +
          `search=${res.searchAttempted ? "yes" : "no"})`
        );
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
        const maxId = initializeAccount(seen, username, tweets);
        console.log(`  init: marked ${tweets.length} tweet(s) as seen (latest: ${maxId})`);
        continue;
      }

      // Revisit recent gaps, but never re-translate successfully saved materials.
      const candidates = accountCandidates(tweets, seen, username);
      const completed = readCompletedPostIds(LIBRARY, candidates.map(tweet => tweet.id));
      const fresh = selectUncollectedTweets(tweets, seen, username, completed);
      rememberPendingTweets(seen, username, fresh);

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
        completePendingTweet(seen, w.username, tweet.id);
        if (!blocked) watermark = advanceWatermark(watermark, tweet.id);
      } else {
        blocked = true;
        console.error(`  Failed: ${tweet.url} — will retry next run`);
      }
      await new Promise(r => setTimeout(r, THROTTLE_MS));
    }
    seen[w.username] = watermark;
    saveSeen(seen);
  }

  if (timelineFailures > 0) {
    console.error(
      `\n!!! TIMELINE PARSE FAILURE: ${timelineFailures} account(s) returned 0 parsed tweets; ` +
      `their watermarks were preserved and this run will exit non-zero.`
    );
    process.exitCode = 1;
  }

  if (!initMode && fs.existsSync(LIBRARY)) {
    try {
      const repaired = await repairContextBatch({ root: LIBRARY, limit: 8, recentDays: 10,
        handles: watchlist.accounts.map(account => account.username) });
      console.log(`Context repair: ${JSON.stringify(repaired)}`);
    } catch (error) { console.error(`Context repair deferred: ${error}`); }
  }
  console.log("\nDone.");
}

if (/monitor[/\\]index/.test(process.argv[1] ?? "")) {
  main().catch(e => { console.error(e); process.exit(1); });
}
