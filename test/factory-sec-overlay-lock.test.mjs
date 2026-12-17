// The lock behind a shared --settings overlay lives in the config dir, not
// beside the overlay in tmp. A lock file at the old path beside the overlay,
// where another user of a shared tmp could make one, has no effect: the last
// launch out still removes the overlay, and a sweep still removes a stale one.
// A marker entry naming this process keeps an overlay only if this process
// really joined it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { catalogModel, withTestEnv } from "./helpers.mjs";

withTestEnv("aiand-factory-sec-overlay-lock-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.AIAND_API_KEY = "sk-test-123";
  mkdirSync(process.env.AIAND_HOME, { recursive: true });
  mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
});

const { claudeAdapter } = await import("../dist/agents/claude/adapter.js");
const { sweepOverlays } = await import("../dist/agents/overlays.js");
const { withFileLock } = await import("../dist/filelock.js");
const { DAY_MS } = await import("../dist/time.js");

const MAIN = "meta/muse-spark-open";
const deadPid = () => spawnSync(process.execPath, ["-e", "0"]).pid;

/** A shared overlay as a crashed launch eight days ago left it: marker, key and all. */
function staleSharedOverlay(t, name, holders) {
  const dir = join(tmpdir(), `aiand-claude-${name}-${process.pid}`);
  mkdirSync(dir, { mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const since = Date.now() - 8 * DAY_MS;
  const marker = { pid: holders[0].pid, createdAt: since, holders };
  writeFileSync(join(dir, ".aiand-overlay"), JSON.stringify(marker), { mode: 0o600 });
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "sk-test-stale" } }),
    { mode: 0o600 },
  );
  return { dir, since };
}

test("a lock held at the old path beside the overlay does not keep the settings file after leave", async (t) => {
  const session = await claudeAdapter.sessionLaunch({
    apiKey: "sk-test-leak-aaaaaaaaaaaaaaaaaaaaaaaa",
    catalog: [catalogModel(MAIN)],
    model: MAIN,
  });
  const dir = dirname(session.args[1]);
  const oldLock = `${dir}.lock`;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(oldLock, { force: true });
  });
  let leaveMs = Number.POSITIVE_INFINITY;
  await withFileLock(
    oldLock,
    async () => {
      assert.equal(existsSync(oldLock), true);
      const started = performance.now();
      await session.cleanup();
      leaveMs = performance.now() - started;
    },
    { acquireTimeoutMs: 5000 },
  );
  assert.equal(existsSync(dir), false, "the settings file and its key are removed on leave");
  assert.ok(leaveMs < 5000, `leave waited on the foreign lock: ${leaveMs} ms`);
  assert.equal(
    existsSync(join(process.env.AIAND_CONFIG_DIR, "locks", `overlay-${basename(dir).slice(6)}`)),
    false,
    "the real lock, in the config dir, is released",
  );
});

test("a lock held at the old path beside a stale shared overlay does not keep it from the sweep", async (t) => {
  const pid = deadPid();
  const { dir } = staleSharedOverlay(t, "sweeplock", [
    { pid, since: Date.now() - 8 * DAY_MS, id: "deadholder", tag: "00" },
  ]);
  const oldLock = `${dir}.lock`;
  t.after(() => rmSync(oldLock, { force: true }));
  await withFileLock(
    oldLock,
    async () => {
      const result = await sweepOverlays();
      assert.ok(result.removed.includes(dir), JSON.stringify(result));
      assert.equal(result.inUse.includes(dir), false);
      assert.equal(existsSync(dir), false, "the stale overlay and its key are gone");
    },
    { acquireTimeoutMs: 5000 },
  );
});

test("an entry naming this process that it did not write does not keep a stale shared overlay", async (t) => {
  const pid = deadPid();
  const since = Date.now() - 8 * DAY_MS;
  const { dir } = staleSharedOverlay(t, "fakeholder", [
    { pid, since, id: "dead", tag: "00" },
    { pid: process.pid, since: Date.now(), id: "fake", tag: "invalid" },
  ]);
  const result = await sweepOverlays();
  assert.ok(result.removed.includes(dir), JSON.stringify(result));
  assert.equal(existsSync(dir), false, "the stale overlay and its key are gone");
});
