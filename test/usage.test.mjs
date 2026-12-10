import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { cliEnv, FAKE_API_KEY, runCli, withMockGateway, withTestEnv } from "./helpers.mjs";

const box = withTestEnv("aiand-usage-test-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "config");
  process.env.NO_COLOR = "1";
  process.env.CI = "1";
  delete process.env.AIAND_API_KEY;
  delete process.env.AIAND_AUTH_URL;
  delete process.env.AIAND_BASE_URL;
  delete process.env.AIAND_PROFILE;
});

const GATEWAY_SUMMARY = {
  current: { requests: 12, input_tokens: 1200, output_tokens: 345 },
  previous: { requests: 10, input_tokens: 1000, output_tokens: 250 },
  timeseries: [
    { timestamp: "2026-09-18T00:00:00.000Z", tokens: 900 },
    { timestamp: "2026-09-19T00:00:00.000Z", tokens: 645 },
  ],
  version: 99,
  gateway_extra: "experimental",
};

const GATEWAY_METRICS = [
  {
    metric_name: "request_success",
    unit: "percent",
    aggregation: "average",
    timeseries: [
      { timestamp: "2026-09-18T00:00:00.000Z", value: 97.5 },
      { timestamp: "2026-09-19T00:00:00.000Z", value: 99.25 },
    ],
    summary: [{ display_name: "Request success", value: 98.5 }],
    info: "Successful requests",
    gateway_extra: "experimental",
  },
  {
    metric_name: "tokens_used",
    unit: "tokens",
    aggregation: "sum",
    timeseries: [
      { timestamp: "2026-09-18T00:00:00.000Z", value: 900 },
      { timestamp: "2026-09-19T00:00:00.000Z", value: 645 },
    ],
    summary: [{ display_name: "Total tokens", value: 1545 }],
    info: null,
    gateway_extra: { retained: true },
  },
];

async function withUsageCli(scenario, run) {
  await withMockGateway(async ({ url }) => {
    const env = cliEnv({
      AIAND_HOME: join(box.dir, "home"),
      AIAND_CONFIG_DIR: join(box.dir, "config"),
      AIAND_API_KEY: FAKE_API_KEY,
      AIAND_AUTH_URL: undefined,
      AIAND_BASE_URL: `${url}/stub/${scenario}`,
      AIAND_ALLOW_KEY_TO: url,
      AIAND_PROFILE: undefined,
      NO_COLOR: "1",
      CI: "1",
    });
    await run((args) => runCli(["usage", ...args], { env, stdin: "ignore" }));
  });
}

test("usage --json returns a versioned summary without changing analytics data", async () => {
  await withUsageCli("usage-json", async (cli) => {
    const result = await cli(["--json"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");

    const output = JSON.parse(result.stdout);
    assert.deepEqual(output, { ...GATEWAY_SUMMARY, version: 1 });
    assert.equal(output.version, 1, "the CLI overrides the gateway's version");
    assert.equal(output.gateway_extra, "experimental", "additive fields are preserved");
    assert.ok(output.timeseries.length > 0, "the nested summary fixture is populated");
  });
});

test("usage --metrics --json returns versioned empty and populated documents", async () => {
  await withUsageCli("usage-empty", async (cli) => {
    const empty = await cli(["--metrics", "--json"]);
    assert.equal(empty.code, 0, empty.stderr);
    assert.equal(empty.stderr, "");
    const output = JSON.parse(empty.stdout);
    assert.equal(Array.isArray(output), false);
    assert.deepEqual(output, { version: 1, metrics: [] });
  });

  await withUsageCli("usage-json", async (cli) => {
    const populated = await cli(["--metrics", "--json"]);
    assert.equal(populated.code, 0, populated.stderr);
    assert.equal(populated.stderr, "");
    const output = JSON.parse(populated.stdout);
    assert.equal(Array.isArray(output), false);
    assert.deepEqual(output, { version: 1, metrics: GATEWAY_METRICS });
    assert.ok(output.metrics.length > 0, "the metrics fixture is populated");
    for (const metric of output.metrics) {
      assert.ok(metric.timeseries.length > 0, `${metric.metric_name} timeseries is populated`);
      assert.ok(metric.summary.length > 0, `${metric.metric_name} summary is populated`);
    }
    assert.equal(output.metrics[0].gateway_extra, "experimental");
    assert.deepEqual(output.metrics[1].gateway_extra, { retained: true });
  });
});

test("usage text output keeps summary totals and metric breakdown", async () => {
  await withUsageCli("usage-json", async (cli) => {
    const summary = await cli([]);
    assert.equal(summary.code, 0, summary.stderr);
    assert.equal(summary.stderr, "");
    assert.match(summary.stdout, /Last 7days/);
    for (const [label, value] of [
      ["requests", "12"],
      ["input tokens", "1,200"],
      ["output tokens", "345"],
      ["total tokens", "1,545"],
    ]) {
      const row = summary.stdout.split("\n").find((line) => line.includes(label));
      assert.ok(row, `summary includes ${label}`);
      assert.ok(row.includes(value), `${label} keeps its current total: ${row}`);
    }
    const totals = summary.stdout.split("\n").find((line) => line.includes("total tokens"));
    assert.match(totals, /was 1,250/);

    const metrics = await cli(["--metrics"]);
    assert.equal(metrics.code, 0, metrics.stderr);
    assert.equal(metrics.stderr, "");
    assert.match(metrics.stdout, /Last 7days/);
    const success = metrics.stdout.split("\n").find((line) => line.includes("Request success"));
    assert.ok(success, "metrics include the gateway display name");
    assert.match(success, /98\.50%/);
    const tokens = metrics.stdout.split("\n").find((line) => line.includes("Total tokens"));
    assert.ok(tokens, "metrics include the second gateway display name");
    assert.match(tokens, /1,545/);
  });
});
