import * as fs from "fs";
import * as path from "path";
import { MediaItem, QuotedPost, ReferenceAuthor, ReferenceMediaItem } from "./types";
import { rethrowXRoundStop } from "./x-round-traffic";

export function referenceAuthor(userResult: any): ReferenceAuthor | null {
  const handle = String(userResult?.core?.screen_name ?? userResult?.legacy?.screen_name ?? "").trim();
  if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) return null;
  const avatar = userResult?.avatar?.image_url ?? userResult?.legacy?.profile_image_url_https
    ?? userResult?.legacy?.profile_image_url;
  const avatarUrl = typeof avatar === "string"
    && /^https:\/\/pbs\.twimg\.com\/profile_images\/\d{5,25}\/[A-Za-z0-9_-]+\.(?:jpe?g|png|webp|gif)$/i.test(avatar)
    ? avatar : undefined;
  return { name: String(userResult?.core?.name ?? userResult?.legacy?.name ?? handle),
    handle: `@${handle}`, ...(avatarUrl ? { avatar_source_url: avatarUrl } : {}) };
}

function mediaUrl(value: unknown, video = false): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return;
    if (video) return url.hostname === "video.twimg.com" && /\.mp4$/i.test(url.pathname) ? value : undefined;
    const image = /^\/media\/[A-Za-z0-9_-]+(?:\.(jpe?g|png|webp|gif))?$/i.exec(url.pathname);
    if (url.hostname === "pbs.twimg.com" && image
      && /^(?:jpe?g|png|webp|gif)$/i.test(image[1] || url.searchParams.get("format") || "")) return value;
  } catch { /* Unavailable media is not relabeled as a downloaded attachment. */ }
}

export function extractQuotedPost(
  node: any,
  text: string[],
  articleMedia: MediaItem[] = [],
): QuotedPost | null {
  const id = String(node?.rest_id ?? node?.legacy?.id_str ?? "");
  const author = referenceAuthor(node?.core?.user_results?.result);
  const createdAt = String(node?.legacy?.created_at ?? "");
  if (!/^\d{1,30}$/.test(id) || !author || !Number.isFinite(Date.parse(createdAt))) return null;
  const rawMedia = node?.legacy?.extended_entities?.media ?? node?.legacy?.entities?.media ?? [];
  const media: ReferenceMediaItem[] = [];
  for (const item of Array.isArray(rawMedia) ? rawMedia : []) {
    if (item?.type === "photo") {
      const source_url = mediaUrl(item.media_url_https);
      if (source_url) media.push({ type: "photo", source_url });
    } else if (item?.type === "video" || item?.type === "animated_gif") {
      const variants = Array.isArray(item.video_info?.variants) ? item.video_info.variants : [];
      const source_url = variants.filter((variant: any) => variant?.content_type === "video/mp4" && mediaUrl(variant.url, true))
        .sort((a: any, b: any) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0]?.url;
      media.push({ type: item.type, ...(source_url ? { source_url } : {}) });
    }
  }
  for (const item of articleMedia) {
    const source_url = mediaUrl(item.source_url);
    if (source_url) media.push({ type: item.type, source_url });
  }
  return { author: author.handle, author_info: author, tweet_id: id,
    url: `https://x.com/${author.handle.slice(1)}/status/${id}`, created_at: createdAt,
    text_en: text, text_zh: [], source_lang: String(node?.legacy?.lang ?? ""), media };
}

// Reuse the collector's downloader. Reference paths are independent of main-post
// media/video.mp4, so a quoted clip cannot become the author's own video.
export function downloadQuotedMedia(
  quoted: QuotedPost | null,
  folder: string,
  download: (url: string, destination: string, maxBytes?: number) => void,
  maxVideoBytes: number,
): void {
  if (!quoted?.tweet_id || !/^\d{1,30}$/.test(quoted.tweet_id)) return;
  const prefix = `media/quoted-${quoted.tweet_id}`;
  if (quoted.author_info?.avatar_source_url) {
    const file = `${prefix}-avatar.jpg`;
    try {
      download(quoted.author_info.avatar_source_url.replace(/_normal\./, "_400x400."), path.join(folder, file));
      quoted.author_info.avatar = file;
    } catch (error) { rethrowXRoundStop(error); /* Keep the source URL for a later profile refresh. */ }
  }
  for (const [index, item] of (quoted.media || []).entries()) {
    if (!item.source_url) continue;
    const video = item.type === "video" || item.type === "animated_gif";
    const file = `${prefix}-${index + 1}.${video ? "mp4" : "jpg"}`;
    const destination = path.join(folder, file);
    try {
      download(item.source_url, destination, video ? maxVideoBytes : undefined);
      if (video) {
        const descriptor = fs.openSync(destination, "r");
        const header = Buffer.alloc(12);
        try { fs.readSync(descriptor, header, 0, header.length, 0); }
        finally { fs.closeSync(descriptor); }
        if (fs.statSync(destination).size > maxVideoBytes || header.toString("ascii", 4, 8) !== "ftyp") {
          throw new Error("invalid_reference_video");
        }
      }
      item.file = file;
    } catch (error) {
      delete item.file;
      try { fs.unlinkSync(destination); } catch { /* An unavailable source remains metadata-only. */ }
      rethrowXRoundStop(error);
    }
  }
}
