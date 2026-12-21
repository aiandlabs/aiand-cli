import { lstatSync } from "node:fs";
import { lstat, readFile, rmdir, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { getAsset } from "node:sea";
import { CliError } from "../../cli/errors.js";
import { msg } from "../../cli/i18n.js";
import { configDir, PRIVATE_FILE_MODE, restrictToOwner, writeFileAtomic } from "../../fsutil.js";
import { isSeaRuntime } from "../../sea.js";
import { gitWorkTreeFor } from "../managed-file.js";
import { PI_KEY_EXPORT_GUARD_PATH } from "./guard.js";

/** SEA asset key embedded by scripts/build-prebuilt.mjs. */
export const PI_GUARD_ASSET_KEY = "pi-guard.mjs";

/** Filename materialized under configDir() when running as a SEA binary. */
export const PI_GUARD_CONFIG_FILE = "pi-guard.mjs";

const DARWIN_ROOT_SYMLINKS = new Set(["/var", "/tmp", "/etc"]);
const STICKY = 0o1000;
const GROUP_OR_OTHER_WRITE = 0o022;

async function hasSymlinkAncestor(dir: string): Promise<boolean> {
  let current = resolve(dir);
  while (true) {
    if (!(process.platform === "darwin" && DARWIN_ROOT_SYMLINKS.has(current))) {
      const info = await lstat(current).catch(() => null);
      if (info?.isSymbolicLink()) return true;
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Why `dir` cannot hold a file other users must not swap, or null when it
 * can. The directory itself must be ours and closed to group and other
 * writes; every existing ancestor must be closed to group and other writes
 * unless it is sticky (like /tmp), where others cannot rename what we own.
 */
async function sharedDirectoryReason(dir: string): Promise<string | null> {
  if (process.platform === "win32") return null;
  const uid = process.getuid?.();
  let current = resolve(dir);
  let first = true;
  for (;;) {
    const info = await lstat(current).catch(() => null);
    if (info !== null) {
      const writable = (info.mode & GROUP_OR_OTHER_WRITE) !== 0;
      if (first) {
        if (writable) return `${current} is writable by other users`;
        if (uid !== undefined && info.uid !== uid) return `${current} belongs to another user`;
        first = false;
      } else if (
        writable &&
        ((info.mode & STICKY) === 0 || ((info.mode & 0o002) !== 0 && info.uid !== 0))
      ) {
        return `${current} is writable by other users`;
      }
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

export type GuardPathOptions = {
  sea?: boolean;
  configDir?: string;
  readAsset?: (key: string) => string;
  /**
   * The guard module this install ships on disk: the compiled dist file
   * under Node, none inside a SEA binary (its copy is an embedded asset).
   */
  shippedGuardPath?: string | null;
};

/** A guard file that exists, or the reason none could be placed. */
export type GuardPathResult = { path: string; reason?: undefined } | { path: null; reason: string };

/**
 * The path Pi and Jouzu load for the key-export guard extension: the compiled
 * dist module under plain Node, or the materialized file under configDir()
 * when running as a Single Executable Application. Use it to recognise our
 * settings entry; ensurePiKeyExportGuardPath is what puts the file there.
 */
export function piKeyExportGuardPath(
  opts: Pick<GuardPathOptions, "sea" | "configDir"> = {},
): string {
  const sea = opts.sea ?? isSeaRuntime();
  if (!sea) return PI_KEY_EXPORT_GUARD_PATH;
  return join(opts.configDir ?? configDir(), PI_GUARD_CONFIG_FILE);
}

/**
 * Place the guard and return a path that holds it, or the reason it could
 * not. Never returns a path that was not checked to be a regular file: a
 * missing extension would leave Pi running with no guard at all.
 */
export async function resolvePiKeyExportGuard(
  opts: GuardPathOptions = {},
): Promise<GuardPathResult> {
  const sea = opts.sea ?? isSeaRuntime();
  const shipped =
    opts.shippedGuardPath !== undefined
      ? opts.shippedGuardPath
      : isSeaRuntime()
        ? null
        : PI_KEY_EXPORT_GUARD_PATH;
  const shippedFile = shipped !== null && isRegularFile(shipped) ? shipped : null;
  // Under Node the shipped dist module is the guard; only a SEA binary has
  // to write its embedded copy out. A refusal below falls back to a shipped
  // file only when one really exists on disk.
  const fallback = (reason: string): GuardPathResult =>
    shippedFile !== null ? { path: shippedFile } : { path: null, reason };
  if (!sea) {
    return shippedFile !== null
      ? { path: shippedFile }
      : { path: null, reason: `${shipped ?? PI_KEY_EXPORT_GUARD_PATH} is missing` };
  }

  const baseDir = opts.configDir ?? configDir();
  if (await hasSymlinkAncestor(baseDir)) {
    return fallback(`${baseDir} is reached through a symbolic link`);
  }
  const shared = await sharedDirectoryReason(baseDir);
  if (shared !== null) return fallback(shared);

  const target = join(baseDir, PI_GUARD_CONFIG_FILE);
  // Check the directory itself, not `target`: a pre-existing symlink at
  // `target` pointing outside a git work tree would otherwise fool
  // `gitWorkTreeFor(target)` before `unlink(target)` replaces it inside the repo.
  if ((await gitWorkTreeFor(baseDir, { directory: true })) !== null) {
    return fallback(`${baseDir} is inside a git work tree`);
  }

  let assetText: string;
  try {
    assetText = opts.readAsset
      ? opts.readAsset(PI_GUARD_ASSET_KEY)
      : getAsset(PI_GUARD_ASSET_KEY, "utf8");
  } catch {
    return fallback("this build does not carry the guard module");
  }

  let existing = await lstat(target).catch(() => null);
  if (existing?.isDirectory()) {
    // Our own file name in our own private directory: an empty directory
    // there is debris, so clear it. Anything with contents stays put.
    await rmdir(target).catch(() => {});
    existing = await lstat(target).catch(() => null);
  }
  if (existing !== null && !existing.isFile() && !existing.isSymbolicLink()) {
    return fallback(`${target} is not a regular file`);
  }

  if (existing?.isSymbolicLink()) {
    await unlink(target);
  } else if (existing?.isFile()) {
    const current = await readFile(target, "utf8").catch(() => null);
    const uid = process.getuid?.();
    const modeOk = process.platform === "win32" || (existing.mode & 0o777) === PRIVATE_FILE_MODE;
    const ownerOk = process.platform === "win32" || uid === undefined || existing.uid === uid;
    const unshared = existing.nlink === 1;
    if (current === assetText && modeOk && ownerOk && unshared) {
      await restrictToOwner(target, { dir: false });
      return { path: target };
    }
  }

  try {
    await writeFileAtomic(target, assetText, { mode: PRIVATE_FILE_MODE });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (error instanceof CliError || code === "EISDIR" || code === "EACCES" || code === "EPERM") {
      return fallback(`${target} could not be written`);
    }
    throw error;
  }
  if (!isRegularFile(target)) return fallback(`${target} could not be written`);
  return { path: target };
}

/**
 * The guard path, or null when no guard file could be placed. Callers must
 * treat null as "do not wire Pi": see requirePiKeyExportGuardPath.
 */
export async function ensurePiKeyExportGuardPath(
  opts: GuardPathOptions = {},
): Promise<string | null> {
  return (await resolvePiKeyExportGuard(opts)).path;
}

/** The guard path, or a CliError that stops `on` or a launch before any write. */
export async function requirePiKeyExportGuardPath(
  agent: string,
  opts: GuardPathOptions = {},
): Promise<string> {
  const result = await resolvePiKeyExportGuard(opts);
  if (result.path !== null) return result.path;
  throw new CliError(
    msg(
      `Cannot wire ${agent}: the extension that stops it reading your ai& key could not be placed (${result.reason}).`,
      `${agent} を設定できません: ai& のキーを読み取らせない拡張機能を配置できませんでした (${result.reason})。`,
    ),
    {
      hint: msg(
        "Make the ai& config directory private to you (chmod 700), outside any git repository, or set AIAND_CONFIG_DIR to one that is, then try again.",
        "ai& の設定ディレクトリを自分専用 (chmod 700) にし、git リポジトリの外に置くか、そのようなディレクトリを AIAND_CONFIG_DIR に指定してから、もう一度お試しください。",
      ),
    },
  );
}
