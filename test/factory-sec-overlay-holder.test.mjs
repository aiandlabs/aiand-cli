// A shared --settings overlay is kept on leave only for another launch that
// can show it holds the same settings. An entry added to the marker by hand
// does not keep the overlay, or its key, on disk after the last launch leaves.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { catalogModel, withTestEnv } from "./helpers.mjs";

withTestEnv("aiand-factory-sec-overlay-holder-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.AIAND_API_KEY = "sk-test-123";
  mkdirSync(process.env.AIAND_HOME, { recursive: true });
  mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
});

const { claudeAdapter } = await import("../dist/agents/claude/adapter.js");
const { sweepOverlays } = await import("../dist/agents/overlays.js");

const MAIN = "meta/muse-spark-open";
/** A launch whose cleanup runs once, and runs anyway if the test fails before it. */
async function launch(t) {
  const session = await claudeAdapter.sessionLaunch({
    apiKey: "sk-test-keepalive-aaaaaaaaaaaaaaaaaaaaaaaa",
    catalog: [catalogModel(MAIN)],
    model: MAIN,
  });
  let done = null;
  const cleanup = () => {
    done ??= session.cleanup();
    return done;
  };
  t.after(cleanup);
  return { ...session, cleanup };
}

/** A live process that is not an aiand launch. */
async function liveStranger(t) {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
  });
  t.after(() => child.kill());
  await new Promise((resolve) => child.once("spawn", resolve));
  return child.pid;
}

function cleanUp(dir) {
  rmSync(dir, { recursive: true, force: true });
  rmSync(`${dir}.lock`, { force: true });
}

test("a holder added to the marker by hand does not keep the overlay after the last launch leaves", async (t) => {
  const session = await launch(t);
  const dir = dirname(session.args[1]);
  t.after(() => cleanUp(dir));
  assert.ok(existsSync(session.args[1]));

  const markerPath = join(dir, ".aiand-overlay");
  const marker = JSON.parse(readFileSync(markerPath, "utf8"));
  const fake = { pid: await liveStranger(t), since: Date.now(), id: "added-by-hand" };
  const holders = [...marker.holders, fake];
  writeFileSync(markerPath, JSON.stringify({ pid: fake.pid, createdAt: fake.since, holders }));

  await session.cleanup();
  assert.equal(existsSync(dir), false, "the overlay and its key are gone");
});

test("a copied holder entry with a changed pid does not keep the overlay either", async (t) => {
  const session = await launch(t);
  const dir = dirname(session.args[1]);
  t.after(() => cleanUp(dir));
  const markerPath = join(dir, ".aiand-overlay");
  const marker = JSON.parse(readFileSync(markerPath, "utf8"));
  const copy = { ...marker.holders[0], pid: await liveStranger(t), id: "copied" };
  writeFileSync(markerPath, JSON.stringify({ ...marker, holders: [...marker.holders, copy] }));

  await session.cleanup();
  assert.equal(existsSync(dir), false);
});

test("a marker made unreadable by hand does not keep the overlay after its launch leaves", async (t) => {
  const session = await launch(t);
  const dir = dirname(session.args[1]);
  t.after(() => cleanUp(dir));
  writeFileSync(join(dir, ".aiand-overlay"), "{not json");

  await session.cleanup();
  assert.equal(existsSync(dir), false);
});

test("a launch joining an overlay drops a holder added by hand", async (t) => {
  const first = await launch(t);
  const dir = dirname(first.args[1]);
  t.after(() => cleanUp(dir));
  const markerPath = join(dir, ".aiand-overlay");
  const marker = JSON.parse(readFileSync(markerPath, "utf8"));
  const fake = { pid: await liveStranger(t), since: Date.now(), id: "added-by-hand" };
  writeFileSync(markerPath, JSON.stringify({ ...marker, holders: [...marker.holders, fake] }));

  const second = await launch(t);
  assert.equal(second.args[1], first.args[1], "the same path is still shared");
  const ids = JSON.parse(readFileSync(markerPath, "utf8")).holders.map((h) => h.id);
  assert.equal(ids.includes("added-by-hand"), false, ids.join(","));
  assert.equal(ids.length, 2);
  await first.cleanup();
  assert.equal(existsSync(dir), true, "the second launch still holds it");
  await second.cleanup();
  assert.equal(existsSync(dir), false);
});

test("a holder added to the marker by hand does not keep a crashed overlay during sweepOverlays", async (t) => {
  const session = await launch(t);
  const dir = dirname(session.args[1]);
  t.after(() => cleanUp(dir));
  const markerPath = join(dir, ".aiand-overlay");
  const fake = { pid: await liveStranger(t), since: Date.now(), id: "added-by-hand" };
  writeFileSync(
    markerPath,
    JSON.stringify({ pid: fake.pid, createdAt: fake.since, holders: [fake] }),
  );

  const swept = await sweepOverlays();
  assert.ok(swept.removed.includes(dir), JSON.stringify(swept));
  assert.equal(existsSync(dir), false, "unsigned hand-added holder did not block sweep");
});
