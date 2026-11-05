import "dotenv/config";
import * as fs from "fs";
import * as path from "path";
import { PostData, QuotedPost, ReplyToPost } from "./types";
import { translateWithCodex } from "./codex-translator";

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
  fs.writeFileSync(path.join(folder, "content.md"), md);
}

export function writePostFiles(post: PostData, folder: string): void {
  const postPath = path.join(folder, "post.json");
  const tempPath = path.join(folder, `.post.json.${process.pid}.tmp`);
  fs.writeFileSync(tempPath, `${JSON.stringify(post, null, 2)}\n`);
  fs.renameSync(tempPath, postPath);
  writeContentMd(post, folder);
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

export async function translateAndPersistPost(
  post: PostData,
  folder: string,
  translateParagraphs: (paragraphs: string[]) => Promise<string[]> = translate,
): Promise<void> {
  const bodyNeedsTranslation = postBodyNeedsTranslation(post);
  const parentNeedsTranslation = replyToNeedsTranslation(post.reply_to);
  const quoteNeedsTranslation = replyToNeedsTranslation(post.quoted);
  const alreadyTranslated = hasCompleteTranslation(post.text_en, post.text_zh)
    || Boolean(post.reply_to && hasCompleteTranslation(post.reply_to.text_en, post.reply_to.text_zh))
    || Boolean(post.quoted && hasCompleteTranslation(post.quoted.text_en, post.quoted.text_zh || []));
  const needsTranslation = bodyNeedsTranslation || parentNeedsTranslation || quoteNeedsTranslation;
  const translationRequired = needsTranslation || alreadyTranslated;

  post.translation = {
    status: needsTranslation ? "pending" : (translationRequired ? "complete" : "not_required"),
    target_lang: TARGET_LANG,
    ...(needsTranslation ? { attempted_at: new Date().toISOString() } : {}),
  };
  writePostFiles(post, folder);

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
    writePostFiles(post, folder);
  } catch (error) {
    post.translation = {
      status: "pending",
      target_lang: TARGET_LANG,
      attempted_at: new Date().toISOString(),
      error: translationErrorMessage(error),
    };
    writePostFiles(post, folder);
    throw error;
  }
}
