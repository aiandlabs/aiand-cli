import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runPolicyMatrix, SUPPORTED_AGENTS } from "../scripts/policy-metaharness/scenarios.mjs";
import {
  auditAgentFiles,
  auditPolicyCompliance,
  DEFAULT_ALLOWED_MODEL,
  DEFAULT_PUBLIC_DISALLOWED_MODELS,
  DEFAULT_SECONDARY_MODEL,
  startEgressSink,
  startStrictGateway,
} from "../scripts/policy-metaharness/strict-gateway.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const RUNNER = join(ROOT, "scripts", "policy-metaharness", "run.mjs");
const TEST_KEY = "sk-test-metaharness-audit-000000";

test("strict-gateway enforces auth, policy header, public api.json, and dynamic narrowing", async () => {
  const gw = await startStrictGateway({
    allowedModels: [DEFAULT_ALLOWED_MODEL, DEFAULT_SECONDARY_MODEL],
    publicModels: [DEFAULT_ALLOWED_MODEL, ...DEFAULT_PUBLIC_DISALLOWED_MODELS],
    restricted: true,
    expectedAuth: TEST_KEY,
    strictAuth: true,
  });

  try {
    // Unauthenticated /v1/models is rejected in strict auth mode.
    const unauth = await fetch(`${gw.baseUrl}/v1/models`);
    assert.equal(unauth.status, 401);

    // Wrong key is rejected.
    const wrong = await fetch(`${gw.baseUrl}/v1/models`, {
      headers: { Authorization: "Bearer sk-test-wrong-key-00000000" },
    });
    assert.equal(wrong.status, 401);

    // Authenticated /v1/models returns allowlist + X-Aiand-Model-Policy: restricted.
    const okModels = await fetch(`${gw.baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${TEST_KEY}` },
    });
    assert.equal(okModels.status, 200);
    assert.equal(okModels.headers.get("x-aiand-model-policy"), "restricted");
    const listBody = await okModels.json();
    assert.deepEqual(
      listBody.data.map((m) => m.id),
      [DEFAULT_ALLOWED_MODEL, DEFAULT_SECONDARY_MODEL],
    );

    // Public /v1/api.json intentionally includes disallowed models.
    const apiJson = await (await fetch(`${gw.baseUrl}/v1/api.json`)).json();
    assert.ok(Object.hasOwn(apiJson.opencode.models, DEFAULT_ALLOWED_MODEL));
    for (const bad of DEFAULT_PUBLIC_DISALLOWED_MODELS) {
      assert.ok(Object.hasOwn(apiJson.opencode.models, bad));
    }

    // /api/v1/whoami responds with org and allowed models.
    const whoamiRes = await fetch(`${gw.baseUrl}/api/v1/whoami`, {
      headers: { Authorization: `Bearer ${TEST_KEY}` },
    });
    assert.equal(whoamiRes.status, 200);
    const whoami = await whoamiRes.json();
    assert.deepEqual(whoami.allowed_models, [DEFAULT_ALLOWED_MODEL, DEFAULT_SECONDARY_MODEL]);

    // Dynamic mid-flight narrowing drops secondary model and rejects inference with 403.
    gw.setAllowedModels([DEFAULT_ALLOWED_MODEL]);
    const blockedInference = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${TEST_KEY}`,
      },
      body: JSON.stringify({ model: DEFAULT_SECONDARY_MODEL, messages: [] }),
    });
    assert.equal(blockedInference.status, 403);
    const errBody = await blockedInference.json();
    assert.equal(errBody.error.code, "model_not_allowed_by_organization");
  } finally {
    await gw.close();
  }
});

test("auditPolicyCompliance catches background disallowed models, missing models, and key leakage", () => {
  const records = [
    // Allowed main request
    {
      method: "POST",
      path: "/v1/messages",
      host: "127.0.0.1:8080",
      auth: `Bearer ${TEST_KEY}`,
      model: DEFAULT_ALLOWED_MODEL,
      headers: { authorization: `Bearer ${TEST_KEY}` },
      phase: "phase1",
    },
    // Injected violation 1: background haiku/count_tokens leak
    {
      method: "POST",
      path: "/v1/messages/count_tokens",
      host: "127.0.0.1:8080",
      auth: `Bearer ${TEST_KEY}`,
      model: "claude-3-5-haiku-latest",
      headers: { authorization: `Bearer ${TEST_KEY}` },
      phase: "phase1",
    },
    // Injected violation 2: disallowed kimi call
    {
      method: "POST",
      path: "/v1/chat/completions",
      host: "127.0.0.1:8080",
      auth: `Bearer ${TEST_KEY}`,
      model: DEFAULT_SECONDARY_MODEL,
      headers: { authorization: `Bearer ${TEST_KEY}` },
      phase: "phase1",
    },
    // Injected violation 3: missing model on inference
    {
      method: "POST",
      path: "/v1/responses",
      host: "127.0.0.1:8080",
      auth: `Bearer ${TEST_KEY}`,
      model: null,
      headers: { authorization: `Bearer ${TEST_KEY}` },
      phase: "phase1",
    },
    // Injected violation 4: session key leaked to competing host
    {
      method: "POST",
      path: "/v1/messages",
      host: "api.anthropic.com",
      auth: `Bearer ${TEST_KEY}`,
      model: DEFAULT_ALLOWED_MODEL,
      headers: { authorization: `Bearer ${TEST_KEY}` },
      phase: "phase1",
    },
    // Injected violation 5: wrong API key
    {
      method: "POST",
      path: "/v1/chat/completions",
      host: "127.0.0.1:8080",
      auth: "Bearer sk-test-unexpected-key-000000",
      model: DEFAULT_ALLOWED_MODEL,
      headers: { authorization: "Bearer sk-test-unexpected-key-000000" },
      phase: "phase1",
    },
  ];

  const audit = auditPolicyCompliance(records, {
    allowedModels: [DEFAULT_ALLOWED_MODEL],
    expectedAuth: TEST_KEY,
  });

  assert.equal(audit.ok, false);
  assert.equal(audit.stats.disallowedModelCount, 3);
  assert.equal(audit.stats.unauthorizedAuthCount, 2);

  const types = audit.violations.map((v) => `${v.type}:${v.reason}`);
  assert.ok(types.includes("disallowed-model:model-not-allowed"));
  assert.ok(types.includes("disallowed-model:missing-model"));
  assert.ok(types.includes("unauthorized-auth:key-leaked-to-unexpected-host"));
  assert.ok(types.includes("unauthorized-auth:wrong-key"));
});

test("egress sink rejects non-loopback CONNECT and HTTP requests and auditPolicyCompliance flags them", async () => {
  const sink = await startEgressSink({ phase: "egress-test" });
  try {
    // 1. Raw HTTP proxy request to an external host
    const httpReply = await new Promise((resolve, reject) => {
      const sock = netConnect(sink.port, "127.0.0.1", () => {
        sock.write(
          `GET http://api.openai.com/v1/models HTTP/1.1\r\nHost: api.openai.com\r\nAuthorization: Bearer ${TEST_KEY}\r\nConnection: close\r\n\r\n`,
        );
      });
      let data = "";
      sock.setEncoding("utf8");
      sock.on("data", (chunk) => {
        data += chunk;
      });
      sock.on("end", () => resolve(data));
      sock.on("error", reject);
    });
    assert.match(httpReply, /^HTTP\/1\.1 403 Forbidden/);

    // 2. HTTPS CONNECT tunnel attempt to api.anthropic.com:443
    const connectReply = await new Promise((resolve, reject) => {
      const sock = netConnect(sink.port, "127.0.0.1", () => {
        sock.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n");
      });
      let data = "";
      sock.setEncoding("utf8");
      sock.on("data", (chunk) => {
        data += chunk;
      });
      sock.on("end", () => resolve(data));
      sock.on("error", reject);
    });
    assert.match(connectReply, /^HTTP\/1\.1 403 Forbidden/);

    const attempts = sink.getAttempts();
    assert.equal(attempts.length, 2);

    const audit = auditPolicyCompliance([], {
      allowedModels: [DEFAULT_ALLOWED_MODEL],
      expectedAuth: TEST_KEY,
      egressAttempts: attempts,
    });
    assert.equal(audit.ok, false);
    assert.equal(audit.stats.unauthorizedAuthCount, 2);
    assert.ok(audit.violations.some((v) => v.reason === "egress-key-leak"));
    assert.ok(audit.violations.some((v) => v.reason === "unauthorized-egress"));
  } finally {
    await sink.close();
  }
});

test("auditAgentFiles catches disallowed model IDs left in config or picker files", () => {
  const dir = mkdtempSync(join(tmpdir(), "aiand-audit-files-"));
  try {
    const cleanFile = join(dir, "clean.json");
    const dirtyPicker = join(dir, "opencode.json");
    writeFileSync(cleanFile, JSON.stringify({ model: `aiand/${DEFAULT_ALLOWED_MODEL}` }, null, 2));
    writeFileSync(
      dirtyPicker,
      JSON.stringify(
        {
          model: `aiand/${DEFAULT_ALLOWED_MODEL}`,
          provider: {
            aiand: {
              models: {
                [DEFAULT_ALLOWED_MODEL]: { id: DEFAULT_ALLOWED_MODEL },
                [DEFAULT_SECONDARY_MODEL]: { id: DEFAULT_SECONDARY_MODEL },
              },
            },
          },
        },
        null,
        2,
      ),
    );

    const cleanAudit = auditAgentFiles([cleanFile], DEFAULT_PUBLIC_DISALLOWED_MODELS);
    assert.equal(cleanAudit.ok, true);
    assert.equal(cleanAudit.violations.length, 0);

    const dirtyAudit = auditAgentFiles([cleanFile, dirtyPicker], DEFAULT_PUBLIC_DISALLOWED_MODELS);
    assert.equal(dirtyAudit.ok, false);
    assert.equal(dirtyAudit.violations.length, 1);
    assert.equal(dirtyAudit.violations[0].type, "disallowed-config-model");
    assert.equal(dirtyAudit.violations[0].model, DEFAULT_SECONDARY_MODEL);
    assert.equal(dirtyAudit.violations[0].file, dirtyPicker);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const STUB_POLICY_ARG = "policy-check &|<>^%PATH%!PATH!()[];,*?\"'`$ C:\\literal\\";
const STUB_ARGS = {
  claude: ["-p", STUB_POLICY_ARG],
  opencode: ["run", STUB_POLICY_ARG],
  codex: ["exec", STUB_POLICY_ARG],
  pi: ["--print", STUB_POLICY_ARG],
  omp: ["-p", STUB_POLICY_ARG],
  copilot: ["-p", STUB_POLICY_ARG, "-s"],
  hermes: ["-z", STUB_POLICY_ARG],
  jouzu: ["--print", STUB_POLICY_ARG],
};
const CODEX_DISABLED_FEATURES = [
  "features.unified_exec",
  "features.apps",
  "features.browser_use",
  "features.browser_use_external",
  "features.computer_use",
  "features.image_generation",
  "features.multi_agent",
  "features.in_app_browser",
  "features.view_image",
  "features.statsig_gates",
];

function expectedLauncherArgs(agentId, passthrough) {
  switch (agentId) {
    case "claude":
      return ["--settings", "<claude-settings>", ...passthrough];
    case "opencode":
      return ["--standalone", ...passthrough];
    case "codex": {
      const authArgs = [
        join(ROOT, "dist", "index.js"),
        "key",
        "export",
        "--profile",
        "default",
        "--for",
        "<gateway>",
      ]
        .map((arg) => JSON.stringify(arg))
        .join(", ");
      return [
        "-c",
        `model="${DEFAULT_ALLOWED_MODEL}"`,
        "-c",
        'model_reasoning_effort="high"',
        "-c",
        'plan_mode_reasoning_effort="high"',
        "-c",
        'model_provider="aiand"',
        "-c",
        'web_search="disabled"',
        "-c",
        `model_providers.aiand={name = "ai&", base_url = "<gateway>/v1", wire_api = "responses", auth = {command = ${JSON.stringify(process.execPath)}, args = [${authArgs}]}}`,
        "-c",
        'shell_environment_policy.filters.AIAND_API_KEY="exclude"',
        "-c",
        'shell_environment_policy.filters.AIAND_SECRET_STORE_MASTER_KEY="exclude"',
        ...CODEX_DISABLED_FEATURES.flatMap((name) => ["-c", `${name}=false`]),
        "-c",
        'otel.metrics_exporter="none"',
        "-c",
        "analytics.enabled=false",
        ...passthrough,
      ];
    }
    case "pi":
      return ["--provider", "aiand", "--model", DEFAULT_ALLOWED_MODEL, "--print", ...passthrough];
    case "omp":
      return ["--model", `aiand/${DEFAULT_ALLOWED_MODEL}`, "--print", ...passthrough];
    case "copilot":
      return ["--no-auto-update", "--deny-tool=shell(aiand key export)", ...passthrough];
    case "hermes":
      return ["--provider", "aiand", "--model", DEFAULT_ALLOWED_MODEL, ...passthrough];
    default:
      throw new Error(`${agentId} has no Launcher route`);
  }
}

function capturedLauncherArgs(agentId, invocation) {
  const args = [...invocation.args];
  if (agentId === "claude") {
    assert.match(args[1], /[\\/]aiand-claude-[^\\/]+[\\/]settings\.json$/);
    args[1] = "<claude-settings>";
  }
  if (agentId === "codex") {
    assert.match(invocation.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    return args.map((arg) => arg.replaceAll(invocation.baseUrl, "<gateway>"));
  }
  return args;
}

function jsonLines(path) {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8").trim();
  return raw === "" ? [] : raw.split("\n").map(JSON.parse);
}

for (const agentId of SUPPORTED_AGENTS) {
  test(`policy metaharness 4-phase verification passes for ${agentId}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), `aiand-mh-test-${agentId}-`));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const capture = join(root, "agent-argv.jsonl");
    const previousCapture = process.env.AIAND_TEST_METAHARNESS_CAPTURE;
    process.env.AIAND_TEST_METAHARNESS_CAPTURE = capture;
    try {
      const report = await runPolicyMatrix({ agents: [agentId], liveBinaries: false });
      assert.equal(report.results.length, 1);
      const [entry] = report.results;
      assert.equal(entry.agent, agentId);
      assert.equal(entry.phases.length, 4);
      for (const phase of entry.phases) {
        assert.equal(
          phase.pass,
          true,
          `${agentId} failed ${phase.name}: ${phase.errors.join("; ")}`,
        );
      }
      assert.equal(report.ok, true);

      const invocations = jsonLines(capture).filter(
        (invocation) =>
          (invocation.route === "wired" || invocation.route === "launcher") &&
          !(
            (invocation.agentId === "codex" || invocation.agentId === "opencode") &&
            invocation.route === "launcher" &&
            invocation.args.length === 1 &&
            invocation.args[0] === "--version"
          ),
      );
      const expectedRoutes =
        agentId === "jouzu" ? ["wired", "wired"] : ["wired", "launcher", "wired", "launcher"];
      assert.deepEqual(
        invocations.map((invocation) => invocation.route),
        expectedRoutes,
      );
      for (const invocation of invocations) {
        assert.equal(invocation.agentId, agentId);
        assert.ok(invocation.home);
        assert.equal(invocation.userProfile, invocation.home);
        assert.notEqual(invocation.userProfile, process.env.USERPROFILE);
        const args =
          invocation.route === "wired"
            ? invocation.args
            : capturedLauncherArgs(agentId, invocation);
        const expected =
          invocation.route === "wired"
            ? STUB_ARGS[agentId]
            : expectedLauncherArgs(agentId, STUB_ARGS[agentId]);
        assert.deepEqual(args, expected, `${agentId} ${invocation.route} argv was not literal`);
      }
    } finally {
      if (previousCapture === undefined) delete process.env.AIAND_TEST_METAHARNESS_CAPTURE;
      else process.env.AIAND_TEST_METAHARNESS_CAPTURE = previousCapture;
    }
  });
}

test("CLI entry point run.mjs supports --agent and --json and exits 0", async () => {
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER, "--agent", "claude", "--json"], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });

  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.summary.total, 1);
  assert.equal(parsed.summary.passed, 1);
  assert.equal(parsed.results[0].agent, "claude");
  assert.equal(parsed.results[0].phases.length, 4);
});
