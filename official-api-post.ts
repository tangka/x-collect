import { ApiTweet, ApiUser, OfficialApiClient, OfficialApiError } from "./official-api-client";
import { ContextRepairState, PostData, QuotedPost, ReferenceMediaItem, ReplyToPost } from "./types";
import { TARGET_LANG } from "./post-content";

// Only normalized data and explicit lookups reach the material writer.
export type ApiSource = Pick<OfficialApiClient, "tweets" | "users" | "media" | "unavailable" | "lookup" | "timeline">
  & { readonly provider: "official-api" | "fxtwitter" };

function sourceUrl(raw: string | undefined, video = false): string | undefined {
  if (!raw) return;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return;
    if (video) return url.hostname === "video.twimg.com" && /\.mp4$/.test(url.pathname) ? raw : undefined;
    if (url.hostname === "pbs.twimg.com") return raw;
  } catch { /* Invalid or non-X media sources are never fetched. */ }
}
function author(tweet: ApiTweet, client: ApiSource): ApiUser {
  const user = client.users.get(tweet.author_id);
  if (!user || !/^[A-Za-z0-9_]{1,15}$/.test(user.username) || typeof user.name !== "string") {
    throw new OfficialApiError("partial", "missing_post_author");
  }
  return user;
}
function text(tweet: ApiTweet): string[] {
  let body = tweet.note_tweet?.text ?? tweet.text;
  if (typeof body !== "string" || !Number.isFinite(Date.parse(tweet.created_at))) {
    throw new OfficialApiError("partial", "invalid_post_text_or_time");
  }
  const urls = tweet.note_tweet?.entities?.urls || tweet.entities?.urls || [];
  // Replace only the exact source short-link; never treat a parent's text as ours.
  for (const item of urls) {
    if (item.url && item.expanded_url && /^https?:\/\//.test(item.expanded_url)) body = body.split(item.url).join(item.expanded_url);
  }
  return body.split(/\n\s*\n/).map(paragraph => paragraph.trim()).filter(Boolean);
}
function media(tweet: ApiTweet, client: ApiSource): ReferenceMediaItem[] {
  return (tweet.attachments?.media_keys || []).map(key => {
    const item = client.media.get(key);
    if (!item) throw new OfficialApiError("partial", "missing_media_expansion");
    if (item.type === "photo") {
      const source_url = sourceUrl(item.url);
      if (!source_url) throw new OfficialApiError("partial", "missing_photo_url");
      return { type: item.type, source_url };
    }
    if (item.type !== "video" && item.type !== "animated_gif") throw new OfficialApiError("partial", "unsupported_media_type");
    const variants = [...(item.variants || [])].filter(v=>v.content_type === "video/mp4" && sourceUrl(v.url,true))
      .sort((a,b)=>(b.bit_rate || 0)-(a.bit_rate || 0));
    if (!variants.length) throw new OfficialApiError("partial", "missing_direct_video");
    return { type: item.type, source_url: variants[0].url, video_variants: [...new Set(variants.map(v=>v.url))] };
  });
}
function reference(tweet: ApiTweet, client: ApiSource): ReplyToPost {
  const user = author(tweet, client);
  return { tweet_id: tweet.id, url: `https://x.com/${user.username}/status/${tweet.id}`, created_at: tweet.created_at,
    author: { name: user.name, handle: `@${user.username}`, avatar_source_url: sourceUrl(user.profile_image_url) },
    text_en: text(tweet), text_zh: [], source_lang: tweet.lang,
    media: media(tweet, client).filter((m): m is { type: "photo"; source_url: string } => m.type === "photo" && !!m.source_url) };
}
function referenceState(found: boolean): ContextRepairState {
  return { status: found ? "complete" : "unavailable", attempts: 1, attempted_at: new Date().toISOString(),
    ...(!found ? { next_retry_at: new Date(Date.now()+24*60*60_000).toISOString(), error: "x_api_resource_unavailable" } : {}) };
}

/** Fetch the immediate context only. A quoted thread is not an unbounded crawler. */
export function hydrateApiContexts(tweets: ApiTweet[], client: ApiSource): void {
  const targets = new Set<string>();
  for (const tweet of tweets) for (const ref of tweet.referenced_tweets || []) targets.add(ref.id);
  const needsLookup = (id: string) => {
    if (client.unavailable.has(id)) return false;
    const tweet = client.tweets.get(id);
    return !tweet || !client.users.has(tweet.author_id) || (tweet.attachments?.media_keys || []).some(key=>!client.media.has(key));
  };
  const missing = [...targets].filter(needsLookup);
  if (missing.length) client.lookup(missing);
  // Native reposts use their original's content. Resolve that original's direct
  // reply/quote as well, without recursively walking quoted conversations.
  const nested = tweets.flatMap(tweet=>tweet.referenced_tweets?.filter(ref=>ref.type === "retweeted") || [])
    .flatMap(ref=>client.tweets.get(ref.id)?.referenced_tweets?.map(target=>target.id) || [])
    .filter(needsLookup);
  if (nested.length) client.lookup(nested);
}

export function apiPost(tweet: ApiTweet, client: ApiSource): PostData {
  const retweetId = tweet.referenced_tweets?.find(ref=>ref.type === "retweeted")?.id;
  const body = retweetId ? client.tweets.get(retweetId) : tweet;
  if (!body) throw new OfficialApiError("partial", "retweet_original_unavailable");
  const user = author(body, client), attachments = media(body, client);
  const replyId = body.referenced_tweets?.find(ref=>ref.type === "replied_to")?.id || null;
  const quoteId = body.referenced_tweets?.find(ref=>ref.type === "quoted")?.id || null;
  const getReference = (id: string | null): ApiTweet | null => {
    if (!id) return null;
    const post = client.tweets.get(id);
    if (!post && !client.unavailable.has(id)) throw new OfficialApiError("partial", "unresolved_reference");
    return post || null;
  };
  const reply = getReference(replyId), quote = getReference(quoteId);
  let quoted: QuotedPost | null = null;
  if (quote) {
    const source = reference(quote, client);
    quoted = { tweet_id: source.tweet_id, url: source.url, created_at: source.created_at,
      author: source.author.handle, author_info: source.author, text_en: source.text_en, text_zh: [],
      source_lang: source.source_lang, media: media(quote, client) };
  }
  return { tweet_id: body.id, url: `https://x.com/${user.username}/status/${body.id}`,
    created_at: body.created_at, author: { name: user.name, handle: `@${user.username}`, avatar: "",
      avatar_source_url: sourceUrl(user.profile_image_url) }, text_en: text(body), text_zh: [],
    source_lang: body.lang, target_lang: TARGET_LANG,
    metrics: { views: body.public_metrics?.impression_count || 0, reply: body.public_metrics?.reply_count || 0,
      retweet: body.public_metrics?.retweet_count || 0, like: body.public_metrics?.like_count || 0 },
    is_retweet: !!retweetId, is_reply: !!replyId, reply_to_tweet_id: replyId, reply_to: reply ? reference(reply,client) : null,
    quoted_tweet_id: quoteId, quoted,
    context_repair: { ...(replyId ? { reply: referenceState(!!reply) } : {}), ...(quoteId ? { quote: referenceState(!!quote) } : {}) },
    media: attachments.map((item,index)=>({ ...item,
      file: `media/${item.type === "photo" ? "photo" : "video"}${index+1}.${item.type === "photo" ? "jpg" : "mp4"}` })),
    collection: { provider: client.provider, status: "pending", attempted_at: new Date().toISOString() } };
}
