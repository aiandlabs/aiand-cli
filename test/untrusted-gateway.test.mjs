import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";
import {
  cliEnv,
  FAKE_API_KEY,
  hermeticPath,
  runCli,
  startMockGateway,
  withTestEnv,
} from "./helpers.mjs";

// Credential-bearing redirects must stop at the redirecting gateway. Each case
// uses two separate mock processes and a fresh home, with only loopback URLs.

const sandbox = withTestEnv("aiand-untrusted-gateway-", () => {});
const FAKE_TTY = new URL("./fake-tty.mjs", import.meta.url).href;

function childEnv(dir, baseUrl, extra = {}) {
  const home = join(dir, "home");
  return cliEnv({
    AIAND_HOME: join(dir, "aiand-home"),
    AIAND_CONFIG_DIR: join(dir, "config"),
    HOME: home,
    USERPROFILE: home,
    AIAND_API_KEY: undefined,
    AIAND_ALLOW_KEY_TO: undefined,
    AIAND_AUTH_URL: baseUrl,
    AIAND_BASE_URL: baseUrl,
    AIAND_PROFILE: undefined,
    AIAND_KEY_STORAGE: "plaintext",
    AIAND_TEST_ALLOW_NETWORK: undefined,
    PATH: hermeticPath(),
    NO_COLOR: "1",
    NO_UPDATE_CHECK: "1",
    CI: "1",
    ...extra,
  });
}

async function withRedirectPair(fn) {
  const dir = mkdtempSync(join(sandbox.dir, "case-"));
  const targetLog = join(dir, "target-requests.jsonl");
  const target = await startMockGateway({
    args: ["--log", targetLog, "--label", "target"],
  });
  let redirector;
  try {
    redirector = await startMockGateway({
      args: ["--label", "redirector", "--redirect-to", target.url],
    });
    await fn({ dir, targetLog, redirectUrl: redirector.url });
  } finally {
    try {
      await redirector?.stop();
    } finally {
      await target.stop();
    }
  }
}

function targetRequests(targetLog) {
  if (!existsSync(targetLog)) return [];
  const raw = readFileSync(targetLog, "utf8").trim();
  return raw ? raw.split("\n").map((line) => JSON.parse(line)) : [];
}

function assertRefusal(result, status, targetLog) {
  const output = `${result.stdout}${result.stderr}`;
  assert.notEqual(result.code, 0, "the credential-bearing command must fail");
  assert.match(output, new RegExp(`HTTP ${status}\\b`));
  assert.match(output, /refusing to resend credentials/);
  assert.equal(output.includes(FAKE_API_KEY), false, "the complete fake key must not be printed");
  assert.deepEqual(targetRequests(targetLog), [], "the redirect target received a request");
}

describe("credential-bearing gateway redirects", () => {
  for (const status of [301, 302, 307, 308]) {
    test(`aiand models refuses HTTP ${status} without forwarding its key`, async () => {
      await withRedirectPair(async ({ dir, targetLog, redirectUrl }) => {
        const baseUrl = `${redirectUrl}/stub/redirect-${status}`;
        const result = await runCli(["models", "--json"], {
          env: childEnv(dir, baseUrl, {
            AIAND_API_KEY: FAKE_API_KEY,
            AIAND_ALLOW_KEY_TO: new URL(baseUrl).origin,
          }),
        });

        assertRefusal(result, status, targetLog);
      });
    });
  }

  test("aiand login --paste refuses a redirect without storing or forwarding the pasted key", async () => {
    await withRedirectPair(async ({ dir, targetLog, redirectUrl }) => {
      const baseUrl = `${redirectUrl}/stub/redirect-307`;
      const result = await runCli(["login", "--paste"], {
        env: childEnv(dir, baseUrl, {
          AIAND_TEST_FAKE_TTY_STDIN: "1",
          NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${FAKE_TTY}`]
            .filter(Boolean)
            .join(" "),
        }),
        input: `${FAKE_API_KEY}\r`,
      });

      assertRefusal(result, 307, targetLog);
      assert.match(result.stderr, /\*+/, "the real paste prompt masks the key");
      const configDir = join(dir, "config");
      for (const name of ["credentials.json", "credentials-plaintext.json"]) {
        assert.equal(existsSync(join(configDir, name)), false, `${name} must not be created`);
      }
    });
  });
});

test("signed-out aiand models still follows a public-catalog redirect", async () => {
  await withRedirectPair(async ({ dir, targetLog, redirectUrl }) => {
    const baseUrl = `${redirectUrl}/stub/redirect-302`;
    const result = await runCli(["models", "--json"], {
      env: childEnv(dir, baseUrl),
    });

    assert.equal(result.code, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.version, 1);
    assert.deepEqual(
      output.models.map((model) => model.id),
      ["deepseek-ai/deepseek-v4-flash", "meta/muse-spark-open", "openai/gpt-5", "zai-org/glm-5.3"],
    );
    const requests = targetRequests(targetLog);
    const catalogRequests = requests.filter((request) => request.path === "/v1/models");
    assert.equal(catalogRequests.length, 1, "the target received the redirected catalog request");
    assert.equal(catalogRequests[0].method, "GET");
    assert.equal(catalogRequests[0].auth, "", "the public request had no authorization value");
  });
});
