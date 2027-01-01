import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { inspectBinaryPin, probeBinaryVersion } from "../dist/agents/detect.js";
import { ompAdapter } from "../dist/agents/omp/adapter.js";
import { OMP_VERSION, ompPinnedAssetSha256 } from "../dist/agents/omp/install.js";
import {
  CLOSED_URL,
  cliEnv,
  FAKE_API_KEY,
  hermeticPath,
  runCli,
  symlinkOrSkip,
  withTestEnv,
} from "./helpers.mjs";

const WINDOWS = process.platform === "win32";
const PIN_FIELDS = [
  "pinnedVersion",
  "observedVersion",
  "versionMatchesPin",
  "pinnedSha256",
  "observedSha256",
  "sha256MatchesPin",
];
const NULL_PIN = {
  pinnedVersion: null,
  observedVersion: null,
  versionMatchesPin: null,
  pinnedSha256: null,
  observedSha256: null,
  sha256MatchesPin: null,
};

const box = withTestEnv("aiand-agent-binary-pin-", (dir) => {
  process.env.AIAND_HOME = join(dir, "test-home");
  process.env.AIAND_CONFIG_DIR = join(dir, "test-config");
  process.env.AIAND_API_KEY = FAKE_API_KEY;
  process.env.AIAND_ALLOW_KEY_TO = CLOSED_URL;
  process.env.AIAND_AUTH_URL = CLOSED_URL;
  process.env.AIAND_BASE_URL = CLOSED_URL;
});

function fixtureDir(label) {
  return mkdtempSync(join(box.dir, `${label}-`));
}

function digest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** A local executable whose logic is a Node fixture, with no network or credential access. */
function plantExecutable(
  dir,
  name,
  { output = "", errorOutput = "", exitCode = 0, delayMs = 0, marker } = {},
) {
  mkdirSync(dir, { recursive: true });
  const logic = join(dir, `${name}.mjs`);
  const executable = join(dir, WINDOWS ? `${name}.cmd` : name);
  writeFileSync(
    logic,
    `import { writeFileSync } from "node:fs";\n` +
      `const marker = ${JSON.stringify(marker ?? null)};\n` +
      `if (marker !== null && process.argv.slice(2).includes("--version")) writeFileSync(marker, "probed\\n");\n` +
      (delayMs > 0
        ? `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${delayMs});\n`
        : "") +
      `if (${JSON.stringify(output)}.length > 0) process.stdout.write(${JSON.stringify(output)});\n` +
      `if (${JSON.stringify(errorOutput)}.length > 0) process.stderr.write(${JSON.stringify(errorOutput)});\n` +
      `process.exitCode = ${exitCode};\n`,
  );
  if (WINDOWS && delayMs === 0) {
    // Do not spend the two-second probe budget starting another Node process on
    // a loaded Windows runner. TYPE keeps even control-containing output local
    // and byte-for-byte; the delayed cases below still exercise real timeouts.
    const stdoutPath = join(dir, `${name}.stdout`);
    const stderrPath = join(dir, `${name}.stderr`);
    writeFileSync(stdoutPath, output);
    writeFileSync(stderrPath, errorOutput);
    const markerLine =
      marker === undefined || marker === null
        ? ""
        : `if "%~1"=="--version" (echo probed) >"${marker}"\r\n`;
    writeFileSync(
      executable,
      `@echo off\r\n${markerLine}type "${stdoutPath}"\r\ntype "${stderrPath}" 1>&2\r\nexit /b ${exitCode}\r\n`,
    );
  } else if (WINDOWS) {
    writeFileSync(
      executable,
      `@echo off\r\n"${process.execPath}" "${logic}" %*\r\nexit /b %ERRORLEVEL%\r\n`,
    );
  } else {
    writeFileSync(
      executable,
      `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(logic)} "$@"\n`,
    );
  }
  if (!WINDOWS) chmodSync(executable, 0o755);
  return executable;
}

function selectedPinFields(row) {
  return Object.fromEntries(PIN_FIELDS.map((field) => [field, row[field]]));
}

function isolatedEnv(root, path, networkLog = join(root, "blocked-network.log")) {
  const home = join(root, "home");
  return cliEnv({
    HOME: home,
    USERPROFILE: home,
    AIAND_HOME: join(root, "aiand-home"),
    AIAND_CONFIG_DIR: join(root, "aiand-config"),
    AIAND_PROFILE: undefined,
    AIAND_API_KEY: FAKE_API_KEY,
    AIAND_ALLOW_KEY_TO: CLOSED_URL,
    AIAND_AUTH_URL: CLOSED_URL,
    AIAND_BASE_URL: CLOSED_URL,
    AIAND_TEST_ALLOW_NETWORK: undefined,
    AIAND_TEST_NET_LOG: networkLog,
    COPILOT_HOME: join(root, "copilot-home"),
    PI_CODING_AGENT_DIR: join(root, "omp-agent"),
    PI_CODING_AGENT_SESSION_DIR: undefined,
    PI_CONFIG_DIR: undefined,
    XDG_DATA_HOME: undefined,
    PATH: path,
    NO_COLOR: "1",
  });
}

function plantFirstAndLater(root, firstVersion) {
  const firstBin = join(root, "first-bin");
  const laterBin = join(root, "later-bin");
  const marker = join(root, "later-was-probed");
  const first = plantExecutable(firstBin, "omp", { output: `Oh My Pi ${firstVersion}\n` });
  plantExecutable(laterBin, "omp", { output: `Oh My Pi ${OMP_VERSION}\n`, marker });
  const path = hermeticPath(firstBin, laterBin, "/usr/bin", "/bin");
  return { first, laterBin, marker, path };
}

// #384
test("probeBinaryVersion parses successful versions and fails open for malformed, failed, and timed-out probes", () => {
  assert.equal(ompAdapter.pinnedVersion, OMP_VERSION);
  assert.equal(ompAdapter.pinnedSha256, ompPinnedAssetSha256);
  const root = fixtureDir("probe");
  const cases = [
    ["matching", `Oh My Pi ${OMP_VERSION}\n`, OMP_VERSION],
    ["newer", "Oh My Pi 99.2.3\n", "99.2.3"],
    ["older", "Oh My Pi 0.2.3\n", "0.2.3"],
    ["prerelease", "Oh My Pi 18.4.4-beta.2\n", "18.4.4-beta.2"],
    ["unrecognized", "Oh My Pi development build\r\n", null],
    ["control-containing", "\u001b[31mnot-a-version\u0007\r\n", null],
    ["nonzero exit", "Oh My Pi 18.4.4\n", null, 23],
  ];
  for (const [name, output, expected, exitCode = 0] of cases) {
    const executable = plantExecutable(join(root, name.replaceAll(" ", "-")), "omp", {
      output,
      exitCode,
    });
    assert.equal(probeBinaryVersion(executable), expected, name);
  }

  const timedOut = plantExecutable(join(root, "timeout"), "omp", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
    delayMs: 1_000,
  });
  assert.equal(probeBinaryVersion(timedOut, { timeoutMs: 75 }), null);
  assert.equal(probeBinaryVersion(join(root, "does-not-exist")), null);
});

// #384
test("inspectBinaryPin reports matching and drifted version and SHA-256 fixtures through a symlink", (t) => {
  const root = fixtureDir("symlink");
  const target = plantExecutable(join(root, "target"), "omp-target", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
  });
  const other = plantExecutable(join(root, "other"), "omp-other", {
    output: "Oh My Pi 0.0.1\n",
  });
  mkdirSync(join(root, "selected"));
  const link = join(root, "selected", WINDOWS ? "omp.cmd" : "omp");
  if (!symlinkOrSkip(t, target, link, "file")) return;
  const targetDigest = digest(target);
  const otherDigest = digest(other);
  assert.notEqual(targetDigest, otherDigest);
  const detected = { installed: true, path: link };

  assert.deepEqual(
    inspectBinaryPin({ pinnedVersion: OMP_VERSION, pinnedSha256: () => targetDigest }, detected),
    {
      pinnedVersion: OMP_VERSION,
      observedVersion: OMP_VERSION,
      versionMatchesPin: true,
      pinnedSha256: targetDigest,
      observedSha256: targetDigest,
      sha256MatchesPin: true,
    },
  );
  const versionDrift = inspectBinaryPin(
    { pinnedVersion: "0.0.1", pinnedSha256: () => targetDigest },
    detected,
  );
  assert.equal(versionDrift.observedVersion, OMP_VERSION);
  assert.equal(versionDrift.versionMatchesPin, false);
  assert.equal(versionDrift.observedSha256, targetDigest);
  assert.equal(versionDrift.sha256MatchesPin, true);

  const digestDrift = inspectBinaryPin(
    { pinnedVersion: OMP_VERSION, pinnedSha256: () => otherDigest },
    detected,
  );
  assert.equal(digestDrift.observedVersion, OMP_VERSION);
  assert.equal(digestDrift.versionMatchesPin, true);
  assert.equal(digestDrift.observedSha256, targetDigest);
  assert.notEqual(digestDrift.observedSha256, otherDigest);
  assert.equal(digestDrift.sha256MatchesPin, false);

  const shaOnly = inspectBinaryPin({ pinnedSha256: () => targetDigest }, detected);
  assert.deepEqual(shaOnly, {
    pinnedVersion: null,
    observedVersion: null,
    versionMatchesPin: null,
    pinnedSha256: targetDigest,
    observedSha256: targetDigest,
    sha256MatchesPin: true,
  });
});

// #384
test("inspectBinaryPin distinguishes missing pins and unknown observations without probing", () => {
  const root = fixtureDir("unknown");
  const marker = join(root, "unpinned-was-probed");
  const unprobed = plantExecutable(join(root, "unpinned"), "omp", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
    marker,
  });
  assert.deepEqual(inspectBinaryPin({}, { installed: true, path: unprobed }), NULL_PIN);
  assert.equal(existsSync(marker), false, "an unpinned adapter did not spawn --version");

  const fixture = plantExecutable(join(root, "failed"), "omp", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
    exitCode: 9,
  });
  const fixtureDigest = digest(fixture);
  const adapter = { pinnedVersion: OMP_VERSION, pinnedSha256: () => fixtureDigest };
  assert.deepEqual(inspectBinaryPin(adapter, { installed: false, path: null }), {
    pinnedVersion: OMP_VERSION,
    observedVersion: null,
    versionMatchesPin: null,
    pinnedSha256: fixtureDigest,
    observedSha256: null,
    sha256MatchesPin: null,
  });
  assert.deepEqual(inspectBinaryPin(adapter, { installed: true, path: fixture }), {
    pinnedVersion: OMP_VERSION,
    observedVersion: null,
    versionMatchesPin: null,
    pinnedSha256: fixtureDigest,
    observedSha256: fixtureDigest,
    sha256MatchesPin: true,
  });

  const timedOut = plantExecutable(join(root, "timed-out"), "omp", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
    delayMs: 2_500,
  });
  const timedOutDigest = digest(timedOut);
  const timedOutResult = inspectBinaryPin(
    { pinnedVersion: OMP_VERSION, pinnedSha256: () => timedOutDigest },
    { installed: true, path: timedOut },
  );
  assert.equal(timedOutResult.observedVersion, null);
  assert.equal(timedOutResult.versionMatchesPin, null);
  assert.equal(timedOutResult.observedSha256, timedOutDigest);
  assert.equal(timedOutResult.sha256MatchesPin, true);

  const unreadable = join(root, "not-a-file");
  mkdirSync(unreadable);
  const unreadableResult = inspectBinaryPin(
    { pinnedVersion: OMP_VERSION, pinnedSha256: () => "0".repeat(64) },
    { installed: true, path: unreadable },
  );
  assert.equal(unreadableResult.observedVersion, null);
  assert.equal(unreadableResult.versionMatchesPin, null);
  assert.equal(unreadableResult.observedSha256, null);
  assert.equal(unreadableResult.sha256MatchesPin, null);
});

// #384
test("aiand omp status --json inspects only the first PATH executable through dist/index.js", async (t) => {
  const pinnedSha256 = ompPinnedAssetSha256() ?? null;
  assert.equal(typeof pinnedSha256, "string");
  const driftRoot = fixtureDir("omp-status-drift");
  const drift = plantFirstAndLater(driftRoot, "0.0.1");
  const driftResult = await runCli(["omp", "status", "--json"], {
    env: isolatedEnv(driftRoot, drift.path),
    cwd: driftRoot,
  });
  assert.equal(driftResult.code, 0, driftResult.stderr);
  assert.deepEqual(JSON.parse(driftResult.stdout), {
    version: 1,
    agent: "omp",
    installed: true,
    binary: drift.first,
    state: "off",
    model: null,
    pinnedVersion: OMP_VERSION,
    observedVersion: "0.0.1",
    versionMatchesPin: false,
    pinnedSha256,
    observedSha256: digest(drift.first),
    sha256MatchesPin: false,
  });
  assert.equal(existsSync(drift.marker), false, "the later pinned-output candidate was not probed");

  const matchingRoot = fixtureDir("omp-status-matching");
  const target = plantExecutable(join(matchingRoot, "target"), "omp-target", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
  });
  const firstBin = join(matchingRoot, "first-bin");
  mkdirSync(firstBin);
  const link = join(firstBin, WINDOWS ? "omp.cmd" : "omp");
  if (!symlinkOrSkip(t, target, link, "file")) return;
  const laterBin = join(matchingRoot, "later-bin");
  const marker = join(matchingRoot, "later-was-probed");
  plantExecutable(laterBin, "omp", { output: `Oh My Pi ${OMP_VERSION}\n`, marker });
  const path = hermeticPath(firstBin, laterBin, "/usr/bin", "/bin");
  const targetDigest = digest(target);
  assert.notEqual(targetDigest, pinnedSha256);
  const matchingResult = await runCli(["omp", "status", "--json"], {
    env: isolatedEnv(matchingRoot, path),
    cwd: matchingRoot,
  });
  assert.equal(matchingResult.code, 0, matchingResult.stderr);
  const matching = JSON.parse(matchingResult.stdout);
  assert.equal(matching.binary, link);
  assert.equal(matching.observedVersion, OMP_VERSION);
  assert.equal(matching.versionMatchesPin, true);
  assert.equal(matching.pinnedVersion, OMP_VERSION);
  assert.equal(matching.pinnedSha256, pinnedSha256);
  assert.equal(matching.observedSha256, targetDigest);
  assert.equal(
    matching.sha256MatchesPin,
    false,
    "the local fixture digest is compared independently",
  );
  assert.equal(existsSync(marker), false, "the later candidate was not probed through the symlink");
});

// #384
test("aiand status --json --local carries the Oh My Pi binary-pin result without writes or egress", async () => {
  const root = fixtureDir("all-status");
  const { first, marker, path } = plantFirstAndLater(root, "0.0.1");
  const pinnedSha256 = ompPinnedAssetSha256() ?? null;
  const networkLog = join(root, "blocked-network.log");
  const env = isolatedEnv(root, path, networkLog);
  const firstRun = await runCli(["status", "--json", "--local"], { env, cwd: root });
  assert.equal(firstRun.code, 0, firstRun.stderr);
  const firstBody = JSON.parse(firstRun.stdout);
  const omp = firstBody.agents.find((row) => row.agent === "omp");
  assert.ok(omp);
  assert.deepEqual(selectedPinFields(omp), {
    pinnedVersion: OMP_VERSION,
    observedVersion: "0.0.1",
    versionMatchesPin: false,
    pinnedSha256,
    observedSha256: digest(first),
    sha256MatchesPin: false,
  });
  assert.deepEqual(
    {
      version: omp.version,
      agent: omp.agent,
      installed: omp.installed,
      binary: omp.binary,
      state: omp.state,
      model: omp.model,
    },
    { version: 1, agent: "omp", installed: true, binary: first, state: "off", model: null },
  );
  const unpinned = firstBody.agents.find((row) => row.agent === "opencode");
  assert.ok(unpinned);
  assert.deepEqual(
    {
      version: unpinned.version,
      agent: unpinned.agent,
      installed: unpinned.installed,
      binary: unpinned.binary,
      state: unpinned.state,
      model: unpinned.model,
      pinnedVersion: unpinned.pinnedVersion,
      versionMatchesPin: unpinned.versionMatchesPin,
    },
    {
      version: 1,
      agent: "opencode",
      installed: false,
      binary: null,
      state: "off",
      model: null,
      pinnedVersion: null,
      versionMatchesPin: null,
    },
  );
  assert.equal(existsSync(marker), false, "the second candidate was not probed");
  assert.equal(existsSync(networkLog), false, "no non-loopback request was attempted");
  assert.equal(
    existsSync(join(root, "omp-agent")),
    false,
    "status created no Oh My Pi configuration",
  );
  assert.equal(
    existsSync(join(root, "aiand-config", "snapshots")),
    false,
    "status wrote no agent state",
  );

  const quietRun = await runCli(["status", "--json", "--local", "--quiet"], { env, cwd: root });
  assert.equal(quietRun.code, 0, quietRun.stderr);
  const quiet = JSON.parse(quietRun.stdout);
  assert.deepEqual(
    selectedPinFields(quiet.agents.find((row) => row.agent === "omp")),
    selectedPinFields(omp),
  );
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(networkLog), false, "quiet status attempted no non-loopback request");
  assert.equal(
    existsSync(join(root, "omp-agent")),
    false,
    "quiet status created no agent configuration",
  );
});
