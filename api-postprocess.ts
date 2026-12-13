import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { acquireLane, ApiWorkQueue, Lane, materialDirectory, Work } from "./api-work-queue";
import { finishApiPost, processApiMedia, translateApiSource } from "./official-api-materials";
import { readXCooldown, XCooldownError } from "./x-round-traffic";
import { processingFailureReason } from "./api-failure";

// Media uses synchronous curl and cover rendering, so it must never share
// the event loop used by the author scanner or the three SDK slots.
function send(event: string, fields: Record<string, unknown>): void {
  const row = { event, at: new Date().toISOString(), ...fields };
  if (process.send && process.connected) process.send(row);
  else console.log(JSON.stringify(row));
}

async function run(lane: Lane) {
  const file = process.env.X_POST_QUEUE;
  const libraries: unknown = JSON.parse(process.env.X_POST_LIBRARIES || "null");
  const slotMs = Number(process.env.X_POST_SLOT_MS);
  if (!file || !Array.isArray(libraries) || !libraries.length || !libraries.every(p => typeof p === "string"
      && path.isAbsolute(p) && path.resolve(p) === p) || !Number.isSafeInteger(slotMs) || slotMs < 1000
      || !process.env.X_COOLDOWN_FILE) throw Error("invalid worker configuration");
  const allowed = new Set<string>(libraries);
  const width = lane === "translation" ? 3 : 1;
  const release = acquireLane(file, lane);
  const queue = new ApiWorkQueue(file);
  const paused = path.join(path.dirname(file), "paused");
  let stopping = false;
  const stop = () => { stopping = true; };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.once("disconnect", stop);

  async function processOne(work: Work, slot: number) {
    const info = { lane, slot, stage: work.stage, priority: work.priority, handle: work.handle,
      run: work.run, post: work.post, job: work.job, attempt: work.attempts };
    send("start", info);
    try {
      if (!allowed.has(work.library)) throw Error("unexpected material root");
      const folder = materialDirectory(work);
      if (work.stage === "translation") await translateApiSource(folder, work.post);
      else if (work.stage === "media") {
        // A post can be queued across rounds. A CDN 429 still stops new X
        // requests through the end of the slot in which the request occurs.
        process.env.X_ROUND_END_AT = new Date((Math.floor(Date.now() / slotMs) + 1) * slotMs).toISOString();
        processApiMedia(folder, work.post);
      } else finishApiPost(folder, work.post);
    } catch (error) {
      const resume = error instanceof XCooldownError ? error.retryNotBefore : 0;
      const reason = processingFailureReason(error);
      const retryAt = queue.retry(work, reason, resume);
      send("retry", { ...info, reason, retryAt });
      return;
    }
    queue.complete(work);
    send("done", info);
  }

  async function drain(slot: number) {
    while (!stopping) {
      if (!fs.existsSync(paused) && (lane === "translation" || readXCooldown() <= Date.now())) {
        const task = queue.claim(lane);
        if (task) {
          await processOne(task, slot);
          continue;
        }
      }
      await delay(800);
    }
  }

  try {
    const recovered = queue.recover(lane);
    send("ready", { lane, width, recovered });
    const tasks = Array.from({ length: width }, (_, slot) => drain(slot).catch(error => {
      stop();
      throw error;
    }));
    const results = await Promise.allSettled(tasks);
    if (results.some(r => r.status === "rejected")) throw Error("worker failed");
  } finally {
    queue.close();
    release();
    if (process.connected) process.disconnect?.();
  }
}

process.umask(0o077);
const lane = process.argv[2];
if (lane !== "translation" && lane !== "media") throw Error("invalid post-processing lane");
run(lane).catch(() => {
  process.stderr.write("official API processing worker unavailable\n");
  process.exitCode = 1;
  if (process.connected) process.disconnect?.();
});
