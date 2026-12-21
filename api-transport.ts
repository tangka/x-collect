import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { assertXCooldown, recordXRateLimit } from "./x-round-traffic";

export type ApiProvider = "official-api" | "fxtwitter";

export class ApiReadError extends Error {
  constructor(readonly status: "budget_exhausted" | "auth_required" | "partial", readonly reason: string) {
    super(`X API: ${reason}`);
  }
}

export function apiTraffic(provider: ApiProvider, value: Record<string, unknown>): void {
  const file = process.env.X_TRAFFIC_FILE;
  if (!file || !path.isAbsolute(file)) throw new Error("API traffic path missing");
  const fd = fs.openSync(file, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY
    | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.()) throw new Error("unsafe API traffic file");
    fs.writeSync(fd, JSON.stringify({ at: new Date().toISOString(), resource: "api", provider,
      runId: process.env.X_ROUND_ID,
      ...(provider === "official-api" && process.env.X_API_FALLBACK === "1" ? { fallback: true } : {}), ...value }) + "\n");
  } finally { fs.closeSync(fd); }
}

type Endpoint = { provider: "official-api"; token: string } | { provider: "fxtwitter" };

// No external origins, cookies, follow-redirects or credentials on public requests.
export function requestApi(endpoint: Endpoint, route: string, params: URLSearchParams, operation: string) {
  assertXCooldown();
  const deadline = Date.parse(process.env.X_ROUND_END_AT || "");
  if (!Number.isFinite(deadline) || Date.now() >= deadline - 5000) throw new ApiReadError("partial", "round_deadline");
  const paid = endpoint.provider === "official-api";
  const origin = paid ? "https://api.x.com" : "https://api.fxtwitter.com";
  const url = new URL(route, origin);
  if (url.origin !== origin || !route.startsWith("/2/")) throw new Error("invalid API origin");
  url.search = params.toString();
  apiTraffic(endpoint.provider, { event: "request", operation });
  const result = spawnSync("curl", ["-q", "--silent", "--show-error", "--include", "--retry", "0",
    "--proto", "=https", "--max-time", paid ? "30" : "12", "--connect-timeout", paid ? "10" : "5",
    ...(paid ? ["--config", "-"] : []), url.href], {
    input: paid ? `header = "Authorization: Bearer ${endpoint.token}"\n` : "",
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: Math.min(paid ? 35_000 : 15_000, deadline - Date.now())
  });
  let body = result.stdout || "", status = 0;
  let headers: Record<string, string> = {};
  while (/^HTTP\//.test(body)) {
    const boundary = body.search(/\r?\n\r?\n/);
    if (boundary < 0) break;
    const block = body.slice(0, boundary);
    status = Number(block.match(/^HTTP\/\S+\s+(\d{3})/)?.[1]); headers = {};
    for (const line of block.split(/\r?\n/).slice(1)) {
      const match = /^([^:]+):\s*(.*)$/.exec(line); if (match) headers[match[1].toLowerCase()] = match[2];
    }
    body = body.slice(boundary).replace(/^\r?\n\r?\n/, "");
  }
  if (result.status !== 0 && status === 200 && !body.trim()) status = 0;
  apiTraffic(endpoint.provider, { event: "response", operation, status, transportOk: result.status === 0 });
  if (status === 429) throw recordXRateLimit(headers);
  return { status, headers, body, transportOk: result.status === 0 };
}
