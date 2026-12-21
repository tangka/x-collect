import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import puppeteer from "puppeteer-core";
import { getXCookies, handlePageRequest } from "./tweet-fetch-client";
import { fetchWatchedTimeline, readFeed } from "./monitor-timeline";
import { assertXCooldown, attachXTraffic, XCooldownError, xRateLimitDeadline, X_RATE_LIMIT_EXIT_CODE } from "./x-round-traffic";
import { FxTwitterClient } from "./fxtwitter-client";
import { cachedAuthor, OfficialApiClient, OfficialApiError } from "./official-api-client";
import { apiPost, ApiSource, hydrateApiContexts } from "./official-api-post";
import { persistApiPost } from "./official-api-materials";
import { ApiCapture, Handoff } from "./api-capture";
import { processingFailureReason } from "./api-failure";
import {
  accountCandidates, accountWatermark, advanceWatermark, completePendingTweet,
  readCompletedPostIds, rememberPendingTweets, selectUncollectedTweets,
  MONITOR_LOOKBACK_MS,
  type MonitorSeen,
} from "./monitor-progress";

type ReceiptStatus = "complete" | "partial" | "rate_limited" | "auth_required" | "budget_exhausted";
interface Receipt {
  provider?: ApiSource["provider"];
  observedUsername?: string;
  retryOfficial?: boolean;
  scope?: "originals";
  postProcessing?: Handoff[];
  failureReason?: string;
  failureDetails?: { postId: string; reason: string }[];
  runId: string;
  handle: string;
  startedAt: string;
  finishedAt: string;
  baseline: string;
  status: ReceiptStatus;
  coverageComplete: boolean;
  observedPostIds: string[];
  completedPostIds: string[];
  catchupObservedPostIds: string[];
  catchupCompletedPostIds: string[];
  pendingCount: number;
  retryNotBefore?: number;
}

function absoluteEnv(name: string): string {
  const value = process.env[name];
  if (!value || !path.isAbsolute(value) || /[\0\r\n]/.test(value)) throw new Error(`invalid ${name}`);
  return value;
}

function writePrivateJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(file), `.radar-${randomUUID()}.json`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(value) + "\n");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

function readSeen(file: string): MonitorSeen {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    if (!fs.fstatSync(fd).isFile()) throw new Error("invalid seen file");
    const state: unknown = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("invalid seen state");
    const seen = state as MonitorSeen;
    for (const name of ["_pending", "_initializedBefore"] as const) {
      const value = seen[name];
      if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) {
        throw new Error("invalid seen metadata");
      }
    }
    return seen;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    // Never reinterpret an unreadable/corrupt state as a new account.
    throw new Error("existing source progress unreadable; no initialization performed");
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function readAccount(file: string): { username: string; includeReplies: boolean } {
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { accounts?: unknown[] };
  if (!Array.isArray(raw?.accounts) || raw.accounts.length !== 1) throw new Error("one source required");
  const account = raw.accounts[0] as { username?: unknown; includeReplies?: unknown };
  const rawName = String(account.username || "");
  const handle = (rawName.match(/^(?:https?:\/\/)?(?:x|twitter)\.com\/([A-Za-z0-9_]+)\/?$/i)?.[1]
    || rawName.replace(/^@/, "")).toLowerCase();
  if (!/^[a-z0-9_]{1,15}$/.test(handle)
    || (account.includeReplies !== undefined && typeof account.includeReplies !== "boolean")) {
    throw new Error("invalid source account");
  }
  return { username: handle, includeReplies: account.includeReplies === true };
}

function sourceKey(seen: MonitorSeen, handle: string): string {
  const keys = Object.keys(seen).filter(key => key.toLowerCase() === handle);
  if (keys.length > 1) throw new Error("ambiguous source progress keys");
  const key = keys[0] ?? handle;
  const watermark = seen[key];
  if (watermark !== undefined && (typeof watermark !== "string" || !/^\d+$/.test(watermark))) {
    throw new Error("invalid source watermark");
  }
  const pending = seen._pending?.[key];
  if (pending !== undefined && (!Array.isArray(pending) || pending.some(id => !/^\d+$/.test(id)))) {
    throw new Error("invalid source pending IDs");
  }
  const floor = seen._initializedBefore?.[key];
  if (floor !== undefined && !/^\d+$/.test(floor)) throw new Error("invalid initialization watermark");
  return key;
}

async function collectOnce(entry: string, directory: string, url: string): Promise<boolean> {
  assertXCooldown();
  return await new Promise<boolean>((resolve, reject) => {
    // Collector output contains post text and filesystem details: do not copy it
    // into the parent service log. The receipt and saved post are the evidence.
    const child = spawn(process.execPath, [entry, url], {
      cwd: directory, env: process.env, stdio: "ignore",
    });
    child.once("error", reject);
    child.once("close", code => {
      // Persisting cooldown may have failed; the child still must stop this round.
      if (code === X_RATE_LIMIT_EXIT_CODE) reject(new XCooldownError(xRateLimitDeadline()));
      else resolve(code === 0);
    });
  });
}

export async function runRadarMonitor(): Promise<Receipt> {
  const provider = process.env.X_SOURCE_PROVIDER || undefined;
  if (provider !== undefined && provider !== "official-api" && provider !== "fxtwitter") throw new Error("unknown X source provider");
  const runId = process.env.X_ROUND_ID;
  if (!runId || !/^[A-Za-z0-9_.:-]{1,128}$/.test(runId)) throw new Error("invalid X_ROUND_ID");
  const receiptFile = absoluteEnv("X_ROUND_RECEIPT_FILE");
  const seenFile = absoluteEnv("X_SEEN_FILE");
  const watchlistFile = absoluteEnv("X_WATCHLIST");
  const library = absoluteEnv("LIBRARY");
  const directory = absoluteEnv("X_COLLECT_DIR");
  const entry = absoluteEnv("X_COLLECT_ENTRY");
  const cookieFile = provider === "fxtwitter" ? absoluteEnv("X_API_STATE_DIRECTORY")
    : provider === "official-api" ? absoluteEnv("X_API_CREDENTIALS_FILE") : absoluteEnv("X_COOKIES_FILE");
  const trafficFile = absoluteEnv("X_TRAFFIC_FILE");
  const cooldownFile = absoluteEnv("X_COOLDOWN_FILE");
  if (new Set([receiptFile, seenFile, watchlistFile, entry, cookieFile, trafficFile, cooldownFile]).size !== 7) {
    throw new Error("overlapping worker paths");
  }
  const { username, includeReplies } = readAccount(watchlistFile);
  const startedAt = new Date().toISOString();
  const activatedAt = Date.parse(process.env.X_COLLECTION_STARTED_AT || "");
  if (!Number.isSafeInteger(activatedAt) || activatedAt < 1288834974657 || activatedAt > Date.parse(startedAt)) {
    throw new Error("invalid X_COLLECTION_STARTED_AT");
  }
  const receipt: Receipt = { provider,
    runId, handle: username, startedAt, finishedAt: startedAt,
    baseline: new Date(activatedAt).toISOString(), status: "partial", coverageComplete: false,
    observedPostIds: [], completedPostIds: [], catchupObservedPostIds: [], catchupCompletedPostIds: [], pendingCount: 0 };
  const activationId = (BigInt(activatedAt) - 1288834974657n) << 22n;
  // Trial accounting starts at activation, but collection must recover the
  // normal recent-post window missed while the former reader was unavailable.
  const oldFloor = (activationId - 1n).toString();
  const recoveryFloor = (((BigInt(Math.max(1288834974657, activatedAt - MONITOR_LOOKBACK_MS))
    - 1288834974657n) << 22n) - 1n).toString();
  const inWindow = (id: string) => /^\d+$/.test(id) && BigInt(id) >= activationId;
  // A crash leaves an explicit partial receipt; exit status alone is never success.
  writePrivateJson(receiptFile, receipt);
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
  let capture: ApiCapture | undefined;
  try {
    assertXCooldown();
    const seen = readSeen(seenFile);
    const key = sourceKey(seen, username);
    let lastSeen = accountWatermark(seen, key);
    receipt.pendingCount = seen._pending?.[key]?.length ?? 0;
    if (lastSeen === "0" || seen._initializedBefore?.[key] === oldFloor) {
      // Migrate only this trial's exact old initialization. Never reset a real
      // advanced watermark or unrelated imported progress; pending is retained.
      if (lastSeen === "0" || lastSeen === oldFloor) {
        lastSeen = recoveryFloor;
        seen[key] = lastSeen;
      }
      seen._initializedBefore = { ...seen._initializedBefore, [key]: recoveryFloor };
      writePrivateJson(seenFile, seen);
    }
    let api: ApiSource | undefined;
    let timeline: Pick<Awaited<ReturnType<typeof fetchWatchedTimeline>>, "tweets" | "coverageComplete" | "finalUrl">;
    if (provider) {
      if (process.env.X_POST_QUEUE !== undefined) {
        capture = new ApiCapture(absoluteEnv("X_POST_QUEUE"), library, username, runId, process.env.X_POST_PRIORITY === "1");
        receipt.scope = "originals";
        receipt.postProcessing = [];
      }
      api = provider === "fxtwitter"
        ? new FxTwitterClient(cachedAuthor(username), id => capture?.known(id), seen._initializedBefore?.[key])
        : new OfficialApiClient();
      const posts = api.timeline(username, includeReplies, lastSeen);
      if (api instanceof FxTwitterClient && api.observedUsername?.toLowerCase() !== username) {
        receipt.observedUsername = api.observedUsername;
      }
      timeline = { tweets: posts.map(post=>({ id: post.id, url: `https://x.com/${username}/status/${post.id}` })),
        coverageComplete: true, finalUrl: provider === "fxtwitter" ? "https://api.fxtwitter.com" : "https://api.x.com/2/users/tweets" };
    } else {
      let cookies: ReturnType<typeof getXCookies>;
      try { cookies = getXCookies(); }
      catch { receipt.status = "auth_required"; return receipt; }
      browser = await puppeteer.launch({
        executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        headless: true, args: ["--no-sandbox"],
      });
      const anchor = await browser.newPage();
      await anchor.setCookie(...cookies);
      let trafficFailure: unknown;
      timeline = await fetchWatchedTimeline(anchor, username, includeReplies,
        async (page, account, replies, route = replies ? "replies" : "posts") => {
          if (trafficFailure) throw trafficFailure;
          assertXCooldown();
          const tab = await page.browserContext().newPage();
          let cleanup: (() => void) | undefined;
          try {
            cleanup = attachXTraffic(tab);
            tab.on("request", handlePageRequest);
            await tab.setRequestInterception(true);
            return await readFeed(tab, account, replies, route);
          } finally {
            tab.off("request", handlePageRequest);
            try { cleanup?.(); }
            catch (error) { trafficFailure = error; throw error; }
            finally { await tab.close().catch(() => {}); }
          }
        });
      if (trafficFailure) throw trafficFailure;
    }
    assertXCooldown();
    receipt.coverageComplete = timeline.coverageComplete;
    receipt.observedPostIds = [...new Set(timeline.tweets.map(tweet => tweet.id).filter(inWindow))];
    receipt.catchupObservedPostIds = [...new Set(timeline.tweets.map(tweet => tweet.id)
      .filter(id => /^\d+$/.test(id) && BigInt(id) > BigInt(recoveryFloor) && !inWindow(id)))];
    if (/\/(?:i\/flow\/login|login|account\/access)(?:\/|$)/.test(timeline.finalUrl)) {
      receipt.status = "auth_required";
      return receipt;
    }
    const candidates = accountCandidates(timeline.tweets, seen, key);
    if (api) {
      const missing = candidates.filter(tweet => !api!.tweets.has(tweet.id) && !capture?.known(tweet.id))
        .map(tweet => tweet.id);
      if (missing.length) {
        // Old pending source IDs can be reposts with no public wrapper ID.
        if (provider === "fxtwitter") throw new OfficialApiError("partial", "fx_pending_source");
        try { api.lookup(missing); }
        catch (error) {
          if (!(error instanceof OfficialApiError) || error.status !== "partial") throw error;
          receipt.failureReason = error.reason;
        }
      }
    }
    // Reposts retain the original post's ID/date/content in the shared library,
    // while the author's timeline watermark tracks the source repost ID.
    const aliases = new Map(candidates.map(tweet=>[tweet.id,
      api?.tweets.get(tweet.id)?.referenced_tweets?.find(ref=>ref.type === "retweeted")?.id
        || capture?.known(tweet.id) || tweet.id]));
    const completed = readCompletedPostIds(library, candidates.map(tweet => tweet.id), aliases);
    receipt.completedPostIds = [...completed].filter(inWindow);
    for (const id of completed) completePendingTweet(seen, key, id);
    const fresh = selectUncollectedTweets(timeline.tweets, seen, key, completed);
    // Verify the whole author before persisting any new pending IDs or
    // moving the cursor. A paid recovery can then start at the same boundary.
    const ready = new Map<string, ReturnType<typeof apiPost>>();
    const materialFor = (client: ApiSource, id: string) => {
      const saved = ready.get(id);
      if (saved) return saved;
      const raw = client.tweets.get(id);
      if (!raw) throw new OfficialApiError("partial", "pending_post_unavailable");
      hydrateApiContexts([raw], client);
      return apiPost(raw, client);
    };
    if (api instanceof FxTwitterClient) {
      for (const tweet of fresh) ready.set(tweet.id, materialFor(api, tweet.id));
    }
    rememberPendingTweets(seen, key, fresh);
    writePrivateJson(seenFile, seen);
    receipt.pendingCount = fresh.length;
    if (browser) await browser.close();
    browser = undefined;
    let allChildrenSucceeded = true;
    const captured = new Set(completed);
    for (const tweet of fresh) {
      assertXCooldown();
      let succeeded = false;
      let handoff: Handoff | undefined;
      if (api) {
        try {
          const client = api;
          const material = () => materialFor(client, tweet.id);
          if (capture) handoff = capture.store(tweet.id, aliases.get(tweet.id)!, material);
          else await persistApiPost(material());
          succeeded = true;
        }
        catch (error) {
          if (error instanceof XCooldownError || error instanceof OfficialApiError && error.status !== "partial") throw error;
          receipt.failureReason = processingFailureReason(error);
          if ((receipt.failureDetails?.length || 0) < 20) {
            (receipt.failureDetails ??= []).push({ postId: tweet.id, reason: receipt.failureReason });
          }
        }
      } else succeeded = await collectOnce(entry, directory, tweet.url);
      assertXCooldown();
      if (handoff) {
        receipt.postProcessing!.push(handoff);
        captured.add(tweet.id);
        completePendingTweet(seen, key, tweet.id);
      } else if (succeeded && readCompletedPostIds(library, [tweet.id], aliases).has(tweet.id)) {
        completePendingTweet(seen, key, tweet.id);
        captured.add(tweet.id);
        if (inWindow(tweet.id) && !receipt.completedPostIds.includes(tweet.id)) receipt.completedPostIds.push(tweet.id);
        if (!inWindow(tweet.id)) receipt.catchupCompletedPostIds.push(tweet.id);
      } else allChildrenSucceeded = false;
      receipt.pendingCount = seen._pending?.[key]?.length ?? 0;
      writePrivateJson(seenFile, seen);
      writePrivateJson(receiptFile, receipt);
    }
    if (timeline.coverageComplete) {
      const remaining = new Set(seen._pending?.[key] ?? []);
      const ordered = accountCandidates(timeline.tweets, seen, key)
        .sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
      let watermark = lastSeen;
      for (const tweet of ordered) {
        if (remaining.has(tweet.id)) break;
        if (captured.has(tweet.id)) {
          watermark = advanceWatermark(watermark, tweet.id);
        }
      }
      seen[key] = watermark;
      writePrivateJson(seenFile, seen);
    }
    if (timeline.coverageComplete && receipt.pendingCount === 0 && allChildrenSucceeded) receipt.status = "complete";
    return receipt;
  } catch (error) {
    receipt.failureReason = processingFailureReason(error);
    if (error instanceof OfficialApiError) { receipt.status = error.status; receipt.failureReason = error.reason; }
    if (provider === "fxtwitter" && error instanceof OfficialApiError && error.status === "partial"
        && !receipt.postProcessing?.length && error.reason !== "round_deadline") {
      receipt.retryOfficial = true;
      receipt.coverageComplete = false;
    }
    if (error instanceof XCooldownError) {
      receipt.status = "rate_limited";
      receipt.retryNotBefore = error.retryNotBefore;
    }
    return receipt;
  } finally {
    capture?.close();
    if (browser) await browser.close().catch(() => {});
    receipt.finishedAt = new Date().toISOString();
    writePrivateJson(receiptFile, receipt);
  }
}

if (/radar-monitor[/\\]index/.test(process.argv[1] ?? "")) {
  runRadarMonitor().then(receipt => {
    console.log(JSON.stringify({ runId: receipt.runId, handle: receipt.handle, status: receipt.status,
      observed: receipt.observedPostIds.length, completed: receipt.completedPostIds.length,
      pending: receipt.pendingCount, retryNotBefore: receipt.retryNotBefore }));
    process.exitCode = receipt.status === "complete" ? 0 : 1;
  }).catch(() => { console.error("radar monitor input or receipt persistence failed"); process.exitCode = 1; });
}
