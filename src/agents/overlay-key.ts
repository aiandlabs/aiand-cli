import { createHmac, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { mayMarkConfigDir } from "../config-files.js";
import {
  configDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  restrictToOwner,
  syncConfigMarker,
} from "../fsutil.js";

/**
 * Per-config-dir overlay HMAC key and private `locks/` directory management.
 * Keeps shared overlay directory names unguessable and isolated per config dir,
 * while preventing launcher sessions from mutating foreign config directories.
 */

export const OVERLAY_SWEEP_KEY_FILE = "overlay-key";
export const OVERLAY_SWEEP_KEY_BYTES = 32;

const sweepKeyPath = (locksDir = join(configDir(), "locks")): string =>
  join(locksDir, OVERLAY_SWEEP_KEY_FILE);

/**
 * Create a new private file exclusively, restrict its ACL before writing any
 * bytes (Windows), then write `data` and close. On failure, closes and removes
 * the partial file.
 */
export async function writePrivateFileExclusive(
  path: string,
  data: string | Buffer,
): Promise<void> {
  const handle = await open(path, "wx", PRIVATE_FILE_MODE);
  let closed = false;
  try {
    if (!(await restrictToOwner(path, { dir: false }))) {
      throw new Error(`Could not restrict ${path} to its owner`);
    }
    await handle.writeFile(data);
    await handle.close();
    closed = true;
  } catch (error) {
    if (!closed) await handle.close().catch(() => {});
    await rm(path, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Ensure `configDir()/locks` exists as a real directory owned by this user,
 * private on POSIX (`0o700`), and owner-restricted on Windows. A user-owned
 * symlinked `configDir` is followed (matching `writeFileAtomic`); a symlinked
 * or foreign-owned `locks/` is refused.
 */
export async function ensurePrivateLocksDir(cfg = configDir()): Promise<string> {
  const uid = process.getuid?.();
  const existingCfg = await stat(cfg).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existingCfg !== null) {
    if (!existingCfg.isDirectory() || (uid !== undefined && existingCfg.uid !== uid)) {
      throw new Error(`Config directory is not a directory owned by this user: ${cfg}`);
    }
    if (!(await mayMarkConfigDir(cfg))) {
      throw new Error(`Config directory is not aiand's: ${cfg}`);
    }
  } else {
    await mkdir(cfg, { recursive: true, mode: PRIVATE_DIR_MODE });
    const createdCfg = await stat(cfg);
    if (!createdCfg.isDirectory() || (uid !== undefined && createdCfg.uid !== uid)) {
      throw new Error(`Config directory is not a directory owned by this user: ${cfg}`);
    }
  }
  // Ensure a fresh config dir keeps `.aiand-config` so `logout --all` can still
  // prove and remove it after `sessionLaunch()` creates `locks/overlay-key`.
  await syncConfigMarker();
  const locksDir = join(cfg, "locks");
  await mkdir(locksDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const locksInfo = await lstat(locksDir);
  if (!locksInfo.isDirectory() || (uid !== undefined && locksInfo.uid !== uid)) {
    throw new Error(`Locks directory is not a directory owned by this user: ${locksDir}`);
  }
  if (uid !== undefined && (locksInfo.mode & 0o077) !== 0) {
    await chmod(locksDir, PRIVATE_DIR_MODE);
  }
  if (!(await restrictToOwner(locksDir, { dir: true, force: true }))) {
    throw new Error(`Could not restrict locks directory to its owner: ${locksDir}`);
  }
  return locksDir;
}

type SweepKeyState = { state: "ok"; key: Buffer } | { state: "missing" } | { state: "invalid" };

export async function readSweepKeyState(
  locksDir = join(configDir(), "locks"),
): Promise<SweepKeyState> {
  const uid = process.getuid?.();
  try {
    const dirInfo = await lstat(locksDir);
    if (!dirInfo.isDirectory() || (uid !== undefined && dirInfo.uid !== uid)) {
      return { state: "invalid" };
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "missing" }
      : { state: "invalid" };
  }
  const path = sweepKeyPath(locksDir);
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "missing" }
      : { state: "invalid" };
  }
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))
  ) {
    return { state: "invalid" };
  }
  if (process.platform === "win32" && !(await restrictToOwner(path, { dir: false }))) {
    return { state: "invalid" };
  }
  try {
    const raw = await readFile(path);
    return raw.length === OVERLAY_SWEEP_KEY_BYTES
      ? { state: "ok", key: raw }
      : { state: "invalid" };
  } catch {
    return { state: "invalid" };
  }
}

async function readSweepKey(locksDir = join(configDir(), "locks")): Promise<Buffer | null> {
  const result = await readSweepKeyState(locksDir);
  return result.state === "ok" ? result.key : null;
}

export async function ensureOverlayKey(): Promise<Buffer> {
  const locksDir = await ensurePrivateLocksDir();
  const existing = await readSweepKey(locksDir);
  if (existing) return existing;
  const path = sweepKeyPath(locksDir);
  const fresh = randomBytes(OVERLAY_SWEEP_KEY_BYTES);
  try {
    await writePrivateFileExclusive(path, fresh);
    return fresh;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const raced = await readSweepKey(locksDir);
      if (raced) return raced;
    }
    throw error;
  }
}

/** Short scope tag binding a shared overlay directory name to this config dir's key. */
export const overlayScopeTag = (key: Buffer): string =>
  createHmac("sha256", key).update("aiand overlay scope\0").digest("hex").slice(0, 8);
