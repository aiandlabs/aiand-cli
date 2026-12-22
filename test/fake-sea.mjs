// Test-only preload: simulate a packaged SEA executable at AIAND_TEST_SEA_EXEC
// so subprocess tests can exercise dist/index.js's package-marker gate without
// building a full Node SEA binary. AIAND_TEST_SEA_VIRTUAL_ROOT and
// AIAND_TEST_SEA_HOST_ROOT optionally map a Windows-shaped install root to an
// isolated host fixture; only the package-install filesystem calls use it.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.AIAND_TEST_SEA_EXEC !== undefined) {
  const execPath = process.env.AIAND_TEST_SEA_EXEC;
  delete process.env.AIAND_TEST_SEA_EXEC;
  Object.defineProperty(process, "execPath", {
    value: execPath,
    writable: true,
    enumerable: true,
    configurable: true,
  });

  const require = createRequire(import.meta.url);
  const fs = require("node:fs");
  if (process.env.AIAND_TEST_SEA === "1") {
    delete process.env.AIAND_TEST_SEA;
    const sea = require("node:sea");
    const pkgJson = fs.readFileSync(
      fileURLToPath(new URL("../package.json", import.meta.url)),
      "utf8",
    );
    const piGuard = fs.readFileSync(
      fileURLToPath(new URL("../dist/agents/pi/guard.js", import.meta.url)),
      "utf8",
    );
    sea.isSea = () => true;
    sea.getAsset = (key, encoding) => {
      if (key === "package.json") return encoding ? pkgJson : Buffer.from(pkgJson);
      if (key === "pi-guard.mjs") return encoding ? piGuard : Buffer.from(piGuard);
      throw new Error(`unexpected SEA asset ${key}`);
    };
  }

  const virtualRoot = process.env.AIAND_TEST_SEA_VIRTUAL_ROOT;
  const hostRoot = process.env.AIAND_TEST_SEA_HOST_ROOT;
  delete process.env.AIAND_TEST_SEA_VIRTUAL_ROOT;
  delete process.env.AIAND_TEST_SEA_HOST_ROOT;
  if (virtualRoot !== undefined && hostRoot !== undefined) {
    const realpath = fs.realpathSync;
    const lstat = fs.lstatSync;
    const readFile = fs.readFileSync;
    const normalizeVirtual = (path) => path.replaceAll("/", "\\").replace(/\\+$/, "");
    const virtualBase = normalizeVirtual(virtualRoot);
    const virtualKey = virtualBase.toLowerCase();
    const resolvedHostRoot = realpath(hostRoot);
    const normalizeHost = (path) => {
      const normalized = sep === "\\" ? path.replaceAll("/", "\\") : path;
      return sep === "\\" ? normalized.toLowerCase() : normalized;
    };
    const hostRoots = [...new Set([hostRoot, resolvedHostRoot])].map((root) => ({
      root,
      key: normalizeHost(root),
    }));

    const toHost = (path) => {
      if (typeof path !== "string") return path;
      const candidate = normalizeVirtual(path);
      const key = candidate.toLowerCase();
      if (key === virtualKey) return hostRoot;
      if (!key.startsWith(`${virtualKey}\\`)) return path;
      return join(hostRoot, ...candidate.slice(virtualBase.length + 1).split("\\"));
    };
    const toVirtual = (path) => {
      if (typeof path !== "string") return path;
      const key = normalizeHost(path);
      for (const { root, key: rootKey } of hostRoots) {
        if (key === rootKey) return virtualBase;
        if (key.startsWith(`${rootKey}${sep}`)) {
          return `${virtualBase}${path.slice(root.length).replaceAll(sep, "\\")}`;
        }
      }
      return path;
    };

    fs.realpathSync = (path, ...args) => {
      const mapped = toHost(path);
      const resolved = realpath(mapped, ...args);
      return mapped === path ? resolved : toVirtual(resolved);
    };
    fs.lstatSync = (path, ...args) => lstat(toHost(path), ...args);
    fs.readFileSync = (path, ...args) => readFile(toHost(path), ...args);
  }
  syncBuiltinESMExports();
}
