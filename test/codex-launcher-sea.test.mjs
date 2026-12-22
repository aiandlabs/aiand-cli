// Codex auth-command ownership inside a SEA binary. node:sea and
// process.execPath are faked in this process, so it gets its own file.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const sea = createRequire(import.meta.url)("node:sea");
sea.isSea = () => true;
syncBuiltinESMExports();

const dir = mkdtempSync(join(tmpdir(), "aiand-codex-sea-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const running = join(dir, "bin", "my-aiand");
mkdirSync(join(dir, "bin"));
writeFileSync(running, "");
const realExecPath = process.execPath;
Object.defineProperty(process, "execPath", { value: running, configurable: true, writable: true });
after(() => {
  process.execPath = realExecPath;
});

const { authArguments } = await import("../dist/agents/codex/launcher.js");
const ARGS = ["key", "export", "--for", "https://api.aiand.com"];

test("a renamed copy of the running SEA binary is recognised as aiand", () => {
  assert.deepEqual(authArguments({ command: running, args: ARGS }), ARGS);
});

test("another file with the same name, or a link to the binary, is not", () => {
  const other = join(dir, "other", "my-aiand");
  mkdirSync(join(dir, "other"));
  writeFileSync(other, "");
  assert.equal(authArguments({ command: other, args: ARGS }), undefined);
  assert.equal(authArguments({ command: "my-aiand", args: ARGS }), undefined);
  if (process.platform !== "win32") {
    const link = join(dir, "other", "link-aiand");
    symlinkSync(running, link);
    assert.equal(authArguments({ command: link, args: ARGS }), undefined);
    // // #249: a user-owned symlink ancestor reaching the binary must not match either.
    const linkDir = join(dir, "link-bin");
    symlinkSync(join(dir, "bin"), linkDir);
    assert.equal(authArguments({ command: join(linkDir, "my-aiand"), args: ARGS }), undefined);
  }
});

test("a renamed standalone binary matches when it is the exact absolute command recorded by on", () => {
  const win = process.platform === "win32";
  // Use /usr/... on POSIX: /opt is group/world-writable on GitHub's ubuntu-latest runners,
  // so isSafePosixRecordedCommand intentionally refuses paths under it.
  const older = win ? "C:\\Users\\me\\v1\\aiand-win32-x64.exe" : "/usr/aiand/v1/aiand-darwin-arm64";
  const unrelated = win
    ? "C:\\Users\\me\\v0\\aiand-win32-x64.exe"
    : "/usr/aiand/v0/aiand-darwin-arm64";
  assert.deepEqual(authArguments({ command: older, args: ARGS }, older), ARGS);
  assert.equal(authArguments({ command: unrelated, args: ARGS }, older), undefined);
  assert.equal(
    authArguments({ command: "aiand-darwin-arm64", args: ARGS }, "aiand-darwin-arm64"),
    undefined,
  );
  // Windows Node installs record node.exe; authArguments must still strip dist/index.js
  // and refuse arbitrary node commands.
  const winNode = "C:\\Program Files\\nodejs\\node.exe";
  const winEntry = "D:\\a\\aiand-cli\\dist\\index.js";
  assert.deepEqual(authArguments({ command: winNode, args: [winEntry, ...ARGS] }, winNode), ARGS);
  assert.equal(authArguments({ command: winNode, args: ["-e", "1", ...ARGS] }, winNode), undefined);

  // // #249: recordedCommand must reject Node variants, shells/interpreters,
  // script extensions, unrelated binaries, UNC/traversal/ADS/control paths, and shared temp.
  for (const bad of [
    "C:\\Program Files\\nodejs\\nodejs.exe",
    "C:\\Program Files\\nodejs\\node22.exe",
    "C:\\Program Files\\nodejs\\node.com",
    "C:\\Program Files\\nodejs\\node.exe.",
    "C:\\Program Files\\nodejs\\node.exe ",
    "C:\\Windows\\System32\\cmd.exe",
    "C:\\Users\\me\\aiand-shim.cmd",
    "C:\\Users\\me\\aiand-shim.ps1",
    "C:\\Users\\me\\Downloads\\aiand-win32-x64.exe:ads",
    "C:\\Users\\me\\..\\evil\\aiand-win32-x64.exe",
    "C:\\Users\\me\\.. \\evil\\aiand-win32-x64.exe",
    "\\\\evil\\share\\aiand-win32-x64.exe",
    "\\aiand-win32-x64.exe",
    "C:\\",
    "/usr/bin/nodejs",
    "/usr/bin/node22",
    "/usr/bin/node-aiand",
    "/bin/sh",
    "/usr/bin/python3",
    "/usr/bin/custom-auth",
    "/usr/bin/aiand-wrapper.sh",
    "//evil/share/aiand-linux-x64",
    "/usr/../tmp/aiand-linux-x64",
    "/tmp/aiand-linux-x64",
    "/var/tmp/aiand-linux-x64",
    "/usr/aiand-linux-x64\0",
    "/",
  ]) {
    assert.equal(
      authArguments({ command: bad, args: ARGS }, bad),
      undefined,
      `recordedCommand must reject ${JSON.stringify(bad)}`,
    );
  }
});
