import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import puppeteer from "puppeteer-core";

const MAX_BROWSERS = 3;
const CLOSE_MS = 5_000;

function live(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function privateDirectory(dir: string): boolean {
  const info = fs.lstatSync(dir, { throwIfNoEntry: false });
  return !!info?.isDirectory() && info.uid === process.getuid!() && (info.mode & 0o077) === 0;
}

// Only ever remove the unique profile, not the reusable slot. Two collectors
// may reap the same dead owner while a third has already acquired the slot.
function release(profile: string): void {
  if (privateDirectory(profile)) fs.rmSync(profile, { recursive: true, force: true });
  try { fs.rmdirSync(path.dirname(profile)); }
  catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

function profileProcesses(profile: string) {
  try {
    const listing = execFileSync("/bin/ps", ["-axww", "-o", "uid=,pid=,ppid=,pgid=,command="],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 3_000 });
    return listing.split("\n").filter(line => (line + " ").includes(" --user-data-dir=" + profile + " "));
  } catch {
    // Never expose another process's arguments via execFileSync's error.output.
    throw new Error("无法核实采集浏览器的归属，已跳过回收");
  }
}

async function recover(slot: string): Promise<void> {
  if (!privateDirectory(slot)) return;
  const names = fs.readdirSync(slot);
  if (names.length === 0) {
    try { fs.rmdirSync(slot); }
    catch (error) {
      if (!["ENOENT", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    return;
  }
  if (names.length !== 1) return;
  const match = /^job-([1-9]\d{0,6})-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.exec(names[0]);
  if (!match) return;
  const owner = Number(match[1]);
  if (live(owner)) return;
  const profile = path.join(slot, names[0]);
  if (!privateDirectory(profile)) return;

  // Owner died without finally (e.g. Python's timeout). Chrome normally
  // quits on pipe EOF. If still stuck, require our private profile, nonce,
  // own UID and orphaned group leader; never target Chrome by name or age.
  let leader: number | undefined;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const rows = profileProcesses(profile);
    if (!rows.length) return release(profile);
    const row = rows.find(line => line.includes(" --x-collect-run=" + match[2] + " "));
    if (!row || !privateDirectory(profile) || live(owner)) return;
    const fields = row.trim().split(/\s+/);
    const [uid, pid, ppid, pgid] = fields.slice(0, 4).map(Number);
    if (uid !== process.getuid!() || ppid !== 1 || pid !== pgid || !(pid > 1) ||
        (leader !== undefined && pid !== leader) ||
        !fields.some(arg => arg === "--headless" || arg === "--headless=new") ||
        !fields.includes("--remote-debugging-pipe") || !fields.includes("--enable-automation")) return;
    leader = pid;
    // Recheck ownership above before escalating to the detached group.
    try { process.kill(signal === "SIGTERM" ? pid : -pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    await delay(signal === "SIGTERM" ? 1_000 : 200);
  }
  if (!profileProcesses(profile).length) release(profile);
}

async function acquire() {
  const root = path.join(os.tmpdir(), "x-collect-chrome-" + process.getuid!());
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!privateDirectory(root)) throw new Error("Unsafe x-collect temporary directory");
  const slots = Array.from({ length: MAX_BROWSERS }, (_, i) => path.join(root, "slot-" + i));
  for (let pass = 0; pass <= 30; pass++) {
    for (const slot of slots) {
      try { await recover(slot); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    for (const slot of slots) {
      if (fs.lstatSync(slot, { throwIfNoEntry: false })) continue;
      const lease = claim(root, slot);
      if (lease) return lease;
    }
    if (pass < 30) await delay(500);
  }
  throw new Error("X 采集浏览器并发槽位已满，本次未启动新浏览器");
}

function claim(root: string, slot: string) {
  const id = randomUUID();
  const name = "job-" + process.pid + "-" + id;
  // Publish an already nonempty directory atomically. rename cannot replace
  // another live (nonempty) slot, including across separate Node processes.
  const pending = fs.mkdtempSync(path.join(root, ".pending-"));
  try {
    fs.mkdirSync(path.join(pending, name), { mode: 0o700 });
    fs.renameSync(pending, slot);
    return { profile: path.join(slot, name), id };
  } catch (error) {
    if (fs.existsSync(pending)) fs.rmSync(pending, { recursive: true, force: true });
    if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

// Only short-lived headless collectors use this. The interactive login profile
// must never participate in cleanup. Puppeteer's default WebSocket leaves a
// detached Chrome alive on SIGKILL; a debugging pipe dies with the driver.
export async function launchCollectorBrowser(timeout = 30_000) {
  const lease = process.platform === "darwin" ? await acquire() : undefined;
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(), timeout + 5_000);
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      headless: true, pipe: true, timeout, signal: abort.signal,
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      userDataDir: lease?.profile,
      args: ["--no-sandbox", ...(lease ? ["--x-collect-run=" + lease.id] : [])],
    });
  } catch (error) {
    abort.abort();
    if (lease) release(lease.profile);
    throw error;
  } finally {
    clearTimeout(deadline);
  }

  const driver = browser;
  let closing: Promise<void> | undefined;
  async function shutdown(): Promise<void> {
    // Puppeteer's AbortSignal kills its own detached process group, including
    // renderers, if Browser.close is not acknowledged.
    const timer = setTimeout(() => abort.abort(), CLOSE_MS);
    try {
      await driver.close();
    } catch (error) {
      abort.abort();
      throw error;
    } finally {
      clearTimeout(timer);
      if (lease) release(lease.profile);
    }
  }
  return { browser, close: () => closing ??= shutdown() };
}
