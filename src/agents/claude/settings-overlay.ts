import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PRIVATE_FILE_MODE } from "../../fsutil.js";
import { joinSharedOverlay, makeOverlayDir } from "../overlays.js";

const SETTINGS_FILE = "settings.json";

/**
 * Where a launch's `--settings` file lives. Claude Code writes that path into
 * its sandbox rules, so a resumed session started from a new path gets a new
 * copy of those rules mid-conversation, and a gateway that moves system
 * messages to the front can no longer reuse the earlier prompt.
 * Launches with the same settings therefore share one overlay named after the
 * settings themselves; the key is part of that digest, so the name is
 * unguessable to other users of a shared tmp. A path that cannot be shared
 * falls back to a private overlay of its own, as every launch had before.
 */
export async function settingsOverlay(
  settingsText: (settingsPath: string) => string,
): Promise<{ file: string; leave: () => Promise<void> }> {
  const digest = createHash("sha256")
    .update("aiand claude --settings\0")
    .update(settingsText(`<${SETTINGS_FILE}>`))
    .digest("hex")
    .slice(0, 32);
  const shared = await joinSharedOverlay(`claude-${digest}`, async (dir) => {
    const file = join(dir, SETTINGS_FILE);
    const text = settingsText(file);
    if ((await readFile(file, "utf8").catch(() => null)) === text) return;
    // Not what this name holds (a crash mid-write): replaced, never written through.
    await rm(file, { force: true });
    await writeFile(file, text, { mode: PRIVATE_FILE_MODE, flag: "wx" });
  });
  if (shared) return { file: join(shared.dir, SETTINGS_FILE), leave: shared.leave };
  const dir = await makeOverlayDir("aiand-claude-");
  const file = join(dir, SETTINGS_FILE);
  try {
    await writeFile(file, settingsText(file), { mode: PRIVATE_FILE_MODE, flag: "wx" });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return { file, leave: () => rm(dir, { recursive: true, force: true }) };
}
