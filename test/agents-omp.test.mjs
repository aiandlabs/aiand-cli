// OMP (Oh My Pi) adapter: the on/off/status wiring the ai& gateway needs for
// an omp session, plus the surgical YAML editors that edit omp's two config
// files. Launcher tests live in test/run-agent.test.mjs.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import test, { beforeEach, describe } from "node:test";
import { pathToFileURL } from "node:url";
import { CliError } from "../dist/cli/errors.js";
import {
  assertMode,
  enableInput as baseEnableInput,
  CLOSED_URL,
  catalogModel,
  cliEnv,
  FAKE_API_KEY,
  hermeticPath,
  plantStub,
  plantWindowsTools,
  runCli,
  seedCatalogCache,
  systemRootEnv,
  withTestEnv,
} from "./helpers.mjs";

withTestEnv("aiand-omp-test-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.AIAND_API_KEY = "sk-test-123";
  // test/setup.mjs clears PI_CONFIG_DIR and XDG_DATA_HOME globally; the
  // deletes below are belt-and-braces so this file stays hermetic even when
  // run without the preload.
  delete process.env.PI_CONFIG_DIR;
  // Same reason: a developer's own XDG-migrated omp would redirect the
  // session dir out from under the default-location assertions.
  delete process.env.XDG_DATA_HOME;
  mkdirSync(join(process.env.AIAND_HOME, ".omp", "agent"), { recursive: true });
  mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
});

const { ompAdapter } = await import("../dist/agents/omp/adapter.js");
const { OMP_MANAGED_STARTUP_DISABLED_PROVIDERS } = await import("../dist/agents/omp/launch.js");
const { buildOmpProviderBlock, ompModelEntry } = await import("../dist/agents/omp/provider.js");
const { OMP_KEY_EXPORT_DENY, withOmpKeyExportDeny, withoutOmpKeyExportDeny } = await import(
  "../dist/agents/omp/approvals.js"
);
const { parseYaml, parseScalar, readYamlMapping, renderScalar, yamlDelete, yamlRender, yamlSet } =
  await import("../dist/agents/omp/yaml.js");
const { restoreSnapshot, snapshotFiles } = await import("../dist/agents/snapshot.js");

beforeEach(() => {
  rmSync(join(process.env.AIAND_HOME, ".omp"), { recursive: true, force: true });
  rmSync(join(process.env.AIAND_CONFIG_DIR, "snapshots", "omp"), {
    recursive: true,
    force: true,
  });
  mkdirSync(join(process.env.AIAND_HOME, ".omp", "agent"), { recursive: true });
});

const agentDir = () => join(process.env.AIAND_HOME, ".omp", "agent");
const modelsPath = () => join(agentDir(), "models.yml");
const configPath = () => join(agentDir(), "config.yml");
const addedRecord = () => join(process.env.AIAND_CONFIG_DIR, "snapshots", "omp", "added.json");

const CATALOG = [
  catalogModel("zai-org/glm-5.3", { capabilities: ["tools", "vision"] }),
  catalogModel("qwen/qwen3.8-27b"),
];

const UNAUTH_DISCOVERY_PROVIDERS = [
  "alibaba-coding-plan",
  "charm-hyper",
  "commandcode",
  "kilo",
  "venice",
  "zenmux",
];

const MANAGED_STARTUP_DISABLED_PROVIDERS =
  `abliteration aimlapi alibaba-coding-plan alibaba-token-plan amazon-bedrock anthropic apple azure
baseten bedrock-mantle cerebras charm-hyper cline-pass cloudflare-ai-gateway commandcode coreweave
cursor deepinfra deepseek devin firepass fireworks github-copilot gitlab-duo gitlab-duo-agent
gmi-cloud google google-antigravity google-gemini-cli google-vertex groq huggingface kilo kimi-code
litellm llama.cpp lm-studio local meta minimax minimax-code minimax-code-cn mistral moonshot
muse-code nanogpt novita nvidia ollama ollama-cloud openai openai-codex opencode-go opencode-zen
openrouter qianfan qwen-portal sakana siliconflow siliconflow-cn singularityapi-dev singularityapi-tech
stepfun synthetic together typesafe umans venice vercel-ai-gateway vllm wafer-serverless web xai
xai-oauth xiaomi xiaomi-token-plan-ams xiaomi-token-plan-cn xiaomi-token-plan-sgp yolo-auto zai zenmux
zhipu-coding-plan`
    .trim()
    .split(/\s+/);

const TELEMETRY_CONFIG_SEED = (checkUpdate = true) =>
  [
    "# telemetry ownership must not disturb routing or comments",
    "symbolPreset: unicode",
    "modelRoles:",
    "  default: qwen/qwen3.8-27b",
    "  fallback: anthropic/claude-haiku-4-5",
    "startup:",
    `  checkUpdate: ${checkUpdate}`,
    "  releaseChannel: beta",
    "disabledProviders:",
    "  - user-provider",
    "  - kilo",
    "bash:",
    "  patterns:",
    '    - match: "aiand key export*"',
    "      approval: deny",
    "",
  ].join("\n");

const enableInput = (overrides = {}) =>
  baseEnableInput({
    apiKey: "sk-enable-1",
    model: "zai-org/glm-5.3",
    catalog: CATALOG,
    baseUrl: "https://api.aiand.com",
    ...overrides,
  });

const readText = (path) => readFileSync(path, "utf8");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const configDefault = () => readYamlMapping(readText(configPath())).modelRoles.default;

// A user's own models.yml: a comment, another provider, their key.
const MODELS_SEED = [
  "# my omp providers",
  "providers:",
  "  openai:",
  "    baseUrl: https://api.openai.com/v1",
  "    apiKey: sk-user-openai",
  "",
].join("\n");

const CONFIG_SEED = (defaultModel) =>
  ["symbolPreset: unicode", "modelRoles:", `  default: ${defaultModel}`, ""].join("\n");

/** Seed the two files the way a user's omp would have them. */
function seedUserFiles(defaultModel = "anthropic/claude-haiku-4-5") {
  writeFileSync(modelsPath(), MODELS_SEED);
  writeFileSync(configPath(), CONFIG_SEED(defaultModel));
  return { models: readFileSync(modelsPath()), config: readFileSync(configPath()) };
}

/** Our stamped provider block with a routable URL, nothing else in the file. */
const MARKED_MODELS = [
  "providers:",
  "  aiand:",
  "    baseUrl: https://api.aiand.com/v1",
  "    apiKey: sk-x",
  "    managedBy: aiand",
  "",
].join("\n");

/** The same provider a user named `aiand` themselves: no stamp, never ours. */
const FOREIGN_MODELS = [
  "providers:",
  "  aiand:",
  "    baseUrl: https://api.aiand.com/v1",
  "    apiKey: sk-foreign",
  "",
].join("\n");

/** Every seed line still present in `text`, in order (comment, bytes, order). */
function assertLinesKept(text, seed) {
  let pos = -1;
  for (const line of seed.split("\n")) {
    if (line.trim() === "") continue;
    pos = text.indexOf(line, pos + 1);
    assert.ok(pos >= 0, `lost line: ${JSON.stringify(line)}`);
  }
}

const keyExportDeny = () => ({ match: "aiand key export*", approval: "deny" });
const bashPatterns = (text) => readYamlMapping(text).bash.patterns;
const countKeyExportDenies = (text) =>
  bashPatterns(text).filter(
    (rule) => rule?.match === OMP_KEY_EXPORT_DENY && rule?.approval === "deny",
  ).length;

describe("omp key-export approval deny", () => {
  test("key-export deny is first, idempotent, and preserves existing bash rules and comments", () => {
    assert.equal(OMP_KEY_EXPORT_DENY, "aiand key export*");
    for (const empty of ["", "bash:\n  patterns: []\n"]) {
      const added = withOmpKeyExportDeny(empty);
      assert.equal(added.added, true);
      assert.deepEqual(bashPatterns(added.text), [keyExportDeny()]);
    }
    const emptyDocument = withOmpKeyExportDeny("");
    assert.equal(withoutOmpKeyExportDeny(emptyDocument.text), "");

    const populated =
      "# keep the heading\n" +
      "tools:\n" +
      "  approval: prompt\n" +
      "  approvalMode: manual\n" +
      "bash:  # shell policy\n" +
      "  patterns:  # ordered rules\n" +
      '    - match: "*"\n' +
      "      approval: allow  # an earlier broad allow must not win\n" +
      "    # keep this comment beside the user's rule\n" +
      "    - match: 'echo *'\n" +
      "      approval: prompt\n" +
      "symbolPreset: unicode\n";
    const inserted =
      '    - match: "aiand key export*"\n' + "      approval: deny\n" + '    - match: "*"\n';
    const merged = withOmpKeyExportDeny(populated);
    assert.equal(merged.added, true);
    assert.equal(merged.text, populated.replace('    - match: "*"\n', inserted));
    assert.deepEqual(bashPatterns(merged.text)[0], keyExportDeny());
    assert.deepEqual(bashPatterns(merged.text).slice(1), bashPatterns(populated));
    assert.deepEqual(withOmpKeyExportDeny(merged.text), { text: merged.text, added: false });
    assert.equal(withoutOmpKeyExportDeny(merged.text), populated);

    for (const [quote, approvalQuote] of [
      ["", ""],
      ["'", '"'],
      ['"', "'"],
    ]) {
      const preExisting =
        "bash:\n" +
        "  patterns:\n" +
        `    - match: ${quote}${OMP_KEY_EXPORT_DENY}${quote}\n` +
        `      approval: ${approvalQuote}deny${approvalQuote}\n`;
      assert.deepEqual(withOmpKeyExportDeny(preExisting), {
        text: preExisting,
        added: false,
      });
      assert.equal(
        withOmpKeyExportDeny(preExisting).added
          ? withoutOmpKeyExportDeny(preExisting)
          : preExisting,
        preExisting,
      );
    }

    for (const approval of ["allow", "prompt"]) {
      const original =
        "bash:\n" +
        "  patterns:\n" +
        `    - match: "${OMP_KEY_EXPORT_DENY}"\n` +
        `      approval: ${approval}\n`;
      const added = withOmpKeyExportDeny(original);
      assert.equal(added.added, true);
      assert.deepEqual(bashPatterns(added.text), [
        keyExportDeny(),
        { match: OMP_KEY_EXPORT_DENY, approval },
      ]);
      assert.equal(withoutOmpKeyExportDeny(added.text), original);
    }
  });

  test("key-export deny rejects a non-sequence bash.patterns without changing the config", () => {
    for (const seed of [
      "bash:\n  patterns: nope\n",
      "bash:\n  patterns:\n    match: aiand key export*\n",
      "bash:\n  patterns: {broken}\n",
    ]) {
      let output = seed;
      assert.throws(
        () => {
          output = withOmpKeyExportDeny(seed).text;
        },
        SyntaxError,
        JSON.stringify(seed),
      );
      assert.equal(output, seed, "no partially edited document is returned");
    }
  });
});

describe("omp adapter", () => {
  test("id/label/bin/aliases/install/managedFiles", () => {
    assert.equal(ompAdapter.id, "omp");
    assert.equal(ompAdapter.label, "Oh My Pi");
    assert.equal(ompAdapter.bin, "omp");
    assert.deepEqual(ompAdapter.aliases, ["oh-my-pi"]);
    // The hint downloads the pinned release asset, verifies the digest,
    // and leaves the binary at omp's own default location.
    assert.match(ompAdapter.install.command, /oh-my-pi\/releases\/download\/v\d+\.\d+\.\d+\/omp-/);
    assert.doesNotMatch(ompAdapter.install.command, /\|\s*sh\b/);
    assert.doesNotMatch(ompAdapter.install.command, /omp\.sh\/install/);
    if (process.platform === "win32") {
      assert.match(ompAdapter.install.command, /omp-\d+\.\d+\.\d+\.exe/);
      assert.match(ompAdapter.install.command, /Get-FileHash/);
    } else {
      assert.match(ompAdapter.install.command, /\/\.local\/bin\/omp/);
      assert.match(ompAdapter.install.command, /sha256sum -c -|shasum -a 256 -c -/);
    }
    assert.equal(ompAdapter.install.url, "https://omp.sh");
    assert.deepEqual(ompAdapter.managedFiles(), [modelsPath(), configPath()]);
  });

  test("ompAgentDir honors PI_CODING_AGENT_DIR and PI_CONFIG_DIR", () => {
    const elsewhere = join(process.env.AIAND_HOME, "elsewhere", "agent");
    process.env.PI_CODING_AGENT_DIR = elsewhere;
    try {
      assert.deepEqual(ompAdapter.managedFiles(), [
        join(elsewhere, "models.yml"),
        join(elsewhere, "config.yml"),
      ]);
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
    process.env.PI_CONFIG_DIR = "custom-omp";
    try {
      assert.deepEqual(ompAdapter.managedFiles(), [
        join(process.env.AIAND_HOME, "custom-omp", "agent", "models.yml"),
        join(process.env.AIAND_HOME, "custom-omp", "agent", "config.yml"),
      ]);
    } finally {
      delete process.env.PI_CONFIG_DIR;
    }
  });

  // restore --force after an agent-dir move —
  // managedFiles() must cover the recorded paths, not just the
  // current env's, or restoreSnapshot refuses them.
  test("managedFiles(): includes the recorded paths after the agent dir moved", async () => {
    const elsewhere = join(process.env.AIAND_HOME, "elsewhere", "agent");
    process.env.PI_CODING_AGENT_DIR = elsewhere;
    try {
      mkdirSync(elsewhere, { recursive: true });
      seedUserFiles();
      await snapshotFiles("omp", ompAdapter.managedFiles());
      await ompAdapter.enable(enableInput());
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }

    // Back in a shell without the relocation env: the widened
    // list still names both dirs' files, with no duplicates.
    assert.deepEqual(ompAdapter.managedFiles(), [
      modelsPath(),
      configPath(),
      join(elsewhere, "models.yml"),
      join(elsewhere, "config.yml"),
    ]);

    // The manifest names the moved dir's files; restore must
    // accept them instead of throwing "not a managed file".
    assert.equal(await restoreSnapshot("omp", ompAdapter.managedFiles()), true);
  });

  test("probe(): absent config is inactive with no model", async () => {
    assert.deepEqual(await ompAdapter.probe(), { active: false, model: null });
  });

  test("probe(): foreign aiand block without the marker is never active", async () => {
    writeFileSync(modelsPath(), FOREIGN_MODELS);
    assert.equal((await ompAdapter.probe()).active, false);
  });

  test("probe(): marked provider with a non-routable baseUrl is inactive", async () => {
    writeFileSync(
      modelsPath(),
      "providers:\n  aiand:\n    baseUrl: ftp://example.com\n    managedBy: aiand\n",
    );
    assert.equal((await ompAdapter.probe()).active, false);
  });

  test("probe(): marked provider and an aiand-prefixed default report the catalog id", async () => {
    writeFileSync(modelsPath(), MARKED_MODELS);
    writeFileSync(configPath(), "modelRoles:\n  default: aiand/zai-org/glm-5.3\n");
    assert.deepEqual(await ompAdapter.probe(), { active: true, model: "zai-org/glm-5.3" });
  });

  test("probe(): marked provider with no pinned model is active with no model", async () => {
    writeFileSync(modelsPath(), MARKED_MODELS);
    assert.deepEqual(await ompAdapter.probe(), { active: true, model: null });
  });

  // Routability plus the stamp is not ownership
  // either — with a live record, a block the user repointed at
  // their own routable origin is theirs: status reads inactive,
  // the same answer off gives.
  test("probe(): a repointed baseUrl reads inactive while the stamp survives", async () => {
    seedUserFiles();
    await ompAdapter.enable(enableInput());
    writeFileSync(
      modelsPath(),
      readText(modelsPath()).replace(
        "baseUrl: https://api.aiand.com/v1",
        "baseUrl: https://api.their-own-origin.com/v1",
      ),
    );
    assert.equal((await ompAdapter.probe()).active, false);
  });

  // The record alone backstops a stamp a rewrite
  // dropped — the block still routes to the baseUrl `on` wrote,
  // so status reads it active, like off would strip it.
  test("probe(): a stamp-dropped block the record still proves reads active", async () => {
    seedUserFiles();
    await ompAdapter.enable(enableInput());
    // A rewrite that drops unknown keys takes our managedBy
    // stamp but leaves the block (and its baseUrl) in place.
    writeFileSync(modelsPath(), readText(modelsPath()).replace("    managedBy: aiand\n", ""));
    assert.deepEqual(await ompAdapter.probe(), { active: true, model: "zai-org/glm-5.3" });
  });

  test("local model labels fall back to the ID when the label is not literal text", () => {
    for (const name of [
      "{env:EXAMPLE}",
      "{file:example}",
      "x\u202ey",
      "x\x1b[0m",
      "x\u200by",
      "x\u{e0000}y",
      "x\u{e007f}y",
      "x\u{ffff}y",
    ]) {
      const row = catalogModel("vendor/chat", {
        name,
        reasoning_efforts: ["low", name],
        reasoning_effort_default: name,
      });
      const block = buildOmpProviderBlock({ apiKey: "test", catalog: [row] });
      assert.equal(block.models[0].name, "vendor/chat");
      assert.deepEqual(block.models[0].thinking, { mode: "effort", efforts: ["low"] });
      assert.equal(yamlRender({ entry: block.models[0] }).includes(name), false);
      assert.throws(() => ompModelEntry(catalogModel(name)), /model ID/);
    }
  });

  test("model entries omit malformed token limits and nonfinite prices", () => {
    const row = catalogModel("vendor/chat");
    const entry = ompModelEntry({
      ...row,
      context_window: "unknown",
      max_output_tokens: Infinity,
      input_per_1m: "not a price",
      output_per_1m: "Infinity",
      reasoning_efforts: "invalid",
    });
    assert.equal(Object.hasOwn(entry, "contextWindow"), false);
    assert.equal(Object.hasOwn(entry, "maxTokens"), false);
    assert.deepEqual(entry.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(entry.reasoning, false);
  });

  test("a session rejects an invalid default before writing a model overlay", async () => {
    await assert.rejects(
      ompAdapter.sessionLaunch({
        apiKey: "test",
        catalog: [catalogModel("vendor/chat")],
        model: "{env:EXAMPLE}",
      }),
      /model ID/,
    );
  });

  test("buildOmpProviderBlock: local catalog entries retain model metadata and empty catalogs remain override-only", () => {
    const legacy = {
      baseUrl: "https://gw.example/v1",
      apiKey: "sk-1",
      managedBy: "aiand",
    };
    const input = { baseUrl: "https://gw.example/", apiKey: "sk-1" };
    assert.deepEqual(buildOmpProviderBlock(input), legacy, "the omitted-catalog API is unchanged");
    assert.deepEqual(buildOmpProviderBlock({ ...input, catalog: [] }), legacy);
    assert.equal(buildOmpProviderBlock({ apiKey: "sk-1" }).baseUrl, "https://api.aiand.com/v1");

    const catalog = [
      catalogModel('vendor/reasoning: "cold" #1', {
        name: 'Reasoning: "cold" #1\nSecond line',
        capabilities: ["tools", "vision", "reasoning"],
        context_window: 200000,
        max_output_tokens: 65536,
        reasoning_efforts: ["low", "high"],
        reasoning_effort_default: "high",
        description: "Do not copy {env:AIAND_API_KEY} or {file:/tmp/secret}",
        input: "0.125",
        output: "1.5",
        cached_input_per_1m: "0.05",
      }),
      catalogModel("vendor/yen", {
        name: "Yen: text #2",
        capabilities: ["tools", "reasoning"],
        context_window: 64000,
        max_output_tokens: null,
        reasoning_efforts: ["minimal", "max"],
        reasoning_effort_default: "medium",
        currency: "jpy",
        input: "100",
        output: "200",
      }),
      catalogModel("vendor/plain"),
    ];
    const block = buildOmpProviderBlock({ ...input, catalog });
    assert.deepEqual(ompModelEntry(catalog[0]), block.models[0]);
    assert.deepEqual(block, {
      ...legacy,
      api: "openai-completions",
      models: [
        {
          id: 'vendor/reasoning: "cold" #1',
          name: 'Reasoning: "cold" #1\nSecond line',
          reasoning: true,
          thinking: { mode: "effort", efforts: ["low", "high"], defaultLevel: "high" },
          input: ["text", "image"],
          contextWindow: 200000,
          maxTokens: 65536,
          supportsTools: true,
          cost: { input: 0.125, output: 1.5, cacheRead: 0, cacheWrite: 0 },
        },
        {
          id: "vendor/yen",
          name: "Yen: text #2",
          reasoning: true,
          thinking: { mode: "effort", efforts: ["minimal", "max"] },
          input: ["text"],
          contextWindow: 64000,
          maxTokens: 64000,
          supportsTools: true,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
        {
          id: "vendor/plain",
          name: "vendor/plain",
          reasoning: false,
          input: ["text"],
          contextWindow: 128000,
          maxTokens: 32768,
          supportsTools: true,
          cost: { input: 0.6, output: 2.2, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    });

    assert.equal(JSON.stringify(block).includes("description"), false);
    assert.equal(JSON.stringify(block).includes("{env:AIAND_API_KEY}"), false);
    assert.equal(JSON.stringify(block).includes("{file:/tmp/secret}"), false);
    for (const entry of block.models) {
      assert.equal(Object.hasOwn(entry, "apiKey"), false);
      const rendered = yamlRender({ entry });
      assert.deepEqual(
        readYamlMapping(rendered).entry,
        entry,
        "catalog strings survive YAML escaping",
      );
    }
    assert.ok(yamlRender({ entry: block.models[0] }).includes("\\nSecond line"));
  });

  test("bakedBaseUrl(): reads back the URL `on` baked, and nothing once off", async () => {
    seedUserFiles();
    assert.equal(await ompAdapter.bakedBaseUrl(), undefined, "nothing wired yet");
    await ompAdapter.enable(enableInput());
    assert.equal(await ompAdapter.bakedBaseUrl(), "https://api.aiand.com/v1");
    await ompAdapter.disable();
    assert.equal(await ompAdapter.bakedBaseUrl(), undefined, "off: nothing baked");
  });

  test("enable(): wires the provider block, keeps the user's files", async () => {
    const seed = seedUserFiles();
    const result = await ompAdapter.enable(enableInput());
    assert.deepEqual(result.filesWritten, [modelsPath(), configPath()]);
    assert.equal(result.model, "zai-org/glm-5.3");
    assert.equal(result.catalogModel, "zai-org/glm-5.3");

    const modelsText = readText(modelsPath());
    const models = readYamlMapping(modelsText);
    assert.deepEqual(models.providers.aiand, {
      baseUrl: "https://api.aiand.com/v1",
      apiKey: "sk-enable-1",
      managedBy: "aiand",
    });
    assert.deepEqual(models.providers.openai, {
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-user-openai",
    });
    assertLinesKept(modelsText, String(seed.models));

    const config = readYamlMapping(readText(configPath()));
    assert.equal(config.symbolPreset, "unicode");
    assert.equal(config.modelRoles.default, "aiand/zai-org/glm-5.3");

    // The key lives in the file, never in the added-state record.
    const record = readJson(addedRecord());
    assert.ok(!JSON.stringify(record).includes("sk-enable-1"));
    assert.equal(record.previousDefaultModel, "anthropic/claude-haiku-4-5");
    assert.equal(record.wroteDefaultModel, "aiand/zai-org/glm-5.3");

    // models.yml holds the session key: private for as long as it lives there.
    if (process.platform !== "win32") {
      assertMode(modelsPath(), 0o600);
    }

    // probe reads the real files back.
    assert.deepEqual(await ompAdapter.probe(), { active: true, model: "zai-org/glm-5.3" });
  });

  test("enable(): telemetry false suppresses update checks and unauthenticated discovery and off restores only aiand-owned writes", async () => {
    writeFileSync(modelsPath(), MODELS_SEED);
    const seed = TELEMETRY_CONFIG_SEED(true);
    writeFileSync(configPath(), seed);

    await ompAdapter.enable(enableInput({ telemetry: false }));
    const afterOn = readText(configPath());
    const enabled = readYamlMapping(afterOn);
    const expectedProviders = [
      "user-provider",
      "kilo",
      "alibaba-coding-plan",
      "charm-hyper",
      "commandcode",
      "venice",
      "zenmux",
    ];
    assert.equal(enabled.startup.checkUpdate, false);
    assert.equal(enabled.startup.releaseChannel, "beta");
    assert.deepEqual(enabled.disabledProviders, expectedProviders);
    assert.equal(enabled.modelRoles.default, "qwen/qwen3.8-27b");
    assert.equal(enabled.modelRoles.fallback, "anthropic/claude-haiku-4-5");
    assert.ok(afterOn.includes("# telemetry ownership must not disturb routing or comments"));
    assert.equal(countKeyExportDenies(afterOn), 1);
    for (const provider of UNAUTH_DISCOVERY_PROVIDERS) {
      assert.equal(
        enabled.disabledProviders.filter((entry) => entry === provider).length,
        1,
        provider,
      );
    }

    const firstRecord = readJson(addedRecord());
    assert.equal(firstRecord.telemetry.previousCheckUpdate, true);
    assert.equal(firstRecord.telemetry.wroteCheckUpdate, false);
    assert.deepEqual(firstRecord.telemetry.previousDisabledProviders, ["user-provider", "kilo"]);
    assert.deepEqual(firstRecord.telemetry.addedDisabledProviders, [
      "alibaba-coding-plan",
      "charm-hyper",
      "commandcode",
      "venice",
      "zenmux",
    ]);
    assert.ok(!JSON.stringify(firstRecord).includes("sk-enable-1"));

    await ompAdapter.enable(enableInput({ telemetry: false }));
    assert.equal(readText(configPath()), afterOn, "re-on neither duplicates nor claims values");
    assert.deepEqual(readJson(addedRecord()), firstRecord, "re-on keeps the first undo record");

    await ompAdapter.disable();
    assert.equal(
      readText(configPath()),
      seed,
      "off restores the user's prior values byte-for-byte",
    );
    assert.equal(readFileSync(modelsPath()).equals(Buffer.from(MODELS_SEED)), true);
  });

  test("enable(): absent or true telemetry leaves user update and discovery settings unchanged", async () => {
    for (const telemetry of [undefined, true]) {
      for (const checkUpdate of [true, false]) {
        writeFileSync(modelsPath(), MODELS_SEED);
        const seed = TELEMETRY_CONFIG_SEED(checkUpdate);
        writeFileSync(configPath(), seed);

        await ompAdapter.enable(enableInput({ telemetry }));
        assert.equal(readText(configPath()), seed);
        const record = readJson(addedRecord());
        assert.equal(record.telemetry, undefined);

        await ompAdapter.enable(enableInput({ telemetry }));
        assert.equal(readText(configPath()), seed);
        assert.deepEqual(readJson(addedRecord()), record);

        await ompAdapter.disable();
        assert.equal(readText(configPath()), seed);
        assert.equal(readFileSync(modelsPath()).equals(Buffer.from(MODELS_SEED)), true);
      }
    }
  });

  test("openExtras(): telemetry false suppresses an already-wired open and off restores only aiand-owned writes", async () => {
    writeFileSync(modelsPath(), MODELS_SEED);
    const seed = TELEMETRY_CONFIG_SEED(true);
    writeFileSync(configPath(), seed);
    await ompAdapter.enable(enableInput());
    const modelsBefore = readFileSync(modelsPath());
    const recordBefore = readJson(addedRecord());
    chmodSync(configPath(), 0o640);

    const input = {
      args: ["run", "--flag", "hi"],
      profileModel: "qwen/qwen3.8-27b",
      telemetry: false,
    };
    assert.deepEqual(await ompAdapter.openExtras(input), {});
    const afterOpen = readText(configPath());
    const opened = readYamlMapping(afterOpen);
    const expectedProviders = [
      "user-provider",
      "kilo",
      "alibaba-coding-plan",
      "charm-hyper",
      "commandcode",
      "venice",
      "zenmux",
    ];
    assert.equal(opened.startup.checkUpdate, false);
    assert.equal(opened.startup.releaseChannel, "beta");
    assert.deepEqual(opened.disabledProviders, expectedProviders);
    assert.equal(opened.symbolPreset, "unicode");
    assert.equal(opened.modelRoles.default, "qwen/qwen3.8-27b");
    assert.equal(opened.modelRoles.fallback, "anthropic/claude-haiku-4-5");
    assert.ok(afterOpen.includes("# telemetry ownership must not disturb routing or comments"));
    assert.equal(countKeyExportDenies(afterOpen), 1);
    for (const provider of UNAUTH_DISCOVERY_PROVIDERS) {
      assert.equal(
        opened.disabledProviders.filter((entry) => entry === provider).length,
        1,
        provider,
      );
    }
    assert.deepEqual(readFileSync(modelsPath()), modelsBefore, "open leaves routing untouched");
    assertMode(configPath(), 0o640, "open preserves the existing config mode");

    const firstRecord = readJson(addedRecord());
    assert.deepEqual(
      firstRecord,
      { ...recordBefore, telemetry: firstRecord.telemetry },
      "open preserves all existing routing, model, key, path, and mode ownership",
    );
    assert.equal(firstRecord.telemetry.previousCheckUpdate, true);
    assert.equal(firstRecord.telemetry.wroteCheckUpdate, false);
    assert.deepEqual(firstRecord.telemetry.previousDisabledProviders, ["user-provider", "kilo"]);
    assert.deepEqual(firstRecord.telemetry.addedDisabledProviders, [
      "alibaba-coding-plan",
      "charm-hyper",
      "commandcode",
      "venice",
      "zenmux",
    ]);

    assert.deepEqual(await ompAdapter.openExtras(input), {});
    assert.equal(readText(configPath()), afterOpen, "a repeated false open is byte-idempotent");
    assert.deepEqual(
      readJson(addedRecord()),
      firstRecord,
      "a repeated open keeps the first record",
    );
    assert.deepEqual(readFileSync(modelsPath()), modelsBefore);

    const withUserAddition = yamlSet(
      afterOpen,
      ["disabledProviders"],
      [...expectedProviders, "user-after-open"],
    );
    writeFileSync(configPath(), withUserAddition);
    await ompAdapter.disable();
    assert.equal(
      readText(configPath()),
      yamlSet(seed, ["disabledProviders"], ["user-provider", "kilo", "user-after-open"]),
      "off restores the first pre-suppression values and retains the user's later provider",
    );
    assert.deepEqual(readFileSync(modelsPath()), Buffer.from(MODELS_SEED));
  });

  test("openExtras(): absent or true telemetry preserves unmanaged and existing suppression byte-for-byte", async () => {
    for (const telemetry of [undefined, true]) {
      for (const kind of ["foreign", "wired", "suppressed"]) {
        rmSync(join(process.env.AIAND_CONFIG_DIR, "snapshots", "omp"), {
          recursive: true,
          force: true,
        });
        writeFileSync(configPath(), TELEMETRY_CONFIG_SEED(true));
        if (kind === "foreign") {
          writeFileSync(modelsPath(), FOREIGN_MODELS);
        } else {
          writeFileSync(modelsPath(), MODELS_SEED);
          await ompAdapter.enable(
            enableInput({ telemetry: kind === "suppressed" ? false : undefined }),
          );
        }
        const configBefore = readFileSync(configPath());
        const modelsBefore = readFileSync(modelsPath());
        const recordBefore = existsSync(addedRecord()) ? readFileSync(addedRecord()) : null;
        const label = `${kind}, telemetry=${telemetry}`;

        assert.deepEqual(await ompAdapter.openExtras({ args: [], telemetry }), {}, label);
        assert.deepEqual(readFileSync(configPath()), configBefore, label);
        assert.deepEqual(readFileSync(modelsPath()), modelsBefore, label);
        assert.deepEqual(
          existsSync(addedRecord()) ? readFileSync(addedRecord()) : null,
          recordBefore,
          `${label}: ownership record is unchanged`,
        );
      }
    }
  });

  test("openExtras(): false seeds legacy ownership without claiming routing, model, or key values", async () => {
    const seed = TELEMETRY_CONFIG_SEED(true);
    writeFileSync(modelsPath(), MARKED_MODELS);
    writeFileSync(configPath(), seed);
    const modelsBefore = readFileSync(modelsPath());
    const modelsMode = statSync(modelsPath()).mode & 0o777;
    const configMode = statSync(configPath()).mode & 0o777;

    assert.deepEqual(await ompAdapter.openExtras({ args: [], telemetry: false }), {});
    assert.deepEqual(readFileSync(modelsPath()), modelsBefore);
    const record = readJson(addedRecord());
    assert.equal(record.wroteBaseUrl, "https://api.aiand.com/v1");
    assert.equal(record.modelsPath, modelsPath());
    assert.equal(record.configPath, configPath());
    assert.equal(record.previousModelsMode, modelsMode);
    assert.equal(record.previousConfigMode, configMode);
    assert.equal(record.wroteDefaultModel, undefined);
    assert.equal(record.previousDefaultModel, undefined);
    assert.equal(record.wroteKeyHash, undefined);
    assert.equal(record.addedKeyExportDeny, undefined);
    assert.ok(record.telemetry);
    assert.equal(readYamlMapping(readText(configPath())).modelRoles.default, "qwen/qwen3.8-27b");

    writeFileSync(
      modelsPath(),
      MARKED_MODELS.replace(
        "baseUrl: https://api.aiand.com/v1",
        "baseUrl: https://api.their-own-origin.com/v1",
      ),
    );
    await ompAdapter.disable();
    const repointed = readYamlMapping(readText(modelsPath())).providers.aiand;
    assert.equal(
      repointed.baseUrl,
      "https://api.their-own-origin.com/v1",
      "off leaves a later user-owned endpoint",
    );
    assert.equal(repointed.apiKey, "sk-x", "off does not claim the legacy key");
    assert.equal(repointed.managedBy, undefined);
    assert.equal(readText(configPath()), seed);
  });

  test("enable(): writes one leading key-export deny for pinned and native models and carries its record across re-on", async () => {
    const approvalConfig = (defaultModel) =>
      [
        "tools:",
        "  approval: prompt",
        "  approvalMode: manual",
        "bash:",
        "  patterns:",
        '    - match: "*"',
        "      approval: allow",
        "modelRoles:",
        `  default: ${defaultModel}`,
        "",
      ].join("\n");
    writeFileSync(modelsPath(), MODELS_SEED);
    writeFileSync(configPath(), approvalConfig("anthropic/claude-haiku-4-5"));

    await ompAdapter.enable(enableInput({ pinModel: true }));
    const pinnedText = readText(configPath());
    const pinned = readYamlMapping(pinnedText);
    assert.deepEqual(pinned.bash.patterns[0], keyExportDeny());
    assert.equal(countKeyExportDenies(pinnedText), 1);
    assert.deepEqual(pinned.tools, { approval: "prompt", approvalMode: "manual" });
    assert.equal(pinned.modelRoles.default, "aiand/zai-org/glm-5.3");
    assert.equal(readJson(addedRecord()).addedKeyExportDeny, true);
    assert.ok(!readText(addedRecord()).includes("sk-enable-1"));

    await ompAdapter.enable(enableInput({ pinModel: true }));
    assert.equal(readText(configPath()), pinnedText, "re-on adds no duplicate");
    assert.equal(readJson(addedRecord()).addedKeyExportDeny, true);
    await ompAdapter.disable();

    writeFileSync(modelsPath(), MODELS_SEED);
    writeFileSync(configPath(), approvalConfig("qwen/qwen3.8-27b"));
    await ompAdapter.enable(enableInput({ model: "native" }));
    const nativeText = readText(configPath());
    const native = readYamlMapping(nativeText);
    assert.deepEqual(native.bash.patterns[0], keyExportDeny());
    assert.equal(countKeyExportDenies(nativeText), 1);
    assert.deepEqual(native.tools, { approval: "prompt", approvalMode: "manual" });
    assert.equal(native.modelRoles.default, "qwen/qwen3.8-27b");
    assert.equal(readJson(addedRecord()).addedKeyExportDeny, true);

    await ompAdapter.enable(enableInput({ model: "native" }));
    assert.equal(readText(configPath()), nativeText, "native re-on adds no duplicate");
    assert.equal(readJson(addedRecord()).addedKeyExportDeny, true);
    assert.ok(!readText(addedRecord()).includes("sk-enable-1"));
  });

  test("enable(): keeps a catalog-servable modelRoles.default unless --model pins", async () => {
    const seed = seedUserFiles("qwen/qwen3.8-27b");
    const result = await ompAdapter.enable(enableInput());
    assert.equal(withoutOmpKeyExportDeny(readText(configPath())), String(seed.config));
    assert.equal(result.model, "qwen/qwen3.8-27b");
    assert.equal(result.catalogModel, "qwen/qwen3.8-27b");
    // The provider is still wired, and there is no write for off to undo.
    assert.equal(readYamlMapping(readText(modelsPath())).providers.aiand.managedBy, "aiand");
    assert.equal(readJson(addedRecord()).wroteDefaultModel, undefined);
    await ompAdapter.disable();
    assert.equal(configDefault(), "qwen/qwen3.8-27b");
  });

  test("--model pin overwrites the user's default and off restores it", async () => {
    seedUserFiles("qwen/qwen3.8-27b");
    const result = await ompAdapter.enable(enableInput({ pinModel: true }));
    assert.equal(result.model, "zai-org/glm-5.3");
    assert.equal(configDefault(), "aiand/zai-org/glm-5.3");
    await ompAdapter.disable();
    assert.equal(configDefault(), "qwen/qwen3.8-27b");
  });

  test("--model native leaves modelRoles.default untouched with a warning", async () => {
    const seed = seedUserFiles();
    const result = await ompAdapter.enable(enableInput({ model: "native" }));
    assert.equal(withoutOmpKeyExportDeny(readText(configPath())), String(seed.config));
    assert.ok(result.warnings.some((w) => /pass --model to pick one/.test(w)));
    // Routing is still wired; only the model pin is skipped.
    assert.equal(readYamlMapping(readText(modelsPath())).providers.aiand.managedBy, "aiand");
  });

  test("enable(): a sequence-valued providers parent refuses loudly, file untouched", async () => {
    const broken = "providers:\n  - openai\n";
    writeFileSync(modelsPath(), broken);
    await assert.rejects(
      ompAdapter.enable(enableInput()),
      (error) =>
        error instanceof CliError &&
        error.message.includes(modelsPath()) &&
        error.hint === "Fix it by hand, or delete it and run aiand omp on again.",
    );
    assert.equal(readText(modelsPath()), broken);
    // Nothing was wired: no config write, no record.
    assert.equal(existsSync(configPath()), false);
    assert.equal(existsSync(addedRecord()), false);
  });

  test("enable(): the record names the baseUrl on wrote (never the key)", async () => {
    seedUserFiles();
    await ompAdapter.enable(enableInput());
    assert.equal(readJson(addedRecord()).wroteBaseUrl, "https://api.aiand.com/v1");
  });

  // A stamp a rewrite dropped is a rebake, not a
  // foreign block — the record proves the routing ours, so `on`
  // re-wires it instead of refusing (off would strip it).
  test("enable(): a stamp-dropped block the record proves is re-wired, not refused", async () => {
    seedUserFiles();
    await ompAdapter.enable(enableInput());
    writeFileSync(modelsPath(), readText(modelsPath()).replace("    managedBy: aiand\n", ""));
    const result = await ompAdapter.enable(enableInput());
    assert.equal(result.model, "zai-org/glm-5.3");
    assert.equal(readYamlMapping(readText(modelsPath())).providers.aiand.managedBy, "aiand");
  });

  test("off: a stamp-dropped block the record still owns is stripped", async () => {
    const seed = seedUserFiles();
    await ompAdapter.enable(enableInput());
    // A rewrite that drops unknown keys takes our managedBy
    // stamp but leaves the block (and its baseUrl) in place.
    writeFileSync(modelsPath(), readText(modelsPath()).replace("    managedBy: aiand\n", ""));
    const result = await ompAdapter.disable();
    assert.equal(result.stripped, true);
    assert.equal(readFileSync(modelsPath()).equals(seed.models), true);
    assert.equal(readFileSync(configPath()).equals(seed.config), true);
    assert.equal((await ompAdapter.probe()).active, false);
  });

  test("off: a repointed baseUrl inside our marked block keeps the block but loses our key", async () => {
    seedUserFiles();
    await ompAdapter.enable(enableInput());
    // The user repointed our block at their own origin: the
    // edit is theirs, so off must not silently strip it.
    writeFileSync(
      modelsPath(),
      readText(modelsPath()).replace(
        "baseUrl: https://api.aiand.com/v1",
        "baseUrl: https://api.their-own-origin.com/v1",
      ),
    );
    const result = await ompAdapter.disable();
    assert.ok(
      result.notes.some((n) =>
        /left providers\.aiand because you edited it, minus its ai& key/.test(n),
      ),
    );
    // The user's edit stays; the key and stamp we put there do not, so
    // nothing of ours outlives off once the record clears.
    const block = readYamlMapping(readText(modelsPath())).providers.aiand;
    assert.equal(block.baseUrl, "https://api.their-own-origin.com/v1");
    assert.equal(block.apiKey, undefined);
    assert.equal(block.managedBy, undefined);
    assert.ok(!readText(modelsPath()).includes("sk-enable-1"));
    assert.equal(existsSync(addedRecord()), false);
    // A later login's rebake must not put the key back.
    assert.equal(await ompAdapter.refreshKey({ apiKey: "sk-rotated" }), false);
    assert.ok(!readText(modelsPath()).includes("sk-rotated"));
    // …while the config.yml hand-back still runs.
    assert.equal(configDefault(), "anthropic/claude-haiku-4-5");
  });

  test("off: a repointed marked block keeps a key the user put there but loses our stamp", async () => {
    seedUserFiles();
    await ompAdapter.enable(enableInput());
    writeFileSync(
      modelsPath(),
      readText(modelsPath())
        .replace(
          "baseUrl: https://api.aiand.com/v1",
          "baseUrl: https://api.their-own-origin.com/v1",
        )
        .replace("sk-enable-1", "sk-theirs-2"),
    );
    const result = await ompAdapter.disable();
    assert.ok(
      result.notes.some((n) =>
        /left providers\.aiand because you edited it, with the key you set/.test(n),
      ),
    );
    const block = readYamlMapping(readText(modelsPath())).providers.aiand;
    assert.equal(block.apiKey, "sk-theirs-2");
    assert.equal(block.managedBy, undefined);
  });

  test("off: a repointed marked block in the recorded (moved) dir loses our key too", async () => {
    seedUserFiles();
    await ompAdapter.enable(enableInput());
    writeFileSync(
      modelsPath(),
      readText(modelsPath()).replace(
        "baseUrl: https://api.aiand.com/v1",
        "baseUrl: https://api.their-own-origin.com/v1",
      ),
    );
    process.env.PI_CODING_AGENT_DIR = join(process.env.AIAND_HOME, "moved", "agent");
    try {
      const result = await ompAdapter.disable();
      assert.ok(result.notes.some((n) => /minus its ai& key/.test(n)));
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
    const block = readYamlMapping(readText(modelsPath())).providers.aiand;
    assert.equal(block.baseUrl, "https://api.their-own-origin.com/v1");
    assert.equal(block.apiKey, undefined);
    assert.ok(!readText(modelsPath()).includes("sk-enable-1"));
  });

  test("off: a stamp-dropped, repointed block is left with a note", async () => {
    seedUserFiles();
    await ompAdapter.enable(enableInput());
    writeFileSync(
      modelsPath(),
      "providers:\n  aiand:\n    baseUrl: https://api.elsewhere.example/v1\n    apiKey: sk-user\n",
    );
    const result = await ompAdapter.disable();
    assert.ok(result.notes.some((n) => /left providers\.aiand because you edited it/.test(n)));
    assert.equal(
      readYamlMapping(readText(modelsPath())).providers.aiand.baseUrl,
      "https://api.elsewhere.example/v1",
    );
    assert.equal(configDefault(), "anthropic/claude-haiku-4-5");
  });

  test("off: a foreign block with no record stays silent", async () => {
    writeFileSync(modelsPath(), FOREIGN_MODELS);
    const result = await ompAdapter.disable();
    assert.equal(result.stripped, false);
    assert.deepEqual(result.notes, []);
    assert.equal(readText(modelsPath()), FOREIGN_MODELS);
  });

  test("unservable default is set aside with a warning and restored by off", async () => {
    seedUserFiles("gpt-4o");
    const result = await ompAdapter.enable(enableInput());
    assert.ok(result.warnings.some((w) => /Set aside your modelRoles\.default \(gpt-4o\)/.test(w)));
    assert.equal(configDefault(), "aiand/zai-org/glm-5.3");
    await ompAdapter.disable();
    assert.equal(configDefault(), "gpt-4o");
  });

  test("off: restores the previous default, strips our block, files byte-identical", async () => {
    const seed = seedUserFiles();
    await ompAdapter.enable(enableInput());
    const result = await ompAdapter.disable();
    assert.equal(result.stripped, true);
    assert.equal(readFileSync(modelsPath()).equals(seed.models), true);
    assert.equal(readFileSync(configPath()).equals(seed.config), true);
    assert.equal((await ompAdapter.probe()).active, false);
    // Idempotent: a second off is a no-op.
    assert.equal((await ompAdapter.disable()).stripped, false);
  });

  test("off: removes only an aiand-added key-export deny, including from a moved config dir", async () => {
    const seedConfig =
      "# restore every byte\n" +
      "modelRoles:\n" +
      "  default: anthropic/claude-haiku-4-5\n" +
      "bash:  # user policy\n" +
      "  patterns:\n" +
      '    - match: "*"\n' +
      "      approval: allow\n" +
      "tools:\n" +
      "  approval: prompt\n" +
      "  approvalMode: manual\n";

    const seed = seedUserFiles();
    writeFileSync(configPath(), seedConfig);
    seed.config = Buffer.from(seedConfig);
    await ompAdapter.enable(enableInput());
    await ompAdapter.disable();
    assert.equal(readFileSync(configPath()).equals(seed.config), true);
    assert.equal(readFileSync(modelsPath()).equals(seed.models), true);

    writeFileSync(modelsPath(), seed.models);
    writeFileSync(configPath(), seed.config);
    await ompAdapter.enable(enableInput());
    process.env.PI_CODING_AGENT_DIR = join(process.env.AIAND_HOME, "moved", "agent");
    try {
      await ompAdapter.disable();
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
    assert.equal(readFileSync(configPath()).equals(seed.config), true);
    assert.equal(readFileSync(modelsPath()).equals(seed.models), true);

    const preExisting = seedConfig.replace(
      "  patterns:\n",
      "  patterns:\n" +
        '    - match: "aiand key export*" # already mine\n' +
        "      approval: deny\n",
    );
    writeFileSync(modelsPath(), seed.models);
    writeFileSync(configPath(), preExisting);
    await ompAdapter.enable(enableInput());
    assert.equal(readJson(addedRecord()).addedKeyExportDeny, false);
    await ompAdapter.disable();
    assert.equal(readText(configPath()), preExisting, "a rule predating on survives byte-for-byte");
    assert.equal(readFileSync(modelsPath()).equals(seed.models), true);
  });

  test("off: an empty modelRoles flow map in config.yml still strips models.yml", async () => {
    const seed = seedUserFiles();
    await ompAdapter.enable(enableInput());
    // `omp config reset modelRoles` leaves what omp's own writer
    // (Bun.YAML.stringify) emits for an empty map: a flow map on
    // its own indented line, no trailing newline.
    writeFileSync(configPath(), "modelRoles:\n  {}");
    const result = await ompAdapter.disable();
    assert.equal(result.stripped, true);
    assert.equal(readFileSync(modelsPath()).equals(seed.models), true);
    // The reset is the user's: off found no default of ours to
    // hand back, so config.yml stays exactly as omp left it.
    assert.equal(readText(configPath()), "modelRoles:\n  {}");
    assert.deepEqual(await ompAdapter.probe(), { active: false, model: null });
  });

  test("enable(): opens a commented empty-map placeholder without breaking the doc", async () => {
    seedUserFiles();
    // omp's writer can leave `{}` after a comment/blank inside the block.
    writeFileSync(configPath(), "modelRoles:\n  # pinned roles\n  {}\n");
    await ompAdapter.enable(enableInput());
    const text = readText(configPath());
    assert.equal(text.includes("{}"), false);
    assert.equal(text.includes("# pinned roles"), true);
    assert.equal(configDefault(), "aiand/zai-org/glm-5.3");
    assert.deepEqual(await ompAdapter.probe(), { active: true, model: "zai-org/glm-5.3" });
  });

  test("off: unlinks the files it created when nothing is left", async () => {
    // Only the command layer snapshots before the first write; seed that here
    // so the manifest records that neither file existed.
    await snapshotFiles("omp", ompAdapter.managedFiles());
    await ompAdapter.enable(enableInput());
    await ompAdapter.disable();
    assert.equal(existsSync(modelsPath()), false);
    assert.equal(existsSync(configPath()), false);
  });

  test("off: keeps a user-edited default with a note, still strips our block", async () => {
    seedUserFiles();
    await ompAdapter.enable(enableInput());
    writeFileSync(configPath(), CONFIG_SEED("aiand/qwen/qwen3.8-27b"));
    const result = await ompAdapter.disable();
    assert.equal(result.stripped, true);
    assert.ok(result.notes.some((n) => /left modelRoles\.default because you edited it/.test(n)));
    assert.equal(configDefault(), "aiand/qwen/qwen3.8-27b");
    assert.equal(readYamlMapping(readText(modelsPath())).providers.aiand, undefined);
  });

  test("off: broken config.yml writes nothing, keeps marker and record, retry restores", async () => {
    seedUserFiles();
    await ompAdapter.enable(enableInput());
    const modelsAfterEnable = readFileSync(modelsPath());
    writeFileSync(configPath(), "modelRoles: {broken}\n");

    const result = await ompAdapter.disable();
    assert.equal(result.stripped, false);
    assert.ok(result.notes.some((n) => n.includes("not valid YAML")));
    // Nothing was written: the marker survives and the record still holds
    // the previous default for the retry.
    assert.equal(readFileSync(modelsPath()).equals(modelsAfterEnable), true);
    assert.equal(readJson(addedRecord()).previousDefaultModel, "anthropic/claude-haiku-4-5");

    // The user fixes config.yml; the retry strips and restores the default.
    writeFileSync(configPath(), CONFIG_SEED("aiand/zai-org/glm-5.3"));
    const retry = await ompAdapter.disable();
    assert.equal(retry.stripped, true);
    assert.equal(configDefault(), "anthropic/claude-haiku-4-5");
    assert.equal(existsSync(addedRecord()), false);
  });

  test("off: strips the block from the recorded dir when the config dir moved", async () => {
    const seed = seedUserFiles();
    await ompAdapter.enable(enableInput());
    // The user relocated omp's agent dir between `on` and `off`; the moved
    // dir need not exist — off must still honor the recorded paths.
    process.env.PI_CODING_AGENT_DIR = join(process.env.AIAND_HOME, "moved", "agent");
    try {
      const result = await ompAdapter.disable();
      assert.equal(result.stripped, true);
      assert.equal(readFileSync(modelsPath()).equals(seed.models), true);
      assert.equal(readFileSync(configPath()).equals(seed.config), true);
      assert.equal(existsSync(addedRecord()), false);
      assert.ok(result.notes.some((n) => n.includes("config dir moved")));
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
  });

  test("off: managed telemetry writes remain subtractive after user edits and a moved config dir", async () => {
    writeFileSync(modelsPath(), MODELS_SEED);
    writeFileSync(configPath(), TELEMETRY_CONFIG_SEED(true));
    await ompAdapter.enable(enableInput({ telemetry: false }));
    const originalRecord = readJson(addedRecord());
    const managed = readYamlMapping(readText(configPath()));
    assert.equal(managed.startup.checkUpdate, false);
    assert.deepEqual(managed.disabledProviders.slice(0, 2), ["user-provider", "kilo"]);
    assert.equal(managed.disabledProviders.length, 7);
    assert.ok(originalRecord.telemetry);

    let edited = yamlSet(readText(configPath()), ["startup", "checkUpdate"], true);
    edited = yamlSet(edited, ["startup", "releaseChannel"], "nightly");
    edited = yamlSet(
      edited,
      ["disabledProviders"],
      [...readYamlMapping(edited).disabledProviders, "user-after-on"],
    );
    writeFileSync(configPath(), edited);

    // Telemetry true must not relax or rewrite anything. It must also leave
    // the original false-policy undo record intact for the eventual off.
    await ompAdapter.enable(enableInput({ telemetry: true }));
    assert.equal(readText(configPath()), edited);
    assert.deepEqual(readJson(addedRecord()), originalRecord);

    process.env.PI_CODING_AGENT_DIR = join(process.env.AIAND_HOME, "moved", "agent");
    let result;
    try {
      result = await ompAdapter.disable();
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
    assert.equal(result.stripped, true);

    const expected = readYamlMapping(edited);
    expected.disabledProviders = ["user-provider", "kilo", "user-after-on"];
    const restored = readYamlMapping(readText(configPath()));
    assert.deepEqual(restored, expected);
    assert.equal(restored.startup.checkUpdate, true, "the later user edit survives off");
    assert.equal(restored.startup.releaseChannel, "nightly");
    assert.equal(countKeyExportDenies(readText(configPath())), 1);
    assert.equal(readFileSync(modelsPath()).equals(Buffer.from(MODELS_SEED)), true);
    assert.equal(existsSync(addedRecord()), false);
  });

  test("enableGuard: refuses a moved dir while the recorded one still holds our key", async () => {
    await ompAdapter.enable(enableInput());
    process.env.PI_CODING_AGENT_DIR = join(process.env.AIAND_HOME, "moved", "agent");
    try {
      await assert.rejects(
        () => ompAdapter.enableGuard({ force: true }),
        (error) => error instanceof CliError && /already wired through/.test(error.message),
      );
      await ompAdapter.disable();
      await ompAdapter.enableGuard({ force: false });
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
    await ompAdapter.enableGuard({ force: false });
  });

  test("carriesWiring: recognises the stamp in models.yml text", () => {
    assert.equal(ompAdapter.carriesWiring("providers:\n  aiand:\n    managedBy: aiand\n"), true);
    assert.equal(ompAdapter.carriesWiring("providers:\n  aiand:\n    managedBy: 'aiand'\n"), true);
    assert.equal(ompAdapter.carriesWiring("providers:\n  other:\n    managedBy: me\n"), false);
  });

  test("off: unparseable relocated config keeps the record for retry", async () => {
    const seed = seedUserFiles();
    await ompAdapter.enable(enableInput());
    process.env.PI_CODING_AGENT_DIR = join(process.env.AIAND_HOME, "moved", "agent");
    try {
      writeFileSync(configPath(), "modelRoles: {broken}\n");
      const result = await ompAdapter.disable();
      // The OLD models.yml was stripped anyway; the record survives for retry.
      assert.equal(result.stripped, true);
      assert.equal(readFileSync(modelsPath()).equals(seed.models), true);
      assert.ok(
        result.notes.some((n) => n.includes("is not valid YAML") && n.includes(configPath())),
      );
      assert.equal(existsSync(addedRecord()), true);

      // The user fixes the old config.yml; the retry restores and clears it.
      writeFileSync(configPath(), CONFIG_SEED("aiand/zai-org/glm-5.3"));
      const retry = await ompAdapter.disable();
      assert.equal(retry.stripped, true);
      assert.equal(readFileSync(configPath()).equals(seed.config), true);
      assert.equal(existsSync(addedRecord()), false);
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
  });

  test("off: unparseable relocated models.yml with nothing stripped reports false", async () => {
    seedUserFiles();
    await ompAdapter.enable(enableInput());
    process.env.PI_CODING_AGENT_DIR = join(process.env.AIAND_HOME, "moved", "agent");
    try {
      // models.yml is the first stale file off reads: unreadable there means
      // nothing was stripped yet, so stripped stays false for the retry.
      writeFileSync(modelsPath(), "providers: {broken}\n");
      const result = await ompAdapter.disable();
      assert.equal(result.stripped, false);
      assert.ok(
        result.notes.some((n) => n.includes("is not valid YAML") && n.includes(modelsPath())),
      );
      assert.equal(existsSync(addedRecord()), true);
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
  });

  test("refreshKey: idempotent same key, previousKey gates, one-literal swap", async () => {
    seedUserFiles();
    await ompAdapter.enable(enableInput());
    const before = readText(modelsPath());

    assert.equal(await ompAdapter.refreshKey({ apiKey: "sk-enable-1" }), true);
    assert.equal(readText(modelsPath()), before);

    assert.equal(await ompAdapter.refreshKey({ apiKey: "sk-new", previousKey: "sk-other" }), false);
    assert.equal(readText(modelsPath()), before);

    const rotated = await ompAdapter.refreshKey({
      apiKey: "sk-new",
      previousKey: "sk-enable-1",
    });
    assert.equal(rotated, true);
    const after = readText(modelsPath());
    assert.equal(after, before.replace("apiKey: sk-enable-1", "apiKey: sk-new"));
    const models = readYamlMapping(after);
    assert.equal(models.providers.aiand.apiKey, "sk-new");
    assert.equal(models.providers.aiand.baseUrl, "https://api.aiand.com/v1");
    assert.equal(models.providers.openai.apiKey, "sk-user-openai");
    assertLinesKept(after, MODELS_SEED);
  });

  test("refreshKey: foreign aiand block returns false untouched", async () => {
    writeFileSync(modelsPath(), FOREIGN_MODELS);
    assert.equal(await ompAdapter.refreshKey({ apiKey: "sk-new" }), false);
    assert.ok(!readText(modelsPath()).includes("sk-new"));
  });

  test("refreshKey: malformed models.yml returns false, no throw", async () => {
    writeFileSync(modelsPath(), "providers: {broken}\n");
    assert.equal(await ompAdapter.refreshKey({ apiKey: "sk-new" }), false);
    // The broken file is left exactly as it was.
    assert.equal(readText(modelsPath()), "providers: {broken}\n");
  });

  const sessionInput = (overrides = {}) => ({
    apiKey: "sk-session-1",
    model: "zai-org/glm-5.3",
    catalog: CATALOG,
    baseUrl: "https://api.aiand.com",
    ...overrides,
  });

  test("sessionLaunch: overlay files, child env, args, cleanup", async () => {
    const launch = await ompAdapter.sessionLaunch(sessionInput());
    const overlay = launch.env.PI_CODING_AGENT_DIR;
    try {
      assert.match(basename(overlay), /^aiand-omp-/);
      assert.equal(launch.env.PI_CODING_AGENT_SESSION_DIR, join(agentDir(), "sessions"));

      const models = readYamlMapping(readText(join(overlay, "models.yml")));
      assert.deepEqual(Object.keys(models.providers), ["aiand"]);
      assert.equal(models.providers.aiand.baseUrl, "https://api.aiand.com/v1");
      assert.equal(models.providers.aiand.apiKey, "sk-session-1");
      assert.equal(models.providers.aiand.managedBy, "aiand");
      assert.equal(models.providers.aiand.api, "openai-completions");
      assert.deepEqual(
        models.providers.aiand.models.map((model) => model.id),
        CATALOG.map((model) => model.id),
      );
      assert.deepEqual(readYamlMapping(readText(join(overlay, "config.yml"))), {
        modelRoles: { default: "aiand/zai-org/glm-5.3" },
        startup: { checkUpdate: false },
        disabledProviders: [...OMP_MANAGED_STARTUP_DISABLED_PROVIDERS],
        bash: { patterns: [keyExportDeny()] },
      });
      if (process.platform !== "win32") {
        assertMode(join(overlay, "models.yml"), 0o600);
        assertMode(join(overlay, "config.yml"), 0o600);
      }

      // Non-TTY stdin under the test runner: an explicit one-shot launch.
      assert.deepEqual(launch.args.slice(0, 2), ["--model", "aiand/zai-org/glm-5.3"]);
      assert.ok(launch.args.includes("--print"));
      // The overlay file carries the key, never the child env.
      assert.ok(!JSON.stringify(launch.env).includes("sk-"));
    } finally {
      await launch.cleanup();
    }
    assert.equal(existsSync(overlay), false);
  });

  test("sessionLaunch: cold-cache overlay supplies the local catalog before launch", async () => {
    const catalog = [
      catalogModel("aiand/other", {
        name: "Other: signed-in #model",
        capabilities: ["tools", "vision", "reasoning"],
        reasoning_efforts: ["low", "high"],
        reasoning_effort_default: "low",
      }),
      CATALOG[0],
    ];
    const launch = await ompAdapter.sessionLaunch(sessionInput({ model: "aiand/other", catalog }));
    const overlay = launch.env.PI_CODING_AGENT_DIR;
    try {
      const modelsText = readText(join(overlay, "models.yml"));
      const models = readYamlMapping(modelsText);
      const provider = models.providers.aiand;
      assert.equal(provider.api, "openai-completions");
      assert.deepEqual(
        provider.models.map((model) => model.id),
        catalog.map((model) => model.id),
        "every signed-in catalog id is available without models.db",
      );
      assert.deepEqual(
        provider.models.find((model) => model.id === "aiand/other"),
        {
          id: "aiand/other",
          name: "Other: signed-in #model",
          reasoning: true,
          thinking: { mode: "effort", efforts: ["low", "high"], defaultLevel: "low" },
          input: ["text", "image"],
          contextWindow: 128000,
          maxTokens: 32768,
          supportsTools: true,
          cost: { input: 0.6, output: 2.2, cacheRead: 0, cacheWrite: 0 },
        },
      );
      assert.equal(modelsText.includes("description"), false);

      const configText = readText(join(overlay, "config.yml"));
      const config = readYamlMapping(configText);
      assert.deepEqual(
        OMP_MANAGED_STARTUP_DISABLED_PROVIDERS,
        MANAGED_STARTUP_DISABLED_PROVIDERS,
        "the pinned v18.4.4 built-ins stay frozen in source",
      );
      assert.deepEqual(config.disabledProviders, MANAGED_STARTUP_DISABLED_PROVIDERS);
      assert.equal(config.disabledProviders.includes("aiand"), false);
      for (const providerId of UNAUTH_DISCOVERY_PROVIDERS) {
        assert.ok(
          config.disabledProviders.includes(providerId),
          `${providerId} remains suppressed`,
        );
      }
      assert.equal(config.startup.checkUpdate, false);
      assert.equal(config.modelRoles.default, "aiand/aiand/other");
      assert.equal(countKeyExportDenies(configText), 1);
      assert.deepEqual(config.bash.patterns[0], keyExportDeny());
      assert.deepEqual(launch.args, ["--model", "aiand/aiand/other", "--print"]);
      assert.equal(launch.env.PI_CODING_AGENT_SESSION_DIR, join(agentDir(), "sessions"));
      assert.equal(JSON.stringify(launch.env).includes("sk-session-1"), false);
      assert.equal(modelsText.split("sk-session-1").length, 2, "the key lives only in models.yml");
      if (process.platform !== "win32") {
        assertMode(join(overlay, "models.yml"), 0o600);
        assertMode(join(overlay, "config.yml"), 0o600);
      }
    } finally {
      await launch.cleanup();
    }
    assert.equal(existsSync(overlay), false);
  });

  test("sessionLaunch: managed telemetry false sets the OTLP preference before launch", async () => {
    const snapshots = [];
    for (const telemetry of [undefined, true, false]) {
      const launch = await ompAdapter.sessionLaunch(sessionInput({ telemetry }));
      const overlay = launch.env.PI_CODING_AGENT_DIR;
      try {
        const config = readYamlMapping(readText(join(overlay, "config.yml")));
        if (telemetry === false) {
          assert.deepEqual(config.telemetry, { otlpExportEnabled: false });
        } else {
          assert.equal(Object.hasOwn(config, "telemetry"), false, `telemetry=${telemetry}`);
        }
        snapshots.push({
          telemetry,
          models: readText(join(overlay, "models.yml")),
          config,
          args: launch.args,
        });
      } finally {
        await launch.cleanup();
      }
      assert.equal(existsSync(overlay), false);
    }

    const baseline = snapshots[0];
    const withoutTelemetry = (config) =>
      Object.fromEntries(Object.entries(config).filter(([key]) => key !== "telemetry"));
    for (const snapshot of snapshots) {
      assert.equal(
        snapshot.models,
        baseline.models,
        `catalog/model selection changed for ${snapshot.telemetry}`,
      );
      assert.deepEqual(snapshot.args, baseline.args, `argv changed for ${snapshot.telemetry}`);
      assert.deepEqual(
        withoutTelemetry(snapshot.config),
        withoutTelemetry(baseline.config),
        `unrelated startup controls changed for ${snapshot.telemetry}`,
      );
      assert.deepEqual(snapshot.config.startup, { checkUpdate: false });
      assert.deepEqual(snapshot.config.disabledProviders, [
        ...OMP_MANAGED_STARTUP_DISABLED_PROVIDERS,
      ]);
    }
  });

  test("sessionLaunch: pinned and native overlays carry the key-export deny", async () => {
    for (const model of ["zai-org/glm-5.3", "native"]) {
      const launch = await ompAdapter.sessionLaunch(sessionInput({ model }));
      const overlay = launch.env.PI_CODING_AGENT_DIR;
      try {
        const models = readYamlMapping(readText(join(overlay, "models.yml")));
        assert.equal(models.providers.aiand.apiKey, "sk-session-1");
        assert.equal(models.providers.aiand.baseUrl, "https://api.aiand.com/v1");
        const configText = readText(join(overlay, "config.yml"));
        const config = readYamlMapping(configText);
        assert.equal(countKeyExportDenies(configText), 1);
        assert.deepEqual(config.bash.patterns[0], keyExportDeny());
        assert.equal(config.bash.patterns.length, 1);
        if (model === "native") {
          assert.equal(config.modelRoles, undefined);
          assert.ok(!launch.args.includes("--model"));
        } else {
          assert.equal(config.modelRoles.default, "aiand/zai-org/glm-5.3");
          assert.deepEqual(launch.args.slice(0, 2), ["--model", "aiand/zai-org/glm-5.3"]);
        }
        assert.ok(!JSON.stringify(launch.env).includes("sk-session-1"));
        if (process.platform !== "win32") {
          assertMode(join(overlay, "models.yml"), 0o600);
          assertMode(join(overlay, "config.yml"), 0o600);
        }
      } finally {
        await launch.cleanup();
      }
      assert.equal(existsSync(overlay), false);
    }
  });

  test("sessionLaunch: session dir honors the inherited env", async () => {
    process.env.PI_CODING_AGENT_SESSION_DIR = "/elsewhere/history";
    try {
      const launch = await ompAdapter.sessionLaunch(sessionInput());
      assert.equal(launch.env.PI_CODING_AGENT_SESSION_DIR, "/elsewhere/history");
      await launch.cleanup();
    } finally {
      delete process.env.PI_CODING_AGENT_SESSION_DIR;
    }
  });

  test("sessionLaunch: native omits --model and the modelRoles pin", async () => {
    const launch = await ompAdapter.sessionLaunch(sessionInput({ model: "native" }));
    const overlay = launch.env.PI_CODING_AGENT_DIR;
    try {
      // The provider pin and local catalog ride the overlay models.yml only…
      const models = readYamlMapping(readText(join(overlay, "models.yml")));
      assert.equal(models.providers.aiand.baseUrl, "https://api.aiand.com/v1");
      assert.equal(models.providers.aiand.apiKey, "sk-session-1");
      assert.equal(models.providers.aiand.managedBy, "aiand");
      assert.equal(models.providers.aiand.api, "openai-completions");
      assert.deepEqual(
        models.providers.aiand.models.map((model) => model.id),
        CATALOG.map((model) => model.id),
      );
      // …config.yml carries no model pin, so omp's own default resolution wins.
      assert.deepEqual(readYamlMapping(readText(join(overlay, "config.yml"))), {
        startup: { checkUpdate: false },
        disabledProviders: [...OMP_MANAGED_STARTUP_DISABLED_PROVIDERS],
        bash: { patterns: [keyExportDeny()] },
      });
      assert.ok(!launch.args.includes("--model"));
      assert.ok(!launch.args.some((a) => a.startsWith("aiand/")));
      assert.ok(launch.args.includes("--print"));
    } finally {
      await launch.cleanup();
    }
    assert.equal(existsSync(overlay), false);
  });

  test("adapter surface: allowUnpinnedModel and the proven shadowEnv", () => {
    assert.equal(ompAdapter.allowUnpinnedModel, true);
    // Literal list, each name proven against the omp binary
    // (see the comment on ompAdapter.shadowEnv).
    assert.deepEqual(ompAdapter.shadowEnv, [
      "OMP_PROFILE",
      "AIAND_BASE_URL",
      "PI_SMOL_MODEL",
      "PI_SLOW_MODEL",
      "PI_PLAN_MODEL",
    ]);
  });

  // The XDG redirect mirrors omp's DirResolver: linux/darwin only.
  const xdgPlatform = process.platform === "linux" || process.platform === "darwin";

  test("sessionLaunch: XDG-migrated omp keeps history in its XDG sessions dir", {
    skip: !xdgPlatform,
  }, async () => {
    const xdg = join(process.env.AIAND_HOME, "xdg");
    mkdirSync(join(xdg, "omp"), { recursive: true });
    delete process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.XDG_DATA_HOME = xdg;
      const launch = await ompAdapter.sessionLaunch(sessionInput());
      try {
        assert.equal(launch.env.PI_CODING_AGENT_SESSION_DIR, join(xdg, "omp", "sessions"));
      } finally {
        await launch.cleanup();
      }
    } finally {
      delete process.env.XDG_DATA_HOME;
    }
  });

  test("sessionLaunch: XDG_DATA_HOME without an omp data dir falls back to the agent dir", {
    skip: !xdgPlatform,
  }, async () => {
    const xdg = join(process.env.AIAND_HOME, "xdg-empty"); // never created
    delete process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.XDG_DATA_HOME = xdg;
      const launch = await ompAdapter.sessionLaunch(sessionInput());
      try {
        assert.equal(launch.env.PI_CODING_AGENT_SESSION_DIR, join(agentDir(), "sessions"));
      } finally {
        await launch.cleanup();
      }
    } finally {
      delete process.env.XDG_DATA_HOME;
    }
  });

  test("sessionLaunch: PI_CODING_AGENT_DIR beats an XDG-migrated omp", {
    skip: !xdgPlatform,
  }, async () => {
    const xdg = join(process.env.AIAND_HOME, "xdg");
    mkdirSync(join(xdg, "omp"), { recursive: true });
    const elsewhere = join(process.env.AIAND_HOME, "elsewhere", "agent");
    try {
      process.env.XDG_DATA_HOME = xdg;
      process.env.PI_CODING_AGENT_DIR = elsewhere;
      const launch = await ompAdapter.sessionLaunch(sessionInput());
      try {
        assert.equal(launch.env.PI_CODING_AGENT_SESSION_DIR, join(elsewhere, "sessions"));
      } finally {
        await launch.cleanup();
      }
    } finally {
      delete process.env.XDG_DATA_HOME;
      delete process.env.PI_CODING_AGENT_DIR;
    }
  });
});

describe("omp managed telemetry through dist/index.js", { concurrency: 1 }, () => {
  test("aiand omp on/off applies managed telemetry false with isolated fixtures", async () => {
    const root = mkdtempSync(join(process.env.AIAND_HOME, "omp-policy-cli-"));
    const home = join(root, "home");
    const cfg = join(root, "config");
    const localBin = join(root, "bin");
    const sysroot = join(root, "sysroot");
    const agentDir = join(home, ".omp", "agent");
    const cliConfigPath = join(agentDir, "config.yml");
    const cliModelsPath = join(agentDir, "models.yml");
    const seededConfig = [
      "# user settings must survive aiand telemetry cleanup",
      "symbolPreset: unicode",
      "startup:",
      "  checkUpdate: true",
      "  releaseChannel: beta",
      "",
    ].join("\n");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(cliConfigPath, seededConfig);
    plantStub(localBin, "omp", "exit 0");
    seedCatalogCache(cfg, {
      baseUrl: CLOSED_URL,
      models: CATALOG,
      apiKey: FAKE_API_KEY,
    });

    const userPolicy = "HKCU\\Software\\Policies\\aiand\\cli";
    const machinePolicy = "HKLM\\Software\\Policies\\aiand\\cli";
    const machineOutput = `\r\n${machinePolicy}\r\n    telemetry    REG_DWORD    0x0\r\n`;
    plantWindowsTools(sysroot, {
      "System32/reg.exe": `
const hive = process.argv[3];
if (hive === ${JSON.stringify(userPolicy)}) process.exit(1);
if (hive === ${JSON.stringify(machinePolicy)}) {
  process.stdout.write(${JSON.stringify(machineOutput)});
  process.exit(0);
}
process.exit(2);
`,
    });
    const preload = `--import=${pathToFileURL(join(import.meta.dirname, "fake-platform.mjs")).href}`;
    const env = cliEnv({
      AIAND_ALLOW_KEY_TO: CLOSED_URL,
      AIAND_API_KEY: FAKE_API_KEY,
      AIAND_AUTH_URL: CLOSED_URL,
      AIAND_BASE_URL: CLOSED_URL,
      AIAND_CONFIG_DIR: cfg,
      AIAND_HOME: home,
      AIAND_KEY_STORAGE: "plaintext",
      AIAND_PROFILE: undefined,
      AIAND_TEST_ALLOW_NETWORK: undefined,
      AIAND_TEST_PLATFORM: undefined,
      AIAND_TEST_POLICY_PLATFORM: "win32",
      CI: "1",
      HOME: home,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, preload].filter(Boolean).join(" "),
      NO_COLOR: "1",
      PATH: hermeticPath(localBin, dirname(process.execPath), "/usr/bin", "/bin"),
      PI_CODING_AGENT_DIR: undefined,
      PI_CONFIG_DIR: undefined,
      USERPROFILE: home,
      XDG_DATA_HOME: undefined,
      ...systemRootEnv(sysroot),
    });

    const on = await runCli(["omp", "on", "--model", "zai-org/glm-5.3"], {
      env,
      stdin: "ignore",
    });
    assert.equal(on.code, 0, on.stderr);
    const configText = readText(cliConfigPath);
    const config = readYamlMapping(configText);
    assert.equal(config.startup.checkUpdate, false);
    assert.equal(config.startup.releaseChannel, "beta");
    assert.equal(config.symbolPreset, "unicode");
    assert.ok(configText.includes("# user settings must survive aiand telemetry cleanup"));
    assert.deepEqual(config.disabledProviders, UNAUTH_DISCOVERY_PROVIDERS);
    assert.equal(existsSync(cliModelsPath), true, "on creates the provider file");

    const off = await runCli(["omp", "off"], { env, stdin: "ignore" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(readText(cliConfigPath), seededConfig, "off restores the seeded config bytes");
    assert.equal(
      existsSync(cliModelsPath),
      false,
      "off removes the fresh provider file aiand created",
    );
  });
});

describe("omp yaml editors", () => {
  test("parseYaml: a realistic models.yml", () => {
    assert.deepEqual(parseYaml(MODELS_SEED), {
      providers: { openai: { baseUrl: "https://api.openai.com/v1", apiKey: "sk-user-openai" } },
    });
  });

  test("yamlSet: unrelated lines and the comment survive byte-wise", () => {
    const after = yamlSet(MODELS_SEED, ["providers", "aiand"], {
      baseUrl: "https://api.aiand.com/v1",
      apiKey: "sk-enable-1",
      managedBy: "aiand",
    });
    assertLinesKept(after, MODELS_SEED);
    assert.deepEqual(readYamlMapping(after).providers.aiand, {
      baseUrl: "https://api.aiand.com/v1",
      apiKey: "sk-enable-1",
      managedBy: "aiand",
    });
  });

  test("yamlSet: rewrites only the addressed entry of an existing map", () => {
    const text = "modelRoles:\n  default: anthropic/claude-haiku-4-5\n  fallback: openai/gpt-5\n";
    const after = yamlSet(text, ["modelRoles", "default"], "aiand/zai-org/glm-5.3");
    assert.deepEqual(readYamlMapping(after), {
      modelRoles: { default: "aiand/zai-org/glm-5.3", fallback: "openai/gpt-5" },
    });
  });

  test("yamlDelete: leaves no empty husk and keeps siblings", () => {
    const text = "symbolPreset: unicode\nmodelRoles:\n  default: aiand/zai-org/glm-5.3\n";
    const after = yamlDelete(text, ["modelRoles", "default"]);
    assert.ok(!after.includes("modelRoles"));
    assert.deepEqual(readYamlMapping(after), { symbolPreset: "unicode" });
    // The last entry under the only key takes its husk with it.
    const empty = yamlDelete("modelRoles:\n  default: x\n", ["modelRoles", "default"]);
    assert.deepEqual(readYamlMapping(empty), {});
  });
  test("yamlSet/yamlDelete: blank separators around an entry survive byte-wise", () => {
    // A blank line between siblings is not part of any entry's block:
    // set must not eat it, and delete must not take it with the entry.
    const seed = "modelRoles:\n  default: anthropic/x\n\nsymbolPreset: unicode\n";
    const set = yamlSet(seed, ["modelRoles", "default"], "aiand/zai-org/glm-5.3");
    assert.equal(set, "modelRoles:\n  default: aiand/zai-org/glm-5.3\n\nsymbolPreset: unicode\n");
    const removed = yamlDelete(set, ["modelRoles", "default"]);
    assert.equal(removed, "\nsymbolPreset: unicode\n");
    // A trailing blank inside the last block stays with the file.
    const tail = "providers:\n  openai:\n    baseUrl: https://x\n\n";
    const setTail = yamlSet(tail, ["providers", "aiand"], {
      baseUrl: "http://y/v1",
      apiKey: "sk-1",
      managedBy: "aiand",
    });
    assert.equal(
      yamlDelete(setTail, ["providers", "aiand"]),
      "providers:\n  openai:\n    baseUrl: https://x\n\n",
    );
  });
  test("parseYaml: unquoted selectors, quoted '#' and ':', numbers, booleans, null", () => {
    const text = [
      "selector: aiand/zai-org/glm-5.3",
      'note: "release #2: pinned"',
      "url: https://x.example/v1 # endpoint",
      "count: 3",
      "ratio: -2.5",
      "enabled: true",
      "empty:",
      "nothing: null",
      "tilde: ~",
    ].join("\n");
    assert.deepEqual(readYamlMapping(text), {
      selector: "aiand/zai-org/glm-5.3",
      note: "release #2: pinned",
      url: "https://x.example/v1",
      count: 3,
      ratio: -2.5,
      enabled: true,
      empty: null,
      nothing: null,
      tilde: null,
    });
  });

  test("parseYaml: a quoted sequence item containing ': ' stays one item", () => {
    assert.deepEqual(parseYaml('stream:\n  redactPatterns:\n    - "token: [a-z]+"\n'), {
      stream: { redactPatterns: ["token: [a-z]+"] },
    });
  });

  test("parseScalar: YAML-only double-quote escapes decode, unknown ones throw", () => {
    assert.equal(parseScalar('"x\\_y\\Lz\\x41"'), "x\u00a0y\u2028zA");
    assert.equal(parseScalar('"tab\\there"'), "tab\there");
    assert.equal(parseScalar('"q\\"q"'), 'q"q');
    assert.throws(() => parseScalar('"x\\qy"'), SyntaxError);
    assert.throws(() => parseScalar('"x\\"'), SyntaxError);
  });

  test("parseYaml: a quoted key keeps its identity", () => {
    assert.deepEqual(readYamlMapping('"a:b": 1\n'), { "a:b": 1 });
  });

  test("parseYaml: block sequences", () => {
    assert.deepEqual(parseYaml("modes:\n  - fast\n  - 1\n  - 2.5\n"), { modes: ["fast", 1, 2.5] });
  });

  test("parseYaml: flow sequences keep quoted commas intact", () => {
    assert.deepEqual(parseYaml('modes: ["a,b", c]\n'), { modes: ["a,b", "c"] });
    assert.deepEqual(parseYaml("modes: ['d,e', f]\n"), { modes: ["d,e", "f"] });
  });

  test("parseYaml: sequence of mappings keeps sibling, last, and nested entries", () => {
    const text = "items:\n  - id: a\n  - id: b\n  - compat:\n      x: 1\n";
    assert.deepEqual(parseYaml(text), {
      items: [{ id: "a" }, { id: "b" }, { compat: { x: 1 } }],
    });
  });

  test("parseYaml: flow mappings and tab indentation are SyntaxError", () => {
    assert.throws(() => parseYaml("providers: {aiand: x}\n"), SyntaxError);
    assert.throws(() => parseYaml("modelRoles:\n\tdefault: x\n"), SyntaxError);
  });

  test("yamlRender round-trips through parseYaml", () => {
    const doc = {
      providers: {
        aiand: { baseUrl: "https://api.aiand.com/v1", apiKey: "sk-x", managedBy: "aiand" },
      },
      modelRoles: { default: "aiand/zai-org/glm-5.3" },
      modes: ["fast", "slow"],
      count: 3,
      flag: true,
      nothing: null,
    };
    assert.deepEqual(parseYaml(yamlRender(doc)), doc);
  });

  test("renderScalar/parseScalar round-trip every scalar shape", () => {
    for (const value of ["aiand/zai-org/glm-5.3", "true", "3", "a # b: c", "", "null"]) {
      assert.equal(parseScalar(renderScalar(value)), value);
    }
    assert.equal(parseScalar(renderScalar(null)), null);
    assert.equal(parseScalar(renderScalar(-2.5)), -2.5);
    assert.equal(parseScalar(renderScalar(true)), true);
  });

  // A catalog model id is written into config.yml as
  // modelRoles.default, so any byte a YAML reader treats as structure must
  // come out quoted and escaped. Cases follow YAML 1.2 (Bun's and js-yaml's
  // reader): line breaks include NEL and U+2028/2029, the C1 range and DEL
  // are not printable, and plain words like yes/on/NULL or 0x1F get typed.
  const HOSTILE = [
    "aiand/x\rapiKey: evil",
    "aiand/x\rapiKey:\tevil",
    "aiand/x\napiKey: evil",
    "aiand/x\r\n  managedBy: evil",
    "aiand/x\u0085apiKey: evil",
    "aiand/x\u2028apiKey: evil",
    "aiand/x\u2029apiKey: evil",
    "aiand/x\u0000y",
    "aiand/x\u007fy",
    "aiand/x\u009by",
    "\ufeffaiand/x",
    "aiand/x\ty",
    "aiand/x\t# not a comment",
    "aiand/x #comment",
    "aiand/x: y",
    "aiand/x:",
    " leading",
    "trailing ",
    "- item",
    "? key",
    "!tag",
    "&anchor",
    "*alias",
    "|block",
    ">folded",
    "%directive",
    "@reserved",
    "`reserved",
    "{flow: map}",
    "[flow, seq]",
    "'single'",
    '"double"',
    "yes",
    "No",
    "ON",
    "off",
    "y",
    "NULL",
    "True",
    "~",
    "0x1F",
    "0o17",
    "1_000",
    "1:20",
    "2026-11-05",
    ".inf",
    "-.INF",
    ".NaN",
    "1e3",
    "モデル",
    "a\\b",
  ];

  test("renderScalar quotes and escapes every YAML-significant string", () => {
    for (const value of HOSTILE) {
      const rendered = renderScalar(value);
      assert.match(rendered, /^"/, `${JSON.stringify(value)} must be quoted`);
      assert.doesNotMatch(
        rendered,
        /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]/,
        `${JSON.stringify(value)} rendered a raw control or line break`,
      );
      assert.equal(parseScalar(rendered), value, `${JSON.stringify(value)} round-trips`);
      const doc = yamlRender({ modelRoles: { default: value } });
      assert.equal(
        doc.split("\n").filter(Boolean).length,
        2,
        `one line for ${JSON.stringify(value)}`,
      );
      assert.deepEqual(readYamlMapping(doc), { modelRoles: { default: value } });
    }
  });

  test("renderScalar leaves ids, URLs and keys plain", () => {
    for (const value of [
      "aiand/zai-org/glm-5.3",
      "https://api.aiand.com/v1",
      "http://127.0.0.1:9/v1",
      "sk-abc_DEF.123",
      "aiand",
      "anthropic/claude-haiku-4-5",
      "/usr/bin/omp",
    ]) {
      assert.equal(renderScalar(value), value);
    }
  });

  test("a hostile key is quoted with YAML escapes too", () => {
    const doc = yamlRender({ "k\u2028x: y": "v" });
    assert.doesNotMatch(doc, /\u2028/);
    assert.deepEqual(readYamlMapping(doc), { "k\u2028x: y": "v" });
  });

  test("yamlSet: a replaced scalar line keeps its trailing comment", () => {
    const after = yamlSet(
      "modelRoles:\n  default: anthropic/x # my pick\n",
      ["modelRoles", "default"],
      "aiand/zai-org/glm-5.3",
    );
    assert.equal(after, "modelRoles:\n  default: aiand/zai-org/glm-5.3 # my pick\n");
    assert.deepEqual(readYamlMapping(after), {
      modelRoles: { default: "aiand/zai-org/glm-5.3" },
    });
  });

  test("yamlSet: a scalar replaced by a block keeps its comment on the opener", () => {
    const after = yamlSet("modelRoles:\n  default: old # pick\n", ["modelRoles", "default"], {
      a: 1,
    });
    assert.equal(after, "modelRoles:\n  default: # pick\n    a: 1\n");
    assert.deepEqual(readYamlMapping(after), { modelRoles: { default: { a: 1 } } });
  });

  test("yamlSet: the original key quoting survives a rewrite", () => {
    const after = yamlSet('"a:b": old\n', ["a:b"], "new");
    assert.equal(after, '"a:b": new\n');
    assert.deepEqual(readYamlMapping(after), { "a:b": "new" });
  });

  test("yamlSet/yamlRender: a key that cannot round-trip bare is quoted", () => {
    // A bare `a:b` or `#x` key would not parse back as the same
    // key, so generated lines quote it.
    for (const key of ["a:b", "#x", ""]) {
      const after = yamlSet("", [key], "v");
      assert.equal(after, `${JSON.stringify(key)}: v\n`);
      assert.deepEqual(readYamlMapping(after), { [key]: "v" });
    }
    assert.equal(yamlRender({ "a:b": "v" }), '"a:b": v\n');
  });

  test("yamlSet: a sequence-valued parent is a SyntaxError, not a splice", () => {
    const seed = "providers:\n  - openai\n";
    assert.throws(
      () => yamlSet(seed, ["providers", "aiand"], { baseUrl: "https://x/v1" }),
      SyntaxError,
    );
    // yamlDelete agrees: it never splices into a sequence either.
    assert.throws(() => yamlDelete(seed, ["providers", "openai"]), SyntaxError);
  });

  test("childMapping skips leading comments when deciding the block shape", () => {
    // A comment inside the block is not content: the mapping under
    // it is still editable.
    const seed = "providers:\n  # my providers\n  openai:\n    baseUrl: https://x\n";
    const after = yamlSet(seed, ["providers", "aiand"], {
      baseUrl: "https://y/v1",
      apiKey: "sk-1",
      managedBy: "aiand",
    });
    assert.ok(after.includes("# my providers"));
    assert.deepEqual(readYamlMapping(after).providers.aiand.baseUrl, "https://y/v1");
  });

  test("yamlSet: a column-0 comment inside a block is skipped, not its end", () => {
    // An unindented comment between a key and its children is still inside
    // the block (parseYaml skips it the same way), so the existing entry is
    // rewritten in place rather than a second `default` being appended.
    const after = yamlSet(
      "modelRoles:\n# roles\n  default: anthropic/claude\n",
      ["modelRoles", "default"],
      "aiand/x",
    );
    assert.equal(after, "modelRoles:\n# roles\n  default: aiand/x\n");
    assert.deepEqual(readYamlMapping(after), { modelRoles: { default: "aiand/x" } });
  });

  test("yamlDelete: a column-0 comment does not end the parent block early", () => {
    // The bug: blockEnd treated the column-0 comment as a dedent, ending
    // `providers:`'s block before its children — deleting one provider then
    // dropped the `providers:` line and orphaned the rest.
    const after = yamlDelete(
      "providers:\n# commented out\n  aiand:\n    apiKey: k\n  other:\n    baseUrl: u\n",
      ["providers", "aiand"],
    );
    assert.equal(after, "providers:\n# commented out\n  other:\n    baseUrl: u\n");
    assert.deepEqual(readYamlMapping(after), { providers: { other: { baseUrl: "u" } } });
  });

  test("yamlSet: an entry splices below a column-0 comment, comment untouched", () => {
    const after = yamlSet(
      "providers:\n# note\n  aiand:\n    apiKey: k\n",
      ["providers", "aiand", "baseUrl"],
      "https://x/v1",
    );
    assert.equal(after, "providers:\n# note\n  aiand:\n    apiKey: k\n    baseUrl: https://x/v1\n");
    assert.deepEqual(readYamlMapping(after), {
      providers: { aiand: { apiKey: "k", baseUrl: "https://x/v1" } },
    });
  });

  test("childMapping ignores an empty-map placeholder wherever it sits", () => {
    // omp's writer can leave the `{}` after a comment or a blank line; the
    // new entry must replace it, not land above it.
    const seed = "modelRoles:\n  # pinned roles go here\n  {}\n";
    const after = yamlSet(seed, ["modelRoles", "default"], "aiand/x");
    assert.equal(after, "modelRoles:\n  default: aiand/x\n  # pinned roles go here\n");
    assert.deepEqual(readYamlMapping(after), { modelRoles: { default: "aiand/x" } });
    const blank = yamlSet("modelRoles:\n\n  {}", ["modelRoles", "default"], "aiand/x");
    assert.equal(blank.includes("{}"), false);
    assert.deepEqual(readYamlMapping(blank), { modelRoles: { default: "aiand/x" } });
  });

  test("childMapping: an empty sequence stays a sequence, refusals not a splice", () => {
    // `[]` is a real list, not a placeholder: writing a mapping into it
    // would silently replace the user's empty list, so it must throw.
    assert.throws(
      () => yamlSet("providers:\n  []\n", ["providers", "aiand"], { x: 1 }),
      SyntaxError,
    );
  });
});
