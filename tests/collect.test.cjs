const assert = require('node:assert/strict');
const test = require('node:test');
const { extract } = require('../dist/collect/index.js');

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
    text_en: ['Original context']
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
