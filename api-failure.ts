import { XCooldownError } from "./x-round-traffic";
import { OfficialApiError } from "./official-api-client";
import { MediaDownloadError } from "./x-media-download";

export function processingFailureReason(error: unknown): string {
  if (error instanceof XCooldownError) return "rate_limited";
  if (error instanceof OfficialApiError || error instanceof MediaDownloadError) return error.reason;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOSPC") return "material_disk_full";
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return "material_write_denied";
  return "post_processing_incomplete";
}
