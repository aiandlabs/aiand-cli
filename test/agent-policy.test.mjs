import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { registerAgent } from "../dist/agents/registry.js";
import { agentOn } from "../dist/agents/setup.js";
import { CliError } from "../dist/cli/errors.js";
import {
  CLOSED_URL,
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

function policy(allowedAgents) {
  return {
    settings: allowedAgents === undefined ? {} : { allowedAgents },
    sources: allowedAgents === undefined ? {} : { allowedAgents: POLICY_SOURCE },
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

function windowsPolicyCli() {
  const paths = sandbox("windows-policy-");
  const sysroot = join(paths.root, "sysroot");
  const machineOutput = `\r\n${WINDOWS_MACHINE_POLICY_KEY}\r\n    allowedAgents    REG_MULTI_SZ    codex\r\n`;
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
