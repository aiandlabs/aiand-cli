import { spawnSync } from "node:child_process";
import { scrubAgentEnv } from "../../cli/spawn-env.js";
import { resolveWindowsCommand } from "../../cli/win-spawn.js";
import { detectBinary } from "../detect.js";
import type { TomlTable } from "./toml.js";

// The guide's `[tools] view_image` is not a Codex setting (0.152 ignores it,
// 0.158 warns, --strict-config rejects it); the switch lives under features.
const BASE_FEATURES: TomlTable = {
  unified_exec: false,
  apps: false,
  browser_use: false,
  browser_use_external: false,
  computer_use: false,
  image_generation: false,
  multi_agent: false,
  in_app_browser: false,
  view_image: false,
};

/** All feature keys aiand may ever write so `off` strips them across Codex versions. */
export const CODEX_ALL_FEATURE_KEYS = new Set([...Object.keys(BASE_FEATURES), "statsig_gates"]);

// Codex introduced `features.statsig_gates` in 0.174. Older releases reject it
// as an unknown field and abort on startup.
const STATSIG_MIN_MINOR = 174;
const versionSupportCache = new Map<string, boolean>();

function probeCodexVersion(binPath: string): string {
  const baseEnv = scrubAgentEnv(process.env);
  if (process.platform === "win32") {
    const resolved = resolveWindowsCommand("codex", ["--version"], baseEnv);
    if (!resolved) return "";
    const probe = spawnSync(resolved.command, resolved.args, {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsVerbatimArguments: resolved.verbatim,
      env: resolved.env ?? baseEnv,
    });
    return probe.status === 0 ? (probe.stdout ?? "") : "";
  }
  const probe = spawnSync(binPath, ["--version"], {
    encoding: "utf8",
    timeout: 2_000,
    stdio: ["ignore", "pipe", "pipe"],
    env: baseEnv,
  });
  return probe.status === 0 ? (probe.stdout ?? "") : "";
}

function supportsStatsigGates(): boolean {
  const detected = detectBinary("codex");
  if (!detected.installed || !detected.path) return true;
  const cached = versionSupportCache.get(detected.path);
  if (cached !== undefined) return cached;
  let supported = true;
  try {
    const out = probeCodexVersion(detected.path);
    const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(out);
    if (match) {
      const major = Number(match[1]);
      const minor = Number(match[2]);
      supported = major > 0 || minor >= STATSIG_MIN_MINOR;
    }
  } catch {
    supported = true;
  }
  versionSupportCache.set(detected.path, supported);
  return supported;
}

export function codexFeatures(): TomlTable {
  if (!supportsStatsigGates()) return { ...BASE_FEATURES };
  return {
    ...BASE_FEATURES,
    // A custom provider does not need OpenAI's feature-gate service at ab.chatgpt.com.
    statsig_gates: false,
  };
}
