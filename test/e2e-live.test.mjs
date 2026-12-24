// The offline smoke needs only an installed opencode binary. The separate live
// end-to-end below points it at the production gateway, then `opencode run "…"`
// must return the expected word: no mocks, no offline catalog.
//
// The live test activates only when BOTH are present:
//   - AIAND_API_KEY (repo secret in CI, withheld on fork PRs), which
//     test/setup.mjs hands over as AIAND_TEST_LIVE_API_KEY
//   - the `opencode` binary on PATH (installed in CI per opencodeAdapter.install)
// Otherwise that test alone skips. The offline smoke skips only without the
// binary and never consults AIAND_API_KEY.
// Fork CI with a billed-out key skips the live assertion (balance is not a
// CLI failure). Official-repo CI still fails so an empty org key is visible.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import test from "node:test";
import { codexAdapter } from "../dist/agents/codex/adapter.js";
import { hermesAdapter } from "../dist/agents/hermes/adapter.js";
import { opencodeAdapter } from "../dist/agents/opencode/adapter.js";
import { usesSharedService, v2Launch } from "../dist/agents/opencode/surfaces.js";
import { withEnv } from "./helpers.mjs";

const bin = join(dirname(import.meta.dirname), "dist", "index.js");
const PROMPT = "Reply with exactly the single word: pong";
// A live on + a real model call; each step gets its own cap inside the whole.
const LIVE_TEST_TIMEOUT_MS = 420_000;
const LIVE_STEP_TIMEOUT_MS = 180_000;
const CODEX_SMOKE_TIMEOUT_MS = 480_000;
const OPENCODE_SMOKE = join(dirname(import.meta.dirname), "scripts", "opencode-smoke.mjs");
const CODEX_SMOKE = join(dirname(import.meta.dirname), "scripts", "codex-smoke.mjs");
const HERMES_SMOKE = join(dirname(import.meta.dirname), "scripts", "hermes-smoke.mjs");

function binaryOnPath(name) {
  const probe = spawnSync(process.platform === "win32" ? "where" : "which", [name], {
    encoding: "utf8",
  });
  return probe.status === 0 && !probe.error;
}

function errorText(error) {
  return [error?.message, error?.stderr, error?.stdout]
    .filter((s) => typeof s === "string" && s.length > 0)
    .join("\n");
}

// Taken out of process.env so the binary probes and offline smoke never inherit it.
const liveKey = process.env.AIAND_TEST_LIVE_API_KEY;
delete process.env.AIAND_TEST_LIVE_API_KEY;
const hasKey = Boolean(liveKey);
const hasBinary = binaryOnPath("opencode");
const hasCodexBinary = binaryOnPath("codex");
const hasHermesBinary = binaryOnPath("hermes");
const skipReason = !hasKey
  ? "AIAND_API_KEY is not set — live gateway assertions need a real key"
  : !hasBinary
    ? `opencode binary not on PATH — install it with: ${opencodeAdapter.install.command}`
    : null;

test("opencode smoke: only the chosen model is requested", {
  skip: hasBinary
    ? false
    : `opencode binary not on PATH — install it with: ${opencodeAdapter.install.command}`,
  timeout: LIVE_TEST_TIMEOUT_MS,
}, () => {
  execFileSync(process.execPath, [OPENCODE_SMOKE], {
    stdio: "inherit",
    timeout: LIVE_TEST_TIMEOUT_MS,
  });
});

test("codex smoke: only the chosen model is requested", {
  skip: hasCodexBinary
    ? false
    : `codex binary not on PATH — install it with: ${codexAdapter.install.command}`,
  timeout: CODEX_SMOKE_TIMEOUT_MS,
}, () => {
  execFileSync(process.execPath, [CODEX_SMOKE], {
    stdio: "inherit",
    timeout: CODEX_SMOKE_TIMEOUT_MS,
  });
});

test("hermes smoke: only the chosen model is requested", {
  skip: hasHermesBinary
    ? false
    : `hermes binary not on PATH — install it with: ${hermesAdapter.install.command}`,
  timeout: LIVE_TEST_TIMEOUT_MS,
}, () => {
  execFileSync(process.execPath, [HERMES_SMOKE], {
    stdio: "inherit",
    timeout: LIVE_TEST_TIMEOUT_MS,
  });
});

if (skipReason) {
  test("live opencode e2e (skipped without key+binary)", { skip: skipReason }, () => {});
} else {
  test("live opencode e2e: on -> run -> assert", { timeout: LIVE_TEST_TIMEOUT_MS }, async (t) => {
    // Sandbox both homes: the CLI resolves configs from AIAND_HOME, opencode
    // from HOME/XDG_CONFIG_HOME (USERPROFILE, HOMEDRIVE+HOMEPATH, APPDATA and
    // LOCALAPPDATA on win32). Pointing them all at one sandbox keeps the real
    // home untouched and makes the file the CLI writes the one opencode reads.
    // XDG_CONFIG_HOME is set, not deleted, so an ambient CI value can't win.
    //
    // AIAND_API_KEY rides only the CLI `on` child, which bakes it into the
    // sandbox config. `opencode run` authenticates through that config file,
    // so the key is stripped from its environment — a leaked env var would
    // hand it to every process the agent spawns.
    const sandbox = mkdtempSync(join(tmpdir(), "aiand-e2e-live-"));
    const home = join(sandbox, "home");
    const work = join(sandbox, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });
    let phase = "setup";
    let runOut = "";
    const scrub = (value) =>
      typeof value === "string" && liveKey ? value.split(liveKey).join("[redacted]") : value;
    try {
      const sandboxEnv = {
        ...process.env,
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: join(sandbox, "config"),
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        // Real network calls are the point here: lift test/net-guard.mjs.
        AIAND_TEST_ALLOW_NETWORK: "1",
      };
      if (process.platform === "win32") {
        const { root } = parse(home);
        sandboxEnv.USERPROFILE = home;
        sandboxEnv.HOMEDRIVE = root.replace(/[\\/]$/, "");
        sandboxEnv.HOMEPATH = home.slice(root.length - 1);
        sandboxEnv.APPDATA = join(home, "AppData", "Roaming");
        sandboxEnv.LOCALAPPDATA = join(home, "AppData", "Local");
        mkdirSync(sandboxEnv.APPDATA, { recursive: true });
        mkdirSync(sandboxEnv.LOCALAPPDATA, { recursive: true });
      }
      const cli = (args, timeoutMs) =>
        execFileSync("node", [bin, ...args], {
          encoding: "utf8",
          env: { ...sandboxEnv, AIAND_API_KEY: liveKey },
          timeout: timeoutMs,
          cwd: work,
          stdio: ["ignore", "pipe", "pipe"],
        });

      // (a) Sanity: `opencode on --json` wires the sandbox config. Exit 0 and
      // JSON reporting routing/model is the assertion; the live catalog
      // resolves the default model, so no --model flag (exercises that path).
      phase = "opencode on --json";
      const onOut = cli(["opencode", "on", "--json"], LIVE_STEP_TIMEOUT_MS);
      const on = JSON.parse(onOut);
      assert.equal(on.agent, "opencode");
      assert.equal(on.state, "on");
      assert.ok(typeof on.model === "string" && on.model.length > 0, "wired model reported");
      const configPath = join(home, ".config", "opencode", "opencode.json");
      assert.ok(on.files.includes(configPath), `opencode.json in files: ${on.files}`);
      assert.ok(existsSync(configPath), "opencode.json written to sandbox home");
      assert.match(readFileSync(configPath, "utf8"), /api\.aiand\.com/, "config routes at ai&");

      // (b) The real ask: `opencode run` against the live gateway through the
      // config step (a) just wrote, assert the deterministic word comes back.
      // OpenCode 2.x uses a shared background service outside the sandbox;
      // `--standalone` starts a private server that reads the sandbox config.
      phase = `opencode run "${PROMPT}"`;
      const shared = await withEnv(sandboxEnv, () => usesSharedService("opencode"));
      const opencodeRunArgs = [...(shared ? v2Launch(["run"]).args : []), "run", PROMPT];
      runOut = execFileSync("opencode", opencodeRunArgs, {
        encoding: "utf8",
        env: sandboxEnv,
        timeout: LIVE_STEP_TIMEOUT_MS,
        cwd: work,
        stdio: ["ignore", "pipe", "pipe"],
      });
      // Static assertion text: no child stdout/stderr interpolation. A
      // scrubbed, truncated reply is attached to the thrown error below.
      assert.match(runOut, /pong/i, "gateway replied with the expected word");
    } catch (error) {
      const insufficient = /insufficient credits/i.test(errorText(error));
      const officialCi = process.env.GITHUB_REPOSITORY === "aiandlabs/aiand-cli";
      if (insufficient && !officialCi) {
        t.skip("live gateway returned insufficient credits");
        return;
      }
      error.message = scrub(`[e2e-live] failed during ${phase}: ${error.message}`);
      for (const key of ["stdout", "stderr", "actual"]) {
        if (typeof error[key] === "string") error[key] = scrub(error[key]);
      }
      if (runOut && phase.startsWith("opencode run")) {
        error.cause = { reply: scrub(runOut).slice(0, 500) };
      }
      throw error;
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
