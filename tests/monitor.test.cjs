const assert = require("node:assert/strict");
const test = require("node:test");

const { fetchTimeline, fetchWatchedTimeline } = require("../dist/monitor/index.js");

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
  let domReads = 0;
  const page = {
    on(_event, handler) { responseHandler = handler; },
    off() {},
    async goto() {
      responseHandler({
        url: () => "https://x.com/i/api/graphql/example/UserTweets",
        json: async () => ({ tweet_results: { result: {
          rest_id: "300", core: { user_results: { result: { legacy: { screen_name: "example" } } } },
        } } }),
      });
    },
    async $$() { return []; },
    async $$eval() {
      domReads++;
      return ["https://x.com/example/status/200", "https://x.com/example/status/300",
        "https://x.com/other/status/100"];
    },
    async title() { return "Example"; },
    url() { return "https://x.com/example"; },
  };
  const result = await fetchTimeline(page, "example");
  assert.equal(domReads, 1);
  assert.deepEqual(result.tweets.map(item => item.id), ["300", "200"]);
  assert.equal(result.timelineResponses, 1);
  assert.equal(result.searchAttempted, false);
});
