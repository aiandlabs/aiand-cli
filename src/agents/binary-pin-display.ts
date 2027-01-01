import { safeLine } from "../cli/output.js";
import { redactSecrets } from "../cli/redact.js";

// Strip separators and non-printing characters before matching split credentials.
export function displayBinaryPath(path: string): string {
  return redactSecrets(
    safeLine(path).replace(/[\p{C}\p{M}\p{Z}\p{NChar}\p{Default_Ignorable_Code_Point}]/gu, ""),
  );
}

// A prerelease identifier can be arbitrary text from the chosen program.
export function displayRelease(version: string): string {
  const release = /^(\d{1,10}\.\d{1,10}\.\d{1,10})(.*)$/u.exec(version);
  return release ? release[1] + (release[2] ? "-[redacted]" : "") : "[redacted]";
}
