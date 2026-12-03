import * as fs from "node:fs";
import * as path from "node:path";
import type { CookieParam } from "puppeteer-core";

const X_DOMAINS = new Set(["x.com", ".x.com", "twitter.com", ".twitter.com"]);

export function validateXCookies(value: unknown): CookieParam[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 512) {
    throw new Error("独立 X 登录文件不是有效的 Cookie 数组");
  }
  const cookies = value.map((item: unknown): CookieParam => {
    if (!item || typeof item !== "object") throw new Error("独立 X 登录文件格式无效");
    const c = item as Record<string, unknown>;
    if (typeof c.domain !== "string" || !X_DOMAINS.has(c.domain)
      || typeof c.name !== "string" || !c.name || /[\r\n\t]/.test(c.name)
      || typeof c.value !== "string" || !c.value || /[\r\n]/.test(c.value)
      || typeof c.path !== "string" || !c.path.startsWith("/")
      || (c.expires !== undefined && (typeof c.expires !== "number" || !Number.isFinite(c.expires)))
      || (c.httpOnly !== undefined && typeof c.httpOnly !== "boolean")
      || (c.secure !== undefined && typeof c.secure !== "boolean")
      || (c.sameSite !== undefined && !["Strict", "Lax", "None"].includes(String(c.sameSite)))) {
      throw new Error("独立 X 登录文件含无效字段或非 X 域名");
    }
    return { name: c.name, value: c.value, domain: c.domain, path: c.path,
      expires: c.expires as number | undefined, httpOnly: c.httpOnly as boolean | undefined,
      secure: c.secure as boolean | undefined, sameSite: c.sameSite as CookieParam["sameSite"] };
  });
  const now = Date.now() / 1000;
  for (const name of ["auth_token", "ct0"]) {
    if (!cookies.some(c => c.name === name && ["x.com", ".x.com"].includes(c.domain || "")
      && c.path === "/" && (c.expires === undefined || c.expires <= 0 || c.expires > now))) {
      throw new Error("独立 X 登录未完成或已过期，请在专用窗口重新登录");
    }
  }
  return cookies;
}

/** Explicit selection never falls back to the old root file or personal Chrome. */
export function readExplicitXCookies(file: string): CookieParam[] {
  if (!file || !path.isAbsolute(file)) throw new Error("X_COOKIES_FILE 必须是私有文件的绝对路径");
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > 1024 * 1024 || (info.mode & 0o777) !== 0o600
      || (process.getuid && info.uid !== process.getuid())) {
      throw new Error("invalid file access");
    }
    return validateXCookies(JSON.parse(fs.readFileSync(fd, "utf8")));
  } catch {
    // Do not include the parse error: its message can contain Cookie contents.
    throw new Error("无法使用指定 X 登录文件：请核对文件、0600 权限和登录有效性；未回退旧账号");
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
