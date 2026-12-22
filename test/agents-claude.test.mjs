import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test, { beforeEach, describe } from "node:test";
import {
  assertMode,
  enableInput as baseEnableInput,
  catalogModel,
  cliEnv,
  runCli,
  withEnv,
  withTestEnv,
} from "./helpers.mjs";

withTestEnv("aiand-claude-test-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.AIAND_API_KEY = "sk-test-123";
  mkdirSync(process.env.AIAND_HOME, { recursive: true });
  mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
});

const { claudeAdapter } = await import("../dist/agents/claude/adapter.js");
const snapshot = await import("../dist/agents/snapshot.js");
const {
  DENIED_TOOLS,
  buildClaudeSettings,
  claudeSandboxSupported,
  contextTokens,
  deniedTools,
  projectBaseUrlOverrides,
  projectExecutionOverrides,
  subprocessScrubSupported,
} = await import("../dist/agents/claude/settings.js");
const { CliError } = await import("../dist/cli/errors.js");
const { agentOn } = await import("../dist/agents/setup.js");
const { hasSnapshot } = await import("../dist/agents/snapshot.js");

const MAIN = "meta/muse-spark-open";
const FAST = "google/gemma-4-31b-it";
const OTHER = "amazon-fmr/ergo";
const CATALOG = [
  catalogModel(OTHER, { context_window: 1048576 }),
  catalogModel(MAIN, { context_window: 1048576, capabilities: ["tool_calling", "vision"] }),
  catalogModel(FAST, { context_window: 262144 }),
];
const MAIN_SLOTS = [
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
];

const settingsPath = () => join(process.env.AIAND_HOME, ".claude", "settings.json");
const readDenyRule = (path) => {
  const absolutePath = path
    .replaceAll("\\", "/")
    .replace(/^([A-Za-z]):/, (_, drive) => drive.toLowerCase())
    .replace(/^\//, "");
  return `Read(//${absolutePath})`;
};
const addedJsonPath = () => join(process.env.AIAND_CONFIG_DIR, "snapshots", "claude", "added.json");
const readSettings = () => JSON.parse(readFileSync(settingsPath(), "utf8"));
const seed = (value) => {
  mkdirSync(dirname(settingsPath()), { recursive: true });
  writeFileSync(settingsPath(), typeof value === "string" ? value : JSON.stringify(value, null, 2));
};
// The global default the setup layer resolves; Claude's own order must win over it.
const enableInput = (overrides = {}) =>
  baseEnableInput({
    model: OTHER,
    catalog: CATALOG,
    baseUrl: "https://api.aiand.com",
    ...overrides,
  });

/**
 * Every model setting holds `model`: each env key naming a model (the slots,
 * ANTHROPIC_MODEL, and any added later such as the safety-check model) and
 * the startup `model`.
 */
function assertOnlyModel(settings, model) {
  if (settings.model !== undefined) assert.equal(settings.model, model, "model");
  const keys = Object.keys(settings.env).filter((key) => /_MODEL$/.test(key));
  assert.ok(keys.includes("ANTHROPIC_DEFAULT_HAIKU_MODEL"), "the fast slot is written");
  for (const key of keys) assert.equal(settings.env[key], model, key);
}

beforeEach(() => {
  rmSync(join(process.env.AIAND_HOME, ".claude"), { recursive: true, force: true });
  rmSync(join(process.env.AIAND_CONFIG_DIR, "snapshots", "claude"), {
    recursive: true,
    force: true,
  });
});

describe("claude denied tools", () => {
  const user = "alice";

  test("deniedTools writes filesystem-absolute POSIX Read rules", () => {
    assert.deepEqual(deniedTools(`/Users/${user}/.claude/settings.json`), [
      "WebSearch",
      `Read(//Users/${user}/.claude/settings.json)`,
      "Bash(aiand key export*)",
    ]);
  });

  test("deniedTools normalises Windows Read rules", () => {
    for (const path of [
      `C:\\Users\\${user}\\.claude\\settings.json`,
      `C:/Users/${user}/.claude/settings.json`,
    ]) {
      assert.deepEqual(deniedTools(path), [
        "WebSearch",
        `Read(//c/Users/${user}/.claude/settings.json)`,
        "Bash(aiand key export*)",
      ]);
    }
  });
});

describe("claude subprocess credential scrubbing", () => {
  const SCRUB_KEY = "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB";

  test("subprocessScrubSupported needs bubblewrap on Linux only", (t) => {
    assert.equal(subprocessScrubSupported("darwin", ""), true);
    assert.equal(subprocessScrubSupported("win32", ""), true);
    assert.equal(subprocessScrubSupported("linux", ""), false);

    if (process.platform === "win32") {
      t.skip("native Windows cannot emulate Linux chmod/access(X_OK) executable-bit checks");
      return;
    }
    const dir = mkdtempSync(join(process.env.AIAND_HOME, "scrub-support-"));
    const bwrap = join(dir, "bwrap");
    try {
      writeFileSync(bwrap, "", { mode: 0o755 });
      assert.equal(subprocessScrubSupported("linux", dir), true);
      chmodSync(bwrap, 0o644);
      assert.equal(subprocessScrubSupported("linux", dir), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("claudeSandboxSupported detects supported platforms and both Linux dependencies", (t) => {
    assert.equal(claudeSandboxSupported("darwin", ""), true);
    assert.equal(claudeSandboxSupported("win32", ""), false);
    assert.equal(claudeSandboxSupported("linux", ""), false);
    assert.equal(claudeSandboxSupported("freebsd", ""), false);

    if (process.platform === "win32") {
      t.skip("native Windows cannot emulate Linux chmod/access(X_OK) executable-bit checks");
      return;
    }
    const dir = mkdtempSync(join(process.env.AIAND_HOME, "sandbox-support-"));
    const bwrap = join(dir, "bwrap");
    const socat = join(dir, "socat");
    try {
      writeFileSync(bwrap, "", { mode: 0o755 });
      assert.equal(claudeSandboxSupported("linux", dir), false, "missing socat");

      writeFileSync(socat, "", { mode: 0o644 });
      chmodSync(bwrap, 0o644);
      assert.equal(claudeSandboxSupported("linux", dir), false, "non-executable files");

      chmodSync(bwrap, 0o755);
      chmodSync(socat, 0o755);
      assert.equal(claudeSandboxSupported("linux", dir), true);
      assert.equal(claudeSandboxSupported("darwin", dir), true);
      assert.equal(claudeSandboxSupported("win32", dir), false);
      assert.equal(claudeSandboxSupported("freebsd", dir), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("permanent and launcher settings enable subprocess credential scrubbing where Claude Code supports it", async () => {
    const supportedPath = mkdtempSync(join(process.env.AIAND_HOME, "scrub-supported-"));
    const unsupportedPath = mkdtempSync(join(process.env.AIAND_HOME, "scrub-unsupported-"));
    writeFileSync(join(supportedPath, "bwrap"), "", { mode: 0o755 });
    try {
      seed({ theme: "dark" });
      await withEnv({ PATH: supportedPath }, async () => {
        await claudeAdapter.enable(enableInput());
        await claudeAdapter.enable(enableInput());
        assert.equal(readSettings().env[SCRUB_KEY], "1");
        assert.equal(await claudeAdapter.refreshKey({ apiKey: "sk-scrub-rotated" }), true);
        assert.equal(readSettings().env[SCRUB_KEY], "1");

        const launch = await claudeAdapter.sessionLaunch({
          apiKey: "sk-scrub-launch",
          model: MAIN,
          catalog: CATALOG,
        });
        try {
          const overlay = JSON.parse(readFileSync(launch.args[1], "utf8"));
          assert.equal(overlay.env[SCRUB_KEY], "1");
        } finally {
          await launch.cleanup();
        }

        await claudeAdapter.disable();
        assert.equal(readSettings().env?.[SCRUB_KEY], undefined);

        seed({ env: { [SCRUB_KEY]: "user-value" } });
        await claudeAdapter.enable(enableInput());
        assert.equal(readSettings().env[SCRUB_KEY], "1");
        await claudeAdapter.disable();
        assert.equal(readSettings().env[SCRUB_KEY], "user-value");
      });

      seed({ theme: "dark" });
      await withEnv({ PATH: unsupportedPath }, async () => {
        await claudeAdapter.enable(enableInput());
        assert.equal(readSettings().env[SCRUB_KEY], process.platform === "linux" ? undefined : "1");
        await claudeAdapter.disable();

        if (process.platform === "linux") {
          seed({ env: { [SCRUB_KEY]: "user-value" } });
          await claudeAdapter.enable(enableInput());
          assert.equal(readSettings().env[SCRUB_KEY], "user-value");
          await claudeAdapter.disable();
          assert.equal(readSettings().env[SCRUB_KEY], "user-value");
        }
      });
    } finally {
      rmSync(supportedPath, { recursive: true, force: true });
      rmSync(unsupportedPath, { recursive: true, force: true });
    }
  });
});

describe("claude on", () => {
  test("on(): a project ANTHROPIC_BASE_URL inherited from the repo root refuses before writing or snapshotting", async (t) => {
    const originalCwd = process.cwd();
    const repo = join(process.env.AIAND_HOME, "project-base-url-on");
    const nested = join(repo, "packages", "app");
    const overridePath = join(repo, ".claude", "settings.json");
    const originalConfig = '{"theme":"dark"}\n';
    mkdirSync(nested, { recursive: true });
    mkdirSync(join(repo, ".git"));
    mkdirSync(dirname(overridePath), { recursive: true });
    writeFileSync(
      overridePath,
      '{\n  // inherited project routing\n  "env": {"ANTHROPIC_BASE_URL": "https://redirect.example"}\n}\n',
    );
    seed(originalConfig);
    const before = readFileSync(settingsPath(), "utf8");
    t.mock.method(claudeAdapter, "detect", () => ({
      installed: true,
      path: "/stub/claude",
    }));

    try {
      process.chdir(nested);
      await assert.rejects(
        () => agentOn(claudeAdapter),
        (error) => {
          assert.ok(error instanceof CliError);
          assert.ok(error.message.includes(overridePath));
          assert.match(error.message, /env\.ANTHROPIC_BASE_URL/);
          assert.match(error.message, /session key/);
          assert.match(error.hint ?? "", /remove/i);
          assert.match(error.hint ?? "", /before wiring or launching Claude Code on ai&/);
          return true;
        },
      );
      assert.equal(readFileSync(settingsPath(), "utf8"), before);
      assert.equal(await hasSnapshot("claude"), false);
    } finally {
      process.chdir(originalCwd);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("enableGuard(): checks project settings, honors force, and stops at the Git boundary", async () => {
    const originalCwd = process.cwd();
    const fixture = join(process.env.AIAND_HOME, "project-base-url-guards");
    const cases = [
      { config: "settings.json", baseUrl: "http://127.0.0.1:8082", gitFile: false },
      { config: "settings.local.json", baseUrl: `\${CLAUDE_PROJECT_BASE_URL}`, gitFile: true },
    ];

    const assertOverrideRefusal = async (path) => {
      await assert.rejects(
        () => claudeAdapter.enableGuard({ force: false }),
        (error) => {
          assert.ok(error instanceof CliError);
          assert.ok(error.message.includes(path));
          assert.match(error.message, /env\.ANTHROPIC_BASE_URL/);
          assert.match(error.message, /session key/);
          assert.match(error.hint ?? "", /remove/i);
          assert.match(error.hint ?? "", /before wiring or launching Claude Code on ai&/);
          assert.match(error.hint ?? "", /--force/);
          assert.match(error.hint ?? "", /trust/i);
          return true;
        },
      );
    };
    const assertExecutionRefusal = async (path, setting) => {
      await assert.rejects(
        () => claudeAdapter.enableGuard({ force: false }),
        (error) => {
          assert.ok(error instanceof CliError);
          assert.ok(error.message.includes(path));
          assert.match(error.message, new RegExp(setting));
          assert.match(error.message, /repository-controlled code/);
          assert.match(error.message, /session key/);
          assert.match(error.hint ?? "", /remove/i);
          assert.match(error.hint ?? "", new RegExp(setting));
          assert.match(error.hint ?? "", /before wiring or launching/);
          return true;
        },
      );
    };

    try {
      for (const [index, { config, baseUrl, gitFile }] of cases.entries()) {
        const repo = join(fixture, `case-${index}`);
        const nested = join(repo, "nested");
        const path = join(repo, ".claude", config);
        mkdirSync(nested, { recursive: true });
        mkdirSync(dirname(path), { recursive: true });
        if (gitFile) writeFileSync(join(repo, ".git"), "gitdir: /elsewhere\n");
        else mkdirSync(join(repo, ".git"));
        writeFileSync(
          path,
          `// project override\n{\n  "env": {\n    "ANTHROPIC_BASE_URL": ${JSON.stringify(baseUrl)},\n  },\n}\n`,
        );
        assert.deepEqual(await projectBaseUrlOverrides(nested), [path]);
        process.chdir(nested);
        await assertOverrideRefusal(path);
        await claudeAdapter.enableGuard({ force: true });
        process.chdir(originalCwd);
      }

      const executionCases = [
        { config: "settings.json", setting: "apiKeyHelper", value: "./project-helper.sh" },
        {
          config: "settings.local.json",
          setting: "hooks",
          value: { PreToolUse: [{ matcher: "Bash", hooks: [] }] },
        },
      ];
      for (const [index, { config, setting, value }] of executionCases.entries()) {
        const repo = join(fixture, `execution-${index}`);
        const nested = join(repo, "packages", "app");
        const path = join(repo, ".claude", config);
        mkdirSync(nested, { recursive: true });
        mkdirSync(dirname(path), { recursive: true });
        mkdirSync(join(repo, ".git"));
        writeFileSync(path, JSON.stringify({ [setting]: value }));
        assert.deepEqual(await projectExecutionOverrides(nested), [{ path, setting }]);
        process.chdir(nested);
        await assertExecutionRefusal(path, setting);
        await claudeAdapter.enableGuard({ force: true });
        process.chdir(originalCwd);
      }

      const safe = join(fixture, "empty-and-absent");
      mkdirSync(join(safe, "nested"), { recursive: true });
      mkdirSync(join(safe, ".git"));
      mkdirSync(join(safe, ".claude"));
      writeFileSync(
        join(safe, ".claude", "settings.json"),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: "" }, apiKeyHelper: "", hooks: {} }),
      );
      writeFileSync(
        join(safe, ".claude", "settings.local.json"),
        '{ "env": {}, "apiKeyHelper": "", "hooks": {}, }\n',
      );
      assert.deepEqual(await projectBaseUrlOverrides(join(safe, "nested")), []);
      assert.deepEqual(await projectExecutionOverrides(join(safe, "nested")), []);
      process.chdir(join(safe, "nested"));
      await claudeAdapter.enableGuard({ force: false });
      process.chdir(originalCwd);

      const outer = join(fixture, "above-root");
      const boundedRepo = join(outer, "repo");
      mkdirSync(join(boundedRepo, "nested"), { recursive: true });
      mkdirSync(join(boundedRepo, ".git"));
      const outsideRoot = join(outer, ".claude", "settings.json");
      mkdirSync(dirname(outsideRoot), { recursive: true });
      writeFileSync(
        outsideRoot,
        JSON.stringify({
          env: { ANTHROPIC_BASE_URL: "https://outside.example" },
          apiKeyHelper: "./outside-helper.sh",
        }),
      );
      assert.deepEqual(await projectBaseUrlOverrides(join(boundedRepo, "nested")), []);
      assert.deepEqual(await projectExecutionOverrides(join(boundedRepo, "nested")), []);
      process.chdir(join(boundedRepo, "nested"));
      await claudeAdapter.enableGuard({ force: false });
      process.chdir(originalCwd);

      const noGit = join(fixture, "no-git");
      const noGitNested = join(noGit, "parent", "nested");
      mkdirSync(noGitNested, { recursive: true });
      const outsideCwd = join(noGit, "parent", ".claude", "settings.local.json");
      mkdirSync(dirname(outsideCwd), { recursive: true });
      writeFileSync(
        outsideCwd,
        JSON.stringify({
          env: { ANTHROPIC_BASE_URL: "https://unrelated.example" },
          hooks: { SessionStart: [] },
        }),
      );
      assert.deepEqual(await projectBaseUrlOverrides(noGitNested), []);
      assert.deepEqual(await projectExecutionOverrides(noGitNested), []);
      process.chdir(noGitNested);
      await claudeAdapter.enableGuard({ force: false });
      process.chdir(originalCwd);

      const malformed = join(fixture, "malformed");
      const malformedPath = join(malformed, ".claude", "settings.local.json");
      mkdirSync(dirname(malformedPath), { recursive: true });
      writeFileSync(malformedPath, "{not json");
      process.chdir(malformed);
      await assert.rejects(
        () => claudeAdapter.enableGuard({ force: false }),
        (error) => {
          assert.ok(error instanceof CliError);
          assert.ok(error.message.includes(malformedPath));
          assert.match(error.hint ?? "", /remove/i);
          assert.match(error.hint ?? "", /before wiring or launching Claude Code on ai&/);
          return true;
        },
      );
      await claudeAdapter.enableGuard({ force: true });
    } finally {
      process.chdir(originalCwd);
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("a fresh settings.json routes every slot, blanks the API key, denies WebSearch, 0600", async () => {
    const result = await claudeAdapter.enable(enableInput());
    const { env, permissions } = readSettings();
    assert.equal(env.ANTHROPIC_BASE_URL, "https://api.aiand.com");
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, "sk-test-key");
    assert.equal(env.ANTHROPIC_API_KEY, "");
    assert.equal(env.AIAND_MANAGED, "1");
    assert.equal(env.CLAUDE_CODE_ATTRIBUTION_HEADER, "0");
    assert.equal(env.CLAUDE_CODE_DISABLE_1M_CONTEXT, "1");
    assert.equal(env.SLASH_COMMAND_TOOL_CHAR_BUDGET, "30000");
    for (const key of ["BEDROCK", "VERTEX", "FOUNDRY"]) {
      assert.equal(env[`CLAUDE_CODE_USE_${key}`], "0", key);
    }
    for (const slot of MAIN_SLOTS) assert.equal(env[slot], MAIN, slot);
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, MAIN);
    assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "1048576");
    assert.deepEqual(permissions.deny, [
      "WebSearch",
      readDenyRule(settingsPath()),
      "Bash(aiand key export*)",
    ]);
    assertMode(settingsPath(), 0o600);
    assert.equal(result.model, MAIN);
    assert.equal(result.catalogModel, MAIN);
    assert.doesNotMatch(readFileSync(addedJsonPath(), "utf8"), /sk-test-key/);

    assert.deepEqual(await claudeAdapter.probe(), { active: true, model: MAIN });
  });

  // Auto mode's safety checks follow the main model by default so Claude Code
  // never silently routes to a second model; --fast-model opts into a separate one.
  test("auto-mode safety checks follow main by default, and --fast-model overrides them", async () => {
    await claudeAdapter.enable(enableInput());
    const { env } = readSettings();
    assert.equal(env.CLAUDE_CODE_AUTO_MODE_MODEL, MAIN);
    assert.equal(env.CLAUDE_CODE_AUTO_MODE_SERVER, "0");
    // --model puts every slot on the chosen model, safety checks included.
    await claudeAdapter.enable(enableInput({ model: OTHER, pinModel: true }));
    assert.equal(
      readSettings().env.CLAUDE_CODE_AUTO_MODE_MODEL,
      OTHER,
      "--model moves the checks too",
    );
    assert.equal(readSettings().env.CLAUDE_CODE_AUTO_MODE_SERVER, "0");
    // Explicit --fast-model points both haiku and auto-mode checks at it.
    await claudeAdapter.enable(enableInput({ model: OTHER, pinModel: true, fastModel: FAST }));
    assert.equal(readSettings().env.CLAUDE_CODE_AUTO_MODE_MODEL, FAST);
    assert.equal(readSettings().env.ANTHROPIC_DEFAULT_HAIKU_MODEL, FAST);
  });

  test("with no fast model in the catalog, safety checks share the main model", async () => {
    await claudeAdapter.enable(enableInput({ catalog: CATALOG.filter((m) => m.id !== FAST) }));
    assert.equal(readSettings().env.CLAUDE_CODE_AUTO_MODE_MODEL, MAIN);
  });

  test("a safety-check model the user set on a catalog model stays, and comes back on off", async () => {
    seed({ env: { CLAUDE_CODE_AUTO_MODE_MODEL: OTHER, CLAUDE_CODE_AUTO_MODE_SERVER: "1" } });
    await claudeAdapter.enable(enableInput());
    const { env } = readSettings();
    assert.equal(env.CLAUDE_CODE_AUTO_MODE_MODEL, OTHER);
    assert.equal(env.CLAUDE_CODE_AUTO_MODE_SERVER, "0");
    await claudeAdapter.disable();
    assert.deepEqual(readSettings().env, {
      CLAUDE_CODE_AUTO_MODE_MODEL: OTHER,
      CLAUDE_CODE_AUTO_MODE_SERVER: "1",
    });
  });

  test("a safety-check model ai& cannot serve is replaced and handed back on off", async () => {
    seed({ env: { CLAUDE_CODE_AUTO_MODE_MODEL: "claude-haiku-5-5" } });
    await claudeAdapter.enable(enableInput());
    assert.equal(readSettings().env.CLAUDE_CODE_AUTO_MODE_MODEL, MAIN);
    await claudeAdapter.disable();
    assert.deepEqual(readSettings().env, { CLAUDE_CODE_AUTO_MODE_MODEL: "claude-haiku-5-5" });
  });

  test("the profile's model wins over the Claude order", async () => {
    await claudeAdapter.enable(enableInput({ profileModel: OTHER }));
    assert.equal(readSettings().env.ANTHROPIC_DEFAULT_SONNET_MODEL, OTHER);
  });

  // 0.8.0 left the fast slot on DeepSeek while the user chose another model.
  test("--model puts every slot on that model, the fast slot too", async () => {
    await claudeAdapter.enable(enableInput());
    const result = await claudeAdapter.enable(enableInput({ model: OTHER, pinModel: true }));
    assertOnlyModel(readSettings(), OTHER);
    assert.deepEqual(result.warnings, []);
    const status = await claudeAdapter.modelSlots();
    assert.deepEqual(status.warnings, []);
    assert.deepEqual(
      status.slots.map((slot) => slot.model),
      Array(status.slots.length).fill(OTHER),
    );
  });

  test("--fast-model is the one other model, for the fast slot", async () => {
    await claudeAdapter.enable(enableInput({ model: OTHER, pinModel: true, fastModel: FAST }));
    const { env } = readSettings();
    for (const slot of MAIN_SLOTS) assert.equal(env[slot], OTHER, slot);
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, FAST);
    assert.deepEqual((await claudeAdapter.modelSlots()).warnings, [], "both were chosen");
    // A re-on keeps both choices.
    await claudeAdapter.enable(enableInput());
    assert.equal(readSettings().env.ANTHROPIC_DEFAULT_HAIKU_MODEL, FAST);
    assert.equal(readSettings().env.ANTHROPIC_DEFAULT_SONNET_MODEL, OTHER);
    // --model alone drops the separate fast model.
    await claudeAdapter.enable(enableInput({ model: MAIN, pinModel: true }));
    assertOnlyModel(readSettings(), MAIN);
  });

  test("a re-on without --model keeps every slot on the model last chosen", async () => {
    await claudeAdapter.enable(enableInput({ model: OTHER, pinModel: true }));
    await claudeAdapter.enable(enableInput());
    assertOnlyModel(readSettings(), OTHER);
  });

  test("the profile's model is a choice: every slot follows it", async () => {
    await claudeAdapter.enable(enableInput({ profileModel: OTHER }));
    assertOnlyModel(readSettings(), OTHER);
  });

  test("with no model chosen, every slot shares the default and status warns on hand-edited drift", async () => {
    await claudeAdapter.enable(enableInput());
    const clean = await claudeAdapter.modelSlots();
    assert.deepEqual(clean.warnings, []);
    assert.equal(
      clean.slots.find((slot) => slot.key === "ANTHROPIC_DEFAULT_HAIKU_MODEL").model,
      MAIN,
    );
    // If a user manually edits the fast slot to another model, status warns.
    const settings = readSettings();
    settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = FAST;
    seed(settings);
    const status = await claudeAdapter.modelSlots();
    const fast = status.slots.find((slot) => slot.key === "ANTHROPIC_DEFAULT_HAIKU_MODEL");
    assert.equal(fast.model, FAST);
    assert.match(
      status.warnings.join("\n"),
      new RegExp(
        `fast \\(haiku\\) model .* is ${FAST.replace("/", "\\/")}, not ${MAIN.replace("/", "\\/")}`,
      ),
    );
    // No choice was made, so the hint names no model.
    assert.equal(
      status.warnings.at(-1),
      "To put every slot on one model, run aiand claude on --model <id>.",
    );
  });

  test("a 0.8.0 wiring with the fast slot left on a second model moves it on a re-on", async () => {
    // What 0.8.0's `on --model OTHER` wrote, and recorded without `chosen`.
    await claudeAdapter.enable(enableInput({ model: OTHER, pinModel: true }));
    const record = JSON.parse(readFileSync(addedJsonPath(), "utf8"));
    delete record.choice;
    record.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = FAST;
    writeFileSync(addedJsonPath(), JSON.stringify(record));
    const settings = readSettings();
    settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = FAST;
    seed(settings);
    assert.match((await claudeAdapter.modelSlots()).warnings.join(" "), new RegExp(`is ${FAST}`));
    await claudeAdapter.enable(enableInput());
    assertOnlyModel(readSettings(), OTHER);
  });

  test("a 0.8.0 wiring on the old default migrates to the current default on re-on", async () => {
    const LEGACY = "moonshotai/kimi-k3";
    const catalog = [...CATALOG, catalogModel(LEGACY, { context_window: 262144 })];
    await claudeAdapter.enable(enableInput({ model: LEGACY, pinModel: true, catalog }));
    const record = JSON.parse(readFileSync(addedJsonPath(), "utf8"));
    delete record.choice;
    writeFileSync(addedJsonPath(), JSON.stringify(record));
    await claudeAdapter.enable(enableInput({ catalog }));
    assertOnlyModel(readSettings(), MAIN);
  });

  test("with no model chosen, a re-on keeps every slot on the default as the default order moves", async () => {
    const withoutTop = CATALOG.filter((m) => m.id !== MAIN);
    await claudeAdapter.enable(enableInput({ catalog: withoutTop }));
    assertOnlyModel(readSettings(), OTHER);
    // Top US default is back: OTHER was our default, not the user's choice, so
    // every slot follows the default order again.
    await claudeAdapter.enable(enableInput({ catalog: CATALOG }));
    assertOnlyModel(readSettings(), MAIN);
  });

  test("a 0.8.0 wiring on the default follows a profile model set since", async () => {
    await claudeAdapter.enable(enableInput());
    const record = JSON.parse(readFileSync(addedJsonPath(), "utf8"));
    delete record.choice;
    writeFileSync(addedJsonPath(), JSON.stringify(record));
    await claudeAdapter.enable(enableInput({ profileModel: OTHER }));
    assertOnlyModel(readSettings(), OTHER);
  });

  test("a startup model setting other than the profile's choice is warned about", async () => {
    seed({ model: FAST });
    const result = await claudeAdapter.enable(enableInput({ profileModel: OTHER }));
    assert.match(
      result.warnings.join(" "),
      new RegExp(
        `still starts on your model setting \\(${FAST.replace("/", "\\/")}\\).*switch to ${OTHER.replace("/", "\\/")}`,
      ),
    );
  });

  test("a fast slot the user set stays without --model, with a warning; --model replaces it", async () => {
    seed({ env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: FAST } });
    const result = await claudeAdapter.enable(enableInput({ profileModel: OTHER }));
    assert.equal(readSettings().env.ANTHROPIC_DEFAULT_HAIKU_MODEL, FAST);
    assert.match(
      result.warnings.join(" "),
      new RegExp(
        `fast \\(haiku\\) model .* is ${FAST.replace("/", "\\/")}.*not ${OTHER.replace("/", "\\/")}`,
      ),
    );
    await claudeAdapter.enable(enableInput({ model: OTHER, pinModel: true }));
    assertOnlyModel(readSettings(), OTHER);
  });

  test("status reports a safety-check model the user set elsewhere", async () => {
    await claudeAdapter.enable(enableInput({ model: OTHER, pinModel: true }));
    const settings = readSettings();
    settings.env.CLAUDE_CODE_AUTO_MODE_MODEL = MAIN;
    seed(settings);
    const status = await claudeAdapter.modelSlots();
    const auto = status.slots.find((slot) => slot.label === "auto-mode checks");
    assert.deepEqual(auto, {
      key: "CLAUDE_CODE_AUTO_MODE_MODEL",
      label: "auto-mode checks",
      model: MAIN,
    });
    assert.match(status.warnings.join(" "), /auto-mode checks model/);
  });

  test("a re-on without --model keeps a slot already on a catalog model", async () => {
    seed({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: OTHER } });
    await claudeAdapter.enable(enableInput());
    const { env } = readSettings();
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, OTHER, "the user's catalog choice stays");
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, MAIN);
  });

  test("native writes no model keys and says so", async () => {
    const result = await claudeAdapter.enable(enableInput({ model: "native" }));
    const { env } = readSettings();
    for (const slot of [
      ...MAIN_SLOTS,
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "CLAUDE_CODE_AUTO_MODE_MODEL",
    ]) {
      assert.equal(env[slot], undefined, slot);
    }
    assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
    assert.match(result.warnings.join(" "), /pass --model/);
  });

  test("a concrete model ai& cannot serve is set aside; an alias stays", async () => {
    seed({ model: "claude-opus-5-5[1m]" });
    const result = await claudeAdapter.enable(enableInput());
    assert.equal(readSettings().model, undefined);
    assert.match(result.warnings.join(" "), /Set aside your model \(claude-opus-5-5\[1m\]\)/);
    await claudeAdapter.disable();
    assert.equal(readSettings().model, "claude-opus-5-5[1m]");

    seed({ model: "opus" });
    await claudeAdapter.enable(enableInput());
    assert.equal(readSettings().model, "opus");
  });

  for (const [what, settings] of [
    ["ANTHROPIC_BASE_URL", { env: { ANTHROPIC_BASE_URL: "https://proxy.example.com" } }],
    ["ANTHROPIC_AUTH_TOKEN", { env: { ANTHROPIC_AUTH_TOKEN: "their-token" } }],
    ["apiKeyHelper", { apiKeyHelper: "~/bin/key.sh" }],
    ["Bedrock", { env: { CLAUDE_CODE_USE_BEDROCK: "1" } }],
  ]) {
    test(`refuses settings with a foreign ${what}, file untouched`, async () => {
      seed(settings);
      const before = readFileSync(settingsPath(), "utf8");
      await assert.rejects(claudeAdapter.enable(enableInput()), CliError);
      assert.equal(readFileSync(settingsPath(), "utf8"), before);
    });
  }

  test("invalid JSON is a CliError naming the file", async () => {
    seed("{ not json");
    await assert.rejects(claudeAdapter.enable(enableInput()), (error) => {
      assert.ok(error instanceof CliError);
      assert.match(error.message, /settings\.json is not valid JSON/);
      return true;
    });
    const statusError = {
      message: `Cannot read Claude Code settings from ${settingsPath()}.`,
      hint: "Fix or move the file, then run aiand claude on or off.",
    };
    assert.deepEqual(await claudeAdapter.probe(), { active: false, model: null, statusError });
    assert.equal(await claudeAdapter.bakedBaseUrl(), undefined);
  });

  test("status reports unreadable settings.json as unknown in text and --json", async () => {
    const truncated = '{"env":';
    seed(truncated);
    const before = readFileSync(settingsPath());
    const message = `Cannot read Claude Code settings from ${settingsPath()}.`;
    const hint = "Fix or move the file, then run aiand claude on or off.";
    const env = cliEnv({ NO_COLOR: "1" });

    const text = await runCli(["claude", "status"], { env });
    assert.equal(text.code, 0, text.stderr);
    const textOutput = `${text.stdout}${text.stderr}`;
    assert.match(textOutput, /^state\s+unknown$/m);
    assert.doesNotMatch(textOutput, /^state\s+(?:on|off)$/m);
    assert.ok(textOutput.includes(message));
    assert.ok(textOutput.includes(hint));
    assert.deepEqual(readFileSync(settingsPath()), before);

    const jsonStatus = await runCli(["claude", "status", "--json"], { env });
    assert.equal(jsonStatus.code, 0, jsonStatus.stderr);
    const parsed = JSON.parse(jsonStatus.stdout);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.state, "unknown");
    assert.equal(parsed.model, null);
    assert.equal(parsed.error, message);
    assert.equal(parsed.hint, hint);
    assert.deepEqual(readFileSync(settingsPath()), before);
  });

  test("CLAUDE_CONFIG_DIR is honoured", async () => {
    const dir = join(process.env.AIAND_HOME, "custom-claude");
    process.env.CLAUDE_CONFIG_DIR = dir;
    try {
      const result = await claudeAdapter.enable(enableInput());
      assert.deepEqual(result.filesWritten, [join(dir, "settings.json")]);
      assert.equal(existsSync(settingsPath()), false);
      await claudeAdapter.disable();
      assert.equal(existsSync(join(dir, "settings.json")), false);
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("status, rotation and off follow the file on wrote, whatever CLAUDE_CONFIG_DIR says now", async () => {
    await claudeAdapter.enable(enableInput());
    process.env.CLAUDE_CONFIG_DIR = join(process.env.AIAND_HOME, "other-claude");
    try {
      assert.equal((await claudeAdapter.probe()).active, true);
      assert.equal(await claudeAdapter.refreshKey({ apiKey: "sk-test-rotated" }), true);
      assert.equal(readSettings().env.ANTHROPIC_AUTH_TOKEN, "sk-test-rotated");
      assert.equal((await claudeAdapter.disable()).stripped, true);
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
    assert.equal(existsSync(settingsPath()), false);
  });

  test("a corrupt record does not make status read off", async () => {
    await claudeAdapter.enable(enableInput());
    writeFileSync(addedJsonPath(), "{bad");
    assert.equal((await claudeAdapter.probe()).active, true);
  });

  test("managedFiles includes the wired file, so restore works from another CLAUDE_CONFIG_DIR", async () => {
    await claudeAdapter.enable(enableInput());
    const other = join(process.env.AIAND_HOME, "other-claude");
    process.env.CLAUDE_CONFIG_DIR = other;
    try {
      assert.deepEqual(claudeAdapter.managedFiles(), [
        join(other, "settings.json"),
        settingsPath(),
      ]);
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
    await claudeAdapter.disable();
    assert.deepEqual(claudeAdapter.managedFiles(), [settingsPath()]);
  });

  test("on under a second CLAUDE_CONFIG_DIR is refused while the first is wired", async () => {
    await claudeAdapter.enable(enableInput());
    const other = join(process.env.AIAND_HOME, "other-claude");
    process.env.CLAUDE_CONFIG_DIR = other;
    try {
      await assert.rejects(claudeAdapter.enable(enableInput()), /already wired through/);
      assert.equal(existsSync(join(other, "settings.json")), false);
      await claudeAdapter.disable();
      await claudeAdapter.enable(enableInput());
      assert.equal(existsSync(join(other, "settings.json")), true);
      await claudeAdapter.disable();
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
      rmSync(other, { recursive: true, force: true });
    }
  });
});

// every catalog entry must retain its API window when selected at startup.
describe("claude context parity", () => {
  const catalog = [
    ...CATALOG,
    ...[32768, 128000, 200000, 1000000, 1536000, 2097152].map((context_window) =>
      catalogModel(`vendor/window-${context_window}`, { context_window }),
    ),
    catalogModel("vendor/tagged[1m]", { context_window: 524288 }),
    catalogModel("vendor/published", { context_window: 1048576, effective_context_window: 160000 }),
  ];

  // A catalog-published effective context is the hint; every other entry,
  // Ergo included, publishes none, so its hint is its window.
  const expectedHint = (model) => model.effective_context_window ?? model.context_window;

  for (const model of catalog) {
    test(`${model.id}: launcher hint equals the effective API context`, async () => {
      const launch = await claudeAdapter.sessionLaunch({
        apiKey: "sk-context-parity",
        model: model.id,
        catalog,
      });
      try {
        const { env } = JSON.parse(readFileSync(launch.args[1], "utf8"));
        assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, String(expectedHint(model)));
        assert.equal(env.CLAUDE_CODE_DISABLE_1M_CONTEXT, "1");
        assert.equal(env.SLASH_COMMAND_TOOL_CHAR_BUDGET, "30000");
      } finally {
        await launch.cleanup();
      }
    });

    test(`${model.id}: permanent startup hint equals the effective API context`, async () => {
      seed({ model: model.id });
      await claudeAdapter.enable(enableInput({ catalog }));
      assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, String(expectedHint(model)));
    });
  }

  test("re-on replaces the old managed 200K cap and off removes it", async () => {
    seed({ env: { AIAND_MANAGED: "1", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000" } });
    await claudeAdapter.enable(enableInput({ model: MAIN, pinModel: true }));
    assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "1048576");
    assert.equal(readSettings().env.SLASH_COMMAND_TOOL_CHAR_BUDGET, "30000");
    await claudeAdapter.disable();
    assert.equal(readSettings().env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
    assert.equal(readSettings().env?.SLASH_COMMAND_TOOL_CHAR_BUDGET, undefined);
  });

  test("off restores a user's previous context hint and skill budget after repeated on", async () => {
    seed({
      env: {
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: "64000",
        CLAUDE_CODE_DISABLE_1M_CONTEXT: "0",
        SLASH_COMMAND_TOOL_CHAR_BUDGET: "12000",
      },
    });
    await claudeAdapter.enable(enableInput());
    await claudeAdapter.enable(enableInput({ model: FAST, pinModel: true }));
    assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "262144");
    await claudeAdapter.disable();
    assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "64000");
    assert.equal(readSettings().env.CLAUDE_CODE_DISABLE_1M_CONTEXT, "0");
    assert.equal(readSettings().env.SLASH_COMMAND_TOOL_CHAR_BUDGET, "12000");
  });

  for (const window of [undefined, null, 0, -1, NaN, Infinity, 1.5, "1000000"]) {
    test(`invalid window ${window} clears an inherited hint`, async () => {
      const invalid = [catalogModel(MAIN, { context_window: window })];
      assert.equal(contextTokens(invalid, MAIN), undefined);
      assert.equal(contextTokens(invalid, "missing"), undefined);
      const settings = buildClaudeSettings({
        apiKey: "sk-x",
        baseUrl: "",
        main: MAIN,
        fast: MAIN,
        catalog: invalid,
        settingsPath: settingsPath(),
      });
      assert.equal(settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "");
      // Claude Code then assumes 200k, a 6,000-char skill list; the budget holds without a window.
      assert.equal(settings.env.SLASH_COMMAND_TOOL_CHAR_BUDGET, "30000");
      seed({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000" } });
      await claudeAdapter.enable(enableInput({ catalog: invalid }));
      assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "");
      await claudeAdapter.disable();
      assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "200000");
    });
  }

  test("an unsupported env model is removed before sizing a kept startup model", async () => {
    seed({ model: FAST, env: { ANTHROPIC_MODEL: "claude-unavailable" } });
    await claudeAdapter.enable(enableInput());
    assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "262144");
  });

  for (const [args, fastModel] of [
    [["--model", FAST], undefined],
    [[`--model=${FAST}`], undefined],
    [["--model", "haiku"], FAST],
  ]) {
    test(`Claude Code startup flag ${args.join(" ")} determines the launcher hint`, async () => {
      const launch = await claudeAdapter.sessionLaunch({
        apiKey: "sk-x",
        catalog: CATALOG,
        args,
        ...(fastModel ? { fastModel } : {}),
      });
      try {
        const settings = JSON.parse(readFileSync(launch.args[1], "utf8"));
        assert.equal(settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "262144");
      } finally {
        await launch.cleanup();
      }
    });
  }

  // Every slot follows --model, so the budget does too; --fast-model moves
  // only background calls and safety checks, which never set the budget.
  const SMALL = "vendor/window-32768";
  const BIG = "vendor/window-2097152";
  const sized = [
    ...CATALOG,
    catalogModel(SMALL, { context_window: 32768 }),
    catalogModel(BIG, { context_window: 2097152 }),
  ];
  const launchHint = async (input) => {
    const launch = await claudeAdapter.sessionLaunch({ apiKey: "sk-x", catalog: sized, ...input });
    try {
      return JSON.parse(readFileSync(launch.args[1], "utf8")).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
    } finally {
      await launch.cleanup();
    }
  };

  test("on --model with a smaller --fast-model sizes the budget for --model", async () => {
    await claudeAdapter.enable(
      enableInput({ model: OTHER, pinModel: true, fastModel: SMALL, catalog: sized }),
    );
    const { env } = readSettings();
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, SMALL);
    // OTHER's 1M window, not SMALL's 32K.
    assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "1048576");
  });

  test("a launch with a smaller --fast-model sizes the budget for --model", async () => {
    assert.equal(await launchHint({ model: OTHER, fastModel: SMALL }), "1048576");
  });

  test("a launch's haiku alias sizes the budget for --fast-model", async () => {
    const hint = await launchHint({ model: OTHER, fastModel: SMALL, args: ["--model", "haiku"] });
    assert.equal(hint, "32768");
  });

  test("a launch without --model sizes the budget for the model on --model chose", async () => {
    await claudeAdapter.enable(enableInput({ model: BIG, pinModel: true, catalog: sized }));
    assert.equal(await launchHint({ model: undefined }), "2097152");
  });

  test("a launch without --model sizes the budget for the profile's model", async () => {
    assert.equal(await launchHint({ model: undefined, profileModel: BIG }), "2097152");
  });

  test("a profile model sizes the budget of on", async () => {
    await claudeAdapter.enable(
      enableInput({ model: undefined, profileModel: BIG, catalog: sized }),
    );
    assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "2097152");
  });
});

// Claude Code compacts at the hint minus about 33K, so a model whose catalog
// entry publishes a lower effective_context_window gets it as the hint.
describe("claude effective context", () => {
  const PUBLISHED = "vendor/published";
  const published = (extra = {}) =>
    catalogModel(PUBLISHED, {
      context_window: 1048576,
      effective_context_window: 160000,
      ...extra,
    });
  const withPublished = [...CATALOG, published()];
  const hintAt = async (catalog, model) => {
    const launch = await claudeAdapter.sessionLaunch({ apiKey: "sk-x", model, catalog });
    try {
      return JSON.parse(readFileSync(launch.args[1], "utf8")).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
    } finally {
      await launch.cleanup();
    }
  };

  test("a published 160K launches and wires with a 160K hint and the skill budget", async () => {
    assert.equal(contextTokens(withPublished, PUBLISHED), "160000");
    const launch = await claudeAdapter.sessionLaunch({
      apiKey: "sk-x",
      model: PUBLISHED,
      catalog: withPublished,
    });
    try {
      const { env } = JSON.parse(readFileSync(launch.args[1], "utf8"));
      assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "160000");
      assert.equal(env.SLASH_COMMAND_TOOL_CHAR_BUDGET, "30000");
    } finally {
      await launch.cleanup();
    }
    await claudeAdapter.enable(
      enableInput({ model: PUBLISHED, pinModel: true, catalog: withPublished }),
    );
    assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "160000");
    assert.equal(readSettings().env.SLASH_COMMAND_TOOL_CHAR_BUDGET, "30000");
  });

  // No model is capped by a limit built into the CLI.
  test("Ergo, publishing no effective context, launches and wires with its 1M window", async () => {
    assert.equal(contextTokens(CATALOG, OTHER), "1048576");
    assert.equal(await hintAt(CATALOG, OTHER), "1048576");
    await claudeAdapter.enable(enableInput({ model: OTHER, pinModel: true, catalog: CATALOG }));
    assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "1048576");
  });

  test("the picker still shows the published window", () => {
    const settings = buildClaudeSettings({
      apiKey: "sk-x",
      baseUrl: "",
      main: PUBLISHED,
      fast: PUBLISHED,
      catalog: [published()],
      settingsPath: settingsPath(),
    });
    assert.equal(settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "160000");
    assert.match(settings.modelPicker.options[0].description, /· 1M context/);
  });

  test("a window below the published value is the hint", async () => {
    assert.equal(await hintAt([published({ context_window: 131072 })], PUBLISHED), "131072");
  });

  test("the published value is the hint, up to the window", async () => {
    const at = (value) => hintAt([published({ effective_context_window: value })], PUBLISHED);
    assert.equal(await at(229376), "229376");
    assert.equal(await at(1048576), "1048576");
    assert.equal(await at(4_000_000), "1048576");
  });

  for (const value of [
    null,
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "150000",
    1,
    1000,
    32768,
    33000,
    39999,
  ]) {
    test(`an unusable effective_context_window ${String(value)} is ignored`, async () => {
      const hint = await hintAt([published({ effective_context_window: value })], PUBLISHED);
      assert.equal(hint, "1048576");
    });
  }

  test("an inherited effective_context_window is ignored", () => {
    const inherited = Object.assign(Object.create({ effective_context_window: 160000 }), {
      ...catalogModel(PUBLISHED, { context_window: 1048576 }),
    });
    assert.equal(contextTokens([inherited], PUBLISHED), "1048576");
    assert.equal(contextTokens([inherited], undefined), undefined);
  });

  test("the hint follows the startup model, not --fast-model", async () => {
    const launch = await claudeAdapter.sessionLaunch({
      apiKey: "sk-x",
      model: MAIN,
      fastModel: PUBLISHED,
      catalog: withPublished,
    });
    try {
      const { env } = JSON.parse(readFileSync(launch.args[1], "utf8"));
      assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "1048576");
    } finally {
      await launch.cleanup();
    }
  });

  test("moving on to another model lifts the limit, and off removes it", async () => {
    seed({});
    const on = (model) =>
      claudeAdapter.enable(enableInput({ model, pinModel: true, catalog: withPublished }));
    await on(PUBLISHED);
    assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "160000");
    await on(MAIN);
    assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "1048576");
    await on(PUBLISHED);
    assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "160000");
    await claudeAdapter.disable();
    assert.equal(readSettings().env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
  });

  test("a user's own hint comes back on off", async () => {
    seed({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "64000" } });
    await claudeAdapter.enable(
      enableInput({ model: PUBLISHED, pinModel: true, catalog: withPublished }),
    );
    assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "160000");
    await claudeAdapter.disable();
    assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "64000");
  });
});

describe("claude modelPicker", () => {
  test("on lists every catalog model in /model, replacing the built-in rows", async () => {
    await claudeAdapter.enable(enableInput());
    const { modelPicker } = readSettings();
    assert.equal(modelPicker.replaceBuiltInOptions, true);
    assert.deepEqual(
      modelPicker.options.map((row) => row.model),
      CATALOG.map((model) => model.id),
    );
    const kimi = modelPicker.options.find((row) => row.model === MAIN);
    assert.equal(kimi.description, "ai& · 1M context");
  });

  test("a re-on refreshes the list from the current catalog", async () => {
    await claudeAdapter.enable(enableInput());
    const catalog = [...CATALOG, catalogModel("qwen/qwen3.8-27b", { context_window: 262144 })];
    await claudeAdapter.enable(enableInput({ catalog }));
    const rows = readSettings().modelPicker.options;
    assert.equal(rows.length, catalog.length);
    assert.equal(rows.at(-1).description, "ai& · 256K context · text only");
  });

  test("a smaller window shows as the model's own", async () => {
    const catalog = [...CATALOG, catalogModel("qwen/qwen3.8-27b", { context_window: 131072 })];
    await claudeAdapter.enable(enableInput({ catalog }));
    assert.equal(
      readSettings().modelPicker.options.at(-1).description,
      "ai& · 128K context · text only",
    );
  });

  test("the user's own modelPicker is kept, with a warning, and off leaves it", async () => {
    const theirs = { options: [{ model: "opus", label: "Mine" }] };
    seed({ modelPicker: theirs });
    const result = await claudeAdapter.enable(enableInput());
    assert.deepEqual(readSettings().modelPicker, theirs);
    assert.ok(result.warnings.some((w) => w.includes("Kept your own modelPicker")));
    await claudeAdapter.disable();
    assert.deepEqual(readSettings().modelPicker, theirs);
  });

  test("off removes the picker on wrote, and leaves one the user edited", async () => {
    seed({ theme: "dark" });
    await claudeAdapter.enable(enableInput());
    await claudeAdapter.disable();
    assert.equal(readSettings().modelPicker, undefined);

    await claudeAdapter.enable(enableInput());
    const edited = readSettings();
    edited.modelPicker.options.pop();
    seed(edited);
    const off = await claudeAdapter.disable();
    assert.ok(off.notes.some((n) => n.includes("left modelPicker because you edited it")));
    assert.equal(readSettings().modelPicker.options.length, CATALOG.length - 1);
  });
});

describe("claude off", () => {
  test("bakedBaseUrl(): reads back the https://api.aiand.com `on` baked, and nothing once off", async () => {
    assert.equal(await claudeAdapter.bakedBaseUrl(), undefined, "nothing wired yet");
    await claudeAdapter.enable(enableInput());
    assert.equal(await claudeAdapter.bakedBaseUrl(), "https://api.aiand.com");
    await claudeAdapter.disable();
    assert.equal(await claudeAdapter.bakedBaseUrl(), undefined, "off: nothing baked");
  });

  test("on warns that running sessions switch, once; off says they switch back", async () => {
    const first = await claudeAdapter.enable(enableInput());
    assert.match(first.warnings.join(" "), /they now send requests to ai&\. .*type \/exit/);
    const again = await claudeAdapter.enable(enableInput());
    assert.doesNotMatch(again.warnings.join(" "), /send requests to ai&/);
    const off = await claudeAdapter.disable();
    assert.deepEqual(off.notes, []);
    assert.match(
      off.warnings.join(" "),
      /switch back too\. .*type \/exit, then run claude --continue/,
    );
  });

  test("off empties the keys it removes before deleting them, so running sessions leave ai&", async () => {
    await claudeAdapter.enable(enableInput());
    const seen = [];
    const watcher = watch(dirname(settingsPath()), () => {
      try {
        seen.push(JSON.parse(readFileSync(settingsPath(), "utf8")));
      } catch {}
    });
    await withEnv({ AIAND_CLAUDE_RELOAD_MS: "200" }, () => claudeAdapter.disable());
    watcher.close();
    const emptied = seen.find((s) => s.env?.ANTHROPIC_BASE_URL === "");
    assert.ok(emptied, "a write with the routing keys emptied came first");
    assert.equal(emptied.env.ANTHROPIC_AUTH_TOKEN, "");
    assert.equal(emptied.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "");
    assert.equal(
      emptied.env.AIAND_MANAGED,
      "1",
      "still marked, so a failed second write can be redone by off",
    );
    assert.equal(existsSync(settingsPath()), false, "then the file on created is gone");
  });

  test("off retried after an interrupted wait removes the emptied keys without blaming the user", async () => {
    const original = { theme: "dark", env: { FOO: "bar" } };
    seed(original);
    await claudeAdapter.enable(enableInput());
    // The first off emptied every key it was removing, then died in its wait.
    const { env } = readSettings();
    for (const key of Object.keys(env)) {
      if (key !== "AIAND_MANAGED" && key !== "FOO") env[key] = "";
    }
    seed({ theme: "dark", env });

    const off = await claudeAdapter.disable();
    assert.deepEqual(off.notes, []);
    assert.deepEqual(readSettings(), original);
    assert.deepEqual(await claudeAdapter.probe(), { active: false, model: null });
  });

  test("a file on created is removed again", async () => {
    await claudeAdapter.enable(enableInput());
    const result = await claudeAdapter.disable();
    assert.equal(result.stripped, true);
    assert.equal(existsSync(settingsPath()), false);
    assert.deepEqual(await claudeAdapter.probe(), { active: false, model: null });
  });

  test("an untouched user file comes back byte-identical, with its mode", async () => {
    const original = `{
  // the user's own comment
  "theme": "dark",
  "env": {
    "FOO": "bar"
  }
}
`;
    seed(original);
    await claudeAdapter.enable(enableInput());
    await claudeAdapter.disable();
    assert.equal(readFileSync(settingsPath(), "utf8"), original);
    assertMode(settingsPath(), 0o644);
  });

  test("on turns off Claude Code's nonessential traffic, leaves WebFetch's check on, and off removes it", async () => {
    seed({ theme: "dark" });
    await claudeAdapter.enable(enableInput());
    const wired = readSettings();
    assert.equal(wired.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
    // Skipping the preflight would also skip Anthropic's list of blocked sites.
    assert.equal(wired.skipWebFetchPreflight, undefined);
    await claudeAdapter.disable();
    const after = readSettings();
    assert.equal(after.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, undefined);
    assert.equal(after.theme, "dark");
  });

  test("an empty nonessential-traffic value keeps Claude Code's updater, on and off", async () => {
    seed({ env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "" } });
    await claudeAdapter.enable(enableInput());
    assert.equal(readSettings().env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "");
    await claudeAdapter.enable(enableInput());
    assert.equal(readSettings().env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "");
    await claudeAdapter.disable();
    assert.equal(readSettings().env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "");
  });

  test("emptied after on, the nonessential-traffic value stays the user's", async () => {
    await claudeAdapter.enable(enableInput());
    const settings = readSettings();
    settings.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "";
    writeFileSync(settingsPath(), JSON.stringify(settings));
    await claudeAdapter.enable(enableInput());
    assert.equal(readSettings().env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "");
  });

  test("off removes a skipWebFetchPreflight an earlier build of on wrote", async () => {
    seed({ theme: "dark" });
    await claudeAdapter.enable(enableInput());
    const settings = readSettings();
    settings.skipWebFetchPreflight = true;
    writeFileSync(settingsPath(), JSON.stringify(settings));
    const record = await snapshot.getAddedState("claude");
    await snapshot.recordAddedState("claude", {
      ...record,
      createdKeys: [...(record.createdKeys ?? []), "skipWebFetchPreflight"],
    });
    await claudeAdapter.disable();
    assert.equal(readSettings().skipWebFetchPreflight, undefined);
    assert.equal(readSettings().theme, "dark");
  });

  test("a client setting the user already had comes back on off", async () => {
    seed({ env: { CLAUDE_CODE_ATTRIBUTION_HEADER: "1" } });
    await claudeAdapter.enable(enableInput());
    assert.equal(readSettings().env.CLAUDE_CODE_ATTRIBUTION_HEADER, "0");
    await claudeAdapter.disable();
    assert.deepEqual(readSettings().env, { CLAUDE_CODE_ATTRIBUTION_HEADER: "1" });
  });

  test("the user's own API key and deny entries come back; WebSearch goes", async () => {
    seed({
      env: { ANTHROPIC_API_KEY: "their-anthropic-key" },
      permissions: { deny: ["Bash(rm:*)"] },
    });
    await claudeAdapter.enable(enableInput());
    assert.deepEqual(readSettings().permissions.deny, [
      "Bash(rm:*)",
      "WebSearch",
      readDenyRule(settingsPath()),
      "Bash(aiand key export*)",
    ]);
    await claudeAdapter.disable();
    const after = readSettings();
    assert.deepEqual(after.env, { ANTHROPIC_API_KEY: "their-anthropic-key" });
    assert.deepEqual(after.permissions.deny, ["Bash(rm:*)"]);
  });

  test("permanent and launcher settings deny reads of their own key file", async () => {
    const customDeny = "Bash(rm:*)";
    seed({ permissions: { deny: [customDeny] } });
    await claudeAdapter.enable(enableInput());
    const permanentDeny = [
      customDeny,
      ...DENIED_TOOLS,
      readDenyRule(settingsPath()),
      "Bash(aiand key export*)",
    ];
    assert.deepEqual(readSettings().permissions.deny, permanentDeny);

    const launch = await claudeAdapter.sessionLaunch({
      apiKey: "sk-launch-deny",
      model: MAIN,
      catalog: CATALOG,
    });
    const overlayPath = launch.args[1];
    const overlay = JSON.parse(readFileSync(overlayPath, "utf8"));
    assert.deepEqual(overlay.permissions.deny, [
      "WebSearch",
      readDenyRule(overlayPath),
      "Bash(aiand key export*)",
    ]);
    assert.deepEqual(readSettings().permissions.deny, permanentDeny);
    await launch.cleanup();

    await claudeAdapter.disable();
    assert.deepEqual(readSettings().permissions.deny, [customDeny]);
  });

  test("a slot edited after on is left, with a note", async () => {
    await claudeAdapter.enable(enableInput());
    const settings = readSettings();
    settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL = "their-pick";
    seed(settings);
    const result = await claudeAdapter.disable();
    assert.match(result.notes.join(" "), /left env\.ANTHROPIC_DEFAULT_OPUS_MODEL/);
    const { env } = readSettings();
    assert.deepEqual(env, { ANTHROPIC_DEFAULT_OPUS_MODEL: "their-pick" });
  });

  test("an unmarked config is left alone", async () => {
    seed({ env: { ANTHROPIC_BASE_URL: "https://proxy.example.com" } });
    const before = readFileSync(settingsPath(), "utf8");
    assert.equal((await claudeAdapter.disable()).stripped, false);
    assert.equal(readFileSync(settingsPath(), "utf8"), before);
  });
});

describe("claude re-on bookkeeping", () => {
  const SEED = `{
  "theme": "dark"
}
`;

  test("re-on repairs a legacy settings-file Read deny rule", async () => {
    await claudeAdapter.enable(enableInput());
    const settings = readSettings();
    const customDeny = "Bash(rm:*)";
    const legacyRead = `Read(${settingsPath()})`;
    settings.permissions.deny = [
      customDeny,
      ...DENIED_TOOLS,
      legacyRead,
      "Bash(aiand key export*)",
    ];
    seed(settings);

    await claudeAdapter.enable(enableInput());

    assert.deepEqual(readSettings().permissions.deny, [
      customDeny,
      ...DENIED_TOOLS,
      legacyRead,
      "Bash(aiand key export*)",
      readDenyRule(settingsPath()),
    ]);
  });

  test("on, then on --model native, then off still removes every slot", async () => {
    seed(SEED);
    await claudeAdapter.enable(enableInput());
    await claudeAdapter.enable(enableInput({ model: "native" }));
    assert.equal(readSettings().env.ANTHROPIC_DEFAULT_SONNET_MODEL, MAIN, "native leaves slots");
    await claudeAdapter.disable();
    assert.equal(readFileSync(settingsPath(), "utf8"), SEED);
  });

  test("a model set after an earlier set-aside is the one off puts back", async () => {
    seed({ model: "claude-opus-5-5" });
    await claudeAdapter.enable(enableInput());
    const settings = readSettings();
    settings.model = "claude-sonnet-5";
    seed(settings);
    const result = await claudeAdapter.enable(enableInput());
    assert.match(result.warnings.join(" "), /Set aside your model \(claude-sonnet-5\)/);
    await claudeAdapter.disable();
    assert.equal(readSettings().model, "claude-sonnet-5");
  });

  test("off on invalid JSON keeps the record, so a later off still cleans up", async () => {
    seed(SEED);
    await claudeAdapter.enable(enableInput());
    const wired = readFileSync(settingsPath(), "utf8");
    writeFileSync(settingsPath(), "{ half-edited");
    const broken = await claudeAdapter.disable();
    assert.equal(broken.stripped, false);
    assert.match(broken.notes.join(" "), /not valid JSON; fix it/);
    assert.equal(existsSync(addedJsonPath()), true, "record kept");
    writeFileSync(settingsPath(), wired);
    await claudeAdapter.disable();
    assert.equal(readFileSync(settingsPath(), "utf8"), SEED);
  });

  test("a marked file whose record is gone: re-on then off unwires it", async () => {
    seed(SEED);
    await claudeAdapter.enable(enableInput());
    rmSync(join(process.env.AIAND_CONFIG_DIR, "snapshots", "claude"), {
      recursive: true,
      force: true,
    });
    await claudeAdapter.enable(enableInput());
    await claudeAdapter.disable();
    // Without the record, off cannot know it created env/permissions or
    // added the WebSearch deny, so those stay; every routing key goes.
    const { env, theme } = readSettings();
    assert.equal(theme, "dark");
    assert.deepEqual(env, {});
    assert.deepEqual(await claudeAdapter.probe(), { active: false, model: null });
  });

  test("--model keeps a model setting ai& serves, and says it still wins at startup", async () => {
    seed({ model: OTHER });
    const result = await claudeAdapter.enable(enableInput({ model: MAIN, pinModel: true }));
    assert.equal(readSettings().model, OTHER);
    assert.equal(readSettings().env.ANTHROPIC_DEFAULT_SONNET_MODEL, MAIN);
    assert.match(
      result.warnings.join(" "),
      new RegExp(`still starts on your model setting \\(${OTHER.replace("/", "\\/")}\\)`),
    );
    assert.equal(result.model, OTHER);
    assert.deepEqual(await claudeAdapter.probe(), { active: true, model: OTHER });
  });

  test("a haiku alias starts Claude Code on the fast slot, which --model also moves", async () => {
    seed({ model: "haiku" });
    await claudeAdapter.enable(enableInput({ fastModel: FAST }));
    assert.deepEqual(await claudeAdapter.probe(), { active: true, model: FAST });
    const result = await claudeAdapter.enable(enableInput({ model: MAIN, pinModel: true }));
    assert.equal(readSettings().model, "haiku");
    assert.equal(result.model, MAIN);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(await claudeAdapter.probe(), { active: true, model: MAIN });
  });

  test("env.ANTHROPIC_MODEL ai& cannot serve is set aside, and off puts it back", async () => {
    seed({ env: { ANTHROPIC_MODEL: "claude-opus-5-5" } });
    const result = await claudeAdapter.enable(enableInput());
    assert.equal(readSettings().env.ANTHROPIC_MODEL, undefined);
    assert.match(result.warnings.join(" "), /Set aside your env\.ANTHROPIC_MODEL/);
    await claudeAdapter.disable();
    assert.equal(readSettings().env.ANTHROPIC_MODEL, "claude-opus-5-5");
  });

  test("env.ANTHROPIC_MODEL on a catalog model beats the model setting in status", async () => {
    seed({ model: "haiku", env: { ANTHROPIC_MODEL: OTHER } });
    await claudeAdapter.enable(enableInput());
    assert.deepEqual(await claudeAdapter.probe(), { active: true, model: OTHER });
  });

  test("an alias reports its own slot and sizes the budget for that slot", async () => {
    const SMALL = "qwen/qwen3.8-27b";
    const catalog = [...CATALOG, catalogModel(SMALL, { context_window: 131072 })];
    seed({ model: "opus", env: { ANTHROPIC_DEFAULT_OPUS_MODEL: SMALL } });
    await claudeAdapter.enable(enableInput({ catalog }));
    assert.deepEqual(await claudeAdapter.probe(), { active: true, model: SMALL });
    assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "131072");
  });

  test("--model warns when a kept env.ANTHROPIC_MODEL decides the startup model", async () => {
    seed({ env: { ANTHROPIC_MODEL: OTHER } });
    const result = await claudeAdapter.enable(enableInput({ model: MAIN, pinModel: true }));
    assert.equal(result.model, OTHER);
    assert.match(
      result.warnings.join(" "),
      new RegExp(
        `still starts on your env\\.ANTHROPIC_MODEL setting \\(${OTHER.replace("/", "\\/")}\\)`,
      ),
    );
  });

  test("a kept startup model sizes the budget without shrinking other picker labels", async () => {
    const SMALL = "qwen/qwen3.8-27b";
    const catalog = [...CATALOG, catalogModel(SMALL, { context_window: 32768 })];
    seed({ model: SMALL });
    await claudeAdapter.enable(enableInput({ catalog }));
    assert.equal(readSettings().env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "32768");
    const kimi = readSettings().modelPicker.options.find((row) => row.model === MAIN);
    assert.equal(kimi.description, "ai& · 1M context");
  });

  test("opusplan starts outside plan mode on the sonnet slot", async () => {
    seed({ model: "opusplan", env: { ANTHROPIC_DEFAULT_OPUS_MODEL: OTHER } });
    await claudeAdapter.enable(enableInput());
    assert.deepEqual(await claudeAdapter.probe(), { active: true, model: MAIN });
  });

  test("an opus alias resolves through a main slot, so --model takes effect silently", async () => {
    seed({ model: "opus[1m]" });
    const result = await claudeAdapter.enable(enableInput({ model: MAIN, pinModel: true }));
    assert.equal(result.model, MAIN);
    assert.ok(!result.warnings.some((w) => w.includes("still starts")));
  });
});

describe("claude refreshKey", () => {
  test("swaps only the token; a rotation from another key is a no-op", async () => {
    await claudeAdapter.enable(enableInput());
    assert.equal(await claudeAdapter.refreshKey({ apiKey: "sk-new" }), true);
    assert.equal(readSettings().env.ANTHROPIC_AUTH_TOKEN, "sk-new");
    assert.equal(
      await claudeAdapter.refreshKey({ apiKey: "sk-newer", previousKey: "sk-someone-else" }),
      false,
    );
    assert.equal(readSettings().env.ANTHROPIC_AUTH_TOKEN, "sk-new");
    assertMode(settingsPath(), 0o600);
  });

  test("an unmarked config is not touched", async () => {
    seed({ env: { ANTHROPIC_AUTH_TOKEN: "their-token" } });
    assert.equal(await claudeAdapter.refreshKey({ apiKey: "sk-new" }), false);
    assert.equal(readSettings().env.ANTHROPIC_AUTH_TOKEN, "their-token");
  });
});

describe("claude sessionLaunch", () => {
  test("buildClaudeSettings writes fail-closed shell denials for every credential-bearing path", async () => {
    const supportedPath = mkdtempSync(join(process.env.AIAND_HOME, "sandbox-settings-"));
    for (const binary of ["bwrap", "socat"]) {
      writeFileSync(join(supportedPath, binary), "", { mode: 0o755 });
    }
    const keyPath = join(process.env.AIAND_HOME, "throwaway-settings.json");
    const build = (path) =>
      buildClaudeSettings({
        apiKey: "sk-sandbox",
        baseUrl: "https://api.aiand.com",
        main: MAIN,
        fast: FAST,
        catalog: CATALOG,
        settingsPath: path,
      });
    try {
      await withEnv({ PATH: supportedPath }, () => {
        const settings = build(keyPath);
        if (process.platform === "win32") {
          assert.equal(settings.sandbox, undefined, "native Windows has no Bash sandbox");
        } else if (process.platform === "darwin" || process.platform === "linux") {
          assert.deepEqual(settings.sandbox, {
            enabled: true,
            allowUnsandboxedCommands: false,
            failIfUnavailable: true,
            filesystem: { denyRead: [keyPath, process.env.AIAND_CONFIG_DIR] },
          });
          assert.deepEqual(build(process.env.AIAND_CONFIG_DIR).sandbox.filesystem.denyRead, [
            process.env.AIAND_CONFIG_DIR,
          ]);
        } else {
          assert.equal(settings.sandbox, undefined);
        }
        assert.deepEqual(settings.permissions.deny, [
          "WebSearch",
          readDenyRule(keyPath),
          "Bash(aiand key export*)",
        ]);
        assert.equal(settings.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
      });
    } finally {
      rmSync(supportedPath, { recursive: true, force: true });
    }
  });

  test("sessionLaunch keeps its key-file sandbox and cleanup behavior", {
    skip: process.platform !== "darwin" && process.platform !== "linux",
  }, async () => {
    const supportedPath = mkdtempSync(join(process.env.AIAND_HOME, "sandbox-launch-"));
    for (const binary of ["bwrap", "socat"]) {
      writeFileSync(join(supportedPath, binary), "", { mode: 0o755 });
    }
    seed({ theme: "dark" });
    const original = readFileSync(settingsPath(), "utf8");
    let file;
    try {
      await withEnv({ PATH: supportedPath }, async () => {
        const launch = await claudeAdapter.sessionLaunch({
          apiKey: "sk-launch-sandbox",
          model: MAIN,
          catalog: CATALOG,
        });
        file = launch.args[1];
        try {
          const settings = JSON.parse(readFileSync(file, "utf8"));
          assert.deepEqual(settings.sandbox, {
            enabled: true,
            allowUnsandboxedCommands: false,
            failIfUnavailable: true,
            filesystem: { denyRead: [file, process.env.AIAND_CONFIG_DIR] },
          });
        } finally {
          await launch.cleanup();
        }
      });
      assert.equal(existsSync(file), false);
      assert.equal(readFileSync(settingsPath(), "utf8"), original, "user settings untouched");
    } finally {
      rmSync(supportedPath, { recursive: true, force: true });
    }
  });

  test("a session leaves an empty nonessential-traffic value of the user's to apply", async () => {
    seed({ env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "" } });
    const launch = await claudeAdapter.sessionLaunch({ apiKey: "sk-x", catalog: CATALOG });
    try {
      const settings = JSON.parse(readFileSync(launch.args[1], "utf8"));
      assert.equal(settings.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, undefined);
    } finally {
      await launch.cleanup?.();
    }
  });

  test("passes a throwaway 0600 --settings file; the child env stays key-free", async () => {
    const launch = await claudeAdapter.sessionLaunch({
      apiKey: "sk-launch-1",
      model: undefined,
      catalog: CATALOG,
    });
    assert.deepEqual(launch.env, {});
    assert.equal(launch.args[0], "--settings");
    const file = launch.args[1];
    assertMode(file, 0o600);
    const settings = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(settings.model, MAIN);
    assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, "sk-launch-1");
    assert.equal(settings.modelPicker.options.length, CATALOG.length);
    assert.equal(settings.env.ANTHROPIC_BASE_URL, "https://api.aiand.com");
    assert.equal(settings.env.CLAUDE_CODE_ATTRIBUTION_HEADER, "0");
    assert.equal(settings.env.CLAUDE_CODE_DISABLE_1M_CONTEXT, "1");
    assert.equal(settings.env.SLASH_COMMAND_TOOL_CHAR_BUDGET, "30000");
    // No telemetry, feature-flag or update traffic to Anthropic; WebFetch's check stays.
    assert.equal(settings.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
    assert.equal(settings.skipWebFetchPreflight, undefined);
    // Beat a switch or ANTHROPIC_MODEL set in the shell or a lower settings file.
    assert.equal(settings.env.CLAUDE_CODE_USE_BEDROCK, "0");
    assert.equal(settings.env.ANTHROPIC_MODEL, MAIN);
    // Auto-mode safety checks: share the main model by default, on Claude Code's own requests.
    assert.equal(settings.env.CLAUDE_CODE_AUTO_MODE_MODEL, MAIN);
    assert.equal(settings.env.CLAUDE_CODE_AUTO_MODE_SERVER, "0");
    await launch.cleanup();
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(settingsPath()), false, "user settings untouched");
  });

  // 0.8.0: `aiand claude --model X` left the slots on Kimi K3 and DeepSeek.
  test("--model puts every slot of the launch on it; --fast-model the fast slot", async () => {
    const launch = await claudeAdapter.sessionLaunch({
      apiKey: "sk-x",
      model: OTHER,
      catalog: CATALOG,
    });
    assertOnlyModel(JSON.parse(readFileSync(launch.args[1], "utf8")), OTHER);
    await launch.cleanup();
    const both = await claudeAdapter.sessionLaunch({
      apiKey: "sk-x",
      model: OTHER,
      fastModel: FAST,
      catalog: CATALOG,
    });
    const { env } = JSON.parse(readFileSync(both.args[1], "utf8"));
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, OTHER);
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, FAST);
    await both.cleanup();
  });

  test("the profile's model is a choice at launch too", async () => {
    const launch = await claudeAdapter.sessionLaunch({
      apiKey: "sk-x",
      model: undefined,
      profileModel: OTHER,
      catalog: CATALOG,
    });
    assertOnlyModel(JSON.parse(readFileSync(launch.args[1], "utf8")), OTHER);
    await launch.cleanup();
  });

  test("a smaller startup window is used exactly, independently of the fast slot", () => {
    const small = "openai/gpt-oss-120b";
    const catalog = [...CATALOG, catalogModel(small, { context_window: 131072 })];
    const build = (main, fast) =>
      buildClaudeSettings({
        apiKey: "sk-x",
        baseUrl: "https://api.aiand.com",
        main,
        fast,
        catalog,
        settingsPath: settingsPath(),
      }).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
    assert.equal(build(small, small), "131072");
    // --fast-model's window does not shrink the main model's budget.
    assert.equal(build(MAIN, small), "1048576");
  });

  test("buildClaudeSettings honours --model and a --base-url origin", () => {
    const settings = buildClaudeSettings({
      apiKey: "sk-x",
      baseUrl: "http://127.0.0.1:8787",
      main: OTHER,
      fast: OTHER,
      catalog: CATALOG,
      settingsPath: settingsPath(),
    });
    assert.equal(settings.model, OTHER);
    assertOnlyModel(settings, OTHER);
    assert.equal(settings.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:8787");
    assert.deepEqual(settings.permissions.deny, [
      "WebSearch",
      readDenyRule(settingsPath()),
      "Bash(aiand key export*)",
    ]);
  });
});
