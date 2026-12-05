import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { download, resolveFolder, renderCover, MAX_VIDEO_BYTES } from "./collect";
import { translateAndPersistPost, writePostFiles, preserveContextReference } from "./post-content";
import { downloadQuotedMedia } from "./referenced-post";
import { PostData } from "./types";
import { assertXCooldown } from "./x-round-traffic";
import { OfficialApiError } from "./official-api-client";

function completeFile(file: string, video = false): boolean {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile() || fs.statSync(file).size === 0) return false;
  if (!video) return true;
  const fd = fs.openSync(file, "r"), header = Buffer.alloc(12);
  try { fs.readSync(fd, header, 0, 12, 0); } finally { fs.closeSync(fd); }
  return header.toString("ascii",4,8) === "ftyp" && fs.statSync(file).size <= MAX_VIDEO_BYTES;
}
function ensureMedia(url: string, destination: string, video = false): void {
  if (completeFile(destination,video)) return;
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    download(url,temporary,video ? MAX_VIDEO_BYTES : undefined);
    if (!completeFile(temporary,video)) throw new OfficialApiError("partial","media_not_complete");
    fs.renameSync(temporary,destination);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

/** No cookies or tweet-page fetches: the API owns the full post and context input. */
export async function persistApiPost(post: PostData): Promise<string> {
  assertXCooldown();
  const folder = resolveFolder(post), file = path.join(folder,"post.json");
  if (fs.existsSync(file)) {
    const previous = JSON.parse(fs.readFileSync(file,"utf8")) as PostData;
    if (previous.tweet_id !== post.tweet_id) throw new Error("existing API material identity mismatch");
    if (JSON.stringify(previous.text_en) === JSON.stringify(post.text_en)) post.text_zh = previous.text_zh;
    if (post.reply_to) post.reply_to = preserveContextReference(previous.reply_to,post.reply_to);
    if (post.quoted) post.quoted = preserveContextReference(previous.quoted,post.quoted);
  }
  // Persist pending before any long translation/download; restart cannot mistake it for completion.
  await translateAndPersistPost(post,folder);
  if (post.author.avatar_source_url) {
    const avatar = "media/avatar.jpg";
    ensureMedia(post.author.avatar_source_url.replace(/_normal\./,"_400x400."),path.join(folder,avatar));
    post.author.avatar = avatar;
  }
  for (const item of post.media) {
    assertXCooldown();
    if (!item.source_url) throw new OfficialApiError("partial","missing_media_source");
    ensureMedia(item.source_url,path.join(folder,item.file),item.type === "video" || item.type === "animated_gif");
  }
  downloadQuotedMedia(post.quoted,folder,(url,destination,maxBytes)=>ensureMedia(url,destination,maxBytes !== undefined),MAX_VIDEO_BYTES);
  for (const item of post.quoted?.media || []) {
    if (!item.file || !completeFile(path.join(folder,item.file),item.type === "video" || item.type === "animated_gif")) {
      throw new OfficialApiError("partial","quoted_media_not_complete");
    }
  }
  for (const ref of [post.reply_to?.author,post.quoted?.author_info]) {
    if (!ref?.avatar_source_url) continue;
    const name = ref === post.reply_to?.author ? "reply" : "quoted";
    const file = `media/${name}-avatar.jpg`;
    ensureMedia(ref.avatar_source_url.replace(/_normal\./,"_400x400."),path.join(folder,file)); ref.avatar = file;
  }
  assertXCooldown();
  post.collection = { provider: "official-api", status: "complete", attempted_at: new Date().toISOString() };
  writePostFiles(post,folder);
  renderCover(folder);
  return folder;
}
