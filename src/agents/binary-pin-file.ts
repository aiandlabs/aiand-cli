import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, parse, resolve } from "node:path";
import { pathIsInside } from "../fsutil.js";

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

function selectedPathEntry(path: string): string {
  const entries = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((entry) => isAbsolute(entry))
    .sort((a, b) => b.length - a.length);
  return entries.find((entry) => pathIsInside(resolve(entry), resolve(path))) ?? dirname(path);
}

// Standalone releases can exceed 256 MiB. Keep memory use independent of
// file size and stop at a fixed limit even if the file grows during a read.
const MAX_BYTES = 512 * 1024 * 1024;

/** Resolve final links without hiding directory links in their target paths. */
export function resolveRegularFile(
  path: string,
  options: { allowOutsidePath?: boolean } = {},
): { path: string; stats: Stats } | null {
  try {
    let file = path;
    let selected = lstatSync(file);
    if (directoryLinkOnPath(file)) return null;
    for (let depth = 0; selected.isSymbolicLink(); depth += 1) {
      if (depth >= 40) return null;
      const target = readlinkSync(file);
      file = isAbsolute(target) ? target : `${dirname(file)}/${target}`;
      if (directoryLinkOnPath(file)) return null;
      selected = lstatSync(file);
    }
    if (!selected.isFile() || (!options.allowOutsidePath && selected.nlink > 1)) return null;
    if (file !== path && !options.allowOutsidePath) {
      const entry = selectedPathEntry(path);
      if (!pathIsInside(resolve(entry), resolve(file))) return null;
    }
    return { path: file, stats: selected };
  } catch {
    return null;
  }
}

export function regularFileSha256(
  path: string,
  options: { allowOutsidePath?: boolean } = {},
): string | null {
  let fd: number | undefined;
  try {
    const resolved = resolveRegularFile(path, options);
    if (resolved === null) return null;
    const { path: file, stats: selected } = resolved;
    if (selected.size > MAX_BYTES) return null;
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
