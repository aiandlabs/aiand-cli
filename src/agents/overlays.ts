import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { FILE_LOCK_TIMEOUT, holderAlive, withFileLock } from "../filelock.js";
import {
  configDir,
  makePrivateTempDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  pathIsInside,
  restrictToOwner,
} from "../fsutil.js";
import { DAY_MS } from "../time.js";
import { restoreShimsFromOverlay } from "./hermes/shims.js";
import {
  ensureOverlayKey,
  ensurePrivateLocksDir,
  inspectPrivateLocksDir,
  OVERLAY_SWEEP_KEY_BYTES,
  OVERLAY_SWEEP_KEY_FILE,
  overlayScopeTag,
  readSweepKeyState,
  writePrivateFileExclusive,
} from "./overlay-key.js";
import { sakanaFallback } from "./sakana/temp.js";

export {
  ensureOverlayKey,
  OVERLAY_SWEEP_KEY_BYTES,
  OVERLAY_SWEEP_KEY_FILE,
  overlayScopeTag,
  writePrivateFileExclusive,
};

/**
 * Launcher overlays: the throwaway dirs in os.tmpdir() that carry a session
 * key for one agent process. Cleanup removes each when its child exits; a
 * crash or a kill skips that, and the key sits in tmp until something
 * sweeps it. Only a dir this CLI made is ever swept, proven by the marker
 * file written into it at creation, never by its name.
 */

const OVERLAY_PREFIX = "aiand-";
const MARKER_FILE = ".aiand-overlay";
const MAX_MARKER_BYTES = 64 * 1024;
/** A session older than this is gone even if its pid was reused since. */
const ABANDONED_MS = 7 * DAY_MS;
/** The launcher's own sweep leaves anything younger alone. */
export const STALE_OVERLAY_MS = DAY_MS;

/** How long a shared overlay's join, leave or sweep waits for its lock before giving up. */
const SHARED_LOCK_TIMEOUT_MS = 10_000;

/**
 * One live launch using a shared overlay; `id` tells two launches of one
 * process apart. `tag` proves the entry was written by a launch that holds the
 * overlay's secret, and `sweepTag` proves it was written by this user's aiand
 * (keyed from the private config dir and bound to the overlay name), so an
 * entry added by hand keeps nothing alive on leave or sweep.
 */
type OverlayHolder = { pid: number; since: number; id: string; tag?: string; sweepTag?: string };

/**
 * `pid` and `createdAt` are the launch that made a private overlay. A shared
 * one also lists every launch using it, and its top-level pair names the
 * newest of them, so an older aiand's sweep still reads it as in use.
 */
type OverlayMarker = { pid: number; createdAt: number; holders?: OverlayHolder[] };

/**
 * mkdtemp under the launcher's temp root (by default os.tmpdir()) plus
 * the marker that lets a later sweep claim it.
 * The dir is owner-only before anything lands in it (Windows: tmp inherits
 * other users' read access, and a grant added once links exist could
 * propagate through them), so every overlay is both marked and private.
 */
export async function makeOverlayDir(prefix: string, root?: string): Promise<string> {
  const dir = await makePrivateTempDir(prefix, root);
  const marker: OverlayMarker = { pid: process.pid, createdAt: Date.now() };
  try {
    const markerPath = join(dir, MARKER_FILE);
    await writeFile(markerPath, JSON.stringify(marker), { mode: PRIVATE_FILE_MODE, flag: "wx" });
    await restrictToOwner(markerPath, { dir: false });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return dir;
}

/** Ours to judge: a real dir (not a link) and a regular marker, both owned by this user. */
async function readMarker(dir: string): Promise<OverlayMarker | null> {
  const uid = process.getuid?.();
  try {
    const dirStat = await lstat(dir);
    if (!dirStat.isDirectory() || (uid !== undefined && dirStat.uid !== uid)) return null;
    const markerPath = join(dir, MARKER_FILE);
    const markerStat = await lstat(markerPath);
    if (
      !markerStat.isFile() ||
      markerStat.size > MAX_MARKER_BYTES ||
      (uid !== undefined && markerStat.uid !== uid)
    ) {
      return null;
    }
    const handle = await open(
      markerPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    let raw: string;
    try {
      const finfo = await handle.stat();
      if (
        !finfo.isFile() ||
        finfo.dev !== markerStat.dev ||
        finfo.ino !== markerStat.ino ||
        finfo.size > MAX_MARKER_BYTES ||
        (uid !== undefined && finfo.uid !== uid)
      ) {
        return null;
      }
      raw = await handle.readFile("utf8");
    } finally {
      await handle.close().catch(() => {});
    }
    const parsed = JSON.parse(raw) as Partial<OverlayMarker>;
    if (typeof parsed.pid !== "number" || typeof parsed.createdAt !== "number") return null;
    const marker: OverlayMarker = { pid: parsed.pid, createdAt: parsed.createdAt };
    if (parsed.holders !== undefined) {
      // One holder that cannot be read may be a live one: the whole marker is unreadable.
      const valid =
        Array.isArray(parsed.holders) &&
        parsed.holders.every(
          (holder) =>
            typeof holder?.pid === "number" &&
            typeof holder.since === "number" &&
            typeof holder.id === "string" &&
            (holder.tag === undefined || typeof holder.tag === "string") &&
            (holder.sweepTag === undefined || typeof holder.sweepTag === "string"),
        );
      if (!valid) return null;
      marker.holders = parsed.holders as OverlayHolder[];
    }
    return marker;
  } catch {
    return null;
  }
}

const isLive = (holder: OverlayHolder, now: number): boolean =>
  Number.isFinite(holder.since) && holderAlive(holder.pid) && now - holder.since < ABANDONED_MS;

const holderTag = (secret: Buffer, holder: OverlayHolder): string =>
  createHmac("sha256", secret)
    .update(`aiand overlay holder\0${holder.pid}\0${holder.since}\0${holder.id}`)
    .digest("hex");

/** Written by a launch that knows `secret`: one that holds these settings, not a hand edit. */
function isSigned(secret: Buffer, holder: OverlayHolder): boolean {
  if (typeof holder.tag !== "string") return false;
  const want = Buffer.from(holderTag(secret, holder), "hex");
  const got = Buffer.from(holder.tag, "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}

const holderSweepTag = (key: Buffer, dir: string, holder: OverlayHolder): string =>
  createHmac("sha256", key)
    .update(`aiand overlay sweep\0${basename(dir)}\0${holder.pid}\0${holder.since}\0${holder.id}`)
    .digest("hex");

function isSweepSigned(key: Buffer | null, dir: string, holder: OverlayHolder): boolean {
  if (key === null || typeof holder.sweepTag !== "string") return false;
  const want = Buffer.from(holderSweepTag(key, dir, holder), "hex");
  const got = Buffer.from(holder.sweepTag, "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * The shared overlays this process has joined and not yet left, with its
 * holder ids in each. A marker entry naming this pid counts only if it is one
 * of these: what this process holds is known here, not read from a file.
 */
const joinedHere = new Map<string, Set<string>>();

async function writeSharedMarker(dir: string, holders: OverlayHolder[]): Promise<void> {
  const newest = holders.reduce((a, b) => (b.since >= a.since ? b : a));
  const marker: OverlayMarker = { pid: newest.pid, createdAt: newest.since, holders };
  // Renamed into place, so a sweep never reads half a marker.
  const next = join(dir, `${MARKER_FILE}.${randomBytes(6).toString("hex")}`);
  await writePrivateFileExclusive(next, JSON.stringify(marker));
  try {
    await rename(next, join(dir, MARKER_FILE));
  } catch (error) {
    await rm(next, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Make `dir`, or prove an existing one ours, and return who holds it. An
 * existing dir must be a real dir (not a link), owned by this user and closed
 * to everyone else, and must carry a readable shared marker: a dir this CLI
 * did not make, or whose holders cannot be read, is left alone. Reading such
 * a marker as "no holders" would let this launch drop a live holder from it
 * and then delete the dir from under that holder.
 */
async function claimSharedDir(dir: string): Promise<OverlayHolder[] | null> {
  try {
    await mkdir(dir, { mode: PRIVATE_DIR_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
    const info = await lstat(dir).catch(() => null);
    if (!info?.isDirectory()) return null;
    const uid = process.getuid?.();
    if (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0)) return null;
    const holders = (await readMarker(dir))?.holders;
    if (holders === undefined) return null;
    // Windows has no mode to check: the owner-only DACL is put back instead.
    if (!(await restrictToOwner(dir, { dir: true, force: true }).catch(() => false))) return null;
    return holders;
  }
  // Fails closed, as makePrivateTempDir does: an unrestricted dir gets no key.
  const restricted = await restrictToOwner(dir, { dir: true, force: true }).catch(() => false);
  if (
    !restricted ||
    (process.platform === "win32" && (await readdir(dir).catch(() => ["?"])).length > 0)
  ) {
    await rm(dir, { recursive: true, force: true });
    return null;
  }
  return [];
}

export type SharedOverlay = {
  dir: string;
  /** Stop using the overlay; the last launch to leave deletes it. */
  leave: () => Promise<void>;
};

/**
 * An overlay at a fixed path, `<tmp>/aiand-<name>`, shared by every live
 * launch that asks for the same `name` and `secret`. A launch that needs the
 * same path each time (Claude Code writes its `--settings` path into the
 * prompt, so a new one on each resume changes the conversation) names it
 * after what it holds. `fill` writes the contents and runs under the lock,
 * so it must leave the dir as any other holder expects it: the same name, the
 * same contents.
 * `secret` is known only to launches that hold the same contents (Claude's
 * is derived from the settings, key and all). Each holder entry is signed with
 * it, and only signed, live entries keep the overlay: an entry added by hand
 * is dropped, and a marker that cannot be read no longer keeps it on leave.
 * Null when the path is not provably ours or the lock is not had in time: the
 * caller then makes a private overlay with makeOverlayDir, as before.
 */
export async function joinSharedOverlay(
  name: string,
  secret: Buffer,
  fill: (dir: string) => Promise<void>,
  options?: { overlayKey?: Buffer },
): Promise<SharedOverlay | null> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || name === "key") {
    throw new Error(`Invalid shared overlay name: ${name}`);
  }
  if (secret.length < 16) throw new Error("A shared overlay secret must be at least 16 bytes");
  // Resolve cfg, locks dir, and key upfront and capture lockPath so changing
  // AIAND_CONFIG_DIR before leave() never targets the wrong config dir.
  const cfg = configDir();
  let locksDir: string;
  let key: Buffer;
  try {
    locksDir = await ensurePrivateLocksDir(cfg);
    key = options?.overlayKey ?? (await ensureOverlayKey());
  } catch {
    return null;
  }
  const lockPath = join(locksDir, `overlay-${name}`);
  const dir = join(tmpdir(), `${OVERLAY_PREFIX}${name}`);
  const self: OverlayHolder = {
    pid: process.pid,
    since: Date.now(),
    id: randomBytes(8).toString("hex"),
  };
  self.tag = holderTag(secret, self);
  self.sweepTag = holderSweepTag(key, dir, self);
  /** The other launches that can keep the overlay: signed with `secret`, and still running. */
  const holdersBesidesSelf = (holders: OverlayHolder[]): OverlayHolder[] => {
    const now = Date.now();
    return holders.filter((h) => h.id !== self.id && isSigned(secret, h) && isLive(h, now));
  };
  const addJoinedHere = (key: string): void => {
    const ids = joinedHere.get(key) ?? new Set<string>();
    ids.add(self.id);
    joinedHere.set(key, ids);
  };
  const removeJoinedHere = (key: string): void => {
    const ids = joinedHere.get(key);
    if (!ids) return;
    ids.delete(self.id);
    if (ids.size === 0) joinedHere.delete(key);
  };
  let canonDir = dir;
  let joined: boolean;
  try {
    joined = await withFileLock(
      lockPath,
      async () => {
        const holders = await claimSharedDir(dir);
        if (holders === null) return false;
        canonDir = await realpath(dir).catch(() => dir);
        // Register while holding the lock so a concurrent same-process sweep
        // cannot delete this overlay before joinSharedOverlay returns.
        addJoinedHere(canonDir);
        try {
          const others = holdersBesidesSelf(holders);
          // Listed before the contents land, so a failed fill is never left unmarked.
          await writeSharedMarker(dir, [...others, self]);
          try {
            await fill(dir);
          } catch (error) {
            if (others.length === 0) await rm(dir, { recursive: true, force: true });
            else await writeSharedMarker(dir, others);
            throw error;
          }
        } catch (error) {
          removeJoinedHere(canonDir);
          throw error;
        }
        return true;
      },
      { acquireTimeoutMs: SHARED_LOCK_TIMEOUT_MS },
    );
  } catch {
    removeJoinedHere(canonDir);
    return null;
  }
  if (!joined) return null;
  return {
    dir,
    leave: async () => {
      removeJoinedHere(canonDir);
      // Refuse a deleted config dir or a symlinked/missing/foreign locks dir so
      // leave() never follows a swapped symlink or recreates a deleted config dir.
      const uid = process.getuid?.();
      const cfgInfo = await stat(cfg).catch(() => null);
      if (!cfgInfo?.isDirectory() || (uid !== undefined && cfgInfo.uid !== uid)) return;
      const locksInfo = await lstat(locksDir).catch(() => null);
      if (!locksInfo?.isDirectory() || (uid !== undefined && locksInfo.uid !== uid)) return;
      // Only this user's own aiand runs can hold the lock. A leave that still
      // misses it leaves the dir to a later sweep: this holder's pid is dead by then.
      await withFileLock(
        lockPath,
        async () => {
          // A marker that no longer reads, or lists no other signed live
          // launch, keeps nothing: this launch put a key here, so it goes.
          const rest = holdersBesidesSelf((await readMarker(dir))?.holders ?? []);
          if (rest.length > 0) {
            await writeSharedMarker(dir, rest);
            return;
          }
          // Only a real dir of this user's is removed: never a link put in its place.
          const info = await lstat(dir).catch(() => null);
          if (!info?.isDirectory() || (uid !== undefined && info.uid !== uid)) return;
          await rm(dir, { recursive: true, force: true });
        },
        { acquireTimeoutMs: SHARED_LOCK_TIMEOUT_MS },
      ).catch(() => {});
    },
  };
}

async function removeOwnedOverlayDir(dir: string): Promise<"gone" | "removed"> {
  const info = await lstat(dir).catch(() => null);
  const uid = process.getuid?.();
  if (!info?.isDirectory() || (uid !== undefined && info.uid !== uid)) return "gone";
  await rm(dir, { recursive: true, force: true });
  return "removed";
}

type SharedSweepOutcome = "gone" | "own" | "inUse" | "removed" | "hermesHeld" | "keyInvalid";

async function evaluateSharedSweep(
  dir: string,
  locksDir: string | null,
): Promise<SharedSweepOutcome> {
  const marker = await readMarker(dir);
  if (marker === null) return "gone";
  const now = Date.now();
  if (marker.holders === undefined) {
    if (marker.pid === process.pid) return "own";
    if (holderAlive(marker.pid) && now - marker.createdAt < ABANDONED_MS) return "inUse";
    if (!(await restoreShimsFromOverlay(dir))) return "hermesHeld";
    return removeOwnedOverlayDir(dir);
  }
  const holders = marker.holders;
  const canonDir = await realpath(dir).catch(() => dir);
  const mine = joinedHere.get(canonDir);
  if (holders.some((h) => h.pid === process.pid && mine?.has(h.id))) return "own";
  // If our local overlay-key exists but is invalid/unreadable, we cannot verify
  // signatures: report failed instead of deleting a live holder's overlay, while
  // still removing overlays whose holders are all dead.
  const keyState =
    locksDir === null ? { state: "missing" as const } : await readSweepKeyState(locksDir);
  if (keyState.state === "invalid") {
    if (holders.some((h) => h.pid !== process.pid && isLive(h, now))) return "keyInvalid";
    if (!(await restoreShimsFromOverlay(dir))) return "hermesHeld";
    return removeOwnedOverlayDir(dir);
  }
  // Only holders signed with this config dir's sweep key can keep a crashed
  // overlay on disk. An overlay scoped to another config dir (when our key
  // is genuinely missing, or valid with a different scope tag) spares any
  // live holder carrying a 64-hex sweepTag, even if a newer holder crashed.
  const dirScope = /^aiand-claude-([0-9a-f]{8})[0-9a-f]{24}$/.exec(basename(dir))?.[1] ?? null;
  const foreignScoped =
    dirScope !== null &&
    (keyState.state === "missing" || dirScope !== overlayScopeTag(keyState.key));
  const keep = foreignScoped
    ? holders.some(
        (h) =>
          h.pid !== process.pid &&
          isLive(h, now) &&
          typeof h.sweepTag === "string" &&
          /^[0-9a-f]{64}$/.test(h.sweepTag),
      )
    : holders.some(
        (h) =>
          h.pid !== process.pid &&
          isSweepSigned(keyState.state === "ok" ? keyState.key : null, dir, h) &&
          isLive(h, now),
      );
  if (keep) return "inUse";
  if (!(await restoreShimsFromOverlay(dir))) return "hermesHeld";
  return removeOwnedOverlayDir(dir);
}

/** A shared overlay is judged and removed under its lock, so a launch joining it is never cut off. */
async function sweepShared(dir: string, result: OverlaySweep): Promise<void> {
  const locks = await inspectPrivateLocksDir();
  if (locks.state === "invalid") {
    result.failed.push({ dir, reason: locks.reason });
    return;
  }
  let outcome: SharedSweepOutcome;
  try {
    if (locks.state === "absent") {
      outcome = await evaluateSharedSweep(dir, null);
    } else {
      const lockPath = join(
        locks.locksDir,
        `overlay-${basename(dir).slice(OVERLAY_PREFIX.length)}`,
      );
      let locked = false;
      try {
        outcome = await withFileLock(
          lockPath,
          () => {
            locked = true;
            return evaluateSharedSweep(dir, locks.locksDir);
          },
          { acquireTimeoutMs: SHARED_LOCK_TIMEOUT_MS },
        );
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!locked && (code === "EACCES" || code === "EROFS")) {
          outcome = await evaluateSharedSweep(dir, locks.locksDir);
        } else {
          throw error;
        }
      }
    }
  } catch (error) {
    // A lock held this long belongs to one of this user's launches, joining or leaving.
    if ((error as NodeJS.ErrnoException).code === FILE_LOCK_TIMEOUT) result.inUse.push(dir);
    else result.failed.push({ dir, reason: reasonOf(error) });
    return;
  }
  if (outcome === "inUse") result.inUse.push(dir);
  else if (outcome === "removed") result.removed.push(dir);
  else if (outcome === "hermesHeld") result.failed.push({ dir, reason: HERMES_SHIM_HELD });
  else if (outcome === "keyInvalid") {
    result.failed.push({ dir, reason: "overlay sweep key is invalid or unreadable" });
  }
}

export type OverlaySweep = {
  /** Overlays deleted: their session is over. */
  removed: string[];
  /** Overlays left alone because the aiand process that made them still runs. */
  inUse: string[];
  /** Overlays that should have gone and did not, with why: they may still hold a key. */
  failed: { dir: string; reason: string }[];
};

/** Reason a sweep keeps an overlay: deleting it would break the user's `hermes` command. */
export const HERMES_SHIM_HELD = "a Hermes shim still points into it";

const reasonOf = (error: unknown): string =>
  (error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? String(error);

/**
 * Delete marked overlays whose session is over: the process that made them
 * is gone (or the overlay is older than any session runs). `minAgeMs` spares
 * younger ones, so a routine sweep never races a launch that just started.
 * Best-effort per dir: one that cannot be removed is reported in `failed`, not
 * fatal, because `logout --all` must not call itself complete while it still
 * holds a key.
 */
export async function sweepOverlays({
  minAgeMs = 0,
}: {
  minAgeMs?: number;
} = {}): Promise<OverlaySweep> {
  const result: OverlaySweep = { removed: [], inUse: [], failed: [] };
  // Keep the spelling of the original root: Hermes shims refer to it
  // literally. Only Sakana can have a second, separate temp location.
  const root = tmpdir();
  await sweepRoot(root, OVERLAY_PREFIX, minAgeMs, result);
  const fallback = sakanaFallback(root);
  if (fallback) await sweepRoot(fallback.root, fallback.prefix, minAgeMs, result);
  return result;
}

async function sweepRoot(
  root: string,
  prefix: string,
  minAgeMs: number,
  result: OverlaySweep,
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      result.failed.push({ dir: root, reason: reasonOf(error) });
    }
    return;
  }
  const now = Date.now();
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const dir = join(root, name);
    const marker = await readMarker(dir);
    if (marker === null) continue;
    const age = now - marker.createdAt;
    if (age < minAgeMs) continue;
    if (marker.holders !== undefined) {
      await sweepShared(dir, result);
      continue;
    }
    if (marker.pid === process.pid) continue;
    if (holderAlive(marker.pid) && age < ABANDONED_MS) {
      result.inUse.push(dir);
      continue;
    }
    try {
      // A crashed Hermes session leaves the user's store shims pointing into
      // its overlay: put them back first, and keep the overlay while any
      // still does, or the user's own `hermes` is left on a deleted path.
      if (!(await restoreShimsFromOverlay(dir))) {
        result.failed.push({ dir, reason: HERMES_SHIM_HELD });
        continue;
      }
      await rm(dir, { recursive: true, force: true });
      result.removed.push(dir);
    } catch (error) {
      // Held open (Windows), unreadable or vanished: the next sweep tries again.
      result.failed.push({ dir, reason: reasonOf(error) });
    }
  }
}

const SCAN_MAX_DEPTH = 3;
const SCAN_MAX_FILES = 64;
const SCAN_MAX_BYTES = 1_048_576;

/** Whether a file under `dir` holds one of `keys`. Bounded, and never follows a link. */
async function holdsAnyKey(dir: string, keys: readonly string[]): Promise<boolean> {
  let budget = SCAN_MAX_FILES;
  const visit = async (path: string, depth: number): Promise<boolean> => {
    const info = await lstat(path).catch(() => null);
    if (info === null) return false;
    if (info.isDirectory()) {
      if (depth >= SCAN_MAX_DEPTH) return false;
      for (const name of await readdir(path).catch(() => [] as string[])) {
        if (await visit(join(path, name), depth + 1)) return true;
      }
      return false;
    }
    if (!info.isFile() || info.size > SCAN_MAX_BYTES || budget <= 0) return false;
    budget -= 1;
    const text = await readFile(path, "utf8").catch(() => "");
    return keys.some((key) => key.length > 0 && text.includes(key));
  };
  return visit(dir, 0);
}

/**
 * `aiand-*` folders in the temp dir that hold one of `keys` and carry no
 * overlay marker: an aiand from before the marker left its overlay with
 * nothing to prove it ours, and a crash left the key inside. Nothing is
 * deleted, since a name and a key are not proof the folder is only an overlay;
 * the caller reports them. Folders that contain one of `around` (the config and
 * agent home dirs, wherever they sit) are not what is looked for.
 */
export async function findUnmarkedKeyDirs(
  keys: readonly string[],
  around: readonly string[],
): Promise<string[]> {
  const root = tmpdir();
  const found: string[] = [];
  const uid = process.getuid?.();
  const names = await readdir(root).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.startsWith(OVERLAY_PREFIX)) continue;
    const dir = join(root, name);
    if ((await readMarker(dir)) !== null) continue;
    const info = await lstat(dir).catch(() => null);
    if (!info?.isDirectory() || (uid !== undefined && info.uid !== uid)) continue;
    const real = await realpath(dir).catch(() => dir);
    if (around.some((path) => pathIsInside(real, path))) continue;
    if (await holdsAnyKey(dir, keys)) found.push(dir);
  }
  return found;
}
