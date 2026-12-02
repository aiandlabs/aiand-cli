import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";
import { CLOSED_URL, cliEnv, runCli, withTestEnv } from "./helpers.mjs";

const sandbox = withTestEnv("aiand-login-json-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.AIAND_BASE_URL = CLOSED_URL;
  process.env.AIAND_AUTH_URL = CLOSED_URL;
  delete process.env.AIAND_PROFILE;
});

const FAKE_TTY = new URL("./fake-tty.mjs", import.meta.url).href;
const FIXTURE_FILES = ["config.json", "credentials.json", "credentials-plaintext.json"];

function childEnv(dir, extra = {}) {
  return cliEnv({
    AIAND_HOME: join(dir, "home"),
    AIAND_CONFIG_DIR: join(dir, "cfg"),
    AIAND_API_KEY: "sk-test-env-key",
    AIAND_BASE_URL: CLOSED_URL,
    AIAND_AUTH_URL: CLOSED_URL,
    AIAND_KEY_STORAGE: "plaintext",
    AIAND_PROFILE: undefined,
    NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    CI: "1",
    ...extra,
  });
}

function testDir() {
  return mkdtempSync(join(sandbox.dir, "case-"));
}

function seedPastedSession(dir) {
  const cfg = join(dir, "cfg");
  mkdirSync(cfg, { recursive: true });
  writeFileSync(
    join(cfg, "config.json"),
    `${JSON.stringify(
      {
        profile: "default",
        profiles: { default: { apiUrl: CLOSED_URL, authUrl: CLOSED_URL } },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(cfg, "credentials.json"),
    `${JSON.stringify(
      {
        default: {
          origin: "paste",
          storage: "plaintext",
          bound_to: { api_url: CLOSED_URL, auth_url: CLOSED_URL },
          user: { id: "u-fixture", email: "pasted@example.com" },
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(cfg, "credentials-plaintext.json"),
    `${JSON.stringify({ default: JSON.stringify({ access_token: "sk-test-pasted-key" }) }, null, 2)}\n`,
  );
}

function fixtureSnapshot(dir) {
  return Object.fromEntries(
    FIXTURE_FILES.map((name) => [name, readFileSync(join(dir, "cfg", name))]),
  );
}

function declinedReplacementEnv(dir) {
  return childEnv(dir, {
    AIAND_API_KEY: undefined,
    AIAND_TEST_FAKE_TTY_STDIN: "1",
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${FAKE_TTY}`].filter(Boolean).join(" "),
  });
}

describe("login no-op JSON", () => {
  test("--json emits pure JSON with profile and AIAND_API_KEY source", async () => {
    const dir = testDir();
    const r = await runCli(["login", "--json"], { env: childEnv(dir) });
    assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.profile, "default");
    assert.equal(parsed.source, "AIAND_API_KEY");
  });

  test("--json honors --profile", async () => {
    const dir = testDir();
    const r = await runCli(["login", "--json", "--profile", "work"], { env: childEnv(dir) });
    assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.profile, "work");
    assert.equal(parsed.source, "AIAND_API_KEY");
  });

  test("declining replacement with --json emits a versioned retained-session report through dist/index.js", async () => {
    const dir = testDir();
    seedPastedSession(dir);
    const before = fixtureSnapshot(dir);

    const r = await runCli(["login", "--json"], {
      env: declinedReplacementEnv(dir),
      input: "n\n",
    });

    assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
    assert.match(r.stderr, /Sign in again and replace it\?/);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.profile, "default");
    assert.equal(parsed.source, "pasted-key");
    assert.doesNotMatch(r.stdout, /Keeping the existing session\./);
    assert.deepEqual(fixtureSnapshot(dir), before);
  });

  test("declining replacement without --json keeps the existing prose and credential", async () => {
    const dir = testDir();
    seedPastedSession(dir);
    const before = fixtureSnapshot(dir);

    const r = await runCli(["login"], {
      env: declinedReplacementEnv(dir),
      input: "n\n",
    });

    assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
    assert.match(r.stderr, /Sign in again and replace it\?/);
    assert.match(r.stdout, /Keeping the existing session\./);
    assert.throws(() => JSON.parse(r.stdout));
    assert.deepEqual(fixtureSnapshot(dir), before);
  });

  test("human path still prints prose, not JSON", async () => {
    const dir = testDir();
    const r = await runCli(["login"], { env: childEnv(dir) });
    assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
    assert.match(r.stdout, /AIAND_API_KEY is set/);
    assert.throws(() => JSON.parse(r.stdout));
  });
});
