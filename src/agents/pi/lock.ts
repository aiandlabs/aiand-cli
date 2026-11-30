import { join } from "node:path";
import { CliError } from "../../cli/errors.js";
import { configDir } from "../../config.js";
import { FILE_LOCK_TIMEOUT, withFileLock } from "../../filelock.js";

/**
 * Serialises every read-modify-write of one agent's config files across aiand
 * processes. `lockWaitMs` bounds the wait; unset, a live holder is waited for.
 * A caller that must finish can permit an unlocked fallback, which runs only
 * when acquisition failed, never when the locked operation itself failed.
 */
export async function withAgentConfigLock<T>(
  agent: { id: string; label: string },
  fn: () => Promise<T>,
  lockWaitMs?: number,
  allowUnlocked = false,
): Promise<T> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(agent.id)) {
    throw new CliError("Cannot take the agent config lock: the agent id is invalid.");
  }
  const lockPath = join(configDir(), "locks", `agent-${agent.id}`);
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
    if (allowUnlocked) return fn();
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
