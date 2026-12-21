import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { download, resolveFolder, renderCover, MAX_VIDEO_BYTES } from "./collect";
import { planPostTranslation, translateAndPersistPost, writePostFiles, preserveContextReference } from "./post-content";
import { PostData, ReferenceMediaItem } from "./types";
import { ensureApiVideo } from "./official-api-video";
import { assertXCooldown, XCooldownError } from "./x-round-traffic";
import { OfficialApiError } from "./official-api-client";

function completeFile(file: string): boolean {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile() || fs.statSync(file).size === 0) return false;
  return true;
}
function ensureMedia(url: string, destination: string): void {
  if (!validCdn(url)) throw new OfficialApiError("partial", "invalid_media_url");
  if (completeFile(destination)) return;
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    download(url,temporary);
    if (!completeFile(temporary)) throw new OfficialApiError("partial","media_not_complete");
    fs.renameSync(temporary,destination);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

function validCdn(url: string, video = false): boolean {
  const parsed = new URL(url);
  return parsed.protocol === "https:" && !parsed.username && !parsed.password && !parsed.port
    && parsed.hostname === (video ? "video.twimg.com" : "pbs.twimg.com");
}

function persistAttachment(post: PostData, item: ReferenceMediaItem, folder: string,
  file: string, context: "post" | "quote"): boolean {
  assertXCooldown();
  if (!item.source_url) throw new OfficialApiError("partial", "missing_media_source");
  if (!/^media\/(?:photo\d+|video\d+|quoted-\d+-\d+)\.(?:jpg|mp4)$/.test(file)) {
    throw new OfficialApiError("partial", "invalid_media_path");
  }
  if (item.type === "video" || item.type === "animated_gif") {
    if (![item.source_url, ...(item.video_variants || [])].every(url => validCdn(url, true))) {
      throw new OfficialApiError("partial", "invalid_media_url");
    }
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
export function persistApiSource(post: PostData): string {
  assertXCooldown();
  const folder = resolveFolder(post), file = path.join(folder,"post.json");
  if (fs.existsSync(file)) {
    const previous = JSON.parse(fs.readFileSync(file,"utf8")) as PostData;
    if (previous.tweet_id !== post.tweet_id) throw new Error("existing API material identity mismatch");
    if (JSON.stringify(previous.text_en) === JSON.stringify(post.text_en)) post.text_zh = previous.text_zh;
    if (post.reply_to) post.reply_to = preserveContextReference(previous.reply_to,post.reply_to);
    if (post.quoted) post.quoted = preserveContextReference(previous.quoted,post.quoted);
  }
  if (!post.collection) throw new Error("API material source missing");
  post.collection = { provider: post.collection.provider, status: "pending", attempted_at: new Date().toISOString() };
  planPostTranslation(post);
  writePostFiles(post, folder);
  return folder;
}

export function readApiPost(folder: string, id: string): PostData {
  const file = path.join(folder, "post.json");
  if (!fs.lstatSync(file).isFile() || !fs.lstatSync(folder).isDirectory()
    || !fs.lstatSync(path.join(folder, "media")).isDirectory()) throw new Error("invalid API material path");
  const post = JSON.parse(fs.readFileSync(file, "utf8")) as PostData;
  if (post.tweet_id !== id || !["official-api", "fxtwitter"].includes(post.collection?.provider ?? "")) {
    throw new Error("API material identity changed");
  }
  return post;
}

function identity(post: PostData): string {
  return JSON.stringify([post.collection?.provider, post.tweet_id, post.text_en,
    post.reply_to?.tweet_id, post.reply_to?.text_en, post.quoted?.tweet_id, post.quoted?.text_en]);
}

// Never hold the short file lock during a network, model or rendering operation.
function mergeStage(folder: string, post: PostData, update: (current: PostData) => void): void {
  writePostFiles(post, folder, { mergeLatest(current) {
    if (identity(current) !== identity(post)) throw new Error("source changed during processing");
    update(current);
    return current;
  } });
}

export async function translateApiSource(folder: string, id: string): Promise<void> {
  const post = readApiPost(folder, id);
  const persistTranslation = () => mergeStage(folder, post, current => {
    current.text_zh = post.text_zh;
    if (current.reply_to && post.reply_to) current.reply_to.text_zh = post.reply_to.text_zh;
    if (current.quoted && post.quoted) current.quoted.text_zh = post.quoted.text_zh;
    current.translation = post.translation;
  });
  try { await translateAndPersistPost(post, folder, undefined, { persistTranslation }); }
  catch (error) {
    if (error instanceof XCooldownError || (error as NodeJS.ErrnoException | null)?.code) throw error;
    throw new OfficialApiError("partial", "translation_or_text_save_failed");
  }
}

export function processApiMedia(folder: string, id: string): void {
  assertXCooldown();
  const post = readApiPost(folder, id);
  if (post.collection?.media_ready) return;
  const before = JSON.stringify([post.media, post.quoted?.media]);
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
  mergeStage(folder, post, current => {
    if (JSON.stringify([current.media, current.quoted?.media]) !== before) {
      throw new Error("attachments changed during download");
    }
    current.author.avatar = post.author.avatar;
    current.media = post.media;
    if (current.quoted && post.quoted) {
      current.quoted.media = post.quoted.media;
      if (current.quoted.author_info && post.quoted.author_info) {
        current.quoted.author_info.avatar = post.quoted.author_info.avatar;
      }
    }
    if (current.reply_to && post.reply_to) current.reply_to.author.avatar = post.reply_to.author.avatar;
    current.collection!.skipped_media = post.collection!.skipped_media;
    current.collection!.media_ready = true;
  });
}

export function finishApiPost(folder: string, id: string): void {
  const post = readApiPost(folder, id);
  mergeStage(folder, post, current => {
    if (!current.collection?.media_ready || !["complete", "not_required"].includes(current.translation?.status || "")
      || planPostTranslation(structuredClone(current)).needsTranslation) {
      throw new Error("API material incomplete");
    }
    current.collection.status = "complete";
    current.collection.attempted_at = new Date().toISOString();
  });
  renderCover(folder);
}

export async function persistApiPost(post: PostData): Promise<string> {
  const folder = persistApiSource(post);
  await translateApiSource(folder, post.tweet_id);
  processApiMedia(folder, post.tweet_id);
  finishApiPost(folder, post.tweet_id);
  return folder;
}
