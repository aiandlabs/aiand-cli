import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { COPILOT_VERSION } from "../dist/agents/copilot/adapter.js";
import { harnessEnv, hermeticPath, plantStub } from "./helpers.mjs";

const SMOKE = fileURLToPath(new URL("../scripts/copilot-smoke.mjs", import.meta.url));
const DEFAULT_MODEL = "zai-org/glm-5.3";
const EXPLICIT_MODEL = "other/model";
const VERSION_ARGS = ["--no-auto-update", "--version"];
const DEFAULT_ARGS = ["-p", "hi", "-s", "--no-auto-update"];
const REASONING_ARGS = [...DEFAULT_ARGS, "--reasoning-effort", "high"];
const EXPLICIT_ARGS = [...DEFAULT_ARGS, "--model", "aiand/other/model"];
const HOST_GITHUB_TOKENS = {
  COPILOT_GITHUB_TOKEN: "host-copilot-token-must-not-leak",
  GH_TOKEN: "host-gh-token-must-not-leak",
  GITHUB_TOKEN: "host-github-token-must-not-leak",
};

// This stand-in replaces only the Copilot executable. It proves the smoke's
// generated providers.json is sufficient for both journeys: endpoint, key,
// default selection and wire model all come from the files `copilot on` wrote.
const FAKE_COPILOT = String.raw`
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
appendFileSync(
  process.env.AIAND_TEST_COPILOT_CAPTURE,
  JSON.stringify({ args, env: process.env }) + "\n",
);
if (args.length === 2 && args[0] === "--no-auto-update" && args[1] === "--version") {
  process.stdout.write(
    "GitHub Copilot CLI " +
      process.env.AIAND_TEST_COPILOT_REPORTED_VERSION +
      ".\nRun 'copilot update' to check for updates.\n",
  );
  process.exit(Number(process.env.AIAND_TEST_COPILOT_VERSION_EXIT));
}

const configDir = join(process.env.HOME, ".copilot");
const providers = JSON.parse(readFileSync(join(configDir, "providers.json"), "utf8"));
const settings = JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8"));
const provider = providers.providers.find((entry) => entry.name === "aiand");
if (!provider) throw new Error("the generated providers.json has no aiand provider");

const modelFlag = args.indexOf("--model");
const journey = args.includes("--reasoning-effort")
  ? "reasoning"
  : modelFlag === -1
    ? "default"
    : "model";
const selection = modelFlag === -1 ? settings.model : args[modelFlag + 1];
const prefix = provider.name + "/";
if (typeof selection !== "string" || !selection.startsWith(prefix)) {
  throw new Error("selection is not provider-qualified: " + JSON.stringify(selection));
}
const selectedId = selection.slice(prefix.length);
const selected = providers.models.find(
  (entry) => entry.provider === provider.name && entry.id === selectedId,
);
if (!selected) throw new Error("the generated providers.json has no selected model");

async function complete(kind, override) {
  const model = override === undefined ? selected.wireModel : override;
  const body = {
    messages: [{ role: "user", content: kind }],
    ...(model === null ? {} : { model }),
  };
  appendFileSync(
    process.env.AIAND_TEST_COPILOT_COMPLETIONS,
    JSON.stringify({
      journey,
      kind,
      method: "POST",
      path: "/v1/chat/completions",
      model: model ?? null,
    }) + "\n",
  );
  const response = await fetch(provider.baseUrl + "/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + provider.apiKey,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error("completion failed with HTTP " + response.status);
  const payload = await response.json();
  return payload.choices[0].message.content;
}

let printed;
if (process.env.AIAND_TEST_COPILOT_EMPTY_JOURNEY === journey) {
  printed = "echo:" + selected.wireModel;
} else {
  const badMain =
    process.env.AIAND_TEST_COPILOT_BAD_JOURNEY === journey &&
    process.env.AIAND_TEST_COPILOT_BAD_KIND === "main";
  const override = badMain
    ? process.env.AIAND_TEST_COPILOT_BAD_MODEL === "missing"
      ? null
      : "wrong/model"
    : undefined;
  printed = await complete("main", override);
}
process.stdout.write(printed + "\n");

if (
  process.env.AIAND_TEST_COPILOT_BAD_JOURNEY === journey &&
  process.env.AIAND_TEST_COPILOT_BAD_KIND !== "main"
) {
  const override =
    process.env.AIAND_TEST_COPILOT_BAD_MODEL === "missing" ? null : "wrong/model";
  await complete(process.env.AIAND_TEST_COPILOT_BAD_KIND, override);
}
`;

function jsonLines(path) {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8").trim();
  return raw === "" ? [] : raw.split("\n").map(JSON.parse);
}

function runSmoke(
  t,
  {
    args = ["stable", COPILOT_VERSION],
    version = COPILOT_VERSION,
    reportedVersion = version,
    binary = true,
    versionExit = 0,
    emptyJourney = "",
    badJourney = "",
    badKind = "",
    badModel = "",
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "aiand-copilot-smoke-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "host-home");
  const aiandHome = join(root, "host-aiand-home");
  const config = join(root, "host-config");
  const bin = join(root, "bin");
  for (const directory of [home, aiandHome, config, bin]) {
    mkdirSync(directory, { recursive: true });
  }
  const capture = join(root, "invocations.jsonl");
  const completions = join(root, "completions.jsonl");
  if (binary) {
    const fixture = join(root, "fake-copilot.mjs");
    writeFileSync(fixture, FAKE_COPILOT);
    plantStub(bin, "copilot", `exec "${process.execPath}" "${fixture}" "$@"`);
  }

  const result = spawnSync(process.execPath, [SMOKE, ...args], {
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...harnessEnv(),
      HOME: home,
      USERPROFILE: home,
      // The smoke children use a minimal environment, but native Windows Node
      // still needs the real SystemRoot before it can start.
      SystemRoot: process.platform === "win32" ? process.env.SystemRoot : undefined,
      AIAND_HOME: aiandHome,
      AIAND_CONFIG_DIR: config,
      PATH: binary ? hermeticPath(bin, "/usr/bin", "/bin") : hermeticPath(bin),
      ...HOST_GITHUB_TOKENS,
      AIAND_TEST_COPILOT_CAPTURE: capture,
      AIAND_TEST_COPILOT_COMPLETIONS: completions,
      AIAND_TEST_COPILOT_REPORTED_VERSION: reportedVersion,
      AIAND_TEST_COPILOT_VERSION_EXIT: String(versionExit),
      AIAND_TEST_COPILOT_EMPTY_JOURNEY: emptyJourney,
      AIAND_TEST_COPILOT_BAD_JOURNEY: badJourney,
      AIAND_TEST_COPILOT_BAD_KIND: badKind,
      AIAND_TEST_COPILOT_BAD_MODEL: badModel,
    },
  });
  assert.equal(result.error, undefined);
  return {
    result,
    home,
    invocations: () => jsonLines(capture),
    completions: () => jsonLines(completions),
  };
}

function failureText(run) {
  return `${run.result.stderr}\n${run.result.stdout}`;
}

function assertSuccessfulRun(run, channel, version) {
  const { result } = run;
  assert.equal(result.status, 0, failureText(run));
  const evidence = result.stdout
    .trim()
    .split("\n")
    .filter((line) => line.startsWith("Copilot CLI release:"));
  assert.deepEqual(evidence, [`Copilot CLI release: channel=${channel} version=${version}`]);
  for (const passage of [
    "PASS aiand copilot on",
    "PASS the row carries the published reasoning levels and vision",
    "PASS copilot default request model audit",
    "PASS copilot -p routes the slashed default through the gateway",
    "PASS copilot -p --reasoning-effort high runs on the row's levels",
    "PASS copilot --model request model audit",
    "PASS copilot --model selects the other provider-qualified id",
    "PASS copilot off deletes both files on created",
  ]) {
    assert.ok(result.stdout.includes(`${passage}\n`), failureText(run));
  }

  const invocations = run.invocations();
  assert.deepEqual(
    invocations.map((invocation) => invocation.args),
    [VERSION_ARGS, DEFAULT_ARGS, REASONING_ARGS, EXPLICIT_ARGS],
  );
  for (const { args, env } of invocations) {
    assert.ok(args.includes("--no-auto-update"));
    assert.equal(env.COPILOT_OFFLINE, "true");
    assert.equal(env.CI, "1");
    assert.notEqual(env.HOME, run.home);
    assert.equal(env.USERPROFILE, env.HOME);
    assert.notEqual(env.USERPROFILE, run.home);
    for (const [name, token] of Object.entries(HOST_GITHUB_TOKENS)) {
      assert.equal(env[name], undefined);
      assert.ok(!JSON.stringify(env).includes(token));
    }
  }

  const completions = run.completions();
  for (const [journey, expectedModel] of [
    ["default", DEFAULT_MODEL],
    ["model", EXPLICIT_MODEL],
  ]) {
    const rows = completions.filter((row) => row.journey === journey);
    assert.ok(rows.length >= 1, `${journey} journey made no completion request`);
    for (const row of rows) {
      assert.equal(row.method, "POST");
      assert.equal(row.path, "/v1/chat/completions");
      assert.equal(row.model, expectedModel);
      assert.equal(row.kind, "main");
    }
  }
}

function assertFailedBeforeInference(run) {
  assert.notEqual(run.result.status, 0, failureText(run));
  assert.deepEqual(run.completions(), []);
}

test("copilot-smoke.mjs verifies release evidence and completes both model journeys for stable, latest and next", (t) => {
  for (const [channel, version] of [
    ["stable", COPILOT_VERSION],
    ["latest", "1.0.90"],
    ["next", "1.1.0-next.1"],
  ]) {
    const run = runSmoke(t, { args: [channel, version], version, reportedVersion: version });
    assertSuccessfulRun(run, channel, version);
  }

  const implicitStable = runSmoke(t, { args: [] });
  assertSuccessfulRun(implicitStable, "stable", COPILOT_VERSION);
});

test("copilot-smoke.mjs rejects stable drift, selected-version drift and a missing binary", (t) => {
  const stable = runSmoke(t, {
    args: ["stable", "1.0.90"],
    reportedVersion: "1.0.90",
  });
  assertFailedBeforeInference(stable);
  assert.match(stable.result.stderr, /stable/i);
  assert.match(stable.result.stderr, new RegExp(COPILOT_VERSION.replaceAll(".", "\\.")));
  assert.deepEqual(stable.invocations(), []);

  for (const [channel, version, reportedVersion] of [
    ["latest", "1.0.90", "1.0.90.1"],
    ["next", "1.1.0-next.1", "1.1.0-next.10"],
  ]) {
    const run = runSmoke(t, { args: [channel, version], version, reportedVersion });
    assertFailedBeforeInference(run);
    assert.match(run.result.stderr, /version/i);
    assert.deepEqual(
      run.invocations().map((invocation) => invocation.args),
      [VERSION_ARGS],
    );
  }

  const failedProbe = runSmoke(t, {
    args: ["latest", "1.0.90"],
    version: "1.0.90",
    versionExit: 2,
  });
  assertFailedBeforeInference(failedProbe);
  assert.match(failedProbe.result.stderr, /release check failed/i);
  assert.deepEqual(
    failedProbe.invocations().map((invocation) => invocation.args),
    [VERSION_ARGS],
  );

  const missing = runSmoke(t, {
    args: ["latest", "1.0.90"],
    version: "1.0.90",
    binary: false,
  });
  assertFailedBeforeInference(missing);
  assert.match(missing.result.stderr, /copilot/i);
  assert.match(missing.result.stderr, /ENOENT/);
  assert.deepEqual(missing.invocations(), []);

  for (const args of [
    ["stable"],
    ["latest"],
    ["latest", "not-semver"],
    ["latest", "1.0.90", "extra"],
    ["beta", "1.0.90"],
  ]) {
    const run = runSmoke(t, { args });
    assertFailedBeforeInference(run);
    assert.match(run.result.stderr, /usage:/i);
    assert.deepEqual(run.invocations(), []);
  }
});

test("copilot-smoke.mjs fails empty logs and wrong models on main, title/background or subagent requests", (t) => {
  const journeys = [
    { id: "default", label: "copilot default request model audit", model: DEFAULT_MODEL },
    { id: "model", label: "copilot --model request model audit", model: EXPLICIT_MODEL },
  ];
  for (const journey of journeys) {
    const run = runSmoke(t, { emptyJourney: journey.id });
    assert.notEqual(run.result.status, 0, failureText(run));
    assert.ok(run.result.stderr.includes(journey.label), failureText(run));
    assert.ok(run.result.stderr.includes("request log is empty"), failureText(run));
    assert.ok(!run.completions().some((row) => row.journey === journey.id));

    for (const kind of ["main", "title/background", "subagent"]) {
      for (const badModel of ["wrong", "missing"]) {
        const bad = runSmoke(t, {
          badJourney: journey.id,
          badKind: kind,
          badModel,
        });
        assert.notEqual(bad.result.status, 0, failureText(bad));
        assert.ok(bad.result.stderr.includes(journey.label), failureText(bad));
        const expectedRow = kind === "main" ? 1 : 2;
        assert.ok(
          bad.result.stderr.includes(`request log row ${expectedRow}`),
          `${kind} ${badModel}: ${failureText(bad)}`,
        );
        const rows = bad.completions().filter((row) => row.journey === journey.id);
        assert.equal(rows.length, expectedRow);
        assert.equal(
          rows[0].model,
          kind === "main" && badModel === "wrong"
            ? "wrong/model"
            : kind === "main"
              ? null
              : journey.model,
        );
        if (kind !== "main") {
          assert.equal(rows[0].kind, "main");
          assert.equal(rows[0].model, journey.model);
          assert.equal(rows[1].kind, kind);
          assert.equal(rows[1].model, badModel === "missing" ? null : "wrong/model");
        }
      }
    }
  }
});
