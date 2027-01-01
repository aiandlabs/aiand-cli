import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { inspectBinaryPin as inspectBinaryPinLaunch } from "../dist/agents/binary-pin-launch.js";
import { inspectBinaryPin as inspectBinaryPinStatus } from "../dist/agents/detect.js";
import { binaryPinWarnings } from "../dist/agents/launch.js";
import { OMP_INSTALL, OMP_VERSION, ompPinnedAssetSha256 } from "../dist/agents/omp/install.js";
import { getLocale, setLocale } from "../dist/cli/i18n.js";
import {
  CLOSED_URL,
  catalogModel,
  FAKE_API_KEY,
  harnessEnv,
  hermeticPath,
  plantStub,
  runCli,
  seedCatalogCache,
  symlinkOrSkip,
  withTestEnv,
} from "./helpers.mjs";

const PINNED_SHA256 = ompPinnedAssetSha256();
assert.ok(PINNED_SHA256, "the test platform has a pinned Oh My Pi executable digest");

const testEnv = withTestEnv("aiand-agent-binary-pin-", (dir) => {
  process.env.PATH = dir;
});
const adapter = {
  label: "Oh My Pi",
  install: { command: "install-pinned-omp", url: "https://omp.sh" },
};
const selected = { installed: true, path: "/selected/bin/omp" };
const versionPin = "18.4.4";
const digestPin = "a".repeat(64);

const pinResult = (overrides = {}) => ({
  pinnedVersion: null,
  observedVersion: null,
  versionMatchesPin: null,
  pinnedSha256: null,
  observedSha256: null,
  sha256MatchesPin: null,
  ...overrides,
});

const occurrenceCount = (text, value) => text.split(value).length - 1;
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

test("binaryPinWarnings distinguishes matching, drifted, unknown, and missing pin observations", () => {
  const originalLocale = getLocale();
  try {
    for (const locale of ["en", "ja"]) {
      setLocale(locale);
      const matching = pinResult({
        pinnedVersion: versionPin,
        observedVersion: versionPin,
        versionMatchesPin: true,
        pinnedSha256: digestPin,
        observedSha256: digestPin,
        sha256MatchesPin: true,
      });
      assert.deepEqual(binaryPinWarnings(adapter, selected, matching), []);
      assert.deepEqual(binaryPinWarnings(adapter, selected, pinResult()), []);

      const versionDrift = binaryPinWarnings(
        adapter,
        selected,
        pinResult({
          pinnedVersion: versionPin,
          observedVersion: "18.0.0",
          versionMatchesPin: false,
          pinnedSha256: digestPin,
          observedSha256: digestPin,
          sha256MatchesPin: true,
        }),
      );
      const versionText = versionDrift.join("\n");
      assert.match(versionText, /\/selected\/bin\/omp/);
      assert.ok(versionText.includes("18.0.0"));
      assert.ok(versionText.includes(versionPin));
      assert.equal(occurrenceCount(versionText, adapter.install.command), 1);
      assert.doesNotMatch(versionText, /SHA-256/);

      const observedDigest = "b".repeat(64);
      const digestDrift = binaryPinWarnings(
        adapter,
        selected,
        pinResult({
          pinnedVersion: versionPin,
          observedVersion: versionPin,
          versionMatchesPin: true,
          pinnedSha256: digestPin,
          observedSha256: observedDigest,
          sha256MatchesPin: false,
        }),
      );
      const digestText = digestDrift.join("\n");
      assert.ok(digestText.includes(selected.path));
      assert.ok(digestText.includes(observedDigest));
      assert.ok(digestText.includes(digestPin));
      assert.equal(occurrenceCount(digestText, adapter.install.command), 1);
      assert.doesNotMatch(
        digestText,
        locale === "en" ? /version mismatch/i : /バージョンが一致しません/,
      );

      const bothDrifted = binaryPinWarnings(
        adapter,
        selected,
        pinResult({
          pinnedVersion: versionPin,
          observedVersion: "18.0.0",
          versionMatchesPin: false,
          pinnedSha256: digestPin,
          observedSha256: observedDigest,
          sha256MatchesPin: false,
        }),
      ).join("\n");
      assert.match(bothDrifted, locale === "en" ? /version mismatch/i : /バージョンが一致しません/);
      assert.match(bothDrifted, locale === "en" ? /SHA-256 mismatch/i : /SHA-256 が一致しません/);
      assert.equal(occurrenceCount(bothDrifted, adapter.install.command), 1);

      const unknown = binaryPinWarnings(
        adapter,
        selected,
        pinResult({
          pinnedVersion: versionPin,
          pinnedSha256: digestPin,
        }),
      );
      const unknownText = unknown.join("\n");
      assert.match(unknownText, locale === "en" ? /version is unknown/i : /バージョンは不明/);
      assert.equal(occurrenceCount(unknownText, adapter.install.command), 0);
      assert.doesNotMatch(
        unknownText,
        locale === "en"
          ? /version mismatch|SHA-256 mismatch/i
          : /バージョンが一致しません|SHA-256 が一致しません/,
      );
      assert.deepEqual(
        binaryPinWarnings(
          adapter,
          { installed: false, path: null },
          pinResult({
            pinnedVersion: versionPin,
            pinnedSha256: digestPin,
          }),
        ),
        [],
      );
    }
  } finally {
    setLocale(originalLocale);
  }
});

function fixturePath(path) {
  return `'${path.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
}

function selectedFixture(version, exitStatus, selectedProbes) {
  return `if [ "$1" = "--version" ]; then
  if [ -n "$AIAND_PIN_PRIVATE" ] || [ -n "$AIAND_API_KEY" ]; then exit 98; fi
  printf 'probe\\n' >> ${fixturePath(selectedProbes)}
  printf '%s\\n' ${JSON.stringify(version)}
  exit 0
fi
printf '%s\\n' "$PI_CODING_AGENT_DIR" > "$AIAND_PIN_SELECTED_OVERLAY"
printf '%s\\n' "$@" > "$AIAND_PIN_SELECTED_ARGS"
exit ${exitStatus}`;
}

const laterFixture = (laterCalls) => `printf '%s\\n' "$@" >> ${fixturePath(laterCalls)}
if [ "$1" = "--version" ]; then
  printf '%s\\n' ${JSON.stringify(OMP_VERSION)}
  exit 0
fi
exit 99`;

async function launchPinFixture(
  t,
  name,
  { version, exitStatus, symlink = false, pathSuffix = "" },
) {
  const root = mkdtempSync(join(testEnv.dir, `${name}-`));
  const home = join(root, "home");
  const config = join(root, "config");
  const selectedDir = join(root, `selected-bin${pathSuffix}`);
  const laterDir = join(root, "later-bin");
  const fixtureDir = join(root, "fixtures");
  const selectedProbes = join(root, "selected-probes");
  const selectedOverlay = join(root, "selected-overlay");
  const selectedArgs = join(root, "selected-args");
  const laterCalls = join(root, "later-calls");
  const networkLog = join(root, "external-network.log");
  mkdirSync(home, { recursive: true });
  mkdirSync(selectedDir, { recursive: true });

  let selectedPath;
  let selectedLink;
  if (symlink) {
    const fixture = plantStub(
      fixtureDir,
      "omp",
      selectedFixture(version, exitStatus, selectedProbes),
    );
    selectedLink = join(selectedDir, process.platform === "win32" ? "omp.cmd" : "omp");
    if (!symlinkOrSkip(t, fixture, join(selectedDir, "omp"), "file")) return null;
    if (process.platform === "win32") {
      if (!symlinkOrSkip(t, `${fixture}.cmd`, selectedLink, "file")) return null;
    }
    selectedPath = selectedLink;
  } else {
    selectedPath = plantStub(
      selectedDir,
      "omp",
      selectedFixture(version, exitStatus, selectedProbes),
    );
    if (process.platform === "win32") selectedPath = `${selectedPath}.cmd`;
  }
  plantStub(laterDir, "omp", laterFixture(laterCalls));
  seedCatalogCache(config, {
    baseUrl: CLOSED_URL,
    models: [catalogModel("aiand/glm-5.3")],
    apiKey: FAKE_API_KEY,
  });

  const env = {
    ...harnessEnv(),
    AIAND_HOME: home,
    AIAND_CONFIG_DIR: config,
    AIAND_API_KEY: FAKE_API_KEY,
    AIAND_ALLOW_KEY_TO: CLOSED_URL,
    AIAND_AUTH_URL: CLOSED_URL,
    AIAND_BASE_URL: CLOSED_URL,
    AIAND_KEY_STORAGE: "plaintext",
    AIAND_LANG: "en",
    AIAND_PIN_PRIVATE: "fixture-only",
    AIAND_PIN_SELECTED_OVERLAY: selectedOverlay,
    AIAND_PIN_SELECTED_ARGS: selectedArgs,
    AIAND_TEST_ALLOW_NETWORK: undefined,
    AIAND_TEST_NET_LOG: networkLog,
    HOME: home,
    NO_COLOR: "1",
    PATH: hermeticPath(selectedDir, laterDir, dirname(process.execPath), "/usr/bin", "/bin"),
    USERPROFILE: home,
  };
  const result = await runCli(["run-agent", "omp", "--", "pin-fixture"], {
    env,
    cwd: root,
    timeoutMs: 30_000,
  });
  return {
    ...result,
    selectedPath,
    selectedLink,
    selectedProbes,
    selectedOverlay,
    selectedArgs,
    laterCalls,
    networkLog,
  };
}

test("aiand run-agent omp warns for SHA-256 drift without probing the final symlink", async (t) => {
  const fixture = await launchPinFixture(t, "drifted-symlink", {
    version: "18.0.0",
    exitStatus: 37,
    symlink: true,
  });
  if (!fixture) return;

  assert.equal(fixture.code, 37, fixture.stderr);
  const links =
    process.platform === "win32"
      ? [join(dirname(fixture.selectedPath), "omp"), fixture.selectedLink]
      : [fixture.selectedLink];
  for (const link of links) assert.ok(lstatSync(link).isSymbolicLink());
  assert.match(fixture.stderr, /version is unknown/i);
  assert.match(fixture.stderr, /SHA-256 mismatch/i);
  assert.ok(fixture.stderr.includes(fixture.selectedPath));
  assert.doesNotMatch(fixture.stderr, /18\.0\.0/);
  assert.ok(fixture.stderr.includes(OMP_VERSION));
  assert.ok(fixture.stderr.includes(sha256(fixture.selectedPath)));
  assert.ok(fixture.stderr.includes(PINNED_SHA256));
  assert.equal(occurrenceCount(fixture.stderr, OMP_INSTALL.command), 1);

  assert.equal(existsSync(fixture.selectedProbes), false);
  assert.match(readFileSync(fixture.selectedArgs, "utf8"), /pin-fixture/);
  const overlay = readFileSync(fixture.selectedOverlay, "utf8").trim();
  assert.ok(overlay.includes("aiand-omp-"));
  assert.equal(existsSync(overlay), false, "the selected launch cleans up its overlay");
  assert.equal(existsSync(fixture.laterCalls), false, "the later candidate is never run or probed");
  assert.equal(existsSync(fixture.networkLog), false, "no non-loopback connection was attempted");
});

test("aiand run-agent omp leaves versions unknown without executing probes", async (t) => {
  for (const fixtureCase of [
    { name: "matching-version", version: OMP_VERSION, exitStatus: 41 },
    { name: "unknown-version", version: "unrecognized version output", exitStatus: 43 },
  ]) {
    const fixture = await launchPinFixture(t, fixtureCase.name, fixtureCase);
    assert.ok(fixture);
    assert.equal(fixture.code, fixtureCase.exitStatus, `${fixtureCase.name}: ${fixture.stderr}`);
    assert.ok(fixture.stderr.includes(sha256(fixture.selectedPath)), fixtureCase.name);
    assert.ok(fixture.stderr.includes(PINNED_SHA256), fixtureCase.name);
    assert.match(fixture.stderr, /SHA-256 mismatch/i);
    assert.equal(existsSync(fixture.selectedProbes), false);
    assert.match(readFileSync(fixture.selectedArgs, "utf8"), /pin-fixture/);
    assert.equal(existsSync(fixture.laterCalls), false, `${fixtureCase.name}: later candidate ran`);
    assert.equal(existsSync(fixture.networkLog), false, `${fixtureCase.name}: network attempted`);

    assert.match(fixture.stderr, /version is unknown/i);
    assert.doesNotMatch(fixture.stderr, /version mismatch/i);
  }
});

test("aiand run-agent omp sanitizes warning fields without blocking the selected fixture", async (t) => {
  const fixture = await launchPinFixture(t, "sanitized-fields", {
    version: "18.0.0-REFRESH-TOKEN-fixture724",
    exitStatus: 47,
    pathSuffix: "-sk-localSample\u{E0041}\u200B",
  });
  assert.ok(fixture);

  assert.equal(fixture.code, 47, fixture.stderr);
  assert.match(fixture.stderr, /version is unknown/i);
  assert.match(fixture.stderr, /SHA-256 mismatch/i);
  assert.match(fixture.stderr, /\[redacted\]/);
  assert.doesNotMatch(fixture.stderr, /fixture724|localSample/);
  assert.ok(!fixture.stderr.includes("\u{E0041}"));
  assert.ok(!fixture.stderr.includes("\u200B"));
  assert.equal(existsSync(fixture.selectedProbes), false);
  assert.match(readFileSync(fixture.selectedArgs, "utf8"), /pin-fixture/);
  assert.equal(existsSync(fixture.laterCalls), false);
  assert.equal(existsSync(fixture.networkLog), false);
});

// #384
test("all pin warning variants clean selected paths and private version suffixes", () => {
  const originalLocale = getLocale();
  try {
    for (const locale of ["en", "ja"]) {
      setLocale(locale);
      const location = { ...selected, path: "/selected/SK-pa\u200bthMarker/omp" };
      for (const version of [null, "18.0.0-refresh-token-variant", "18.0.0-privateSuffix"]) {
        const lines = binaryPinWarnings(
          adapter,
          location,
          pinResult({
            pinnedVersion: versionPin,
            observedVersion: version,
            versionMatchesPin: version && false,
            pinnedSha256: digestPin,
            observedSha256: "c".repeat(64),
            sha256MatchesPin: false,
          }),
        );
        const text = lines.join("\n");
        assert.match(text, /\[redacted\]/);
        assert.doesNotMatch(text, /pathMarker|privateSuffix|variant|\u200b/i);
        assert.match(text, /\/omp/);
      }
    }
  } finally {
    setLocale(originalLocale);
  }
});

// #384
test("status and launch treat symlinks consistently", async (t) => {
  const root = mkdtempSync(join(testEnv.dir, "consistency-"));
  const target = join(root, "real-omp");
  writeFileSync(target, "fake binary content for hashing");
  const linked = join(root, "omp-link");
  if (!symlinkOrSkip(t, target, linked, "file")) return;
  const detected = { installed: true, path: linked };
  const status = inspectBinaryPinStatus(
    { pinnedVersion: OMP_VERSION, pinnedSha256: () => PINNED_SHA256 },
    detected,
  );
  const launch = inspectBinaryPinLaunch({ id: "omp" }, detected);
  assert.equal(status.observedSha256, launch.observedSha256);
  assert.equal(status.observedSha256, sha256(target));
  assert.equal(status.sha256MatchesPin, launch.sha256MatchesPin);
});

// #384
test("status and launch reject hard-linked files consistently", () => {
  const root = mkdtempSync(join(testEnv.dir, "hard-link-consistency-"));
  const target = join(root, "real-omp");
  writeFileSync(target, "hard-linked content");
  const linked = join(root, "omp-link");
  linkSync(target, linked);
  const detected = { installed: true, path: linked };
  const status = inspectBinaryPinStatus(
    { pinnedVersion: OMP_VERSION, pinnedSha256: () => PINNED_SHA256 },
    detected,
  );
  const launch = inspectBinaryPinLaunch({ id: "omp" }, detected);
  assert.equal(status.observedSha256, null);
  assert.equal(launch.observedSha256, null);
});

// #384
test("the version probe does not execute through a directory link", async (t) => {
  const root = mkdtempSync(join(testEnv.dir, "probe-directory-link-"));
  const entry = join(root, "entry");
  const outside = join(root, "outside");
  const marker = join(root, "probe-ran");
  mkdirSync(entry, { recursive: true });
  plantStub(
    outside,
    "omp",
    `printf 'probe\\n' >> ${fixturePath(marker)}\nprintf '%s\\n' ${JSON.stringify(OMP_VERSION)}`,
  );
  const linked = join(entry, "linked");
  if (!symlinkOrSkip(t, outside, linked, "dir")) return;
  const path = join(linked, process.platform === "win32" ? "omp.cmd" : "omp");
  const result = inspectBinaryPinLaunch({ id: "omp" }, { installed: true, path });
  assert.equal(result.observedVersion, null);
  assert.equal(result.observedSha256, null);
  assert.equal(existsSync(marker), false);
});

// #384
test("the version probe does not use an env-selected interpreter", (t) => {
  if (process.platform === "win32") {
    t.skip("env shebang execution needs a POSIX host");
    return;
  }
  const root = mkdtempSync(join(testEnv.dir, "probe-env-hijack-"));
  const marker = join(root, "attacker-ran");
  const attackerBin = join(root, "attacker-bin");
  mkdirSync(attackerBin, { recursive: true });
  const fakeNode = join(attackerBin, "node");
  writeFileSync(fakeNode, `#!/bin/sh\nprintf 'ran\\n' >> ${fixturePath(marker)}\n`);
  chmodSync(fakeNode, 0o755);
  const binary = join(root, "omp");
  writeFileSync(binary, "#!/usr/bin/env node\nprocess.stdout.write('ignored');\n");
  chmodSync(binary, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${attackerBin}:${originalPath ?? ""}`;
  try {
    const result = inspectBinaryPinLaunch({ id: "omp" }, { installed: true, path: binary });
    assert.equal(result.observedVersion, null);
    assert.equal(existsSync(marker), false);
  } finally {
    process.env.PATH = originalPath;
  }
});

// #384
test("the version probe rejects custom env interpreters", (t) => {
  if (process.platform === "win32") {
    t.skip("custom shebang interpreters need a POSIX host");
    return;
  }
  const root = mkdtempSync(join(testEnv.dir, "probe-custom-env-"));
  const marker = join(root, "interpreter-ran");
  const interpreter = join(root, "custom-env");
  writeFileSync(interpreter, `#!/bin/sh\nprintf 'ran\\n' >> ${fixturePath(marker)}\n`);
  chmodSync(interpreter, 0o755);
  const binary = join(root, "omp");
  writeFileSync(binary, `#!${interpreter}\nprocess.stdout.write('ignored');\n`);
  chmodSync(binary, 0o755);
  const result = inspectBinaryPinLaunch({ id: "omp" }, { installed: true, path: binary });
  assert.equal(result.observedVersion, null);
  assert.equal(existsSync(marker), false);
});

// #384
test("an unauthenticated launch does not execute pin probes", async () => {
  const root = mkdtempSync(join(testEnv.dir, "probe-before-key-"));
  const marker = join(root, "probe-ran");
  const binDir = join(root, "bin");
  plantStub(
    binDir,
    "omp",
    `printf 'probe\\n' >> ${fixturePath(marker)}\nprintf '%s\\n' ${JSON.stringify(OMP_VERSION)}`,
  );
  const home = join(root, "home");
  const config = join(root, "config");
  mkdirSync(home, { recursive: true });
  mkdirSync(config, { recursive: true });
  const result = await runCli(["run-agent", "omp", "--", "pin-fixture"], {
    env: {
      ...harnessEnv(),
      HOME: home,
      USERPROFILE: home,
      AIAND_HOME: home,
      AIAND_CONFIG_DIR: config,
      AIAND_API_KEY: undefined,
      AIAND_ALLOW_KEY_TO: CLOSED_URL,
      AIAND_AUTH_URL: CLOSED_URL,
      AIAND_BASE_URL: CLOSED_URL,
      AIAND_KEY_STORAGE: "plaintext",
      NO_COLOR: "1",
      PATH: hermeticPath(binDir, dirname(process.execPath), "/usr/bin", "/bin"),
    },
    cwd: root,
    timeoutMs: 10_000,
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /not logged in/i);
  assert.equal(existsSync(marker), false);
});

// #384
test("pin inspection does not spawn a version probe", () => {
  const root = mkdtempSync(join(testEnv.dir, "probe-env-"));
  const envOut = join(root, "env.json");
  const dumper = join(root, "dumper.mjs");
  writeFileSync(
    dumper,
    `import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], JSON.stringify(process.env));\nprocess.stdout.write(${JSON.stringify(`${OMP_VERSION}\n`)});\n`,
  );
  const binary = plantStub(
    join(root, "bin"),
    "omp",
    `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(dumper)} ${JSON.stringify(envOut)} "$@"`,
  );
  const path = process.platform === "win32" ? `${binary}.cmd` : binary;
  const result = inspectBinaryPinLaunch({ id: "omp" }, { installed: true, path });
  assert.equal(result.observedVersion, null);
  assert.equal(existsSync(envOut), false);
});
