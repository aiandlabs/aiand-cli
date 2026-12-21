import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { agentHome, writeFileAtomic } from "../../config.js";
import { DEFAULT_FILE_MODE, existingFileMode } from "../../fsutil.js";
import { asObject, jsoncDelete, parseJsonc, readTextIfExists } from "../managed-file.js";
import { opencodeConfigDir } from "./surfaces.js";

/**
 * The one opencode.json both OpenCode programs read: the terminal
 * `opencode` (1.x and 2.x) and OpenCode Desktop's background service.
 * Both honor XDG_CONFIG_HOME, so `on` writes where they look.
 */
export function opencodeConfigPath(): string {
  return join(opencodeConfigDir(), "opencode.json");
}

/**
 * Where aiand wrote before it honored XDG_CONFIG_HOME. A config there that
 * carries our marker holds a baked key OpenCode never read; `off` strips it.
 */
export function legacyConfigPath(): string {
  return join(agentHome(), ".config", "opencode", "opencode.json");
}

export type LegacyStripResult = {
  stripped: boolean;
  note?: string;
  unparseable?: boolean;
};

export async function sameConfigPath(a: string, b: string): Promise<boolean> {
  if (resolve(a) === resolve(b)) return true;
  try {
    const [realA, realB] = await Promise.all([realpath(a), realpath(b)]);
    return realA === realB;
  } catch {
    return false;
  }
}

/**
 * Strip our marked provider from a pre-XDG config, if one is there, and say
 * so in the words of the command (`on` warns, `off` notes). `isOurs` is the
 * adapter's marker check; `providerId` its provider key. An `aiand` provider
 * without the marker is not ours and stays.
 */
export async function stripLegacyConfig(
  providerId: string,
  isOurs: (parsed: Record<string, unknown>) => boolean,
  command: "on" | "off",
): Promise<LegacyStripResult> {
  const path = legacyConfigPath();
  if (await sameConfigPath(path, opencodeConfigPath())) return { stripped: false };
  try {
    const outcome = await stripProvider(path, providerId, isOurs);
    if (outcome === "none") return { stripped: false };
    if (outcome === "unparseable") {
      return {
        stripped: false,
        unparseable: true,
        note: `${path} is not valid JSON and may still hold your ai& key; fix it, then check it by hand.`,
      };
    }
  } catch (error) {
    // `on` has already wired the current file; an unwritable old one is a
    // warning, not a failed `on`.
    if (command === "off") throw error;
    return {
      stripped: false,
      note: `Could not check ${path} for an old ai& key; check it by hand.`,
    };
  }
  return {
    stripped: true,
    note:
      command === "on"
        ? `Removed the aiand provider, with its key, from ${path}: OpenCode does not read that file while XDG_CONFIG_HOME is set.`
        : `stripped the aiand provider from ${path}, which OpenCode does not read while XDG_CONFIG_HOME is set`,
  };
}

async function stripProvider(
  path: string,
  providerId: string,
  isOurs: (parsed: Record<string, unknown>) => boolean,
): Promise<"stripped" | "none" | "unparseable"> {
  const raw = await readTextIfExists(path);
  if (!raw.trim()) return "none";
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asObject(parseJsonc(raw));
  } catch {
    return "unparseable";
  }
  if (!parsed) return "unparseable";
  if (!isOurs(parsed)) return "none";
  let text = jsoncDelete(raw, ["provider", providerId]);
  const left = (parseJsonc(text) as Record<string, unknown>).provider;
  if (left && typeof left === "object" && !Array.isArray(left) && Object.keys(left).length === 0) {
    text = jsoncDelete(text, ["provider"]);
  }
  // The file may hold another provider's key: keep the mode it has.
  await writeFileAtomic(path, text, { mode: (await existingFileMode(path)) ?? DEFAULT_FILE_MODE });
  return "stripped";
}
