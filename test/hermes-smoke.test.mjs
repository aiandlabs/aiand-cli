import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { shimEnv } from "../dist/cli/win-spawn.js";
import { harnessEnv, hermeticPath, plantStub } from "./helpers.mjs";

const SMOKE = fileURLToPath(new URL("../scripts/hermes-smoke.mjs", import.meta.url));
const CHOSEN_MODEL = "zai-org/glm-5.3";
const SMOKE_API_KEY = "sk-e2e-hermes-smoke-key-00000000";
const REQUEST_KINDS = ["main", "background/auxiliary", "subagent"];
const EXPECTED_ARGS = ["--provider", "aiand", "--model", CHOSEN_MODEL, "-z", "Say hi"];
const ROUND_TRIP_PASS = "PASS run-agent hermes routes the chosen model through the gateway";
const AUDIT_LABEL = "run-agent hermes request model audit";
const ORIGINAL_ACP = '#!/bin/sh\nexec /fixture/store/hermes-acp "$@"\n';

// Replace only Hermes. Routing comes from the live overlay, just as it does for
// the real executable. A completion is recorded only after the loopback double
// answers, so these records distinguish audit failures from transport failures.
const FAKE_HERMES = String.raw`
import { appendFileSync, existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const overlay = process.env.HERMES_HOME;
const envText = readFileSync(join(overlay, ".env"), "utf8");
const configText = readFileSync(join(overlay, "config.yaml"), "utf8");

function dotenvValue(name) {
  const line = envText.split(/\r?\n/).find((entry) => entry.startsWith(name + "="));
  if (!line) throw new Error("generated .env has no " + name);
  const raw = line.slice(name.length + 1);
  return raw.startsWith('"') ? JSON.parse(raw) : raw;
}

function providerValue(name) {
  const match = configText.match(new RegExp("^    " + name + ":[ \\t]*(.+)$", "m"));
  if (!match) throw new Error("generated config.yaml has no providers.aiand." + name);
  return match[1].startsWith('"') ? JSON.parse(match[1]) : match[1];
}

const apiKey = dotenvValue("AIAND_HERMES_API_KEY");
const envBaseUrl = dotenvValue("AIAND_HERMES_BASE_URL");
const baseUrl = providerValue("base_url");
const selectedModel = providerValue("default_model");
if (baseUrl !== envBaseUrl) throw new Error("config.yaml and .env provider URLs differ");
if (!/^  provider:[ \t]*aiand[ \t]*$/m.test(configText)) {
  throw new Error("generated config.yaml does not select the aiand provider");
}
const endpoint = new URL(baseUrl.replace(/\/+$/, "") + "/chat/completions");
if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1") {
  throw new Error("generated provider is not loopback: " + endpoint.href);
}
if (endpoint.pathname !== "/v1/chat/completions" || endpoint.search !== "") {
  throw new Error("generated provider has the wrong completion endpoint: " + endpoint.href);
}

appendFileSync(
  process.env.AIAND_TEST_HERMES_CAPTURE,
  JSON.stringify({
    args,
    env: process.env,
    overlay,
    overlayExists: existsSync(overlay),
    routing: { apiKey, baseUrl, model: selectedModel },
  }) + "\n",
);

const shimDir = process.env.AIAND_TEST_HERMES_SHIM_DIR;
if (shimDir) {
  for (const name of ["hermes", "hermes-acp"]) {
    writeFileSync(
      join(shimDir, name),
      '#!/bin/sh\nexec "' + join(overlay, "tools", name) + '" "$@"\n',
    );
  }
  symlinkSync(join(overlay, ".env"), join(shimDir, "overlay-link"));
  writeFileSync(
    join(shimDir, "overlay-tool"),
    '#!/bin/sh\nexec "' + join(overlay, "tools", "python3") + '"\n',
  );
  writeFileSync(join(shimDir, "user-tool.txt"), "unrelated user file\n");
}

async function complete(kind) {
  const selected = process.env.AIAND_TEST_HERMES_BAD_KIND === kind;
  const model = selected
    ? process.env.AIAND_TEST_HERMES_BAD_MODEL === "missing"
      ? null
      : "wrong/model"
    : selectedModel;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + apiKey,
    },
    body: JSON.stringify({
      messages: [{ role: "user", content: kind }],
      ...(model === null ? {} : { model }),
    }),
  });
  const reply = await response.text();
  if (!response.ok) throw new Error(kind + " completion failed with HTTP " + response.status);
  const echo = "echo:" + (model ?? "") + ":effort=absent";
  if (!reply.includes(echo) || !reply.includes("data: [DONE]")) {
    throw new Error(kind + " completion did not come from the smoke double");
  }
  appendFileSync(
    process.env.AIAND_TEST_HERMES_COMPLETIONS,
    JSON.stringify({
      kind,
      method: "POST",
      path: endpoint.pathname,
      model: model ?? null,
      status: response.status,
    }) + "\n",
  );
}

if (process.env.AIAND_TEST_HERMES_EMPTY !== "1") {
  for (const kind of ["main", "background/auxiliary", "subagent"]) await complete(kind);
}
// Deliberately independent of a fixture's bad wire model: only the audit may
// reject a wrong or omitted model, never the visible Hermes round-trip.
process.stdout.write("echo:zai-org/glm-5.3\n");
`;

function jsonLines(path) {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8").trim();
  return raw === "" ? [] : raw.split("\n").map(JSON.parse);
}

function snapshotTree(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => {
      const path = join(directory, entry.name);
      return [
        entry.name,
        entry.isDirectory() ? snapshotTree(path) : readFileSync(path).toString("base64"),
      ];
    });
}

function runSmoke(t, { empty = false, badKind = "", badModel = "" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "aiand-hermes-smoke-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const userProfile = join(root, "user-profile");
  const aiandHome = join(root, "aiand-home");
  const config = join(root, "config");
  const hermesHome = join(root, "real-hermes-home");
  for (const directory of [home, userProfile, aiandHome, config]) {
    mkdirSync(directory, { recursive: true });
  }

  mkdirSync(join(hermesHome, "sessions"), { recursive: true });
  mkdirSync(join(hermesHome, "plugins", "extra-tool"), { recursive: true });
  writeFileSync(
    join(hermesHome, "config.yaml"),
    'theme: dark\nmodel:\n  provider: "auto"\n  default: "user-model"\n',
  );
  writeFileSync(join(hermesHome, ".env"), "USER_ONLY=fixture\n");
  writeFileSync(join(hermesHome, "sessions", "session.json"), '{"fixture":true}\n');
  writeFileSync(join(hermesHome, "plugins", "extra-tool", "keep.txt"), "keep\n");
  const realHomeBefore = snapshotTree(hermesHome);

  const posixShims = process.platform === "win32" ? null : join(root, "checkout", ".hermes", "bin");
  const executableDir = posixShims ?? join(root, "bin");
  const fixture = join(root, "fake-hermes.mjs");
  writeFileSync(fixture, FAKE_HERMES);
  plantStub(executableDir, "hermes", `exec "${process.execPath}" "${fixture}" "$@"`);
  const originalHermes = readFileSync(join(executableDir, "hermes"));
  const originalHermesMode = statSync(join(executableDir, "hermes")).mode & 0o777;
  if (posixShims) {
    writeFileSync(join(posixShims, "hermes-acp"), ORIGINAL_ACP, { mode: 0o755 });
  }

  const capture = join(root, "invocations.jsonl");
  const completions = join(root, "completions.jsonl");
  const netLog = join(root, "blocked-network.jsonl");
  const path = hermeticPath(executableDir, "/usr/bin", "/bin");
  const env = {
    ...harnessEnv(),
    HOME: home,
    USERPROFILE: userProfile,
    // Native Windows Node needs the real SystemRoot before it can start.
    SystemRoot: process.platform === "win32" ? process.env.SystemRoot : undefined,
    AIAND_HOME: aiandHome,
    AIAND_CONFIG_DIR: config,
    HERMES_HOME: hermesHome,
    PATH: path,
    AIAND_TEST_HERMES_CAPTURE: capture,
    AIAND_TEST_HERMES_COMPLETIONS: completions,
    AIAND_TEST_HERMES_SHIM_DIR: posixShims ?? "",
    AIAND_TEST_HERMES_EMPTY: empty ? "1" : "0",
    AIAND_TEST_HERMES_BAD_KIND: badKind,
    AIAND_TEST_HERMES_BAD_MODEL: badModel,
    AIAND_TEST_NET_LOG: netLog,
  };
  assert.equal(env.AIAND_API_KEY, undefined, "the host API key must not leak into the smoke");
  assert.equal(env.AIAND_PROFILE, undefined, "the host profile must not leak into the smoke");
  const expectedPath = process.platform === "win32" ? shimEnv(env).PATH : path;

  const result = spawnSync(process.execPath, [SMOKE], {
    encoding: "utf8",
    timeout: 120_000,
    env,
  });
  assert.equal(result.error, undefined);
  return {
    result,
    root,
    home,
    userProfile,
    aiandHome,
    config,
    hermesHome,
    realHomeBefore,
    realHomeAfter: snapshotTree(hermesHome),
    posixShims,
    originalHermes,
    originalHermesMode,
    capture,
    netLog,
    path: expectedPath,
    invocations: () => jsonLines(capture),
    completions: () => jsonLines(completions),
  };
}

function failureText(run) {
  return `${run.result.stdout}\n${run.result.stderr}`;
}

function expectedCompletions(badKind = "", badModel = "") {
  return REQUEST_KINDS.map((kind) => ({
    kind,
    method: "POST",
    path: "/v1/chat/completions",
    model: kind === badKind ? (badModel === "missing" ? null : "wrong/model") : CHOSEN_MODEL,
    status: 200,
  }));
}

function assertIsolatedAndClean(run) {
  for (const directory of [run.home, run.userProfile, run.aiandHome, run.config]) {
    assert.deepEqual(readdirSync(directory), [], `${directory} must remain an empty fixture root`);
  }
  assert.deepEqual(run.realHomeAfter, run.realHomeBefore, "the real HERMES_HOME is byte-identical");
  assert.equal(
    existsSync(run.netLog),
    false,
    existsSync(run.netLog)
      ? `non-loopback requests: ${readFileSync(run.netLog, "utf8")}`
      : undefined,
  );

  const invocations = run.invocations();
  assert.equal(invocations.length, 1, failureText(run));
  const invocation = invocations[0];
  assert.deepEqual(invocation.args, EXPECTED_ARGS);
  assert.equal(invocation.overlayExists, true, "the overlay exists while Hermes runs");
  assert.ok(invocation.overlay.includes("aiand-hermes-"), invocation.overlay);
  assert.notEqual(invocation.overlay, run.hermesHome);
  assert.equal(existsSync(invocation.overlay), false, "the overlay is removed after exit");
  assert.equal(invocation.env.HERMES_HOME, invocation.overlay);
  assert.equal(invocation.env.USERPROFILE, run.userProfile);
  assert.notEqual(invocation.env.HOME, run.home);
  assert.notEqual(invocation.env.AIAND_HOME, run.aiandHome);
  assert.notEqual(invocation.env.AIAND_CONFIG_DIR, run.config);
  for (const name of ["HOME", "AIAND_HOME", "AIAND_CONFIG_DIR"]) {
    assert.equal(existsSync(invocation.env[name]), false, `${name}'s smoke root is removed`);
  }
  assert.equal(invocation.env.HERMES_INFERENCE_PROVIDER, "aiand");
  assert.equal(invocation.env.HERMES_MODEL, CHOSEN_MODEL);
  assert.equal(invocation.env.HERMES_INFERENCE_MODEL, CHOSEN_MODEL);
  assert.equal(invocation.env.AIAND_API_KEY, undefined);
  assert.equal(invocation.env.AIAND_PROFILE, undefined);
  assert.equal(invocation.env.AIAND_HERMES_API_KEY, undefined);
  for (const name of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
  ]) {
    assert.equal(invocation.env[name], undefined, `${name} must not shadow the overlay`);
  }
  assert.equal(invocation.env.NODE_OPTIONS, harnessEnv().NODE_OPTIONS);
  assert.equal(invocation.env.PATH, run.path);
  assert.deepEqual(invocation.routing, {
    apiKey: SMOKE_API_KEY,
    baseUrl: invocation.routing.baseUrl,
    model: CHOSEN_MODEL,
  });
  const provider = new URL(invocation.routing.baseUrl);
  assert.equal(provider.protocol, "http:");
  assert.equal(provider.hostname, "127.0.0.1");
  assert.equal(provider.pathname, "/v1");

  if (run.posixShims) {
    assert.ok(readFileSync(join(run.posixShims, "hermes")).equals(run.originalHermes));
    assert.equal(statSync(join(run.posixShims, "hermes")).mode & 0o777, run.originalHermesMode);
    assert.equal(readFileSync(join(run.posixShims, "hermes-acp"), "utf8"), ORIGINAL_ACP);
    assert.equal(existsSync(join(run.posixShims, "overlay-link")), false);
    assert.equal(existsSync(join(run.posixShims, "overlay-tool")), false);
    assert.equal(
      readFileSync(join(run.posixShims, "user-tool.txt"), "utf8"),
      "unrelated user file\n",
    );
    assert.deepEqual(readdirSync(run.posixShims).sort(), ["hermes", "hermes-acp", "user-tool.txt"]);
  }
  return invocation;
}

function assertVisibleRoundTrip(run) {
  assert.ok(run.result.stdout.includes(`${ROUND_TRIP_PASS}\n`), failureText(run));
  assert.ok(!run.result.stderr.includes("run-agent hermes round-trip failed"), failureText(run));
}

test("hermes-smoke.mjs drives the real run-agent journey and preserves overlay/store-shim cleanup", (t) => {
  const run = runSmoke(t);
  assert.equal(run.result.status, 0, failureText(run));
  assertVisibleRoundTrip(run);
  assert.ok(run.result.stdout.includes(`PASS ${AUDIT_LABEL}\n`), failureText(run));
  assertIsolatedAndClean(run);
  assert.deepEqual(run.completions(), expectedCompletions());
});

test("hermes-smoke.mjs fails empty logs and wrong or missing models on main, background/auxiliary or subagent requests", (t) => {
  const empty = runSmoke(t, { empty: true });
  assert.notEqual(empty.result.status, 0, failureText(empty));
  assertVisibleRoundTrip(empty);
  assertIsolatedAndClean(empty);
  assert.ok(empty.result.stderr.includes(`FAIL ${AUDIT_LABEL}:`), failureText(empty));
  assert.ok(empty.result.stderr.includes("request log is empty"), failureText(empty));
  assert.deepEqual(empty.completions(), []);

  for (const [index, kind] of REQUEST_KINDS.entries()) {
    for (const badModel of ["wrong", "missing"]) {
      const run = runSmoke(t, { badKind: kind, badModel });
      const context = `${kind} ${badModel}: ${failureText(run)}`;
      assert.notEqual(run.result.status, 0, context);
      assertVisibleRoundTrip(run);
      assertIsolatedAndClean(run);
      assert.ok(run.result.stderr.includes(`FAIL ${AUDIT_LABEL}:`), context);
      assert.ok(run.result.stderr.includes(`request log row ${index + 1}`), context);
      assert.ok(
        run.result.stderr.includes(badModel === "missing" ? "model=null" : 'model="wrong/model"'),
        context,
      );
      assert.deepEqual(run.completions(), expectedCompletions(kind, badModel), context);
    }
  }
});
