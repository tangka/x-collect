import type { Page } from "puppeteer-core";

type TweetPage = Pick<Page, "goto" | "on" | "off" | "url">;
type FindTweet = (json: unknown, tweetId: string) => unknown;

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
  const tweetId = url.match(/status\/(\d+)/)?.[1];
  let data: unknown = null;
  let navigationStatus: number | undefined;
  let navigationFailure: string | undefined;
  const diagnostics: string[] = [];
  const responseTasks = new Set<Promise<void>>();
  const handler = (response: { url(): string; status(): number; json(): Promise<unknown> }) => {
    const responseUrl = response.url();
    const operation = responseUrl.includes("TweetDetail") ? "TweetDetail"
      : responseUrl.includes("TweetResultByRestId") ? "TweetResultByRestId" : null;
    if (!operation) return;
    const status = response.status();
    const task = response.json().then(json => {
      const targetFound = !tweetId || Boolean(findTweet(json, tweetId));
      const errors = (json as { errors?: { code?: unknown }[] } | null)?.errors;
      const codes = Array.isArray(errors)
        ? errors.map(error => error?.code).filter(code => typeof code === "number" && Number.isFinite(code))
        : [];
      diagnostics.push(`${operation}:HTTP=${status},X_codes=[${codes.join(",")}],target=${targetFound ? "found" : "missing"}`);
      if (!data && targetFound) data = json;
    }).catch(() => {
      diagnostics.push(`${operation}:HTTP=${status},invalid_json`);
    });
    responseTasks.add(task);
    void task.finally(() => responseTasks.delete(task));
  };
  page.on("response", handler);
  try {
    try {
      const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
      navigationStatus = response?.status();
    } catch (error) {
      navigationFailure = navigationError(error);
    }
    for (let i = 0; i < 20 && !data; i++) await new Promise(resolve => setTimeout(resolve, 500));
    if (responseTasks.size > 0) await Promise.allSettled([...responseTasks]);
    if (data) return data;
    throw new Error(`X详情抓取失败: navigation_HTTP=${navigationStatus ?? "unknown"},`
      + `navigation_error=${navigationFailure ?? "none"},page=${pageLocation(page)};`
      + (diagnostics.length ? diagnostics.join(";") : "no_detail_response"));
  } finally {
    page.off("response", handler);
  }
}
