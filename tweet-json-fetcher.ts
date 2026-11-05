import type { HTTPRequest, HTTPResponse, Page } from "puppeteer-core";

type TweetPage = Pick<Page, "goto" | "on" | "off" | "url">;
type FindTweet = (json: unknown, tweetId: string) => unknown;

export const TWEET_UNAVAILABLE_EXIT_CODE = 3;
export class TweetUnavailableError extends Error {}
const CAPTURE_TIMEOUT_MS = 40000;

function detailOperation(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)(x|twitter)\.com$/.test(parsed.hostname)) return null;
    return parsed.pathname.match(/\/graphql\/[^/]+\/(TweetDetail|TweetResultByRestId)$/)?.[1] ?? null;
  } catch {
    return null;
  }
}

function isUnavailable(result: unknown): boolean {
  const type = (result as { __typename?: unknown } | null)?.__typename;
  return type === "TweetTombstone" || type === "TweetUnavailable";
}

function targetUnavailable(json: unknown, tweetId: string, responseUrl: string): boolean {
  const root = json as { data?: { tweetResult?: { result?: unknown } } } | null;
  if (responseUrl.includes("TweetResultByRestId")) {
    try {
      const variables = JSON.parse(new URL(responseUrl).searchParams.get("variables") || "{}");
      if (variables.tweetId === tweetId && isUnavailable(root?.data?.tweetResult?.result)) return true;
    } catch { /* Without a verified target, retain normal retry behavior. */ }
  }
  function findEntry(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const entry = value as { entryId?: unknown; content?: { itemContent?: { tweet_results?: { result?: unknown } } } };
    if (entry.entryId === `tweet-${tweetId}` && isUnavailable(entry.content?.itemContent?.tweet_results?.result)) return true;
    return Object.values(value).some(findEntry);
  }
  return findEntry(json);
}

function navigationError(error: unknown): string {
  if (!(error instanceof Error)) return "navigation_error";
  return error.message.match(/net::ERR_[A-Z_]+/)?.[0]
    ?? (error.name === "TimeoutError" ? "TimeoutError" : "navigation_error");
}

function pageLocation(page: TweetPage): string {
  try {
    const url = new URL(page.url());
    if (url.pathname === "/i/flow/login" || url.pathname === "/login") return "login";
    return /\/status\/\d+/.test(url.pathname) ? "status" : "other";
  } catch {
    return "unknown";
  }
}

// Keep only transport/operation metadata, never cookies, headers, response text or URL queries.
export async function captureTweetJson(page: TweetPage, url: string, findTweet: FindTweet): Promise<unknown> {
  const tweetId = url.match(/\/status\/(\d{1,20})(?:[/?#]|$)/)?.[1];
  if (!tweetId) throw new Error("URL 里没有有效的 status/<id>");
  let closed = false;
  let unavailable = false;
  let navigationStatus: number | undefined;
  let navigationFailure: string | undefined;
  const diagnostics: string[] = [];
  const requests = new WeakSet<HTTPRequest>();
  let resolveResult!: (value: unknown) => void;
  let rejectResult!: (error: Error) => void;
  const result = new Promise<unknown>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  const fail = (error: Error) => {
    if (closed) return;
    closed = true;
    rejectResult(error);
  };
  const requestHandler = (request: HTTPRequest) => {
    if (!closed && detailOperation(request.url())) requests.add(request);
  };
  const responseHandler = (response: HTTPResponse) => {
    if (closed || !requests.has(response.request())) return;
    const responseUrl = response.url();
    const operation = detailOperation(responseUrl);
    if (!operation) return;
    const status = response.status();
    void response.json().then(json => {
      if (closed) return;
      const targetFound = Boolean(findTweet(json, tweetId));
      const successful = status >= 200 && status < 300;
      if (successful && targetUnavailable(json, tweetId, responseUrl)) unavailable = true;
      const errors = (json as { errors?: { code?: unknown }[] } | null)?.errors;
      const codes = Array.isArray(errors)
        ? errors.map(error => error?.code).filter(code => typeof code === "number" && Number.isFinite(code))
        : [];
      diagnostics.push(`${operation}:HTTP=${status},X_codes=[${codes.join(",")}],target=${targetFound ? "found" : "missing"}`);
      if (successful && targetFound) {
        closed = true;
        resolveResult(json);
      }
    }).catch(() => {
      if (!closed) diagnostics.push(`${operation}:HTTP=${status},invalid_json`);
    });
  };
  const closeHandler = () => fail(new Error("X详情抓取失败: page_closed"));
  const errorHandler = () => fail(new Error("X详情抓取失败: page_error"));
  page.on("request", requestHandler);
  page.on("response", responseHandler);
  page.on("close", closeHandler);
  page.on("error", errorHandler);
  const timer = setTimeout(() => {
    if (unavailable) {
      fail(new TweetUnavailableError("X明确返回目标帖子不可用；保留待处理记录，下一轮再检查"));
      return;
    }
    fail(new Error(`X详情抓取失败: navigation_HTTP=${navigationStatus ?? "unknown"},`
      + `navigation_error=${navigationFailure ?? "none"},page=${pageLocation(page)};`
      + (diagnostics.length ? diagnostics.join(";") : "no_detail_response")));
  }, CAPTURE_TIMEOUT_MS);
  try {
    // A usable response can arrive before DOMContentLoaded; navigation is diagnostic only.
    void page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }).then(response => {
      if (!closed) navigationStatus = response?.status();
    }).catch(error => {
      if (!closed) navigationFailure = navigationError(error);
    });
    return await result;
  } finally {
    closed = true;
    clearTimeout(timer);
    page.off("request", requestHandler);
    page.off("response", responseHandler);
    page.off("close", closeHandler);
    page.off("error", errorHandler);
  }
}
