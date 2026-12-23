const assert = require("node:assert/strict");
const test = require("node:test");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");

const { fetchTimeline, fetchWatchedTimeline, processWithRetry,
  rememberPendingTweets, accountCandidates, completePendingTweet } = require("../dist/monitor/index.js");

function mockCollectExits(t, codes) {
  let attempts = 0;
  t.mock.method(childProcess, "spawn", (_command, _args, options) => {
    assert.equal(options.stdio[3], "ipc");
    const child = new EventEmitter();
    const code = codes[attempts++];
    queueMicrotask(() => child.emit("close", code));
    return child;
  });
  t.mock.method(console, "error", () => {});
  return () => attempts;
}

test("unavailable exit stops only this round and keeps the post recoverable", async t => {
  const attempts = mockCollectExits(t, [3, 0]);
  const post = { id: "200", url: "https://x.com/example/status/200" };
  const seen = { example: "199" };
  rememberPendingTweets(seen, "example", [post]);
  assert.equal(await processWithRetry(post.url, "/unused"), false);
  assert.equal(attempts(), 1);
  assert.deepEqual(accountCandidates([], seen, "example"), [post]);
  assert.equal(seen.example, "199");
  assert.equal(await processWithRetry(post.url, "/unused"), true);
  assert.equal(attempts(), 2);
  completePendingTweet(seen, "example", post.id);
  assert.deepEqual(accountCandidates([], seen, "example"), []);
});

test("ordinary exit failures retain four attempts and the original backoff", async t => {
  for (const code of [1, null]) {
    await t.test(`exit ${code}`, async t => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const attempts = mockCollectExits(t, [code, code, code, code]);
      const result = processWithRetry("https://x.com/example/status/200", "/unused");
      await new Promise(setImmediate);
      assert.equal(attempts(), 1);
      for (const [index, delay] of [5000, 15000, 30000].entries()) {
        t.mock.timers.tick(delay - 1);
        await new Promise(setImmediate);
        assert.equal(attempts(), index + 1);
        t.mock.timers.tick(1);
        await new Promise(setImmediate);
        assert.equal(attempts(), index + 2);
      }
      assert.equal(await result, false);
    });
  }
});

function timeline(tweets, overrides = {}) {
  return {
    tweets,
    navFailed: false,
    timelineResponses: 1,
    responseParseFailures: 0,
    statusLinks: tweets.length,
    searchAttempted: false,
    finalUrl: "https://x.com/example",
    pageTitle: "Example",
    ...overrides,
  };
}

test("ordinary account reads only the Posts timeline", async () => {
  const calls = [];
  const result = await fetchWatchedTimeline({}, "example", false, async (_page, _user, replies) => {
    calls.push(replies);
    return timeline([{ id: "2", url: "https://x.com/example/status/2" }]);
  });

  assert.deepEqual(calls, [false]);
  assert.deepEqual(result.tweets.map(tweet => tweet.id), ["2"]);
});

test("includeReplies merges Replies and Posts timelines without duplicates", async () => {
  const calls = [];
  const result = await fetchWatchedTimeline({}, "example", true, async (_page, _user, replies) => {
    calls.push(replies);
    if (replies) {
      return timeline([
        { id: "3", url: "https://x.com/example/status/3" },
        { id: "2", url: "https://x.com/example/status/2" },
      ], { navFailed: true, timelineResponses: 2, statusLinks: 4 });
    }
    return timeline([
      { id: "3", url: "https://x.com/example/status/3" },
      { id: "4", url: "https://x.com/example/status/4" },
    ], { searchAttempted: true, responseParseFailures: 1, statusLinks: 3 });
  });

  assert.deepEqual(calls, [true, false]);
  assert.deepEqual(result.tweets.map(tweet => tweet.id), ["3", "2", "4"]);
  assert.equal(result.navFailed, false);
  assert.equal(result.timelineResponses, 3);
  assert.equal(result.responseParseFailures, 1);
  assert.equal(result.statusLinks, 7);
  assert.equal(result.searchAttempted, true);
});

test("partial API results are merged with rendered status links instead of suppressing DOM recovery", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let responseHandler;
  let navigation;
  let domReads = 0;
  const page = {
    on(_event, handler) { responseHandler = handler; },
    off(event, handler) {
      assert.equal(event, "response");
      assert.equal(handler, responseHandler);
      responseHandler = undefined;
    },
    async goto(_url, options) {
      navigation = options.signal;
      responseHandler({
        url: () => "https://x.com/i/api/graphql/example/UserTweets",
        status: () => 200,
        ok: () => true,
        json: async () => ({ tweet_results: { result: {
          rest_id: "300", core: { user_results: { result: { legacy: { screen_name: "example" } } } },
        } } }),
      });
    },
    async $$() { return []; },
    async $$eval(_selector, evaluate) {
      domReads++;
      const links = ["/example/status/200", "/example/status/300", "/other/status/100"];
      return evaluate(links.map(href => ({
        querySelector: selector => selector.includes("User-Name") ? {
          querySelector: () => ({ closest: () => ({ getAttribute: () => href }) }),
        } : null,
      })));
    },
    async title() { return "Example"; },
    url() { return "https://x.com/example"; },
  };
  const pending = fetchTimeline(page, "example");
  await new Promise(setImmediate);
  t.mock.timers.tick(50_000);
  const result = await pending;
  assert.equal(navigation.aborted, true);
  assert.equal(responseHandler, undefined);
  // One initial read and a poll already in flight when the deadline wins.
  assert.equal(domReads, 2);
  t.mock.timers.tick(50_000);
  await new Promise(setImmediate);
  assert.equal(domReads, 2);
  assert.deepEqual(result.tweets.map(item => item.id), ["300", "200"]);
  assert.equal(result.timelineResponses, 1);
  assert.equal(result.searchAttempted, false);
});
