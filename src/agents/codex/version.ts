// Probe Codex compatibility without loading its config or passing aiand credentials.
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { agentPathEnv, systemToolEnv } from "../../cli/spawn-env.js";
import { resolveWindowsCommand } from "../../cli/win-spawn.js";
import { findOnPath } from "../detect.js";

/** Known stable/alpha builds from 0.174.0-alpha.6 onward accept statsig_gates.
 * Older builds and unreadable versions omit it so --strict-config keeps working. */
export function acceptsStatsigGates(output: string | null): boolean {
  const match =
    /^codex-cli (0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-alpha\.(0|[1-9]\d*))?$/.exec(
      output?.trim() ?? "",
    );
  if (match === null) return false;
  const [, major, minor, patch, alpha] = match;
  const maj = Number(major);
  const min = Number(minor);
  const pat = Number(patch);
  if (maj > 0) return true;
  if (min !== 174) return min > 174;
  if (pat > 0) return true;
  return alpha === undefined || Number(alpha) >= 6;
}

function versionCommand(): ReturnType<typeof resolveWindowsCommand> {
  const env = agentPathEnv(systemToolEnv());
  if (process.platform === "win32") {
    const resolved = resolveWindowsCommand("codex", ["--version"], env);
    return resolved === null ? null : { ...resolved, env: resolved.env ?? env };
  }
  const path = findOnPath("codex");
  return path === null ? null : { command: path, args: ["--version"], env, verbatim: false };
}

/** Only a successful probe of a recognized 0.174.0-alpha.6+ build writes statsig_gates. */
export function codexAcceptsStatsigGates(): boolean {
  const run = versionCommand();
  if (run === null) return false;
  try {
    const probe = spawnSync(run.command, run.args, {
      cwd: tmpdir(),
      env: run.env,
      encoding: "utf8",
      timeout: 3_000,
      maxBuffer: 64 * 1024,
      windowsVerbatimArguments: run.verbatim,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return !probe.error && probe.status === 0 && acceptsStatsigGates(probe.stdout);
  } catch {
    return false;
  }
}
