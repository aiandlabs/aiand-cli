// Every agent ai& wires compacts before a model's catalog-published
// `effective_context_window`. Each adapter tells its agent the model's
// effective context, in that agent's own setting; a model that publishes
// none keeps its window. No model is capped by a limit built into the CLI:
// Ergo, which publishes none, keeps its full 1M window everywhere.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";
import { catalogModel, withTestEnv } from "./helpers.mjs";

withTestEnv("aiand-effective-context-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  mkdirSync(process.env.AIAND_HOME, { recursive: true });
  mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
});

const { effectiveContextWindow } = await import("../dist/agents/catalog.js");
const { piModelEntry } = await import("../dist/agents/pi/provider.js");
const { buildCopilotModelEntries } = await import("../dist/agents/copilot/provider.js");
const { modelsFromCatalog, withEffectiveLimits } = await import(
  "../dist/agents/opencode/models.js"
);
const { buildOmpProviderBlock } = await import("../dist/agents/omp/provider.js");
const { buildHermesProviderFiles, hermesContextLengths } = await import(
  "../dist/agents/hermes/plugin.js"
);
const { codexAdapter } = await import("../dist/agents/codex/adapter.js");

const ERGO = "amazon-fmr/ergo";
const ergo = (extra = {}) =>
  catalogModel(ERGO, { context_window: 1048576, max_output_tokens: 131072, ...extra });
const other = (extra = {}) =>
  catalogModel("meta/muse-spark-open", { context_window: 1048576, ...extra });
const withPublished = (extra = {}) =>
  catalogModel("vendor/published", {
    context_window: 1048576,
    effective_context_window: 160000,
    ...extra,
  });
const published = withPublished();
const CATALOG = [ergo(), other(), published];

describe("effectiveContextWindow", () => {
  test("the catalog's published value, else the window, with no built-in limit", () => {
    assert.equal(effectiveContextWindow(ergo()), 1048576);
    assert.equal(effectiveContextWindow(other()), 1048576);
    assert.equal(effectiveContextWindow(published), 160000);
    assert.equal(effectiveContextWindow(ergo({ effective_context_window: 229376 })), 229376);
  });

  test("never above the window, and undefined for an unusable window", () => {
    assert.equal(effectiveContextWindow(ergo({ context_window: 131072 })), 131072);
    assert.equal(effectiveContextWindow(other({ effective_context_window: 2_000_000 })), 1048576);
    for (const window of [undefined, null, 0, -1, 1.5, "1048576"]) {
      assert.equal(effectiveContextWindow(ergo({ context_window: window })), undefined);
    }
  });

  test("an unusable or sub-floor published value falls back to the window", () => {
    for (const value of [null, 0, -5, 1.5, Number.NaN, "200000", 1, 1000, 32768, 33000, 39999]) {
      assert.equal(effectiveContextWindow(ergo({ effective_context_window: value })), 1048576);
      assert.equal(
        effectiveContextWindow(withPublished({ effective_context_window: value })),
        1048576,
      );
    }
    assert.equal(effectiveContextWindow(ergo({ effective_context_window: 40000 })), 40000);
    const inherited = Object.assign(Object.create({ effective_context_window: 160000 }), ergo());
    assert.equal(effectiveContextWindow(inherited), 1048576);
  });
});

// Pi and Jouzu (which renders Pi's models.json) compact at contextWindow - 16,384.
test("pi and jouzu: contextWindow is the effective context", () => {
  assert.equal(piModelEntry(ergo()).contextWindow, 1048576);
  assert.equal(piModelEntry(ergo()).maxTokens, 131072);
  assert.equal(piModelEntry(other()).contextWindow, 1048576);
  assert.equal(piModelEntry(published).contextWindow, 160000);
});

// The Copilot CLI starts compacting at 80% of the prompt budget.
test("copilot: both token budgets are the effective context", () => {
  const rows = Object.fromEntries(buildCopilotModelEntries(CATALOG).map((row) => [row.id, row]));
  assert.equal(rows[ERGO].maxPromptTokens, 1048576);
  assert.equal(rows[ERGO].maxContextWindowTokens, 1048576);
  assert.equal(rows["vendor/published"].maxPromptTokens, 160000);
  assert.equal(rows["meta/muse-spark-open"].maxPromptTokens, 1048576);
  assert.equal(rows["vendor/published"].maxContextWindowTokens, 160000);
});

// OpenCode compacts at limit.input - 20K when it is set.
describe("opencode", () => {
  test("the catalog map sets limit.input to the effective context", () => {
    const models = modelsFromCatalog(CATALOG);
    assert.deepEqual(models[ERGO].limit, { context: 1048576, output: 1048576 });
    assert.equal(models["meta/muse-spark-open"].limit.input, undefined);
    assert.equal(models["vendor/published"].limit.input, 160000);
  });

  test("a served /v1/api.json map without a catalog keeps its limits", () => {
    const served = {
      [ERGO]: { name: "Ergo", limit: { context: 1048576, output: 131072 } },
      "meta/muse-spark-open": { name: "Muse", limit: { context: 1048576, output: 65536 } },
      "vendor/no-limit": { name: "No limit" },
    };
    const patched = withEffectiveLimits(served);
    assert.deepEqual(patched[ERGO], served[ERGO]);
    assert.deepEqual(patched["meta/muse-spark-open"], served["meta/muse-spark-open"]);
    assert.deepEqual(patched["vendor/no-limit"], served["vendor/no-limit"]);
    // Idempotent, so a refresh compares equal to what on wrote.
    assert.deepEqual(withEffectiveLimits(patched), patched);
  });

  test("a served limit.input below the effective context is kept", () => {
    const served = {
      "vendor/published": { limit: { context: 1048576, input: 150000, output: 8192 } },
    };
    assert.equal(withEffectiveLimits(served, CATALOG)["vendor/published"].limit.input, 150000);
  });

  test("the catalog's published value applies to a served entry", () => {
    const served = { "vendor/published": { limit: { context: 1048576, output: 8192 } } };
    assert.equal(withEffectiveLimits(served, CATALOG)["vendor/published"].limit.input, 160000);
    assert.equal(withEffectiveLimits(served)["vendor/published"].limit.input, undefined);
    const ergoServed = { [ERGO]: { limit: { context: 1048576, output: 131072 } } };
    assert.equal(withEffectiveLimits(ergoServed, CATALOG)[ERGO].limit.input, undefined);
  });

  test("prototype-polluting model ids are skipped by omp and opencode", () => {
    const evil = catalogModel("__proto__", {
      context_window: 1048576,
      effective_context_window: 160000,
    });
    const block = buildOmpProviderBlock({ apiKey: "sk-x", catalog: [evil] });
    assert.equal(block.modelOverrides, undefined);
    const served = Object.defineProperty({}, "__proto__", {
      value: { limit: { context: 1048576, output: 8192 } },
      enumerable: true,
      configurable: true,
    });
    assert.deepEqual(withEffectiveLimits(served, [evil]), {});
  });
});

// omp compacts at its window minus max(15%, 16,384); modelOverrides sets the window.
test("omp: modelOverrides carries the effective context for models that need it", () => {
  const block = buildOmpProviderBlock({ apiKey: "sk-x", catalog: CATALOG });
  assert.deepEqual(block.modelOverrides, { "vendor/published": { contextWindow: 160000 } });
  assert.equal(block.managedBy, "aiand");
  const plain = buildOmpProviderBlock({ apiKey: "sk-x", catalog: [ergo(), other()] });
  assert.equal(plain.modelOverrides, undefined);
  assert.equal(buildOmpProviderBlock({ apiKey: "sk-x" }).modelOverrides, undefined);
});

// Hermes asks the provider profile before its cache and its /models probe.
test("hermes: the plugin reports the effective context of models that need one", () => {
  const lengths = hermesContextLengths(CATALOG);
  assert.deepEqual([...lengths], [["vendor/published", 160000]]);
  const { initPy } = buildHermesProviderFiles({
    baseUrl: "https://api.aiand.com/v1",
    model: ERGO,
    reasoningLevels: new Map(),
    contextLengths: lengths,
  });
  assert.match(initPy, /AIAND_CONTEXT_LENGTHS = \{"vendor\/published":160000\}/);
  assert.match(
    initPy,
    /def get_model_context_length\(self, model\):\n {8}return AIAND_CONTEXT_LENGTHS\.get\(model\)/,
  );
  const none = buildHermesProviderFiles({
    baseUrl: "https://api.aiand.com/v1",
    model: ERGO,
    reasoningLevels: new Map(),
  });
  assert.match(none.initPy, /AIAND_CONTEXT_LENGTHS = \{\}/);
});

// Codex compacts at 90% of its window, capped by model_auto_compact_token_limit.
describe("codex", () => {
  const overrides = async (model) => {
    const launch = await codexAdapter.sessionLaunch({ apiKey: "sk-x", model, catalog: CATALOG });
    return launch.args;
  };

  test("a session on the catalog-published model caps at 90% of its value", async () => {
    assert.ok(
      (await overrides("vendor/published")).includes("model_auto_compact_token_limit=144000"),
    );
  });

  for (const id of [ERGO, "meta/muse-spark-open"]) {
    test(`${id}, with no published effective context, gets no cap`, async () => {
      const args = await overrides(id);
      assert.ok(
        !args.some((arg) => arg.startsWith("model_auto_compact_token_limit")),
        args.join(" "),
      );
    });
  }
});
