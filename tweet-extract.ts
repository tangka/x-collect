import { MediaItem, PostData, QuotedPost, ReplyToPost } from "./types";
import { referenceAuthor, extractQuotedPost } from "./referenced-post";
import { tweetParagraphs } from "./post-text";
import { TARGET_LANG } from "./post-content";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function deepFind(obj: any, tweetId: string): any {
  if (!obj || typeof obj !== "object") return null;
  if (obj.__typename === "Tweet" && obj.rest_id === tweetId) return obj;
  if (obj.__typename === "TweetWithVisibilityResults" && obj.tweet?.rest_id === tweetId) return obj.tweet;
  for (const v of Object.values(obj)) {
    const f = deepFind(v, tweetId);
    if (f) return f;
  }
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function unwrap(result: any): any {
  return result?.tweet ?? result;
}

export interface RawMediaDownload {
  url: string;
  file: string;
  avatar?: boolean;
}

export interface ArticleExtracted {
  text_en: string[];
  content_md: string[];
  cover_text_zh: string[];
  media: MediaItem[];
  rawMediaUrls: RawMediaDownload[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function articleResult(tw: any): any {
  return tw?.article?.article_results?.result ?? null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function draftEntity(entityMap: any, key: number | string): any {
  if (!entityMap) return null;
  if (Array.isArray(entityMap)) {
    const item = entityMap.find((e: any) => String(e?.key) === String(key));
    return item?.value ?? item ?? null;
  }
  return entityMap[String(key)]?.value ?? entityMap[String(key)] ?? entityMap[key] ?? null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function firstEntity(block: any, entityMap: any): any {
  const key = block?.entityRanges?.[0]?.key;
  return key === undefined ? null : draftEntity(entityMap, key);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mediaIdsFromEntity(entity: any): string[] {
  const data = entity?.data ?? {};
  const items = Array.isArray(data.mediaItems) ? data.mediaItems : [];
  const ids: string[] = items
    .map((item: any) => item?.mediaId ?? item?.media_id ?? item?.mediaKey ?? item?.media_key)
    .filter(Boolean)
    .map(String);
  const direct = data.mediaId ?? data.media_id ?? data.mediaKey ?? data.media_key ?? data.id;
  if (direct) ids.push(String(direct));
  return [...new Set(ids)];
}

function articleImageFile(idx: number): string {
  return `media/article${idx}.jpg`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function articleMediaMap(article: any): Map<string, string> {
  const map = new Map<string, string>();
  const entries = [article?.cover_media, ...(article?.media_entities ?? [])];
  for (const item of entries) {
    const url = item?.media_info?.original_img_url;
    if (!url) continue;
    for (const key of [item.media_id, item.media_key, item.id]) {
      if (key) map.set(String(key), url);
    }
  }
  return map;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extractArticle(article: any): ArticleExtracted | null {
  if (!article) return null;

  const text_en: string[] = [];
  const content_md: string[] = [];
  const cover_text_zh: string[] = [];
  const media: MediaItem[] = [];
  const rawMediaUrls: RawMediaDownload[] = [];
  const mediaById = articleMediaMap(article);
  const fileByMediaId = new Map<string, string>();
  let articleImageIdx = 0;

  const title = String(article.title ?? "").trim();
  if (title) {
    text_en.push(title);
    content_md.push(`### ${title}`);
    cover_text_zh.push(title);
  }

  const coverUrl = article.cover_media?.media_info?.original_img_url;
  if (coverUrl) {
    const file = "media/article-cover.jpg";
    media.push({ type: "article_cover", file, source_url: coverUrl });
    rawMediaUrls.push({ url: coverUrl, file });
    content_md.push(`![article_cover](${file})`);
  }

  const entityMap = article.content_state?.entityMap;
  const blocks: any[] = Array.isArray(article.content_state?.blocks) ? article.content_state.blocks : [];
  const pushArticleImage = (mediaId: string, url: string): string => {
    const existing = fileByMediaId.get(mediaId);
    if (existing) return existing;
    const file = articleImageFile(++articleImageIdx);
    fileByMediaId.set(mediaId, file);
    media.push({ type: "article_image", file, source_url: url });
    rawMediaUrls.push({ url, file });
    return file;
  };

  for (const block of blocks) {
    const type = String(block?.type ?? "");
    const text = String(block?.text ?? "").trim();
    if (type === "atomic") {
      const entity = firstEntity(block, entityMap);
      if (entity?.type === "MEDIA") {
        for (const mediaId of mediaIdsFromEntity(entity)) {
          const url = mediaById.get(mediaId) ?? mediaById.get(`3_${mediaId}`);
          if (!url) continue;
          const file = pushArticleImage(mediaId, url);
          content_md.push(`![article_image-${articleImageIdx}](${file})`);
        }
      } else if (entity?.type === "MARKDOWN") {
        const markdown = String(entity?.data?.markdown ?? "").trim();
        if (markdown) content_md.push(markdown);
      }
      continue;
    }
    if (!text) continue;

    text_en.push(text);
    if (cover_text_zh.length < 5) cover_text_zh.push(text);

    if (type === "header-one" || type === "header-two") {
      content_md.push(`### ${text}`);
    } else if (type === "unordered-list-item") {
      content_md.push(`- ${text}`);
    } else if (type === "ordered-list-item") {
      content_md.push(`1. ${text}`);
    } else {
      content_md.push(text);
    }
  }

  for (const item of article.media_entities ?? []) {
    const mediaId = item?.media_id ? String(item.media_id) : "";
    const url = item?.media_info?.original_img_url;
    if (!mediaId || !url || fileByMediaId.has(mediaId)) continue;
    const file = pushArticleImage(mediaId, url);
    content_md.push(`![article_image-${articleImageIdx}](${file})`);
  }

  if (text_en.length === 0 && content_md.length === 0 && media.length === 0) return null;
  return { text_en, content_md, cover_text_zh, media, rawMediaUrls };
}

// ---------- 解析(漏点修复都在这)----------

export interface Extracted {
  post: PostData;
  hasVideo: boolean;
  rawMediaUrls: RawMediaDownload[]; // 待下载的图
}

// X 的回复对象本身带直接父帖 id；TweetDetail 通常还会把父帖对象放在同一响应中。
// 这里只保留展示原文和原帖图片所需字段，避免把整份 GraphQL 响应写进素材库。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extractReplyToPost(rootJson: any, tweetId: string): ReplyToPost | null {
  const node = deepFind(rootJson, tweetId);
  if (!node) return null;
  const source = unwrap(node);
  const legacy = source?.legacy ?? {};
  const author = referenceAuthor(source?.core?.user_results?.result);
  const article = extractArticle(articleResult(source));
  const text = tweetParagraphs(source, article?.text_en);
  const parentMedia: unknown = legacy.extended_entities?.media ?? legacy.entities?.media ?? [];
  const photoUrls = Array.isArray(parentMedia)
    ? parentMedia.filter(item => item?.type === "photo")
      .map(item => item.media_url_https)
      .filter((url): url is string => typeof url === "string"
        && /^https:\/\/pbs\.twimg\.com\/media\/[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp)$/.test(url))
    : [];
  const media = [...new Set(photoUrls)].slice(0, 4)
    .map(source_url => ({ type: "photo" as const, source_url }));
  if (!author || (text.length === 0 && media.length === 0)) return null;
  return {
    tweet_id: String(source.rest_id ?? tweetId),
    url: `https://x.com/${author.handle.slice(1)}/status/${source.rest_id ?? tweetId}`,
    created_at: String(legacy.created_at ?? ""),
    author,
    text_en: text,
    text_zh: [],
    source_lang: String(legacy.lang ?? ""),
    ...(media.length ? { media } : {}),
  };
}

export function extractQuotedTarget(rootJson: unknown, tweetId: string): QuotedPost | null {
  const node = deepFind(rootJson, tweetId);
  if (!node) return null;
  const source = unwrap(node);
  const article = extractArticle(articleResult(source));
  return extractQuotedPost(source, tweetParagraphs(source, article?.text_en), article?.media);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extract(rootJson: any, tweetId: string, url: string): Extracted {
  const node = deepFind(rootJson, tweetId);
  if (!node) throw new Error("响应里找不到该推文");

  // 转推:解包成原推(内容/媒体/指标都用原推)
  const rtResult = node.legacy?.retweeted_status_result?.result;
  const isRetweet = !!rtResult;
  const src = isRetweet ? unwrap(rtResult) : node;

  const userResult = src.core?.user_results?.result ?? node.core?.user_results?.result;
  const user = userResult?.core ?? userResult?.legacy ?? {};
  const avatarUrl: string =
    userResult?.avatar?.image_url ?? userResult?.legacy?.profile_image_url_https ?? "";

  const legacy = src.legacy ?? {};
  const article = extractArticle(articleResult(src));
  const text_en = tweetParagraphs(src, article?.text_en);
  const replyToTweetId = legacy.in_reply_to_status_id_str
    ? String(legacy.in_reply_to_status_id_str)
    : null;

  // 引用推
  const qResult = src.quoted_status_result?.result;
  let quoted: QuotedPost | null = null;
  if (qResult) {
    const q = unwrap(qResult);
    const quotedArticle = extractArticle(articleResult(q));
    quoted = extractQuotedPost(q, tweetParagraphs(q, quotedArticle?.text_en), quotedArticle?.media);
  }

  // 媒体:图记 url 待下;视频/GIF 标记走 yt-dlp
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mediaArr: any[] = legacy.extended_entities?.media ?? legacy.entities?.media ?? [];
  const media: MediaItem[] = [];
  const rawMediaUrls: RawMediaDownload[] = [];
  let hasVideo = false;
  let photoIdx = 0;
  for (const m of mediaArr) {
    if (m.type === "photo") {
      photoIdx += 1;
      const file = `media/photo${photoIdx}.jpg`;
      media.push({ type: "photo", file, source_url: m.media_url_https });
      rawMediaUrls.push({ url: m.media_url_https, file });
    } else if (m.type === "video" || m.type === "animated_gif") {
      hasVideo = true;
      media.push({ type: m.type, file: "media/video.mp4" });
    }
  }

  if (article) {
    media.push(...article.media);
    rawMediaUrls.push(...article.rawMediaUrls);
  }

  const post: PostData = {
    // 转推用原推的 rest_id(而非 URL 里的转推 id),让转推与原推落到同一文件夹去重;非转推时 src 即本推,二者一致
    tweet_id: src.rest_id ?? node.rest_id ?? tweetId,
    url,
    created_at: legacy.created_at ?? "",
    author: { name: user.name ?? "", handle: "@" + (user.screen_name ?? ""), avatar: "media/avatar.jpg",
      ...(avatarUrl ? { avatar_source_url: avatarUrl } : {}) },
    text_en,
    text_zh: [],
    content_md: article?.content_md,
    cover_text_zh: article?.cover_text_zh,
    source_lang: legacy.lang ?? "",
    metrics: {
      views: parseInt(src.views?.count ?? "0", 10) || 0,
      reply: legacy.reply_count ?? 0,
      retweet: legacy.retweet_count ?? 0,
      like: legacy.favorite_count ?? 0,
    },
    is_retweet: isRetweet,
    is_reply: Boolean(replyToTweetId),
    reply_to_tweet_id: replyToTweetId,
    reply_to: replyToTweetId ? extractReplyToPost(rootJson, replyToTweetId) : null,
    quoted_tweet_id: String(legacy.quoted_status_id_str ?? quoted?.tweet_id ?? "") || null,
    quoted,
    media,
    target_lang: TARGET_LANG,
  };
  return { post, hasVideo, rawMediaUrls: [...rawMediaUrls, { url: avatarUrl, file: "media/avatar.jpg", avatar: true }] };
}
