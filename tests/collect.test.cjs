const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  buildTranslationPrompt,
  DEFAULT_CODEX_TRANSLATION_MODEL,
  extract,
  replyToNeedsTranslation,
  translateAndPersistPost,
  translateWithCodex,
  translateReplyToPost,
  translationOutputSchema,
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

test('preserves parent photo metadata without downloading it as reply media', () => {
  const root = {
    current: tweet('200', 'thsottiaux', '@alice Thanks', { in_reply_to_status_id_str: '100' }),
    conversation: [tweet('100', 'alice', 'Original photo', {
      extended_entities: { media: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/parent.jpg' }] }
    })]
  };
  const result = extract(root, '200', 'https://x.com/thsottiaux/status/200');
  assert.deepEqual(result.post.reply_to.media, [{ type: 'photo', source_url: 'https://pbs.twimg.com/media/parent.jpg' }]);
  assert.deepEqual(result.post.media, []);
  assert.equal(result.rawMediaUrls.some(item => item.url === 'https://pbs.twimg.com/media/parent.jpg'), false);
});

test('keeps photo-only parents, including the entities media fallback', async () => {
  const root = {
    current: tweet('200', 'thsottiaux', 'Beautiful', { in_reply_to_status_id_str: '100' }),
    conversation: [tweet('100', 'alice', '', {
      entities: { media: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/parent.png' }] }
    })]
  };
  const parent = extract(root, '200', 'https://x.com/thsottiaux/status/200').post.reply_to;
  assert.ok(parent);
  assert.deepEqual(parent.text_en, []);
  assert.equal(replyToNeedsTranslation(parent), false);
  const translated = await translateReplyToPost(parent, async () => { throw new Error('photo-only parent must not be translated'); });
  assert.deepEqual(translated.media, parent.media);
});

test('deduplicates and caps safe public parent photos and rejects video or unsafe URLs', () => {
  const safe = index => ({ type: 'photo', media_url_https: `https://pbs.twimg.com/media/photo${index}.jpg` });
  const root = {
    current: tweet('200', 'thsottiaux', 'Thanks', { in_reply_to_status_id_str: '100' }),
    conversation: [tweet('100', 'alice', 'Original', {
      extended_entities: { media: [
        { type: 'video', media_url_https: 'https://pbs.twimg.com/media/video.jpg' },
        { type: 'photo', media_url_https: 'https://untrusted.example/photo.jpg' },
        { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/a.jpg?secret=1' },
        { type: 'photo', media_url_https: 'http://pbs.twimg.com/media/a.jpg' },
        { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/../a.jpg' },
        { type: 'photo', media_url_https: 42 },
        safe(1), safe(1), safe(2), safe(3), safe(4), safe(5)
      ] }
    })]
  };
  const parent = extract(root, '200', 'https://x.com/thsottiaux/status/200').post.reply_to;
  assert.deepEqual(parent.media, [1, 2, 3, 4].map(index => ({ type: 'photo', source_url: safe(index).media_url_https })));
});

test('does not invent a usable parent for empty text and non-photo media', () => {
  const root = {
    current: tweet('200', 'thsottiaux', 'Thanks', { in_reply_to_status_id_str: '100' }),
    conversation: [tweet('100', 'alice', '', {
      extended_entities: { media: [{ type: 'video', media_url_https: 'https://pbs.twimg.com/media/video.jpg' }] }
    })]
  };
  assert.equal(extract(root, '200', 'https://x.com/thsottiaux/status/200').post.reply_to, null);
});

test('translates the replied-to post independently from the reply body', async () => {
  const replyTo = {
    tweet_id: '100',
    url: 'https://x.com/alice/status/100',
    created_at: 'Fri Aug 15 02:00:00 +0000 2026',
    author: { name: 'Alice', handle: '@alice' },
    text_en: ['Original context', 'Second paragraph'],
    text_zh: [],
    source_lang: 'en',
    media: [{ type: 'photo', source_url: 'https://pbs.twimg.com/media/translated.jpg' }]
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
  assert.deepEqual(translated.media, replyTo.media);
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

test('translates through a locked-down Codex SDK thread with exact structured output', async () => {
  const calls = [];
  const codex = {
    startThread(options) {
      calls.push({ type: 'start', options });
      return {
        async run(prompt, options) {
          calls.push({ type: 'run', prompt, options });
          return { finalResponse: JSON.stringify({ translations: ['第一段', '第二段'] }) };
        }
      };
    }
  };

  const translated = await translateWithCodex(['First', 'Second'], {
    codex,
    model: 'test-codex',
    targetLang: 'zh',
    timeoutMs: 1_000,
    workingDirectory: '/tmp'
  });

  assert.deepEqual(translated, ['第一段', '第二段']);
  assert.deepEqual(calls[0], {
    type: 'start',
    options: {
      workingDirectory: '/tmp',
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
      networkAccessEnabled: false,
      webSearchMode: 'disabled',
      skipGitRepoCheck: true,
      modelReasoningEffort: 'low',
      model: 'test-codex'
    }
  });
  assert.match(calls[1].prompt, /Translate every input paragraph into Chinese/);
  assert.deepEqual(calls[1].options.outputSchema, translationOutputSchema(2));
  assert.equal(calls[1].options.signal.aborted, false);
  assert.match(buildTranslationPrompt(['Codex token'], 'zh'), /Codex token/);
});

test('defaults Codex SDK translations to GPT-5.6 Luna', async t => {
  const previousModel = process.env.X_COLLECT_CODEX_MODEL;
  delete process.env.X_COLLECT_CODEX_MODEL;
  t.after(() => {
    if (previousModel === undefined) delete process.env.X_COLLECT_CODEX_MODEL;
    else process.env.X_COLLECT_CODEX_MODEL = previousModel;
  });

  let threadOptions;
  const codex = {
    startThread(options) {
      threadOptions = options;
      return {
        async run() {
          return { finalResponse: JSON.stringify({ translations: ['第一段'] }) };
        }
      }
    }
  };

  const translated = await translateWithCodex(['First'], { codex, timeoutMs: 1_000 });

  assert.deepEqual(translated, ['第一段']);
  assert.equal(DEFAULT_CODEX_TRANSLATION_MODEL, 'gpt-5.6-luna');
  assert.equal(threadOptions.model, DEFAULT_CODEX_TRANSLATION_MODEL);
});

test('uses the configured translation CLI and restores the bundled default when removed', async t => {
  const previous = process.env.X_COLLECT_CODEX_CLI_PATH;
  const commands = [];
  const mock = t.mock.method(childProcess, 'spawn', command => {
    commands.push(command);
    throw new Error('offline CLI selection probe');
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.X_COLLECT_CODEX_CLI_PATH;
    else process.env.X_COLLECT_CODEX_CLI_PATH = previous;
  });
  for (const value of [undefined, '  /fixtures/current-codex  ', '', undefined]) {
    if (value === undefined) delete process.env.X_COLLECT_CODEX_CLI_PATH;
    else process.env.X_COLLECT_CODEX_CLI_PATH = value;
    await assert.rejects(translateWithCodex(['First'], { timeoutMs: 1_000 }), /offline CLI selection probe/);
    assert.equal(commands.at(-1), value?.trim() || commands[0]);
  }
  assert.notEqual(commands[0], '/fixtures/current-codex');
});

test('rejects incomplete or invalid Codex SDK translations', async () => {
  const fakeCodex = finalResponse => ({
    startThread() {
      return { async run() { return { finalResponse }; } };
    }
  });

  await assert.rejects(
    translateWithCodex(['First', 'Second'], {
      codex: fakeCodex(JSON.stringify({ translations: ['第一段'] })),
      timeoutMs: 1_000
    }),
    /Codex SDK 翻译段数不匹配: 1\/2/
  );
  await assert.rejects(
    translateWithCodex(['First'], { codex: fakeCodex('not-json'), timeoutMs: 1_000 }),
    /Codex SDK 翻译返回了无效 JSON/
  );
});

test('persists the English source as pending before a translation failure', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'x-collect-pending-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const post = extract(
    tweet('300', 'thsottiaux', 'Source text survives translator outages'),
    '300',
    'https://x.com/thsottiaux/status/300'
  ).post;

  await assert.rejects(
    translateAndPersistPost(post, folder, async () => {
      throw new Error('translator temporarily unavailable');
    }),
    /translator temporarily unavailable/
  );

  const saved = JSON.parse(fs.readFileSync(path.join(folder, 'post.json'), 'utf8'));
  assert.deepEqual(saved.text_en, ['Source text survives translator outages']);
  assert.deepEqual(saved.text_zh, []);
  assert.equal(saved.translation.status, 'pending');
  assert.equal(saved.translation.target_lang, 'zh');
  assert.match(saved.translation.error, /translator temporarily unavailable/);
  assert.match(fs.readFileSync(path.join(folder, 'content.md'), 'utf8'), /译文待补，英文原文已保存/);
  assert.deepEqual(fs.readdirSync(folder).filter(name => name.endsWith('.tmp')), []);
});

test('completes a previously pending source without re-fetching it', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'x-collect-complete-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const post = extract(
    tweet('301', 'thsottiaux', 'Retry the saved source'),
    '301',
    'https://x.com/thsottiaux/status/301'
  ).post;
  post.translation = {
    status: 'pending',
    target_lang: 'zh',
    attempted_at: '2026-08-16T00:00:00.000Z',
    error: 'old failure'
  };

  await translateAndPersistPost(post, folder, async paragraphs => {
    assert.deepEqual(paragraphs, ['Retry the saved source']);
    return ['重试已保存的原文'];
  });

  const saved = JSON.parse(fs.readFileSync(path.join(folder, 'post.json'), 'utf8'));
  assert.deepEqual(saved.text_zh, ['重试已保存的原文']);
  assert.equal(saved.translation.status, 'complete');
  assert.equal('error' in saved.translation, false);
});
