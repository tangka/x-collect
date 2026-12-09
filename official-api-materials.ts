import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { download, resolveFolder, renderCover, MAX_VIDEO_BYTES } from "./collect";
import { translateAndPersistPost, writePostFiles, preserveContextReference } from "./post-content";
import { PostData, ReferenceMediaItem } from "./types";
import { ensureApiVideo } from "./official-api-video";
import { assertXCooldown, XCooldownError } from "./x-round-traffic";
import { OfficialApiError } from "./official-api-client";

function completeFile(file: string): boolean {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile() || fs.statSync(file).size === 0) return false;
  return true;
}
function ensureMedia(url: string, destination: string): void {
  if (completeFile(destination)) return;
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    download(url,temporary);
    if (!completeFile(temporary)) throw new OfficialApiError("partial","media_not_complete");
    fs.renameSync(temporary,destination);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

function persistAttachment(post: PostData, item: ReferenceMediaItem, folder: string,
  file: string, context: "post" | "quote"): boolean {
  assertXCooldown();
  if (!item.source_url) throw new OfficialApiError("partial", "missing_media_source");
  if (item.type === "video" || item.type === "animated_gif") {
    if (!ensureApiVideo(item, path.join(folder, file))) {
      (post.collection!.skipped_media ??= []).push({ context, reason: "video_over_limit",
        limit_bytes: MAX_VIDEO_BYTES, source_urls: item.video_variants || [item.source_url] });
      return false;
    }
  } else ensureMedia(item.source_url, path.join(folder, file));
  item.file = file;
  return true;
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
  try { await translateAndPersistPost(post,folder); }
  catch (error) {
    if (error instanceof XCooldownError || (error as NodeJS.ErrnoException | null)?.code) throw error;
    throw new OfficialApiError("partial", "translation_or_text_save_failed");
  }
  if (post.author.avatar_source_url) {
    const avatar = "media/avatar.jpg";
    ensureMedia(post.author.avatar_source_url.replace(/_normal\./,"_400x400."),path.join(folder,avatar));
    post.author.avatar = avatar;
  }
  post.media = post.media.filter(item=>persistAttachment(post,item,folder,item.file,"post"));
  if (post.quoted?.media) {
    const quote = post.quoted;
    quote.media = quote.media!.filter((item,index)=>persistAttachment(post,item,folder,
      `media/quoted-${quote.tweet_id}-${index+1}.${item.type === "video" || item.type === "animated_gif" ? "mp4" : "jpg"}`, "quote"));
  }
  for (const ref of [post.reply_to?.author,post.quoted?.author_info]) {
    if (!ref?.avatar_source_url) continue;
    const name = ref === post.reply_to?.author ? "reply" : "quoted";
    const file = `media/${name}-avatar.jpg`;
    ensureMedia(ref.avatar_source_url.replace(/_normal\./,"_400x400."),path.join(folder,file)); ref.avatar = file;
  }
  assertXCooldown();
  post.collection = { ...post.collection, provider: "official-api", status: "complete", attempted_at: new Date().toISOString() };
  writePostFiles(post,folder);
  renderCover(folder);
  return folder;
}
