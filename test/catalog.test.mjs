import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";

import { catalogModel, withFetch, withTestEnv } from "./helpers.mjs";

withTestEnv("aiand-catalog-test-", (dir) => {
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  delete process.env.AIAND_BASE_URL;
});

const catalog = await import("../dist/agents/catalog.js");

// Model objects shaped exactly like GET /v1/models returns.
const fixtureModels = [
  catalogModel("openai/gpt-5", { input: "1.20", output: "10.00", capabilities: ["tools"] }),
  catalogModel("zai-org/glm-5.3", { input: "0.60", output: "2.20", capabilities: ["tools"] }),
  catalogModel("google/gemma-4-31b-it", {
    input: "0.05",
    output: "0.20",
    capabilities: ["vision"],
  }),
  catalogModel("deepseek-ai/deepseek-v4-flash", {
    input: "0.40",
    output: "1.60",
    capabilities: ["tool-calling"],
  }),
  catalogModel("qwen/qwen3.8-27b", {
    input: "0.30",
    output: "1.00",
    capabilities: ["tool_calling"],
  }),
];

describe("toolCallingCatalog", () => {
  test("keeps tool-calling entries and drops models without tool calling", () => {
    const transcriptionId = "nvidia/nvidia-nemotron-3.5-transcribe-30b-a4b";
    const input = [
      catalogModel(transcriptionId, { capabilities: ["chat", "reasoning", "audio"] }),
      catalogModel("qwen/qwen3.8-27b", { capabilities: ["chat", "tool_calling"] }),
      catalogModel("other/model", { capabilities: ["tools"] }),
      catalogModel("google/gemma-4-31b-it", { capabilities: ["vision"] }),
    ];
    const original = structuredClone(input);

    const filtered = catalog.toolCallingCatalog(input);

    assert.notEqual(filtered, input);
    assert.deepEqual(
      filtered.map((model) => model.id),
      ["qwen/qwen3.8-27b", "other/model"],
    );
    assert.equal(
      filtered.some((model) => model.id === transcriptionId),
      false,
    );
    assert.deepEqual(input, original);
  });
});

describe("validateAllowedCatalogModel", () => {
  test("validateAllowedCatalogModel reports the requested model and org admin for both model flags", () => {
    const rejectedId = "preferred/disallowed-model";
    for (const flag of ["--model", "--fast-model"]) {
      assert.throws(
        () => catalog.validateAllowedCatalogModel(fixtureModels, rejectedId, flag),
        (error) => {
          assert.equal(error.exitCode, 1);
          assert.ok(error.message.includes(flag), error.message);
          assert.ok(error.message.includes(rejectedId), error.message);
          assert.match(error.message, /signed-in catalog/);
          assert.ok(error.hint.includes(rejectedId), error.hint);
          assert.match(error.hint, /organization's admin/);
          assert.match(error.hint, /allow/);
          assert.match(error.hint, /aiand models/);
          return true;
        },
      );
    }

    assert.doesNotThrow(() =>
      catalog.validateAllowedCatalogModel(fixtureModels, fixtureModels[0].id),
    );
  });
});

describe("resolveDefault", () => {
  test("prefers the curated non-Chinese order that exists in the live catalog", () => {
    assert.equal(catalog.resolveDefault(fixtureModels), "google/gemma-4-31b-it");
    const withUsModels = [
      ...fixtureModels,
      catalogModel("amazon-fmr/ergo", { capabilities: ["tool_calling"] }),
      catalogModel("meta/muse-spark-open", { capabilities: ["tool_calling", "vision"] }),
    ];
    assert.equal(catalog.resolveDefault(withUsModels), "meta/muse-spark-open");
    assert.equal(
      catalog.resolveDefault(withUsModels.filter((m) => m.id !== "meta/muse-spark-open")),
      "amazon-fmr/ergo",
    );
  });

  test("honors an explicit profile model present in the catalog", () => {
    assert.equal(
      catalog.resolveDefault(fixtureModels, "deepseek-ai/deepseek-v4-flash"),
      "deepseek-ai/deepseek-v4-flash",
    );
  });

  test("ignores a profile model the catalog no longer serves", () => {
    assert.equal(
      catalog.resolveDefault(fixtureModels, "retired/old-model"),
      "google/gemma-4-31b-it",
    );
  });

  test("falls back to the first catalog entry when no preferred id matches", () => {
    assert.equal(catalog.resolveDefault([fixtureModels[0]]), "openai/gpt-5");
  });
});

describe("visionLabel", () => {
  test("vision capability labels vision, everything else text-only", () => {
    assert.equal(catalog.visionLabel(fixtureModels[1]), "text-only");
    assert.equal(catalog.visionLabel(fixtureModels[2]), "vision");
  });
});

describe("getCatalog cache", () => {
  test("a fresh cache short-circuits the network", async () => {
    mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
    const cachedList = [
      catalogModel("cached/only-model", { input: "1", output: "2", capabilities: ["tools"] }),
    ];
    writeFileSync(
      join(process.env.AIAND_CONFIG_DIR, "model-catalog.json"),
      JSON.stringify({
        fetchedAt: Date.now(),
        baseUrl: "https://api.aiand.com",
        models: cachedList,
      }),
    );

    await withFetch(
      () => {
        throw new Error("network must not be touched when the cache is fresh");
      },
      async () => {
        const models = await catalog.getCatalog("https://api.aiand.com");
        assert.equal(models.length, 1);
        assert.equal(models[0].id, "cached/only-model");
      },
    );
  });

  test("expired cache plus failed fetch throws instead of serving stale models", async () => {
    mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
    const cachedList = [
      catalogModel("stale/model", { input: "1", output: "2", capabilities: ["tools"] }),
    ];
    writeFileSync(
      join(process.env.AIAND_CONFIG_DIR, "model-catalog.json"),
      JSON.stringify({
        fetchedAt: Date.now() - 24 * 60 * 60 * 1000,
        baseUrl: "https://api.aiand.com",
        models: cachedList,
      }),
    );

    await withFetch(
      async () => {
        throw new Error("connection refused");
      },
      async () => {
        await assert.rejects(
          () => catalog.getCatalog("https://api.aiand.com"),
          /Could not reach https:\/\/api\.aiand\.com: connection refused/,
        );
      },
    );
  });

  test("failed fetch preserves the original CliError message (401)", async () => {
    const { ApiError } = await import("../dist/cli/errors.js");
    rmSync(join(process.env.AIAND_CONFIG_DIR, "model-catalog.json"), { force: true });
    await withFetch(
      async () =>
        new Response(JSON.stringify({ error: { message: "bad key" } }), {
          status: 401,
          statusText: "Unauthorized",
        }),
      async () => {
        await assert.rejects(
          () => catalog.getCatalog("https://api.aiand.com"),
          (error) =>
            error instanceof ApiError && error.status === 401 && /bad key/.test(error.message),
        );
      },
    );
  });

  test("malformed-but-valid JSON cache is a miss, not a TypeError", async () => {
    mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
    writeFileSync(
      join(process.env.AIAND_CONFIG_DIR, "model-catalog.json"),
      JSON.stringify({
        fetchedAt: Date.now(),
        baseUrl: "https://api.aiand.com",
        models: { not: "an-array" },
      }),
    );

    await withFetch(
      async () => {
        throw new Error("connection refused");
      },
      async () => {
        await assert.rejects(
          () => catalog.getCatalog("https://api.aiand.com"),
          (error) => {
            assert.match(error.message, /model catalog|Could not reach/);
            return true;
          },
        );
      },
    );
  });

  test("a failed fetch with no cache throws a CliError with a hint", async () => {
    rmSync(join(process.env.AIAND_CONFIG_DIR, "model-catalog.json"), { force: true });

    await withFetch(
      async () => {
        throw new Error("connection refused");
      },
      async () => {
        await assert.rejects(
          () => catalog.getCatalog("https://api.aiand.com"),
          (error) => {
            assert.match(error.message, /model catalog|Could not reach/);
            assert.ok(error.hint);
            return true;
          },
        );
      },
    );
  });
});
