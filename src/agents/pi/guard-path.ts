import { lstat, readFile, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { getAsset, isSea } from "node:sea";
import { configDir, PRIVATE_FILE_MODE, restrictToOwner, writeFileAtomic } from "../../fsutil.js";
import { gitWorkTreeFor } from "../managed-file.js";
import { PI_KEY_EXPORT_GUARD_PATH } from "./guard.js";

/** SEA asset key embedded by scripts/build-prebuilt.mjs. */
export const PI_GUARD_ASSET_KEY = "pi-guard.mjs";

/** Filename materialized under configDir() when running as a SEA binary. */
export const PI_GUARD_CONFIG_FILE = "pi-guard.mjs";

const DARWIN_ROOT_SYMLINKS = new Set(["/var", "/tmp", "/etc"]);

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

function isSeaRuntime(): boolean {
  try {
    return isSea();
  } catch {
    return false;
  }
}

export type GuardPathOptions = {
  sea?: boolean;
  configDir?: string;
  readAsset?: (key: string) => string;
};

/**
 * The path Pi and Jouzu load for the key-export guard extension: the compiled
 * dist module under plain Node, or the materialized file under configDir()
 * when running as a Single Executable Application.
 */
export function piKeyExportGuardPath(
  opts: Pick<GuardPathOptions, "sea" | "configDir"> = {},
): string {
  const sea = opts.sea ?? isSeaRuntime();
  if (!sea) return PI_KEY_EXPORT_GUARD_PATH;
  return join(opts.configDir ?? configDir(), PI_GUARD_CONFIG_FILE);
}

/**
 * Resolve the guard path and, when running as a SEA binary, materialize the
 * embedded extension asset into an owner-only file under configDir().
 */
export async function ensurePiKeyExportGuardPath(opts: GuardPathOptions = {}): Promise<string> {
  const sea = opts.sea ?? isSeaRuntime();
  if (!sea) return PI_KEY_EXPORT_GUARD_PATH;

  const baseDir = opts.configDir ?? configDir();
  if (await hasSymlinkAncestor(baseDir)) {
    return PI_KEY_EXPORT_GUARD_PATH;
  }
  if (process.platform !== "win32") {
    const baseStat = await lstat(baseDir).catch(() => null);
    if (baseStat !== null && (baseStat.mode & 0o022) !== 0) {
      return PI_KEY_EXPORT_GUARD_PATH;
    }
  }

  const target = join(baseDir, PI_GUARD_CONFIG_FILE);
  if ((await gitWorkTreeFor(target)) !== null) {
    return PI_KEY_EXPORT_GUARD_PATH;
  }

  const existing = await lstat(target).catch(() => null);
  if (existing !== null && !existing.isFile() && !existing.isSymbolicLink()) {
    return PI_KEY_EXPORT_GUARD_PATH;
  }

  let assetText: string;
  if (opts.readAsset) {
    assetText = opts.readAsset(PI_GUARD_ASSET_KEY);
  } else {
    try {
      assetText = getAsset(PI_GUARD_ASSET_KEY, "utf8");
    } catch {
      return PI_KEY_EXPORT_GUARD_PATH;
    }
  }

  if (existing?.isSymbolicLink()) {
    await unlink(target);
  } else if (existing?.isFile()) {
    const current = await readFile(target, "utf8").catch(() => null);
    const modeOk = process.platform === "win32" || (existing.mode & 0o777) === PRIVATE_FILE_MODE;
    if (current === assetText && modeOk) {
      await restrictToOwner(target, { dir: false });
      return target;
    }
  }

  try {
    await writeFileAtomic(target, assetText, { mode: PRIVATE_FILE_MODE });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EISDIR") {
      return PI_KEY_EXPORT_GUARD_PATH;
    }
    throw error;
  }
  return target;
}
