import { spawn, spawnSync, SpawnSyncReturns } from "node:child_process";
import { assertXCooldown, isExplicitXRound, recordXRateLimit, XCooldownError } from "./x-round-traffic";

export class MediaDownloadError extends Error {
  constructor(readonly reason: string) { super(reason); }
}

// Headers stay in memory: never log URLs, cookies or raw downloader output.
export function checkMediaRateLimit(headers: string): void {
  if (!isExplicitXRound()) return;
  for (const block of headers.split(/\r?\n\r?\n/)) {
    if (!/^HTTP\/\S+\s+429(?:\s|$)/i.test(block.trim())) continue;
    const delays: Record<string, string> = {};
    for (const line of block.split(/\r?\n/).slice(1)) {
      const field = /^(retry-after|x-rate-limit-reset):\s*(.*?)\s*$/i.exec(line);
      if (field) delays[field[1].toLowerCase()] = field[2];
    }
    throw recordXRateLimit(delays);
  }
}

type VideoResult = Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr" | "error">;

export async function runVideoDownload(base: string[], args: string[], capture = false): Promise<VideoResult> {
  if (!isExplicitXRound()) {
    return spawnSync(base[0], [...base.slice(1), ...args], capture
      ? { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
      : { encoding: "utf8", stdio: "inherit" });
  }
  assertXCooldown();
  return new Promise((resolve, reject) => {
    const child = spawn(base[0], [...base.slice(1), "--ignore-config", "--retries", "0",
      "--fragment-retries", "0", "--extractor-retries", "0", "--file-access-retries", "0",
      "--abort-on-unavailable-fragments", "--socket-timeout", "60", ...args],
    { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", diagnostic = "", failure: Error | undefined;
    let forceKill: NodeJS.Timeout | undefined;
    const terminate = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
      forceKill ??= setTimeout(() => {
        try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }, 5000);
      forceKill.unref();
    };
    const onTermination = () => {
      failure ??= new Error("本轮已停止，视频下载中止");
      terminate();
    };
    process.once("SIGTERM", onTermination);
    process.once("SIGINT", onTermination);
    const check = (chunk: string) => {
      diagnostic = (diagnostic + chunk).slice(-8192);
      if (failure || !/(?:HTTP(?:\s+Error)?[\s:=]+429\b|\b429\s*:\s*Too Many Requests\b)/i.test(diagnostic)) return;
      try { failure = recordXRateLimit(); }
      catch (error) { failure = error instanceof Error ? error : new XCooldownError(Date.now()); }
      terminate();
    };
    child.stdout.on("data", (data: Buffer) => {
      // JSON metadata may contain post text mentioning 429; inspect diagnostics only.
      if (!capture) check(data.toString());
      if (capture) {
        stdout += data.toString();
        if (Buffer.byteLength(stdout) > 16 * 1024 * 1024) {
          failure ??= new Error("视频预检输出超过上限");
          terminate();
        }
      }
    });
    child.stderr.on("data", (data: Buffer) => { check(data.toString()); });
    child.once("error", error => { failure ??= error; });
    child.once("close", status => {
      if (forceKill) clearTimeout(forceKill);
      process.off("SIGTERM", onTermination);
      process.off("SIGINT", onTermination);
      if (failure) reject(failure);
      else resolve({ status, stdout, stderr: "" });
    });
  });
}
