import { lstat, readdir, readFile, rm, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";

import { OVERLAY_SWEEP_KEY_BYTES, OVERLAY_SWEEP_KEY_FILE } from "../agents/overlays.js";
import {
  CONFIG_FILES,
  CONFIG_MARKER_FILE,
  holdsAiandConfig,
  mayMarkConfigDir,
  readConfigId,
  readMarkerId,
  SIGN_IN_STORE_FILES,
  STRAY_TEMP,
  UNPROVING_CACHE_FILES,
} from "../config-files.js";
import {
  holderAlive,
  LOCK_HUNG_MS,
  LOCK_UNREADABLE_GRACE_MS,
  pidIsLocal,
  STEAL_GUARD_MS,
} from "../filelock.js";

/**
 * What `logout --all` deletes from a config dir, and the proof it needs
 * first. Deletion is by name, so the name alone never earns it: the dir must
 * prove it is aiand's, and a subdirectory we only share a name with (`locks`,
 * `snapshots`) is emptied of aiand's entries, never removed whole.
 */

/** withFileLock's files in `locks/`: one per profile's token refresh. */
const LOCK_FILE = /^refresh-.+$/;
/** withFileLock's files in `locks/` for shared Claude settings overlays and `overlay-key`. */
const OVERLAY_LOCK_FILE = /^overlay-(?:claude-[0-9a-f]{32}|key\.lock)(\.steal)?$/;
const OVERLAY_KEY_TEMP_FILE = /^overlay-key\.\d+\.[0-9a-f]{12}\.tmp$/;
const AGENT_LOCK_FILE = /^agent-([a-z0-9][a-z0-9-]*)(\.steal)?$/;
/** The timestamped capture dirs captureFiles makes inside a snapshot dir. */
const SNAPSHOT_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z$/;
const SNAPSHOT_STATE_FILES = ["latest.json", "added.json", "git-optin.json"];

/** The files a kept sign-in lives in: its profile (authUrl), metadata and every storage tier. */
export const SIGN_IN_FILES: ReadonlySet<string> = new Set(["config.json", ...SIGN_IN_STORE_FILES]);

export type WipePlan = {
  /** Top-level aiand files to leave: the sign-in a failed revoke still needs for a retry. */
  keep: ReadonlySet<string>;
  /** Agents whose snapshot dir (copies, manifest, added-state) stays. */
  keepSnapshots: ReadonlySet<string>;
  /** Preserve `locks/overlay-key` while live or unswept shared overlays depend on it. */
  keepOverlayKey?: boolean;
};

export type WipeResult = {
  /** The config dir itself is gone. */
  removed: boolean;
  /** Entries that are not aiand's, so nothing touched them. */
  left: string[];
  /** aiand's own entries the plan kept. */
  kept: string[];
};

const isDirectory = async (path: string): Promise<boolean> =>
  (await lstat(path).catch(() => null))?.isDirectory() ?? false;

/** Delete a regular file or link; false for a directory, which is never one of ours by this name. */
async function removeFile(path: string): Promise<boolean> {
  if (await isDirectory(path)) return false;
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  return true;
}

/**
 * Whether `real` is a directory aiand made. A `config.json` that records an id
 * is vouched for by the marker alone, and only by one carrying that id: an
 * empty marker, or one copied from another install, proves nothing. A
 * `config.json` with aiand's schema and no id (an install older than the
 * ids) proves it by its shape. With no usable `config.json`, a marker that
 * names an id counts when the dir holds nothing but aiand's caches (a dir
 * `aiand models` wrote a cache into and nothing else), and an empty dir has
 * nothing to lose. A sign-in file is never vouched for by the marker alone
 * (see `mayMarkConfigDir`), so a dir holding one needs that `config.json`.
 */
export async function provesAiandConfigDir(real: string): Promise<boolean> {
  const [markerId, configId] = await Promise.all([readMarkerId(real), readConfigId(real)]);
  if (configId !== null) return markerId === configId;
  if (await holdsAiandConfig(real)) return true;
  if (markerId !== null && (await mayMarkConfigDir(real).catch(() => false))) return true;
  return (await readdir(real).catch(() => ["?"])).length === 0;
}

/** Whether a dir in `snapshots/` is one aiand's snapshot code made. */
async function isSnapshotDir(path: string): Promise<boolean> {
  if (!(await isDirectory(path))) return false;
  const names = await readdir(path).catch(() => ["?"]);
  if (names.length === 0) return true;
  if (names.some((name) => SNAPSHOT_STATE_FILES.includes(name))) return true;
  return names.every((name) => SNAPSHOT_STAMP.test(name));
}

/** Empty `snapshots/` of aiand's snapshot dirs (minus the kept ones); returns what stayed and why. */
async function wipeSnapshots(
  root: string,
  keepSnapshots: ReadonlySet<string>,
): Promise<{ left: string[]; kept: string[] }> {
  const left: string[] = [];
  const kept: string[] = [];
  const dir = join(root, "snapshots");
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    if (keepSnapshots.has(name)) kept.push(`snapshots/${name}`);
    else if (await isSnapshotDir(path)) await rm(path, { recursive: true, force: true });
    else left.push(`snapshots/${name}`);
  }
  await rmdir(dir).catch(() => {});
  return { left, kept };
}

/** Whether an agent or overlay lock must stay: non-regular file, foreign content, new empty lock, or live beating holder. */
async function shouldKeepLock(path: string, stealGuard = false): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  if (info === null) return false;
  if (!info.isFile()) return true;
  const text = await readFile(path, "utf8").catch(() => null);
  if (text === null) return true;
  const age = Date.now() - info.mtimeMs;
  const maxAge = stealGuard ? STEAL_GUARD_MS : LOCK_HUNG_MS;
  if (text === "") return age < (stealGuard ? STEAL_GUARD_MS : LOCK_UNREADABLE_GRACE_MS);
  const pid = Number(text.split(" ")[0]);
  if (!Number.isInteger(pid) || pid <= 0) return stealGuard ? age <= STEAL_GUARD_MS : true;
  return age < maxAge && (!pidIsLocal(text) || holderAlive(pid));
}

/** Whether `path` matches the shape of aiand's `locks/overlay-key` file. */
async function isValidOverlaySweepKey(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.nlink !== 1) return false;
  const uid = process.getuid?.();
  if (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0)) return false;
  return info.size === OVERLAY_SWEEP_KEY_BYTES;
}

/** Remove finished locks for known agents from `real/locks` before the shared wipe runs. */
export async function wipeAgentLocks(
  real: string,
  knownAgentIds: ReadonlySet<string>,
): Promise<void> {
  const dir = join(real, "locks");
  // Only a real directory: readdir would follow a symlinked `locks` into
  // another directory and unlink its agent-* files.
  if (!(await isDirectory(dir))) return;
  for (const name of await readdir(dir)) {
    const agentLock = AGENT_LOCK_FILE.exec(name);
    if (!agentLock?.[1] || !knownAgentIds.has(agentLock[1])) continue;
    const path = join(dir, name);
    if (await shouldKeepLock(path, agentLock[2] === ".steal")) continue;
    await unlink(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

/** Empty `locks/` of aiand's lock files; foreign entries stay in `left`, kept keys in `kept`. */
async function wipeLocks(
  root: string,
  keepOverlayKey = false,
): Promise<{ left: string[]; kept: string[] }> {
  const left: string[] = [];
  const kept: string[] = [];
  const dir = join(root, "locks");
  let keptOverlayLock = false;
  let sawOverlayKey = false;
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    if (name === OVERLAY_SWEEP_KEY_FILE) {
      sawOverlayKey = true;
    } else if (LOCK_FILE.test(name)) {
      if (!(await removeFile(path))) left.push(`locks/${name}`);
    } else if (OVERLAY_LOCK_FILE.test(name)) {
      if (await shouldKeepLock(path, name.endsWith(".steal"))) {
        left.push(`locks/${name}`);
        keptOverlayLock = true;
      } else {
        await unlink(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    } else if (OVERLAY_KEY_TEMP_FILE.test(name)) {
      const info = await lstat(path).catch(() => null);
      if (info?.isFile()) {
        await unlink(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      } else if (info !== null) {
        left.push(`locks/${name}`);
      }
    } else {
      left.push(`locks/${name}`);
    }
  }
  if (sawOverlayKey) {
    const keyPath = join(dir, OVERLAY_SWEEP_KEY_FILE);
    if (!(await isValidOverlaySweepKey(keyPath))) {
      left.push(`locks/${OVERLAY_SWEEP_KEY_FILE}`);
    } else if (keepOverlayKey || keptOverlayLock) {
      kept.push(`locks/${OVERLAY_SWEEP_KEY_FILE}`);
    } else {
      await unlink(keyPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
  await rmdir(dir).catch(() => {});
  return { left, kept };
}

/**
 * Delete what aiand keeps in `real` (a dir `provesAiandConfigDir` vouched
 * for), minus the plan's keeps. The dir goes only when nothing else is in it.
 */
export async function wipeConfigDir(real: string, plan: WipePlan): Promise<WipeResult> {
  const left: string[] = [];
  const kept: string[] = [];
  for (const name of await readdir(real)) {
    const path = join(real, name);
    if (name === CONFIG_MARKER_FILE) continue;
    if (STRAY_TEMP.test(name)) {
      await removeFile(path);
    } else if (CONFIG_FILES.has(name) || UNPROVING_CACHE_FILES.has(name)) {
      if (plan.keep.has(name)) kept.push(name);
      else if (!(await removeFile(path))) left.push(name);
    } else if ((name === "snapshots" || name === "locks") && !(await isDirectory(path))) {
      left.push(name);
    } else if (name === "snapshots") {
      const result = await wipeSnapshots(real, plan.keepSnapshots);
      left.push(...result.left);
      kept.push(...result.kept);
    } else if (name === "locks") {
      const result = await wipeLocks(real, plan.keepOverlayKey);
      left.push(...result.left);
      kept.push(...result.kept);
    } else {
      left.push(name);
    }
  }
  if (kept.length === 0) await removeFile(join(real, CONFIG_MARKER_FILE));
  const remaining = await readdir(real);
  if (remaining.length > 0) return { removed: false, left, kept };
  await rmdir(real);
  return { removed: true, left, kept };
}
