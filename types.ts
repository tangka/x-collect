// post.json 契约:x-collect 产出,x-cover / x-video-subtitle / 主 Agent 消费。
// 所有相对路径都相对于单条素材文件夹:
// 素材库/<YYYY-MM-DD>/<date>_<handle>_<id>/。

export interface MediaItem {
  type: "photo" | "video" | "animated_gif" | "article_cover" | "article_image";
  file: string;          // 相对文件夹路径,如 media/1.jpg、media/video.mp4
  source_url?: string;   // 图片原始 URL(视频走 yt-dlp,无此字段)
  video_variants?: string[]; // 官方 API 的 MP4 候选，按码率从高到低
}

export interface ReferenceAuthor {
  name: string;
  handle: string;
  avatar_source_url?: string; // 原作者的公开头像来源，不继承引用者/回复者头像
  avatar?: string;            // 实际下载后才写入，相对当前 post.json 的路径
}

export interface ReferenceMediaItem {
  type: MediaItem["type"];
  source_url?: string;
  video_variants?: string[];
  file?: string; // 仅在当前素材目录中已成功下载时存在
}

export interface QuotedPost {
  author: string;        // 保留旧 @handle 字符串兼容
  author_info?: ReferenceAuthor;
  tweet_id?: string;
  url?: string;
  created_at?: string;
  text_en: string[];
  text_zh?: string[];
  source_lang?: string;
  media?: ReferenceMediaItem[];
}

export interface ReplyToPost {
  tweet_id: string;      // 直接回复目标的状态 id
  url: string;
  created_at: string;
  author: ReferenceAuthor;
  text_en: string[];     // 被回复帖的原文；不混入当前回复正文
  text_zh: string[];     // 被回复帖译文，逐段与 text_en 对齐
  source_lang?: string;
  // 仅保留原帖的公开图片地址；不假装已下载到回复素材的 media/。
  media?: { type: "photo"; source_url: string }[];
}

export interface ContextRepairState {
  status: "pending" | "unavailable" | "complete";
  attempts: number;
  attempted_at: string;
  next_retry_at?: string;
  error?: string;
}

export interface PostData {
  collection?: { provider: "official-api" | "fxtwitter"; status: "pending" | "complete"; attempted_at: string;
    media_ready?: boolean;
    skipped_media?: { context: "post" | "quote"; source_urls: string[];
      reason: "video_over_limit"; limit_bytes: number }[] };
  tweet_id: string;      // URL 里的状态 id(文件夹后缀,跨 skill 复用的 key)
  url: string;
  created_at: string;
  author: { name: string; handle: string; avatar: string; avatar_source_url?: string };
  text_en: string[];     // 原文段落(保留链接并按来源展开短链;长推取 note_tweet 全文;转推取原推/Article 全文)
  text_zh: string[];     // 译文,逐段与 text_en 对齐
  content_md?: string[]; // 可选 Markdown 正文块,用于 Article 把图片/代码块插回原位置
  cover_text_zh?: string[]; // 可选封面摘要,避免长文撑坏 x-cover
  source_lang?: string;
  metrics: { views: number; reply: number; retweet: number; like: number };
  is_retweet: boolean;   // 是否原生转推(内容已解包成原推)
  is_reply: boolean;     // 是否回复其他帖子
  reply_to_tweet_id: string | null; // 即使原帖不可访问也保留直接父帖 id
  reply_to: ReplyToPost | null;     // 原帖删除/私密/受限时为空
  quoted: QuotedPost | null;
  quoted_tweet_id?: string | null; // 即使引用目标暂不可访问，也保留关系
  context_repair?: Partial<Record<"reply" | "quote" | "relations", ContextRepairState>>;
  media: MediaItem[];
  target_lang: string;
  translation?: {
    status: "pending" | "complete" | "not_required";
    target_lang: string;
    attempted_at?: string;
    error?: string;
  };
}
