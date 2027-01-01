import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { posix, win32 } from "node:path";

import { safeLine } from "../cli/output.js";
import { systemToolEnv } from "../cli/spawn-env.js";
import {
  cmdShimArgv,
  findWindowsExecutable,
  shimEnv,
  windowsSystemTool,
} from "../cli/win-spawn.js";
import type { AgentAdapter, AgentBinaryPinResult, DetectResult } from "./types.js";

const PROBE_OUTPUT_LIMIT = 64 * 1024;
const VERSION_TOKEN_LIMIT = 128;
const VERSION_TOKEN =
  /(?:^|[^\w.-])v?(\d{1,10}\.\d{1,10}\.\d{1,10}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![\w.-])/;

/**
 * Probe whether a coding-agent binary is on PATH. A binary that resolves only
 * through the current directory counts as missing: a cloned repo must not be
 * able to plant one.
 */
export function detectBinary(bin: string): DetectResult {
  const path = findOnPath(bin);
  return path === null ? { installed: false, path: null } : { installed: true, path };
}

/** Ask only the selected executable for one bounded semantic-version token, failing open. */
export function probeBinaryVersion(
  resolvedPath: string,
  options?: { timeoutMs?: number },
): string | null {
  try {
    const env = systemToolEnv();
    let command = resolvedPath;
    let args = ["--version"];
    let runEnv = env;
    let verbatim = false;
    if (
      process.platform === "win32" &&
      [".cmd", ".bat"].includes(win32.extname(resolvedPath).toLowerCase())
    ) {
      command = windowsSystemTool("cmd.exe", env);
      args = cmdShimArgv(resolvedPath, ["--version"]);
      runEnv = shimEnv(env);
      verbatim = true;
    }
    const probe = spawnSync(command, args, {
      shell: false,
      env: runEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options?.timeoutMs ?? 2_000,
      maxBuffer: PROBE_OUTPUT_LIMIT,
      windowsHide: true,
      windowsVerbatimArguments: verbatim,
    });
    if (probe.error || probe.status !== 0) return null;
    const stdout = probe.stdout ?? "";
    const stderr = probe.stderr ?? "";
    if (stdout.length > PROBE_OUTPUT_LIMIT || stderr.length > PROBE_OUTPUT_LIMIT) return null;
    const match = VERSION_TOKEN.exec(`${stdout}\n${stderr}`);
    const token = match?.[1];
    if (token === undefined || token.length > VERSION_TOKEN_LIMIT) return null;
    return safeLine(token);
  } catch {
    return null;
  }
}

/** Compare only the already-selected file with the adapter's local release pins. */
export function inspectBinaryPin(
  adapter: Pick<AgentAdapter, "pinnedVersion" | "pinnedSha256">,
  detected: DetectResult,
): AgentBinaryPinResult {
  const pinnedVersion = adapter.pinnedVersion ?? null;
  let pinnedSha256: string | null = null;
  try {
    pinnedSha256 = adapter.pinnedSha256?.() ?? null;
  } catch {
    // An unavailable local pin is unknown, just like an unavailable observation.
  }
  const path = detected.path;
  const observedVersion = pinnedVersion !== null && path !== null ? probeBinaryVersion(path) : null;
  let observedSha256: string | null = null;
  if (pinnedSha256 !== null && path !== null) {
    try {
      observedSha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
    } catch {
      // readFileSync follows a selected symlink; every read failure is unknown.
    }
  }
  return {
    pinnedVersion,
    observedVersion,
    versionMatchesPin:
      pinnedVersion !== null && observedVersion !== null ? pinnedVersion === observedVersion : null,
    pinnedSha256,
    observedSha256,
    sha256MatchesPin:
      pinnedSha256 !== null && observedSha256 !== null ? pinnedSha256 === observedSha256 : null,
  };
}

/** The absolute path `bin` resolves to on PATH, never a current-directory hit, or null. */
export function findOnPath(bin: string): string | null {
  if (process.platform === "win32") return findWindowsExecutable(bin, process.env);
  const probe = spawnSync("which", ["-a", bin], { encoding: "utf8", env: systemToolEnv() });
  if (probe.error || probe.status !== 0) return null;
  return pickPosixHit(probe.stdout, process.env.PATH ?? "", process.cwd(), realpathOr);
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * The first `which -a` line that is not a current-directory hit. POSIX
 * searches the current directory only through an empty, `.` or relative PATH
 * entry, so a relative result is refused outright. An absolute result inside
 * the current directory is kept only when that directory is itself an
 * absolute PATH entry: then the user put it there on purpose (`cd ~/bin`),
 * and the shell would run the same file.
 */
export function pickPosixHit(
  whichOutput: string,
  pathEnv: string,
  cwd: string,
  realpath: (path: string) => string = (path) => path,
): string | null {
  const here = realpath(posix.resolve(cwd));
  const cwdOnPath = pathEnv
    .split(":")
    .some((entry) => posix.isAbsolute(entry) && realpath(posix.resolve(entry)) === here);
  return (
    whichOutput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(
        (line) => posix.isAbsolute(line) && (cwdOnPath || realpath(posix.dirname(line)) !== here),
      ) ?? null
  );
}
