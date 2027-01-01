import { msg } from "../cli/i18n.js";
import { safeLine } from "../cli/output.js";
import { displayBinaryPath, displayRelease } from "./binary-pin-display.js";
import { regularFileSha256 } from "./binary-pin-file.js";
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

/** Inspect only the executable selected by detect(), without executing it or changing launch selection. */
export function inspectBinaryPin(
  adapter: AgentAdapter,
  detected: DetectResult,
): AgentBinaryPinResult {
  const pinnedVersion = adapter.id === "omp" ? OMP_VERSION : null;
  const pinnedAssetSha256 = adapter.id === "omp" ? ompPinnedAssetSha256() : undefined;
  const pinnedSha256 = pinnedAssetSha256 ?? null;
  const observedVersion: string | null = null;
  let observedSha256: string | null = null;
  if (adapter.id === "omp" && detected.installed && detected.path && pinnedSha256 !== null) {
    observedSha256 = regularFileSha256(detected.path, { allowOutsidePath: true });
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
