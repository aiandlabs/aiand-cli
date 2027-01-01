import { spawnSync } from "node:child_process";
import { closeSync, constants, openSync, readSync } from "node:fs";
import { delimiter, dirname } from "node:path";
import { msg } from "../cli/i18n.js";
import { safeLine } from "../cli/output.js";
import { NO_CWD_EXE_VAR, systemToolEnv } from "../cli/spawn-env.js";
import { cmdShimArgv, shimEnv, windowsSystemTool } from "../cli/win-spawn.js";
import { displayBinaryPath, displayRelease } from "./binary-pin-display.js";
import { regularFileSha256, resolveRegularFile } from "./binary-pin-file.js";
import { OMP_VERSION, ompPinnedAssetSha256 } from "./omp/install.js";
import type { AgentAdapter, DetectResult } from "./types.js";

export type AgentBinaryPinResult = {
  pinnedVersion: string | null;
  observedVersion: string | null;
  versionMatchesPin: boolean | null;
  pinnedSha256: string | null;
  observedSha256: string | null;
  sha256MatchesPin: boolean | null;
};

const matchesPin = (pinned: string | null, observed: string | null): boolean | null =>
  pinned !== null && observed !== null ? pinned === observed : null;

function probeOmpVersion(path: string): string | null {
  // The version probe needs to resolve interpreters, but does not need
  // authentication, session settings or runtime preload hooks.
  const env = Object.fromEntries(
    Object.entries(systemToolEnv()).filter(
      ([name]) =>
        name.toUpperCase() === NO_CWD_EXE_VAR.toUpperCase() ||
        /^(?:PATH|PATHEXT|SystemRoot|WINDIR|TEMP|TMP|TMPDIR)$/i.test(name),
    ),
  );
  env.PATH = [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter);
  const args = ["--version"];
  const options = {
    encoding: "utf8" as const,
    timeout: 2_000,
    killSignal: "SIGKILL" as const,
    maxBuffer: 64 * 1024,
    stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
  };
  try {
    const shim = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(path);
    const probe = spawnSync(
      shim ? windowsSystemTool("cmd.exe", env) : path,
      shim ? cmdShimArgv(path, args) : args,
      {
        ...options,
        env: shim ? shimEnv(env) : env,
        windowsVerbatimArguments: shim,
      },
    );
    if (probe.error || probe.status !== 0) return null;
    return /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(probe.stdout ?? "")?.[1] ?? null;
  } catch {
    return null;
  }
}

const DIRECT_PROBE_INTERPRETERS = new Set([
  "/bin/sh",
  "/usr/bin/sh",
  "/bin/bash",
  "/usr/bin/bash",
  "/bin/dash",
  "/usr/bin/dash",
]);

function allowsProbeInterpreter(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const header = Buffer.alloc(256);
    const count = readSync(fd, header, 0, header.length, 0);
    const first = header.toString("utf8", 0, count).split("\n", 1)[0] ?? "";
    const interpreter = /^#!\s*(\S+)/.exec(first)?.[1];
    return interpreter === undefined || DIRECT_PROBE_INTERPRETERS.has(interpreter);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Launch may use an executable symlink. Resolve that choice once before
// probing. Never open devices, pipes or non-executable data as a binary.
function launchExecutable(path: string): string | null {
  const file = resolveRegularFile(path, { allowOutsidePath: true });
  if (file === null) return null;
  const executable =
    process.platform === "win32"
      ? /\.(?:exe|cmd|bat|com)$/i.test(file.path)
      : (file.stats.mode & 0o111) !== 0;
  return executable ? file.path : null;
}

/** Inspect only the executable selected by detect(), without changing the launch selection. */
export function inspectBinaryPin(
  adapter: AgentAdapter,
  detected: DetectResult,
): AgentBinaryPinResult {
  const pinnedVersion = adapter.id === "omp" ? OMP_VERSION : null;
  const pinnedAssetSha256 = adapter.id === "omp" ? ompPinnedAssetSha256() : undefined;
  const pinnedSha256 = pinnedAssetSha256 ?? null;
  let observedVersion: string | null = null;
  let observedSha256: string | null = null;
  if (adapter.id === "omp" && detected.installed && detected.path) {
    const file = launchExecutable(detected.path);
    if (pinnedSha256 !== null) {
      observedSha256 = regularFileSha256(detected.path, { allowOutsidePath: true });
    }
    if (file && pinnedVersion !== null && allowsProbeInterpreter(file)) {
      observedVersion = probeOmpVersion(detected.path);
    }
  }
  return {
    pinnedVersion,
    observedVersion,
    versionMatchesPin: matchesPin(pinnedVersion, observedVersion),
    pinnedSha256,
    observedSha256,
    sha256MatchesPin: matchesPin(pinnedSha256, observedSha256),
  };
}

/** Human-readable, non-blocking drift warnings for the already-selected executable. */
export function binaryPinWarnings(
  adapter: Pick<AgentAdapter, "label" | "install">,
  detected: DetectResult,
  result: AgentBinaryPinResult,
): string[] {
  if (!detected.installed || !detected.path) return [];
  const path = displayBinaryPath(detected.path);
  const label = safeLine(adapter.label);
  const warnings: string[] = [];
  const pinnedVersion = result.pinnedVersion;
  const observedVersion = result.observedVersion;
  const versionMismatch =
    result.versionMatchesPin === false && pinnedVersion !== null && observedVersion !== null;
  if (versionMismatch) {
    const shown = displayRelease(observedVersion);
    warnings.push(
      msg(
        `Warning: ${label} version mismatch at ${path}: observed ${shown}, pinned ${displayRelease(pinnedVersion)}.`,
        `警告: ${path} の ${label} バージョンが一致しません: 検出 ${shown}、固定 ${displayRelease(pinnedVersion)}。`,
      ),
    );
  } else if (pinnedVersion !== null && observedVersion === null) {
    warnings.push(
      msg(
        `Warning: ${label} version is unknown at ${path}; pinned version is ${displayRelease(pinnedVersion)}.`,
        `警告: ${path} の ${label} バージョンは不明です。固定バージョンは ${displayRelease(pinnedVersion)} です。`,
      ),
    );
  }

  const pinnedSha256 = result.pinnedSha256;
  const observedSha256 = result.observedSha256;
  const sha256Mismatch =
    result.sha256MatchesPin === false && pinnedSha256 !== null && observedSha256 !== null;
  if (sha256Mismatch) {
    warnings.push(
      msg(
        `Warning: ${label} SHA-256 mismatch at ${path}: observed ${safeLine(observedSha256)}, pinned ${safeLine(pinnedSha256)}.`,
        `警告: ${path} の ${label} SHA-256 が一致しません: 検出 ${safeLine(observedSha256)}、固定 ${safeLine(pinnedSha256)}。`,
      ),
    );
  }
  if (versionMismatch || sha256Mismatch) {
    warnings.push(
      msg(
        `Install the pinned ${label} executable with: ${safeLine(adapter.install.command)}`,
        `固定された ${label} 実行ファイルをインストールするには: ${safeLine(adapter.install.command)}`,
      ),
    );
  }
  return warnings;
}
