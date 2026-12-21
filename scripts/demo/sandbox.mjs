// A throwaway, zero-secret machine for one demo scene. Built on the policy
// metaharness's createSandbox (throwaway HOME, AIAND_HOME, AIAND_CONFIG_DIR and
// every agent's home variable, an `aiand` shim for this checkout, keychain
// stubs first on PATH), then adjusted the way test/setup.mjs isolates a test
// run, plus what a recording needs: colour on, a fixed terminal size, no
// update check, and banner-printing stand-ins for every agent binary.
//
// Layout: the demo user's home is /home/demo. In the VHS container (root,
// AIAND_DEMO_CONTAINER=1) that is the real path, so recordings show it. Anywhere
// else it lives under a fresh temp root, and normalize() maps it back, so a
// golden transcript made on a laptop matches the recording and CI.
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createSandbox } from "../policy-metaharness/scenarios.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(dirname(HERE));
const AGENT_STUB = join(HERE, "agent-stub.mjs");
const SECRET_TOOL_STUB = join(HERE, "secret-tool-stub.mjs");
const PRELOAD = join(HERE, "preload.mjs");

/** The terminal every scene is recorded in (theme.tape sizes VHS to match). */
export const COLUMNS = 100;
export const LINES = 30;

const DEMO_HOME = "/home/demo";

/** Agent binaries the demo plants; each prints a short banner and exits 0. */
const AGENT_BINS = ["claude", "opencode", "codex", "pi", "omp", "copilot", "hermes", "jouzu"];

/** True inside the render container, where /home/demo is used for real. */
export function inContainer() {
  return (
    process.env.AIAND_DEMO_CONTAINER === "1" &&
    process.platform === "linux" &&
    process.getuid?.() === 0
  );
}

function writeShim(bin, name, body) {
  const file = join(bin, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

/**
 * Build the sandbox for one scene.
 * @param {{ baseUrl: string, lang: "en" | "ja" }} options
 */
export function createDemoSandbox({ baseUrl, lang }) {
  let root = "";
  if (inContainer()) {
    rmSync(DEMO_HOME, { recursive: true, force: true });
  } else {
    root = realpathSync(mkdtempSync(join(tmpdir(), "aiand-demo-")));
  }
  const home = `${root}${DEMO_HOME}`;
  const sb = createSandbox({
    agentId: "demo",
    baseUrl,
    apiKey: "",
    liveBinaries: false,
    plantStubs: false,
    paths: {
      dir: root || home,
      home,
      cfg: join(home, ".config", "aiand"),
      work: join(home, "acme-app"),
      bin: join(home, ".local", "bin"),
    },
  });

  for (const agent of AGENT_BINS) {
    writeShim(sb.bin, agent, `exec "${process.execPath}" "${AGENT_STUB}" ${agent} "$@"`);
  }
  // Replaces createSandbox's always-failing stub: a working, file-backed
  // keyring inside the sandbox, so sign-in lands in the "keychain" tier.
  writeShim(sb.bin, "secret-tool", `exec "${process.execPath}" "${SECRET_TOOL_STUB}" "$@"`);
  // `npm install -g @aiand/cli` in the hero scene: the `aiand` shim is already
  // on PATH, so this only prints what npm prints for a zero-dependency package.
  writeShim(
    sb.bin,
    "npm",
    [
      'case "$*" in',
      '  "install -g @aiand/cli"|"i -g @aiand/cli") printf "\\nadded 1 package in 2s\\n" ;;',
      '  *) echo "npm is stubbed in the aiand demo sandbox" >&2; exit 1 ;;',
      "esac",
    ].join("\n"),
  );

  const env = { ...sb.env };
  // Sessions come from `aiand login`, never the environment, so status shows a
  // stored sign-in. createSandbox's CI/NO_COLOR are for its own audits.
  delete env.AIAND_API_KEY;
  delete env.CI;
  delete env.NO_COLOR;
  for (const name of [
    "SSH_CONNECTION",
    "SSH_CLIENT",
    "SSH_TTY",
    "LANG",
    "LC_ALL",
    "LC_MESSAGES",
    "AIAND_DEMO_CONTAINER",
    "AIAND_DEMO_POLICY_FILE",
  ]) {
    delete env[name];
  }
  Object.assign(env, {
    PATH: [sb.bin, dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(delimiter),
    AIAND_LANG: lang,
    AIAND_UPDATE_CHECK: "0",
    AIAND_NO_BROWSER: "1",
    AIAND_SYSTEM_PROXY: "0",
    AIAND_DEMO_KEYRING: join(home, ".local", "share", "keyrings", "demo"),
    FORCE_COLOR: "1",
    COLUMNS: String(COLUMNS),
    LINES: String(LINES),
    TERM: "xterm-256color",
    LC_ALL: "C.UTF-8",
    TZ: "UTC",
    // Loopback only (test/net-guard.mjs), and process.platform pinned to linux.
    NODE_OPTIONS: `--import=${pathToFileURL(PRELOAD).href}`,
  });
  // Outside the render container, redirect /etc/aiand/policy.json for every
  // scene (not just S8) so a host managed policy never leaks into transcripts.
  if (!inContainer()) {
    env.AIAND_DEMO_POLICY_FILE = join(root, "policy.json");
  }

  /** Map this sandbox's paths and the gateway's port to what a recording shows. */
  function normalize(text) {
    let result = text;
    if (root) result = result.replaceAll(root, "");
    result = result.replaceAll(baseUrl, "http://127.0.0.1:4000");
    result = result.replaceAll(process.execPath, "/usr/local/bin/node");
    return result;
  }

  return { ...sb, project: sb.work, env, normalize, repoRoot: ROOT };
}
