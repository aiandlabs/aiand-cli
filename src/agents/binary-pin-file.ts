import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { delimiter, dirname, isAbsolute } from "node:path";
import { pathIsInside } from "../fsutil.js";

function pathEntry(path: string): string {
  const entries = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((entry) => isAbsolute(entry))
    .sort((a, b) => b.length - a.length);
  return entries.find((entry) => pathIsInside(entry, path)) ?? dirname(path);
}

function directoryLinkOnPath(path: string): boolean {
  const entry = pathEntry(path);
  for (let current = dirname(path); ; current = dirname(current)) {
    if (lstatSync(current).isSymbolicLink()) return true;
    if (current === entry) return false;
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

// Standalone releases can exceed 256 MiB. Keep memory use independent of
// file size and stop at a fixed limit even if the file grows during a read.
const MAX_BYTES = 512 * 1024 * 1024;

/** Read the selected regular file only. Do not follow a final symbolic link. */
export function regularFileSha256(path: string): string | null {
  let fd: number | undefined;
  try {
    const selected = lstatSync(path);
    if (!selected.isFile() || selected.size > MAX_BYTES || directoryLinkOnPath(path)) return null;
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.dev !== selected.dev ||
      opened.ino !== selected.ino ||
      opened.size !== selected.size ||
      opened.size > MAX_BYTES
    )
      return null;
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let remaining = opened.size;
    while (remaining > 0) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, remaining), null);
      if (count === 0) return null;
      hash.update(chunk.subarray(0, count));
      remaining -= count;
    }
    const after = fstatSync(fd);
    if (
      after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs ||
      after.ctimeMs !== opened.ctimeMs
    )
      return null;
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // An unavailable observation must not interrupt the command.
      }
    }
  }
}
