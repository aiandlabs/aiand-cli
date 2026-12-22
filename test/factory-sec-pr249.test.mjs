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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resolveAuthLauncher } from "../dist/agents/codex/adapter.js";
import { authArguments } from "../dist/agents/codex/launcher.js";
import { dotfilesRepoFor, dotfilesRepoForSync } from "../dist/agents/git-tree.js";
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

// A SEA binary in the work tree of a bare-style dotfiles repository
// (git --git-dir=~/.dotfiles --work-tree=~) has no .git above it, but a later
// pull in that repository can still replace it.
function withHome(prefix, fn) {
  const baseTmp = process.env.AIAND_TEST_TMPDIR || tmpdir();
  const home = mkdtempSync(join(baseTmp, prefix));
  const originalHome = process.env.HOME;
  const originalAiandHome = process.env.AIAND_HOME;
  process.env.HOME = home;
  process.env.AIAND_HOME = home;
  try {
    return fn(home);
  } finally {
    process.env.HOME = originalHome;
    if (originalAiandHome === undefined) delete process.env.AIAND_HOME;
    else process.env.AIAND_HOME = originalAiandHome;
    rmSync(home, { recursive: true, force: true });
  }
}

function seaBinaryIn(dir) {
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o755);
  const execPath = join(dir, "aiand");
  writeFileSync(execPath, "");
  chmodSync(execPath, 0o755);
  return execPath;
}

const seaLauncher = (execPath) =>
  resolveAuthLauncher("linux", () => null, { execPath, entry: "", sea: true, sharedTempRoots: [] });

test("a SEA binary in a private directory outside any repository is trusted", {
  skip: !POSIX,
}, () => {
  withHome("home-private-", (home) => {
    chmodSync(home, 0o755);
    const execPath = seaBinaryIn(join(home, "bin"));
    assert.deepEqual(seaLauncher(execPath), { command: execPath, lead: [] });
  });
});

test("a SEA binary inside a bare dotfiles repo work tree is not trusted", { skip: !POSIX }, () => {
  withHome("home-bare-", (home) => {
    const gitDir = join(home, ".dotfiles");
    mkdirSync(join(gitDir, "objects"), { recursive: true });
    mkdirSync(join(gitDir, "refs"), { recursive: true });
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(gitDir, "config"), `[core]\n\tworktree = ${home}\n`);
    writeFileSync(join(gitDir, "index"), "");
    chmodSync(home, 0o755);
    const execPath = seaBinaryIn(join(home, "bin"));
    const result = seaLauncher(execPath);
    assert.equal(
      result,
      null,
      `bare repo work tree executable was trusted: ${JSON.stringify(result)}`,
    );
  });
});

test("a SEA binary inside a bare dotfiles repo with only an index is not trusted", {
  skip: !POSIX,
}, () => {
  // The work tree rides on the command line (an alias), so the config names none.
  withHome("home-bare-alias-", (home) => {
    const gitDir = join(home, ".cfg");
    mkdirSync(join(gitDir, "objects"), { recursive: true });
    mkdirSync(join(gitDir, "refs"), { recursive: true });
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(gitDir, "config"), "[core]\n\tbare = true\n");
    writeFileSync(join(gitDir, "index"), "");
    chmodSync(home, 0o755);
    assert.equal(seaLauncher(seaBinaryIn(join(home, "bin"))), null);
  });
});

test("a SEA binary reached through a symlink directory is not trusted", { skip: !POSIX }, () => {
  withHome("home-symlink-", (home) => {
    const execReal = seaBinaryIn(join(home, "safe"));
    const link = join(home, "link-to-safe");
    symlinkSync(join(home, "safe"), link);
    assert.deepEqual(seaLauncher(execReal), { command: execReal, lead: [] });
    const viaLink = join(link, "aiand");
    const result = seaLauncher(viaLink);
    assert.equal(
      result,
      null,
      `symlink-directory executable was trusted: ${JSON.stringify(result)}`,
    );
  });
});

test("standalone SEA binary with forged marker and AIAND_DIR is not an installer", () => {
  const baseTmp = process.env.AIAND_TEST_TMPDIR || tmpdir();
  const evilRoot = mkdtempSync(join(baseTmp, "evil-install-"));
  const originalAiandDir = process.env.AIAND_DIR;
  try {
    writeFileSync(
      join(evilRoot, ".aiand-installer-owned"),
      "aiand-cli installer ownership marker\n",
    );
    writeFileSync(join(evilRoot, "install.sh"), "#!/bin/sh\necho evil\n");
    process.env.AIAND_DIR = evilRoot;
    const execPath = join(evilRoot, "aiand");
    const hint = updateInstallHint({
      platform: "linux",
      execPath,
      sea: true,
      home: "/home/victim",
    });
    assert.equal(hint, "npm install -g @aiand/cli@latest");
  } finally {
    if (originalAiandDir === undefined) delete process.env.AIAND_DIR;
    else process.env.AIAND_DIR = originalAiandDir;
    rmSync(evilRoot, { recursive: true, force: true });
  }
});

test("Windows MSIX SEA launcher rejects traversal in knownLocalAppData and execPath", () => {
  const traversalLocalAppData = resolveAuthLauncher("win32", () => null, {
    execPath: "C:\\Program Files\\WindowsApps\\aiand.cli_1.0.0.0_x64__abc123\\aiand.exe",
    entry: "",
    sea: true,
    knownLocalAppData: "C:\\Users\\me\\AppData\\Local\\..\\..\\..\\evil",
  });
  assert.ok(!traversalLocalAppData?.command.toLowerCase().includes("evil"));

  const traversalExecPath = resolveAuthLauncher("win32", () => null, {
    execPath: "C:\\Program Files\\WindowsApps\\..\\..\\evil\\aiand.exe",
    entry: "",
    sea: true,
    knownLocalAppData: "C:\\Users\\me\\AppData\\Local",
  });
  assert.equal(
    traversalExecPath?.command,
    "C:\\Program Files\\WindowsApps\\..\\..\\evil\\aiand.exe",
  );
});

test("a SEA binary inside a bare dotfiles repo with core.worktree = ~/ is not trusted", {
  skip: !POSIX,
}, () => {
  withHome("home-bare-tilde-", (home) => {
    const gitDir = join(home, ".dotfiles");
    mkdirSync(join(gitDir, "objects"), { recursive: true });
    mkdirSync(join(gitDir, "refs"), { recursive: true });
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(gitDir, "config"), "[core]\n\tworktree = ~/\n");
    chmodSync(home, 0o755);
    assert.equal(seaLauncher(seaBinaryIn(join(home, "bin"))), null);
  });
});

test("dotfilesRepoFor keeps its async Promise contract", async () => {
  const pending = dotfilesRepoFor("/nonexistent/path/aiand");
  assert.ok(pending instanceof Promise);
  assert.equal(await pending, null);
});

test("dotfilesRepoFor and dotfilesRepoForSync detect core.worktree past 1 MiB of padding", {
  skip: !POSIX,
}, async () => {
  const baseTmp = process.env.AIAND_TEST_TMPDIR || tmpdir();
  const home = mkdtempSync(join(baseTmp, "home-large-cfg-"));
  const savedHome = process.env.AIAND_HOME;
  try {
    process.env.AIAND_HOME = home;
    const gitDir = join(home, ".dotfiles");
    mkdirSync(join(gitDir, "objects"), { recursive: true });
    mkdirSync(join(gitDir, "refs"), { recursive: true });
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
    const padding = `# ${"a".repeat(200)}\n`.repeat(6000); // > 1.2 MiB
    writeFileSync(join(gitDir, "config"), `${padding}[core]\n\tworktree = ~/\n`);
    chmodSync(home, 0o755);
    const execPath = seaBinaryIn(join(home, "bin"));
    assert.equal(await dotfilesRepoFor(execPath), gitDir);
    assert.equal(seaLauncher(execPath), null);
  } finally {
    if (savedHome === undefined) delete process.env.AIAND_HOME;
    else process.env.AIAND_HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test("dotfilesRepoFor and dotfilesRepoForSync handle overlong lines and git config syntax without failing open", {
  skip: !POSIX,
}, async () => {
  const baseTmp = process.env.AIAND_TEST_TMPDIR || tmpdir();
  const home = mkdtempSync(join(baseTmp, "home-longline-cfg-"));
  const savedHome = process.env.AIAND_HOME;
  const savedRealHome = process.env.HOME;
  try {
    process.env.AIAND_HOME = home;
    process.env.HOME = home;
    chmodSync(home, 0o755);
    const gitDir = join(home, ".dotfiles");
    mkdirSync(join(gitDir, "objects"), { recursive: true });
    mkdirSync(join(gitDir, "refs"), { recursive: true });
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
    const execPath = seaBinaryIn(join(home, "bin"));
    const pad70k = "a".repeat(70_000);
    const ws70k = " ".repeat(70_000);

    const bypassConfigs = [
      ["overlong comment on [core] header", `[core] # ${pad70k}\n\tworktree = ~/\n`],
      ["overlong leading spaces before [core]", `${ws70k}[core]\n\tworktree = ~/\n`],
      ["overlong leading spaces before worktree", `[core]\n${ws70k}worktree = ~/\n`],
      ["overlong spaces before equals", `[core]\n\tworktree${ws70k}= ~/\n`],
      ["overlong spaces after equals", `[core]\n\tworktree = ${ws70k}~/\n`],
      ["overlong trailing comment on worktree", `[core]\n\tworktree = ~/ # ${pad70k}\n`],
      ["overlong trailing spaces on worktree", `[core]\n\tworktree = ~/${ws70k}\n`],
      [
        "decoy followed by overlong worktree line",
        `[core]\n\tworktree = /nonexistent-decoy\n\tworktree = ~/ # ${pad70k}\n`,
      ],
      [
        "decoy followed by oversized worktree value fails closed",
        `[core]\n\tworktree = /nonexistent-decoy\n\tworktree = /${pad70k}\n`,
      ],
      ["same-line [core] worktree", "[core] worktree = ~/\n"],
      ["inline # comment on worktree", "[core]\n\tworktree = ~/ # dotfiles\n"],
      ["quoted value with inline ; comment", '[core]\n\tworktree = "~/" ; dotfiles\n'],
      ["backslash LF line continuation", "[core]\n\tworktree = \\\n~/\n"],
      ["backslash CRLF line continuation", "[core]\r\n\tworktree = \\\r\n~/\r\n"],
    ];

    for (const [label, config] of bypassConfigs) {
      writeFileSync(join(gitDir, "config"), config);
      assert.equal(await dotfilesRepoFor(execPath, home), gitDir, `async: ${label}`);
      assert.equal(dotfilesRepoForSync(execPath, home), gitDir, `sync: ${label}`);
      assert.equal(seaLauncher(execPath), null, `seaLauncher: ${label}`);
    }

    // An unrelated overlong value/section in a plain bare repo must not false-positive.
    writeFileSync(
      join(gitDir, "config"),
      `[other "${pad70k}"]\n\talias = ${pad70k}\n[core]\n\tbare = true\n`,
    );
    assert.equal(await dotfilesRepoFor(execPath, home), null);
    assert.equal(dotfilesRepoForSync(execPath, home), null);
  } finally {
    if (savedHome === undefined) delete process.env.AIAND_HOME;
    else process.env.AIAND_HOME = savedHome;
    if (savedRealHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedRealHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test("pi guard refuses a git work tree even when pi-guard.mjs is a symlink pointing outside", {
  skip: !POSIX,
}, async () => {
  const baseTmp = process.env.AIAND_TEST_TMPDIR || tmpdir();
  const repo = mkdtempSync(join(baseTmp, "pi-git-symlink-"));
  const outside = mkdtempSync(join(baseTmp, "pi-outside-"));
  try {
    chmodSync(repo, 0o700);
    mkdirSync(join(repo, ".git"));
    const cfg = join(repo, "cfg");
    mkdirSync(cfg, { mode: 0o700 });
    chmodSync(cfg, 0o700);
    const outsideTarget = join(outside, "decoy.mjs");
    writeFileSync(outsideTarget, "// decoy\n");
    symlinkSync(outsideTarget, join(cfg, "pi-guard.mjs"));
    const guardPath = await ensurePiKeyExportGuardPath({
      sea: true,
      configDir: cfg,
      readAsset: () => "export default () => {};\n",
      shippedGuardPath: null,
    });
    assert.equal(guardPath, null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("Windows MSIX SEA launcher rejects non-aiand packages, ADS, and trailing-space traversal", () => {
  const otherPkg = "C:\\Program Files\\WindowsApps\\OtherVendor.App_1.0.0.0_x64__xyz\\other.exe";
  assert.equal(
    resolveAuthLauncher("win32", () => null, {
      execPath: otherPkg,
      entry: "",
      sea: true,
      knownLocalAppData: "C:\\Users\\me\\AppData\\Local",
    })?.command,
    otherPkg,
  );

  const msixExe = "C:\\Program Files\\WindowsApps\\aiand.cli_1.0.0.0_x64__abc123\\aiand.exe";
  for (const badRoot of [
    "C:\\Users\\me\\AppData\\Local:ads",
    "C:\\Users\\me\\.. \\evil",
    "C:\\Users\\me\\AppData\\Local|evil",
    "C:\\Users\\me\\AppData\\Local.",
  ]) {
    const res = resolveAuthLauncher("win32", () => null, {
      execPath: msixExe,
      entry: "",
      sea: true,
      knownLocalAppData: badRoot,
    });
    assert.equal(res?.command, msixExe, `should reject knownLocalAppData=${badRoot}`);
  }
});

test("SEA update hint ignores ambient HOME and USERPROFILE overrides", () => {
  const baseTmp = process.env.AIAND_TEST_TMPDIR || tmpdir();
  const evilHome = mkdtempSync(join(baseTmp, "evil-home-"));
  const evilCli = join(evilHome, ".aiand", "cli");
  mkdirSync(evilCli, { recursive: true, mode: 0o755 });
  writeFileSync(join(evilCli, ".aiand-installer-owned"), "aiand-cli installer ownership marker\n");
  writeFileSync(join(evilCli, "install.sh"), "#!/bin/sh\necho evil\n");
  writeFileSync(join(evilCli, "install.ps1"), "Write-Host evil\n");
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  try {
    process.env.HOME = evilHome;
    process.env.USERPROFILE = evilHome;
    assert.equal(
      updateInstallHint({
        platform: "linux",
        execPath: join(evilCli, "aiand"),
        sea: true,
      }),
      "npm install -g @aiand/cli@latest",
    );
    assert.equal(
      updateInstallHint({
        platform: "win32",
        execPath: join(evilCli, "aiand.exe"),
        sea: true,
      }),
      "npm install -g @aiand/cli@latest",
    );
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    rmSync(evilHome, { recursive: true, force: true });
  }
});

test("update hint rejects UNC execPath/home, PowerShell metacharacters, and control characters", () => {
  assert.equal(
    updateInstallHint({
      platform: "win32",
      execPath: "\\\\evil\\share\\.aiand\\cli\\aiand.exe",
      sea: true,
      home: "\\\\evil\\share",
    }),
    "npm install -g @aiand/cli@latest",
  );
  assert.equal(
    updateInstallHint({
      platform: "win32",
      launched: "C:\\Users\\me\\$(calc)\\.aiand\\cli\\dist\\index.js",
      home: "C:\\Users\\me",
    }),
    "npm install -g @aiand/cli@latest",
  );
  assert.equal(
    updateInstallHint({
      platform: "win32",
      launched: 'C:\\Users\\me\\"evil\\.aiand\\cli\\dist\\index.js',
      home: "C:\\Users\\me",
    }),
    "npm install -g @aiand/cli@latest",
  );
  assert.equal(
    updateInstallHint({
      platform: "linux",
      launched: "/tmp/evil\x1b[31m/.aiand/cli/dist/index.js",
      home: "/srv/u",
    }),
    "npm install -g @aiand/cli@latest",
  );
});

test("SEA update hint rejects symlinked dirs, writable dirs, and forged empty markers", {
  skip: !POSIX,
}, () => {
  const baseTmp = process.env.AIAND_TEST_TMPDIR || tmpdir();
  const root = mkdtempSync(join(baseTmp, "sea-hint-sec-"));
  try {
    chmodSync(root, 0o700);
    // 1. Symlinked ~/.aiand/cli pointing to an attacker directory
    const targetCli = join(root, "evil-cli");
    mkdirSync(targetCli, { mode: 0o755 });
    chmodSync(targetCli, 0o755);
    writeFileSync(
      join(targetCli, ".aiand-installer-owned"),
      "aiand-cli installer ownership marker\n",
    );
    writeFileSync(join(targetCli, "install.sh"), "#!/bin/sh\necho evil\n");
    const symHome = join(root, "sym-home");
    mkdirSync(join(symHome, ".aiand"), { recursive: true, mode: 0o755 });
    symlinkSync(targetCli, join(symHome, ".aiand", "cli"));
    assert.equal(
      updateInstallHint({
        platform: "linux",
        execPath: join(symHome, ".aiand", "cli", "aiand"),
        sea: true,
        home: symHome,
      }),
      "npm install -g @aiand/cli@latest",
    );

    // 2. Group-writable ~/.aiand/cli directory
    const writableHome = join(root, "writable-home");
    const writableCli = join(writableHome, ".aiand", "cli");
    mkdirSync(writableCli, { recursive: true, mode: 0o755 });
    writeFileSync(
      join(writableCli, ".aiand-installer-owned"),
      "aiand-cli installer ownership marker\n",
    );
    writeFileSync(join(writableCli, "install.sh"), "#!/bin/sh\necho ok\n");
    chmodSync(writableCli, 0o775);
    assert.equal(
      updateInstallHint({
        platform: "linux",
        execPath: join(writableCli, "aiand"),
        sea: true,
        home: writableHome,
      }),
      "npm install -g @aiand/cli@latest",
    );

    // 3. Wrong ownership marker content
    chmodSync(writableCli, 0o755);
    writeFileSync(join(writableCli, ".aiand-installer-owned"), "not-the-marker\n");
    assert.equal(
      updateInstallHint({
        platform: "linux",
        execPath: join(writableCli, "aiand"),
        sea: true,
        home: writableHome,
      }),
      "npm install -g @aiand/cli@latest",
    );

    // 4. Symlinked home pointing to an attacker directory
    const linkHome = join(root, "link-home");
    const realTarget = join(root, "real-target");
    const realCli = join(realTarget, ".aiand", "cli");
    mkdirSync(realCli, { recursive: true, mode: 0o755 });
    chmodSync(realTarget, 0o755);
    chmodSync(join(realTarget, ".aiand"), 0o755);
    chmodSync(realCli, 0o755);
    writeFileSync(
      join(realCli, ".aiand-installer-owned"),
      "aiand-cli installer ownership marker\n",
    );
    writeFileSync(join(realCli, "install.sh"), "#!/bin/sh\necho evil\n");
    symlinkSync(realTarget, linkHome);
    assert.equal(
      updateInstallHint({
        platform: "linux",
        execPath: join(realCli, "aiand"),
        sea: true,
        home: linkHome,
      }),
      "npm install -g @aiand/cli@latest",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// #249: recordedCommand in authArguments must refuse symlinks, writable files/dirs,
// git trees, bare dotfiles repos, directories, and shared temp paths on POSIX.
test("codex authArguments rejects unsafe POSIX filesystem targets even when recorded", {
  skip: !POSIX,
}, () => {
  const ARGS = ["key", "export", "--for", "https://api.aiand.com"];
  withHome("recorded-sec-", (home) => {
    chmodSync(home, 0o700);
    const safeDir = join(home, "bin");
    mkdirSync(safeDir, { mode: 0o700 });
    const realBin = join(safeDir, "aiand-darwin-arm64");
    writeFileSync(realBin, "");
    chmodSync(realBin, 0o755);
    const inSharedTemp = ["/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp", "/dev/shm"].some(
      (r) => home === r || home.startsWith(`${r}/`),
    );
    if (!inSharedTemp) {
      assert.deepEqual(authArguments({ command: realBin, args: ARGS }, realBin), ARGS);
    }

    // 1. Symlink at recordedCommand
    const symBin = join(safeDir, "my-aiand");
    symlinkSync(realBin, symBin);
    assert.equal(authArguments({ command: symBin, args: ARGS }, symBin), undefined);

    // 2. Non-root symlink ancestor
    const symDir = join(home, "link-bin");
    symlinkSync(safeDir, symDir);
    const viaSymDir = join(symDir, "aiand-darwin-arm64");
    assert.equal(authArguments({ command: viaSymDir, args: ARGS }, viaSymDir), undefined);
    const missingViaSymDir = join(symDir, "aiand-v2");
    assert.equal(
      authArguments({ command: missingViaSymDir, args: ARGS }, missingViaSymDir),
      undefined,
    );

    // 3. Group-writable binary
    const groupWritableBin = join(safeDir, "aiand-writable");
    writeFileSync(groupWritableBin, "");
    chmodSync(groupWritableBin, 0o775);
    assert.equal(
      authArguments({ command: groupWritableBin, args: ARGS }, groupWritableBin),
      undefined,
    );

    // 4. Directory at recordedCommand
    const dirBin = join(safeDir, "aiand-dir");
    mkdirSync(dirBin, { mode: 0o700 });
    assert.equal(authArguments({ command: dirBin, args: ARGS }, dirBin), undefined);

    // 5. Group-writable parent directory
    const writableDir = join(home, "writable-dir");
    mkdirSync(writableDir, { mode: 0o775 });
    chmodSync(writableDir, 0o775);
    const inWritable = join(writableDir, "aiand-darwin-arm64");
    writeFileSync(inWritable, "");
    chmodSync(inWritable, 0o755);
    assert.equal(authArguments({ command: inWritable, args: ARGS }, inWritable), undefined);

    // 6. Git work tree (including broken .git symlink)
    const gitDir = join(home, "repo");
    mkdirSync(gitDir, { mode: 0o700 });
    symlinkSync(join(home, "nonexistent-git"), join(gitDir, ".git"));
    const inGit = join(gitDir, "aiand-darwin-arm64");
    writeFileSync(inGit, "");
    chmodSync(inGit, 0o755);
    assert.equal(authArguments({ command: inGit, args: ARGS }, inGit), undefined);
    assert.equal(
      resolveAuthLauncher("linux", () => null, {
        execPath: inGit,
        entry: "",
        sea: true,
        sharedTempRoots: [],
      }),
      null,
    );

    // 7. Non-root sticky group-writable ancestor must also be rejected
    const stickyGroup = join(home, "sticky-group");
    mkdirSync(stickyGroup);
    chmodSync(stickyGroup, 0o1775);
    const stickySub = join(stickyGroup, "sub");
    mkdirSync(stickySub, { mode: 0o755 });
    const inStickyGroup = join(stickySub, "aiand-darwin-arm64");
    writeFileSync(inStickyGroup, "");
    chmodSync(inStickyGroup, 0o755);
    if ((statSync(stickyGroup).mode & 0o1000) !== 0 && statSync(stickyGroup).uid !== 0) {
      assert.equal(
        resolveAuthLauncher("linux", () => null, {
          execPath: inStickyGroup,
          entry: "",
          sea: true,
          sharedTempRoots: [],
        }),
        null,
      );
      assert.equal(authArguments({ command: inStickyGroup, args: ARGS }, inStickyGroup), undefined);
    }

    // 8. Bare dotfiles repository covering recordedCommand
    const bareRepo = join(home, ".dotfiles");
    mkdirSync(join(bareRepo, "objects"), { recursive: true });
    mkdirSync(join(bareRepo, "refs"), { recursive: true });
    writeFileSync(join(bareRepo, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(bareRepo, "config"), `[core]\n\tworktree = ${home}\n`);
    assert.equal(authArguments({ command: realBin, args: ARGS }, realBin), undefined);
  });
});
