import { createHmac, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { mayMarkConfigDir } from "../config-files.js";
import { withFileLock } from "../filelock.js";
import {
  configDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  restrictToOwner,
  syncConfigMarker,
} from "../fsutil.js";
import { refuseGitWorkTree } from "../secrets-git.js";

/**
 * Per-config-dir overlay HMAC key and private `locks/` directory management.
 * Keeps shared overlay directory names unguessable and isolated per config dir,
 * while preventing launcher sessions from mutating foreign config directories.
 */

export const OVERLAY_SWEEP_KEY_FILE = "overlay-key";
export const OVERLAY_SWEEP_KEY_BYTES = 32;
const OVERLAY_KEY_LOCK_TIMEOUT_MS = 10_000;

const sweepKeyPath = (locksDir = join(configDir(), "locks")): string =>
  join(locksDir, OVERLAY_SWEEP_KEY_FILE);

const errCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null | undefined)?.code;

/**
 * Create a new private file exclusively, restrict its ACL before writing any
 * bytes (Windows), then write `data`, sync, and close. On failure, closes and
 * removes the partial file.
 */
export async function writePrivateFileExclusive(
  path: string,
  data: string | Buffer,
): Promise<void> {
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(path, flags, PRIVATE_FILE_MODE);
  let closed = false;
  try {
    if (!(await restrictToOwner(path, { dir: false }))) {
      throw new Error(`Could not restrict ${path} to its owner`);
    }
    await handle.writeFile(data);
    await handle.sync().catch(() => {});
    await handle.close();
    closed = true;
  } catch (error) {
    if (!closed) await handle.close().catch(() => {});
    await rm(path, { force: true }).catch(() => {});
    throw error;
  }
}

export type InspectedLocksDir =
  | { state: "ready"; locksDir: string }
  | { state: "absent" }
  | { state: "invalid"; reason: string };

/**
 * Inspect `configDir()/locks` without creating, marking, or chmodding anything.
 * Missing or foreign config dirs return `"absent"` so sweeps can clean stale
 * overlays in tmp without mutating unrelated directories. A symlinked or
 * foreign-owned `locks/` returns `"invalid"` so callers fail closed.
 */
export async function inspectPrivateLocksDir(cfg = configDir()): Promise<InspectedLocksDir> {
  const uid = process.getuid?.();
  const cfgLink = await lstat(cfg).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (cfgLink !== null && uid !== undefined && cfgLink.uid !== uid) {
    return {
      state: "invalid",
      reason: `Config directory entry is not owned by this user: ${cfg}`,
    };
  }
  let cfgInfo: Awaited<ReturnType<typeof stat>>;
  try {
    cfgInfo = await stat(cfg);
  } catch (error) {
    if (errCode(error) === "ENOENT") return { state: "absent" };
    return { state: "invalid", reason: errCode(error) ?? String(error) };
  }
  if (!cfgInfo.isDirectory() || (uid !== undefined && cfgInfo.uid !== uid)) {
    return { state: "invalid", reason: `Config directory is not owned by this user: ${cfg}` };
  }
  if (!(await mayMarkConfigDir(cfg).catch(() => false))) return { state: "absent" };
  const locksDir = join(cfg, "locks");
  let locksInfo: Awaited<ReturnType<typeof lstat>>;
  try {
    locksInfo = await lstat(locksDir);
  } catch (error) {
    if (errCode(error) === "ENOENT") return { state: "absent" };
    return { state: "invalid", reason: errCode(error) ?? String(error) };
  }
  if (!locksInfo.isDirectory() || (uid !== undefined && locksInfo.uid !== uid)) {
    return {
      state: "invalid",
      reason: `Locks directory is not a directory owned by this user: ${locksDir}`,
    };
  }
  return { state: "ready", locksDir };
}

/**
 * Ensure `configDir()/locks` exists as a real directory owned by this user,
 * private on POSIX (`0o700`), and owner-restricted on Windows. A user-owned
 * symlinked `configDir` is followed (matching `writeFileAtomic`); a symlinked
 * or foreign-owned `locks/` is refused.
 */
export async function ensurePrivateLocksDir(cfg = configDir()): Promise<string> {
  const uid = process.getuid?.();
  const isDefaultCfg = cfg === configDir();
  const cfgLink = await lstat(cfg).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (cfgLink !== null && uid !== undefined && cfgLink.uid !== uid) {
    throw new Error(`Config directory entry is not owned by this user: ${cfg}`);
  }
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
  if (isDefaultCfg) await syncConfigMarker();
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
    return errCode(error) === "ENOENT" ? { state: "missing" } : { state: "invalid" };
  }
  const path = sweepKeyPath(locksDir);
  let entry: Awaited<ReturnType<typeof lstat>>;
  try {
    entry = await lstat(path);
  } catch (error) {
    return errCode(error) === "ENOENT" ? { state: "missing" } : { state: "invalid" };
  }
  if (!entry.isFile()) return { state: "invalid" };
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    return errCode(error) === "ENOENT" ? { state: "missing" } : { state: "invalid" };
  }
  let raw: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.dev !== entry.dev || info.ino !== entry.ino || info.nlink !== 1) {
      return { state: "invalid" };
    }
    if (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0)) {
      return { state: "invalid" };
    }
    if (info.size !== OVERLAY_SWEEP_KEY_BYTES) return { state: "invalid" };
    raw = await handle.readFile();
    if (raw.length !== OVERLAY_SWEEP_KEY_BYTES) return { state: "invalid" };
  } catch {
    return { state: "invalid" };
  } finally {
    await handle.close();
  }
  if (process.platform === "win32" && !(await restrictToOwner(path, { dir: false }))) {
    return { state: "invalid" };
  }
  return { state: "ok", key: raw };
}

export async function ensureOverlayKey(): Promise<Buffer> {
  const cfg = configDir();
  await refuseGitWorkTree(sweepKeyPath(join(cfg, "locks")));
  const locksDir = await ensurePrivateLocksDir(cfg);
  const existing = await readSweepKeyState(locksDir);
  if (existing.state === "ok") return existing.key;
  if (existing.state === "invalid") {
    throw new Error(`Overlay key in ${locksDir} is invalid`);
  }
  // Serialize first-time creation and publish via temp + rename so concurrent
  // cold starts and sweeps never observe a 0-byte key while ACLs are applied.
  return withFileLock(
    join(locksDir, `${OVERLAY_SWEEP_KEY_FILE}.lock`),
    async () => {
      const raced = await readSweepKeyState(locksDir);
      if (raced.state === "ok") return raced.key;
      if (raced.state === "invalid") {
        throw new Error(`Overlay key in ${locksDir} is invalid`);
      }
      const path = sweepKeyPath(locksDir);
      const fresh = randomBytes(OVERLAY_SWEEP_KEY_BYTES);
      const tmp = join(
        locksDir,
        `${OVERLAY_SWEEP_KEY_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
      );
      await writePrivateFileExclusive(tmp, fresh);
      try {
        await rename(tmp, path);
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
      return fresh;
    },
    { acquireTimeoutMs: OVERLAY_KEY_LOCK_TIMEOUT_MS },
  );
}

/** Short scope tag binding a shared overlay directory name to this config dir's key. */
export const overlayScopeTag = (key: Buffer): string =>
  createHmac("sha256", key).update("aiand overlay scope\0").digest("hex").slice(0, 8);
