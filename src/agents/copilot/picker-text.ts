import { safeLine } from "../../cli/output.js";

const MAX_PICKER_TEXT_LENGTH = 512;
const PRE_SANITIZE_STRIP =
  /[\x00-\x06\x08\x0b\x0c\x0e-\x17\x19\x1c-\x1f\x7f\p{Cf}\p{Co}\p{Cs}\p{NChar}\u{e0000}-\u{e007f}]/gu;
const UNPRINTABLE_ALL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}\p{NChar}\u{e0000}-\u{e007f}]/gu;

/** Strip escape sequences, control, bidi, format, private-use, non-character, and Unicode tag characters. */
export function cleanPickerText(value: string): string {
  const cleaned = safeLine(value.replace(PRE_SANITIZE_STRIP, ""))
    .replace(UNPRINTABLE_ALL, "")
    .replace(/[\p{Zs}]+/gu, " ")
    .trim();
  if (cleaned.length <= MAX_PICKER_TEXT_LENGTH) return cleaned;
  return `${Array.from(cleaned)
    .slice(0, MAX_PICKER_TEXT_LENGTH - 1)
    .join("")}…`;
}

/** True when `id` is a non-empty bounded model id unchanged by cleanPickerText(). */
export function isSafeModelId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= MAX_PICKER_TEXT_LENGTH &&
    cleanPickerText(id) === id
  );
}
