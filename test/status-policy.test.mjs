import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { CliError } from "../dist/cli/errors.js";
import { run } from "../dist/commands/status.js";
import {
  CLOSED_URL,
  captureStdio,
  FAKE_API_KEY,
  withEnv,
  withFetch,
  withTestEnv,
} from "./helpers.mjs";

withTestEnv("aiand-status-policy-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "config");
  process.env.COPILOT_HOME = join(dir, "copilot-home");
  process.env.AIAND_API_KEY = FAKE_API_KEY;
  process.env.AIAND_BASE_URL = CLOSED_URL;
  process.env.AIAND_AUTH_URL = CLOSED_URL;
  process.env.AIAND_ALLOW_KEY_TO = CLOSED_URL;
  process.env.NO_COLOR = "1";
});

const locks = {
  baseUrl: "/etc/aiand/policy.json",
  allowedModels: "/Library/Managed Preferences/com.aiand.cli.plist",
  allowedAgents: "HKCU\\Software\\Policies\\aiand\\cli",
  telemetry: "HKLM\\Software\\Policies\\aiand\\cli",
  selfUpdate: "/etc/aiand/policy.json",
};

const policy = {
  settings: {
    baseUrl: CLOSED_URL,
    allowedModels: ["model-a"],
    allowedAgents: ["opencode"],
    telemetry: false,
    selfUpdate: false,
  },
  sources: locks,
};

const noPolicy = async () => ({ settings: {}, sources: {} });
const lockedPolicy = async () => policy;

async function runStatus(argv, readPolicy) {
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  const captured = captureStdio();
  try {
    await run(argv, readPolicy);
    return {
      code: process.exitCode ?? 0,
      stdout: captured.log.out.join(""),
      stderr: captured.log.err.join(""),
    };
  } finally {
    captured.restore();
    process.exitCode = previousExitCode;
  }
}

function assertLockSection(stdout) {
  const section = stdout.indexOf("Managed policy");
  const agents = stdout.indexOf("AGENT");
  assert.ok(section >= 0, `Managed policy section missing from:\n${stdout}`);
  assert.ok(agents > section, `the agent table must follow the locks:\n${stdout}`);
  assert.match(stdout, /^SETTING\s+LOCKED BY$/m);
  for (const [setting, source] of Object.entries(locks)) {
    assert.ok(stdout.includes(setting), `${setting} is missing from the lock table`);
    assert.ok(stdout.includes(source), `${source} is missing from the lock table`);
  }
}

test("status --json includes every managed-policy lock and its source", async () => {
  const result = await runStatus(["--json", "--local"], lockedPolicy);
  assert.equal(result.code, 0, result.stderr);

  const report = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(report), ["version", "auth", "agents", "locks"]);
  assert.equal(report.version, 1);
  assert.deepEqual(Object.keys(report.auth).sort(), [
    "email",
    "key",
    "org",
    "profile",
    "reachable",
    "reason",
    "signed_in",
    "source",
    "storage",
    "storage_notice",
    "storage_tier",
  ]);
  assert.equal(report.auth.signed_in, true);
  assert.equal(report.auth.reachable, true);
  assert.ok(Array.isArray(report.agents));
  assert.ok(report.agents.length > 0);
  for (const agent of report.agents) {
    assert.equal(agent.version, 1);
    assert.equal(typeof agent.agent, "string");
    assert.equal(typeof agent.installed, "boolean");
    assert.ok(["on", "off", "changed", "unknown"].includes(agent.state));
  }
  assert.deepEqual(report.locks, locks);
});

test("status prose lists managed-policy locks before agents", async () => {
  const signedIn = await runStatus(["--local"], lockedPolicy);
  assert.equal(signedIn.code, 0, signedIn.stderr);
  assert.match(signedIn.stdout, /profile\s+default/);
  assertLockSection(signedIn.stdout);
  assert.ok(signedIn.stdout.indexOf("profile") < signedIn.stdout.indexOf("Managed policy"));

  const signedOut = await withEnv({ AIAND_API_KEY: undefined }, () =>
    runStatus(["--local"], lockedPolicy),
  );
  assert.equal(signedOut.code, 1, signedOut.stderr);
  assert.match(signedOut.stdout, /Not signed in/);
  assertLockSection(signedOut.stdout);
  assert.ok(signedOut.stdout.indexOf("Not signed in") < signedOut.stdout.indexOf("Managed policy"));
});

test("status shows managed-policy locks when the gateway is unreachable", async () => {
  const result = await runStatus([], lockedPolicy);

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Gateway unreachable/);
  assert.match(result.stderr, /Check your network and retry/);
  assertLockSection(result.stdout);
  assert.ok(result.stdout.indexOf("Gateway unreachable") < result.stdout.indexOf("Managed policy"));
});

test("status omits the managed-policy section when there are no locks", async () => {
  const prose = await runStatus(["--local"], noPolicy);
  assert.equal(prose.code, 0, prose.stderr);
  assert.doesNotMatch(prose.stdout, /Managed policy/);
  assert.match(prose.stdout, /AGENT\s+STATE/);

  const machine = await runStatus(["--json", "--local"], noPolicy);
  assert.equal(machine.code, 0, machine.stderr);
  assert.deepEqual(JSON.parse(machine.stdout).locks, {});
});

test("status fails closed before status probes when managed policy cannot be read", async () => {
  const failure = new CliError("Managed policy could not be read.");
  const readPolicy = async () => {
    throw failure;
  };
  let fetches = 0;
  const captured = captureStdio();
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await withFetch(
      async () => {
        fetches += 1;
        throw new Error("status must not probe the gateway");
      },
      () =>
        assert.rejects(run(["--json"], readPolicy), (error) => {
          assert.equal(error, failure);
          return true;
        }),
    );
  } finally {
    captured.restore();
    process.exitCode = previousExitCode;
  }

  assert.equal(captured.log.out.join(""), "");
  assert.equal(fetches, 0);
});
