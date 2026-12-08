import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { CliError } from "../../cli/errors.js";
import { configDir } from "../../config.js";
import { FILE_LOCK_TIMEOUT, LOCK_HUNG_MS, withFileLock } from "../../filelock.js";

/** The ids `logout --all` recognises as agent locks; anything else could name a path outside `locks`. */
const AGENT_ID = /^[a-z0-9][a-z0-9-]*$/;

/**
 * How long a plain `off` waits on a busy agent lock before giving up. A holder
 * that stopped beating is reclaimed after LOCK_HUNG_MS, so this must outlast
 * that; a holder still beating after twice as long is not finishing soon.
 */
export const OFF_AGENT_LOCK_WAIT_MS = 2 * LOCK_HUNG_MS;

/**
 * Serialises every read-modify-write of one agent's config files across aiand
 * processes. It never falls back to running unlocked: a run that cannot take
 * the lock fails, since interleaving is what leaves the files broken.
 * `lockWaitMs` bounds the wait; unset, a live holder is waited for (`off` always passes one).
 */
export async function withAgentConfigLock<T>(
  agent: { id: string; label: string },
  fn: () => Promise<T>,
  lockWaitMs?: number,
): Promise<T> {
  if (!AGENT_ID.test(agent.id)) {
    throw new CliError(
      `Cannot take the ${agent.label} config lock: its id is not a valid agent id (a-z, 0-9, -).`,
    );
  }
  const locks = join(configDir(), "locks");
  // A symlinked `locks` would put the lock file, and logout --all's cleanup of
  // it, in whatever directory the link names.
  const locksInfo = await lstat(locks).catch(() => null);
  if (locksInfo !== null && !locksInfo.isDirectory()) {
    throw new CliError(`Cannot take the ${agent.label} config lock: ${locks} is not a directory.`, {
      hint: "Remove it, then try again. aiand creates the directory itself.",
    });
  }
  const lockPath = join(locks, `agent-${agent.id}`);
  const options = lockWaitMs === undefined ? {} : { acquireTimeoutMs: lockWaitMs };
  let acquired = false;
  try {
    return await withFileLock(
      lockPath,
      () => {
        acquired = true;
        return fn();
      },
      options,
    );
  } catch (error) {
    if (acquired) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === FILE_LOCK_TIMEOUT) {
      throw new CliError(`Another aiand run is still changing the ${agent.label} config.`, {
        hint: `Wait for it to finish, then run aiand ${agent.id} off again.`,
      });
    }
    if (code === "EEXIST" || code === "EISDIR" || code === "ENOTDIR") {
      throw new CliError(`Cannot take the ${agent.label} config lock: ${lockPath} is not a file.`, {
        hint: "Check that the locks directory and its entries are usable, then try again.",
      });
    }
    throw error;
  }
}
