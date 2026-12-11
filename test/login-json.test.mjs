import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test, { describe } from "node:test";
import {
  CLOSED_URL,
  cliEnv,
  FAKE_API_KEY,
  runCli,
  withMockGateway,
  withTestEnv,
} from "./helpers.mjs";

const sandbox = withTestEnv("aiand-login-json-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.AIAND_BASE_URL = CLOSED_URL;
  process.env.AIAND_AUTH_URL = CLOSED_URL;
  delete process.env.AIAND_PROFILE;
});

const FAKE_TTY = new URL("./fake-tty.mjs", import.meta.url).href;
const FIXTURE_FILES = ["config.json", "credentials.json", "credentials-plaintext.json"];
const DEVICE_ACCESS_TOKEN = "sk-new-mock-token";
const DEVICE_REFRESH_TOKEN = "rt-new-mock-token";

function childEnv(dir, extra = {}) {
  return cliEnv({
    AIAND_HOME: join(dir, "home"),
    AIAND_CONFIG_DIR: join(dir, "cfg"),
    HOME: join(dir, "user-home"),
    USERPROFILE: join(dir, "user-home"),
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

function pastedKeyEnv(dir, url) {
  return childEnv(dir, {
    AIAND_API_KEY: undefined,
    AIAND_BASE_URL: url,
    AIAND_AUTH_URL: url,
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

describe("login browser/device JSON", () => {
  test("non-interactive device --json emits a versioned sign-in report through dist/index.js", async () => {
    await withMockGateway(async ({ url }) => {
      const dir = testDir();
      const result = await runCli(["login", "--json"], {
        env: childEnv(dir, {
          AIAND_API_KEY: undefined,
          AIAND_BASE_URL: url,
          AIAND_AUTH_URL: url,
        }),
      });

      assert.equal(result.code, 0, `exit ${result.code}: ${result.stderr}`);
      const output = JSON.parse(result.stdout);
      assert.equal(output.version, 1);
      assert.equal(output.profile, "default");
      assert.equal(output.user.id, "u1");
      assert.equal(output.user.email, "happy@example.com");
      assert.equal(output.org.id, "org_1");
      assert.equal(output.org.name, "Happy Org");
      assert.equal(output.key, "sk-new-...oken");
      assert.equal(
        Object.hasOwn(output, "source"),
        false,
        "the fresh sign-in report has no source",
      );
      assert.equal(result.stdout.includes(DEVICE_ACCESS_TOKEN), false, "stdout masks the key");
      assert.equal(
        result.stderr.includes(DEVICE_ACCESS_TOKEN),
        false,
        "stderr never exposes the key",
      );
      assert.doesNotMatch(result.stdout, /Your code|Approve at/);
      assert.match(result.stderr, /Your code\s+BCDF-GHJK/);
      assert.match(result.stderr, /Approve at\s+.*\/auth\/device\?user_code=BCDF-GHJK/);

      const metadata = JSON.parse(readFileSync(join(dir, "cfg", "credentials.json"), "utf8"));
      assert.equal(metadata.default.origin, "device");
      assert.equal(metadata.default.storage, "plaintext");
      assert.equal(metadata.default.user.id, "u1");
      assert.equal(metadata.default.org.id, "org_1");
      const plaintext = JSON.parse(
        readFileSync(join(dir, "cfg", "credentials-plaintext.json"), "utf8"),
      );
      const stored = JSON.parse(plaintext.default);
      assert.equal(stored.access_token, DEVICE_ACCESS_TOKEN);
      assert.equal(stored.refresh_token, DEVICE_REFRESH_TOKEN);
    });
  });
});

describe("login pasted-key output", () => {
  test("--with-token --json emits a versioned pasted-key report through dist/index.js", async () => {
    await withMockGateway(async ({ url }) => {
      const dir = testDir();
      const result = await runCli(["login", "--with-token", "--json"], {
        env: pastedKeyEnv(dir, url),
        input: `${FAKE_API_KEY}\n`,
      });

      assert.equal(result.code, 0, `exit ${result.code}: ${result.stderr}`);
      const output = JSON.parse(result.stdout);
      assert.equal(output.version, 1);
      assert.equal(output.profile, "default");
      assert.equal(output.source, "pasted-key");
      assert.equal(output.storage, "plaintext");

      const metadata = JSON.parse(readFileSync(join(dir, "cfg", "credentials.json"), "utf8"));
      assert.equal(metadata.default.origin, "paste");
      assert.equal(metadata.default.storage, "plaintext");
      const plaintext = JSON.parse(
        readFileSync(join(dir, "cfg", "credentials-plaintext.json"), "utf8"),
      );
      assert.equal(JSON.parse(plaintext.default).access_token, FAKE_API_KEY);
      assert.equal(result.stdout.includes(FAKE_API_KEY), false, "stdout does not expose the key");
      assert.equal(result.stderr.includes(FAKE_API_KEY), false, "stderr does not expose the key");
    });
  });

  test("--with-token --json escapes terminal controls in the profile name", async () => {
    await withMockGateway(async ({ url }) => {
      const dir = testDir();
      const profile = "x\u009b[2J\u007f‮ \u{E0000}y";
      const result = await runCli(["login", "--with-token", "--json", "--profile", profile], {
        env: pastedKeyEnv(dir, url),
        input: `${FAKE_API_KEY}\n`,
      });

      assert.equal(result.code, 0, `exit ${result.code}: ${result.stderr}`);
      for (const character of ["\u009b", "\u007f", "‮", " ", "\u{E0000}"]) {
        assert.equal(
          result.stdout.includes(character),
          false,
          `stdout carries raw ${JSON.stringify(character)}`,
        );
      }
      const output = JSON.parse(result.stdout);
      assert.equal(output.version, 1);
      assert.equal(output.profile, profile);
    });
  });

  test("--with-token without --json keeps the signed-in prose through dist/index.js", async () => {
    await withMockGateway(async ({ url }) => {
      const dir = testDir();
      const result = await runCli(["login", "--with-token"], {
        env: pastedKeyEnv(dir, url),
        input: `${FAKE_API_KEY}\n`,
      });

      assert.equal(result.code, 0, `exit ${result.code}: ${result.stderr}`);
      assert.match(result.stdout, /Signed in with a pasted key\./);
      assert.throws(() => JSON.parse(result.stdout));
    });
  });
});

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

  test("login replacement: full-width IME yes proceeds like ASCII yes through dist/index.js", async () => {
    await withMockGateway(async ({ url }) => {
      const outcomes = [];
      for (const answer of ["yes", "ｙｅｓ"]) {
        const dir = testDir();
        seedPastedSession(dir);

        const r = await runCli(["login", "--json"], {
          env: {
            ...declinedReplacementEnv(dir),
            AIAND_BASE_URL: url,
            AIAND_AUTH_URL: url,
            SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 2",
          },
          input: `${answer}\n`,
        });

        assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
        assert.match(r.stderr, /Sign in again and replace it\?/);
        assert.match(r.stderr, /SSH session detected — signing in with a device code\./);
        assert.match(r.stderr, /Your code\s+BCDF-GHJK/);
        const report = JSON.parse(r.stdout);
        assert.deepEqual(report, {
          profile: "default",
          user: { id: "u1", email: "happy@example.com" },
          org: { id: "org_1", name: "Happy Org" },
          key: "sk-new-...oken",
          version: 1,
        });
        assert.equal(r.stdout.includes(DEVICE_ACCESS_TOKEN), false);
        assert.equal(r.stderr.includes(DEVICE_ACCESS_TOKEN), false);

        const metadata = JSON.parse(readFileSync(join(dir, "cfg", "credentials.json"), "utf8"));
        const plaintext = JSON.parse(
          readFileSync(join(dir, "cfg", "credentials-plaintext.json"), "utf8"),
        );
        const stored = JSON.parse(plaintext.default);
        assert.equal(metadata.default.origin, "device");
        assert.equal(metadata.default.storage, "plaintext");
        assert.equal(stored.access_token, DEVICE_ACCESS_TOKEN);
        assert.equal(stored.refresh_token, DEVICE_REFRESH_TOKEN);
        outcomes.push({
          report,
          credential: {
            origin: metadata.default.origin,
            storage: metadata.default.storage,
            user: metadata.default.user,
            org: metadata.default.org,
            access_token: stored.access_token,
            refresh_token: stored.refresh_token,
          },
        });
      }
      assert.deepEqual(outcomes[1], outcomes[0]);
    });
  });

  test("human path still prints prose, not JSON", async () => {
    const dir = testDir();
    const r = await runCli(["login"], { env: childEnv(dir) });
    assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
    assert.match(r.stdout, /AIAND_API_KEY is set/);
    assert.throws(() => JSON.parse(r.stdout));
  });
});

describe("login device JSON", () => {
  test("device sign-in emits terminal-safe JSON with a numeric polling interval", async () => {
    const dir = testDir();
    const orgName = "Example\u009b\u202e Org";
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://fixture").pathname;
      let body;
      if (path === "/auth/device/code") {
        body = {
          device_code: "device-code",
          user_code: "USER-CODE",
          verification_uri: "/activate",
          verification_uri_complete: "",
          expires_in: 600,
          interval: 0,
        };
      } else if (path === "/auth/device/token") {
        body = {
          access_token: "sk-device-fixture",
          refresh_token: "rt-device-fixture",
          token_type: "Bearer",
          expires_in: 30 * 24 * 3600,
          org: { id: "org-1", name: orgName },
        };
      } else if (path === "/api/user") {
        body = { id: "u1", email: "device@example.com" };
      } else if (path === "/api/orgs") {
        body = [];
      } else {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
    server.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      const env = childEnv(dir, {
        AIAND_API_KEY: undefined,
        AIAND_BASE_URL: origin,
        AIAND_AUTH_URL: origin,
      });
      const r = await runCli(["login", "--json"], { env });
      assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.profile, "default");
      assert.equal(parsed.user.email, "device@example.com");
      assert.equal(parsed.org.name, orgName);
      assert.equal(r.stdout.includes("\u009b"), false);
      assert.equal(r.stdout.includes("\u202e"), false);
      assert.ok(r.stdout.includes("\\u009b"));
      assert.ok(r.stdout.includes("\\u202e"));
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("device sign-in reports an invalid response for an unsupported login URL", async () => {
    const dir = testDir();
    let tokenRequests = 0;
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://fixture").pathname;
      if (path === "/auth/device/token") tokenRequests++;
      const deviceCode = path === "/auth/device/code";
      res.writeHead(deviceCode ? 200 : 404, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          deviceCode
            ? {
                device_code: "device-code",
                user_code: "USER-CODE",
                verification_uri: "javascript:alert(1)",
                verification_uri_complete: "",
                expires_in: 600,
                interval: 0,
              }
            : { error: "not found" },
        ),
      );
    });
    server.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      const env = childEnv(dir, {
        AIAND_API_KEY: undefined,
        AIAND_BASE_URL: origin,
        AIAND_AUTH_URL: origin,
      });
      const r = await runCli(["login", "--json"], { env });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /invalid device-code response/);
      assert.equal(tokenRequests, 0);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
