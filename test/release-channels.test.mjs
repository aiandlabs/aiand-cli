import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CODEX_VERSION } from "../dist/agents/codex/adapter.js";
import { OPENCODE_VERSION } from "../dist/agents/opencode/adapter.js";
import { resolveReleaseChannels, selectReleaseChannels } from "../scripts/release-channels.mjs";
import { cliEnv, hermeticPath, plantStub } from "./helpers.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/release-channels.mjs", import.meta.url));
const ABSENT_NEXT_SKIP = "npm dist-tag next is absent";
const FIXTURES = [
  {
    agent: "opencode",
    packageName: "opencode-ai",
    stableVersion: OPENCODE_VERSION,
    latest: OPENCODE_VERSION,
    next: "1.19.0-next.1",
  },
  {
    agent: "codex",
    packageName: "@openai/codex",
    stableVersion: CODEX_VERSION,
    latest: CODEX_VERSION,
    next: "0.166.0-next.1",
  },
];

function expectedChannels({ agent, packageName, stableVersion, latest, next }) {
  return [
    { agent, channel: "stable", packageName, version: stableVersion, skip: null },
    { agent, channel: "latest", packageName, version: latest, skip: null },
    {
      agent,
      channel: "next",
      packageName,
      version: next,
      skip: next === null ? ABSENT_NEXT_SKIP : null,
    },
  ];
}

test("resolveReleaseChannels selects adapter-pinned stable plus npm latest and next for both agents", () => {
  for (const fixture of FIXTURES) {
    const lookups = [];
    const selected = resolveReleaseChannels(fixture.agent, {
      npmView(packageName) {
        lookups.push(packageName);
        return { latest: fixture.latest, next: fixture.next };
      },
    });

    assert.deepEqual(lookups, [fixture.packageName]);
    assert.deepEqual(selected, expectedChannels(fixture));
    assert.equal(selected[0].version, selected[1].version);
    assert.notEqual(selected[0].channel, selected[1].channel);
  }
});

test("selectReleaseChannels skips next only when its dist-tag is absent", () => {
  const fixture = {
    agent: "opencode",
    packageName: "opencode-ai",
    stableVersion: "1.2.3",
    latest: "1.2.4",
  };
  const input = { ...fixture, distTags: { latest: fixture.latest } };

  const absent = selectReleaseChannels(input);
  assert.deepEqual(absent, expectedChannels({ ...fixture, next: null }));
  assert.deepEqual(
    absent.filter(({ skip }) => skip !== null).map(({ channel }) => channel),
    ["next"],
  );

  const published = selectReleaseChannels({
    ...input,
    distTags: { latest: fixture.latest, next: "1.3.0-next.0" },
  });
  assert.deepEqual(published, expectedChannels({ ...fixture, next: "1.3.0-next.0" }));
  assert.ok(published.every(({ skip }) => skip === null));
});

test("resolveReleaseChannels fails lookup and malformed channel metadata instead of skipping", () => {
  let lookupCalled = false;
  assert.throws(
    () =>
      resolveReleaseChannels("unknown", {
        npmView() {
          lookupCalled = true;
          return { latest: "1.2.3" };
        },
      }),
    /unknown agent/,
  );
  assert.equal(lookupCalled, false);

  const lookupFailure = new Error("fixture npm lookup failed");
  assert.throws(
    () =>
      resolveReleaseChannels("opencode", {
        npmView() {
          throw lookupFailure;
        },
      }),
    (error) => error === lookupFailure,
  );

  const invalidDistTags = [
    ["missing latest", { next: "1.3.0-next.0" }, /latest/],
    ["blank latest", { latest: " \t", next: "1.3.0-next.0" }, /latest/],
    ["non-string latest", { latest: 42, next: "1.3.0-next.0" }, /latest/],
    ["null latest", { latest: null, next: "1.3.0-next.0" }, /latest/],
    ["blank next", { latest: "1.2.4", next: " \n" }, /next/],
    ["non-string next", { latest: "1.2.4", next: 42 }, /next/],
    ["null next", { latest: "1.2.4", next: null }, /next/],
    ["undefined next", { latest: "1.2.4", next: undefined }, /next/],
    ["null dist-tags", null, /dist-tags/],
    ["array dist-tags", [], /dist-tags/],
  ];
  for (const [label, distTags, message] of invalidDistTags) {
    assert.throws(
      () => resolveReleaseChannels("opencode", { npmView: () => distTags }),
      message,
      label,
    );
  }
});

test("release-channels CLI emits the selected matrix and fails npm lookups", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aiand-release-channels-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const aiandHome = join(dir, "aiand-home");
  const configDir = join(dir, "config");
  for (const path of [bin, home, aiandHome, configDir]) mkdirSync(path);
  const npmArgsFile = join(dir, "npm-args.txt");
  plantStub(
    bin,
    "npm",
    [
      'printf "%s\\n" "$@" > "$NPM_ARGS_FILE"',
      'if [ "$NPM_FIXTURE" = "fail" ]; then',
      '  echo "fixture npm lookup failed" >&2',
      "  exit 23",
      "fi",
      'if [ "$NPM_FIXTURE" = "malformed" ]; then',
      '  printf "%s\\n" "{not json"',
      "  exit 0",
      "fi",
      'printf "%s\\n" "$NPM_DIST_TAGS"',
    ].join("\n"),
  );

  const run = (agent, overrides = {}) =>
    spawnSync(process.execPath, [SCRIPT, agent], {
      encoding: "utf8",
      env: cliEnv({
        HOME: home,
        USERPROFILE: home,
        AIAND_HOME: aiandHome,
        AIAND_CONFIG_DIR: configDir,
        AIAND_API_KEY: undefined,
        AIAND_TEST_LIVE_API_KEY: undefined,
        OPENAI_API_KEY: undefined,
        AIAND_BASE_URL: undefined,
        OPENAI_BASE_URL: undefined,
        PATH: hermeticPath(bin, dirname(process.execPath)),
        NPM_ARGS_FILE: npmArgsFile,
        NPM_FIXTURE: "success",
        NPM_DIST_TAGS: "{}",
        ...overrides,
      }),
    });
  const assertNpmArgs = (packageName) => {
    assert.deepEqual(readFileSync(npmArgsFile, "utf8").trim().split("\n"), [
      "view",
      packageName,
      "dist-tags",
      "--json",
    ]);
  };

  for (const fixture of FIXTURES) {
    const result = run(fixture.agent, {
      NPM_DIST_TAGS: JSON.stringify({ latest: fixture.latest, next: fixture.next }),
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), expectedChannels(fixture));
    assertNpmArgs(fixture.packageName);
  }

  const failed = run("opencode", { NPM_FIXTURE: "fail" });
  assert.equal(failed.error, undefined);
  assert.notEqual(failed.status, 0);
  assert.equal(failed.stdout, "");
  assert.match(failed.stderr, /npm/);
  assertNpmArgs("opencode-ai");

  const malformed = run("codex", { NPM_FIXTURE: "malformed" });
  assert.equal(malformed.error, undefined);
  assert.notEqual(malformed.status, 0);
  assert.equal(malformed.stdout, "");
  assertNpmArgs("@openai/codex");
});
