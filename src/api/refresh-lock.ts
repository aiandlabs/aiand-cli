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
const refreshInflight = new Map<string, Promise<Refreshed>>();

// Concurrent requests share one result. Other processes, including Codex
// key exports, must wait so the same refresh token is never used twice.
export async function refreshOnce(
  profileName: string,
  rotate: () => Promise<Refreshed>,
  signal?: AbortSignal,
): Promise<Refreshed> {
  const inflight = refreshInflight.get(profileName);
  if (inflight) return inflight;

  const promise = withRefreshLock(profileName, rotate, signal);
  refreshInflight.set(profileName, promise);
  try {
    return await promise;
  } finally {
    refreshInflight.delete(profileName);
  }
}
