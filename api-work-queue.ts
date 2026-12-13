import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";

export type Stage = "translation" | "media" | "finish";
export type Lane = "translation" | "media";
export interface Work {
  job: number; stage: Stage; post: string; folder: string; library: string;
  priority: number; handle: string; attempts: number; run: string;
}
export interface Capture {
  library: string; folder: string; post: string; source: string;
  handle: string; priority: boolean; run: string;
}

const validId = (s: string) => /^\d{1,20}$/.test(s);

function privateDatabase(file: string) {
  const parent = path.dirname(file), st = fs.lstatSync(parent);
  if (!path.isAbsolute(file) || !st.isDirectory() || st.uid !== process.getuid?.() ||
      (st.mode & 0o777) !== 0o700 || fs.realpathSync(parent) !== parent) throw Error("unsafe job directory");
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== st.uid || (s.mode & 0o777) !== 0o600) throw Error("unsafe job file");
  } finally { fs.closeSync(fd); }
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
  return db;
}

// Each lane has one OS-owned lease. A crash releases it without expiring a
// legitimate slow job; a restarted worker can reclaim only its own lane.
export function acquireLane(file: string, lane: Lane) {
  const lease = privateDatabase(file + "." + lane);
  try {
    lease.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    return () => lease.close();
  } catch (error) { lease.close(); throw error; }
}

export function materialDirectory(row: Pick<Work, "library" | "folder" | "post">): string {
  if (!validId(row.post) || !path.isAbsolute(row.library) || fs.realpathSync(row.library) !== row.library ||
      !/^\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}_[A-Za-z0-9_]{1,15}_\d+$/.test(row.folder)
      || !row.folder.endsWith("_" + row.post)) throw Error("invalid material identity");
  // The existing library organizer can move a day into _older during a retry.
  for (const relative of [row.folder, path.join("_older", path.basename(row.folder))]) {
    const full = path.join(row.library, relative);
    if (fs.existsSync(full) && fs.realpathSync(full) === full && fs.lstatSync(full).isDirectory()) return full;
  }
  throw Error("material folder missing");
}

export class ApiWorkQueue {
  private readonly db: DatabaseSync;
  constructor(file: string) {
    this.db = privateDatabase(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS materials (
        job INTEGER PRIMARY KEY, library TEXT NOT NULL, post TEXT NOT NULL, folder TEXT NOT NULL,
        priority INTEGER NOT NULL, handle TEXT NOT NULL, run TEXT NOT NULL, captured INTEGER NOT NULL,
        finished INTEGER, UNIQUE(library,post)
      );
      CREATE TABLE IF NOT EXISTS sources (
        library TEXT NOT NULL, source TEXT NOT NULL, job INTEGER NOT NULL REFERENCES materials(job),
        PRIMARY KEY(library,source)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS stages (
        job INTEGER NOT NULL REFERENCES materials(job), stage TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        available INTEGER NOT NULL DEFAULT 0, started INTEGER, completed INTEGER, reason TEXT,
        PRIMARY KEY(job,stage)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS stage_due ON stages(stage,available) WHERE state='pending';
    `);
  }

  close() { this.db.close(); }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  locate(library: string, source: string, post?: string) {
    return this.db.prepare(`
      SELECT m.job, m.library, m.folder, m.post, m.finished FROM materials m WHERE m.library=?
      AND (m.post=? OR m.job=(SELECT job FROM sources WHERE library=? AND source=?)) LIMIT 1
    `).get(library, post ?? source, library, source) as
      Pick<Work, "job" | "library" | "folder" | "post"> & { finished: number | null } | undefined;
  }

  // A source repost and the original can share one job. Commit the source
  // mapping and both tasks together, before the collection cursor advances.
  enqueue(input: Capture): void {
    const { library, source, post, handle, run } = input;
    if (!validId(source) || !/^[a-z0-9_]{1,15}$/.test(handle) || !/^[A-Za-z0-9_.:-]{1,128}$/.test(run)) {
      throw Error("invalid capture");
    }
    const folder = path.relative(library, input.folder);
    if (materialDirectory({ library, folder, post }) !== input.folder) throw Error("capture path mismatch");
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO materials(library,post,folder,priority,handle,run,captured) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(library,post) DO UPDATE SET priority=1, handle=excluded.handle, run=excluded.run
          WHERE excluded.priority>priority AND finished IS NULL
      `).run(library, post, folder, Number(input.priority), handle, run, Date.now());
      const { job } = this.db.prepare("SELECT job FROM materials WHERE library=? AND post=?")
        .get(library, post) as { job: number };
      this.bindSource(job,library,source);
      const add = this.db.prepare("INSERT OR IGNORE INTO stages(job,stage) VALUES(?,?)");
      for (const stage of ["translation","media","finish"]) add.run(job,stage);
    });
  }

  private bindSource(job: number, library: string, source: string) {
    this.db.prepare("INSERT OR IGNORE INTO sources(library,source,job) VALUES(?,?,?)").run(library,source,job);
    if (this.db.prepare("SELECT job FROM sources WHERE library=? AND source=?").get(library,source)?.job !== job) {
      throw Error("ambiguous source binding");
    }
  }

  bind(job: number, library: string, source: string, handle: string, run: string, priority: boolean) {
    this.transaction(() => {
      this.bindSource(job,library,source);
      if (priority) this.db.prepare("UPDATE materials SET priority=1,handle=?,run=? WHERE job=? AND priority=0 AND finished IS NULL")
        .run(handle,run,job);
    });
  }

  recover(lane: Lane) {
    return this.db.prepare(`
      UPDATE stages SET state='pending' WHERE state='working' AND stage IN (?,?)
    `).run(lane, lane === "media" ? "finish" : lane).changes;
  }

  // One synchronous caller per lane holds the lease even while three
  // translations await the SDK. Re-evaluate priority when each slot opens.
  claim(lane: Lane): Work | undefined {
    const row = this.db.prepare(`
      SELECT m.job,m.library,m.folder,m.post,m.priority,m.handle,m.run,s.stage,s.attempts
      FROM stages s JOIN materials m USING(job)
      WHERE s.stage IN (?,?) AND s.state='pending' AND s.available<=?
        AND (s.stage!='finish' OR NOT EXISTS(
          SELECT 1 FROM stages other WHERE other.job=m.job AND other.stage!='finish' AND other.state!='done'
        ))
      ORDER BY m.priority DESC, (s.stage='finish') DESC, m.captured, m.job LIMIT 1
    `).get(lane, lane === "media" ? "finish" : lane, Date.now()) as unknown as Work | undefined;
    if (!row) return;
    const result = this.db.prepare(`
      UPDATE stages SET state='working', started=?, attempts=attempts+1 WHERE job=? AND stage=? AND state='pending'
    `).run(Date.now(), row.job, row.stage);
    if (!result.changes) return;
    return { ...row, attempts: row.attempts + 1 };
  }

  complete(row: Work) {
    this.transaction(() => {
      const at = Date.now();
      if (!this.db.prepare(`
        UPDATE stages SET state='done',completed=?,reason=NULL WHERE job=? AND stage=? AND state='working'
      `).run(at,row.job,row.stage).changes) throw Error("missing active stage");
      if (row.stage === "finish") {
        this.db.prepare("UPDATE materials SET finished=? WHERE job=?").run(at,row.job);
      }
    });
  }

  retry(row: Work, reason: string, resume = 0): number {
    const delay = Math.min(3600_000, 30_000 * 2 ** Math.min(7, row.attempts - 1));
    const at = Math.max(Date.now() + delay, resume);
    this.db.prepare(`
      UPDATE stages SET state='pending', available=?, reason=? WHERE job=? AND stage=? AND state='working'
    `).run(at,reason,row.job,row.stage);
    return at;
  }
}
