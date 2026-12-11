// Test-only preload: simulate a packaged SEA executable at AIAND_TEST_SEA_EXEC
// so subprocess tests can exercise dist/index.js's package-marker gate without
// building a full Node SEA binary.
import { readFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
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
  if (process.env.AIAND_TEST_SEA === "1") {
    delete process.env.AIAND_TEST_SEA;
    const require = createRequire(import.meta.url);
    const sea = require("node:sea");
    const pkgJson = readFileSync(
      fileURLToPath(new URL("../package.json", import.meta.url)),
      "utf8",
    );
    const piGuard = readFileSync(
      fileURLToPath(new URL("../dist/agents/pi/guard.js", import.meta.url)),
      "utf8",
    );
    sea.isSea = () => true;
    sea.getAsset = (key, encoding) => {
      if (key === "package.json") return encoding ? pkgJson : Buffer.from(pkgJson);
      if (key === "pi-guard.mjs") return encoding ? piGuard : Buffer.from(piGuard);
      throw new Error(`unexpected SEA asset ${key}`);
    };
    syncBuiltinESMExports();
  }
}
