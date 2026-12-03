import "dotenv/config";
import { execSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import puppeteer, { CookieParam, HTTPRequest } from "puppeteer-core";
import { captureTweetJson } from "./tweet-json-fetcher";
import { deepFind, extractReplyToPost } from "./tweet-extract";
import { ReplyToPost } from "./types";
import { readExplicitXCookies } from "./x-cookie-session";
import { assertXCooldown, attachXTraffic } from "./x-round-traffic";

// Existing authenticated Chrome fetch path, shared by collection and context backfill.

function findRoot(dir: string): string {
  if (fs.existsSync(path.join(dir, ".env.example"))) return dir;
  const parent = path.dirname(dir);
  return parent !== dir ? findRoot(parent) : dir;
}

const ROOT = findRoot(__dirname);

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const COOKIES_DB =
  process.env.COOKIES_DB ?? path.join(process.env.HOME!, "Library/Application Support/Google/Chrome/Default/Cookies");

// ---------- cookie(macOS Chrome 解密 / 或 cookies.json)----------

export function getXCookies(): CookieParam[] {
  assertXCooldown();
  if (process.env.X_COOKIES_FILE !== undefined) return readExplicitXCookies(process.env.X_COOKIES_FILE);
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

// ---------- 抓取 ----------

export interface TweetJsonFetcher {
  fetch(url: string): Promise<unknown>;
  close(): Promise<void>;
}

export function handlePageRequest(request: HTTPRequest): void {
  if (request.isInterceptResolutionHandled()) return;
  const blocked = ["image", "media", "font"].includes(request.resourceType());
  void (blocked ? request.abort("blockedbyclient") : request.continue()).catch(() => {
    // Closing the page after the target response also cancels outstanding requests.
  });
}

export async function createTweetJsonFetcher(): Promise<TweetJsonFetcher> {
  const cookies = getXCookies();
  console.log(`注入 ${cookies.length} 个 x.com cookie`);
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  return {
    async fetch(url: string): Promise<unknown> {
      assertXCooldown();
      const page = await browser.newPage();
      let detachTraffic: (() => void) | undefined;
      try {
        detachTraffic = attachXTraffic(page);
        await page.setViewport({ width: 1280, height: 900 });
        for (const cookie of cookies) { try { await page.setCookie(cookie); } catch { /* skip */ } }
        page.on("request", handlePageRequest);
        await page.setRequestInterception(true);
        return await captureTweetJson(page, url, deepFind);
      } finally {
        page.off("request", handlePageRequest);
        await page.close().catch(() => {});
        detachTraffic?.();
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

export async function fetchReplyToPost(
  tweetId: string,
  fetchJson: (url: string) => Promise<unknown> = fetchTweetJson,
): Promise<ReplyToPost | null> {
  const id = String(tweetId ?? "").trim();
  if (!/^\d{1,20}$/.test(id)) return null;
  const json = await fetchJson(`https://x.com/i/status/${id}`);
  return extractReplyToPost(json, id);
}
