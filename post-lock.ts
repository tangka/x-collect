import * as fs from "fs";
import * as os from "os";
import { randomUUID } from "crypto";

// Shared lock ownership for the repair batch and short, synchronous post writes.
export function acquireFileLock(file: string): (() => void) | null {
  const owner = JSON.stringify({ pid: process.pid, host: os.hostname(), token: randomUUID() });
  try {
    fs.writeFileSync(file, owner, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    try {
      const holder = JSON.parse(fs.readFileSync(file, "utf8"));
      if (holder.host !== os.hostname() || !Number.isInteger(holder.pid) || holder.pid <= 0) return null;
      try { process.kill(holder.pid, 0); return null; }
      catch (failure) {
        if ((failure as NodeJS.ErrnoException).code !== "ESRCH") return null;
      }
    } catch { return null; }
    // Do not race other processes to reclaim a dead owner's pathname.
    throw new Error(`检测到失效锁，需确认后人工恢复: ${file}`);
  }
  return () => {
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === owner) fs.unlinkSync(file);
  };
}
