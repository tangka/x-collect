import * as fs from "node:fs";
import * as path from "node:path";
import type { HTTPRequest, HTTPResponse, Page } from "puppeteer-core";

export const X_RATE_LIMIT_EXIT_CODE = 4;

export class XCooldownError extends Error {
  constructor(readonly retryNotBefore: number) {
    super(`X 全局冷却至 ${new Date(retryNotBefore).toISOString()}，本轮停止，不切换账号重试`);
  }
}

export function isExplicitXRound(): boolean {
  return process.env.X_ROUND_END_AT !== undefined;
}

/** Ordinary collectors retain their retries; explicit radar rounds must stop. */
export function rethrowXRoundStop(error: unknown): void {
  if (!isExplicitXRound()) return;
  if (error instanceof XCooldownError) throw error;
  assertXCooldown();
}

function privatePath(name: "X_TRAFFIC_FILE" | "X_COOLDOWN_FILE"): string | undefined {
  const file = process.env[name];
  if (file === undefined) return;
  if (!file || !path.isAbsolute(file) || file.includes("\0")) throw new Error(`${name} 必须是私有绝对路径`);
  const parent = fs.lstatSync(path.dirname(file));
  if (!parent.isDirectory() || parent.isSymbolicLink() || (parent.mode & 0o777) !== 0o700
    || (process.getuid && parent.uid !== process.getuid())) {
    throw new Error(`${name} 的上级目录必须为当前用户的 0700 普通目录`);
  }
  return file;
}

function checkFile(fd: number): void {
  const info = fs.fstatSync(fd);
  if (!info.isFile() || (info.mode & 0o777) !== 0o600 || (process.getuid && info.uid !== process.getuid())) {
    throw new Error("X 运维文件必须为当前用户的 0600 普通文件");
  }
}

function cooldownValue(file: string): number {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    checkFile(fd);
    if (fs.fstatSync(fd).size > 4096) throw new Error("invalid cooldown size");
    const value = JSON.parse(fs.readFileSync(fd, "utf8")) as { retryNotBefore?: unknown };
    if (!Number.isSafeInteger(value?.retryNotBefore) || Number(value.retryNotBefore) < 0
      || Number(value.retryNotBefore) > 8.64e15) throw new Error("invalid cooldown deadline");
    return Number(value.retryNotBefore);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw new Error("X 全局冷却文件不可读或格式不合法，停止采集");
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function readXCooldown(): number {
  const file = privatePath("X_COOLDOWN_FILE");
  return file ? cooldownValue(file) : 0;
}

export function assertXCooldown(): void {
  const until = readXCooldown();
  if (until > Date.now()) throw new XCooldownError(until);
}

export function xRateLimitDeadline(headers: Record<string, string> = {}): number {
  const now = Date.now();
  const retry = headers["retry-after"]?.trim();
  const after = retry && /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry || "");
  const reset = Number(headers["x-rate-limit-reset"]) * 1000;
  const deadlines = [after, reset].filter(n => Number.isSafeInteger(n) && n > now && n <= 8.64e15);
  const serverDeadline = deadlines.length ? Math.max(...deadlines) : now + 15 * 60_000;
  const roundEnd = process.env.X_ROUND_END_AT;
  if (roundEnd === undefined) return serverDeadline;
  const roundDeadline = Date.parse(roundEnd);
  if (!Number.isSafeInteger(roundDeadline)) throw new Error("invalid X round end");
  // A short Retry-After never permits another author in the same round.
  return Math.max(serverDeadline, roundDeadline);
}

function saveCooldown(file: string, until: number): number {
  const lock = file + ".lock";
  let lockFd: number | undefined, directory: string | undefined;
  try {
    // Concurrent writers must not shorten a longer deadline. A lock failure
    // stops the caller; it never grants permission to send another request.
    lockFd = fs.openSync(lock, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
      | fs.constants.O_NOFOLLOW, 0o600);
    const retryNotBefore = Math.max(cooldownValue(file), until);
    directory = fs.mkdtempSync(path.join(path.dirname(file), ".x-cooldown-"));
    const temp = path.join(directory, "value.json");
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ retryNotBefore }) + "\n");
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
    return retryNotBefore;
  } catch {
    throw new Error("X 全局冷却记录写入失败，停止采集，不允许换号重试");
  } finally {
    if (directory) {
      const temp = path.join(directory, "value.json");
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
      fs.rmdirSync(directory);
    }
    if (lockFd !== undefined) { fs.closeSync(lockFd); fs.unlinkSync(lock); }
  }
}

/** One deadline implementation for browser, direct media and video downloads. */
export function recordXRateLimit(headers: Record<string, string> = {}): XCooldownError {
  let until = xRateLimitDeadline(headers);
  try {
    const file = privatePath("X_COOLDOWN_FILE");
    if (file) until = saveCooldown(file, until);
  } catch {
    const error = new XCooldownError(until);
    error.message += "；冷却记录写入失败，禁止继续本轮";
    throw error;
  }
  return new XCooldownError(until);
}

type TrafficKind = { resource: "document" | "api"; postId?: string };
type TrafficEntry = TrafficKind & { at: string; event: "request" | "response"; status?: number };

function kind(request: HTTPRequest): TrafficKind | undefined {
  let url: URL;
  try { url = new URL(request.url()); } catch { return; }
  if (url.protocol !== "https:" || !/(^|\.)(x|twitter)\.com$/.test(url.hostname)) return;
  const document = request.resourceType() === "document";
  const api = url.pathname.startsWith("/i/api/")
    || (/^api\.(x|twitter)\.com$/.test(url.hostname) && /^\/(?:graphql|1\.1|2)\//.test(url.pathname));
  if (!document && !api) return;
  const postId = /\/status\/(\d{1,20})(?:\/|$)/.exec(url.pathname)?.[1];
  return { resource: document ? "document" : "api", ...(postId ? { postId } : {}) };
}

function appendTraffic(file: string, entry: TrafficEntry): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT
      | fs.constants.O_NOFOLLOW, 0o600);
    checkFile(fd);
    fs.writeSync(fd, JSON.stringify(entry) + "\n");
  } catch { throw new Error("X 请求计数日志写入失败，停止采集"); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Cleanup must run in finally; it propagates persistence and cooldown errors. */
export function attachXTraffic(page: Page): () => void {
  const trafficFile = privatePath("X_TRAFFIC_FILE");
  const cooldownFile = privatePath("X_COOLDOWN_FILE");
  if (!trafficFile && !cooldownFile) return () => {};
  assertXCooldown();
  let failure: Error | undefined;
  const stop = (error: unknown) => {
    failure ??= error instanceof Error ? error : new Error("X 请求监测失败，停止采集");
    void page.close().catch(() => {});
  };
  const onRequest = (request: HTTPRequest) => {
    if (failure) return;
    const type = kind(request);
    if (!type) return;
    try {
      assertXCooldown();
      if (trafficFile) appendTraffic(trafficFile, { at: new Date().toISOString(), event: "request", ...type });
    } catch (error) { stop(error); }
  };
  const onResponse = (response: HTTPResponse) => {
    const type = kind(response.request());
    if (!type) return;
    try {
      const status = response.status();
      const limited = status === 429 ? recordXRateLimit(response.headers()) : undefined;
      if (trafficFile) appendTraffic(trafficFile, { at: new Date().toISOString(), event: "response", status, ...type });
      if (limited) stop(limited);
    } catch (error) { stop(error); }
  };
  page.on("request", onRequest);
  page.on("response", onResponse);
  return () => {
    page.off("request", onRequest);
    page.off("response", onResponse);
    if (failure) throw failure;
  };
}
