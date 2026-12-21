import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { describe } from "node:test";
import {
  cliEnv,
  FAKE_API_KEY,
  hermeticPath,
  plantStub,
  plantWindowsTools,
  runCli,
  startMockGateway,
  systemRootEnv,
  withMockGateway,
  withTestEnv,
} from "./helpers.mjs";
import { makeSelfSignedLeaf, needsOpenssl } from "./pki.mjs";

const { AGENTS } = await import("../dist/agents/registry.js");

// Credential-bearing redirects must stop at the redirecting gateway. Each case
// uses two separate mock processes and a fresh home, with only loopback URLs.

const sandbox = withTestEnv("aiand-untrusted-gateway-", () => {});
const FAKE_TTY = new URL("./fake-tty.mjs", import.meta.url).href;
const REDIRECT_USERNAME = "redirect-user";
const REDIRECT_PASSWORD = "sk-test-redirect-location-password";
const REDIRECT_USERINFO = `${REDIRECT_USERNAME}:${REDIRECT_PASSWORD}`;
const REDIRECT_SECRETS = [FAKE_API_KEY, REDIRECT_USERINFO, REDIRECT_USERNAME, REDIRECT_PASSWORD];
const DEVICE_CANARY = "sk-test-device-error-body-canary";
const DEVICE_SECRETS = [FAKE_API_KEY, DEVICE_CANARY, "sk-new-mock-token", "rt-new-mock-token"];

function childEnv(dir, baseUrl, extra = {}) {
  const home = join(dir, "home");
  return cliEnv({
    AIAND_HOME: join(dir, "aiand-home"),
    AIAND_CONFIG_DIR: join(dir, "config"),
    HOME: home,
    USERPROFILE: home,
    AIAND_API_KEY: undefined,
    AIAND_ALLOW_KEY_TO: undefined,
    AIAND_AGENT_SESSION: undefined,
    CLAUDECODE: undefined,
    OPENCODE: undefined,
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

async function withRedirectPair(fn, { targetHost = "127.0.0.1", targetUserinfo = "" } = {}) {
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
    const redirectTarget = targetUserinfo
      ? target.url.replace("://", `://${targetUserinfo}@`)
      : target.url;
    redirector = await startMockGateway({
      args: ["--label", "redirector", "--redirect-to", redirectTarget],
    });
    await fn({ dir, targetLog, redirectUrl: redirector.url });
    return target.url;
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

function assertRefusal(result, status, targetLog, secrets = [FAKE_API_KEY]) {
  const output = `${result.stdout}${result.stderr}`;
  assert.notEqual(result.code, 0, "the credential-bearing command must fail");
  assert.match(output, new RegExp(`HTTP ${status}\\b`));
  assert.match(output, /refusing to resend credentials/);
  for (const secret of secrets) {
    assert.equal(
      output.includes(secret),
      false,
      "a complete credential canary must not be printed",
    );
  }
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

function assertNoCredentialArtifacts(dir, label, secrets = [FAKE_API_KEY]) {
  const forbiddenNames = new Set(["config.json", "credentials.json", "credentials-plaintext.json"]);
  for (const file of filesBelow(dir)) {
    const name = basename(file);
    assert.equal(forbiddenNames.has(name), false, `${label}: ${name} must not be created`);
    const contents = readFileSync(file, "utf8");
    for (const secret of secrets) {
      assert.equal(
        contents.includes(secret),
        false,
        `${label}: a complete credential canary must not be written to ${name}`,
      );
    }
  }
}

function assertDeviceSecretsNotPrinted(result, label) {
  for (const stream of ["stdout", "stderr"]) {
    for (const secret of DEVICE_SECRETS) {
      assert.equal(
        result[stream].includes(secret),
        false,
        `${label}: a complete device credential must not be printed to ${stream}`,
      );
    }
  }
}

describe("redirects to HTTP and userinfo URLs disclose no credential at the target", () => {
  for (const status of [301, 302, 307, 308]) {
    for (const targetUserinfo of ["", REDIRECT_USERINFO]) {
      const locationDescription = targetUserinfo ? " with userinfo in Location" : "";
      const label = `HTTP ${status}${targetUserinfo ? " userinfo" : ""}`;

      test(`aiand models refuses HTTP ${status}${locationDescription} without forwarding its key`, async () => {
        const targetUrl = await withRedirectPair(
          async ({ dir, targetLog, redirectUrl }) => {
            const baseUrl = `${redirectUrl}/stub/redirect-${status}`;
            const result = await runCli(["models", "--json"], {
              env: childEnv(dir, baseUrl, {
                AIAND_API_KEY: FAKE_API_KEY,
                AIAND_ALLOW_KEY_TO: new URL(baseUrl).origin,
              }),
            });

            assertRefusal(result, status, targetLog, REDIRECT_SECRETS);
            assertNoCredentialArtifacts(dir, `models ${label}`, REDIRECT_SECRETS);
          },
          { targetUserinfo },
        );
        if (targetUserinfo) {
          assert.equal(new URL(targetUrl).username, "", "the target URL has no username");
          assert.equal(new URL(targetUrl).password, "", "the target URL has no password");
        }
      });

      test(`aiand login --paste refuses HTTP ${status}${locationDescription} without storing or forwarding the pasted key`, async () => {
        await withRedirectPair(
          async ({ dir, targetLog, redirectUrl }) => {
            const baseUrl = `${redirectUrl}/stub/redirect-${status}`;
            const result = await runCli(["login", "--paste"], {
              env: childEnv(dir, baseUrl, {
                AIAND_TEST_FAKE_TTY_STDIN: "1",
                NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${FAKE_TTY}`]
                  .filter(Boolean)
                  .join(" "),
              }),
              input: `${FAKE_API_KEY}\r`,
            });

            assertRefusal(result, status, targetLog, REDIRECT_SECRETS);
            assertNoCredentialArtifacts(dir, `login --paste ${label}`, REDIRECT_SECRETS);
            assert.match(result.stderr, /\*+/, "the real paste prompt masks the key");
            const configDir = join(dir, "config");
            for (const name of ["config.json", "credentials.json", "credentials-plaintext.json"]) {
              assert.equal(existsSync(join(configDir, name)), false, `${name} must not be created`);
            }
          },
          { targetUserinfo },
        );
      });
    }
  }
});

describe("credential-bearing run/status/on/device requests never follow redirects to another host", () => {
  const commands = [
    { name: "run", args: ["run", "--no-stream", "-m", "openai/gpt-5", "hi"] },
    { name: "status", args: ["status", "--json"] },
  ];
  const persistentAgents = AGENTS.filter((adapter) => adapter.launcherOnly !== true);
  assert.ok(persistentAgents.length > 0, "the registry supplied persistent adapters");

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

    for (const adapter of persistentAgents) {
      test(`aiand ${adapter.id} on refuses HTTP ${status} without forwarding its key`, async () => {
        await withRedirectPair(
          async ({ dir, targetLog, redirectUrl }) => {
            const binDir = join(dir, "bin");
            const work = join(dir, "work");
            mkdirSync(work, { recursive: true });
            if (adapter.id === "copilot-app") {
              createAppDb(join(dir, "copilot-home", "data.db"));
            } else {
              plantStub(binDir, adapter.bin);
            }
            const baseUrl = `${redirectUrl}/stub/redirect-${status}`;
            const result = await runCli([adapter.id, "on", "--json"], {
              env: childEnv(dir, baseUrl, {
                AIAND_API_KEY: FAKE_API_KEY,
                AIAND_ALLOW_KEY_TO: new URL(baseUrl).origin,
                ...isolatedAgentEnv(dir, binDir),
              }),
              cwd: work,
            });
            const label = `${adapter.id} on HTTP ${status}`;

            assertRefusal(result, status, targetLog);
            assertNoCredentialArtifacts(dir, label);
          },
          { targetHost: "localhost" },
        );
      });
    }

    test(`aiand login --json device-code start refuses HTTP ${status}`, async () => {
      await withRedirectPair(
        async ({ dir, targetLog, redirectUrl }) => {
          const baseUrl = `${redirectUrl}/stub/redirect-${status}`;
          const result = await runCli(["login", "--json"], {
            env: childEnv(dir, baseUrl),
            stdin: "ignore",
          });
          const label = `device-code start HTTP ${status}`;

          assertRefusal(result, status, targetLog);
          assertDeviceSecretsNotPrinted(result, label);
          assertNoCredentialArtifacts(dir, label, DEVICE_SECRETS);
        },
        { targetHost: "localhost" },
      );
    });

    test(`aiand login --json device-token polling refuses HTTP ${status}`, async () => {
      await withRedirectPair(
        async ({ dir, targetLog, redirectUrl }) => {
          const baseUrl = `${redirectUrl}/stub/redirect-token-${status}`;
          const result = await runCli(["login", "--json"], {
            env: childEnv(dir, baseUrl),
            stdin: "ignore",
          });
          const label = `device-token polling HTTP ${status}`;

          assert.match(
            result.stderr,
            /Your code\s+BCDF-GHJK/,
            `${label}: the device-code stage completed before polling`,
          );
          assertRefusal(result, status, targetLog);
          assertDeviceSecretsNotPrinted(result, label);
          assertNoCredentialArtifacts(dir, label, DEVICE_SECRETS);
        },
        { targetHost: "localhost" },
      );
    });
  }
});

const JSON_FAILURE_SCENARIOS = [
  "json-oversized",
  "json-clean-truncated",
  "json-transport-truncated",
];
const JSON_FAILURE_MARKER = "fixture-body-must-not-leak";

async function runJsonScenario(
  scenario,
  args,
  tag,
  { withKey = false, timeoutMs, gatewayUrl, input } = {},
) {
  const dir = mkdtempSync(join(sandbox.dir, `${tag}-`));
  const execute = async (url) => {
    const baseUrl = scenario === "happy" ? url : `${url}/stub/${scenario}`;
    const result = await runCli(args, {
      env: childEnv(
        dir,
        baseUrl,
        withKey ? { AIAND_API_KEY: FAKE_API_KEY, AIAND_ALLOW_KEY_TO: new URL(baseUrl).origin } : {},
      ),
      input,
      stdin: input === undefined ? "ignore" : "pipe",
      timeoutMs,
    });
    return { dir, result };
  };
  if (gatewayUrl !== undefined) return execute(gatewayUrl);
  let outcome;
  await withMockGateway(async ({ url }) => {
    outcome = await execute(url);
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
    /Unexpected error:|SyntaxError|TypeError|TimeoutError|AbortError|fetch failed|other side closed|terminated/i,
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

  test("pasted and device login reject invalid JSON without storing credentials", async () => {
    for (const scenario of ["json-clean-truncated", "json-transport-truncated"]) {
      const pastedLabel = `${scenario} login --with-token`;
      const pasted = await runJsonScenario(
        scenario,
        ["login", "--with-token"],
        `${scenario}-login-with-token`,
        { input: `${FAKE_API_KEY}\n`, timeoutMs: 45_000 },
      );
      assertNeutralBadGateway(pasted.result, pastedLabel);
      assert.deepEqual(
        readdirSync(pasted.dir),
        [],
        `${pastedLabel}: failed sign-in created files in the fresh CLI-owned tree`,
      );

      const deviceLabel = `${scenario} device login --json`;
      const device = await runJsonScenario(
        scenario,
        ["login", "--json"],
        `${scenario}-device-login`,
        { timeoutMs: 45_000 },
      );
      assertNeutralBadGateway(device.result, deviceLabel);
      assert.deepEqual(
        readdirSync(device.dir),
        [],
        `${deviceLabel}: failed sign-in created files in the fresh CLI-owned tree`,
      );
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

  test("slow JSON and SSE replies terminate within the test deadline", async () => {
    await withMockGateway(async ({ url }) => {
      const common = { gatewayUrl: url, timeoutMs: 45_000 };
      const [models, nonStreaming, streaming, status] = await Promise.all([
        runJsonScenario("json-stalled", ["models", "--json"], "json-stalled-models", common),
        runJsonScenario(
          "json-stalled",
          ["run", "--no-stream", "-m", "openai/gpt-5", "hi"],
          "json-stalled-completion",
          { ...common, withKey: true },
        ),
        runJsonScenario(
          "sse-stalled",
          ["run", "--json", "-m", "openai/gpt-5", "hi"],
          "sse-stalled-completion",
          { ...common, withKey: true },
        ),
        runJsonScenario("json-stalled", ["status", "--json"], "json-stalled-status", {
          ...common,
          withKey: true,
        }),
      ]);

      for (const [outcome, label] of [
        [models, "stalled JSON models"],
        [nonStreaming, "stalled JSON completion"],
        [streaming, "stalled SSE completion"],
      ]) {
        assertNeutralBadGateway(outcome.result, label);
      }
      for (const name of ["model-catalog.json", "model-catalog-scoped.json"]) {
        assert.equal(
          existsSync(join(models.dir, "config", name)),
          false,
          `stalled JSON models: ${name} must not be left behind`,
        );
      }

      assertNoFakeKey(status.result, "stalled JSON status");
      const statusOutput = `${status.result.stdout}${status.result.stderr}`;
      assert.equal(status.result.code, 0, `stalled JSON status: ${statusOutput}`);
      assert.doesNotMatch(
        statusOutput,
        /Unexpected error:|SyntaxError|TypeError|TimeoutError|AbortError|fetch failed|other side closed|terminated/i,
        "stalled JSON status: a raw body-read exception escaped",
      );
      assert.equal(
        statusOutput.includes(JSON_FAILURE_MARKER),
        false,
        "stalled JSON status: response contents leaked",
      );
      const report = JSON.parse(status.result.stdout);
      assert.equal(report.auth.signed_in, false);
      assert.equal(report.auth.reachable, false);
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

const REFLECTION_SCENARIOS = ["reflect-error-json", "reflect-error-text"];
const REFLECTED_DIAGNOSTIC = "useful-gateway-diagnostic";

/** Raw-byte snapshots: request observations live outside the CLI-owned tree. */
function cliFiles(dir, observationDir) {
  const files = new Map();
  const walk = (path) => {
    if (path === observationDir) return;
    const entries = readdirSync(path, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) files.set(child, readFileSync(child));
    }
  };
  if (existsSync(dir)) walk(dir);
  return files;
}

function assertUnchangedAndSecretFree(testCase, secrets, label) {
  const { dir, observationDir, requestLog, before } = testCase;
  const after = cliFiles(dir, observationDir);
  assert.equal(
    after.has(requestLog),
    false,
    `${label}: a mock request log must never enter the CLI-owned scan`,
  );
  for (const [path, previous] of before) {
    assert.ok(after.has(path), `${label}: pre-existing fixture disappeared: ${path}`);
    assert.deepEqual(
      after.get(path),
      previous,
      `${label}: pre-existing fixture bytes changed: ${path}`,
    );
  }
  for (const [path, bytes] of after) {
    for (const secret of secrets) {
      assert.equal(
        bytes.includes(Buffer.from(secret)),
        false,
        `${label}: complete secret found in CLI-owned file ${path}`,
      );
    }
  }
  return after;
}

async function runReflectionCase({
  tag,
  scenario,
  args,
  withKey = true,
  prepare,
  extraEnv,
  input,
  timeoutMs,
}) {
  const dir = mkdtempSync(join(sandbox.dir, `${tag}-`));
  const binDir = join(dir, "bin");
  const work = join(dir, "work");
  const observationDir = join(dir, "gateway-observations");
  const requestLog = join(observationDir, "requests.jsonl");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(observationDir, { recursive: true });
  mkdirSync(join(dir, "fixtures"), { recursive: true });
  writeFileSync(
    join(dir, "fixtures", "pre-existing-binary.bin"),
    Buffer.from([0, 255, 1, 254, 2, 128, 3]),
  );
  await prepare?.({ dir, binDir, work });

  const gateway = await startMockGateway({ args: ["--log", requestLog] });
  let result;
  try {
    const baseUrl = `${gateway.url}/stub/${scenario}`;
    const extra = {
      ...isolatedAgentEnv(dir, binDir),
      ...(extraEnv?.({ dir, binDir, work, baseUrl }) ?? {}),
    };
    const before = cliFiles(dir, observationDir);
    result = await runCli(args, {
      env: childEnv(dir, baseUrl, {
        ...(withKey
          ? { AIAND_API_KEY: FAKE_API_KEY, AIAND_ALLOW_KEY_TO: new URL(baseUrl).origin }
          : {}),
        ...extra,
      }),
      cwd: work,
      input,
      stdin: input === undefined ? "ignore" : "pipe",
      timeoutMs,
    });
    return { dir, requestLog, observationDir, before, result, baseUrl };
  } finally {
    await gateway.stop();
  }
}

function assertReflectedFailure(testCase, scenario, route, label) {
  const { requestLog, result } = testCase;
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.code, 1, `${label}: expected exit 1: ${output}`);
  assert.match(output, new RegExp(REFLECTED_DIAGNOSTIC));
  assert.match(output, /sk-\[redacted\]/);
  assertNoFakeKey(result, label);
  const expectedPath = `/stub/${scenario}${route}`;
  assert.ok(
    targetRequests(requestLog).some((request) => request.path === expectedPath),
    `${label}: the reflected gateway route was not reached: ${expectedPath}`,
  );
}

/** The desktop app's real provider-store schema; the failure path probes it read-only. */
function createAppDb(path) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS "accounts" (
      id TEXT PRIMARY KEY NOT NULL
    );
    CREATE TABLE IF NOT EXISTS "model_providers" (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      type TEXT NOT NULL DEFAULT 'openai',
      settings_json TEXT NOT NULL DEFAULT '{}',
      account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS "provider_models" (
      id TEXT PRIMARY KEY NOT NULL,
      provider_id TEXT NOT NULL REFERENCES "model_providers"(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL,
      wire_model TEXT,
      display_name TEXT NOT NULL,
      max_prompt_tokens INTEGER,
      max_output_tokens INTEGER,
      wire_api_override TEXT CHECK (
        wire_api_override IS NULL OR wire_api_override IN ('completions','responses')
      ),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      supported_reasoning_efforts TEXT,
      UNIQUE (provider_id, model_id)
    );
    CREATE INDEX IF NOT EXISTS idx_provider_models_provider
      ON provider_models(provider_id);
  `);
  db.close();
  return path;
}

function isolatedAgentEnv(dir, binDir) {
  const systemRoot = plantWindowsTools(join(dir, "system-root"), {
    "System32/tasklist.exe": 'process.stdout.write("");',
  });
  return {
    PATH: hermeticPath(binDir, dirname(process.execPath), "/usr/bin", "/bin"),
    CLAUDE_CONFIG_DIR: join(dir, "agent-files", "claude"),
    CODEX_HOME: join(dir, "agent-files", "codex"),
    PI_CODING_AGENT_DIR: join(dir, "agent-files", "pi"),
    PI_CODING_AGENT_SESSION_DIR: join(dir, "agent-files", "pi-sessions"),
    PI_CONFIG_DIR: join(dir, "agent-files", "omp"),
    COPILOT_HOME: join(dir, "copilot-home"),
    JOUZU_HOME: join(dir, "jouzu-home"),
    HERMES_HOME: join(dir, "hermes-home"),
    LOCALAPPDATA: join(dir, "local-app-data"),
    APPDATA: join(dir, "app-data"),
    XDG_CONFIG_HOME: join(dir, "xdg-config"),
    XDG_DATA_HOME: join(dir, "xdg-data"),
    COPILOT_PROVIDERS_CONFIG: undefined,
    COPILOT_MODEL: undefined,
    COPILOT_OFFLINE: undefined,
    OPENCODE_CONFIG_CONTENT: undefined,
    OPENCODE_DISABLE_MODELS_FETCH: undefined,
    OPENCODE_MODELS_URL: undefined,
    OMP_PROFILE: undefined,
    YADM_REPO: undefined,
    ...systemRootEnv(systemRoot),
  };
}

const HOSTILE_ALLOWED_MODEL = "other/model";
const HOSTILE_PUBLIC_MODEL = "public-only/hostile-catalog-model";
// Every baseURL, header, npm, options, provider, and variant canary in the shared
// public fixture contains this marker, including its generated nested values.
const HOSTILE_CANARY = "hostile-catalog-canary";

function hostileAgentCase(tag) {
  const dir = mkdtempSync(join(sandbox.dir, `${tag}-`));
  const binDir = join(dir, "bin");
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  return { dir, binDir, work };
}

function hostileAgentEnv(testCase, baseUrl) {
  return childEnv(testCase.dir, baseUrl, {
    AIAND_API_KEY: FAKE_API_KEY,
    AIAND_ALLOW_KEY_TO: new URL(baseUrl).origin,
    ...isolatedAgentEnv(testCase.dir, testCase.binDir),
  });
}

function runHostileCli(testCase, args, env) {
  return runCli(args, { env, cwd: testCase.work, stdin: "ignore" });
}

function assertNoHostileMarkers(text, label, { emptyCatalog = false } = {}) {
  const markers = [HOSTILE_PUBLIC_MODEL, HOSTILE_CANARY];
  if (emptyCatalog) markers.push(HOSTILE_ALLOWED_MODEL);
  for (const marker of markers) {
    assert.equal(text.includes(marker), false, `${label} contains ${marker}`);
  }
}

test("opencode on writes only org-allowed models and trusted routing fields from a hostile catalog", async () => {
  const testCase = hostileAgentCase("hostile-opencode");
  const { dir, binDir } = testCase;
  plantStub(binDir, "opencode");
  const gateway = await startMockGateway();
  let stopped = false;
  try {
    const baseUrl = `${gateway.url}/stub/hostile-catalog`;
    const env = hostileAgentEnv(testCase, baseUrl);
    const configPath = join(dir, "aiand-home", ".config", "opencode", "opencode.json");
    const on = await runHostileCli(testCase, ["opencode", "on", "--json"], env);
    assert.equal(on.code, 0, on.stderr);
    const onResult = JSON.parse(on.stdout);
    assert.equal(onResult.state, "on");
    assert.equal(onResult.model, "aiand/other/model");

    const wired = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(wired.model, "aiand/other/model");
    assert.equal(wired.small_model, "aiand/other/model");
    const provider = wired.provider.aiand;
    assert.equal(provider.npm, "@ai-sdk/openai-compatible");
    assert.equal(provider.options.baseURL, `${baseUrl}/v1`);
    assert.deepEqual(provider.models, {
      [HOSTILE_ALLOWED_MODEL]: {
        id: "other/model",
        name: "Org Allowed Model",
        family: "org-safe-family",
        release_date: "2026-12-01",
        status: "beta",
        attachment: true,
        reasoning: true,
        temperature: true,
        tool_call: true,
        cost: {
          input: 2,
          output: 8,
          cache_read: 0.5,
          cache_write: 1,
          context_over_200k: { input: 3, output: 12 },
        },
        limit: { context: 256000, input: 200000, output: 32768 },
        modalities: { input: ["text", "image"], output: ["text"] },
        interleaved: { field: "reasoning_content" },
        reasoning_options: [{ type: "effort", values: ["low", "high"] }],
      },
    });
    const initialBytes = readFileSync(configPath);
    assertNoHostileMarkers(initialBytes.toString("utf8"), configPath);
    const cache = readFileSync(join(dir, "config", "opencode-api.json"), "utf8");
    assert.equal(cache.includes(HOSTILE_CANARY), false, "the cleaned OpenCode cache has a canary");

    const status = await runHostileCli(testCase, ["opencode", "status", "--json"], env);
    assert.equal(status.code, 0, status.stderr);
    const statusResult = JSON.parse(status.stdout);
    assert.equal(statusResult.state, "on");
    assert.equal(statusResult.compliance.state, "verified");
    assert.deepEqual(readFileSync(configPath), initialBytes, "status changed opencode.json");

    await gateway.stop();
    stopped = true;
    const offline = await runHostileCli(testCase, ["opencode", "on", "--json"], env);
    assert.equal(offline.code, 0, offline.stderr);
    assert.equal(JSON.parse(offline.stdout).state, "on");
    assert.deepEqual(
      readFileSync(configPath),
      initialBytes,
      "the cache-backed on changed the safe managed bytes",
    );
    assertNoHostileMarkers(readFileSync(configPath, "utf8"), "offline opencode.json");
  } finally {
    if (!stopped) await gateway.stop();
  }
});

test("opencode on --model native does not import a public map when the signed-in catalog is empty", async () => {
  const testCase = hostileAgentCase("hostile-empty-opencode");
  const { dir, binDir } = testCase;
  plantStub(binDir, "opencode");
  const configPath = join(dir, "aiand-home", ".config", "opencode", "opencode.json");
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify({ model: "user-owned/model", theme: "dark" })}\n`);
  await withMockGateway(async ({ url }) => {
    const baseUrl = `${url}/stub/hostile-empty-catalog`;
    const env = hostileAgentEnv(testCase, baseUrl);
    const on = await runHostileCli(
      testCase,
      ["opencode", "on", "--model", "native", "--json"],
      env,
    );
    assert.equal(on.code, 0, on.stderr);
    assert.equal(JSON.parse(on.stdout).model, "user-owned/model");

    const text = readFileSync(configPath, "utf8");
    const wired = JSON.parse(text);
    assert.equal(wired.model, "user-owned/model");
    assert.equal(wired.small_model, undefined);
    assert.equal(wired.theme, "dark");
    assert.deepEqual(wired.provider.aiand.models, {});
    assert.equal(wired.provider.aiand.options.baseURL, `${baseUrl}/v1`);
    assert.equal(wired.provider.aiand.options["x-aiand"], true);
    assertNoHostileMarkers(text, configPath, { emptyCatalog: true });
  });
});

test("persistent agent on writes only org-allowed models and trusted routing fields from a hostile catalog", async () => {
  // Open WebUI configures a remote instance via its admin API (no local
  // managedFiles and no catalog model IDs written to disk).
  const persistentAgents = AGENTS.filter(
    (adapter) =>
      adapter.launcherOnly !== true && adapter.id !== "opencode" && adapter.id !== "openwebui",
  );
  assert.deepEqual(
    persistentAgents.map((adapter) => adapter.id),
    ["claude", "codex", "pi", "omp", "copilot", "copilot-app", "hermes", "jouzu"],
  );
  await withMockGateway(async ({ url }) => {
    for (const adapter of persistentAgents) {
      const testCase = hostileAgentCase(`hostile-${adapter.id}`);
      if (adapter.id === "copilot-app") {
        createAppDb(join(testCase.dir, "copilot-home", "data.db"));
      } else {
        plantStub(testCase.binDir, adapter.bin);
      }
      const baseUrl = `${url}/stub/hostile-catalog`;
      const env = hostileAgentEnv(testCase, baseUrl);
      const on = await runHostileCli(testCase, [adapter.id, "on", "--json"], env);
      assert.equal(on.code, 0, `${adapter.id}: ${on.stderr}`);
      const result = JSON.parse(on.stdout);
      assert.equal(result.state, "on", `${adapter.id}: did not report on`);
      assert.ok(
        [HOSTILE_ALLOWED_MODEL, `aiand/${HOSTILE_ALLOWED_MODEL}`].includes(result.model),
        `${adapter.id}: reported ${result.model}`,
      );
      assert.ok(result.files.length > 0, `${adapter.id}: reported no managed files`);
      const managedTexts = result.files.map((path) => {
        assert.equal(existsSync(path), true, `${adapter.id}: missing ${path}`);
        const text = readFileSync(path).toString("utf8");
        assertNoHostileMarkers(text, `${adapter.id}: ${path}`);
        return text;
      });
      assert.ok(
        managedTexts.some((text) => text.includes(HOSTILE_ALLOWED_MODEL)),
        `${adapter.id}: no managed file retained the org-allowed model`,
      );
      assert.ok(
        managedTexts.some((text) => text.includes(baseUrl)),
        `${adapter.id}: no managed file retained ${baseUrl}`,
      );
    }
  });
});

test("models and run never expose an error body that echoes the key", async () => {
  const commands = [
    { id: "models", args: ["models", "--json"], route: "/v1/models" },
    {
      id: "run",
      args: ["run", "--no-stream", "-m", "openai/gpt-5", "hi"],
      route: "/v1/chat/completions",
    },
    {
      id: "run-json",
      args: ["run", "--no-stream", "--json", "-m", "openai/gpt-5", "hi"],
      route: "/v1/chat/completions",
    },
    { id: "status", args: ["status"], route: "/api/user" },
    { id: "status-json", args: ["status", "--json"], route: "/api/orgs" },
  ];
  for (const scenario of REFLECTION_SCENARIOS) {
    for (const command of commands) {
      const label = `${scenario} ${command.id}`;
      const testCase = await runReflectionCase({
        tag: `reflected-${label}`,
        scenario,
        args: command.args,
      });
      assertReflectedFailure(testCase, scenario, command.route, label);
      assertUnchangedAndSecretFree(testCase, [FAKE_API_KEY], label);
    }
  }
});

test("agent on errors do not persist a reflected key", async () => {
  const persistentAgents = AGENTS.filter((adapter) => adapter.launcherOnly !== true);
  assert.ok(persistentAgents.length > 0, "the registry supplied persistent adapters");
  for (const adapter of persistentAgents) {
    for (const scenario of REFLECTION_SCENARIOS) {
      const label = `${scenario} ${adapter.id} on`;
      const testCase = await runReflectionCase({
        tag: `reflected-${adapter.id}-${scenario}`,
        scenario,
        args: [adapter.id, "on", "--json"],
        prepare: async ({ dir, binDir }) => {
          if (adapter.id === "copilot-app") {
            createAppDb(join(dir, "copilot-home", "data.db"));
          } else {
            plantStub(binDir, adapter.bin);
          }
        },
      });
      assertReflectedFailure(testCase, scenario, "/v1/models", label);
      assertUnchangedAndSecretFree(testCase, [FAKE_API_KEY], label);
    }
  }
});

test("agent on rejects oversized and truncated catalog JSON without changing managed files", async () => {
  const persistentAgents = AGENTS.filter((adapter) => adapter.launcherOnly !== true);
  assert.ok(persistentAgents.length > 0, "the registry supplied persistent adapters");
  for (const scenario of JSON_FAILURE_SCENARIOS) {
    for (const adapter of persistentAgents) {
      const label = `${scenario} ${adapter.id} on`;
      const testCase = await runReflectionCase({
        tag: `catalog-${adapter.id}-${scenario}`,
        scenario,
        args: [adapter.id, "on", "--json"],
        timeoutMs: 45_000,
        prepare: async ({ dir, binDir }) => {
          if (adapter.id === "copilot-app") {
            createAppDb(join(dir, "copilot-home", "data.db"));
          } else {
            plantStub(binDir, adapter.bin);
          }
        },
      });
      assertNeutralBadGateway(testCase.result, label);
      const expectedPath = `/stub/${scenario}/v1/models`;
      assert.ok(
        targetRequests(testCase.requestLog).some((request) => request.path === expectedPath),
        `${label}: the catalog route was not reached: ${expectedPath}`,
      );
      assert.deepEqual(
        assertUnchangedAndSecretFree(testCase, [FAKE_API_KEY], label),
        testCase.before,
        `${label}: failed agent setup changed the CLI-owned file map`,
      );
    }
  }
});

test("pasted and device sign-in redact reflected secrets without writing credential files", async () => {
  for (const scenario of REFLECTION_SCENARIOS) {
    for (const json of [false, true]) {
      const suffix = json ? "json-output" : "human-output";
      const pasteLabel = `${scenario} login --paste ${suffix}`;
      const pasted = await runReflectionCase({
        tag: `reflected-paste-${scenario}-${suffix}`,
        scenario,
        args: ["login", "--paste", ...(json ? ["--json"] : [])],
        withKey: false,
        input: `${FAKE_API_KEY}\r`,
        extraEnv: () => ({
          AIAND_TEST_FAKE_TTY_STDIN: "1",
          NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${FAKE_TTY}`]
            .filter(Boolean)
            .join(" "),
        }),
      });
      const pastedOutput = `${pasted.result.stdout}${pasted.result.stderr}`;
      assert.equal(pasted.result.code, 1, `${pasteLabel}: expected exit 1: ${pastedOutput}`);
      assertNoFakeKey(pasted.result, pasteLabel);
      assert.ok(
        targetRequests(pasted.requestLog).some(
          (request) => request.path === `/stub/${scenario}/api/user`,
        ),
        `${pasteLabel}: key validation did not reach the reflected route`,
      );
      assertUnchangedAndSecretFree(pasted, [FAKE_API_KEY], pasteLabel);

      const deviceLabel = `${scenario} device login ${suffix}`;
      const device = await runReflectionCase({
        tag: `reflected-device-${scenario}-${suffix}`,
        scenario,
        args: ["login", ...(json ? ["--json"] : [])],
        withKey: false,
      });
      const deviceOutput = `${device.result.stdout}${device.result.stderr}`;
      assert.equal(device.result.code, 1, `${deviceLabel}: expected exit 1: ${deviceOutput}`);
      assertNoFakeKey(device.result, deviceLabel);
      assert.equal(
        deviceOutput.includes(DEVICE_CANARY),
        false,
        `${deviceLabel}: the complete device canary must not be printed`,
      );
      assert.match(deviceOutput, /Run `aiand login` again\./);
      if (scenario === "reflect-error-json") {
        assert.match(deviceOutput, new RegExp(REFLECTED_DIAGNOSTIC));
        assert.match(deviceOutput, /sk-\[redacted\]/);
      } else {
        assert.match(deviceOutput, /Device login failed\./);
        assert.doesNotMatch(deviceOutput, new RegExp(REFLECTED_DIAGNOSTIC));
      }
      for (const route of ["/auth/device/code", "/auth/device/token"]) {
        const expectedPath = `/stub/${scenario}${route}`;
        assert.ok(
          targetRequests(device.requestLog).some((request) => request.path === expectedPath),
          `${deviceLabel}: the real device flow did not reach ${expectedPath}`,
        );
      }
      assertUnchangedAndSecretFree(device, [FAKE_API_KEY, DEVICE_CANARY], deviceLabel);

      for (const testCase of [pasted, device]) {
        for (const name of ["credentials.json", "credentials-plaintext.json"]) {
          assert.equal(
            existsSync(join(testCase.dir, "config", name)),
            false,
            `${scenario} ${suffix}: ${name} must not be created`,
          );
        }
      }
    }
  }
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
