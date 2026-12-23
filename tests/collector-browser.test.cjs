const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");

const chrome = process.env.X_COLLECT_TEST_CHROME;
const mac = process.platform === "darwin";
const integration = { skip: !mac || !chrome, timeout: 40_000 };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-test-"));
  const cookies = path.join(dir, "dummy.json");
  fs.writeFileSync(cookies, JSON.stringify(["auth_token", "ct0"].map(name =>
    ({ name, value: "fixture", domain: "x.com", path: "/" }))), { mode: 0o600 });
  const root = path.join(dir, "x-collect-chrome-" + process.getuid());
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { root, env: { ...process.env, TMPDIR: dir, X_COOKIES_FILE: cookies,
    CHROME: chrome || path.join(dir, "no-browser"), LIBRARY: dir } };
}

const driver = `
  const { createTweetJsonFetcher } = require("./dist/collect/index.js");
  createTweetJsonFetcher().then(fetcher => {
    process.send("ready");
    process.once("message", async () => {
      await Promise.all([fetcher.close(), fetcher.close()]);
      process.disconnect();
    });
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
`;

async function until(predicate, ms = 6_000) {
  const end = Date.now() + ms;
  do {
    if (predicate()) return;
    await delay(100);
  } while (Date.now() < end);
  assert.fail("browser lifecycle did not settle within " + ms + "ms");
}

function rows() {
  return execFileSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,pgid=,command="],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).trim().split("\n")
    .map(line => line.trim().split(/\s+/));
}

function start(t, env) {
  const child = spawn(process.execPath, ["-e", driver], { env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const exited = once(child, "exit");
  const ready = Promise.race([once(child, "message"), exited]).then(([result]) => {
    assert.equal(result, "ready");
    const row = rows().find(r => Number(r[1]) === child.pid && r.includes("--remote-debugging-pipe"));
    assert.ok(row);
    assert.equal(row[0], row[2]);
    return row[0];
  });
  return { child, exited, ready };
}

async function gone(group) {
  await until(() => !rows().some(r => r[2] === group));
}

test("a failed launch frees its slot and leaves unfamiliar directories untouched", { skip: !mac }, t => {
  const { env, root } = fixture(t);
  fs.mkdirSync(root, { mode: 0o700 });
  const other = path.join(root, "slot-0", "unknown");
  fs.mkdirSync(other, { recursive: true, mode: 0o700 });
  const code = `
    require("./dist/collect/index.js").createTweetJsonFetcher().then(
      () => process.exit(9), e => { if (!/Browser was not found/.test(e.message)) throw e; }
    );
  `;
  execFileSync(process.execPath, ["-e", code], {
    env: { ...env, CHROME: path.join(root, "absent") }, timeout: 8_000,
  });
  assert.deepEqual(fs.readdirSync(root), ["slot-0"]);
  assert.ok(fs.existsSync(other));
});

// Opt in to real macOS Chrome. Only blank/data pages; never real logins.
test("SIGKILL and SIGTERM leave no Chrome helpers; next start reaps stale profiles", integration, async t => {
  const { env, root } = fixture(t);
  for (const signal of ["SIGKILL", "SIGTERM"]) {
    const session = start(t, env);
    const group = await session.ready;
    assert.equal(fs.readdirSync(root).length, 1);
    session.child.kill(signal);
    await session.exited;
    await gone(group);
  }
  const clean = start(t, env);
  const group = await clean.ready;
  clean.child.send("close");
  assert.equal((await clean.exited)[0], 0);
  await gone(group);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("fourth collector waits for a free slot without interrupting peers", integration, async t => {
  const { env, root } = fixture(t);
  const first = await Promise.all([1, 2, 3].map(async () => {
    const session = start(t, env);
    return { session, group: await session.ready };
  }));
  const fourth = start(t, env);
  await delay(750);
  assert.equal(fourth.child.exitCode, null);
  assert.equal(fs.readdirSync(root).length, 3);
  assert.equal(rows().filter(r => Number(r[1]) === fourth.child.pid && r.includes("--remote-debugging-pipe")).length, 0);
  first[0].session.child.kill("SIGKILL");
  await first[0].session.exited;
  await gone(first[0].group);
  const group = await fourth.ready;
  for (const item of [...first.slice(1), { session: fourth, group }]) {
    item.session.child.send("close");
    assert.equal((await item.session.exited)[0], 0);
    await gone(item.group);
  }
  assert.deepEqual(fs.readdirSync(root), []);
});

test("killing the monitor also cancels its nested detail collector", integration, async t => {
  const { env, root } = fixture(t);
  const script = `require("./dist/monitor/index.js").processWithRetry(
    "data:text/plain,https://x.com/fixture/status/200", process.env.LIBRARY)`;
  const parent = spawn(process.execPath, ["-e", script], { env, stdio: "ignore" });
  const stopped = once(parent, "exit");
  t.after(() => { if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL"); });
  let owned;
  await until(() => {
    const ps = rows();
    owned = ps.find(r => r.includes("--remote-debugging-pipe") &&
      r.join(" ").includes("--user-data-dir=" + root + "/") &&
      ps.some(child => child[0] === r[1] && Number(child[1]) === parent.pid));
    return !!owned;
  });
  parent.kill("SIGKILL");
  await stopped;
  await gone(owned[2]);
  await until(() => !rows().some(row => row[0] === owned[1]));
});

function freeze(t, root, group) {
  t.after(() => {
    if (rows().some(r => r[0] === group && r.join(" ").includes("--user-data-dir=" + root + "/"))) {
      process.kill(Number(group), "SIGCONT");
    }
  });
  process.kill(Number(group), "SIGSTOP");
}

test("a stopped Chrome cannot block close forever", integration, async t => {
  const { env, root } = fixture(t);
  const session = start(t, env);
  const group = await session.ready;
  freeze(t, root, group);
  session.child.send("close");
  await gone(group);
  await session.exited;
  assert.deepEqual(fs.readdirSync(root), []);
});

test("a later launch recovers a frozen browser even if its driver was killed", integration, async t => {
  const { env, root } = fixture(t);
  const first = start(t, env);
  const group = await first.ready;
  freeze(t, root, group);
  first.child.kill("SIGKILL");
  await first.exited;
  const next = start(t, env);
  const nextGroup = await next.ready;
  await gone(group);
  next.child.send("close");
  assert.equal((await next.exited)[0], 0);
  await gone(nextGroup);
  assert.deepEqual(fs.readdirSync(root), []);
});
