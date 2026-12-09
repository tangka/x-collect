import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { download, MAX_VIDEO_BYTES } from "./collect";
import { OfficialApiError } from "./official-api-client";
import { checkMediaRateLimit, MediaDownloadError } from "./x-media-download";
import { assertXCooldown, XCooldownError } from "./x-round-traffic";
import { ReferenceMediaItem } from "./types";

export function completeVideo(file: string): boolean {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  const size = fs.statSync(file).size;
  if (size < 12 || size > MAX_VIDEO_BYTES) return false;
  const fd = fs.openSync(file, "r"), header = Buffer.alloc(12);
  try { fs.readSync(fd, header, 0, 12, 0); } finally { fs.closeSync(fd); }
  return header.toString("ascii", 4, 8) === "ftyp";
}

/** HEAD only: do not spend hundreds of MB finding out that a version is too large. */
function videoSize(url: string): number {
  assertXCooldown();
  const result = spawnSync("curl", ["-q", "--retry", "0", "-sSIL", "--max-redirs", "3",
    "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "10", "--max-time", "20", url],
  { encoding: "utf8", maxBuffer: 64 * 1024 });
  checkMediaRateLimit(result.stdout || "");
  assertXCooldown();
  if (result.status !== 0) throw new OfficialApiError("partial",
    result.status === 28 ? "video_size_timeout" : "video_size_request_failed");
  const blocks = (result.stdout || "").split(/\r?\n\r?\n/).filter(block=>/^HTTP\//.test(block));
  const final = blocks.at(-1) || "";
  const status = /^HTTP\/\S+\s+(\d+)/.exec(final)?.[1];
  if (status !== "200") throw new OfficialApiError("partial", `video_size_http_${status || "unknown"}`);
  const size = Number(/^content-length:\s*(\d+)\s*$/im.exec(final)?.[1]);
  if (!Number.isSafeInteger(size) || size <= 0) throw new OfficialApiError("partial", "video_size_unavailable");
  return size;
}

/** false means every version was positively measured over the cap, not a network failure. */
export function ensureApiVideo(item: ReferenceMediaItem, destination: string): boolean {
  if (completeVideo(destination)) return true;
  const candidates = [...new Set(item.video_variants?.length ? item.video_variants : [item.source_url || ""])];
  let failure: OfficialApiError | undefined;
  for (const url of candidates) {
    let size: number;
    try { size = videoSize(url); }
    catch (error) {
      if (error instanceof XCooldownError || !(error instanceof OfficialApiError)) throw error;
      failure = error; continue;
    }
    if (size > MAX_VIDEO_BYTES) continue;
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      download(url, temporary, MAX_VIDEO_BYTES);
      if (!completeVideo(temporary) || fs.statSync(temporary).size !== size) {
        throw new OfficialApiError("partial", "video_download_incomplete");
      }
      fs.renameSync(temporary, destination);
      item.source_url = url;
      return true;
    } catch (error) {
      if (error instanceof XCooldownError || error instanceof OfficialApiError) throw error;
      if (error instanceof MediaDownloadError) {
        if (error.reason === "media_over_limit") continue;
        throw new OfficialApiError("partial", error.reason.replace(/^media_/, "video_"));
      }
      throw new OfficialApiError("partial", "video_download_failed");
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  }
  if (failure) throw failure;
  return false;
}
