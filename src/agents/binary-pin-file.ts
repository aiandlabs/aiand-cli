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
import { dirname, parse } from "node:path";

function forLstat(path: string): string {
  const root = parse(path).root;
  const trimmed = path.replace(/[/\\]+$/u, "");
  return trimmed.length <= root.length ? root : trimmed;
}

function directoryLinkOnPath(path: string): boolean {
  for (let current = dirname(path); ; current = dirname(current)) {
    if (lstatSync(forLstat(current)).isSymbolicLink()) return true;
    if (dirname(current) === current) return false;
  }
}

// Standalone releases can exceed 256 MiB. Keep memory use independent of
// file size and stop at a fixed limit even if the file grows during a read.
const MAX_BYTES = 512 * 1024 * 1024;

/** Resolve only a final symlink; reject links in every parent on either path. */
export function regularFileSha256(path: string): string | null {
  let fd: number | undefined;
  try {
    const linked = lstatSync(path);
    if (directoryLinkOnPath(path)) return null;
    const file = linked.isSymbolicLink() ? realpathSync(path) : path;
    const selected = file === path ? linked : lstatSync(file);
    if (
      !selected.isFile() ||
      selected.size > MAX_BYTES ||
      (file !== path && directoryLinkOnPath(file))
    )
      return null;
    fd = openSync(
      file,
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
