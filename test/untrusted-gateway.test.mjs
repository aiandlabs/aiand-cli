import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import test, { describe } from "node:test";
import {
  cliEnv,
  FAKE_API_KEY,
  hermeticPath,
  runCli,
  startMockGateway,
  withMockGateway,
  withTestEnv,
} from "./helpers.mjs";
import { makeSelfSignedLeaf, needsOpenssl } from "./pki.mjs";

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

async function withRedirectPair(fn, { targetHost = "127.0.0.1" } = {}) {
  const dir = mkdtempSync(join(sandbox.dir, "case-"));
  const targetLog = join(dir, "target-requests.jsonl");
  const target = await startMockGateway({
    args: ["--host", targetHost, "--log", targetLog, "--label", "target"],
  });
  let redirector;
  try {
    assert.equal(
      new URL(target.url).hostname,
      targetHost,
      "the target URL matches its listener host",
    );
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

function filesBelow(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...filesBelow(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

function assertNoCredentialArtifacts(dir, label) {
  const forbiddenNames = new Set(["config.json", "credentials.json", "credentials-plaintext.json"]);
  for (const file of filesBelow(dir)) {
    const name = basename(file);
    assert.equal(forbiddenNames.has(name), false, `${label}: ${name} must not be created`);
    assert.equal(
      readFileSync(file, "utf8").includes(FAKE_API_KEY),
      false,
      `${label}: the complete fake key must not be written to ${name}`,
    );
  }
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

describe("credential-bearing run/status requests never follow redirects to another host", () => {
  const commands = [
    { name: "run", args: ["run", "--no-stream", "-m", "openai/gpt-5", "hi"] },
    { name: "status", args: ["status", "--json"] },
  ];

  for (const status of [301, 302, 307, 308]) {
    for (const command of commands) {
      test(`aiand ${command.name} refuses HTTP ${status} without forwarding its key`, async () => {
        await withRedirectPair(
          async ({ dir, targetLog, redirectUrl }) => {
            const baseUrl = `${redirectUrl}/stub/redirect-${status}`;
            const result = await runCli(command.args, {
              env: childEnv(dir, baseUrl, {
                AIAND_API_KEY: FAKE_API_KEY,
                AIAND_ALLOW_KEY_TO: new URL(baseUrl).origin,
              }),
            });
            const label = `${command.name} HTTP ${status}`;

            assertRefusal(result, status, targetLog);
            assertNoCredentialArtifacts(dir, label);
          },
          { targetHost: "localhost" },
        );
      });
    }
  }
});

const JSON_FAILURE_SCENARIOS = [
  "json-oversized",
  "json-clean-truncated",
  "json-transport-truncated",
];
const JSON_FAILURE_MARKER = "fixture-body-must-not-leak";

async function runJsonScenario(scenario, args, tag, { withKey = false } = {}) {
  const dir = mkdtempSync(join(sandbox.dir, `${tag}-`));
  let outcome;
  await withMockGateway(async ({ url }) => {
    const baseUrl = scenario === "happy" ? url : `${url}/stub/${scenario}`;
    const result = await runCli(args, {
      env: childEnv(
        dir,
        baseUrl,
        withKey ? { AIAND_API_KEY: FAKE_API_KEY, AIAND_ALLOW_KEY_TO: new URL(baseUrl).origin } : {},
      ),
      stdin: "ignore",
    });
    outcome = { dir, result };
  });
  return outcome;
}

function assertNoFakeKey(result, label) {
  for (const stream of ["stdout", "stderr"]) {
    assert.equal(
      result[stream].includes(FAKE_API_KEY),
      false,
      `${label}: the complete fake key must not be printed to ${stream}`,
    );
  }
}

function assertNeutralBadGateway(result, label) {
  assertNoFakeKey(result, label);
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.code, 1, `${label}: expected exit 1, got ${result.code}: ${output}`);
  assert.equal(result.stdout, "", `${label}: no answer or JSON document may reach stdout`);
  assert.match(result.stderr, /HTTP 502: The gateway returned a response that is not valid JSON/);
  assert.match(
    result.stderr,
    /The gateway may be down, or a middlebox may be intercepting requests/,
  );
  assert.doesNotMatch(
    output,
    /Unexpected error:|SyntaxError|TypeError|AbortError|fetch failed|other side closed|terminated/i,
    `${label}: a raw parse or body-read exception escaped`,
  );
  assert.equal(output.includes(JSON_FAILURE_MARKER), false, `${label}: response contents leaked`);
}

describe("bounded successful JSON gateway bodies", () => {
  test("models bounds oversized and truncated JSON without leaving a partial cache", async () => {
    for (const scenario of JSON_FAILURE_SCENARIOS) {
      const models = await runJsonScenario(scenario, ["models", "--json"], `${scenario}-models`);
      const modelsLabel = `${scenario} models`;
      assertNeutralBadGateway(models.result, modelsLabel);
      for (const name of ["model-catalog.json", "model-catalog-scoped.json"]) {
        assert.equal(
          existsSync(join(models.dir, "config", name)),
          false,
          `${modelsLabel}: ${name} must not be left behind`,
        );
      }

      const run = await runJsonScenario(
        scenario,
        ["run", "--no-stream", "hi"],
        `${scenario}-default-run`,
        { withKey: true },
      );
      const runLabel = `${scenario} default-model run`;
      assertNeutralBadGateway(run.result, runLabel);
      for (const name of ["model-catalog.json", "model-catalog-scoped.json"]) {
        assert.equal(
          existsSync(join(run.dir, "config", name)),
          false,
          `${runLabel}: ${name} must not be left behind`,
        );
      }
    }
  });

  test("run --no-stream rejects oversized completion JSON", async () => {
    const { result } = await runJsonScenario(
      "json-oversized",
      ["run", "--no-stream", "-m", "openai/gpt-5", "hi"],
      "json-oversized-completion",
      { withKey: true },
    );
    assertNeutralBadGateway(result, "json-oversized completion");
  });

  test("run rejects truncated JSON and an incomplete SSE body", async () => {
    for (const scenario of [
      "json-clean-truncated",
      "json-transport-truncated",
      "sse-clean-truncated",
      "sse-transport-truncated",
    ]) {
      const streaming = scenario.startsWith("sse-");
      const { result } = await runJsonScenario(
        scenario,
        ["run", streaming ? "--json" : "--no-stream", "-m", "openai/gpt-5", "hi"],
        `${scenario}-completion`,
        { withKey: true },
      );
      assertNeutralBadGateway(result, `${scenario} completion`);
    }
  });

  test("valid SSE still completes and ignores an isolated malformed frame", async () => {
    const { result } = await runJsonScenario(
      "sse-valid",
      ["run", "--json", "-m", "openai/gpt-5", "hi"],
      "sse-valid-completion",
      { withKey: true },
    );
    assertNoFakeKey(result, "valid SSE");
    assert.equal(result.code, 0, result.stderr);
    const completion = JSON.parse(result.stdout);
    assert.equal(completion.choices[0].message.content, "Valid streamed answer");
    assert.equal(completion.choices[0].finish_reason, "stop");
  });

  test("valid JSON still lists models and completes non-streaming run", async () => {
    const models = await runJsonScenario("happy", ["models", "--json"], "valid-models");
    assertNoFakeKey(models.result, "valid models");
    assert.equal(models.result.code, 0, models.result.stderr);
    const catalog = JSON.parse(models.result.stdout);
    assert.deepEqual(
      catalog.models.map((model) => model.id),
      ["deepseek-ai/deepseek-v4-flash", "meta/muse-spark-open", "openai/gpt-5", "zai-org/glm-5.3"],
    );

    const run = await runJsonScenario("happy", ["run", "--no-stream", "hi"], "valid-default-run", {
      withKey: true,
    });
    assertNoFakeKey(run.result, "valid run");
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.equal(run.result.stdout, "echo:meta/muse-spark-open\n");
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

test("signed-out aiand models follows a cross-host public-catalog redirect", async () => {
  await withRedirectPair(
    async ({ dir, targetLog, redirectUrl }) => {
      const baseUrl = `${redirectUrl}/stub/redirect-302`;
      const result = await runCli(["models", "--json"], {
        env: childEnv(dir, baseUrl),
      });

      assert.equal(result.code, 0, result.stderr);
      const output = JSON.parse(result.stdout);
      assert.equal(output.version, 1);
      assert.deepEqual(
        output.models.map((model) => model.id),
        [
          "deepseek-ai/deepseek-v4-flash",
          "meta/muse-spark-open",
          "openai/gpt-5",
          "zai-org/glm-5.3",
        ],
      );
      const requests = targetRequests(targetLog);
      assert.equal(requests.length, 1, "the target received only the redirected catalog request");
      assert.equal(requests[0].method, "GET");
      assert.equal(requests[0].path, "/v1/models");
      assert.equal(requests[0].auth, "", "the public request had no authorization value");
    },
    { targetHost: "localhost" },
  );
});

test("self-signed TLS is refused until its CA is configured", needsOpenssl, async () => {
  const fixtureDir = mkdtempSync(join(sandbox.dir, "self-signed-pki-"));
  const dir = mkdtempSync(join(sandbox.dir, "self-signed-cli-"));
  const pki = makeSelfSignedLeaf(fixtureDir);
  const targetLog = join(fixtureDir, "target-requests.jsonl");
  const gateway = await startMockGateway({
    args: ["--cert", pki.certFile, "--key", pki.keyFile, "--log", targetLog],
  });
  const noAmbientTrust = {
    NODE_EXTRA_CA_CERTS: undefined,
    NODE_USE_SYSTEM_CA: undefined,
    SSL_CERT_FILE: undefined,
    SSL_CERT_DIR: undefined,
    AIAND_TEST_SYSTEM_STORE: undefined,
  };

  try {
    const refused = await runCli(["models", "--json"], {
      env: childEnv(dir, gateway.url, noAmbientTrust),
    });
    const refusalOutput = `${refused.stdout}${refused.stderr}`;
    assert.notEqual(refused.code, 0, "the self-signed certificate must be refused");
    assert.match(refusalOutput, /certificate is not trusted on this computer/);
    assert.equal(
      refusalOutput.includes(FAKE_API_KEY),
      false,
      "the complete fake key must not be printed",
    );
    assert.deepEqual(
      targetRequests(targetLog),
      [],
      "TLS refusal happened before the HTTPS request",
    );
    assert.deepEqual(
      readdirSync(dir),
      [],
      "the refusal created no credential, config, marker, lock, or catalog-cache files",
    );

    const trusted = await runCli(["models", "--json"], {
      env: childEnv(dir, gateway.url, {
        ...noAmbientTrust,
        NODE_EXTRA_CA_CERTS: pki.caFile,
      }),
    });
    assert.equal(trusted.code, 0, trusted.stderr);
    const output = JSON.parse(trusted.stdout);
    assert.equal(output.version, 1);
    assert.deepEqual(
      output.models.map((model) => model.id),
      ["deepseek-ai/deepseek-v4-flash", "meta/muse-spark-open", "openai/gpt-5", "zai-org/glm-5.3"],
    );
    const requests = targetRequests(targetLog);
    assert.equal(requests.length, 1, "the trusted request reached the gateway exactly once");
    assert.equal(requests[0].method, "GET");
    assert.equal(requests[0].path, "/v1/models");
    assert.equal(requests[0].auth, "", "the public request had no authorization value");
  } finally {
    await gateway.stop();
  }
});
