import * as fs from "fs";
import * as path from "path";
import { PostData, QuotedPost, ReplyToPost } from "./types";
import { postBodyNeedsTranslation, replyToNeedsTranslation, writePostFiles } from "./post-content";
import { validTweetId } from "./post-content";
import { acquireFileLock } from "./post-lock";

export type ContextKind = "reply" | "quote" | "relations";
export { contextFields, ContextFields } from "./post-content";
export { preserveContextReference } from "./post-content";
export { validTweetId } from "./post-content";
export interface StoredPost { file: string; post: PostData }

export function libraryRoot(directory: string): string {
  let root = fs.realpathSync(directory);
  if (fs.existsSync(path.join(root, "post.json"))) root = path.dirname(root);
  if (/^\d{4}-\d{2}-\d{2}$/.test(path.basename(root)) || path.basename(root) === "_older") {
    root = path.dirname(root);
  }
  return root;
}

export function acquireContextLock(root: string): (() => void) | null {
  return acquireFileLock(path.join(root, ".context-repair.lock"));
}

export function readStoredPost(file: string): PostData {
  const post = JSON.parse(fs.readFileSync(file, "utf8")) as PostData;
  if (!validTweetId(post.tweet_id) || !Array.isArray(post.text_en) || !Array.isArray(post.text_zh)
    || !post.author || !Array.isArray(post.media)) throw new Error(`素材结构不完整: ${file}`);
  return post;
}

export function listStoredPosts(root: string): StoredPost[] {
  const posts: StoredPost[] = [];
  function visit(directory: string): void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "media") continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name === "post.json") {
        try { posts.push({ file, post: readStoredPost(file) }); }
        catch (error) { console.warn(`跳过无法读取的素材: ${error}`); }
      }
    }
  }
  visit(root);
  return posts;
}

export function referenceComplete(reference: ReplyToPost | QuotedPost | null | undefined): boolean {
  if (!reference || !validTweetId(reference.tweet_id)) return false;
  const author = typeof reference.author === "string" ? (reference as QuotedPost).author_info : reference.author;
  return Boolean(author?.handle && author.name && Number.isFinite(Date.parse(reference.created_at || ""))
    && Array.isArray(reference.text_en)
    && (reference.text_en.some(text => text.trim()) || reference.media?.some(item => item.source_url || "file" in item && item.file)));
}

export function missingContextKinds(post: PostData): ContextKind[] {
  const kinds: ContextKind[] = [];
  const replyId = post.reply_to_tweet_id || post.reply_to?.tweet_id;
  const quoteId = post.quoted_tweet_id || post.quoted?.tweet_id;
  if ((post.is_reply && !validTweetId(replyId)) || (post.quoted && !validTweetId(quoteId))) kinds.push("relations");
  if (validTweetId(replyId) && (post.reply_to?.tweet_id !== replyId || !referenceComplete(post.reply_to)
    || replyToNeedsTranslation(post.reply_to))) kinds.push("reply");
  if (validTweetId(quoteId) && (post.quoted?.tweet_id !== quoteId || !referenceComplete(post.quoted)
    || replyToNeedsTranslation(post.quoted))) kinds.push("quote");
  return kinds;
}

export function contextDue(post: PostData, kind: ContextKind, forceDue: boolean, now = Date.now()): boolean {
  if (forceDue) return true;
  const retry = post.context_repair?.[kind]?.next_retry_at;
  return !retry || !Number.isFinite(Date.parse(retry)) || Date.parse(retry) <= now;
}

export function mergeContext(file: string, before: PostData, updated: PostData): PostData | null {
  return writePostFiles(updated, path.dirname(file), { contextOnly: true, expectedContext: before });
}

export function portableReferences(post: PostData): { reply: ReplyToPost; quote: QuotedPost | null } {
  const { avatar, ...author } = post.author;
  if (!author.avatar_source_url && /^https:\/\//.test(avatar || "")) author.avatar_source_url = avatar;
  const media = post.media.filter(item => item.source_url).map(({ file: _file, ...item }) => item);
  const reply: ReplyToPost = {
    tweet_id: post.tweet_id, url: post.url, created_at: post.created_at, author,
    text_en: post.text_en, text_zh: post.text_zh, source_lang: post.source_lang,
    media: media.filter(item => item.type === "photo")
      .map(item => ({ type: "photo", source_url: item.source_url! })),
  };
  // A local video may have only a downloaded file. Do not pretend its portable quote is complete.
  const quote = post.media.some(item => !item.source_url) ? null : { ...asQuotedPost(reply), media };
  return { reply, quote };
}

export function localReferenceIndex(posts: StoredPost[]): Map<string, ReturnType<typeof portableReferences>> {
  const index = new Map<string, ReturnType<typeof portableReferences>>();
  for (const { post } of posts) {
    if (index.has(post.tweet_id) || postBodyNeedsTranslation(post)) continue;
    // A reused material's local avatar/media paths belong to its own directory.
    const references = portableReferences(post);
    if (referenceComplete(references.reply) || referenceComplete(references.quote)) index.set(post.tweet_id, references);
  }
  return index;
}

export function asQuotedPost(reference: ReplyToPost): QuotedPost {
  return { ...reference, author: reference.author.handle, author_info: reference.author };
}

