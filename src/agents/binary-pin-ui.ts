import { msg } from "../cli/i18n.js";
import { displayBinaryPath, displayRelease } from "./binary-pin-display.js";
import type { AgentStatusResult } from "./setup.js";

const displayDigest = (value: string): string =>
  /^[0-9a-f]{64}$/i.test(value) ? value : "[redacted]";

/** Format existing observations only. Status never runs the selected executable. */
export function formatBinaryPinNotices(
  result: AgentStatusResult,
  detail: "full" | "summary" = "full",
): string[] {
  if (!result.installed || !result.binary) return [];
  const path = displayBinaryPath(result.binary);
  const notes: string[] = [];
  if (result.pinnedVersion !== null) {
    const pin = displayRelease(result.pinnedVersion);
    if (result.versionMatchesPin === false && result.observedVersion !== null) {
      const observed = displayRelease(result.observedVersion);
      notes.push(
        msg(
          `Version mismatch at ${path}. Observed ${observed}, pinned ${pin}.`,
          `${path} のバージョンが一致しません。検出 ${observed}、固定 ${pin}。`,
        ),
      );
    } else if (result.versionMatchesPin === null && result.sha256MatchesPin !== true) {
      notes.push(
        msg(
          `Version unknown at ${path}. Pinned version is ${pin}. Status does not run the executable.`,
          `${path} のバージョンは不明です。固定バージョンは ${pin} です。状態の確認時には実行しません。`,
        ),
      );
    }
  }
  if (result.pinnedSha256 !== null) {
    const pin = displayDigest(result.pinnedSha256);
    if (result.sha256MatchesPin === false && result.observedSha256 !== null) {
      if (detail === "summary") {
        notes.push(
          msg(
            `SHA-256 mismatch. Run \`aiand ${result.agent} status\` to compare the two digests.`,
            `SHA-256 が一致しません。\`aiand ${result.agent} status\` で両方の値を確認できます。`,
          ),
        );
        return notes;
      }
      const observed = displayDigest(result.observedSha256);
      notes.push(
        msg(
          `SHA-256 mismatch at ${path}. Observed ${observed}, pinned ${pin}.`,
          `${path} の SHA-256 が一致しません。検出 ${observed}、固定 ${pin}。`,
        ),
      );
    } else if (result.sha256MatchesPin === null) {
      notes.push(
        msg(
          `SHA-256 unknown at ${path}. The selected file could not be compared with the release pin.`,
          `${path} の SHA-256 は不明です。選択したファイルを固定リリースと比較できませんでした。`,
        ),
      );
    }
  }
  return notes;
}
