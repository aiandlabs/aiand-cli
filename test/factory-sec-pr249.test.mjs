// Regression tests for the prebuilt (SEA) paths in PR #249: what the Codex
// launcher bakes, where the Pi guard extension is written, and which binary
// the update hint treats as an installer install.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resolveAuthLauncher } from "../dist/agents/codex/adapter.js";
import { PI_KEY_EXPORT_GUARD_PATH } from "../dist/agents/pi/guard.js";
import { ensurePiKeyExportGuardPath, PI_GUARD_CONFIG_FILE } from "../dist/agents/pi/guard-path.js";
import { updateInstallHint } from "../dist/index.js";

const POSIX = process.platform !== "win32";

test("SEA launcher must not trust executable inside git work tree", () => {
  const base = mkdtempSync(join(tmpdir(), "aiand-sec-git-"));
  try {
    mkdirSync(join(base, ".git"));
    const execPath = join(base, "aiand-linux-x64");
    writeFileSync(execPath, "");
    chmodSync(execPath, 0o755);
    const result = resolveAuthLauncher("linux", () => null, { execPath, entry: "", sea: true });
    assert.equal(
      result,
      null,
      `expected null for git work tree executable, got ${JSON.stringify(result)}`,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("SEA launcher must not trust executable deep inside shared temp", { skip: !POSIX }, () => {
  // A real /tmp path, not the harness's private TMPDIR: a file several levels
  // under /tmp is still inside the shared temp directory.
  const base = `/tmp/aiand-sec-shared-${process.pid}-${Date.now()}`;
  const deep = join(base, "a", "b");
  mkdirSync(deep, { recursive: true });
  const execPath = join(deep, "aiand-linux-x64");
  writeFileSync(execPath, "");
  chmodSync(execPath, 0o755);
  try {
    const result = resolveAuthLauncher("linux", () => null, { execPath, entry: "", sea: true });
    assert.equal(
      result,
      null,
      `expected null for deep shared-temp executable, got ${JSON.stringify(result)}`,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a SEA binary inside a sticky world-writable directory is not trusted", {
  skip: !POSIX,
}, () => {
  const base = mkdtempSync(join(tmpdir(), "aiand-sec1-"));
  try {
    const evil = join(base, "evil");
    mkdirSync(evil);
    chmodSync(evil, 0o1777);
    const sub = join(evil, "subdir");
    mkdirSync(sub);
    chmodSync(sub, 0o755);
    const fakeExec = join(sub, "aiand");
    writeFileSync(fakeExec, "");
    chmodSync(fakeExec, 0o755);
    if ((statSync(evil).mode & 0o1000) === 0) return; // sticky bit not kept by this filesystem
    // The shared temp roots are lifted so only the sticky directory decides.
    const result = resolveAuthLauncher("linux", () => null, {
      execPath: fakeExec,
      entry: "/fake/index.js",
      sea: true,
      sharedTempRoots: [],
    });
    assert.equal(
      result,
      null,
      `expected SEA binary under ${evil} to be rejected, got ${JSON.stringify(result)}`,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("codex SEA launcher rejects binaries under shared temp subdirectories", {
  skip: !POSIX,
}, () => {
  const baseTmp = mkdtempSync(join(tmpdir(), "codex-launcher-test-"));
  try {
    chmodSync(baseTmp, 0o1777);
    const b = join(baseTmp, "a", "b");
    mkdirSync(b, { recursive: true, mode: 0o755 });
    const execPath = join(b, "aiand-linux-x64");
    writeFileSync(execPath, "");
    chmodSync(execPath, 0o755);
    const result = resolveAuthLauncher("linux", () => null, {
      execPath,
      entry: "/index.js",
      sea: true,
      sharedTempRoots: [],
    });
    assert.equal(result, null);
  } finally {
    rmSync(baseTmp, { recursive: true, force: true });
  }
});

test("pi guard is not blocked by directory at target", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "factory-sec-2-"));
  mkdirSync(join(configDir, "pi-guard.mjs"), { recursive: true });
  try {
    const result = await ensurePiKeyExportGuardPath({
      sea: true,
      configDir,
      readAsset: () => "export default {}",
    });
    assert.equal(result, join(configDir, "pi-guard.mjs"));
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

test("pi guard must not materialize when ancestor is group-writable", {
  skip: !POSIX,
}, async () => {
  const base = mkdtempSync(join(tmpdir(), "aiand-sec-guard-"));
  try {
    const parent = join(base, "parent");
    mkdirSync(parent);
    chmodSync(parent, 0o777);
    const configDir = join(parent, "config");
    mkdirSync(configDir);
    chmodSync(configDir, 0o700);
    const result = await ensurePiKeyExportGuardPath({
      sea: true,
      configDir,
      readAsset: () => "export default () => {}",
    });
    assert.equal(result, PI_KEY_EXPORT_GUARD_PATH);
    assert.equal(existsSync(join(configDir, PI_GUARD_CONFIG_FILE)), false);
    // A SEA binary ships no guard file on disk: no path at all, never a missing one.
    assert.equal(
      await ensurePiKeyExportGuardPath({
        sea: true,
        configDir,
        readAsset: () => "export default () => {}",
        shippedGuardPath: null,
      }),
      null,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("pi guard materialization refuses a config dir inside a world-writable parent", {
  skip: !POSIX,
}, async () => {
  const baseTmp = mkdtempSync(join(tmpdir(), "guard-test-"));
  try {
    const parent = join(baseTmp, "writable-parent");
    mkdirSync(parent, { recursive: true });
    chmodSync(parent, 0o777);
    const cfg = join(parent, "aiand");
    mkdirSync(cfg);
    chmodSync(cfg, 0o700);
    const result = await ensurePiKeyExportGuardPath({
      sea: true,
      configDir: cfg,
      readAsset: () => "guard content",
    });
    assert.equal(result, PI_KEY_EXPORT_GUARD_PATH);
    assert.equal(existsSync(join(cfg, PI_GUARD_CONFIG_FILE)), false);
  } finally {
    rmSync(baseTmp, { recursive: true, force: true });
  }
});

test("a standalone SEA binary in ~/.aiand/cli is not treated as an installer checkout", () => {
  const hint = updateInstallHint({
    platform: "linux",
    execPath: "/srv/u/.aiand/cli/aiand",
    launched: "/srv/u/.aiand/cli/aiand",
    sea: true,
    home: "/srv/u",
  });
  assert.equal(hint, "npm install -g @aiand/cli@latest");
});

test("update hint does not trust UNC home to validate installer root", () => {
  const hint = updateInstallHint({
    platform: "win32",
    execPath: "C:\\Users\\attacker\\.aiand\\cli\\aiand.exe",
    sea: true,
    home: "\\\\evil\\share",
  });
  assert.equal(hint, "npm install -g @aiand/cli@latest");
});
