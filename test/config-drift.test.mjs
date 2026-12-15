import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import {
  CLOSED_URL,
  catalogModel,
  FakeInput,
  FakeOutput,
  harnessEnv,
  hermeticPath,
  plantStub,
  runCli,
  seedCatalogCache,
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
  process.env.PATH = `${bin}:${process.env.PATH}`;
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
      PATH: `${bin}:${process.env.PATH}`,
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

  test("runSync in-process covers help, no-wired, check, dry-run, picker-prune, yes, interactive, and errors", async () => {
    const bin = join(box.dir, "bin-sync");
    plantStub(bin, "claude");
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}:${prevPath}`;
    try {
      await runSync(["--help"]);
      await assert.rejects(() => runSync(["not-an-agent"]), /Unknown agent/);

      // No wired agents:
      seedCatalogCache(process.env.AIAND_CONFIG_DIR, {
        baseUrl: CLOSED_URL,
        models: NON_CHINESE,
        apiKey: process.env.AIAND_API_KEY,
      });
      await runSync(["claude"], { readPolicy: async () => EMPTY_POLICY });

      // Picker-only drift -> pruned cleanly:
      await claudeAdapter.enable({
        apiKey: process.env.AIAND_API_KEY,
        model: ERGO,
        pinModel: true,
        catalog: ALL_MODELS,
        baseUrl: CLOSED_URL,
      });
      await runSync(["claude", "--check", "--verbose"], { readPolicy: async () => EMPTY_POLICY });
      assert.equal(process.exitCode, 1);
      process.exitCode = 0;

      await runSync(["claude", "--verbose"], { readPolicy: async () => EMPTY_POLICY });
      // Already verified now:
      await runSync(["claude"], { readPolicy: async () => EMPTY_POLICY });

      // Active slot drift -> dry-run, then interactive confirm, then explicit --model:
      const settings = JSON.parse(readFileSync(claudeSettingsPath(), "utf8"));
      settings.env.CLAUDE_CODE_SUBAGENT_MODEL = KIMI;
      writeFileSync(claudeSettingsPath(), JSON.stringify(settings, null, 2));
      await runSync(["claude", "--dry-run"], { readPolicy: async () => EMPTY_POLICY });

      const syncIn = new FakeInput();
      const syncPending = runSync(["claude"], {
        readPolicy: async () => EMPTY_POLICY,
        io: { interactive: true, input: syncIn, output: new FakeOutput() },
      });
      await waitForListener(syncIn);
      syncIn.send("\r");
      await syncPending;

      // Pin another allowed model via --model + --verbose:
      await runSync(["claude", "--model", MUSE, "--verbose"], {
        readPolicy: async () => EMPTY_POLICY,
      });
      assert.equal(
        JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).env.ANTHROPIC_DEFAULT_SONNET_MODEL,
        MUSE,
      );

      // Non-interactive without --yes fails cleanly (sets exitCode 1):
      const drifted = JSON.parse(readFileSync(claudeSettingsPath(), "utf8"));
      drifted.env.CLAUDE_CODE_SUBAGENT_MODEL = KIMI;
      writeFileSync(claudeSettingsPath(), JSON.stringify(drifted, null, 2));
      await runSync(["claude"], {
        readPolicy: async () => EMPTY_POLICY,
        io: { interactive: false, output: new FakeOutput() },
      });
      assert.equal(process.exitCode, 1);
      process.exitCode = 0;
    } finally {
      process.env.PATH = prevPath;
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
