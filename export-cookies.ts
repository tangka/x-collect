/**
 * macOS-only: extracts and decrypts X/Twitter cookies from Chrome,
 * writes them to cookies.json for use by the Docker container.
 *
 * Run on the host before starting Docker, and daily to keep fresh.
 */
import "dotenv/config";
import Database from "better-sqlite3";
import { execSync } from "child_process";
import * as crypto from "crypto";
import * as path from "path";
import * as fs from "fs";
import { CookieParam } from "puppeteer-core";

function findRoot(dir: string): string {
  if (fs.existsSync(path.join(dir, ".env.example"))) return dir;
  const parent = path.dirname(dir);
  return parent !== dir ? findRoot(parent) : dir;
}
const ROOT = findRoot(__dirname);

const COOKIES_DB = process.env.COOKIES_DB
  ?? path.join(process.env.HOME!, "Library/Application Support/Google/Chrome/Default/Cookies");

interface ChromeCookieRow {
  name: string;
  encrypted_value: Buffer;
  host_key: string;
  path: string;
  is_secure: number;
  is_httponly: number;
  samesite: number;
}

function exportCookies(): void {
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
      const decrypted = Buffer.concat([d.update(buf.slice(3)), d.final()]);
      const text = decrypted.slice(32).toString("utf8");
      return text || decrypted.toString("utf8");
    } catch { return ""; }
  }

  const tmp = "/tmp/_chrome_cookies_export.db";
  fs.copyFileSync(COOKIES_DB, tmp);

  const db = new Database(tmp, { readonly: true });
  const rows = db.prepare<[], ChromeCookieRow>(`
    SELECT name, encrypted_value, host_key, path, is_secure, is_httponly, samesite
    FROM cookies
    WHERE host_key LIKE '%.x.com' OR host_key = 'x.com'
       OR host_key LIKE '%.twitter.com' OR host_key = 'twitter.com'
  `).all();
  db.close();

  const sameSiteMap: Record<number | string, "Strict" | "Lax" | "None"> = {
    "-1": "None", 0: "None", 1: "Lax", 2: "Strict",
  };

  const cookies: CookieParam[] = rows
    .map(r => ({
      name: r.name,
      value: decrypt(r.encrypted_value),
      domain: r.host_key,
      path: r.path || "/",
      httpOnly: Boolean(r.is_httponly),
      secure: Boolean(r.is_secure),
      sameSite: sameSiteMap[r.samesite] ?? "None",
    } satisfies CookieParam))
    .filter(c => c.value && c.name);

  const out = path.join(ROOT, "cookies.json");
  fs.writeFileSync(out, JSON.stringify(cookies, null, 2));
  console.log(`Exported ${cookies.length} cookies → ${out}`);
}

exportCookies();
