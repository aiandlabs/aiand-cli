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
  }
});

test("a renamed standalone binary matches when it is the exact absolute command recorded by on", () => {
  const older = join(dir, "v1", "aiand-darwin-arm64");
  const unrelated = join(dir, "v0", "aiand-darwin-arm64");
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
});
