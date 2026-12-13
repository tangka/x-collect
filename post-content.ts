import "dotenv/config";
import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import { PostData, QuotedPost, ReferenceMediaItem, ReplyToPost } from "./types";
import { translateWithCodex } from "./codex-translator";
import { acquireFileLock } from "./post-lock";

export const TARGET_LANG = process.env.TARGET_LANG ?? "zh";

export async function translate(paragraphs: string[]): Promise<string[]> {
  if (paragraphs.length === 0) return [];
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await translateWithCodex(paragraphs, { targetLang: TARGET_LANG });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("翻译失败");
}

export function writeContentMd(post: PostData, folder: string): void {
  const labels = { time: "时间", views: "浏览", replies: "回复", retweets: "转发", likes: "点赞" };
  const originalBody = (post.content_md?.length ? post.content_md : post.text_en).join("\n\n");
  const translatedBody = post.text_zh.length
    ? post.text_zh.join("\n\n")
    : (isSameTargetLang(post.source_lang, TARGET_LANG, post.text_en) && TARGET_LANG === "zh"
      ? "原文已是中文。"
      : (post.translation?.status === "pending" ? "（译文待补，英文原文已保存。）" : ""));
  const replyToOriginal = post.reply_to?.text_en.join("\n\n") ?? "";
  const replyToTranslation = post.reply_to?.text_zh?.join("\n\n") ?? "";
  const md = `# ${post.author.name} (${post.author.handle})${post.is_retweet ? "  · 转推" : ""}

**${labels.time}：** ${post.created_at}
**${labels.views}：** ${post.metrics.views} · **${labels.replies}：** ${post.metrics.reply} · **${labels.retweets}：** ${post.metrics.retweet} · **${labels.likes}：** ${post.metrics.like}
**URL：** ${post.url}

---

## 原文

${originalBody}

${post.reply_to ? `## 回复的原帖（原文）${post.reply_to.author.handle}\n\n${replyToOriginal}\n\n${replyToTranslation ? `## 回复的原帖（译文）\n\n${replyToTranslation}\n\n` : ""}` : ""}

## 译文

${translatedBody}
${post.quoted ? `\n## 引用推 ${post.quoted.author}\n\n${post.quoted.text_en.join("\n\n")}\n${
    post.quoted.text_zh?.length ? `\n### 引用推译文\n\n${post.quoted.text_zh.join("\n\n")}\n` : ""}${
    post.quoted.media?.length ? `\n### 引用推媒体\n\n${post.quoted.media.map(item => `- ${item.type}: ${item.file || item.source_url || "暂不可用"}`).join("\n")}\n` : ""}` : ""}${
    post.media.length ? `\n## 媒体\n\n${post.media.map(m => `- ${m.type}: ${m.file}`).join("\n")}\n` : ""
  }`;
  writeAtomic(path.join(folder, "content.md"), md);
}

function writeAtomic(file: string, content: string): void {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o644;
  try {
    fs.writeFileSync(temporary, content, { flag: "wx", mode });
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

export function preserveContextReference<T extends ReplyToPost | QuotedPost>(existing: T | null, fresh: T): T {
  if (!existing || !existing.tweet_id || existing.tweet_id !== fresh.tweet_id) return fresh;
  const oldMedia = existing.media as ReferenceMediaItem[] | undefined;
  const media = fresh.media === undefined ? oldMedia : fresh.media.map(item => {
    const previous = oldMedia?.find(old => old.type === item.type && old.source_url && old.source_url === item.source_url);
    return { ...item, ...(previous?.file ? { file: previous.file } : {}) };
  });
  const oldAuthor = typeof existing.author === "string" ? (existing as QuotedPost).author_info : existing.author;
  let freshAuthor = typeof fresh.author === "string" ? (fresh as QuotedPost).author_info : fresh.author;
  if (freshAuthor && oldAuthor?.handle === freshAuthor.handle && !freshAuthor.avatar_source_url && oldAuthor.avatar_source_url) {
    freshAuthor = { ...freshAuthor, avatar_source_url: oldAuthor.avatar_source_url };
  }
  const author = freshAuthor && { ...freshAuthor,
    ...(oldAuthor?.avatar_source_url && oldAuthor.avatar_source_url === freshAuthor.avatar_source_url && oldAuthor.avatar
      ? { avatar: oldAuthor.avatar } : {}) };
  const sameText = JSON.stringify(existing.text_en) === JSON.stringify(fresh.text_en);
  return { ...fresh, media,
    ...(sameText && hasCompleteTranslation(existing.text_en, existing.text_zh || []) ? { text_zh: existing.text_zh } : {}),
    ...(typeof fresh.author === "string" ? { author_info: author } : { author }),
  } as T;
}

export type ContextFields = Pick<PostData, "reply_to_tweet_id" | "reply_to" | "quoted_tweet_id" | "quoted" | "context_repair">;

export function validTweetId(value: unknown): value is string {
  return typeof value === "string" && /^\d{1,20}$/.test(value);
}

export function contextFields(post: PostData): ContextFields {
  return { reply_to_tweet_id: post.reply_to_tweet_id, reply_to: post.reply_to,
    quoted_tweet_id: post.quoted_tweet_id, quoted: post.quoted, context_repair: post.context_repair };
}

function preserveLatestContext(incoming: PostData, latest: PostData): ContextFields {
  const firstId = (...values: unknown[]) => values.find(validTweetId) as string | undefined;
  const replyId = firstId(latest.reply_to_tweet_id, latest.reply_to?.tweet_id,
    incoming.reply_to_tweet_id, incoming.reply_to?.tweet_id);
  const quoteId = firstId(latest.quoted_tweet_id, latest.quoted?.tweet_id,
    incoming.quoted_tweet_id, incoming.quoted?.tweet_id);
  const matching = <T extends ReplyToPost | QuotedPost>(current: T | null, fresh: T | null, id?: string): T | null => {
    if (id && current?.tweet_id === id) return current;
    if (id && fresh?.tweet_id === id) return fresh;
    return current && !current.tweet_id ? current : fresh && !fresh.tweet_id ? fresh : null;
  };
  const reply = matching(latest.reply_to, incoming.reply_to, replyId);
  const quote = matching(latest.quoted, incoming.quoted, quoteId);
  return { reply_to_tweet_id: replyId || null, reply_to: reply,
    quoted_tweet_id: quoteId || null,
    quoted: quote && incoming.quoted
      ? { ...preserveContextReference(incoming.quoted, quote), text_zh: quote.text_zh } : quote,
    context_repair: latest.context_repair ?? incoming.context_repair };
}

export function writePostFiles(post: PostData, folder: string, options: {
  preserveContext?: boolean;
  contextOnly?: boolean;
  expectedContext?: PostData;
  mergeLatest?: (latest: PostData) => PostData;
} = {}): PostData | null {
  const postPath = path.join(folder, "post.json");
  const lockFile = path.join(folder, ".post-write.lock");
  const deadline = Date.now() + 2000;
  let unlock = acquireFileLock(lockFile);
  while (!unlock && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    unlock = acquireFileLock(lockFile);
  }
  if (!unlock) throw new Error("素材短写锁忙；未覆盖已有内容");
  try {
    const latest = fs.existsSync(postPath) ? JSON.parse(fs.readFileSync(postPath, "utf8")) as PostData : null;
    if (latest && latest.tweet_id !== post.tweet_id) throw new Error("素材 ID 已变化；拒绝覆盖");
    let merged = post;
    if (options.mergeLatest) {
      if (!latest) throw new Error("素材已不存在，拒绝重建");
      merged = options.mergeLatest(latest);
      if (merged.tweet_id !== post.tweet_id) throw new Error("素材 ID 不一致");
    } else if (options.contextOnly) {
      if (!latest || !options.expectedContext
        || JSON.stringify(contextFields(latest)) !== JSON.stringify(contextFields(options.expectedContext))) return null;
      merged = { ...latest, ...contextFields(post) };
    } else if (options.preserveContext && latest) {
      merged = { ...post, ...preserveLatestContext(post, latest) };
    }
    writeAtomic(postPath, `${JSON.stringify(merged, null, 2)}\n`);
    writeContentMd(merged, folder);
    return merged;
  } finally { unlock(); }
}

export function isSameTargetLang(sourceLang: string | undefined, targetLang: string, paragraphs: string[]): boolean {
  const source = (sourceLang ?? "").toLowerCase();
  const target = targetLang.toLowerCase();
  if (source && (source === target || source.startsWith(`${target}-`))) return true;
  if (target === "zh" && ["zh", "zh-cn", "zh-hans", "zh-hant", "zho", "chi"].includes(source)) return true;
  if (target !== "zh") return false;

  const sample = paragraphs.slice(0, 8).join("");
  const hanCount = (sample.match(/[\u3400-\u9fff]/g) ?? []).length;
  return hanCount >= 20;
}

export function replyToNeedsTranslation(replyTo: ReplyToPost | QuotedPost | null | undefined): boolean {
  if (!replyTo || !Array.isArray(replyTo.text_en) || replyTo.text_en.length === 0) return false;
  const translated = Array.isArray(replyTo.text_zh) ? replyTo.text_zh : [];
  if (
    translated.length === replyTo.text_en.length
    && translated.every(paragraph => String(paragraph ?? "").trim().length > 0)
  ) return false;
  return !isSameTargetLang(replyTo.source_lang, TARGET_LANG, replyTo.text_en);
}

export async function translateReplyToPost(
  replyTo: ReplyToPost | null,
  translateParagraphs: (paragraphs: string[]) => Promise<string[]> = translate,
): Promise<ReplyToPost | null> {
  if (!replyTo) return null;
  if (!replyToNeedsTranslation(replyTo)) {
    return {
      ...replyTo,
      text_zh: Array.isArray(replyTo.text_zh) ? replyTo.text_zh : [],
    };
  }
  return {
    ...replyTo,
    text_zh: await translateParagraphs(replyTo.text_en),
  };
}

function hasCompleteTranslation(source: string[], translated: string[]): boolean {
  return source.length > 0
    && translated.length === source.length
    && translated.every(paragraph => String(paragraph ?? "").trim().length > 0);
}

export function postBodyNeedsTranslation(post: PostData): boolean {
  if (post.text_en.length === 0 || isSameTargetLang(post.source_lang, TARGET_LANG, post.text_en)) return false;
  return !hasCompleteTranslation(post.text_en, post.text_zh);
}

function translationErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/\s+/g, " ").trim().slice(0, 500) || "翻译失败";
}

export function planPostTranslation(post: PostData, options: { bodyOnly?: boolean } = {}) {
  const bodyNeedsTranslation = postBodyNeedsTranslation(post);
  const parentNeedsTranslation = !options.bodyOnly && replyToNeedsTranslation(post.reply_to);
  const quoteNeedsTranslation = !options.bodyOnly && replyToNeedsTranslation(post.quoted);
  const alreadyTranslated = hasCompleteTranslation(post.text_en, post.text_zh)
    || (!options.bodyOnly && (Boolean(post.reply_to && hasCompleteTranslation(post.reply_to.text_en, post.reply_to.text_zh))
      || Boolean(post.quoted && hasCompleteTranslation(post.quoted.text_en, post.quoted.text_zh || []))));
  const needsTranslation = bodyNeedsTranslation || parentNeedsTranslation || quoteNeedsTranslation;
  const translationRequired = needsTranslation || alreadyTranslated;

  post.translation = {
    status: needsTranslation ? "pending" : (translationRequired ? "complete" : "not_required"),
    target_lang: TARGET_LANG,
    ...(needsTranslation ? { attempted_at: new Date().toISOString() } : {}),
  };
  return { bodyNeedsTranslation, parentNeedsTranslation, quoteNeedsTranslation, needsTranslation };
}

export async function translateAndPersistPost(
  post: PostData,
  folder: string,
  translateParagraphs: (paragraphs: string[]) => Promise<string[]> = translate,
  options: { bodyOnly?: boolean; persistTranslation?: (post: PostData) => void } = {},
): Promise<void> {
  const { bodyNeedsTranslation, parentNeedsTranslation, quoteNeedsTranslation, needsTranslation } =
    planPostTranslation(post, options);
  const save = options.persistTranslation ?? (() => writePostFiles(post, folder, { preserveContext: options.bodyOnly }));
  if (!options.persistTranslation || !needsTranslation) save(post);

  if (!needsTranslation) return;

  try {
    if (bodyNeedsTranslation) post.text_zh = await translateParagraphs(post.text_en);
    if (parentNeedsTranslation && post.reply_to) {
      post.reply_to = await translateReplyToPost(post.reply_to, translateParagraphs);
    }
    if (quoteNeedsTranslation && post.quoted) post.quoted.text_zh = await translateParagraphs(post.quoted.text_en);
    post.translation = {
      status: "complete",
      target_lang: TARGET_LANG,
      attempted_at: new Date().toISOString(),
    };
    save(post);
  } catch (error) {
    post.translation = {
      status: "pending",
      target_lang: TARGET_LANG,
      attempted_at: new Date().toISOString(),
      error: translationErrorMessage(error),
    };
    save(post);
    throw error;
  }
}
