const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const {
  buildTranslationPrompt,
  captureTweetJson,
  TweetUnavailableError,
  DEFAULT_CODEX_TRANSLATION_MODEL,
  extract,
  getXCookies,
  replyToNeedsTranslation,
  translateAndPersistPost,
  translateWithCodex,
  translateReplyToPost,
  translationOutputSchema,
} = require('../dist/collect/index.js');

function mockCookieRead(t) {
  const exists = fs.existsSync;
  const mocks = [
    t.mock.method(fs, 'existsSync', file => path.basename(file) === 'cookies.json' ? false : exists(file)),
    t.mock.method(childProcess, 'execSync', () => Buffer.from('fixture-password')),
  ];
  syncBuiltinESMExports();
  t.after(() => {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  });
}

function cookieFixture(t, value, withTable = true) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'x-collect-cookie-fixture-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'Cookies');
  const db = new Database(file);
  if (withTable) {
    db.exec('CREATE TABLE cookies (name, encrypted_value, host_key, path, is_secure, is_httponly, samesite)');
    db.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('fixture', Buffer.from(value), 'x.com', '/', 1, 1, 2);
  }
  db.close();
  return file;
}

test('overlapping cookie reads keep private snapshots and clean up only their own files', t => {
  const fixtures = [cookieFixture(t, 'first'), cookieFixture(t, 'second')];
  const copy = fs.copyFileSync;
  const snapshots = [];
  mockCookieRead(t);
  t.mock.method(fs, 'copyFileSync', (_source, target) => {
    const index = snapshots.length;
    const folder = path.dirname(target);
    assert.match(path.basename(folder), /^x-collect-cookies-/);
    assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
    snapshots.push(target);
    copy(fixtures[index], target);
    if (index === 0) {
      assert.equal(getXCookies()[0].value, 'second');
      assert.equal(fs.existsSync(snapshots[1]), false);
      assert.equal(fs.existsSync(snapshots[0]), true);
    }
  });
  assert.equal(getXCookies()[0].value, 'first');
  assert.equal(new Set(snapshots).size, 2);
  for (const file of snapshots) assert.equal(fs.existsSync(path.dirname(file)), false);
  for (const file of fixtures) assert.equal(fs.existsSync(file), true);
});

test('cookie snapshots are removed after copy, open or query failures', async t => {
  for (const stage of ['copy', 'open', 'query']) {
    await t.test(stage, t => {
      const fixture = cookieFixture(t, 'fixture', stage !== 'query');
      const copy = fs.copyFileSync;
      let snapshot;
      mockCookieRead(t);
      t.mock.method(fs, 'copyFileSync', (_source, target) => {
        snapshot = target;
        assert.match(path.basename(path.dirname(target)), /^x-collect-cookies-/);
        if (stage === 'copy') throw new Error('fixture copy failure');
        if (stage !== 'open') copy(fixture, target);
      });
      assert.throws(() => getXCookies(), /fixture .* failure|unable to open database file|no such table/);
      assert.equal(fs.existsSync(path.dirname(snapshot)), false);
      assert.equal(fs.existsSync(fixture), true);
    });
  }
});

function detailResponse(status, json, operation = 'TweetDetail') {
  return {
    url: () => `https://x.com/i/api/graphql/fixture/${operation}?token=QUERY_SECRET`,
    status: () => status,
    json: typeof json === 'function' ? json : async () => json,
  };
}

function detailPage(responses, options = {}) {
  const handlers = new Map();
  return {
    on(event, handler) { assert.ok(!handlers.has(event)); handlers.set(event, handler); },
    off(event, handler) { assert.equal(handler, handlers.get(event)); handlers.delete(event); },
    close() { handlers.get('close')(); },
    url: () => options.location || 'https://x.com/test/status/200?token=PAGE_SECRET',
    async goto(url, settings) {
      assert.deepEqual(settings, { waitUntil: 'domcontentloaded', timeout: 30000 });
      for (const response of responses) {
        const request = { url: response.url };
        handlers.get('request')(request);
        handlers.get('response')({ ...response, request: () => request });
      }
      if (options.error) throw options.error;
      return { status: () => options.status || 200 };
    },
    get detached() { return handlers.size === 0; },
  };
}

const findDetailTarget = (json, id) => json?.targetId === id ? json : null;

async function finishDetailCapture(t, page) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = captureTweetJson(page, 'https://x.com/test/status/200', findDetailTarget)
    .then(value => ({ value }), error => ({ error }));
  for (let i = 0; i < 82; i++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(500);
  }
  return result;
}

test('closing a capture tab rejects pending work and removes all browser listeners', async () => {
  const page = detailPage([]);
  const pending = captureTweetJson(page, 'https://x.com/test/status/200', findDetailTarget);
  page.close();
  await assert.rejects(pending, /page_closed/);
  assert.equal(page.detached, true);
});

test('detail capture accepts valid data after navigation, HTTP and JSON failures', async t => {
  const target = { targetId: '200', errors: [{ code: 88, message: 'BODY_SECRET' }] };
  const page = detailPage([
    detailResponse(429, { errors: [{ code: 88 }] }),
    detailResponse(403, async () => { throw new Error('JSON_SECRET'); }),
    detailResponse(200, () => new Promise(resolve => setTimeout(() => resolve(target), 1500)), 'TweetResultByRestId'),
  ], { error: new Error('net::ERR_CONNECTION_RESET https://x.com/?token=NAV_SECRET') });
  const result = await finishDetailCapture(t, page);
  assert.deepEqual(result.value, target);
  assert.equal(page.detached, true);
});

test('detail capture preserves safe reasons for every failure class', async t => {
  const cases = [
    { name: 'no detail response', responses: [detailResponse(200, {}, 'UserTweets')], expected: /no_detail_response/ },
    { name: 'HTTP and X errors', responses: [detailResponse(403, { errors: [{ code: 179, message: 'BODY_SECRET' }] }), detailResponse(429, { errors: [{ code: 88 }] })], expected: /HTTP=403,X_codes=\[179\],target=missing;TweetDetail:HTTP=429,X_codes=\[88\]/ },
    { name: 'invalid JSON', responses: [detailResponse(200, async () => { throw new Error('JSON_SECRET'); })], expected: /HTTP=200,invalid_json/ },
    { name: 'different target', responses: [detailResponse(200, { targetId: '201', text: 'BODY_SECRET' })], expected: /HTTP=200,X_codes=\[\],target=missing/ },
    { name: 'navigation failure', responses: [], options: { error: new Error('net::ERR_CONNECTION_RESET NAV_SECRET') }, expected: /navigation_error=net::ERR_CONNECTION_RESET/ },
    { name: 'navigation timeout', responses: [], options: { error: Object.assign(new Error('NAV_SECRET'), { name: 'TimeoutError' }) }, expected: /navigation_error=TimeoutError/ },
    { name: 'login page', responses: [], options: { status: 401, location: 'https://x.com/i/flow/login?token=PAGE_SECRET' }, expected: /navigation_HTTP=401,navigation_error=none,page=login/ },
  ];
  for (const item of cases) {
    await t.test(item.name, async t => {
      const page = detailPage(item.responses, item.options);
      const { error } = await finishDetailCapture(t, page);
      assert.ok(error instanceof Error);
      assert.match(error.message, item.expected);
      assert.doesNotMatch(error.message, /SECRET|https:\/\/|token=|BODY_SECRET/);
      assert.equal(page.detached, true);
    });
  }
});

test('detail capture does not leak diagnostics between requests', async t => {
  const target = { targetId: '200' };
  const success = detailPage([detailResponse(200, target)]);
  assert.deepEqual(await captureTweetJson(success, 'https://x.com/test/status/200', findDetailTarget), target);
  const failure = detailPage([]);
  const { error } = await finishDetailCapture(t, failure);
  assert.match(error.message, /no_detail_response/);
  assert.doesNotMatch(error.message, /target=found/);
  assert.equal(success.detached, true);
  assert.equal(failure.detached, true);
});

test('detail capture waits for an in-flight JSON response after the polling window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let resolveJson;
  const json = new Promise(resolve => { resolveJson = resolve; });
  const page = detailPage([detailResponse(200, () => json)]);
  let settled = false;
  const result = captureTweetJson(page, 'https://x.com/test/status/200', findDetailTarget)
    .finally(() => { settled = true; });
  for (let i = 0; i < 22; i++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(500);
  }
  assert.equal(settled, false);
  const target = { targetId: '200' };
  resolveJson(target);
  assert.deepEqual(await result, target);
  assert.equal(page.detached, true);
});

test('only a verified target unavailable result gets the non-retryable error', async t => {
  const entry = (id, type) => ({ entryId: `tweet-${id}`, content: {
    itemContent: { tweet_results: { result: { __typename: type } } },
  } });
  const byId = id => `https://x.com/i/api/graphql/fixture/TweetResultByRestId?variables=${encodeURIComponent(JSON.stringify({ tweetId: id }))}`;
  const cases = [
    { name: 'target tombstone', json: { entries: [entry('200', 'TweetTombstone')] }, unavailable: true },
    { name: 'target unavailable', json: { entries: [entry('200', 'TweetUnavailable')] }, unavailable: true },
    { name: 'other comment tombstone', json: { entries: [entry('201', 'TweetTombstone')] }, unavailable: false },
    { name: 'bound result by id', json: { data: { tweetResult: { result: { __typename: 'TweetUnavailable' } } } }, url: byId('200'), unavailable: true },
    { name: 'different result by id', json: { data: { tweetResult: { result: { __typename: 'TweetUnavailable' } } } }, url: byId('201'), unavailable: false },
    { name: 'unbound result by id', json: { data: { tweetResult: { result: { __typename: 'TweetUnavailable' } } } }, url: 'https://x.com/i/api/graphql/fixture/TweetResultByRestId', unavailable: false },
    { name: 'HTTP failure stays retryable', json: { entries: [entry('200', 'TweetTombstone')] }, status: 429, unavailable: false },
  ];
  for (const item of cases) {
    await t.test(item.name, async t => {
      const response = detailResponse(item.status || 200, item.json);
      if (item.url) response.url = () => item.url;
      const { error } = await finishDetailCapture(t, detailPage([response]));
      assert.ok(error instanceof Error);
      assert.equal(error instanceof TweetUnavailableError, item.unavailable);
    });
  }
  await t.test('real target data wins after its unavailable response', async t => {
    const target = { targetId: '200' };
    const page = detailPage([
      detailResponse(200, { entries: [entry('200', 'TweetTombstone')] }),
      detailResponse(200, () => new Promise(resolve => setTimeout(() => resolve(target), 1500))),
    ]);
    assert.deepEqual((await finishDetailCapture(t, page)).value, target);
  });
});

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
