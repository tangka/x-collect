import type { Page, HTTPResponse } from "puppeteer-core";
import type { TimelineTweet as Tweet } from "./monitor-progress";
import { handlePageRequest } from "./tweet-fetch-client";

interface TimelineResult {
  tweets: Tweet[];
  navFailed: boolean;
  timelineResponses: number;
  responseParseFailures: number;
  statusLinks: number;
  searchAttempted: boolean;
  finalUrl: string;
  pageTitle: string;
  coverageComplete: boolean;
}

type Route = "posts" | "replies" | "search";
type Fetcher = (page: Page, username: string, includeReplies: boolean, route?: Route) => Promise<TimelineResult>;
const budgetMs = 50_000;
const settleMs = 1_800;

function locationFor(username: string, route: Route, includeReplies: boolean): URL {
  if (!/^[a-z0-9_]{1,15}$/i.test(username)) throw new Error("Invalid X handle");
  if (route !== "search") return new URL("https://x.com/" + username + (route === "replies" ? "/with_replies" : ""));
  const url = new URL("https://x.com/search");
  url.search = new URLSearchParams({
    q: "from:" + username + (includeReplies ? "" : " -filter:replies"), src: "typed_query", f: "live",
  }).toString();
  return url;
}

function expectedLocation(actual: string, target: URL): boolean {
  try {
    const loc = new URL(actual);
    return loc.origin === target.origin && loc.pathname.toLowerCase() === target.pathname.toLowerCase()
      && (!target.search || (loc.searchParams.get("q") === target.searchParams.get("q") && loc.searchParams.get("f") === "live"));
  } catch { return false; }
}

// Accept only top-level results with an explicit matching author. An embedded quote
// or retweet is not another new post by the watched account.
function addResponseTweets(value: unknown, username: string, add: (id: string) => void): void {
  if (!value || typeof value !== "object") return;
  const node = value as Record<string, any>;
  const result = node.tweet_results?.result;
  if (result) {
    const tweet = result.__typename === "TweetWithVisibilityResults" ? result.tweet : result;
    const user = tweet?.core?.user_results?.result;
    const handle = user?.core?.screen_name ?? user?.legacy?.screen_name;
    if (typeof handle === "string" && handle.toLowerCase() === username.toLowerCase()) add(tweet.rest_id ?? tweet.legacy?.id_str);
    return;
  }
  for (const [key, child] of Object.entries(node)) {
    if (!/^(?:quoted_status_result|retweeted_status_result|card)$/.test(key)) addResponseTweets(child, username, add);
  }
}

function matchesOperation(rawUrl: string, route: Route): boolean {
  try {
    const url = new URL(rawUrl);
    const official = (url.origin === "https://x.com" && url.pathname.startsWith("/i/api/"))
      || (url.origin === "https://api.x.com" && /^\/(?:i\/api\/)?graphql\//.test(url.pathname));
    return official &&
      (route === "search" ? /\/(SearchTimeline|SearchAdaptive)$/.test(url.pathname) :
        route === "replies" ? /\/UserTweetsAndReplies$/.test(url.pathname) : /\/UserTweets$/.test(url.pathname));
  } catch { return false; }
}

// One navigation, one deadline. The ready signal is real posts, not
// DOMContentLoaded: a usable timeline can arrive before Chrome finishes navigating.
export async function readFeed(page: Page, username: string, includeReplies: boolean, route: Route): Promise<TimelineResult> {
  const target = locationFor(username, route, includeReplies);
  const ids = new Set<string>();
  let lastAddition = 0, settled = false;
  const add = (id: string) => {
    if (typeof id !== "string" || !/^\d{1,20}$/.test(id) || ids.has(id)) return;
    ids.add(id);
    lastAddition = Date.now();
  };
  let active = true, navFailed = false, timelineResponses = 0, responseParseFailures = 0, statusLinks = 0;
  const onResponse = (response: HTTPResponse) => {
    if (!matchesOperation(response.url(), route)) return;
    timelineResponses++;
    void response.json().then(json => { if (active) addResponseTweets(json, username, add); })
      .catch(() => { if (active) responseParseFailures++; });
  };
  const ctl = new AbortController();
  let stop!: () => void;
  const timeout = new Promise<void>(resolve => { stop = resolve; });
  const timer = setTimeout(stop, budgetMs);
  page.on("response", onResponse);
  try {
    void page.goto(target.href, { waitUntil: "domcontentloaded", timeout: budgetMs, signal: ctl.signal })
      .catch(() => { if (active) navFailed = true; });
    const poll = async () => {
      while (active) {
        if (expectedLocation(page.url(), target)) {
          const links = await page.$$eval('article[data-testid="tweet"]', cards => cards.flatMap(card => {
            if (card.parentElement?.closest('article[data-testid="tweet"]')) return [];
            const author = card.querySelector('[data-testid="User-Name"]');
            const link = author?.querySelector('a[href*="/status/"] time')?.closest("a");
            const href = link?.getAttribute("href");
            return href ? [href] : [];
          })).catch(() => []);
          if (!active) return;
          for (const link of links) {
            let url: URL;
            try { url = new URL(link, target.origin); } catch { continue; }
            const match = url.pathname.match(/^\/([a-z0-9_]+)\/status\/(\d+)\/?$/i);
            if (url.origin !== target.origin || match?.[1].toLowerCase() !== username.toLowerCase()) continue;
            add(match[2]);
          }
          statusLinks = Math.max(statusLinks, links.length);
        }
        // The first card may be pinned. Give subsequent DOM renders and the
        // JSON response time to contribute before calling this a usable batch.
        if (ids.size && Date.now() - lastAddition >= settleMs) { settled = true; return; }
        if (!ids.size && navFailed && !expectedLocation(page.url(), target)) return;
        await new Promise<void>(resolve => setTimeout(resolve, 400));
      }
    };
    await Promise.race([poll(), timeout]);
  } finally {
    active = false;
    clearTimeout(timer);
    ctl.abort();
    page.off("response", onResponse);
  }
  const tweets = [...ids].map(id => ({ id, url: "https://x.com/" + username + "/status/" + id }));
  return { tweets, navFailed, timelineResponses, responseParseFailures, statusLinks, searchAttempted: route === "search",
    finalUrl: page.url().split("?")[0], pageTitle: "", coverageComplete: settled };
}

// Monitor feeds each get a clean tab in the same authenticated browser context:
// no previous author's DOM or response, and a stalled navigation dies on close.
async function isolatedFeed(anchor: Page, username: string, includeReplies: boolean, route?: Route): Promise<TimelineResult> {
  const tab = await anchor.browserContext().newPage();
  try {
    tab.on("request", handlePageRequest);
    await tab.setRequestInterception(true);
    return await readFeed(tab, username, includeReplies, route ?? (includeReplies ? "replies" : "posts"));
  } finally {
    await tab.close().catch(() => {});
    tab.off("request", handlePageRequest);
  }
}

function merge(results: TimelineResult[], coverageComplete: boolean): TimelineResult {
  const last = results[results.length - 1];
  const tweets = new Map<string, Tweet>();
  for (const result of results) for (const t of result.tweets) tweets.set(t.id, t);
  return { tweets: [...tweets.values()], navFailed: results.every(r => r.navFailed),
    timelineResponses: results.reduce((n,r) => n+r.timelineResponses, 0),
    responseParseFailures: results.reduce((n,r) => n+r.responseParseFailures, 0),
    statusLinks: results.reduce((n,r) => n+r.statusLinks, 0), searchAttempted: results.some(r => r.searchAttempted),
    finalUrl: last.finalUrl, pageTitle: last.pageTitle, coverageComplete };
}

// Low-level entry for a single profile/Replies page.
export function fetchTimeline(page: Page, username: string, includeReplies = false): Promise<TimelineResult> {
  return readFeed(page, username, includeReplies, includeReplies ? "replies" : "posts");
}

export async function fetchWatchedTimeline(page: Page, username: string, includeReplies = false,
  fetcher: Fetcher = isolatedFeed): Promise<TimelineResult> {
  const attempt = async (replies: boolean, route?: Route): Promise<TimelineResult> => {
    try { return await fetcher(page, username, replies, route); }
    catch {
      // Keep any successfully read sibling feed if one tab fails or is closed.
      return { tweets: [], navFailed: true, timelineResponses: 0, responseParseFailures: 0, statusLinks: 0,
        searchAttempted: route === "search", finalUrl: "", pageTitle: "", coverageComplete: false };
    }
  };
  const covered = (r: TimelineResult) => r.coverageComplete ?? r.tweets.length > 0;
  const primary = [await attempt(includeReplies)];
  if (includeReplies) primary.push(await attempt(false));
  if (primary.every(covered)) return merge(primary, true);
  const search = await attempt(includeReplies, "search");
  // A mixed search page can recover real posts but can't prove a missing
  // Posts or Replies feed was fully covered. An ordinary posts-only search is scoped.
  return merge([...primary, search], !includeReplies && covered(search));
}
