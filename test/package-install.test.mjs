// Package-managed installs suppress the CLI's own update notice; non-package
// installs delegate directly to checkForUpdate(), including managed-policy
// enforcement and error propagation.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { describe } from "node:test";
import { pathToFileURL } from "node:url";
import { VERSION } from "../dist/api/client.js";
import {
  installPackage,
  MACOS_PACKAGE_BIN_DIR,
  PACKAGE_MARKER,
} from "../dist/housekeeping/package-install.js";
import {
  cliEnv,
  hermeticPath,
  plantWindowsTools,
  runCli,
  systemRootEnv,
  withTestEnv,
} from "./helpers.mjs";

const env = withTestEnv("aiand-pkg-install-", (dir) => {
  process.env.AIAND_CONFIG_DIR = dir;
});

const regularRoot = () => ({ isFile: () => true, uid: 0 });
const regularUser = () => ({ isFile: () => true, uid: 501 });
const symlinkRoot = () => ({ isFile: () => false, uid: 0 });

function newerVersion(version) {
  const [major, minor, patch] = version.split(".").map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

function fileSymlinkOrSkip(t, target, path) {
  try {
    symlinkSync(target, path, "file");
    return true;
  } catch (error) {
    if (process.platform === "win32" && (error.code === "EPERM" || error.code === "EACCES")) {
      t.skip("creating a file symlink requires a privilege on Windows");
      return false;
    }
    throw error;
  }
}

describe("installPackage", () => {
  test("recognizes pkg only for a SEA binary in the fixed root-owned macOS bin dir", () => {
    const marker = JSON.stringify({ package: "pkg", version: "1.2.3" });
    assert.equal(
      installPackage({
        sea: true,
        platform: "darwin",
        execPath: "/usr/local/bin/aiand",
        realpath: () => `${MACOS_PACKAGE_BIN_DIR}/aiand`,
        lstat: (path) => {
          assert.equal(path, join(MACOS_PACKAGE_BIN_DIR, PACKAGE_MARKER));
          return regularRoot();
        },
        readFile: () => marker,
      }),
      "pkg",
    );
  });

  test("rejects macOS markers outside /usr/local/aiand/bin, non-root, symlinked, non-SEA, or wrong kind", () => {
    const pkgMarker = JSON.stringify({ package: "pkg", version: "1.2.3" });
    const msiMarker = JSON.stringify({ package: "msi", version: "1.2.3" });

    assert.equal(
      installPackage({
        sea: true,
        platform: "darwin",
        execPath: "/tmp/untrusted/aiand",
        realpath: (p) => p,
        lstat: regularRoot,
        readFile: () => pkgMarker,
      }),
      undefined,
    );
    assert.equal(
      installPackage({
        sea: true,
        platform: "darwin",
        execPath: `${MACOS_PACKAGE_BIN_DIR}/aiand`,
        realpath: (p) => p,
        lstat: regularUser,
        readFile: () => pkgMarker,
      }),
      undefined,
    );
    assert.equal(
      installPackage({
        sea: true,
        platform: "darwin",
        execPath: `${MACOS_PACKAGE_BIN_DIR}/aiand`,
        realpath: (p) => p,
        lstat: symlinkRoot,
        readFile: () => pkgMarker,
      }),
      undefined,
    );
    assert.equal(
      installPackage({
        sea: false,
        platform: "darwin",
        execPath: `${MACOS_PACKAGE_BIN_DIR}/aiand`,
        realpath: (p) => p,
        lstat: regularRoot,
        readFile: () => pkgMarker,
      }),
      undefined,
    );
    assert.equal(
      installPackage({
        sea: true,
        platform: "darwin",
        execPath: `${MACOS_PACKAGE_BIN_DIR}/aiand`,
        realpath: (p) => p,
        lstat: regularRoot,
        readFile: () => msiMarker,
      }),
      undefined,
    );
  });

  test("recognizes msi and msix only for a Windows SEA binary in a Program Files dir with a regular-file marker", () => {
    for (const [kind, execPath] of [
      ["msi", "C:\\Program Files\\aiand\\aiand.exe"],
      ["msix", "C:\\Program Files\\WindowsApps\\aiand.cli_1.0.0_x64\\aiand.exe"],
    ]) {
      assert.equal(
        installPackage({
          sea: true,
          platform: "win32",
          execPath,
          env: {},
          realpath: (p) => p,
          lstat: regularRoot,
          readFile: () => JSON.stringify({ package: kind, version: "1.2.3" }),
        }),
        kind,
      );
    }

    assert.equal(
      installPackage({
        sea: true,
        platform: "win32",
        execPath: "/tmp/evil/aiand.exe",
        env: {},
        realpath: (p) => p,
        lstat: regularRoot,
        readFile: () => JSON.stringify({ package: "msi", version: "1.2.3" }),
      }),
      undefined,
    );
    assert.equal(
      installPackage({
        sea: false,
        platform: "win32",
        execPath: "C:\\Program Files\\aiand\\aiand.exe",
        env: {},
        realpath: (p) => p,
        lstat: regularRoot,
        readFile: () => JSON.stringify({ package: "msi", version: "1.2.3" }),
      }),
      undefined,
    );
    assert.equal(
      installPackage({
        sea: true,
        platform: "win32",
        execPath: "C:\\Program Files\\aiand\\aiand.exe",
        env: {},
        realpath: (p) => p,
        lstat: symlinkRoot,
        readFile: () => JSON.stringify({ package: "msi", version: "1.2.3" }),
      }),
      undefined,
    );
    assert.equal(
      installPackage({
        sea: true,
        platform: "win32",
        execPath: "C:\\Program Files\\aiand\\aiand.exe",
        env: {},
        realpath: (p) => p,
        lstat: regularRoot,
        readFile: () => JSON.stringify({ package: "pkg", version: "1.2.3" }),
      }),
      undefined,
    );
  });

  test("resolves symlinked ProgramFiles ancestors while rejecting roots that resolve outside Program Files", () => {
    assert.equal(
      installPackage({
        sea: true,
        platform: "win32",
        execPath: "D:\\Program Files\\aiand\\aiand.exe",
        env: { ProgramFiles: "D:\\Program Files" },
        realpath: (p) => p.replace(/^D:\\Program Files/, "C:\\Program Files"),
        lstat: regularRoot,
        readFile: () => JSON.stringify({ package: "msi", version: "1.2.3" }),
      }),
      "msi",
    );
    assert.equal(
      installPackage({
        sea: true,
        platform: "win32",
        execPath: "D:\\Program Files\\aiand\\aiand.exe",
        env: { ProgramFiles: "D:\\Program Files" },
        realpath: (p) => p.replace(/^D:\\Program Files/, "C:\\Users\\evil"),
        lstat: regularRoot,
        readFile: () => JSON.stringify({ package: "msi", version: "1.2.3" }),
      }),
      undefined,
    );
  });

  test("rejects a nested ProgramFiles path that is not a Windows drive root", () => {
    assert.equal(
      installPackage({
        sea: true,
        platform: "win32",
        execPath: "/var/folders/test/Program Files/aiand/aiand.exe",
        env: { ProgramFiles: "/var/folders/test/Program Files" },
        realpath: (p) => p,
        lstat: regularRoot,
        readFile: () => JSON.stringify({ package: "msi", version: "1.2.3" }),
      }),
      undefined,
    );
  });

  test("returns undefined on unsupported platforms, missing files, or malformed markers", () => {
    assert.equal(installPackage(), undefined);
    assert.equal(
      installPackage({
        sea: true,
        platform: "linux",
        execPath: "/opt/aiand/aiand",
        realpath: (p) => p,
        lstat: regularRoot,
        readFile: () => JSON.stringify({ package: "pkg" }),
      }),
      undefined,
    );
    assert.equal(
      installPackage({
        sea: true,
        platform: "win32",
        execPath: "/missing/aiand.exe",
        realpath: () => {
          throw Object.assign(new Error("absent"), { code: "ENOENT" });
        },
      }),
      undefined,
    );
    assert.equal(
      installPackage({
        sea: true,
        platform: "win32",
        execPath: "C:\\Program Files\\aiand\\aiand.exe",
        env: {},
        realpath: (p) => p,
        lstat: () => {
          throw Object.assign(new Error("absent"), { code: "ENOENT" });
        },
      }),
      undefined,
    );
    for (const raw of ["not json", "null", '{"package":"deb"}']) {
      assert.equal(
        installPackage({
          sea: true,
          platform: "win32",
          execPath: "C:\\Program Files\\aiand\\aiand.exe",
          env: {},
          realpath: (p) => p,
          lstat: regularRoot,
          readFile: () => raw,
        }),
        undefined,
      );
    }
  });
});

const WINDOWS_USER_POLICY_KEY = "HKCU\\Software\\Policies\\aiand\\cli";
const WINDOWS_MACHINE_POLICY_KEY = "HKLM\\Software\\Policies\\aiand\\cli";
const FAKE_PLATFORM_PRELOAD = `--import=${
  pathToFileURL(join(import.meta.dirname, "fake-platform.mjs")).href
}`;
const FAKE_TTY_PRELOAD = `--import=${new URL("./fake-tty.mjs", import.meta.url).href}`;
const FAKE_SEA_PRELOAD = `--import=${new URL("./fake-sea.mjs", import.meta.url).href}`;
const VIRTUAL_PROGRAM_FILES = "D:\\Program Files";

async function runPackagedUpdateCli({
  t,
  markerKind,
  symlinkMarker = false,
  sea = true,
  plantUntrustedMarkers = false,
  machineFailure = false,
} = {}) {
  const root = mkdtempSync(join(env.dir, "cli-pkg-gate-"));
  const home = join(root, "home");
  const cfg = join(root, "config");
  const cwd = join(root, "work");
  const hostProgramFiles = join(root, "Program Files");
  const pkgDir = join(hostProgramFiles, "aiand");
  const sysroot = join(root, "sysroot");
  const regLog = join(root, "reg.log");
  const cache = join(cfg, "update-check.json");

  for (const dir of [home, cfg, cwd, pkgDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(regLog, "");

  const fakeExe = `${VIRTUAL_PROGRAM_FILES}\\aiand\\aiand.exe`;
  writeFileSync(join(pkgDir, "aiand.exe"), "stub");

  if (markerKind !== undefined) {
    const markerFile = join(pkgDir, PACKAGE_MARKER);
    if (symlinkMarker) {
      const target = join(root, "outside-marker.json");
      writeFileSync(target, JSON.stringify({ package: markerKind, version: VERSION }));
      if (!fileSymlinkOrSkip(t, target, markerFile)) return undefined;
    } else {
      writeFileSync(markerFile, JSON.stringify({ package: markerKind, version: VERSION }));
    }
  }

  if (plantUntrustedMarkers) {
    const payload = JSON.stringify({ package: "msi", version: VERSION });
    writeFileSync(join(cwd, PACKAGE_MARKER), payload);
    writeFileSync(join(cfg, PACKAGE_MARKER), payload);
  }

  writeFileSync(
    cache,
    `${JSON.stringify({
      checkedAt: Date.now(),
      ok: true,
      latest: newerVersion(VERSION),
    })}\n`,
  );
  const cacheBefore = readFileSync(cache);

  plantWindowsTools(sysroot, {
    "System32/reg.exe": `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(regLog)}, process.argv.slice(2).join(" ") + "\\n");
const hive = process.argv[3];
if (hive === ${JSON.stringify(WINDOWS_USER_POLICY_KEY)}) process.exit(1);
if (hive === ${JSON.stringify(WINDOWS_MACHINE_POLICY_KEY)}) {
  if (${JSON.stringify(machineFailure)}) process.exit(2);
  process.exit(1);
}
process.exit(2);
`,
  });

  const result = await runCli(["config", "path"], {
    cwd,
    env: cliEnv({
      AIAND_HOME: home,
      AIAND_CONFIG_DIR: cfg,
      AIAND_API_KEY: undefined,
      AIAND_TEST_PLATFORM: "win32",
      AIAND_TEST_SEA_EXEC: fakeExe,
      AIAND_TEST_SEA_HOST_ROOT: hostProgramFiles,
      AIAND_TEST_SEA_VIRTUAL_ROOT: VIRTUAL_PROGRAM_FILES,
      AIAND_TEST_SEA: sea ? "1" : undefined,
      AIAND_UPDATE_CHECK: undefined,
      CI: undefined,
      HOME: home,
      NO_COLOR: "1",
      NO_UPDATE_CHECK: undefined,
      NODE_OPTIONS: [
        process.env.NODE_OPTIONS,
        FAKE_PLATFORM_PRELOAD,
        FAKE_TTY_PRELOAD,
        FAKE_SEA_PRELOAD,
      ]
        .filter(Boolean)
        .join(" "),
      PATH: hermeticPath(dirname(process.execPath)),
      ProgramFiles: VIRTUAL_PROGRAM_FILES,
      USERPROFILE: home,
      ...systemRootEnv(sysroot),
    }),
  });

  return {
    cacheAfter: readFileSync(cache),
    cacheBefore,
    regLog: readFileSync(regLog, "utf8"),
    result,
  };
}

describe("package-marker update gate through the real CLI entry point (dist/index.js)", () => {
  test("skips checkForUpdate when a package marker sits beside the SEA executable", async () => {
    for (const markerKind of ["msi", "msix"]) {
      const run = await runPackagedUpdateCli({ markerKind, machineFailure: true });
      assert.equal(run.result.code, 0, run.result.stderr);
      assert.doesNotMatch(run.result.stderr, /Update available/);
      assert.equal(run.regLog, "", `${markerKind} install must skip checkForUpdate`);
      assert.deepEqual(run.cacheAfter, run.cacheBefore);
    }
  });

  test("shows the cached update notice when no package marker is beside the SEA executable", async () => {
    const run = await runPackagedUpdateCli();
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.ok(
      run.result.stderr.includes(`Update available: v${VERSION} → v${newerVersion(VERSION)}`),
      run.result.stderr,
    );
    assert.notEqual(run.regLog, "");
  });

  test("ignores package markers planted in cwd or AIAND_CONFIG_DIR", async () => {
    const run = await runPackagedUpdateCli({ plantUntrustedMarkers: true });
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.ok(
      run.result.stderr.includes(`Update available: v${VERSION} → v${newerVersion(VERSION)}`),
      run.result.stderr,
    );
  });

  test("ignores a package marker beside a non-SEA node executable", async () => {
    const run = await runPackagedUpdateCli({ markerKind: "msi", sea: false });
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.ok(
      run.result.stderr.includes(`Update available: v${VERSION} → v${newerVersion(VERSION)}`),
      run.result.stderr,
    );
  });

  test("ignores a symlinked package marker beside the executable", async (t) => {
    const run = await runPackagedUpdateCli({ t, markerKind: "msi", symlinkMarker: true });
    if (run === undefined) return;
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.ok(
      run.result.stderr.includes(`Update available: v${VERSION} → v${newerVersion(VERSION)}`),
      run.result.stderr,
    );
  });

  test("an unreadable managed policy fails the command on a non-package install", async () => {
    const run = await runPackagedUpdateCli({ machineFailure: true });
    assert.equal(run.result.code, 1, run.result.stderr);
    assert.ok(
      run.result.stderr.includes(
        'Managed policy "HKLM\\Software\\Policies\\aiand\\cli" could not be read with reg.exe.',
      ),
      run.result.stderr,
    );
    assert.doesNotMatch(run.result.stderr, /Update available/);
  });
});
