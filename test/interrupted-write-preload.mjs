// Side-effect-only child preload for interrupted-write.test.mjs. It patches the
// mutable node:fs/promises default object, then republishes the named ESM exports
// imported by dist/fsutil.js. Production sources and ordinary CLI runs are untouched.
import { readFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

const input = process.env.AIAND_TEST_INTERRUPT_WRITE;

if (input) {
  const selection = JSON.parse(input);
  const { seed, verb, writeIndex, boundary, mode } = selection;
  const realOpen = fsPromises.open;
  const realRename = fsPromises.rename;
  const atomicTemp = new RegExp(`^\\.${process.pid}-[0-9a-f]{12}\\.tmp$`);
  const writes = new Map();
  let nextWriteIndex = 0;

  const selected = (index, at) => mode !== "record" && index === writeIndex && at === boundary;

  const report = (message) => {
    if (process.connected && typeof process.send === "function") process.send(message);
  };

  const reportBoundary = (index, at, tempPath, extra = {}) => {
    if (mode === "record" || selected(index, at)) {
      report({ kind: "boundary", seed, verb, writeIndex: index, boundary: at, tempPath, ...extra });
    }
  };

  const hold = () =>
    new Promise(() => {
      // An unresolved promise alone does not keep Node's event loop alive once
      // the pending fs operation has no handle of its own (notably open/after-rename).
      setInterval(() => undefined, 60_000);
    });

  const priorBytes = (path) => {
    try {
      return readFileSync(path);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };

  fsPromises.open = async function interruptedOpen(path, ...rest) {
    const isAtomicTemp = typeof path === "string" && atomicTemp.test(basename(path));
    if (!isAtomicTemp) return realOpen.call(this, path, ...rest);

    const index = nextWriteIndex++;
    writes.set(path, index);
    reportBoundary(index, "open", path);
    if (selected(index, "open") && mode === "hold") await hold();
    const handle = await realOpen.call(this, path, ...rest);
    const realWriteFile = handle.writeFile;
    const realSync = handle.sync;

    handle.writeFile = async function interruptedWriteFile(...args) {
      reportBoundary(index, "write", path);
      if (selected(index, "write") && mode === "hold") await hold();
      if (selected(index, "write") && mode === "enospc") {
        throw Object.assign(new Error("simulated disk-full temporary-file write"), {
          code: "ENOSPC",
        });
      }
      return realWriteFile.apply(this, args);
    };
    handle.sync = async function interruptedSync(...args) {
      reportBoundary(index, "sync", path);
      if (selected(index, "sync") && mode === "hold") await hold();
      return realSync.apply(this, args);
    };
    return handle;
  };

  fsPromises.rename = async function interruptedRename(tempPath, destination, ...rest) {
    const index = typeof tempPath === "string" ? writes.get(tempPath) : undefined;
    if (index === undefined) return realRename.call(this, tempPath, destination, ...rest);

    const oldBytes = priorBytes(destination);
    const newBytes = readFileSync(tempPath);
    if (mode === "record") {
      report({
        kind: "rename",
        seed,
        verb,
        writeIndex: index,
        destination,
        tempPath,
        oldBytes: oldBytes === null ? null : oldBytes.toString("base64"),
        newBytes: newBytes.toString("base64"),
      });
    }

    if (mode === "direct-chunk" && selected(index, "before-rename")) {
      const handle = await realOpen(destination, "w");
      try {
        await handle.writeFile(newBytes.subarray(0, 1));
        report({
          kind: "boundary",
          seed,
          verb,
          writeIndex: index,
          boundary: "before-rename",
          tempPath,
          destination,
          mutated: true,
        });
        await hold();
        // Deliberately unreachable while the parent owns the interrupted child:
        // the pending wrapper is killed before the rest can become a full write.
        await handle.writeFile(newBytes.subarray(1));
        await handle.sync();
      } finally {
        await handle.close();
      }
      return;
    }

    reportBoundary(index, "before-rename", tempPath, { destination });
    if (selected(index, "before-rename") && mode === "hold") await hold();
    await realRename.call(this, tempPath, destination, ...rest);
    reportBoundary(index, "after-rename", tempPath, { destination });
    if (selected(index, "after-rename") && mode === "hold") await hold();
  };

  syncBuiltinESMExports();
}
