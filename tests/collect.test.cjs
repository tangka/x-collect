const assert = require('node:assert/strict');
const test = require('node:test');
const {
  extract,
  parseTranslatedParagraphs,
  replyToNeedsTranslation,
  translateReplyToPost,
} = require('../dist/collect/index.js');

function tweet(id, handle, text, overrides = {}) {
  return {
    __typename: 'Tweet',
    rest_id: id,
    core: {
      user_results: {
        result: { core: { name: handle, screen_name: handle } }
      }
    },
    legacy: {
      created_at: 'Fri Aug 15 02:00:00 +0000 2026',
      full_text: text,
      lang: 'en',
      reply_count: 0,
      retweet_count: 0,
      favorite_count: 0,
      ...overrides
    }
  };
}

test('extracts the direct replied-to post from a TweetDetail response', () => {
  const root = {
    current: tweet('200', 'thsottiaux', '@alice Thanks', {
      in_reply_to_status_id_str: '100'
    }),
    conversation: [tweet('100', 'alice', 'Original context')]
  };
  const result = extract(root, '200', 'https://x.com/thsottiaux/status/200').post;

  assert.equal(result.is_reply, true);
  assert.equal(result.reply_to_tweet_id, '100');
  assert.deepEqual(result.reply_to, {
    tweet_id: '100',
    url: 'https://x.com/alice/status/100',
    created_at: 'Fri Aug 15 02:00:00 +0000 2026',
    author: { name: 'alice', handle: '@alice' },
    text_en: ['Original context'],
    text_zh: [],
    source_lang: 'en'
  });
});

test('keeps the parent id when the replied-to post is unavailable', () => {
  const root = tweet('200', 'thsottiaux', '@alice Thanks', {
    in_reply_to_status_id_str: '100'
  });
  const result = extract(root, '200', 'https://x.com/thsottiaux/status/200').post;

  assert.equal(result.is_reply, true);
  assert.equal(result.reply_to_tweet_id, '100');
  assert.equal(result.reply_to, null);
});

test('translates the replied-to post independently from the reply body', async () => {
  const replyTo = {
    tweet_id: '100',
    url: 'https://x.com/alice/status/100',
    created_at: 'Fri Aug 15 02:00:00 +0000 2026',
    author: { name: 'Alice', handle: '@alice' },
    text_en: ['Original context', 'Second paragraph'],
    text_zh: [],
    source_lang: 'en'
  };
  const calls = [];

  assert.equal(replyToNeedsTranslation(replyTo), true);
  const translated = await translateReplyToPost(replyTo, async paragraphs => {
    calls.push(paragraphs);
    return ['原帖上下文', '第二段'];
  });

  assert.deepEqual(calls, [['Original context', 'Second paragraph']]);
  assert.deepEqual(translated.text_en, replyTo.text_en);
  assert.deepEqual(translated.text_zh, ['原帖上下文', '第二段']);
  assert.equal(replyToNeedsTranslation(translated), false);
});

test('does not call translation for Chinese or already translated parent posts', async () => {
  let calls = 0;
  const translate = async () => {
    calls += 1;
    throw new Error('translation should not run');
  };
  const chinese = await translateReplyToPost({
    tweet_id: '101',
    url: 'https://x.com/alice/status/101',
    created_at: 'Fri Aug 15 02:00:00 +0000 2026',
    author: { name: 'Alice', handle: '@alice' },
    text_en: ['这是一条已经使用中文发布的父帖，不需要再次调用翻译接口。'],
    text_zh: [],
    source_lang: 'zh'
  }, translate);
  const translated = await translateReplyToPost({
    tweet_id: '102',
    url: 'https://x.com/alice/status/102',
    created_at: 'Fri Aug 15 02:00:00 +0000 2026',
    author: { name: 'Alice', handle: '@alice' },
    text_en: ['Already translated'],
    text_zh: ['已经翻译'],
    source_lang: 'en'
  }, translate);

  assert.deepEqual(chinese.text_zh, []);
  assert.deepEqual(translated.text_zh, ['已经翻译']);
  assert.equal(calls, 0);
});

test('keeps one parent paragraph when the translator omits or adds numbering', () => {
  assert.deepEqual(parseTranslatedParagraphs('没有编号的中文译文', 1), ['没有编号的中文译文']);
  assert.deepEqual(
    parseTranslatedParagraphs('[1] 第一行\n\n[2] 模型误加的第二行', 1),
    ['第一行\n模型误加的第二行']
  );
});
