const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  accountCandidates, accountWatermark, advanceWatermark, completePendingTweet,
  initializeAccount, readCompletedPostIds, rememberPendingTweets,
  selectUncollectedTweets, MONITOR_LOOKBACK_MS,
} = require("../dist/monitor/index.js");

const NOW = Date.parse("2026-09-16T08:00:00Z");
function tweet(at) {
  const id = ((BigInt(at) - 1288834974657n) << 22n).toString();
  return { id, url: `https://x.com/example/status/${id}` };
}
function library(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "x-monitor-progress-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function savePost(root, item, status = "complete", section = "2026-09-16", overrides = {}) {
  const folder = path.join(root, section, `2026-09-16_example_${item.id}`);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "post.json"), JSON.stringify({
    tweet_id: item.id, created_at: "2026-09-16T07:00:00Z",
    text_en: ["A source post"], text_zh: status === "pending" ? [] : ["原帖"],
    ...(status ? { translation: { status } } : {}), ...overrides,
  }));
}

test("recovers an omitted middle post after a later success moved the legacy watermark", t => {
  const root = library(t);
  const earlier = { id: "2100087304803295715", url: "https://x.com/example/status/2100087304803295715" };
  const missed = { id: "2100088481586479411", url: "https://x.com/example/status/2100088481586479411" };
  const later = { id: "2100089775525151032", url: "https://x.com/example/status/2100089775525151032" };
  const seen = { example: earlier.id };
  let candidates = selectUncollectedTweets([later], seen, "example", new Set(), NOW);
  assert.deepEqual(candidates, [later]);
  savePost(root, later);
  seen.example = advanceWatermark(seen.example, later.id);

  const returned = [later, missed, missed];
  const completed = readCompletedPostIds(root, returned.map(item => item.id));
  candidates = selectUncollectedTweets(returned, seen, "example", completed, NOW);
  assert.deepEqual(candidates, [missed]);
  // A strict id > lastSeen filter loses this post permanently.
  assert.equal(BigInt(missed.id) < BigInt(seen.example), true);
  savePost(root, missed);
  seen.example = advanceWatermark(seen.example, missed.id);
  assert.equal(seen.example, later.id);
  assert.deepEqual(selectUncollectedTweets(returned, seen, "example",
    readCompletedPostIds(root, returned.map(item => item.id)), NOW), []);
});

test("first initialization and explicit --init retain a persistent no-backfill floor", () => {
  const old = tweet(NOW - 3_600_000);
  const initial = tweet(NOW - 1_800_000);
  const newer = tweet(NOW - 600_000);
  let seen = {};
  assert.deepEqual(selectUncollectedTweets([old, initial], seen, "example", new Set(), NOW), []);
  assert.equal(initializeAccount(seen, "example", [old, initial]), initial.id);
  // Round-trip matches the persisted JSON; normal account fields remain strings.
  seen = JSON.parse(JSON.stringify(seen));
  assert.equal(typeof seen.example, "string");
  for (let round = 0; round < 3; round++) {
    assert.deepEqual(selectUncollectedTweets([old, initial], seen, "example", new Set(), NOW), []);
  }
  assert.deepEqual(selectUncollectedTweets([newer, initial], seen, "example", new Set(), NOW), [newer]);
  initializeAccount(seen, "example", [newer]);
  assert.deepEqual(selectUncollectedTweets([old, initial, newer], seen, "example", new Set(), NOW), []);
  assert.equal(initializeAccount(seen, "example", [old]), newer.id);
});

test("a failed or pending middle post remains retryable without moving the watermark backwards", t => {
  const root = library(t);
  const missed = tweet(NOW - 3_600_000);
  const later = tweet(NOW - 1_800_000);
  const seen = { example: later.id };
  savePost(root, missed, "pending");
  savePost(root, later);
  for (let round = 0; round < 2; round++) {
    assert.deepEqual(selectUncollectedTweets([missed, later], seen, "example",
      readCompletedPostIds(root, [missed.id, later.id]), NOW), [missed]);
    assert.equal(accountWatermark(seen, "example"), later.id);
  }
  savePost(root, missed, "complete");
  assert.deepEqual(selectUncollectedTweets([missed, later], seen, "example",
    readCompletedPostIds(root, [missed.id, later.id]), NOW), []);
});

test("an attempted gap remains pending across the lookback boundary and absence from later timelines", t => {
  const root = library(t);
  const missed = tweet(NOW - MONITOR_LOOKBACK_MS + 30 * 60 * 1000);
  const later = tweet(NOW - 1_800_000);
  let seen = { example: later.id };
  const firstAttempt = selectUncollectedTweets([missed], seen, "example", new Set(), NOW);
  assert.deepEqual(firstAttempt, [missed]);
  rememberPendingTweets(seen, "example", firstAttempt);
  savePost(root, missed, "pending");
  seen = JSON.parse(JSON.stringify(seen));
  const nextNow = NOW + 3_600_000;
  assert.deepEqual(accountCandidates([], seen, "example"), [missed]);
  const complete = readCompletedPostIds(root, accountCandidates([], seen, "example").map(item => item.id));
  assert.deepEqual(selectUncollectedTweets([], seen, "example", complete, nextNow), [missed]);
  // A crash after material persistence but before acknowledging the queue must not re-translate it.
  savePost(root, missed);
  const fresh = selectUncollectedTweets([], seen, "example", readCompletedPostIds(root, [missed.id]), nextNow);
  assert.deepEqual(fresh, []);
  rememberPendingTweets(seen, "example", fresh);
  assert.deepEqual(accountCandidates([], seen, "example"), []);
  assert.equal(accountWatermark(seen, "example"), later.id);
  rememberPendingTweets(seen, "example", [missed]);
  completePendingTweet(seen, "example", missed.id);
  assert.deepEqual(seen._pending.example, []);
  rememberPendingTweets(seen, "example", [missed]);
  initializeAccount(seen, "example", [later]);
  assert.deepEqual(seen._pending.example, []);
});

test("overlap includes its 24-hour boundary but excludes older posts and invalid timestamps", () => {
  const expired = tweet(NOW - MONITOR_LOOKBACK_MS - 1);
  const boundary = tweet(NOW - MONITOR_LOOKBACK_MS);
  const recent = tweet(NOW - 1);
  const current = tweet(NOW);
  const future = tweet(NOW + 1);
  const seen = { example: tweet(NOW + 2).id };
  const result = selectUncollectedTweets([expired, boundary, recent, current, future,
    { id: "bad", url: "bad" }], seen, "example", new Set(), NOW);
  assert.deepEqual(result, [boundary, recent, current]);
  assert.deepEqual(selectUncollectedTweets([boundary], seen, "example", new Set(), NOW + 1), []);
  // Posts above the old watermark still use the existing catch-up behavior.
  assert.deepEqual(selectUncollectedTweets([expired], { example: "1" }, "example", new Set(), NOW), [expired]);
});

test("completed modern, archived and legacy materials are deduplicated; partial files are not", t => {
  const root = library(t);
  const items = Array.from({ length: 8 }, (_, i) => tweet(NOW - (i + 1) * 1000));
  savePost(root, items[0], "complete");
  savePost(root, items[1], "not_required", "_older");
  savePost(root, items[2], null, "");
  savePost(root, items[3], "pending");
  savePost(root, items[4], "complete", "2026-09-16", { tweet_id: "wrong" });
  savePost(root, items[5], "complete", "2026-09-16", { created_at: "invalid" });
  savePost(root, items[6], null, "", { source_lang: "zh", text_zh: [] });
  savePost(root, items[7], null, "", { text_zh: [] });
  assert.deepEqual([...readCompletedPostIds(root, items.map(item => item.id))].sort(),
    [items[0].id, items[1].id, items[2].id, items[6].id].sort());
  assert.deepEqual([...readCompletedPostIds(root, [items[0].id])], [items[0].id]);
});
