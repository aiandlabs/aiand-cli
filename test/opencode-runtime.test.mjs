import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import {
  CLOSED_URL,
  FAKE_API_KEY,
  harnessEnv,
  plantWindowsTools,
  runCli,
  seedCatalogCache,
} from "./helpers.mjs";

// #375
test("aiand opencode and run-agent refuse an unprovisioned Windows ripgrep download, then launch after setup", {
  skip: process.platform !== "win32",
}, async () => {
  for (const args of [
    ["opencode", "run", "hi"],
    ["run-agent", "opencode", "--", "run", "hi"],
  ]) {
    const root = mkdtempSync(join(tmpdir(), "aiand-opencode-windows-ripgrep-"));
    try {
      const home = join(root, "home");
      const cfg = join(root, "config");
      const bin = join(root, "bin");
      const capture = join(root, "capture");
      const networkLog = join(root, "external-network.log");
      const cachedRipgrep = join(home, ".cache", "opencode", "bin", "rg.exe");
      mkdirSync(home, { recursive: true });
      seedCatalogCache(cfg, { baseUrl: CLOSED_URL, apiKey: FAKE_API_KEY });
      plantWindowsTools(bin, {
        "opencode.exe": `
const fs = await import("node:fs");
const capture = process.env.AIAND_CAPTURE;
fs.appendFileSync(capture + ".invocations", JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[2] === "--version") {
  process.stdout.write("opencode v2.3.0\\n");
  process.exit(0);
}
fs.writeFileSync(capture + ".args", process.argv.slice(2).join("\\n") + "\\n");
process.exit(42);
`,
      });

      // Only the local agent fixture is on PATH. In particular, the shared
      // setup.mjs stub directory (and its provisioned rg.exe) is absent.
      const env = {
        ...harnessEnv(),
        AIAND_HOME: join(root, "cli-home"),
        XDG_CACHE_HOME: join(home, ".cache"),
        AIAND_CONFIG_DIR: cfg,
        AIAND_API_KEY: FAKE_API_KEY,
        AIAND_KEY_STORAGE: "plaintext",
        AIAND_ALLOW_KEY_TO: CLOSED_URL,
        AIAND_AUTH_URL: CLOSED_URL,
        AIAND_BASE_URL: CLOSED_URL,
        AIAND_CAPTURE: capture,
        AIAND_TEST_NET_LOG: networkLog,
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        PATH: bin,
        PATHEXT: ".EXE",
      };
      assert.ok(!env.PATH.split(delimiter).includes(process.env.AIAND_TEST_STUB_BIN));
      assert.equal(existsSync(cachedRipgrep), false);

      const unrelatedBin = join(env.AIAND_HOME, ".cache", "opencode", "bin");
      mkdirSync(unrelatedBin, { recursive: true });
      writeFileSync(join(unrelatedBin, "rg.exe"), "unrelated cache fixture");
      const cold = await runCli(args, { env, cwd: root, timeoutMs: 30_000 });
      assert.equal(cold.code, 1, cold.stderr);
      assert.match(`${cold.stdout}\n${cold.stderr}`, /rg\.exe/);
      assert.match(`${cold.stdout}\n${cold.stderr}`, /PATH/);
      assert.equal(existsSync(`${capture}.args`), false, "OpenCode captured no arguments");
      assert.equal(existsSync(`${capture}.invocations`), false, "OpenCode never ran");
      assert.equal(existsSync(networkLog), false, "no non-loopback connection was attempted");

      // A regular file is sufficient: the preflight must detect, never run it.
      writeFileSync(join(bin, "rg.exe"), "provisioned test fixture; never executed\r\n");
      const provisioned = await runCli(args, { env, cwd: root, timeoutMs: 30_000 });
      assert.equal(provisioned.code, 42, provisioned.stderr);
      const childArgs = readFileSync(`${capture}.args`, "utf8").trim().split(/\r?\n/);
      assert.deepEqual(childArgs.slice(-2), ["run", "hi"]);
      assert.equal(existsSync(networkLog), false, "no non-loopback connection was attempted");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
