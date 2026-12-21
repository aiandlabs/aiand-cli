import assert from "node:assert/strict";
import { join } from "node:path";
import test, { after, before, describe } from "node:test";
import {
  cliEnv,
  FAKE_API_KEY,
  runCli,
  startMockGateway,
  withMockGateway,
  withTestEnv,
} from "./helpers.mjs";

// The models command lists the live catalog over HTTP (it has no cache), so
// point AIAND_BASE_URL at test/mock-gateway.mjs's vision-catalog scenario:
// one vision model, one text-only. Signed out → publicJson → plain GET.
withTestEnv("aiand-models-test-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.AIAND_API_KEY = "";
  process.env.NO_COLOR = "1";
});

const CATALOG_SIZE = 2;

let gateway;
let cli;
let table = "";
before(async () => {
  gateway = await startMockGateway();
  const env = cliEnv({ AIAND_BASE_URL: `${gateway.url}/stub/vision-catalog` });
  cli = (args) => runCli(["models", ...args], { env });
  const r = await cli([]);
  assert.equal(r.code, 0, r.stderr);
  table = r.stdout;
});
after(() => gateway?.stop());

describe("models table", () => {
  test("prints a Vision column header after Context", () => {
    const headerLine = table.split("\n").find((line) => /^id\s+context/i.test(line));
    assert.ok(headerLine, "table header present");
    assert.match(headerLine, /\bvision\b/i, "Vision header present");
    // Vision sits between the context and in/1m columns.
    const idxContext = headerLine.toLowerCase().indexOf("context");
    const idxVision = headerLine.toLowerCase().indexOf("vision");
    const idxIn = headerLine.toLowerCase().indexOf("in/1m");
    assert.ok(idxContext >= 0 && idxVision > idxContext && idxIn > idxVision);
  });

  test("labels vision models 'vision' and text-only models 'text-only'", () => {
    const visionLine = table.split("\n").find((line) => line.includes("vendor/vision-model"));
    assert.ok(visionLine, "vision model row present");
    assert.match(visionLine, /\bvision\b/, "vision model labeled vision");

    const textLine = table.split("\n").find((line) => line.includes("vendor/text-model"));
    assert.ok(textLine, "text-only model row present");
    assert.match(textLine, /\btext-only\b/, "text-only model labeled text-only");
  });

  test("--json returns a versioned envelope containing the raw catalog without a vision field", async () => {
    const { code, stdout, stderr } = await cli(["--json"]);
    assert.equal(code, 0, stderr);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.version, 1);
    assert.ok(Array.isArray(parsed.models));
    assert.equal(parsed.models.length, CATALOG_SIZE);
    assert.deepEqual(
      parsed.models.map((model) => model.id),
      ["vendor/text-model", "vendor/vision-model"],
    );
    for (const model of parsed.models) {
      // JSON stays the raw catalog: no injected presentation field.
      assert.equal(Object.hasOwn(model, "vision"), false);
    }
  });

  test("--json preserves search and capability filtering", async () => {
    const { code, stdout, stderr } = await cli([
      "--search",
      "vendor",
      "--capability",
      "vision",
      "--json",
    ]);
    assert.equal(code, 0, stderr);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.version, 1);
    assert.deepEqual(
      parsed.models.map((model) => model.id),
      ["vendor/vision-model"],
    );
  });

  test("invalid --sort fails closed listing the allowed values", async () => {
    const { code, stdout, stderr } = await cli(["--sort", "bogus"]);
    assert.equal(code, 1);
    assert.match(
      `${stdout}${stderr}`,
      /--sort must be one of: id, input, output, context \(got "bogus"\)/,
    );
  });

  test("valid --sort values keep working", async () => {
    const expectedIds = {
      id: ["vendor/text-model", "vendor/vision-model"],
      input: ["vendor/vision-model", "vendor/text-model"],
      output: ["vendor/vision-model", "vendor/text-model"],
      context: ["vendor/vision-model", "vendor/text-model"],
    };
    for (const sort of ["id", "input", "output", "context"]) {
      const { code, stdout, stderr } = await cli(["--sort", sort, "--json"]);
      assert.equal(code, 0, stderr || sort);
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.version, 1);
      assert.deepEqual(
        parsed.models.map((model) => model.id),
        expectedIds[sort],
        sort,
      );
    }
  });
});

describe("models org allowlist", () => {
  test("signed-in models lists only models allowed by the organization", async () => {
    await withMockGateway(async ({ url }) => {
      const env = cliEnv({
        AIAND_API_KEY: FAKE_API_KEY,
        AIAND_BASE_URL: `${url}/stub/org-allowlist-catalog`,
      });
      const allowedId = "other/model";
      const disallowedId = "zai-org/glm-5.3";

      const json = await runCli(["models", "--json"], { env });
      assert.equal(json.code, 0, json.stderr);
      const output = JSON.parse(json.stdout);
      assert.equal(output.version, 1);
      assert.deepEqual(
        output.models.map((model) => model.id),
        [allowedId],
      );
      assert.equal(json.stdout.includes(disallowedId), false);

      const table = await runCli(["models"], { env });
      assert.equal(table.code, 0, table.stderr);
      assert.ok(table.stdout.includes(allowedId), table.stdout);
      assert.equal(table.stdout.includes(disallowedId), false);
    });
  });
});
