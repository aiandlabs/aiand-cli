import { safeLine } from "../cli/output.js";
import { redactSecrets } from "../cli/redact.js";

// Fold every separator when redaction is needed so no punctuation, symbol,
// script, or directory boundary can hide the tail of a credential. An ordinary
// path keeps its spelling; a path with a credential is diagnostic text only.
export function displayBinaryPath(path: string): string {
  const safe = safeLine(path);
  const foldedInput = safe.replace(/[^A-Za-z0-9_-]/g, "");
  const folded = redactSecrets(foldedInput);
  if (folded === foldedInput) return redactSecrets(safe);
  const tail = safe.split(/[/\\]/).at(-1);
  if (tail === undefined || tail === safe) return folded;
  const safeTail = redactSecrets(tail.replace(/[^A-Za-z0-9._-]/g, ""));
  return `${folded}/${safeTail}`;
}

// A prerelease identifier can be arbitrary text from the chosen program.
export function displayRelease(version: string): string {
  const release = /^(\d{1,10}\.\d{1,10}\.\d{1,10})(.*)$/u.exec(version);
  return release ? release[1] + (release[2] ? "-[redacted]" : "") : "[redacted]";
}
