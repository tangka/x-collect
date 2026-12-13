import * as fs from "node:fs";
import * as path from "node:path";
import { ApiWorkQueue, materialDirectory } from "./api-work-queue";
import { readApiPost, persistApiSource } from "./official-api-materials";
import { PostData } from "./types";

export interface Handoff {
  source: string;
  post: string;
  job: number;
}

// The timeline cursor describes raw coverage, not translation or media delivery.
// A durable mapping also covers a crash after enqueue but before saving seen.
export class ApiCapture {
  private readonly queue: ApiWorkQueue;
  constructor(file: string, private library: string, private handle: string, private run: string,
    private priority: boolean) {
    this.queue = new ApiWorkQueue(file);
  }
  close() { this.queue.close(); }

  known(source: string): string | undefined {
    return this.queue.locate(this.library, source)?.post;
  }

  store(source: string, post: string, material: () => PostData): Handoff {
    const existing = this.queue.locate(this.library, source, post);
    if (existing && existing.post !== post) throw Error("source identity changed");
    if (!existing) {
      const value = material();
      if (value.tweet_id !== post) throw Error("unexpected original");
      const folder = persistApiSource(value);
      const saved = readApiPost(folder, post);
      if (!saved.collection || saved.collection.status !== "pending") throw Error("unverified capture");
      // The handoff references this file, not a second copy of the original.
      const fd = fs.openSync(path.join(folder, "post.json"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      this.queue.enqueue({ folder, library: this.library, source, post, handle: this.handle,
        run: this.run, priority: this.priority });
    } else {
      const folder = materialDirectory(existing);
      readApiPost(folder, post);
      this.queue.bind(existing.job, this.library, source, this.handle, this.run, this.priority);
    }
    const row = this.queue.locate(this.library, source);
    if (!row || row.post !== post) throw Error("work handoff missing");
    return { source, post, job: row.job };
  }
}
