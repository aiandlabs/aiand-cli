import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { displayBinaryPath } from "../dist/agents/binary-pin-display.js";
import { formatBinaryPinNotices } from "../dist/agents/binary-pin-ui.js";
import { inspectBinaryPin } from "../dist/agents/detect.js";
import { ompAdapter } from "../dist/agents/omp/adapter.js";
import { OMP_VERSION, ompPinnedAssetSha256 } from "../dist/agents/omp/install.js";
import { getLocale, setLocale } from "../dist/cli/i18n.js";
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
  process.env.PATH = dir;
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
  const marker = join(root, "selected-was-probed");
  const laterMarker = join(root, "later-was-probed");
  const first = plantExecutable(firstBin, "omp", {
    output: `Oh My Pi ${firstVersion}\n`,
    marker,
  });
  plantExecutable(laterBin, "omp", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
    marker: laterMarker,
  });
  const path = hermeticPath(firstBin, laterBin, "/usr/bin", "/bin");
  return { first, marker, laterMarker, path };
}

// #384
test("the Oh My Pi adapter exposes its release pins", () => {
  assert.equal(ompAdapter.pinnedVersion, OMP_VERSION);
  assert.equal(ompAdapter.pinnedSha256, ompPinnedAssetSha256);
});

// #384
test("inspectBinaryPin compares a regular file without running it", () => {
  const root = fixtureDir("regular-file");
  const marker = join(root, "selected-was-probed");
  const target = plantExecutable(join(root, "target"), "omp-target", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
    marker,
  });
  const other = plantExecutable(join(root, "other"), "omp-other", {
    output: "Oh My Pi 0.0.1\n",
  });
  const targetDigest = digest(target);
  const otherDigest = digest(other);
  assert.notEqual(targetDigest, otherDigest);
  const detected = { installed: true, path: target };

  assert.deepEqual(
    inspectBinaryPin({ pinnedVersion: OMP_VERSION, pinnedSha256: () => targetDigest }, detected),
    {
      pinnedVersion: OMP_VERSION,
      observedVersion: null,
      versionMatchesPin: null,
      pinnedSha256: targetDigest,
      observedSha256: targetDigest,
      sha256MatchesPin: true,
    },
  );
  assert.equal(existsSync(marker), false, "inspection did not invoke the selected file");

  const digestDrift = inspectBinaryPin(
    { pinnedVersion: OMP_VERSION, pinnedSha256: () => otherDigest },
    detected,
  );
  assert.equal(digestDrift.observedVersion, null);
  assert.equal(digestDrift.versionMatchesPin, null);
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
test("inspectBinaryPin does not hash a file outside the selected PATH entry", () => {
  const root = fixtureDir("outside-path-entry");
  const entry = join(root, "entry");
  mkdirSync(entry, { recursive: true });
  const outside = plantExecutable(join(root, "outside"), "omp", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
  });
  const originalPath = process.env.PATH;
  process.env.PATH = entry;
  try {
    const result = inspectBinaryPin(
      { pinnedVersion: OMP_VERSION, pinnedSha256: () => digest(outside) },
      { installed: true, path: outside },
    );
    assert.equal(result.observedSha256, null);
    assert.equal(result.sha256MatchesPin, null);
  } finally {
    process.env.PATH = originalPath;
  }
});

// #384
test("inspectBinaryPin does not hash a hard link outside the selected directory", () => {
  const root = fixtureDir("hard-link");
  const outside = plantExecutable(join(root, "outside"), "outside-target", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
  });
  const entry = join(root, "entry");
  mkdirSync(entry, { recursive: true });
  const selected = join(entry, WINDOWS ? "omp.cmd" : "omp");
  linkSync(outside, selected);
  const originalPath = process.env.PATH;
  process.env.PATH = hermeticPath(entry, "/usr/bin", "/bin");
  try {
    const result = inspectBinaryPin(
      { pinnedVersion: OMP_VERSION, pinnedSha256: () => digest(outside) },
      { installed: true, path: selected },
    );
    assert.equal(result.observedSha256, null);
    assert.equal(result.sha256MatchesPin, null);
  } finally {
    process.env.PATH = originalPath;
  }
});

// #384
test("inspectBinaryPin hashes a final symbolic link target without probing it", (t) => {
  const root = fixtureDir("symlink");
  const marker = join(root, "target-was-probed");
  const selectedDir = join(root, "selected");
  mkdirSync(selectedDir);
  const target = plantExecutable(selectedDir, "omp-target", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
    marker,
  });
  const link = join(selectedDir, WINDOWS ? "omp.cmd" : "omp");
  if (!symlinkOrSkip(t, target, link, "file")) return;
  const targetDigest = digest(target);

  assert.deepEqual(
    inspectBinaryPin(
      { pinnedVersion: OMP_VERSION, pinnedSha256: () => targetDigest },
      { installed: true, path: link },
    ),
    {
      pinnedVersion: OMP_VERSION,
      observedVersion: null,
      versionMatchesPin: null,
      pinnedSha256: targetDigest,
      observedSha256: targetDigest,
      sha256MatchesPin: true,
    },
  );
  assert.equal(existsSync(marker), false);

  const indirectDirectory = join(root, "indirect-target");
  const indirectFile = plantExecutable(indirectDirectory, "omp-target", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
  });
  const linkedDirectory = join(root, "linked-directory");
  if (!symlinkOrSkip(t, indirectDirectory, linkedDirectory, "dir")) return;
  const indirectLink = join(root, "indirect-link");
  const indirectTarget = join(linkedDirectory, WINDOWS ? "omp-target.cmd" : "omp-target");
  if (!symlinkOrSkip(t, indirectTarget, indirectLink, "file")) return;
  const indirect = inspectBinaryPin(
    { pinnedVersion: OMP_VERSION, pinnedSha256: () => digest(indirectFile) },
    { installed: true, path: indirectLink },
  );
  assert.equal(indirect.observedSha256, null);
  assert.equal(indirect.sha256MatchesPin, null);

  const externalLink = join(selectedDir, "external-link");
  if (!symlinkOrSkip(t, indirectFile, externalLink, "file")) return;
  const originalPath = process.env.PATH;
  process.env.PATH = "/usr/bin:/bin";
  try {
    const external = inspectBinaryPin(
      { pinnedVersion: OMP_VERSION, pinnedSha256: () => digest(indirectFile) },
      { installed: true, path: externalLink },
    );
    assert.equal(external.observedSha256, null);
    assert.equal(external.sha256MatchesPin, null);
  } finally {
    process.env.PATH = originalPath;
  }
});

// #384
test("inspectBinaryPin does not hash a file through a directory link", async (t) => {
  const root = fixtureDir("directory-link");
  const outside = join(root, "outside");
  const target = plantExecutable(outside, "omp", { output: `Oh My Pi ${OMP_VERSION}\n` });
  const linked = join(root, "selected");
  if (!symlinkOrSkip(t, outside, linked, "dir")) return;
  const targetDigest = digest(target);
  const selected = join(linked, WINDOWS ? "omp.cmd" : "omp");
  assert.deepEqual(
    inspectBinaryPin(
      { pinnedVersion: OMP_VERSION, pinnedSha256: () => targetDigest },
      { installed: true, path: selected },
    ),
    {
      pinnedVersion: OMP_VERSION,
      observedVersion: null,
      versionMatchesPin: null,
      pinnedSha256: targetDigest,
      observedSha256: null,
      sha256MatchesPin: null,
    },
  );
  if (!WINDOWS) {
    const throughDoubleSlash = inspectBinaryPin(
      { pinnedVersion: OMP_VERSION, pinnedSha256: () => targetDigest },
      { installed: true, path: `${linked}//omp` },
    );
    assert.equal(throughDoubleSlash.observedSha256, null);
    assert.equal(throughDoubleSlash.sha256MatchesPin, null);
    const throughParent = inspectBinaryPin(
      { pinnedVersion: OMP_VERSION, pinnedSha256: () => targetDigest },
      { installed: true, path: `${linked}/../outside/omp` },
    );
    assert.equal(throughParent.observedSha256, null);
    assert.equal(throughParent.sha256MatchesPin, null);
  }
  const result = await runCli(["omp", "status", "--json"], {
    env: isolatedEnv(root, hermeticPath(linked, "/usr/bin", "/bin")),
    cwd: root,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).observedSha256, null);
});

// #384
test("inspectBinaryPin checks every parent below the selected PATH entry", (t) => {
  const root = fixtureDir("nested-directory-link");
  const entry = join(root, "entry");
  const outside = join(root, "outside");
  mkdirSync(entry, { recursive: true });
  const target = plantExecutable(join(outside, "b"), "omp", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
  });
  const linked = join(entry, "a");
  if (!symlinkOrSkip(t, outside, linked, "dir")) return;
  const selected = join(linked, "b", WINDOWS ? "omp.cmd" : "omp");
  const previousPath = process.env.PATH;
  process.env.PATH = hermeticPath(entry, "/usr/bin", "/bin");
  try {
    const observed = inspectBinaryPin(
      { pinnedVersion: OMP_VERSION, pinnedSha256: () => digest(target) },
      { installed: true, path: selected },
    );
    assert.equal(observed.observedSha256, null);
    assert.equal(observed.sha256MatchesPin, null);
  } finally {
    process.env.PATH = previousPath;
  }
});

// #384
test("inspectBinaryPin rejects a directory link above the selected PATH entry", (t) => {
  const root = fixtureDir("parent-directory-link");
  const outside = join(root, "outside");
  const target = plantExecutable(join(outside, "b"), "omp", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
  });
  const linked = join(root, "a");
  if (!symlinkOrSkip(t, outside, linked, "dir")) return;
  const entry = join(linked, "b");
  const selected = join(entry, WINDOWS ? "omp.cmd" : "omp");
  const previousPath = process.env.PATH;
  process.env.PATH = hermeticPath(entry, "/usr/bin", "/bin");
  try {
    const observed = inspectBinaryPin(
      { pinnedVersion: OMP_VERSION, pinnedSha256: () => digest(target) },
      { installed: true, path: selected },
    );
    assert.equal(observed.observedSha256, null);
    assert.equal(observed.sha256MatchesPin, null);
  } finally {
    process.env.PATH = previousPath;
  }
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
test("aiand omp status --json reads pin data without running PATH fixtures", async (t) => {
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
    observedVersion: null,
    versionMatchesPin: null,
    pinnedSha256,
    observedSha256: digest(drift.first),
    sha256MatchesPin: false,
  });
  assert.equal(existsSync(drift.marker), false, "the selected executable was not invoked");
  assert.equal(existsSync(drift.laterMarker), false, "the later executable was not invoked");

  const matchingRoot = fixtureDir("omp-status-matching");
  const targetMarker = join(matchingRoot, "target-was-probed");
  const target = plantExecutable(join(matchingRoot, "target"), "omp-target", {
    output: `Oh My Pi ${OMP_VERSION}\n`,
    marker: targetMarker,
  });
  const firstBin = join(matchingRoot, "first-bin");
  mkdirSync(firstBin);
  const link = join(firstBin, WINDOWS ? "omp.cmd" : "omp");
  if (!symlinkOrSkip(t, target, link, "file")) return;
  const laterBin = join(matchingRoot, "later-bin");
  const marker = join(matchingRoot, "later-was-probed");
  plantExecutable(laterBin, "omp", { output: `Oh My Pi ${OMP_VERSION}\n`, marker });
  const path = hermeticPath(firstBin, laterBin, "/usr/bin", "/bin");
  const matchingResult = await runCli(["omp", "status", "--json"], {
    env: isolatedEnv(matchingRoot, path),
    cwd: matchingRoot,
  });
  assert.equal(matchingResult.code, 0, matchingResult.stderr);
  const matching = JSON.parse(matchingResult.stdout);
  assert.equal(matching.binary, link);
  assert.equal(matching.observedVersion, null);
  assert.equal(matching.versionMatchesPin, null);
  assert.equal(matching.pinnedVersion, OMP_VERSION);
  assert.equal(matching.pinnedSha256, pinnedSha256);
  assert.equal(matching.observedSha256, null);
  assert.equal(matching.sha256MatchesPin, null);
  assert.equal(existsSync(targetMarker), false);
  assert.equal(existsSync(marker), false);

  const secretRoot = fixtureDir("omp-status-json-redaction");
  const secret = "STATUSSECRET1234567890";
  const binDir = join(secretRoot, `sk-${secret}`);
  plantExecutable(binDir, "omp", { output: `Oh My Pi ${OMP_VERSION}\n` });
  const env = isolatedEnv(secretRoot, hermeticPath(binDir, "/usr/bin", "/bin"));
  const redactedResult = await runCli(["omp", "status", "--json"], {
    env,
    cwd: secretRoot,
  });
  assert.equal(redactedResult.code, 0, redactedResult.stderr);
  const redacted = JSON.parse(redactedResult.stdout);
  assert.doesNotMatch(redacted.binary, new RegExp(secret));
  assert.match(redacted.binary, /\[redacted\]/);
  const aggregateResult = await runCli(["status", "--local", "--json"], {
    env,
    cwd: secretRoot,
  });
  assert.equal(aggregateResult.code, 0, aggregateResult.stderr);
  const aggregate = JSON.parse(aggregateResult.stdout);
  const aggregateOmp = aggregate.agents.find((agent) => agent.agent === "omp");
  assert.doesNotMatch(aggregateOmp.binary, new RegExp(secret));
  assert.match(aggregateOmp.binary, /\[redacted\]/);
});

// #384
test("aiand status --json --local carries the Oh My Pi binary-pin result without writes or egress", async () => {
  const root = fixtureDir("all-status");
  const { first, marker, laterMarker, path } = plantFirstAndLater(root, "0.0.1");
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
    observedVersion: null,
    versionMatchesPin: null,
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
  assert.equal(existsSync(marker), false, "the selected executable was not invoked");
  assert.equal(existsSync(laterMarker), false, "the later executable was not invoked");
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
  assert.equal(existsSync(laterMarker), false);
  assert.equal(existsSync(networkLog), false, "quiet status attempted no non-loopback request");
  assert.equal(
    existsSync(join(root, "omp-agent")),
    false,
    "quiet status created no agent configuration",
  );
});

// #384
test("status streams a release larger than 256 MiB and declines files above 512 MiB", () => {
  const path = join(fixtureDir("large"), "omp");
  const megabyte = Buffer.alloc(1024 * 1024);
  const expected = createHash("sha256");
  for (let i = 0; i < 257; i++) expected.update(megabyte);
  writeFileSync(path, "");
  truncateSync(path, 257 * megabyte.length);
  const hash = expected.digest("hex");
  const adapter = { pinnedSha256: () => hash };
  const file = { installed: true, path };
  assert.equal(inspectBinaryPin(adapter, file).sha256MatchesPin, true);
  truncateSync(path, 512 * megabyte.length + 1);
  const oversized = inspectBinaryPin(adapter, file);
  assert.equal(oversized.observedSha256, null);
  assert.equal(oversized.sha256MatchesPin, null);
});

// #384
test("pin notices distinguish unknown, missing, matching and different values in both locales", () => {
  const before = getLocale();
  const base = {
    ...NULL_PIN,
    installed: true,
    binary: "/bin/SK-fixture\u{E0041}marker/omp",
  };
  const pinned = {
    ...base,
    pinnedVersion: OMP_VERSION,
    pinnedSha256: "a".repeat(64),
  };
  try {
    for (const locale of ["en", "ja"]) {
      setLocale(locale);
      const en = locale === "en";
      assert.deepEqual(formatBinaryPinNotices(base), []);
      assert.deepEqual(formatBinaryPinNotices({ ...pinned, installed: false }), []);
      assert.deepEqual(
        formatBinaryPinNotices({
          ...pinned,
          observedSha256: pinned.pinnedSha256,
          sha256MatchesPin: true,
        }),
        [],
      );
      const missing = formatBinaryPinNotices(pinned).join("\n");
      assert.match(missing, en ? /Version unknown/ : /バージョンは不明/);
      assert.match(missing, en ? /SHA-256 unknown/ : /SHA-256 は不明/);
      assert.doesNotMatch(missing, /mismatch|一致しません/i);
      const drifted = formatBinaryPinNotices({
        ...pinned,
        observedVersion: "0.1.0-privateSuffix",
        versionMatchesPin: false,
        observedSha256: "b".repeat(64),
        sha256MatchesPin: false,
      }).join("\n");
      assert.match(drifted, en ? /Version mismatch/ : /バージョンが一致しません/);
      assert.match(drifted, en ? /SHA-256 mismatch/ : /SHA-256 が一致しません/);
      assert.ok(drifted.includes("0.1.0"));
      assert.ok(drifted.includes(OMP_VERSION));
      for (const text of [missing, drifted]) {
        assert.match(text, /\[redacted\]/);
        assert.doesNotMatch(text, /fixture|marker|privateSuffix/);
        assert.ok(!text.includes("\u{E0041}"));
      }
    }
  } finally {
    setLocale(before);
  }
});

// #384
test("pin notices redact credentials split by arbitrary separators", () => {
  const pinned = {
    ...NULL_PIN,
    installed: true,
    pinnedVersion: OMP_VERSION,
    pinnedSha256: "a".repeat(64),
    observedSha256: "b".repeat(64),
    sha256MatchesPin: false,
  };
  for (const character of [0x0301, 0xe000, 0x0378, 0x00a0, 0x2800, 0x00b7, 0x03bb].map(
    (codePoint) => String.fromCodePoint(codePoint),
  )) {
    const notices = formatBinaryPinNotices({
      ...pinned,
      binary: `/bin/sk-${character}sensitive-part/omp`,
    }).join("\n");
    assert.match(notices, /sk-\[redacted\]/);
    assert.doesNotMatch(notices, /sensitive-part/);
    assert.equal(notices.includes(character), false);
  }
  const refresh = displayBinaryPath(
    `/tmp/refresh-token-${String.fromCodePoint(0x2800)}my-secret/omp`,
  );
  assert.match(refresh, /refresh-token-\[redacted\]/);
  assert.doesNotMatch(refresh, /my-secret/);
  assert.ok(refresh.endsWith("/omp"));
  const nested = displayBinaryPath("/tmp/sk-/nested/secret/omp");
  assert.match(nested, /\[redacted\]/);
  assert.doesNotMatch(nested, /sk-|nested|secret/);
  assert.ok(nested.endsWith("/omp"));
  const secretTail = displayBinaryPath("/tmp/sk-/mySecretValue123");
  assert.doesNotMatch(secretTail, /mySecretValue123/);
  assert.match(secretTail, /\[redacted\]/);
  const prefixedTail = displayBinaryPath("/tmp/xsk-SECRET123/mySecretValue123");
  assert.doesNotMatch(prefixedTail, /mySecretValue123/);
  assert.match(prefixedTail, /\[redacted\]/);
  const multipleSecrets = displayBinaryPath("/tmp/sk-FIRSTSECRET/éABC-1234567/omp");
  assert.doesNotMatch(multipleSecrets, /FIRSTSECRET|1234567/);
  assert.match(multipleSecrets, /\[redacted\]/);
  assert.ok(multipleSecrets.endsWith("/omp"));
  const dash = displayBinaryPath("/tmp/s-k-sensitiveTail123/omp");
  assert.match(dash, /sk-\[redacted\]/);
  assert.doesNotMatch(dash, /sensitiveTail123/);
  assert.ok(dash.endsWith("/omp"));
  const underscore = displayBinaryPath("/tmp/refresh_token-UnderscoreSecret789/omp");
  assert.match(underscore, /refresh-token-\[redacted\]/);
  assert.doesNotMatch(underscore, /UnderscoreSecret789/);
  const camelCase = displayBinaryPath("/tmp/refreshToken-CamelSecret123/omp");
  assert.match(camelCase, /refresh-token-\[redacted\]/);
  assert.doesNotMatch(camelCase, /CamelSecret123/);
  const bearer = displayBinaryPath("/tmp/Bearer abc.def/sk-SECRET123/omp");
  assert.doesNotMatch(bearer, /abc\.def|SECRET123/);
  assert.match(bearer, /\[redacted\]/);
  const prefixed = displayBinaryPath("/tmp/xsk-SECRET123/sk-REAL/omp");
  assert.doesNotMatch(prefixed, /SECRET123/);
  assert.match(prefixed, /\[redacted\]/);
  const escaped = displayBinaryPath(`/tmp/s${String.fromCodePoint(0x1b)}k-LeakSecret123/omp`);
  assert.doesNotMatch(escaped, /LeakSecret123/);
  assert.match(escaped, /sk-\[redacted\]/);
  const escapedRefresh = displayBinaryPath(
    `/tmp/refresh${String.fromCodePoint(0x1b)}token-RefreshLeak987/omp`,
  );
  assert.doesNotMatch(escapedRefresh, /RefreshLeak987/);
  assert.match(escapedRefresh, /refresh-token-\[redacted\]/);
  const tag = String.fromCodePoint(0xe0041);
  const zeroWidth = String.fromCodePoint(0x200b);
  const tagged = displayBinaryPath(`/selected/bin/omp-sk-localSample${tag}${zeroWidth}`);
  assert.match(tagged, /^\/selected\/bin\/omp-sk-\[redacted\]$/);
  assert.equal(tagged.includes(tag), false);
  assert.equal(tagged.includes(zeroWidth), false);
  assert.equal(tagged.split("omp-sk-").length - 1, 1);
  for (const [path, secret] of [
    ["/tmp/sk1secret123/omp", "secret123"],
    ["/tmp/skSecret123/omp", "Secret123"],
    ["/tmp/refreshTokenAsecret123/omp", "secret123"],
  ]) {
    const shown = displayBinaryPath(path);
    assert.doesNotMatch(shown, new RegExp(secret, "i"));
    assert.match(shown, /\[redacted\]/);
  }
  for (const [path, secret] of [
    ["/tmp/s1k-SECRET123", "SECRET123"],
    ["/tmp/refresh1token-REFRESHSECRET123", "REFRESHSECRET123"],
  ]) {
    const shown = displayBinaryPath(path);
    assert.doesNotMatch(shown, new RegExp(secret));
    assert.match(shown, /\[redacted\]/);
  }
  const esc = String.fromCodePoint(0x1b);
  const bell = String.fromCodePoint(0x07);
  const leadingEscape = displayBinaryPath(`/tmp/normal/xs${esc}[31mk-sensitive123/omp`);
  assert.doesNotMatch(leadingEscape, /sensitive123/);
  assert.match(leadingEscape, /sk-\[redacted\]/);
  assert.equal(displayBinaryPath("/tmp/disk/omp"), "/tmp/disk/omp");
  assert.equal(
    displayBinaryPath("/tmp/aiand-test-tmp-skIXGJ/omp"),
    "/tmp/aiand-test-tmp-skIXGJ/omp",
  );
  const symlinkPath = "/tmp/drifted-symlink-abcd/selected-bin/omp";
  assert.equal(displayBinaryPath(symlinkPath), symlinkPath);
  for (const [path, secret] of [
    ["/tmp/ompskLEAKEDSECRET123456/omp", "LEAKEDSECRET123456"],
    ["/tmp/xrefreshTokenLEAKEDSECRET123456/omp", "LEAKEDSECRET123456"],
    ["/tmp/sak-MYLEAKEDSECRET12345678/omp", "MYLEAKEDSECRET12345678"],
    ["/tmp/sabk-MultipleLetterSecret123/omp", "MultipleLetterSecret123"],
    ["/tmp/sXYZk-ThreeLetterSecret456/omp", "ThreeLetterSecret456"],
    ["/tmp/sXYZkConcatenatedSecret456/omp", "ConcatenatedSecret456"],
    ["/tmp/sA1Bk-MixedInsertionSecret789/omp", "MixedInsertionSecret789"],
    ["/tmp/skX-SECRET123456/omp", "SECRET123456"],
    ["/tmp/skXYZ-SECRET123456/omp", "SECRET123456"],
    ["/tmp/skab-SECRET123456/omp", "SECRET123456"],
    ["/tmp/skABCD-SECRET123456/omp", "SECRET123456"],
    ["/tmp/sk123-SECRET123456/omp", "SECRET123456"],
    ["/tmp/ska-SECRET123456/omp", "SECRET123456"],
    ["/tmp/refresh-tokenX-REFRESHSECRET123456/omp", "REFRESHSECRET123456"],
    ["/tmp/refresh-tokenXYZ-REFRESHSECRET123456/omp", "REFRESHSECRET123456"],
    ["/tmp/refreshTokenXYZ-REFRESHSECRET123456/omp", "REFRESHSECRET123456"],
    ["/tmp/foosXYZk-SECRET123456/omp", "SECRET123456"],
    ["/tmp/foorXYZefresh-token-REFRESHSECRET123456/omp", "REFRESHSECRET123456"],
    ["/tmp/prefix_sXYZk-EmbeddedSecret123/omp", "EmbeddedSecret123"],
    ["/tmp/foo-sXYZk-EmbeddedSecret456/omp", "EmbeddedSecret456"],
    ["/tmp/prefix_reabfresh-token-EmbeddedRefresh789/omp", "EmbeddedRefresh789"],
    ["/tmp/refresha-token-REFRESHLEAK12345678/omp", "REFRESHLEAK12345678"],
    ["/tmp/reabfresh-token-RefreshMultipleSecret456/omp", "RefreshMultipleSecret456"],
  ]) {
    const shown = displayBinaryPath(path);
    assert.doesNotMatch(shown, new RegExp(secret));
    assert.match(shown, /\[redacted\]/);
  }
  for (const [s, k] of [
    [String.fromCodePoint(0xff53), String.fromCodePoint(0xff4b)],
    [String.fromCodePoint(0x0455), String.fromCodePoint(0x043a)],
    [String.fromCodePoint(0x1d4c8), String.fromCodePoint(0x1d4c0)],
    ["ς", "κ"],
    ["σ", "κ"],
    ["ʂ", "k"],
    ["ƨ", "k"],
    ["s", "ƙ"],
    ["5", "k"],
    ["Σ", "Κ"],
    ["Ƨ", "K"],
  ]) {
    const shown = displayBinaryPath(`/tmp/${s}${k}-SECRET1234567890/omp`);
    assert.doesNotMatch(shown, /SECRET1234567890/);
    assert.match(shown, /\[redacted\]/);
  }
  for (const [path, secret] of [
    ["/tmp/\u0400k-SECRET/omp", "SECRET"],
    ["/tmp/skabcdef/omp", "abcdef"],
    ["/tmp/aéSECRET/omp", "SECRET"],
    ["/tmp/aé/skAbc/omp", "skAbc"],
    ["/tmp/é-abcdef/omp", "abcdef"],
    ["/tmp/x-token-LEAKEDSECRET123456/omp", "LEAKEDSECRET123456"],
    ["/tmp/é-ABCDEFG/omp", "ABCDEFG"],
    ["/tmp/é-ABCDEF7/omp", "ABCDEF7"],
    ["/tmp/Bearer%3ABearerColonSecret123/omp", "BearerColonSecret123"],
    ["/tmp/ABCDEF1234567890/omp", "ABCDEF1234567890"],
    ["/tmp/ABCDEF1234567890XYZab/omp", "ABCDEF1234567890XYZab"],
    ["/tmp/sk-AbC/omp", "AbC"],
    ["/tmp/SK-AbC/omp", "AbC"],
    [`/tmp/AbcDef123${String.fromCodePoint(0x1b)}4567890XyZ/omp`, "AbcDef1234567890XyZ"],
    ["/tmp/é/NEXTSECRET1234567890/omp", "NEXTSECRET1234567890"],
    ["/tmp/Bearer/BEARERSECRET1234567890/omp", "BEARERSECRET1234567890"],
    ["/tmp/Bearer:BEARERCOLON1234567890/omp", "BEARERCOLON1234567890"],
    ["/tmp/Bearer{BEARERBRACE1234567890/omp", "BEARERBRACE1234567890"],
    ["/tmp/Bearer%7BBEARERBRACE1234567890/omp", "BEARERBRACE1234567890"],
    ["/tmp/s%25256B-TripleEncodedSecret123/omp", "TripleEncodedSecret123"],
    ["/tmp/Bearermysecretkey/omp", "mysecretkey"],
    ["/tmp/Bearer=BEAREREQUAL1234567890/omp", "BEAREREQUAL1234567890"],
    ["/tmp/s%256B-DoubleEncodedSecret123/omp", "DoubleEncodedSecret123"],
    ["/tmp/Bearer%20EncodedSpaceSecret123/omp", "EncodedSpaceSecret123"],
    ["/tmp/Bearer%2FEncodedSlashSecret123/omp", "EncodedSlashSecret123"],
    ["/tmp/émysecretkey/omp", "mysecretkey"],
    ["/tmp/émyrefreshtokenvalue/omp", "myrefreshtokenvalue"],
    ["/tmp/éABC123456789/omp", "ABC123456789"],
    ["/tmp/caféXYZ789456123/omp", "XYZ789456123"],
    ["/tmp/é/sk_SECRET/omp", "SECRET"],
    ["/tmp/érefresh-token.SECRET/omp", "SECRET"],
    ["/tmp/aé\u2010MYSECRET/omp", "MYSECRET"],
    ["/tmp/bé\u2013SECONDSECRET/omp", "SECONDSECRET"],
    ["/tmp/aé\u2e3aMYSECRET123/omp", "MYSECRET123"],
    ["/tmp/aé\u2e3aMYREFRESHSECRET/omp", "MYREFRESHSECRET"],
    ["/tmp/s\u2100k-SECRET/omp", "SECRET"],
    ["/tmp/re\u2100fresh-token-REFRESH/omp", "REFRESH"],
    ["/tmp/\u0283k-EshSecret123/omp", "EshSecret123"],
    ["/tmp/re\u0444resh-token-CyrillicEfSecret234/omp", "CyrillicEfSecret234"],
    ["/tmp/s\u0301k-SECRET123/omp", "SECRET123"],
    ["/tmp/s\u0327k-CedillaSecret234/omp", "CedillaSecret234"],
    ["/tmp/r\u0301efresh-token-SECRET456/omp", "SECRET456"],
    ["/tmp/refresh-toκen-KappaSecret567/omp", "KappaSecret567"],
    ["/tmp/\u0433efresh-token-CyrillicGheSecret234/omp", "CyrillicGheSecret234"],
    ["/tmp/refres\u04bb-token-UnmappedHSecret345/omp", "UnmappedHSecret345"],
    ["/tmp/s%6B-EncodedSecret123456/omp", "EncodedSecret123456"],
    ["/tmp/%73k-EncodedSecret234567/omp", "EncodedSecret234567"],
    ["/tmp/%73%6B-EncodedSecret345678/omp", "EncodedSecret345678"],
    ["/tmp/re%66resh-token-EncodedRefresh456/omp", "EncodedRefresh456"],
    ["/tmp/r3fresh-token-DigitESecret123/omp", "DigitESecret123"],
    ["/tmp/refr3sh-token-DigitESecret234/omp", "DigitESecret234"],
    ["/tmp/refresh-tok3n-DigitESecret345/omp", "DigitESecret345"],
    ["/tmp/r3fr3sh-t0ken-DigitESecret456/omp", "DigitESecret456"],
    ["/tmp/a\u200b1234567/t.o5k5eAn-LEAKSECRET12345678/omp", "LEAKSECRET12345678"],
    ["/tmp/refre5h-t0ken-DigitHomoglyphSecret345/omp", "DigitHomoglyphSecret345"],
    ["/tmp/r\u0435fresh-token-CyrillicIeSecret890/omp", "CyrillicIeSecret890"],
    ["/tmp/refresh-t\u043eken-CyrillicOSecret123/omp", "CyrillicOSecret123"],
    ["/tmp/refresh-t\u03bfken-GreekOSecret456/omp", "GreekOSecret456"],
    ["/tmp/śk-PrecomposedSecret789/omp", "PrecomposedSecret789"],
  ]) {
    const shown = displayBinaryPath(path);
    assert.doesNotMatch(shown, new RegExp(secret));
    assert.match(shown, /\[redacted\]/);
  }
  assert.equal(displayBinaryPath("/tmp/śdir/omp"), "/tmp/śdir/omp");
  assert.equal(displayBinaryPath("/tmp/café-project/omp"), "/tmp/café-project/omp");
  assert.equal(displayBinaryPath("/tmp/abcdefghijklmnop/omp"), "/tmp/abcdefghijklmnop/omp");
  for (const [path, secret] of [
    [`/tmp/s${esc}[31mk-LeakSecret123/omp`, "LeakSecret123"],
    [`/tmp/s${esc}]8;;http://evil${bell}k-LeakSecret123/omp`, "LeakSecret123"],
    [`/tmp/refresh${esc}[31mtoken-LeakSecret456/omp`, "LeakSecret456"],
    [`/tmp/refresh${esc}[31m-token-LeakSecret789/omp`, "LeakSecret789"],
  ]) {
    const shown = displayBinaryPath(path);
    assert.doesNotMatch(shown, new RegExp(secret));
    assert.match(shown, /\[redacted\]/);
  }
  for (const codePoint of [0x200c, 0x200d, 0xfeff, 0x2060, 0x00a0, 0x061c, 0x200e, 0x200f]) {
    const shown = displayBinaryPath(`/tmp/test${String.fromCodePoint(codePoint)}dir/omp`);
    assert.equal(shown, "/tmp/testdir/omp");
  }
  assert.doesNotMatch(displayBinaryPath("/tmp/skABCDEF/omp"), /ABCDEF/);
  const bidi = String.fromCodePoint(0x200e);
  const bidiOutput = displayBinaryPath(`/tmp/${bidi}sk-SECRET123/omp`);
  assert.equal(bidiOutput.includes(bidi), false);
  assert.doesNotMatch(bidiOutput, /SECRET123/);
  for (const path of [
    "/tmp/資料 folder/omp",
    "C:\\tools\\Open Code\\omp.exe",
    "/tmp/sketch/omp",
    "/tmp/aiand-oc-surfaces-jtTiJs/desktop-8enk66oufea/Applications/OpenCode.app",
  ]) {
    assert.equal(displayBinaryPath(path), path);
  }
});

// #384
test("both status commands show only localized pin notices and honor quiet without probing", async () => {
  const root = fixtureDir("SK-privateMarker");
  const { first, path, marker, laterMarker } = plantFirstAndLater(root, "0.0.1");
  const log = join(root, "blocked-network.log");
  for (const args of [
    ["omp", "status"],
    ["status", "--local"],
  ]) {
    for (const locale of ["en", "ja"]) {
      const env = { ...isolatedEnv(root, path, log), AIAND_LANG: locale, NO_COLOR: "1" };
      const result = await runCli(args, { env, cwd: root });
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, locale === "en" ? /SHA-256 mismatch/ : /SHA-256 が一致しません/);
      assert.match(result.stderr, locale === "en" ? /Version unknown/ : /バージョンは不明/);
      if (args[0] === "omp") {
        assert.ok(result.stderr.includes(digest(first)));
        assert.ok(result.stderr.includes(ompPinnedAssetSha256()));
      } else {
        assert.match(result.stderr, /aiand omp status/);
        assert.ok(!result.stderr.includes(digest(first)));
        const verbose = await runCli([...args, "--verbose"], { env, cwd: root });
        assert.equal(verbose.code, 0, verbose.stderr);
        assert.ok(verbose.stderr.includes(digest(first)));
        assert.ok(verbose.stderr.includes(ompPinnedAssetSha256()));
      }
      assert.ok(result.stderr.includes(OMP_VERSION));
      assert.doesNotMatch(result.stdout + result.stderr, /privateMarker/);
      const quiet = await runCli([...args, "--quiet"], { env, cwd: root });
      assert.equal(quiet.code, 0, quiet.stderr);
      assert.doesNotMatch(
        quiet.stderr + quiet.stdout,
        /SHA-256|Version unknown|バージョンは不明|privateMarker/,
      );
      const json = await runCli([...args, "--json"], { env, cwd: root });
      assert.equal(json.code, 0, json.stderr);
      const body = JSON.parse(json.stdout);
      const row = args[0] === "omp" ? body : body.agents.find((a) => a.agent === "omp");
      assert.equal(row.binary, displayBinaryPath(first));
      assert.doesNotMatch(json.stdout, /privateMarker/);
      assert.equal(row.sha256MatchesPin, false);
      assert.equal(row.versionMatchesPin, null);
      assert.doesNotMatch(json.stderr, /SHA-256|Version unknown|バージョンは不明|privateMarker/);
    }
  }
  for (const file of [marker, laterMarker, log]) assert.equal(existsSync(file), false);
});
