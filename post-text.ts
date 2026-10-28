interface UrlEntity {
  url?: string;
  expanded_url?: string;
  unwound_url?: string;
}

interface TweetTextSource {
  legacy?: { full_text?: string; entities?: { urls?: UrlEntity[] } };
  note_tweet?: {
    note_tweet_results?: {
      result?: { text?: string; entity_set?: { urls?: UrlEntity[] } };
    };
  };
}

const URL_PATTERN = /https?:\/\/[^\s<>"']+/gi;

function toParagraphs(fullText: string): string[] {
  return fullText.trim().split(/\n\n+/)
    .map(paragraph => paragraph.replace(/\n/g, " ").trim())
    .filter(Boolean);
}

/** Expand only links explicitly identified by the source; never discard unknown links. */
export function tweetText(tweet: TweetTextSource): string {
  const note = tweet?.note_tweet?.note_tweet_results?.result;
  const text = note?.text ?? tweet?.legacy?.full_text ?? "";
  const entities = [
    ...(tweet?.legacy?.entities?.urls ?? []),
    ...(note?.entity_set?.urls ?? []),
  ];
  const targets = new Map<string, string>();
  for (const entity of entities) {
    const target = [entity.unwound_url, entity.expanded_url]
      .find(value => typeof value === "string" && /^https?:\/\//i.test(value));
    if (entity.url && target) targets.set(entity.url, target);
  }
  return text.replace(URL_PATTERN, token => {
    const exact = targets.get(token);
    if (exact) return exact;
    const url = token.replace(/[.,!;:)\]，。！？；：）】》]+$/u, "");
    const target = targets.get(url);
    return target ? target + token.slice(url.length) : token;
  });
}

export function tweetParagraphs(tweet: TweetTextSource, articleParagraphs?: string[]): string[] {
  const text = tweetText(tweet);
  if (!articleParagraphs) return toParagraphs(text);
  // Article previews can contain only a title; retain the links in the accompanying post.
  const articleLinks = new Set(articleParagraphs.join("\n").match(URL_PATTERN) ?? []);
  const links = [...new Set(text.match(URL_PATTERN) ?? [])]
    .filter(url => !articleLinks.has(url));
  return [...articleParagraphs, ...links];
}
