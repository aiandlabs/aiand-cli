import assert from "node:assert/strict";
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
import { delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  CLOSED_URL,
  captureStdio,
  catalogModel,
  cliEnv,
  FAKE_API_KEY,
  FakeInput,
  FakeOutput,
  harnessEnv,
  hermeticPath,
  plantStub,
  plantWindowsTools,
  runCli,
  seedCatalogCache,
  systemRootEnv,
  waitForListener,
  withFetch,
  withTestEnv,
} from "./helpers.mjs";

const box = withTestEnv("aiand-config-drift-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
  process.env.AIAND_API_KEY = "sk-drift-test-key";
  process.env.AIAND_BASE_URL = CLOSED_URL;
  process.env.AIAND_ALLOW_KEY_TO = CLOSED_URL;
  process.env.AIAND_CLAUDE_RELOAD_MS = "0";
  process.env.NO_COLOR = "1";
  const bin = join(dir, "stub-bin");
  plantStub(bin, "claude");
  plantStub(bin, "opencode");
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
});

const { parseVerbosity, resolveVerbosity } = await import("../dist/cli/verbosity.js");
const { readScopedCatalogCache, writeScopedCatalogCache } = await import(
  "../dist/agents/catalog.js"
);
const { requireSignedInCatalog, resolveSignedInCatalog } = await import("../dist/agents/setup.js");
const { buildComplianceContext, inspectAgentCompliance, inspectAllCompliance, pruneAgentPicker } =
  await import("../dist/agents/compliance.js");
const { formatDriftNotice, runPreLaunchComplianceCheck } = await import(
  "../dist/agents/drift-ui.js"
);
const { claudeAdapter } = await import("../dist/agents/claude/adapter.js");
const { opencodeAdapter } = await import("../dist/agents/opencode/adapter.js");
const { run: runSync } = await import("../dist/commands/sync.js");

const ERGO = "amazon-fmr/ergo";
const MUSE = "meta/muse-spark-open";
const KIMI = "moonshotai/kimi-k3";
const DEEPSEEK = "deepseek-ai/deepseek-v4.1-flash-1017";

const ALL_MODELS = [
  catalogModel(MUSE, { context_window: 262144, capabilities: ["tool_calling", "vision"] }),
  catalogModel(ERGO, { context_window: 262144, capabilities: ["tool_calling"] }),
  catalogModel(KIMI, { context_window: 262144, capabilities: ["tool_calling", "vision"] }),
  catalogModel(DEEPSEEK, { context_window: 262144, capabilities: ["tool_calling"] }),
];
const NON_CHINESE = ALL_MODELS.filter((m) => m.id === MUSE || m.id === ERGO);
const EMPTY_POLICY = { settings: {}, sources: {} };

const claudeSettingsPath = () => join(process.env.CLAUDE_CONFIG_DIR, "settings.json");
const SYNC_POLICY_USER_KEY = "HKCU\\Software\\Policies\\aiand\\cli";
const SYNC_POLICY_MACHINE_KEY = "HKLM\\Software\\Policies\\aiand\\cli";

function bytesUnder(root) {
  const files = {};
  if (!existsSync(root)) return files;
  const walk = (dir, prefix = "") => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, `${prefix}${entry.name}/`);
      else if (entry.isFile()) {
        files[`${prefix}${entry.name}`] = readFileSync(path).toString("base64");
      }
    }
  };
  walk(root);
  return files;
}

function managedBytes(fixture) {
  return {
    home: bytesUnder(fixture.home),
    config: bytesUnder(fixture.cfg),
    claude: bytesUnder(fixture.claudeHome),
  };
}

function managedSyncCli(language = "en") {
  const root = mkdtempSync(join(process.env.AIAND_HOME, "allowed-agents-sync-"));
  const home = join(root, "home");
  const cfg = join(root, "config");
  const claudeHome = join(root, "claude");
  const bin = join(root, "bin");
  const sysroot = join(root, "sysroot");
  const policyFile = join(root, "allowed-agents.json");
  mkdirSync(home, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });
  plantStub(bin, "claude");
  const setAllowedAgents = (allowedAgents) => {
    writeFileSync(policyFile, JSON.stringify({ allowedAgents }));
  };
  setAllowedAgents(["claude", "opencode"]);
  plantWindowsTools(sysroot, {
    "System32/reg.exe": `
const { readFileSync } = await import("node:fs");
const hive = process.argv[3];
if (hive === ${JSON.stringify(SYNC_POLICY_USER_KEY)}) process.exit(1);
if (hive === ${JSON.stringify(SYNC_POLICY_MACHINE_KEY)}) {
  const { allowedAgents } = JSON.parse(readFileSync(process.env.AIAND_TEST_ALLOWED_AGENTS_FILE, "utf8"));
  process.stdout.write("\\r\\n" + ${JSON.stringify(SYNC_POLICY_MACHINE_KEY)} + "\\r\\n    allowedAgents    REG_MULTI_SZ    " + allowedAgents.join("\\\\0") + "\\r\\n");
  process.exit(0);
}
process.exit(2);
`,
  });
  const policyPlatformPreload = `--import=${
    pathToFileURL(join(import.meta.dirname, "fake-platform.mjs")).href
  }`;
  const env = cliEnv({
    AIAND_HOME: home,
    AIAND_CONFIG_DIR: cfg,
    CLAUDE_CONFIG_DIR: claudeHome,
    COPILOT_HOME: join(home, ".copilot"),
    HOME: home,
    USERPROFILE: home,
    AIAND_API_KEY: FAKE_API_KEY,
    AIAND_ALLOW_KEY_TO: CLOSED_URL,
    AIAND_AUTH_URL: CLOSED_URL,
    AIAND_BASE_URL: CLOSED_URL,
    AIAND_CLAUDE_RELOAD_MS: "0",
    AIAND_KEY_STORAGE: "plaintext",
    AIAND_LANG: language,
    AIAND_PROFILE: undefined,
    AIAND_TEST_ALLOW_NETWORK: undefined,
    AIAND_TEST_ALLOWED_AGENTS_FILE: policyFile,
    AIAND_TEST_PLATFORM: undefined,
    AIAND_TEST_POLICY_PLATFORM: "win32",
    NODE_OPTIONS: [process.env.NODE_OPTIONS, policyPlatformPreload].filter(Boolean).join(" "),
    NO_COLOR: "1",
    PATH: hermeticPath(bin, dirname(process.execPath), "/usr/bin", "/bin"),
    ...systemRootEnv(sysroot),
  });
  seedCatalogCache(cfg, { models: ALL_MODELS, apiKey: FAKE_API_KEY });
  return { root, home, cfg, claudeHome, env, setAllowedAgents };
}

async function wireManagedClaude(fixture) {
  const settingsPath = join(fixture.claudeHome, "settings.json");
  const userSettings = {
    theme: "dark",
    env: { USER_OWNED_SETTING: "keep-me" },
    permissions: { allow: ["Read"] },
  };
  writeFileSync(settingsPath, `${JSON.stringify(userSettings, null, 2)}\n`);
  const on = await runCli(["claude", "on", "--model", ERGO], {
    env: fixture.env,
    stdin: "ignore",
  });
  assert.equal(on.code, 0, on.stderr);
  return userSettings;
}

async function runSyncJson(argv, loadedPolicy) {
  const captured = captureStdio();
  process.exitCode = 0;
  try {
    await runSync([...argv, "--json"], { readPolicy: async () => loadedPolicy });
    return {
      code: process.exitCode ?? 0,
      report: JSON.parse(captured.log.out.join("")),
      stderr: captured.log.err.join(""),
    };
  } finally {
    captured.restore();
    process.exitCode = 0;
  }
}

beforeEach(() => {
  rmSync(process.env.AIAND_CONFIG_DIR, { recursive: true, force: true });
  rmSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true, force: true });
  rmSync(process.env.AIAND_HOME, { recursive: true, force: true });
  mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
  mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  mkdirSync(process.env.AIAND_HOME, { recursive: true });
});

describe("verbosity resolution", () => {
  test("follows precedence: flags > AIAND_VERBOSITY > policy > profile > normal", () => {
    assert.equal(resolveVerbosity({ env: {} }), "normal");
    assert.equal(resolveVerbosity({ profileVerbosity: "quiet", env: {} }), "quiet");
    assert.equal(
      resolveVerbosity({ policyVerbosity: "verbose", profileVerbosity: "quiet", env: {} }),
      "verbose",
    );
    assert.equal(
      resolveVerbosity({
        policyVerbosity: "verbose",
        profileVerbosity: "normal",
        env: { AIAND_VERBOSITY: "quiet" },
      }),
      "quiet",
    );
    assert.equal(
      resolveVerbosity({
        flagVerbose: true,
        policyVerbosity: "quiet",
        env: { AIAND_VERBOSITY: "quiet" },
      }),
      "verbose",
    );
    assert.equal(
      resolveVerbosity({ flagQuiet: true, env: { AIAND_VERBOSITY: "verbose" } }),
      "quiet",
    );
  });

  test("rejects conflicting flags and invalid verbosity values", () => {
    assert.throws(
      () => resolveVerbosity({ flagQuiet: true, flagVerbose: true, env: {} }),
      /Pass either --quiet or --verbose/,
    );
    assert.throws(() => parseVerbosity("loud", "test"), /Invalid verbosity "loud"/);
  });
});

describe("key-scoped catalog cache", () => {
  test("never falls back to unauthenticated public cache and isolates keys", async () => {
    seedCatalogCache(process.env.AIAND_CONFIG_DIR, {
      baseUrl: CLOSED_URL,
      models: ALL_MODELS,
      skipScoped: true,
    });
    // Offline with only public model-catalog.json must fail closed.
    assert.equal(await resolveSignedInCatalog("sk-key-a", CLOSED_URL), null);
    await assert.rejects(
      () => requireSignedInCatalog("sk-key-a", CLOSED_URL),
      /Could not reach the gateway to verify your organization's allowed models/,
    );

    // Writing key A's scoped cache makes key A work offline, never key B.
    await writeScopedCatalogCache("sk-key-a", CLOSED_URL, NON_CHINESE, true);
    const cachedA = await readScopedCatalogCache("sk-key-a", CLOSED_URL);
    assert.equal(cachedA?.policyRestricted, true);
    assert.deepEqual(
      cachedA?.models.map((m) => m.id),
      [MUSE, ERGO],
    );
    assert.equal(await readScopedCatalogCache("sk-key-b", CLOSED_URL), null);
  });

  test("reads X-Aiand-Model-Policy: restricted from live /v1/models", async () => {
    await withFetch(
      async () =>
        new Response(JSON.stringify({ object: "list", data: NON_CHINESE }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-aiand-model-policy": "restricted",
          },
        }),
      async () => {
        const res = await requireSignedInCatalog("sk-live-key", "https://api.aiand.com");
        assert.equal(res.policyRestricted, true);
        assert.equal(res.fromCache, false);
        assert.equal(res.models.length, 2);
      },
    );
  });
});

describe("compliance inspection and 5-case reassuring workflow", () => {
  async function wireClaudeWithBlockedSubslots() {
    await claudeAdapter.enable({
      apiKey: process.env.AIAND_API_KEY,
      model: ERGO,
      pinModel: true,
      catalog: ALL_MODELS,
      baseUrl: CLOSED_URL,
    });
    const settings = JSON.parse(readFileSync(claudeSettingsPath(), "utf8"));
    settings.env.CLAUDE_CODE_SUBAGENT_MODEL = KIMI;
    settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = DEEPSEEK;
    settings.env.CLAUDE_CODE_AUTO_MODE_MODEL = DEEPSEEK;
    writeFileSync(claudeSettingsPath(), JSON.stringify(settings, null, 2));
  }

  test("Case 1 (clean) proceeds immediately and Case 2 (picker-only) prunes silently", async () => {
    await claudeAdapter.enable({
      apiKey: process.env.AIAND_API_KEY,
      model: ERGO,
      pinModel: true,
      catalog: ALL_MODELS,
      baseUrl: CLOSED_URL,
    });
    const ctx = buildComplianceContext(NON_CHINESE, EMPTY_POLICY, true);

    // Picker has Kimi + DeepSeek, but all 6 active slots are on ERGO (allowed).
    const pickerDrift = await inspectAgentCompliance(claudeAdapter, ctx);
    assert.equal(pickerDrift?.state, "drifted");
    assert.equal(pickerDrift?.blockedSlots.length, 0);
    assert.deepEqual(pickerDrift?.prunedPickerModels, [KIMI, DEEPSEEK]);

    const output = new FakeOutput();
    const res = await runPreLaunchComplianceCheck({
      adapter: claudeAdapter,
      compliance: pickerDrift,
      ctx,
      verbosity: "normal",
      io: { interactive: false, output },
    });
    assert.equal(res.proceeded, true);
    assert.equal(output.text, "", "silent prune in normal mode");

    // Now Case 1: clean!
    const clean = await inspectAgentCompliance(claudeAdapter, ctx);
    assert.equal(clean?.state, "verified");
    assert.deepEqual(clean?.prunedPickerModels, []);
  });

  test("Case 2 under verbose prints pruned picker models", async () => {
    await claudeAdapter.enable({
      apiKey: process.env.AIAND_API_KEY,
      model: ERGO,
      pinModel: true,
      catalog: ALL_MODELS,
      baseUrl: CLOSED_URL,
    });
    const ctx = buildComplianceContext(NON_CHINESE, EMPTY_POLICY, true);
    const pickerDrift = await inspectAgentCompliance(claudeAdapter, ctx);
    const output = new FakeOutput();
    const res = await runPreLaunchComplianceCheck({
      adapter: claudeAdapter,
      compliance: pickerDrift,
      ctx,
      verbosity: "verbose",
      io: { interactive: false, output },
    });
    assert.equal(res.proceeded, true);
    assert.match(output.text, /Pruned 2 disallowed picker model/);
  });

  test("Case 3 (NEC Ergo): inline Show full details toggle then 1-Enter heals all 6 slots", async () => {
    await wireClaudeWithBlockedSubslots();
    seedCatalogCache(process.env.AIAND_CONFIG_DIR, {
      baseUrl: CLOSED_URL,
      models: NON_CHINESE,
      apiKey: process.env.AIAND_API_KEY,
      policyRestricted: true,
    });
    const ctx = buildComplianceContext(NON_CHINESE, EMPTY_POLICY, true);
    const compliance = await inspectAgentCompliance(claudeAdapter, ctx);
    assert.equal(compliance?.primaryAllowed, true);
    assert.equal(compliance?.blockedSlots.length, 3);
    assert.equal(compliance?.reason, "org_policy");

    const input = new FakeInput();
    const output = new FakeOutput();
    const pending = runPreLaunchComplianceCheck({
      adapter: claudeAdapter,
      compliance,
      ctx,
      verbosity: "normal",
      io: { interactive: true, input, output },
    });

    // Menu options: [0] Update all to ERGO, [1] Choose another, [2] Show full details, [3] Cancel
    await waitForListener(input);
    input.send("\x1b[B");
    input.send("\x1b[B");
    input.send("\r"); // Select "Show full details" -> expands inline to verbose
    await waitForListener(input);
    input.send("\r"); // Confirm default "Update all Claude Code slots to amazon-fmr/ergo and launch"

    const result = await pending;
    assert.equal(result.proceeded, true);
    assert.equal(result.updatedModel, ERGO);
    assert.match(output.text, /Blocked slots \(would fail with 403\)/);
    assert.match(output.text, /All \d+ Claude Code slots verified on amazon-fmr\/ergo/);

    const after = await inspectAgentCompliance(claudeAdapter, ctx);
    assert.equal(after?.state, "verified");
  });

  test("Case 4 (primary model blocked): allowed-only picker updates all slots", async () => {
    await claudeAdapter.enable({
      apiKey: process.env.AIAND_API_KEY,
      model: KIMI,
      pinModel: true,
      catalog: ALL_MODELS,
      baseUrl: CLOSED_URL,
    });
    seedCatalogCache(process.env.AIAND_CONFIG_DIR, {
      baseUrl: CLOSED_URL,
      models: NON_CHINESE,
      apiKey: process.env.AIAND_API_KEY,
      policyRestricted: true,
    });
    const ctx = buildComplianceContext(NON_CHINESE, EMPTY_POLICY, true);
    const compliance = await inspectAgentCompliance(claudeAdapter, ctx);
    assert.equal(compliance?.primaryAllowed, false);

    const input = new FakeInput();
    const output = new FakeOutput();
    const pending = runPreLaunchComplianceCheck({
      adapter: claudeAdapter,
      compliance,
      ctx,
      verbosity: "quiet",
      io: { interactive: true, input, output },
    });
    await waitForListener(input);
    input.send("\r"); // Picks top allowed default (MUSE)
    const result = await pending;
    assert.equal(result.proceeded, true);
    assert.equal(result.updatedModel, MUSE);
    assert.equal((await inspectAgentCompliance(claudeAdapter, ctx))?.state, "verified");
  });

  test("Case 3 choose-another-model and cancel, plus Case 4 Show full details and inspectAllCompliance", async () => {
    await wireClaudeWithBlockedSubslots();
    seedCatalogCache(process.env.AIAND_CONFIG_DIR, {
      baseUrl: CLOSED_URL,
      models: NON_CHINESE,
      apiKey: process.env.AIAND_API_KEY,
      policyRestricted: true,
    });
    const ctx = buildComplianceContext(NON_CHINESE, EMPTY_POLICY, true);
    const all = await inspectAllCompliance(ctx, [claudeAdapter]);
    assert.equal(all.get("claude")?.state, "drifted");
    const compliance = all.get("claude");

    // Cancel without launching: menu index [3]
    const cancelIn = new FakeInput();
    const cancelPending = runPreLaunchComplianceCheck({
      adapter: claudeAdapter,
      compliance,
      ctx,
      verbosity: "normal",
      io: { interactive: true, input: cancelIn, output: new FakeOutput() },
    });
    await waitForListener(cancelIn);
    cancelIn.send("q");
    assert.equal((await cancelPending).proceeded, false);

    // Choose a different allowed model: menu index [1] -> pick second model (MUSE)
    const chooseIn = new FakeInput();
    const chooseOut = new FakeOutput();
    const choosePending = runPreLaunchComplianceCheck({
      adapter: claudeAdapter,
      compliance,
      ctx,
      verbosity: "normal",
      io: { interactive: true, input: chooseIn, output: chooseOut },
    });
    await waitForListener(chooseIn);
    chooseIn.send("\x1b[B");
    chooseIn.send("\r"); // "Choose a different allowed model…"
    await waitForListener(chooseIn);
    chooseIn.send("\x1b[B");
    chooseIn.send("\r"); // Pick MUSE
    const chosenRes = await choosePending;
    assert.equal(chosenRes.proceeded, true);
    assert.equal(chosenRes.updatedModel, MUSE);

    // Case 4: primary blocked -> Show full details -> pick default
    await claudeAdapter.enable({
      apiKey: process.env.AIAND_API_KEY,
      model: KIMI,
      pinModel: true,
      catalog: ALL_MODELS,
      baseUrl: CLOSED_URL,
    });
    const c4 = await inspectAgentCompliance(claudeAdapter, ctx);
    const in4 = new FakeInput();
    const out4 = new FakeOutput();
    const p4 = runPreLaunchComplianceCheck({
      adapter: claudeAdapter,
      compliance: c4,
      ctx,
      verbosity: "normal",
      io: { interactive: true, input: in4, output: out4 },
    });
    await waitForListener(in4);
    in4.send("\x1b[B");
    in4.send("\x1b[B");
    in4.send("\r"); // "Show full details"
    await waitForListener(in4);
    in4.send("\r"); // Pick top allowed (MUSE)
    assert.equal((await p4).updatedModel, MUSE);
    assert.match(out4.text, /Blocked slots \(would fail with 403\)/);
  });

  test("Case 5: non-interactive CI fails closed; zero allowed models hard-fails", async () => {
    await wireClaudeWithBlockedSubslots();
    const ctx = buildComplianceContext(NON_CHINESE, EMPTY_POLICY, true);
    const compliance = await inspectAgentCompliance(claudeAdapter, ctx);

    await assert.rejects(
      () =>
        runPreLaunchComplianceCheck({
          adapter: claudeAdapter,
          compliance,
          ctx,
          verbosity: "quiet",
          io: { interactive: false, output: new FakeOutput() },
        }),
      (error) =>
        /blocked by your organization's model policy/.test(error.message) &&
        /aiand sync --model amazon-fmr\/ergo/.test(error.hint),
    );

    const emptyCtx = buildComplianceContext([], EMPTY_POLICY, true);
    const emptyCompliance = await inspectAgentCompliance(claudeAdapter, emptyCtx);
    await assert.rejects(
      () =>
        runPreLaunchComplianceCheck({
          adapter: claudeAdapter,
          compliance: emptyCompliance,
          ctx: emptyCtx,
          verbosity: "quiet",
          io: { interactive: true, output: new FakeOutput() },
        }),
      /No tool-calling models are currently allowed/,
    );
  });

  test("OpenCode modelSlots, inspectPicker, and authenticated refreshModels filter to allowed catalog", async () => {
    seedCatalogCache(process.env.AIAND_CONFIG_DIR, {
      baseUrl: CLOSED_URL,
      models: ALL_MODELS,
      opencodeModels: Object.fromEntries(ALL_MODELS.map((m) => [m.id, { id: m.id, name: m.id }])),
      apiKey: process.env.AIAND_API_KEY,
    });
    await opencodeAdapter.enable({
      apiKey: process.env.AIAND_API_KEY,
      model: ERGO,
      pinModel: true,
      catalog: ALL_MODELS,
      baseUrl: CLOSED_URL,
    });
    const ctx = buildComplianceContext(NON_CHINESE, EMPTY_POLICY, true);
    const before = await inspectAgentCompliance(opencodeAdapter, ctx);
    assert.equal(before?.state, "drifted");
    assert.deepEqual(before?.prunedPickerModels.sort(), [DEEPSEEK, KIMI]);

    await pruneAgentPicker(opencodeAdapter, NON_CHINESE);
    const after = await inspectAgentCompliance(opencodeAdapter, ctx);
    assert.equal(after?.state, "verified");
    const slots = await opencodeAdapter.modelSlots();
    assert.equal(slots?.slots[0]?.model, ERGO);
  });

  test("formatDriftNotice scales across quiet, normal (retired vs policy), and verbose", async () => {
    await wireClaudeWithBlockedSubslots();
    const managedPolicy = {
      settings: { allowedModels: [ERGO] },
      sources: { allowedModels: "/etc/aiand/policy.json" },
    };
    const managedCtx = buildComplianceContext(ALL_MODELS, managedPolicy, false);
    const managed = await inspectAgentCompliance(claudeAdapter, managedCtx);
    assert.equal(managed?.reason, "managed_policy");
    assert.match(
      formatDriftNotice(claudeAdapter, managed, "quiet").join("\n"),
      /3 slots blocked by managed policy/,
    );
    assert.match(
      formatDriftNotice(claudeAdapter, managed, "normal").join("\n"),
      /Blocked slots \(3\)/,
    );
    assert.match(
      formatDriftNotice(claudeAdapter, managed, "verbose").join("\n"),
      /CLAUDE_CODE_SUBAGENT_MODEL/,
    );

    const retiredCtx = buildComplianceContext(NON_CHINESE, EMPTY_POLICY, false);
    const retired = await inspectAgentCompliance(claudeAdapter, retiredCtx);
    assert.equal(retired?.reason, "retired");
    assert.match(
      formatDriftNotice(claudeAdapter, retired, "normal").join("\n"),
      /Model unavailable/,
    );
  });
});

describe("aiand sync and status compliance CLI", () => {
  test("sync --check, --dry-run, --yes, --json, and claude status policy proof", async () => {
    const bin = join(box.dir, "bin");
    plantStub(bin, "claude");
    const env = {
      ...harnessEnv(),
      AIAND_HOME: process.env.AIAND_HOME,
      AIAND_CONFIG_DIR: process.env.AIAND_CONFIG_DIR,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      AIAND_API_KEY: process.env.AIAND_API_KEY,
      AIAND_BASE_URL: CLOSED_URL,
      AIAND_ALLOW_KEY_TO: CLOSED_URL,
      AIAND_CLAUDE_RELOAD_MS: "0",
      NO_COLOR: "1",
      PATH: `${bin}${delimiter}${process.env.PATH}`,
    };

    // Wire Claude with all models, then restrict the org catalog to NON_CHINESE.
    seedCatalogCache(process.env.AIAND_CONFIG_DIR, {
      baseUrl: CLOSED_URL,
      models: ALL_MODELS,
      apiKey: process.env.AIAND_API_KEY,
    });
    const on = await runCli(["claude", "on", "--model", ERGO], { env });
    assert.equal(on.code, 0, on.stderr);
    const settings = JSON.parse(readFileSync(claudeSettingsPath(), "utf8"));
    settings.env.CLAUDE_CODE_SUBAGENT_MODEL = KIMI;
    settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = DEEPSEEK;
    writeFileSync(claudeSettingsPath(), JSON.stringify(settings, null, 2));

    seedCatalogCache(process.env.AIAND_CONFIG_DIR, {
      baseUrl: CLOSED_URL,
      models: NON_CHINESE,
      apiKey: process.env.AIAND_API_KEY,
      policyRestricted: true,
    });

    // `claude status` shows policy needs sync + per-slot ✓ allowed / ✗ blocked.
    const st = await runCli(["claude", "status"], { env });
    assert.equal(st.code, 0, st.stderr);
    assert.match(st.stdout, /policy\s+needs sync/);
    assert.match(st.stdout, /✓ allowed/);
    assert.match(st.stdout, /✗ blocked/);

    // `sync --check --json` exits 1 and reports blocked slots.
    const check = await runCli(["sync", "--check", "--json"], { env });
    assert.equal(check.code, 1);
    const checkBody = JSON.parse(check.stdout);
    assert.equal(checkBody.compliant, false);
    assert.equal(checkBody.agents[0].agent, "claude");
    assert.equal(checkBody.agents[0].action, "drifted");
    assert.equal(checkBody.agents[0].compliance.blockedSlots.length, 2);

    // `sync --dry-run --json` previews without touching settings.json.
    const dry = await runCli(["sync", "--dry-run", "--json"], { env });
    assert.equal(dry.code, 0, dry.stderr);
    assert.equal(JSON.parse(dry.stdout).agents[0].action, "would-update");
    assert.equal(
      JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).env.CLAUDE_CODE_SUBAGENT_MODEL,
      KIMI,
    );

    // `sync --yes --verbose` heals all slots + prints verified receipt.
    const synced = await runCli(["sync", "--yes", "--verbose"], { env });
    assert.equal(synced.code, 0, synced.stderr);
    assert.match(synced.stdout, /All \d+ Claude Code slots verified on amazon-fmr\/ergo/);

    // `sync --check --json` now exits 0 and compliant: true!
    const cleanCheck = await runCli(["sync", "--check", "--json"], { env });
    assert.equal(cleanCheck.code, 0, cleanCheck.stderr);
    assert.equal(JSON.parse(cleanCheck.stdout).compliant, true);

    // `config set verbosity verbose` persists cleanly.
    const setV = await runCli(["config", "set", "verbosity", "verbose"], { env });
    assert.equal(setV.code, 0, setV.stderr);
    const showCfg = await runCli(["config"], { env });
    assert.match(showCfg.stdout, /verbosity\s+verbose/);
  });

  test("Copilot sync prunes picker drift through the real CLI", async () => {
    const copilotHome = join(box.dir, "copilot-picker-home");
    const providersPath = join(copilotHome, "providers.json");
    const settingsPath = join(copilotHome, "settings.json");
    const bin = join(box.dir, "bin-copilot-picker");
    rmSync(copilotHome, { recursive: true, force: true });
    mkdirSync(copilotHome, { recursive: true });
    plantStub(bin, "copilot");
    const env = {
      ...harnessEnv(),
      HOME: process.env.AIAND_HOME,
      AIAND_HOME: process.env.AIAND_HOME,
      AIAND_CONFIG_DIR: process.env.AIAND_CONFIG_DIR,
      AIAND_API_KEY: process.env.AIAND_API_KEY,
      AIAND_BASE_URL: CLOSED_URL,
      AIAND_ALLOW_KEY_TO: CLOSED_URL,
      COPILOT_HOME: copilotHome,
      NO_COLOR: "1",
      PATH: hermeticPath(bin, "/usr/bin", "/bin"),
    };
    const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
    const copilotEntry = (result) => {
      const entry = JSON.parse(result.stdout).agents.find((row) => row.agent === "copilot");
      assert.ok(entry, result.stdout);
      return entry;
    };

    writeJson(providersPath, {
      providers: [
        {
          name: "fireworks",
          type: "openai",
          baseUrl: "https://api.fireworks.ai/inference/v1",
          apiKey: "sk-test-foreign-fireworks",
        },
        {
          name: "openrouter",
          type: "openai",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "sk-test-foreign-openrouter",
        },
      ],
      models: [
        { id: "kimi", provider: "fireworks", wireModel: "kimi-k2", name: "Kimi" },
        {
          id: "foreign-after",
          provider: "openrouter",
          wireModel: "foreign-after-wire",
          name: "Foreign after",
        },
      ],
      unrelated: { keep: true },
    });
    writeJson(settingsPath, { theme: "dark", model: "gpt-5.1" });
    seedCatalogCache(process.env.AIAND_CONFIG_DIR, {
      baseUrl: CLOSED_URL,
      models: ALL_MODELS,
      apiKey: process.env.AIAND_API_KEY,
    });

    const on = await runCli(["copilot", "on", "--model", ERGO], { env });
    assert.equal(on.code, 0, on.stderr);
    const cleanCheck = await runCli(["sync", "--check", "--json"], { env });
    assert.equal(cleanCheck.code, 0, cleanCheck.stderr);
    assert.equal(JSON.parse(cleanCheck.stdout).compliant, true);
    assert.equal(copilotEntry(cleanCheck).action, "verified");
    assert.equal(copilotEntry(cleanCheck).compliance.state, "verified");
    const cleanStatus = await runCli(["copilot", "status", "--json"], { env });
    assert.equal(cleanStatus.code, 0, cleanStatus.stderr);
    assert.equal(JSON.parse(cleanStatus.stdout).compliance.state, "verified");

    seedCatalogCache(process.env.AIAND_CONFIG_DIR, {
      baseUrl: CLOSED_URL,
      models: NON_CHINESE,
      apiKey: process.env.AIAND_API_KEY,
      policyRestricted: true,
    });
    const driftedCheck = await runCli(["sync", "--check", "--json"], { env });
    assert.equal(driftedCheck.code, 1, driftedCheck.stderr);
    const driftedEntry = copilotEntry(driftedCheck);
    assert.equal(driftedEntry.action, "drifted");
    assert.equal(driftedEntry.model, ERGO);
    assert.equal(driftedEntry.compliance.state, "drifted");
    assert.equal(driftedEntry.compliance.stalePicker, true);
    assert.deepEqual(driftedEntry.compliance.prunedPickerModels, [KIMI, DEEPSEEK]);
    assert.deepEqual(driftedEntry.compliance.blockedSlots, []);
    assert.equal(driftedEntry.compliance.primaryModel, ERGO);
    assert.equal(driftedEntry.compliance.primaryAllowed, true);
    const driftedStatus = await runCli(["copilot", "status", "--json"], { env });
    assert.equal(driftedStatus.code, 0, driftedStatus.stderr);
    assert.equal(JSON.parse(driftedStatus.stdout).compliance.state, "drifted");

    const beforePrune = JSON.parse(readFileSync(providersPath, "utf8"));
    const settingsBeforePrune = readFileSync(settingsPath);
    const synced = await runCli(["sync", "--yes", "--json"], { env });
    assert.equal(synced.code, 0, synced.stderr);
    assert.equal(copilotEntry(synced).action, "picker-pruned");
    const afterPrune = JSON.parse(readFileSync(providersPath, "utf8"));
    assert.deepEqual(afterPrune.providers, beforePrune.providers);
    assert.deepEqual(
      afterPrune.models.filter((row) => row.provider !== "aiand"),
      beforePrune.models.filter((row) => row.provider !== "aiand"),
    );
    assert.deepEqual(
      afterPrune.models.filter((row) => row.provider === "aiand").map((row) => row.id),
      [MUSE, ERGO],
    );
    assert.equal(afterPrune.models.length, beforePrune.models.length - 2);
    assert.deepEqual(afterPrune.unrelated, { keep: true });
    assert.equal(readFileSync(settingsPath).equals(settingsBeforePrune), true);
    assert.equal(JSON.parse(readFileSync(settingsPath, "utf8")).model, `aiand/${ERGO}`);

    const verifiedCheck = await runCli(["sync", "--check", "--json"], { env });
    assert.equal(verifiedCheck.code, 0, verifiedCheck.stderr);
    assert.equal(copilotEntry(verifiedCheck).action, "verified");
    assert.equal(copilotEntry(verifiedCheck).compliance.state, "verified");
    const verifiedStatus = await runCli(["copilot", "status", "--json"], { env });
    assert.equal(verifiedStatus.code, 0, verifiedStatus.stderr);
    assert.equal(JSON.parse(verifiedStatus.stdout).compliance.state, "verified");

    const stableBytes = readFileSync(providersPath);
    const stableStat = statSync(providersPath, { bigint: true });
    const secondApply = await runCli(["sync", "--yes", "--json"], { env });
    assert.equal(secondApply.code, 0, secondApply.stderr);
    assert.equal(copilotEntry(secondApply).action, "verified");
    const afterSecondApply = statSync(providersPath, { bigint: true });
    assert.equal(afterSecondApply.mtimeNs, stableStat.mtimeNs);
    assert.equal(afterSecondApply.ino, stableStat.ino);
    assert.equal(readFileSync(providersPath).equals(stableBytes), true);
  });

  test("Hermes sync prunes picker drift through the real CLI", async () => {
    const root = join(box.dir, "hermes-picker-sync");
    const hostHome = join(root, "home");
    const aiandHome = join(root, "aiand-home");
    const cfg = join(root, "cfg");
    const hermesHome = join(root, "hermes-home");
    const bin = join(root, "bin");
    rmSync(root, { recursive: true, force: true });
    for (const directory of [hostHome, aiandHome, cfg, hermesHome, bin]) {
      mkdirSync(directory, { recursive: true });
    }
    plantStub(bin, "hermes");
    const env = cliEnv({
      ...harnessEnv(),
      HOME: hostHome,
      USERPROFILE: hostHome,
      AIAND_HOME: aiandHome,
      AIAND_CONFIG_DIR: cfg,
      HERMES_HOME: hermesHome,
      AIAND_API_KEY: FAKE_API_KEY,
      AIAND_AUTH_URL: CLOSED_URL,
      AIAND_BASE_URL: CLOSED_URL,
      AIAND_ALLOW_KEY_TO: CLOSED_URL,
      AIAND_KEY_STORAGE: "plaintext",
      AIAND_PROFILE: undefined,
      NO_COLOR: "1",
      PATH: hermeticPath(bin, dirname(process.execPath), "/usr/bin", "/bin"),
    });
    const configPath = join(hermesHome, "config.yaml");
    const envPath = join(hermesHome, ".env");
    const providerDir = join(hermesHome, "plugins", "model-providers", "aiand");
    const initPyPath = join(providerDir, "__init__.py");
    const pluginYamlPath = join(providerDir, "plugin.yaml");
    const foreignPluginPath = join(
      hermesHome,
      "plugins",
      "model-providers",
      "foreign",
      "provider.py",
    );
    const addedPath = join(cfg, "snapshots", "hermes", "added.json");
    const manifestPath = join(cfg, "snapshots", "hermes", "latest.json");
    const hermesCatalog = NON_CHINESE.map((model) => ({
      ...model,
      reasoning_efforts: model.id === ERGO ? ["low", "high"] : ["medium"],
    }));
    const allowedIds = hermesCatalog.map((model) => model.id);
    const hermesEntry = (result) => {
      const entry = JSON.parse(result.stdout).agents.find((row) => row.agent === "hermes");
      assert.ok(entry, result.stdout);
      return entry;
    };

    mkdirSync(dirname(foreignPluginPath), { recursive: true });
    writeFileSync(foreignPluginPath, "# foreign plugin bytes\n");
    writeFileSync(envPath, "USER_KEY=keep\r\n# isolated env comment\r\n");
    writeFileSync(
      configPath,
      [
        "# Hermes CLI preamble",
        "providers:  # preserve provider mapping",
        "  foreign:",
        "    name: foreign",
        `    base_url: "${CLOSED_URL}/foreign"`,
        '    models: ["foreign/model"]  # preserve foreign picker',
        "model:",
        '  provider: "auto"  # preserve provider comment',
        '  default: "user-model"  # preserve selected-model comment',
        "preferences:",
        "  theme: dark",
        "# unterminated final comment",
      ].join("\r\n"),
    );
    seedCatalogCache(cfg, { baseUrl: CLOSED_URL, models: hermesCatalog, apiKey: FAKE_API_KEY });

    const on = await runCli(["hermes", "on", "--model", ERGO], { env, stdin: "ignore" });
    assert.equal(on.code, 0, `${on.stderr}\n${on.stdout}`);
    const modelsLine = `    models: ${JSON.stringify(allowedIds)}  # owned picker comment`;
    const fallbackLine = `    fallback_models=(${allowedIds.map((id) => JSON.stringify(id)).join(", ")}),  # fallback comment`;
    const cleanConfig = readFileSync(configPath, "utf8").replace(
      `    models: ["${ERGO}"]`,
      modelsLine,
    );
    const cleanPlugin = readFileSync(initPyPath, "utf8").replace(
      `    fallback_models=("${ERGO}",),`,
      fallbackLine,
    );
    writeFileSync(configPath, cleanConfig);
    writeFileSync(initPyPath, cleanPlugin);
    const reasoningBefore = cleanPlugin.match(/^AIAND_REASONING_LEVELS = .*$/m)?.[0];
    assert.ok(reasoningBefore?.includes('"low","high"'));

    const cleanCheck = await runCli(["sync", "--check", "--json"], { env, stdin: "ignore" });
    assert.equal(cleanCheck.code, 0, cleanCheck.stderr);
    assert.equal(JSON.parse(cleanCheck.stdout).compliant, true);
    assert.equal(hermesEntry(cleanCheck).action, "verified");
    assert.equal(hermesEntry(cleanCheck).compliance.state, "verified");
    const cleanStatus = await runCli(["hermes", "status", "--json"], { env, stdin: "ignore" });
    assert.equal(cleanStatus.code, 0, cleanStatus.stderr);
    assert.equal(JSON.parse(cleanStatus.stdout).state, "on");
    assert.equal(JSON.parse(cleanStatus.stdout).compliance.state, "verified");

    const disallowed = "retired/hermes-picker-model";
    const staleModelsLine = `    models: ${JSON.stringify([allowedIds[0], disallowed, allowedIds[1]])}  # owned picker comment`;
    const staleFallbackLine = `    fallback_models=(${[allowedIds[0], disallowed, allowedIds[1]].map((id) => JSON.stringify(id)).join(", ")}),  # fallback comment`;
    const staleConfig = cleanConfig.replace(modelsLine, staleModelsLine);
    const stalePlugin = cleanPlugin.replace(fallbackLine, staleFallbackLine);
    writeFileSync(configPath, staleConfig);
    writeFileSync(initPyPath, stalePlugin);
    const beforeCheck = [configPath, initPyPath].map((path) => ({
      path,
      bytes: readFileSync(path),
      stat: statSync(path, { bigint: true }),
    }));

    const driftedCheck = await runCli(["sync", "--check", "--json"], { env, stdin: "ignore" });
    assert.equal(driftedCheck.code, 1, driftedCheck.stderr);
    assert.equal(JSON.parse(driftedCheck.stdout).compliant, false);
    const driftedEntry = hermesEntry(driftedCheck);
    assert.equal(driftedEntry.action, "drifted");
    assert.equal(driftedEntry.model, ERGO);
    assert.equal(driftedEntry.compliance.stalePicker, true);
    assert.deepEqual(driftedEntry.compliance.prunedPickerModels, [disallowed]);
    assert.equal(driftedEntry.compliance.primaryModel, ERGO);
    assert.equal(driftedEntry.compliance.primaryAllowed, true);
    assert.deepEqual(driftedEntry.compliance.blockedSlots, []);
    for (const row of beforeCheck) {
      assert.equal(readFileSync(row.path).equals(row.bytes), true, "sync --check wrote bytes");
      const after = statSync(row.path, { bigint: true });
      assert.equal(after.ino, row.stat.ino, "sync --check replaced a managed file");
      assert.equal(after.mtimeNs, row.stat.mtimeNs, "sync --check rewrote a managed file");
    }

    const envBefore = readFileSync(envPath);
    const pluginYamlBefore = readFileSync(pluginYamlPath);
    const foreignPluginBefore = readFileSync(foreignPluginPath);
    const addedBefore = readFileSync(addedPath);
    const manifestBefore = readFileSync(manifestPath);
    const synced = await runCli(["sync", "--yes", "--json"], { env, stdin: "ignore" });
    assert.equal(synced.code, 0, synced.stderr);
    assert.equal(hermesEntry(synced).action, "picker-pruned");
    const refreshedConfig = readFileSync(configPath, "utf8");
    const refreshedPlugin = readFileSync(initPyPath, "utf8");
    assert.equal(refreshedConfig, cleanConfig, "only providers.aiand.models changed");
    assert.equal(refreshedPlugin, cleanPlugin, "only fallback_models changed");
    assert.ok(refreshedConfig.includes(modelsLine));
    assert.ok(refreshedPlugin.includes(fallbackLine));
    assert.ok(refreshedConfig.includes(`  default: "${ERGO}"  # preserve selected-model comment`));
    assert.ok(refreshedConfig.includes(`    default_model: "${ERGO}"`));
    assert.ok(refreshedPlugin.includes(reasoningBefore));
    assert.ok(refreshedConfig.includes('    models: ["foreign/model"]  # preserve foreign picker'));
    assert.ok(refreshedConfig.includes("# unterminated final comment"));
    assert.equal(refreshedConfig.endsWith("\n"), cleanConfig.endsWith("\n"));
    assert.equal(readFileSync(envPath).equals(envBefore), true, ".env changed");
    assert.equal(
      readFileSync(pluginYamlPath).equals(pluginYamlBefore),
      true,
      "plugin.yaml changed",
    );
    assert.equal(readFileSync(foreignPluginPath).equals(foreignPluginBefore), true);
    assert.equal(readFileSync(addedPath).equals(addedBefore), true, "AddedState changed");
    assert.equal(readFileSync(manifestPath).equals(manifestBefore), true, "snapshot changed");

    const verifiedCheck = await runCli(["sync", "--check", "--json"], { env, stdin: "ignore" });
    assert.equal(verifiedCheck.code, 0, verifiedCheck.stderr);
    assert.equal(JSON.parse(verifiedCheck.stdout).compliant, true);
    assert.equal(hermesEntry(verifiedCheck).action, "verified");
    assert.equal(hermesEntry(verifiedCheck).compliance.state, "verified");
    const verifiedStatus = await runCli(["hermes", "status", "--json"], { env, stdin: "ignore" });
    assert.equal(verifiedStatus.code, 0, verifiedStatus.stderr);
    assert.equal(JSON.parse(verifiedStatus.stdout).compliance.state, "verified");

    const stable = [configPath, initPyPath].map((path) => ({
      path,
      bytes: readFileSync(path),
      stat: statSync(path, { bigint: true }),
    }));
    const secondApply = await runCli(["sync", "--yes", "--json"], { env, stdin: "ignore" });
    assert.equal(secondApply.code, 0, secondApply.stderr);
    assert.equal(hermesEntry(secondApply).action, "verified");
    for (const row of stable) {
      const after = statSync(row.path, { bigint: true });
      assert.equal(readFileSync(row.path).equals(row.bytes), true);
      assert.equal(after.ino, row.stat.ino);
      assert.equal(after.mtimeNs, row.stat.mtimeNs);
    }
  });

  test("Copilot app sync prunes owned picker drift through the real CLI", async () => {
    const root = join(box.dir, "copilot-app-picker-sync");
    const home = join(root, "home");
    const aiandHome = join(root, "aiand-home");
    const cfg = join(root, "cfg");
    const copilotHome = join(root, "copilot-home");
    const bin = join(root, "bin");
    const sysroot = join(root, "sysroot");
    rmSync(root, { recursive: true, force: true });
    for (const directory of [home, aiandHome, cfg, copilotHome]) {
      mkdirSync(directory, { recursive: true });
    }
    const runningMarker = join(root, "copilot-app-running");
    plantStub(
      bin,
      "pgrep",
      `if [ -f ${JSON.stringify(runningMarker)} ]; then printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"; exit 0; fi\nexit 1`,
    );
    plantStub(bin, "tasklist", "exit 0");
    plantWindowsTools(sysroot, {
      "System32/tasklist.exe": `
const { existsSync } = await import("node:fs");
if (existsSync(${JSON.stringify(runningMarker)})) process.stdout.write("github.exe\\r\\n");
`,
    });
    const env = {
      ...harnessEnv(),
      HOME: home,
      USERPROFILE: home,
      AIAND_HOME: aiandHome,
      AIAND_CONFIG_DIR: cfg,
      COPILOT_HOME: copilotHome,
      AIAND_API_KEY: FAKE_API_KEY,
      AIAND_BASE_URL: CLOSED_URL,
      AIAND_AUTH_URL: CLOSED_URL,
      AIAND_ALLOW_KEY_TO: CLOSED_URL,
      AIAND_KEY_STORAGE: "plaintext",
      AIAND_SYSTEM_PROXY: "0",
      CI: "1",
      NO_COLOR: "1",
      NO_UPDATE_CHECK: "1",
      PATH: hermeticPath(bin, dirname(process.execPath), "/usr/bin", "/bin"),
      ...systemRootEnv(sysroot),
    };
    const dataDb = join(copilotHome, "data.db");
    const db = new DatabaseSync(dataDb);
    db.exec(`
      CREATE TABLE "accounts" (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE "model_providers" (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        type TEXT NOT NULL DEFAULT 'openai',
        settings_json TEXT NOT NULL DEFAULT '{}',
        account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE
      );
      CREATE TABLE "provider_models" (
        id TEXT PRIMARY KEY NOT NULL,
        provider_id TEXT NOT NULL REFERENCES "model_providers"(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        wire_model TEXT,
        display_name TEXT NOT NULL,
        max_prompt_tokens INTEGER,
        max_output_tokens INTEGER,
        wire_api_override TEXT CHECK (wire_api_override IS NULL OR wire_api_override IN ('completions','responses')),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        supported_reasoning_efforts TEXT,
        UNIQUE (provider_id, model_id)
      );
      CREATE INDEX idx_provider_models_provider ON provider_models(provider_id);
      INSERT INTO model_providers (id, name, type, settings_json) VALUES
        ('user-1', 'Fireworks', 'openai', '{"baseUrl":"https://api.fireworks.ai/inference/v1"}'),
        ('aiand-custom', 'ai&', 'openai', '{"baseUrl":"https://api.user.example/v1"}');
      INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name) VALUES
        ('pm-user-1', 'user-1', 'kimi-k2', 'kimi-k2', 'Kimi K2'),
        ('pm-aiand-custom', 'aiand-custom', 'user-model', 'user-model', 'User Model');
    `);
    db.close();

    const query = (sql) => {
      const connection = new DatabaseSync(dataDb, { readOnly: true });
      try {
        return connection.prepare(sql).all();
      } finally {
        connection.close();
      }
    };
    const addedPath = join(cfg, "snapshots", "copilot-app", "added.json");
    const manifestPath = join(cfg, "snapshots", "copilot-app", "latest.json");
    const copilotEntry = (result) => {
      const entry = JSON.parse(result.stdout).agents.find((row) => row.agent === "copilot-app");
      assert.ok(entry, result.stdout);
      return entry;
    };
    const foreignSnapshot = () => ({
      providers: query(
        "SELECT * FROM model_providers WHERE id IN ('user-1', 'aiand-custom') ORDER BY id",
      ),
      models: query(
        "SELECT * FROM provider_models WHERE provider_id IN ('user-1', 'aiand-custom') ORDER BY provider_id, id",
      ),
    });
    seedCatalogCache(cfg, { baseUrl: CLOSED_URL, models: ALL_MODELS, apiKey: FAKE_API_KEY });

    const on = await runCli(["copilot-app", "on", "--model", ERGO], {
      env,
      stdin: "ignore",
    });
    assert.equal(on.code, 0, `${on.stderr}\n${on.stdout}`);
    const providerId = JSON.parse(readFileSync(addedPath, "utf8")).providerId;
    const ownedModels = () =>
      query(
        `SELECT * FROM provider_models WHERE provider_id = '${providerId}' ORDER BY model_id, id`,
      );
    const cleanBytes = readFileSync(dataDb);
    const cleanCheck = await runCli(["sync", "--check", "--json"], { env, stdin: "ignore" });
    assert.equal(cleanCheck.code, 0, cleanCheck.stderr);
    assert.equal(cleanCheck.stdout.length > 0, true);
    assert.equal(copilotEntry(cleanCheck).action, "verified");
    assert.equal(copilotEntry(cleanCheck).compliance.state, "verified");
    const cleanStatus = await runCli(["copilot-app", "status", "--json"], {
      env,
      stdin: "ignore",
    });
    assert.equal(cleanStatus.code, 0, cleanStatus.stderr);
    const cleanStatusBody = JSON.parse(cleanStatus.stdout);
    assert.equal(cleanStatusBody.compliance.state, "verified");
    assert.equal(cleanStatusBody.model, null);
    assert.equal(readFileSync(dataDb).equals(cleanBytes), true);

    const retired = "retired/model";
    const mutation = new DatabaseSync(dataDb);
    mutation
      .prepare(
        `INSERT INTO provider_models (
          id, provider_id, model_id, wire_model, display_name, max_prompt_tokens,
          max_output_tokens, wire_api_override, supported_reasoning_efforts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "pm-retired",
        providerId,
        retired,
        retired,
        "Retired model",
        4096,
        1024,
        "completions",
        '["low"]',
      );
    mutation.close();
    seedCatalogCache(cfg, {
      baseUrl: CLOSED_URL,
      models: NON_CHINESE,
      apiKey: FAKE_API_KEY,
      policyRestricted: true,
    });

    const beforeCheck = readFileSync(dataDb);
    const driftedCheck = await runCli(["sync", "--check", "--json"], { env, stdin: "ignore" });
    assert.equal(driftedCheck.code, 1, driftedCheck.stderr);
    const driftedEntry = copilotEntry(driftedCheck);
    assert.equal(driftedEntry.action, "drifted");
    assert.equal(driftedEntry.compliance.state, "drifted");
    assert.equal(driftedEntry.compliance.stalePicker, true);
    assert.deepEqual(
      [...driftedEntry.compliance.prunedPickerModels].sort(),
      [DEEPSEEK, KIMI, retired].sort(),
    );
    assert.deepEqual(driftedEntry.compliance.blockedSlots, []);
    assert.equal(driftedEntry.compliance.primaryModel, null);
    assert.equal(driftedEntry.compliance.primaryAllowed, false);
    assert.equal(readFileSync(dataDb).equals(beforeCheck), true, "sync --check wrote data.db");
    const driftedStatus = await runCli(["copilot-app", "status", "--json"], {
      env,
      stdin: "ignore",
    });
    assert.equal(driftedStatus.code, 0, driftedStatus.stderr);
    assert.equal(JSON.parse(driftedStatus.stdout).compliance.state, "drifted");
    assert.equal(JSON.parse(driftedStatus.stdout).model, null);
    assert.equal(readFileSync(dataDb).equals(beforeCheck), true, "status wrote data.db");

    writeFileSync(runningMarker, "");
    const runningSync = await runCli(["sync", "--yes", "--json"], {
      env: { ...env, PATH: [bin, env.PATH].join(delimiter) },
      stdin: "ignore",
    });
    assert.equal(runningSync.code, 0, runningSync.stderr);
    const runningEntry = copilotEntry(runningSync);
    assert.equal(runningEntry.action, "picker-pruned");
    assert.ok(
      runningEntry.warnings?.some(
        (warning) =>
          /Could not refresh the GitHub Copilot app model picker/.test(warning) &&
          /Quit the GitHub Copilot app first/.test(warning),
      ),
      JSON.stringify(runningEntry, null, 2),
    );
    assert.equal(
      readFileSync(dataDb).equals(beforeCheck),
      true,
      "sync wrote data.db while the app was running",
    );
    rmSync(runningMarker);

    const foreignBefore = foreignSnapshot();
    const providerBefore = query(`SELECT * FROM model_providers WHERE id = '${providerId}'`);
    const addedBefore = readFileSync(addedPath);
    const manifestBefore = readFileSync(manifestPath);
    const synced = await runCli(["sync", "--yes", "--json"], { env, stdin: "ignore" });
    assert.equal(synced.code, 0, synced.stderr);
    assert.equal(copilotEntry(synced).action, "picker-pruned");
    assert.deepEqual(
      ownedModels().map((row) => row.model_id),
      NON_CHINESE.map((model) => model.id).sort(),
    );
    assert.deepEqual(foreignSnapshot(), foreignBefore);
    assert.deepEqual(
      query(`SELECT * FROM model_providers WHERE id = '${providerId}'`),
      providerBefore,
    );
    assert.equal(readFileSync(addedPath).equals(addedBefore), true, "AddedState changed");
    assert.equal(
      readFileSync(manifestPath).equals(manifestBefore),
      true,
      "snapshot manifest changed",
    );

    const verifiedCheck = await runCli(["sync", "--check", "--json"], { env, stdin: "ignore" });
    assert.equal(verifiedCheck.code, 0, verifiedCheck.stderr);
    assert.equal(copilotEntry(verifiedCheck).action, "verified");
    assert.equal(copilotEntry(verifiedCheck).compliance.state, "verified");
    const verifiedStatus = await runCli(["copilot-app", "status", "--json"], {
      env,
      stdin: "ignore",
    });
    assert.equal(verifiedStatus.code, 0, verifiedStatus.stderr);
    assert.equal(JSON.parse(verifiedStatus.stdout).compliance.state, "verified");
    assert.equal(JSON.parse(verifiedStatus.stdout).model, null);

    const stableBytes = readFileSync(dataDb);
    const stableStat = statSync(dataDb, { bigint: true });
    const secondApply = await runCli(["sync", "--yes", "--json"], { env, stdin: "ignore" });
    assert.equal(secondApply.code, 0, secondApply.stderr);
    assert.equal(copilotEntry(secondApply).action, "verified");
    const afterSecondApply = statSync(dataDb, { bigint: true });
    assert.equal(afterSecondApply.mtimeNs, stableStat.mtimeNs);
    assert.equal(afterSecondApply.ino, stableStat.ino);
    assert.equal(readFileSync(dataDb).equals(stableBytes), true);
  });

  test("sync turns off a clean wired agent removed from allowedAgents", async () => {
    const fixture = managedSyncCli();
    const userSettings = await wireManagedClaude(fixture);
    const allowedCheck = await runCli(["sync", "--check", "--json"], {
      env: fixture.env,
      stdin: "ignore",
    });
    assert.equal(allowedCheck.code, 0, allowedCheck.stderr);
    assert.equal(JSON.parse(allowedCheck.stdout).agents[0].action, "verified");

    fixture.setAllowedAgents(["opencode"]);
    const before = managedBytes(fixture);
    const check = await runCli(["sync", "--check", "--json"], {
      env: fixture.env,
      stdin: "ignore",
    });
    assert.equal(check.code, 1, check.stderr);
    const checkReport = JSON.parse(check.stdout);
    assert.equal(checkReport.version, 1);
    assert.equal(checkReport.compliant, false);
    assert.equal(checkReport.agents[0].agent, "claude");
    assert.equal(checkReport.agents[0].action, "would-turn-off");
    assert.equal(checkReport.agents[0].compliance.state, "verified");
    assert.deepEqual(managedBytes(fixture), before);

    const dry = await runCli(["sync", "--dry-run", "--json"], {
      env: fixture.env,
      stdin: "ignore",
    });
    assert.equal(dry.code, 0, dry.stderr);
    const dryReport = JSON.parse(dry.stdout);
    assert.equal(dryReport.version, 1);
    assert.equal(dryReport.compliant, false);
    assert.equal(dryReport.agents[0].action, "would-turn-off");
    assert.deepEqual(managedBytes(fixture), before);

    const synced = await runCli(["sync", "--yes", "--json"], {
      env: fixture.env,
      stdin: "ignore",
    });
    assert.equal(synced.code, 0, synced.stderr);
    const syncedReport = JSON.parse(synced.stdout);
    assert.equal(syncedReport.version, 1);
    assert.equal(syncedReport.compliant, true);
    assert.equal(syncedReport.agents[0].agent, "claude");
    assert.equal(syncedReport.agents[0].action, "turned-off");
    assert.equal(
      JSON.parse(readFileSync(join(fixture.claudeHome, "settings.json"), "utf8")).theme,
      "dark",
    );
    assert.deepEqual(
      JSON.parse(readFileSync(join(fixture.claudeHome, "settings.json"), "utf8")),
      userSettings,
    );
    assert.equal(
      JSON.parse(readFileSync(join(fixture.cfg, "wired.json"), "utf8")).claude,
      undefined,
    );
    assert.equal(existsSync(join(fixture.cfg, "snapshots", "claude", "added.json")), false);
    assert.equal(
      JSON.parse(readFileSync(join(fixture.cfg, "snapshots", "claude", "latest.json"), "utf8"))
        .added,
      undefined,
    );

    const status = await runCli(["claude", "status", "--json"], {
      env: fixture.env,
      stdin: "ignore",
    });
    assert.equal(status.code, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).state, "off");
    const deniedCheck = await runCli(["sync", "--check", "--json"], {
      env: fixture.env,
      stdin: "ignore",
    });
    assert.equal(deniedCheck.code, 0, deniedCheck.stderr);
    assert.deepEqual(JSON.parse(deniedCheck.stdout).agents, []);
  });

  test("sync prints allowedAgents teardown output in English and Japanese", async () => {
    const copy = {
      en: {
        label: "would-turn-off",
        preview:
          "Claude Code is no longer allowed by managed policy; sync would turn off its ai& wiring.",
        synced: "Claude Code turned off because managed policy no longer allows it.",
        generic: /would-update|picker updated|All .* slots verified/,
      },
      ja: {
        label: "オフ予定",
        preview:
          "Claude Code は管理ポリシーで許可されていないため、同期すると ai& 連携がオフになります。",
        synced: "Claude Code は管理ポリシーで許可されなくなったため、ai& 連携をオフにしました。",
        generic: /更新予定|ピッカーを更新|確認しました/,
      },
    };
    for (const language of ["en", "ja"]) {
      const fixture = managedSyncCli(language);
      await wireManagedClaude(fixture);
      fixture.setAllowedAgents([]);
      const before = managedBytes(fixture);
      const preview = await runCli(["sync", "--dry-run"], {
        env: fixture.env,
        stdin: "ignore",
      });
      assert.equal(preview.code, 0, preview.stderr);
      const previewOutput = `${preview.stdout}${preview.stderr}`;
      assert.ok(previewOutput.includes(copy[language].label), previewOutput);
      assert.ok(previewOutput.includes(copy[language].preview), previewOutput);
      assert.doesNotMatch(previewOutput, copy[language].generic);
      assert.deepEqual(managedBytes(fixture), before);

      const jsonPreview = await runCli(["sync", "--dry-run", "--json"], {
        env: fixture.env,
        stdin: "ignore",
      });
      assert.equal(jsonPreview.code, 0, jsonPreview.stderr);
      assert.equal(JSON.parse(jsonPreview.stdout).agents[0].action, "would-turn-off");
      assert.deepEqual(managedBytes(fixture), before);

      const synced = await runCli(["sync", "--yes"], {
        env: fixture.env,
        stdin: "ignore",
      });
      assert.equal(synced.code, 0, synced.stderr);
      assert.ok(synced.stdout.includes(copy[language].synced), synced.stdout);
      assert.doesNotMatch(`${synced.stdout}${synced.stderr}`, copy[language].generic);
    }
  });

  test("runSync in-process covers help, no-wired, check, dry-run, picker-prune, yes, interactive, and errors", async () => {
    const bin = join(box.dir, "bin-sync");
    plantStub(bin, "claude");
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${prevPath}`;
    try {
      await runSync(["--help"]);
      await assert.rejects(
        () => runSync(["not-an-agent"], { readPolicy: async () => EMPTY_POLICY }),
        /Unknown agent/,
      );

      for (const allowedAgents of [undefined, ["claude"]]) {
        const loadedPolicy =
          allowedAgents === undefined
            ? EMPTY_POLICY
            : {
                settings: { allowedAgents },
                sources: { allowedAgents: "/etc/aiand/policy.json" },
              };
        for (const dir of [
          process.env.AIAND_CONFIG_DIR,
          process.env.CLAUDE_CONFIG_DIR,
          process.env.AIAND_HOME,
        ]) {
          rmSync(dir, { recursive: true, force: true });
          mkdirSync(dir, { recursive: true });
        }

        // No wired agents produce no entry under either policy shape.
        seedCatalogCache(process.env.AIAND_CONFIG_DIR, {
          baseUrl: CLOSED_URL,
          models: NON_CHINESE,
          apiKey: process.env.AIAND_API_KEY,
        });
        const noWired = await runSyncJson(["claude"], loadedPolicy);
        assert.equal(noWired.code, 0, noWired.stderr);
        assert.deepEqual(noWired.report.agents, []);

        // Picker-only drift -> pruned cleanly, then verified:
        await claudeAdapter.enable({
          apiKey: process.env.AIAND_API_KEY,
          model: ERGO,
          pinModel: true,
          catalog: ALL_MODELS,
          baseUrl: CLOSED_URL,
        });
        await runSync(["claude", "--check", "--verbose"], {
          readPolicy: async () => loadedPolicy,
        });
        assert.equal(process.exitCode, 1);
        process.exitCode = 0;

        const pruned = await runSyncJson(["claude", "--verbose"], loadedPolicy);
        assert.equal(pruned.code, 0, pruned.stderr);
        assert.equal(pruned.report.agents[0].action, "picker-pruned");
        const verified = await runSyncJson(["claude", "--check"], loadedPolicy);
        assert.equal(verified.code, 0, verified.stderr);
        assert.equal(verified.report.agents[0].action, "verified");

        // Active slot drift -> dry-run, then interactive confirm, then explicit --model:
        const settings = JSON.parse(readFileSync(claudeSettingsPath(), "utf8"));
        settings.env.CLAUDE_CODE_SUBAGENT_MODEL = KIMI;
        writeFileSync(claudeSettingsPath(), JSON.stringify(settings, null, 2));
        const dry = await runSyncJson(["claude", "--dry-run"], loadedPolicy);
        assert.equal(dry.code, 0, dry.stderr);
        assert.equal(dry.report.compliant, false);
        assert.equal(dry.report.agents[0].action, "would-update");

        const syncIn = new FakeInput();
        const syncPending = runSync(["claude"], {
          readPolicy: async () => loadedPolicy,
          io: { interactive: true, input: syncIn, output: new FakeOutput() },
        });
        await waitForListener(syncIn);
        syncIn.send("\r");
        await syncPending;

        // Pin another allowed model via --model + --verbose:
        const updated = await runSyncJson(["claude", "--model", MUSE, "--verbose"], loadedPolicy);
        assert.equal(updated.code, 0, updated.stderr);
        assert.equal(updated.report.agents[0].action, "updated");
        assert.equal(
          JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).env.ANTHROPIC_DEFAULT_SONNET_MODEL,
          MUSE,
        );

        // Non-interactive without --yes fails cleanly (sets exitCode 1):
        const drifted = JSON.parse(readFileSync(claudeSettingsPath(), "utf8"));
        drifted.env.CLAUDE_CODE_SUBAGENT_MODEL = KIMI;
        writeFileSync(claudeSettingsPath(), JSON.stringify(drifted, null, 2));
        await runSync(["claude"], {
          readPolicy: async () => loadedPolicy,
          io: { interactive: false, output: new FakeOutput() },
        });
        assert.equal(process.exitCode, 1);
        process.exitCode = 0;
      }
    } finally {
      process.env.PATH = prevPath;
      process.exitCode = 0;
    }
  });

  test("formatDriftNotice and buildModelPicker strip line separators, escapes, and bidi controls", async () => {
    const { buildModelPicker, refreshClaudePicker } = await import(
      "../dist/agents/claude/picker.js"
    );

    const hostileId = "bad\u2028model\u2029id\u202e\x1b[31m";
    const lines = formatDriftNotice(
      claudeAdapter,
      {
        agent: "claude",
        state: "drifted",
        primaryModel: hostileId,
        primaryAllowed: false,
        blockedSlots: [{ slot: "model", label: "model", model: hostileId, reason: "retired" }],
        stalePicker: false,
        prunedPickerModels: [],
        reason: "retired",
      },
      "quiet",
    );
    const rendered = lines.join("\n");
    assert.equal(rendered.includes("\u2028"), false);
    assert.equal(rendered.includes("\u2029"), false);
    assert.equal(rendered.includes("\u202e"), false);
    assert.equal(rendered.includes("\x1b"), false);

    const picker = buildModelPicker([
      catalogModel("evil/id\x1b[31m", { name: "evil\x1b[2J" }),
      catalogModel("evil/bidi\u202e", { name: "evil\u202e" }),
      catalogModel(ERGO, { name: "Ergo\x1b[2J\u202e\u2028Clean" }),
    ]);
    assert.deepEqual(
      picker.options.map((o) => ({ model: o.model, label: o.label })),
      [{ model: ERGO, label: "Ergo Clean" }],
    );

    await claudeAdapter.enable({
      apiKey: process.env.AIAND_API_KEY,
      model: ERGO,
      pinModel: true,
      catalog: [catalogModel(ERGO)],
      baseUrl: CLOSED_URL,
    });
    await refreshClaudePicker({
      catalog: [
        catalogModel("evil/id\x1b[31m", { name: "evil\x1b[2J" }),
        catalogModel(ERGO, { name: "Ergo\x1b[2J\u202e" }),
      ],
    });
    const raw = readFileSync(claudeSettingsPath(), "utf8");
    assert.equal(raw.includes("\x1b"), false);
    assert.equal(raw.includes("\u202e"), false);

    const { escapeJsonForTerminal } = await import("../dist/cli/output.js");
    const escaped = escapeJsonForTerminal(JSON.stringify({ model: "evil\u200bmodel\ufeff" }));
    assert.equal(escaped.includes("\u200b"), false);
    assert.equal(escaped.includes("\ufeff"), false);
    assert.equal(JSON.parse(escaped).model, "evil\u200bmodel\ufeff");
  });
});

describe("Pi and Jouzu picker sync through the real CLI", () => {
  const initialCatalog = [
    catalogModel(MUSE, { capabilities: ["tool_calling"] }),
    catalogModel(KIMI, { capabilities: ["tool_calling"] }),
  ];
  const allowedCatalog = [
    catalogModel(MUSE, { capabilities: ["tool_calling"] }),
    catalogModel(ERGO, { capabilities: ["tool_calling"] }),
  ];

  function pickerCliFixture(name) {
    const root = join(box.dir, name);
    rmSync(root, { recursive: true, force: true });
    const home = join(root, "home");
    const cfg = join(root, "cfg");
    const piDir = join(root, "pi-agent");
    const jouzuHome = join(root, "jouzu-home");
    for (const dir of [home, cfg, piDir, join(jouzuHome, "agent")]) {
      mkdirSync(dir, { recursive: true });
    }
    const bin = join(root, "bin");
    plantStub(bin, "pi");
    plantStub(bin, "jouzu");
    const env = {
      ...harnessEnv(),
      AIAND_HOME: home,
      AIAND_CONFIG_DIR: cfg,
      PI_CODING_AGENT_DIR: piDir,
      JOUZU_HOME: jouzuHome,
      AIAND_API_KEY: "sk-drift-test-key",
      AIAND_BASE_URL: CLOSED_URL,
      AIAND_ALLOW_KEY_TO: CLOSED_URL,
      NO_COLOR: "1",
      PATH: hermeticPath(bin, "/usr/bin", "/bin"),
    };
    return { cfg, env, piDir, jouzuDir: join(jouzuHome, "agent") };
  }

  function snapshotFiles(paths) {
    return Object.fromEntries(paths.map((path) => [path, readFileSync(path)]));
  }

  function assertFilesIdentical(before) {
    for (const [path, bytes] of Object.entries(before)) {
      assert.equal(readFileSync(path).equals(bytes), true, `${path} changed`);
    }
  }

  async function exercisePickerSync({ agent, fixture, additionalAgent, protectedPaths = [] }) {
    const { cfg, env } = fixture;
    const agentDir = agent === "pi" ? fixture.piDir : fixture.jouzuDir;
    const paths = {
      models: join(agentDir, "models.json"),
      auth: join(agentDir, "auth.json"),
      settings: join(agentDir, "settings.json"),
      added: join(cfg, "snapshots", agent, "added.json"),
    };
    seedCatalogCache(cfg, {
      baseUrl: CLOSED_URL,
      models: initialCatalog,
      apiKey: env.AIAND_API_KEY,
    });
    const on = await runCli([agent, "on", "--model", MUSE], { env });
    assert.equal(on.code, 0, on.stderr);
    if (additionalAgent) {
      const additionalOn = await runCli([additionalAgent, "on", "--model", MUSE], { env });
      assert.equal(additionalOn.code, 0, additionalOn.stderr);
    }

    const watchedPaths = [...Object.values(paths), ...protectedPaths];
    const beforeCheck = snapshotFiles(watchedPaths);
    seedCatalogCache(cfg, {
      baseUrl: CLOSED_URL,
      models: allowedCatalog,
      apiKey: env.AIAND_API_KEY,
      policyRestricted: true,
    });

    const check = await runCli(["sync", agent, "--check", "--json"], { env });
    assert.equal(check.code, 1, check.stderr);
    const checkBody = JSON.parse(check.stdout);
    assert.equal(checkBody.compliant, false);
    assert.equal(checkBody.agents.length, 1);
    assert.equal(checkBody.agents[0].agent, agent);
    assert.equal(checkBody.agents[0].action, "drifted");
    assert.equal(checkBody.agents[0].compliance.stalePicker, true);
    assert.deepEqual(checkBody.agents[0].compliance.prunedPickerModels, [KIMI]);
    assert.deepEqual(checkBody.agents[0].compliance.blockedSlots, []);
    assert.equal(checkBody.agents[0].compliance.primaryModel, MUSE);
    assert.equal(checkBody.agents[0].compliance.primaryAllowed, true);
    assertFilesIdentical(beforeCheck);

    const synced = await runCli(["sync", agent, "--json"], { env });
    assert.equal(synced.code, 0, synced.stderr);
    const syncBody = JSON.parse(synced.stdout);
    assert.equal(syncBody.compliant, true);
    assert.equal(syncBody.agents[0].agent, agent);
    assert.equal(syncBody.agents[0].action, "picker-pruned");
    const models = JSON.parse(readFileSync(paths.models, "utf8"));
    const settings = JSON.parse(readFileSync(paths.settings, "utf8"));
    const auth = JSON.parse(readFileSync(paths.auth, "utf8"));
    assert.deepEqual(
      models.providers.aiand.models.map((row) => row.id),
      [MUSE, ERGO],
    );
    assert.equal(settings.defaultProvider, "aiand");
    assert.equal(settings.defaultModel, MUSE);
    assert.equal(auth.aiand.key, env.AIAND_API_KEY);
    assert.equal(
      readFileSync(paths.auth).equals(beforeCheck[paths.auth]),
      true,
      "sync changed credentials",
    );
    assert.equal(
      readFileSync(paths.settings).equals(beforeCheck[paths.settings]),
      true,
      "sync changed the active selection",
    );
    assert.equal(
      readFileSync(paths.added).equals(beforeCheck[paths.added]),
      true,
      "sync changed AddedState",
    );
    for (const path of protectedPaths) {
      assert.equal(readFileSync(path).equals(beforeCheck[path]), true, `${path} changed`);
    }

    const afterSync = snapshotFiles(watchedPaths);
    const cleanCheck = await runCli(["sync", agent, "--check", "--json"], { env });
    assert.equal(cleanCheck.code, 0, cleanCheck.stderr);
    const cleanBody = JSON.parse(cleanCheck.stdout);
    assert.equal(cleanBody.compliant, true);
    assert.equal(cleanBody.agents[0].agent, agent);
    assert.equal(cleanBody.agents[0].action, "verified");
    assert.equal(cleanBody.agents[0].compliance.stalePicker, false);
    assertFilesIdentical(afterSync);

    const again = await runCli(["sync", agent, "--json"], { env });
    assert.equal(again.code, 0, again.stderr);
    assert.equal(JSON.parse(again.stdout).agents[0].action, "verified");
    assertFilesIdentical(afterSync);
  }

  test("Pi picker-only drift is inspected and pruned without changing the active model", async () => {
    const fixture = pickerCliFixture("pi-picker-sync");
    await exercisePickerSync({ agent: "pi", fixture });
  });

  test("Jouzu picker refresh is isolated to the Jouzu agent dir", async () => {
    const fixture = pickerCliFixture("jouzu-picker-sync");
    const piPaths = ["models.json", "auth.json", "settings.json"].map((name) =>
      join(fixture.piDir, name),
    );
    piPaths.push(join(fixture.cfg, "snapshots", "pi", "added.json"));
    await exercisePickerSync({
      agent: "jouzu",
      fixture,
      additionalAgent: "pi",
      protectedPaths: piPaths,
    });
    const piModels = JSON.parse(readFileSync(join(fixture.piDir, "models.json"), "utf8"));
    assert.deepEqual(
      piModels.providers.aiand.models.map((row) => row.id),
      [MUSE, KIMI],
      "Jouzu sync pruned Pi's picker",
    );
  });
});
