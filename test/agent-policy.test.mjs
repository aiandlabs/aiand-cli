import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { registerAgent } from "../dist/agents/registry.js";
import { agentOff, agentOn } from "../dist/agents/setup.js";
import { CliError } from "../dist/cli/errors.js";
import { run as runAgentCommand } from "../dist/commands/run-agent.js";
import { run as runSync } from "../dist/commands/sync.js";
import {
  CLOSED_URL,
  captureStdio,
  cliEnv,
  FAKE_API_KEY,
  fixtureFile,
  hermeticPath,
  makeFixture,
  plantWindowsTools,
  runCli,
  seedCatalogCache,
  systemRootEnv,
  withEnv,
  withTestEnv,
} from "./helpers.mjs";

const box = withTestEnv("aiand-agent-policy-", (dir) => {
  process.env.AIAND_HOME = join(dir, "isolated-home");
  process.env.AIAND_CONFIG_DIR = join(dir, "isolated-config");
  process.env.COPILOT_HOME = join(dir, "isolated-copilot-home");
  process.env.AIAND_API_KEY = FAKE_API_KEY;
  process.env.AIAND_ALLOW_KEY_TO = CLOSED_URL;
  process.env.AIAND_BASE_URL = CLOSED_URL;
  process.env.AIAND_AUTH_URL = CLOSED_URL;
  process.env.NO_COLOR = "1";
});

const FIXTURE_ID = "policy-fixture";
const FIXTURE_ALIAS = "policy-fixture-alias";
const MODEL = "zai-org/glm-5.3";
const OTHER_MODEL = "other/model";
const POLICY_SOURCE = "/etc/aiand/policy.json";
const WINDOWS_USER_POLICY_KEY = "HKCU\\Software\\Policies\\aiand\\cli";
const WINDOWS_MACHINE_POLICY_KEY = "HKLM\\Software\\Policies\\aiand\\cli";
const POLICY_REJECTION = `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" does not allow agent "opencode" to be set up.`;
const FAKE_PLATFORM_PRELOAD = `--import=${
  pathToFileURL(join(import.meta.dirname, "fake-platform.mjs")).href
}`;

function sandbox(prefix) {
  const root = mkdtempSync(join(box.dir, prefix));
  return {
    root,
    home: join(root, "home"),
    cfg: join(root, "config"),
    copilotHome: join(root, "copilot-home"),
  };
}

function policy(allowedAgents, allowedModels) {
  return {
    settings: {
      ...(allowedAgents === undefined ? {} : { allowedAgents }),
      ...(allowedModels === undefined ? {} : { allowedModels }),
    },
    sources: {
      ...(allowedAgents === undefined ? {} : { allowedAgents: POLICY_SOURCE }),
      ...(allowedModels === undefined ? {} : { allowedModels: POLICY_SOURCE }),
    },
  };
}

function isolatedEnv(home, cfg, copilotHome = join(box.dir, "unused-copilot-home")) {
  return {
    AIAND_HOME: home,
    AIAND_CONFIG_DIR: cfg,
    COPILOT_HOME: copilotHome,
    HOME: home,
    USERPROFILE: home,
    AIAND_API_KEY: FAKE_API_KEY,
    AIAND_ALLOW_KEY_TO: CLOSED_URL,
    AIAND_BASE_URL: CLOSED_URL,
    AIAND_AUTH_URL: CLOSED_URL,
  };
}

function trackAdapter(adapter) {
  const calls = { detect: 0, probe: 0, managedFiles: 0, enable: 0 };
  for (const name of Object.keys(calls)) {
    const original = adapter[name];
    adapter[name] = (...args) => {
      calls[name] += 1;
      return original(...args);
    };
  }
  return { adapter, calls };
}

function assertNoAdapterWork(calls) {
  assert.deepEqual(calls, { detect: 0, probe: 0, managedFiles: 0, enable: 0 });
}

function assertNoSetupWrites({ home, cfg, copilotHome }) {
  for (const [path, description] of [
    [home, "agent home"],
    [cfg, "config directory including snapshots and wired state"],
    [copilotHome, "Copilot home"],
  ]) {
    assert.equal(existsSync(path), false, `${description} was written: ${path}`);
  }
}

function assertNoSetupState({ home, cfg }) {
  assert.equal(existsSync(fixtureFile(home, FIXTURE_ID)), false);
  assert.equal(existsSync(join(cfg, "snapshots")), false);
  assert.equal(existsSync(join(cfg, "wired.json")), false);
}

function windowsPolicyCli({ allowedAgents = ["codex"], allowedModels } = {}) {
  const paths = sandbox("windows-policy-");
  const sysroot = join(paths.root, "sysroot");
  const values = [
    `    allowedAgents    REG_MULTI_SZ    ${allowedAgents.join("\\0")}`,
    ...(allowedModels === undefined
      ? []
      : [`    allowedModels    REG_MULTI_SZ    ${allowedModels.join("\\0")}`]),
  ];
  const machineOutput = `\r\n${WINDOWS_MACHINE_POLICY_KEY}\r\n${values.join("\r\n")}\r\n`;
  plantWindowsTools(sysroot, {
    "System32/reg.exe": `
const hive = process.argv[3];
if (hive === ${JSON.stringify(WINDOWS_USER_POLICY_KEY)}) process.exit(1);
if (hive === ${JSON.stringify(WINDOWS_MACHINE_POLICY_KEY)}) {
  process.stdout.write(${JSON.stringify(machineOutput)});
  process.exit(0);
}
process.exit(2);
`,
  });

  const env = cliEnv({
    ...isolatedEnv(paths.home, paths.cfg, paths.copilotHome),
    ...systemRootEnv(sysroot),
    PATH: hermeticPath(dirname(process.execPath)),
    AIAND_TEST_PLATFORM: "win32",
    NODE_OPTIONS: [process.env.NODE_OPTIONS, FAKE_PLATFORM_PRELOAD].filter(Boolean).join(" "),
    NO_COLOR: "1",
  });
  return { ...paths, env };
}

async function wiredSyncFixture(id) {
  const paths = sandbox(`sync-${id}-`);
  const adapter = makeFixture(paths.home, { id });
  registerAgent(adapter);
  seedCatalogCache(paths.cfg);
  await withEnv(isolatedEnv(paths.home, paths.cfg, paths.copilotHome), () =>
    agentOn(adapter, {}, async () => policy([id])),
  );
  return { ...paths, adapter };
}

async function runFixtureSync(paths, id, args, loadedPolicy) {
  const captured = captureStdio();
  process.exitCode = 0;
  try {
    await withEnv(isolatedEnv(paths.home, paths.cfg, paths.copilotHome), () =>
      runSync([id, ...args], { readPolicy: async () => loadedPolicy }),
    );
    return {
      code: process.exitCode ?? 0,
      stdout: captured.log.out.join(""),
      stderr: captured.log.err.join(""),
    };
  } finally {
    captured.restore();
    process.exitCode = 0;
  }
}

test("agentOn leaves setup unchanged when allowedAgents is absent or includes the adapter", async () => {
  for (const allowedAgents of [undefined, [FIXTURE_ID]]) {
    const paths = sandbox("allowed-");
    const adapter = makeFixture(paths.home, { id: FIXTURE_ID });
    adapter.aliases = [FIXTURE_ALIAS];
    seedCatalogCache(paths.cfg);
    if (allowedAgents !== undefined) registerAgent(adapter);

    const result = await withEnv(isolatedEnv(paths.home, paths.cfg, paths.copilotHome), () =>
      agentOn(adapter, {}, async () => policy(allowedAgents)),
    );

    const managedFile = fixtureFile(paths.home, FIXTURE_ID);
    assert.deepEqual(JSON.parse(readFileSync(managedFile, "utf8")), {
      aiand: true,
      model: MODEL,
    });
    assert.deepEqual(result, {
      version: 1,
      agent: FIXTURE_ID,
      state: "on",
      model: MODEL,
      files: [managedFile],
      warnings: [],
    });
  }
});

test("agentOn rejects a disallowed or empty agent allowlist before detection", async () => {
  for (const allowedAgents of [["codex"], []]) {
    const paths = sandbox("disallowed-");
    const { adapter, calls } = trackAdapter(makeFixture(paths.home, { id: FIXTURE_ID }));

    await withEnv(isolatedEnv(paths.home, paths.cfg, paths.copilotHome), () =>
      assert.rejects(
        agentOn(adapter, {}, async () => policy(allowedAgents)),
        (error) => {
          assert.ok(error instanceof CliError);
          assert.equal(
            error.message,
            `Managed policy "${POLICY_SOURCE}" does not allow agent "${FIXTURE_ID}" to be set up.`,
          );
          return true;
        },
      ),
    );

    assertNoAdapterWork(calls);
    assert.equal(existsSync(fixtureFile(paths.home, FIXTURE_ID)), false);
    assert.equal(existsSync(join(paths.cfg, "snapshots")), false);
    assert.equal(existsSync(join(paths.cfg, "wired.json")), false);
  }
});

test("agentOn rejects unknown agent ids in an allowlist", async () => {
  for (const unknownId of ["not-a-registered-agent", FIXTURE_ALIAS]) {
    const paths = sandbox("unknown-");
    const fixture = makeFixture(paths.home, { id: FIXTURE_ID });
    fixture.aliases = [FIXTURE_ALIAS];
    registerAgent(fixture);
    const { adapter, calls } = trackAdapter(fixture);

    await withEnv(isolatedEnv(paths.home, paths.cfg, paths.copilotHome), () =>
      assert.rejects(
        agentOn(adapter, {}, async () => policy([unknownId])),
        (error) => {
          assert.ok(error instanceof CliError);
          assert.equal(
            error.message,
            `Managed policy "${POLICY_SOURCE}" has an unknown agent "${unknownId}" in "allowedAgents".`,
          );
          return true;
        },
      ),
    );

    assertNoAdapterWork(calls);
    assert.equal(existsSync(fixtureFile(paths.home, FIXTURE_ID)), false);
  }
});

test("agentOn propagates policy read failures before detection", async () => {
  const paths = sandbox("read-failure-");
  const { adapter, calls } = trackAdapter(makeFixture(paths.home, { id: FIXTURE_ID }));
  const failure = new CliError("Managed policy could not be read.");

  await withEnv(isolatedEnv(paths.home, paths.cfg, paths.copilotHome), () =>
    assert.rejects(
      agentOn(adapter, {}, async () => {
        throw failure;
      }),
      (error) => {
        assert.equal(error, failure);
        return true;
      },
    ),
  );

  assertNoAdapterWork(calls);
  assert.equal(existsSync(fixtureFile(paths.home, FIXTURE_ID)), false);
});

test("agentOn keeps model setup unchanged when allowedModels is absent or allows the selection", async () => {
  for (const [name, allowedModels] of [
    ["absent", undefined],
    ["allowed", [MODEL, OTHER_MODEL]],
  ]) {
    const paths = sandbox(`model-selection-${name}-`);
    const adapter = makeFixture(paths.home, { id: FIXTURE_ID });
    adapter.fastModelFlag = true;
    const enable = adapter.enable;
    let enabledInput;
    adapter.enable = async (input) => {
      enabledInput = input;
      return enable(input);
    };
    seedCatalogCache(paths.cfg);

    const result = await withEnv(isolatedEnv(paths.home, paths.cfg, paths.copilotHome), () =>
      agentOn(adapter, { model: OTHER_MODEL, fastModel: MODEL }, async () =>
        policy(undefined, allowedModels),
      ),
    );

    const managedFile = fixtureFile(paths.home, FIXTURE_ID);
    assert.deepEqual(JSON.parse(readFileSync(managedFile, "utf8")), {
      aiand: true,
      model: OTHER_MODEL,
    });
    assert.equal(enabledInput.model, OTHER_MODEL);
    assert.equal(enabledInput.fastModel, MODEL);
    assert.deepEqual(
      enabledInput.catalog.map((model) => model.id),
      [MODEL, OTHER_MODEL],
    );
    assert.deepEqual(result, {
      version: 1,
      agent: FIXTURE_ID,
      state: "on",
      model: OTHER_MODEL,
      files: [managedFile],
      warnings: [],
    });
  }
});

test("agentOn rejects disallowed --model and --fast-model before setup writes", async () => {
  for (const [option, fastModelFlag] of [
    ["model", false],
    ["fastModel", true],
  ]) {
    const paths = sandbox(`disallowed-${option}-`);
    const fixture = makeFixture(paths.home, { id: FIXTURE_ID });
    if (fastModelFlag) fixture.fastModelFlag = true;
    const { adapter, calls } = trackAdapter(fixture);

    await withEnv(isolatedEnv(paths.home, paths.cfg, paths.copilotHome), () =>
      assert.rejects(
        agentOn(adapter, { [option]: OTHER_MODEL }, async () => policy(undefined, [MODEL])),
        (error) => {
          assert.ok(error instanceof CliError);
          assert.equal(
            error.message,
            `Managed policy "${POLICY_SOURCE}" does not allow model "${OTHER_MODEL}" to be written.`,
          );
          return true;
        },
      ),
    );

    assertNoAdapterWork(calls);
    assertNoSetupWrites(paths);
  }
});

test("agentOn applies allowedModels after resolving an agent launch model", async () => {
  const deniedPaths = sandbox("disallowed-launch-model-");
  const denied = trackAdapter(makeFixture(deniedPaths.home, { id: FIXTURE_ID }));
  seedCatalogCache(deniedPaths.cfg);

  await withEnv(isolatedEnv(deniedPaths.home, deniedPaths.cfg, deniedPaths.copilotHome), () =>
    assert.rejects(
      agentOn(denied.adapter, { launchModel: `aiand/${OTHER_MODEL}` }, async () =>
        policy(undefined, [MODEL]),
      ),
      (error) => {
        assert.ok(error instanceof CliError);
        assert.equal(
          error.message,
          `Managed policy "${POLICY_SOURCE}" does not allow model "${OTHER_MODEL}" to be written.`,
        );
        return true;
      },
    ),
  );

  assert.equal(denied.calls.enable, 0);
  assertNoSetupState(deniedPaths);

  const allowedPaths = sandbox("allowed-launch-model-");
  const adapter = makeFixture(allowedPaths.home, { id: FIXTURE_ID });
  seedCatalogCache(allowedPaths.cfg);

  const result = await withEnv(
    isolatedEnv(allowedPaths.home, allowedPaths.cfg, allowedPaths.copilotHome),
    () =>
      agentOn(adapter, { launchModel: `aiand/${MODEL}` }, async () => policy(undefined, [MODEL])),
  );

  assert.equal(result.model, MODEL);
  assert.deepEqual(JSON.parse(readFileSync(fixtureFile(allowedPaths.home, FIXTURE_ID), "utf8")), {
    aiand: true,
    model: MODEL,
  });
});

test("agentOn chooses defaults and adapter catalogs only from allowedModels", async () => {
  const paths = sandbox("allowed-default-");
  const adapter = makeFixture(paths.home, { id: FIXTURE_ID });
  const enable = adapter.enable;
  let enabledInput;
  adapter.enable = async (input) => {
    enabledInput = input;
    return enable(input);
  };
  seedCatalogCache(paths.cfg);

  const result = await withEnv(isolatedEnv(paths.home, paths.cfg, paths.copilotHome), () =>
    agentOn(adapter, {}, async () => policy(undefined, [OTHER_MODEL])),
  );

  assert.equal(result.model, OTHER_MODEL);
  assert.equal(enabledInput.model, OTHER_MODEL);
  assert.deepEqual(
    enabledInput.catalog.map((model) => model.id),
    [OTHER_MODEL],
  );
  assert.deepEqual(JSON.parse(readFileSync(fixtureFile(paths.home, FIXTURE_ID), "utf8")), {
    aiand: true,
    model: OTHER_MODEL,
  });
});

test("agentOn fails closed when allowedModels leaves no served default", async () => {
  for (const allowedModels of [[], ["not-served/model"]]) {
    const paths = sandbox("no-served-default-");
    const { adapter, calls } = trackAdapter(makeFixture(paths.home, { id: FIXTURE_ID }));
    seedCatalogCache(paths.cfg);

    await withEnv(isolatedEnv(paths.home, paths.cfg, paths.copilotHome), () =>
      assert.rejects(
        agentOn(adapter, {}, async () => policy(undefined, allowedModels)),
        (error) => {
          assert.ok(error instanceof CliError);
          assert.equal(
            error.message,
            `Managed policy "${POLICY_SOURCE}" does not allow any model in the signed-in catalog.`,
          );
          return true;
        },
      ),
    );

    assert.equal(calls.enable, 0);
    assertNoSetupState(paths);
  }
});

test("agentOn rejects native under every managed model allowlist, even when native is listed", async () => {
  for (const allowedModels of [[], ["native"]]) {
    const paths = sandbox("native-managed-allowlist-");
    const { adapter, calls } = trackAdapter(makeFixture(paths.home, { id: FIXTURE_ID }));

    await withEnv(isolatedEnv(paths.home, paths.cfg, paths.copilotHome), () =>
      assert.rejects(
        agentOn(adapter, { model: "native" }, async () => policy(undefined, allowedModels)),
        (error) => {
          assert.ok(error instanceof CliError);
          assert.equal(
            error.message,
            `Managed policy "${POLICY_SOURCE}" does not allow model "native" to be written.`,
          );
          return true;
        },
      ),
    );

    assertNoAdapterWork(calls);
    assertNoSetupWrites(paths);
  }
});

test("runSync turns off denied agents before picker pruning or model reconciliation", async () => {
  for (const kind of ["picker-only", "blocked-active-model"]) {
    const id = `sync-denied-${kind}`;
    const paths = await wiredSyncFixture(id);
    const { adapter } = paths;
    const calls = { offGuard: [], disable: 0, refreshModels: 0, enable: 0 };
    adapter.offGuard = ({ force }) => {
      calls.offGuard.push(force);
    };
    const disable = adapter.disable;
    adapter.disable = async (...args) => {
      calls.disable += 1;
      return disable(...args);
    };
    adapter.refreshModels = async () => {
      calls.refreshModels += 1;
      return [];
    };
    const enable = adapter.enable;
    adapter.enable = async (...args) => {
      calls.enable += 1;
      return enable(...args);
    };
    if (kind === "picker-only") {
      adapter.inspectPicker = async () => ({
        stale: true,
        disallowedModels: [OTHER_MODEL],
      });
    } else {
      const file = fixtureFile(paths.home, id);
      const configured = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...configured, model: OTHER_MODEL }));
    }

    const result = await runFixtureSync(
      paths,
      id,
      ["--yes", "--json"],
      policy(["opencode"], kind === "blocked-active-model" ? [MODEL] : undefined),
    );

    assert.equal(result.code, 0, result.stderr);
    const [entry] = JSON.parse(result.stdout).agents;
    assert.equal(entry.agent, id);
    assert.equal(entry.action, "turned-off");
    assert.deepEqual(calls, { offGuard: [false], disable: 1, refreshModels: 0, enable: 0 });
    assert.equal(JSON.parse(readFileSync(fixtureFile(paths.home, id), "utf8")).aiand, undefined);
    assert.equal(JSON.parse(readFileSync(join(paths.cfg, "wired.json"), "utf8"))[id], undefined);
  }
});

test("runSync forwards force and reports denied-agent teardown failures", async () => {
  const guardedId = "sync-denied-off-guard";
  const guarded = await wiredSyncFixture(guardedId);
  const forces = [];
  let disables = 0;
  guarded.adapter.offGuard = ({ force }) => {
    forces.push(force);
    if (!force) throw new CliError("Fixture off guard refused teardown.");
  };
  const guardedDisable = guarded.adapter.disable;
  guarded.adapter.disable = async (...args) => {
    disables += 1;
    return guardedDisable(...args);
  };
  const denied = policy(["opencode"]);
  const guardedFile = fixtureFile(guarded.home, guardedId);
  const guardedConfig = readFileSync(guardedFile, "utf8");
  const guardedWired = readFileSync(join(guarded.cfg, "wired.json"), "utf8");

  const unforced = await runFixtureSync(guarded, guardedId, ["--json"], denied);
  assert.equal(unforced.code, 1);
  const [refused] = JSON.parse(unforced.stdout).agents;
  assert.equal(refused.action, "drifted");
  assert.match(refused.error, /Fixture off guard refused teardown/);
  assert.equal(JSON.parse(unforced.stdout).compliant, false);
  assert.equal(readFileSync(guardedFile, "utf8"), guardedConfig);
  assert.equal(readFileSync(join(guarded.cfg, "wired.json"), "utf8"), guardedWired);
  assert.equal(disables, 0);

  await withEnv(isolatedEnv(guarded.home, guarded.cfg, guarded.copilotHome), () =>
    assert.rejects(agentOff(guarded.adapter, { force: false }), /Fixture off guard refused/),
  );
  assert.deepEqual(forces, [false, false]);
  assert.equal(readFileSync(guardedFile, "utf8"), guardedConfig);

  const forced = await runFixtureSync(guarded, guardedId, ["--force", "--json"], denied);
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(JSON.parse(forced.stdout).agents[0].action, "turned-off");
  assert.deepEqual(forces, [false, false, true]);
  assert.equal(disables, 1);

  const failingId = "sync-denied-disable-failure";
  const failing = await wiredSyncFixture(failingId);
  failing.adapter.disable = async () => {
    throw new Error("denied teardown exploded");
  };
  const failingFile = fixtureFile(failing.home, failingId);
  const failingConfig = readFileSync(failingFile, "utf8");
  const failed = await runFixtureSync(failing, failingId, ["--json"], denied);
  assert.equal(failed.code, 1);
  const failedReport = JSON.parse(failed.stdout);
  assert.equal(failedReport.compliant, false);
  assert.equal(failedReport.agents[0].agent, failingId);
  assert.equal(failedReport.agents[0].action, "drifted");
  assert.equal(failedReport.agents[0].error, "denied teardown exploded");
  assert.equal(readFileSync(failingFile, "utf8"), failingConfig);

  const visible = await runFixtureSync(failing, failingId, [], denied);
  assert.equal(visible.code, 1);
  assert.match(visible.stderr, new RegExp(`\\[${failingId}\\] denied teardown exploded`));
  assert.doesNotMatch(visible.stdout, /verified/);
  assert.equal(readFileSync(failingFile, "utf8"), failingConfig);
});

test("aiand opencode on enforces allowedAgents through dist/index.js", async () => {
  const cli = windowsPolicyCli();
  const result = await runCli(["opencode", "on"], { env: cli.env });

  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.includes(POLICY_REJECTION), result.stderr);
  assert.ok(result.stderr.includes("opencode"), result.stderr);
  assert.ok(result.stderr.includes(WINDOWS_MACHINE_POLICY_KEY), result.stderr);
  assert.doesNotMatch(result.stderr, /not installed|Not logged in|Not signed in/i);
  assertNoSetupWrites(cli);
});

test("aiand opencode on --model enforces allowedModels through dist/index.js", async () => {
  const cli = windowsPolicyCli({ allowedAgents: ["opencode"], allowedModels: [MODEL] });
  const result = await runCli(["opencode", "on", "--model", OTHER_MODEL], { env: cli.env });

  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.ok(
    result.stderr.includes(
      `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" does not allow model "${OTHER_MODEL}" to be written.`,
    ),
    result.stderr,
  );
  assert.ok(result.stderr.includes(OTHER_MODEL), result.stderr);
  assert.ok(result.stderr.includes(WINDOWS_MACHINE_POLICY_KEY), result.stderr);
  assert.doesNotMatch(result.stderr, /not installed|not logged in|not signed in/i);
  assertNoSetupWrites(cli);
});

test("aiand init opencode --json reports a managed-policy rejection", async () => {
  const cli = windowsPolicyCli();
  const result = await runCli(["init", "opencode", "--json"], { env: cli.env });

  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stderr, "");
  const [row] = JSON.parse(result.stdout).agents;
  assert.equal(row.agent, "opencode");
  assert.equal(row.failed, true);
  assert.equal(row.note, POLICY_REJECTION);
  assert.equal(row.exit_code, 1);
  assertNoSetupWrites(cli);
});

test("aiand opencode off and status remain available under an agent allowlist", async () => {
  const cli = windowsPolicyCli();
  const denied = await runCli(["opencode", "on"], { env: cli.env });
  assert.equal(denied.code, 1, denied.stderr);
  assert.ok(denied.stderr.includes(POLICY_REJECTION), denied.stderr);

  const off = await runCli(["opencode", "off"], { env: cli.env });
  assert.equal(off.code, 0, off.stderr);
  assert.match(off.stdout, /Already your own config — nothing to turn off\./);

  const agentStatus = await runCli(["opencode", "status", "--json"], { env: cli.env });
  assert.equal(agentStatus.code, 0, agentStatus.stderr);
  const agentRow = JSON.parse(agentStatus.stdout);
  assert.equal(agentRow.agent, "opencode");
  assert.equal(agentRow.state, "off");

  const status = await runCli(["status", "--local", "--json"], { env: cli.env });
  assert.equal(status.code, 0, status.stderr);
  const report = JSON.parse(status.stdout);
  assert.equal(report.auth.signed_in, true);
  assert.equal(report.agents.find((agent) => agent.agent === "opencode").state, "off");
  assert.equal(report.locks.allowedAgents, WINDOWS_MACHINE_POLICY_KEY);
  assertNoSetupWrites(cli);
});

test("aiand run-agent enforces allowedAgents through dist/index.js", async () => {
  const cli = windowsPolicyCli();
  const result = await runCli(["run-agent", "opencode", "--", "--version"], { env: cli.env });

  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.includes(POLICY_REJECTION), result.stderr);
  assert.ok(result.stderr.includes(WINDOWS_MACHINE_POLICY_KEY), result.stderr);
  assert.doesNotMatch(result.stderr, /not installed|Not logged in|Not signed in/i);
  assertNoSetupWrites(cli);
});

test("aiand run-agent --model enforces allowedModels through dist/index.js", async () => {
  const cli = windowsPolicyCli({ allowedAgents: ["opencode"], allowedModels: [MODEL] });
  const result = await runCli(
    ["run-agent", "opencode", "--model", OTHER_MODEL, "--", "--version"],
    { env: cli.env },
  );

  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.ok(
    result.stderr.includes(
      `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" does not allow model "${OTHER_MODEL}" to be written.`,
    ),
    result.stderr,
  );
  assert.doesNotMatch(result.stderr, /not installed|not logged in|not signed in/i);
  assertNoSetupWrites(cli);
});

test("aiand opencode on and run-agent reject native under allowedModels through dist/index.js", async () => {
  for (const allowedModels of [[], ["native"]]) {
    for (const args of [
      ["opencode", "on", "--model", "native"],
      ["run-agent", "opencode", "--model", "native", "--", "--version"],
    ]) {
      const cli = windowsPolicyCli({ allowedAgents: ["opencode"], allowedModels });
      const result = await runCli(args, { env: cli.env });

      assert.equal(result.code, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.ok(
        result.stderr.includes(
          `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" does not allow model "native" to be written.`,
        ),
        result.stderr,
      );
      assert.doesNotMatch(result.stderr, /not installed|not logged in|not signed in/i);
      assertNoSetupWrites(cli);
    }
  }
});

test("run-agent rejects disallowed passthrough --model, --fast-model, and empty allowedModels", async () => {
  const paths = sandbox("run-agent-policy-");
  const adapter = makeFixture(paths.home, { id: "run-agent-policy-fixture" });
  adapter.fastModelFlag = true;
  adapter.launchModelFlags = ["--model"];
  adapter.allowUnpinnedModel = true;
  let sessionLaunchCalls = 0;
  adapter.sessionLaunch = async (input) => {
    sessionLaunchCalls += 1;
    return {
      env: {},
      args: [input.model ?? ""],
      cleanup: async () => {},
    };
  };
  registerAgent(adapter);
  seedCatalogCache(paths.cfg);

  await withEnv(isolatedEnv(paths.home, paths.cfg, paths.copilotHome), async () => {
    await assert.rejects(
      runAgentCommand(
        ["run-agent-policy-fixture", "--fast-model", OTHER_MODEL, "--", "--version"],
        async () => policy(undefined, [MODEL]),
      ),
      (error) =>
        error instanceof CliError &&
        error.message ===
          `Managed policy "${POLICY_SOURCE}" does not allow model "${OTHER_MODEL}" to be written.`,
    );

    await assert.rejects(
      runAgentCommand(["run-agent-policy-fixture", "--", "--model", OTHER_MODEL], async () =>
        policy(undefined, [MODEL]),
      ),
      (error) =>
        error instanceof CliError &&
        error.message ===
          `Managed policy "${POLICY_SOURCE}" does not allow model "${OTHER_MODEL}" to be written.`,
    );

    await assert.rejects(
      runAgentCommand(["run-agent-policy-fixture", "--", "--version"], async () =>
        policy(undefined, ["nonexistent/model"]),
      ),
      (error) =>
        error instanceof CliError &&
        error.message ===
          `Managed policy "${POLICY_SOURCE}" does not allow any model in the signed-in catalog.`,
    );
    assert.equal(sessionLaunchCalls, 0);

    for (const allowedModels of [[], ["native"]]) {
      for (const args of [
        ["run-agent-policy-fixture", "--model", "native", "--", "--version"],
        ["run-agent-policy-fixture", "--", "--model", "native"],
      ]) {
        await assert.rejects(
          runAgentCommand(args, async () => policy(undefined, allowedModels)),
          (error) =>
            error instanceof CliError &&
            error.message ===
              `Managed policy "${POLICY_SOURCE}" does not allow model "native" to be written.`,
        );
        assert.equal(sessionLaunchCalls, 0);
      }
    }
  });
});
