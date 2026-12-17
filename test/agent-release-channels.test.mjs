import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { COPILOT_VERSION } from "../dist/agents/copilot/adapter.js";
import { JOUZU_VERSION } from "../dist/agents/jouzu/adapter.js";
import { PI_VERSION } from "../dist/agents/pi/adapter.js";
import { resolveAgentRelease } from "../scripts/agent-release-channels.mjs";
import { harnessEnv, hermeticPath, plantStub } from "./helpers.mjs";

const AGENTS = [
  {
    agent: "pi",
    packageName: "@earendil-works/pi-coding-agent",
    stable: PI_VERSION,
    latest: "0.88.1",
    nextTag: "next",
    next: "0.89.0-next.2",
  },
  {
    agent: "jouzu",
    packageName: "jouzu",
    stable: JOUZU_VERSION,
    latest: "0.2.6",
    nextTag: "next",
    next: "0.3.0-next.1",
  },
  {
    agent: "copilot",
    packageName: "@github/copilot",
    stable: COPILOT_VERSION,
    latest: "1.0.90",
    nextTag: "prerelease",
    next: "1.0.125-0",
  },
];

const COMMAND = fileURLToPath(new URL("../scripts/agent-release-channels.mjs", import.meta.url));

function runCommand(t, agent, channel, { mode = "available", version, stubNpm = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "aiand-agent-release-channels-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const userProfile = join(root, "user-profile");
  const aiandHome = join(root, "aiand-home");
  const config = join(root, "config");
  const cache = join(root, "npm-cache");
  for (const directory of [home, userProfile, aiandHome, config, cache]) {
    mkdirSync(directory, { recursive: true });
  }
  const argsPath = join(root, "npm-args");
  if (stubNpm) {
    plantStub(
      bin,
      "npm",
      `printf '%s\\n' "$@" > "$AIAND_TEST_NPM_ARGS"
if [ "$AIAND_TEST_NPM_MODE" = "failure" ]; then
  printf '%s\\n' "npm error simulated registry failure" >&2
  exit 2
fi
if [ "$AIAND_TEST_NPM_MODE" = "missing-next" ]; then
  printf '%s\\n' "npm error code E404" >&2
  printf '%s\\n' "npm error 404 No match found for dist-tag" >&2
  exit 1
fi
case "$2" in
  "@earendil-works/pi-coding-agent@latest") printf '%s\\n' "0.88.1" ;;
  "jouzu@latest") printf '%s\\n' "0.2.6" ;;
  "@github/copilot@latest") printf '%s\\n' "1.0.90" ;;
  "@github/copilot@prerelease") printf '%s\\n' "1.0.125-0" ;;
  *) printf '%s\\n' "unexpected npm arguments: $*" >&2; exit 9 ;;
esac`,
    );
  }
  // The allow-list keeps host credentials, profiles and npm settings out. Native
  // Windows Node and cmd.exe still need the host's real SystemRoot to start.
  const env = {
    ...harnessEnv(),
    HOME: home,
    USERPROFILE: userProfile,
    AIAND_HOME: aiandHome,
    AIAND_CONFIG_DIR: config,
    npm_config_cache: cache,
    npm_config_registry: "http://127.0.0.1:9/",
    npm_config_offline: "true",
    PATH: hermeticPath(bin),
    AIAND_TEST_NPM_ARGS: argsPath,
    AIAND_TEST_NPM_MODE: mode,
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  assert.equal(env.AIAND_API_KEY, undefined);
  assert.equal(env.AIAND_PROFILE, undefined);
  if (process.platform === "win32") {
    assert.ok(env.SystemRoot);
    assert.equal(env.SystemRoot, process.env.SystemRoot);
  }
  const result = spawnSync(process.execPath, [COMMAND, agent, channel], {
    encoding: "utf8",
    env,
  });
  assert.equal(result.error, undefined);
  const npmArgs = existsSync(argsPath) ? readFileSync(argsPath, "utf8").trim().split("\n") : null;
  if (version !== undefined) assert.equal(result.stdout, `${version}\n`);
  return { result, npmArgs };
}

test("resolves stable from each adapter pin without consulting npm", () => {
  const calls = [];
  const npmView = (...args) => {
    calls.push(args);
    return "9.9.9";
  };

  for (const { agent, packageName, stable } of AGENTS) {
    assert.deepEqual(resolveAgentRelease(agent, "stable", npmView), {
      agent,
      packageName,
      channel: "stable",
      version: stable,
    });
  }
  assert.deepEqual(calls, []);
});

test("resolves latest and next from the selected package dist-tags", () => {
  const calls = [];
  for (const { agent, packageName, latest, next } of AGENTS) {
    for (const [channel, version] of [
      ["latest", latest],
      ["next", next],
    ]) {
      const result = resolveAgentRelease(agent, channel, (requestedPackage, tag) => {
        calls.push([requestedPackage, tag]);
        return `  ${channel === "latest" ? latest : next}\n`;
      });
      assert.deepEqual(result, { agent, packageName, channel, version });
    }
  }
  assert.deepEqual(
    calls,
    AGENTS.flatMap(({ packageName, nextTag }) => [
      [packageName, "latest"],
      [packageName, nextTag],
    ]),
  );
});

test("returns null only when next is unavailable", () => {
  for (const { agent } of AGENTS) {
    assert.equal(
      resolveAgentRelease(agent, "next", () => null),
      null,
    );
    assert.throws(() => resolveAgentRelease(agent, "latest", () => null), /latest.*unavailable/i);

    for (const channel of ["latest", "next"]) {
      for (const malformed of ["", "v1.2.3", "1.2", "1.2.3 2.0.0", "1.2.3\n2.0.0"]) {
        assert.throws(
          () => resolveAgentRelease(agent, channel, () => malformed),
          /exact semantic version/i,
        );
      }
      assert.throws(
        () =>
          resolveAgentRelease(agent, channel, () => {
            throw Object.assign(new Error("registry unavailable"), { code: "ECONNREFUSED" });
          }),
        /registry unavailable/,
      );
    }
  }
});

test("rejects unknown agents and channels without consulting npm", () => {
  const npmView = () => {
    throw new Error("npm must not be called");
  };
  for (const agent of ["claude", "constructor", "toString"]) {
    assert.throws(() => resolveAgentRelease(agent, "latest", npmView), /unknown agent/i);
  }
  assert.throws(() => resolveAgentRelease("pi", "beta", npmView), /unknown channel/i);
});

test("the command prints the resolved version without host or network access", (t) => {
  for (const { agent, packageName, latest } of AGENTS) {
    const { result, npmArgs } = runCommand(t, agent, "latest", { version: latest });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(npmArgs, ["view", `${packageName}@latest`, "version"]);
  }

  const unavailable = runCommand(t, "jouzu", "next", { mode: "missing-next" });
  assert.equal(unavailable.result.status, 0, unavailable.result.stderr);
  assert.equal(unavailable.result.stdout, "");
  assert.equal(unavailable.result.stderr, "");
  assert.deepEqual(unavailable.npmArgs, ["view", "jouzu@next", "version"]);

  const copilotPrerelease = runCommand(t, "copilot", "next", { version: "1.0.125-0" });
  assert.equal(copilotPrerelease.result.status, 0, copilotPrerelease.result.stderr);
  assert.equal(copilotPrerelease.result.stderr, "");
  assert.deepEqual(copilotPrerelease.npmArgs, ["view", "@github/copilot@prerelease", "version"]);

  const copilotUnavailable = runCommand(t, "copilot", "next", { mode: "missing-next" });
  assert.equal(copilotUnavailable.result.status, 0, copilotUnavailable.result.stderr);
  assert.equal(copilotUnavailable.result.stdout, "");
  assert.equal(copilotUnavailable.result.stderr, "");
  assert.deepEqual(copilotUnavailable.npmArgs, ["view", "@github/copilot@prerelease", "version"]);

  const failure = runCommand(t, "pi", "latest", { mode: "failure" });
  assert.notEqual(failure.result.status, 0);
  assert.equal(failure.result.stdout, "");
  assert.match(failure.result.stderr, /simulated registry failure/i);
  assert.deepEqual(failure.npmArgs, ["view", "@earendil-works/pi-coding-agent@latest", "version"]);
});

test("the command fails when npm cannot be resolved", (t) => {
  const { result, npmArgs } = runCommand(t, "pi", "latest", { stubNpm: false });
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /agent-release-channels:/);
  assert.match(result.stderr, /npm/);
  assert.match(result.stderr, /ENOENT/);
  assert.equal(npmArgs, null);
});

test("the Copilot command resolves stable from the adapter pin without invoking npm", (t) => {
  const { result, npmArgs } = runCommand(t, "copilot", "stable", { version: COPILOT_VERSION });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(npmArgs, null);
});
