import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { posix } from "node:path";

import { systemToolEnv } from "../cli/spawn-env.js";
import { findWindowsExecutable } from "../cli/win-spawn.js";
import type { AgentAdapter, AgentBinaryPinResult, DetectResult } from "./types.js";

const BINARY_HASH_LIMIT = 256 * 1024 * 1024;
const HASH_CHUNK_SIZE = 64 * 1024;

/**
 * Probe whether a coding-agent binary is on PATH. A binary that resolves only
 * through the current directory counts as missing: a cloned repo must not be
 * able to plant one.
 */
export function detectBinary(bin: string): DetectResult {
  const path = findOnPath(bin);
  return path === null ? { installed: false, path: null } : { installed: true, path };
}

/** Hash a bounded regular file without following a final symbolic link. */
function regularFileSha256(path: string): string | null {
  let fd: number | undefined;
  try {
    const selected = lstatSync(path);
    if (!selected.isFile() || selected.size > BINARY_HASH_LIMIT) return null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > BINARY_HASH_LIMIT) return null;
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_SIZE);
    let bytesRead = 0;
    while (true) {
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) break;
      bytesRead += count;
      if (bytesRead > BINARY_HASH_LIMIT) return null;
      hash.update(chunk.subarray(0, count));
    }
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The observation is already complete or unavailable.
      }
    }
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
  let observedSha256: string | null = null;
  if (pinnedSha256 !== null && path !== null) {
    observedSha256 = regularFileSha256(path);
  }
  return {
    pinnedVersion,
    observedVersion: null,
    versionMatchesPin: null,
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
