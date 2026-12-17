import { createHash } from "node:crypto";
import { join } from "node:path";
import { assertSafeProfileName, type LoadedCredential } from "../config.js";
import { withFileLock } from "../filelock.js";
import { configDir } from "../fsutil.js";

const SAFE_LOCK_PROFILE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

function refreshLockName(profileName: string): string {
  if (SAFE_LOCK_PROFILE.test(profileName)) {
    return `refresh-${profileName}`;
  }
  return `refresh-h-${createHash("sha256").update(profileName).digest("hex").slice(0, 24)}`;
}

export function withRefreshLock<T>(
  profileName: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  // The name becomes a file name under locks/.
  assertSafeProfileName(profileName);
  const lock = join(configDir(), "locks", refreshLockName(profileName));
  return withFileLock(lock, fn, { signal });
}

type Refreshed = { token: string; credential: LoadedCredential };
type Inflight = { promise: Promise<Refreshed>; signal?: AbortSignal };
const refreshInflight = new Map<string, Inflight>();

// A joining session can leave without cancelling the caller that owns the lock.
async function waitForRefresh(promise: Promise<Refreshed>, signal?: AbortSignal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([promise, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

// Concurrent requests share one result. Other processes, including Codex
// key exports, must wait so the same refresh token is never used twice.
export function refreshOnce(
  profileName: string,
  rotate: () => Promise<Refreshed>,
  signal?: AbortSignal,
): Promise<Refreshed> {
  const inflight = refreshInflight.get(profileName);
  if (inflight) {
    if (inflight.signal === signal) return inflight.promise;
    return waitForRefresh(inflight.promise, signal).catch((error: unknown) => {
      // Only the owner's cancelled wait permits a new attempt. A real grant
      // failure still belongs to every caller, even if the owner also exited.
      if (!inflight.signal?.aborted || error !== inflight.signal.reason) throw error;
      signal?.throwIfAborted();
      return refreshOnce(profileName, rotate, signal);
    });
  }

  const promise = withRefreshLock(profileName, rotate, signal);
  refreshInflight.set(profileName, { promise, signal });
  // Unregister before a waiting caller can take over after cancellation.
  const clear = () => refreshInflight.delete(profileName);
  void promise.then(clear, clear);
  return promise;
}
