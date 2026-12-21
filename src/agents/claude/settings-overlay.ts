import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { configDir, PRIVATE_FILE_MODE, restrictToOwner } from "../../fsutil.js";
import { joinSharedOverlay, makeOverlayDir } from "../overlays.js";

const SETTINGS_FILE = "settings.json";

/**
 * Whether the settings file already in a shared overlay can be handed to
 * Claude as it is: a regular file (not a link, and with no other name), owned
 * by this user, closed to everyone else, and holding exactly `text`. It is
 * judged through one handle opened without following a link, and that handle
 * must be the entry lstat saw. On Windows, where the mode means nothing, its
 * owner-only DACL is put back instead.
 */
async function reusable(file: string, text: string): Promise<boolean> {
  const entry = await lstat(file).catch(() => null);
  if (!entry?.isFile()) return false;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(
    () => null,
  );
  if (handle === null) return false;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.dev !== entry.dev || info.ino !== entry.ino) return false;
    if (info.nlink !== 1) return false;
    const uid = process.getuid?.();
    if (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0)) return false;
    if ((await handle.readFile("utf8")) !== text) return false;
  } finally {
    await handle.close();
  }
  return restrictToOwner(file, { dir: false });
}

/**
 * Write `text` to a new private file beside `file` and rename it over
 * whatever is there. The rename replaces a link or a lax file rather than
 * writing through it, and a launch already using the path never sees it
 * missing or half written.
 */
async function replaceSettings(file: string, text: string): Promise<void> {
  const next = `${file}.${randomBytes(6).toString("hex")}`;
  await writeFile(next, text, { mode: PRIVATE_FILE_MODE, flag: "wx" });
  try {
    if (!(await restrictToOwner(next, { dir: false }))) {
      throw new Error(`Could not restrict ${next} to the current user.`);
    }
    await rename(next, file);
  } catch (error) {
    await rm(next, { force: true });
    throw error;
  }
}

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
  const template = settingsText(`<${SETTINGS_FILE}>`);
  // Scope the shared overlay name and holder secret to this config dir as well
  // as the settings: without sandbox denyRead (Windows, or Linux without bwrap),
  // two config dirs with the same settings would otherwise share one temp dir
  // while locking different files and signing with different sweep keys.
  const scope = resolve(configDir());
  const digest = createHash("sha256")
    .update("aiand claude --settings\0")
    .update(scope)
    .update("\0")
    .update(template)
    .digest("hex")
    .slice(0, 32);
  // Signs this launch's holder entry: only a launch with the same settings (key and all) has it.
  const secret = createHash("sha256")
    .update("aiand claude --settings holder\0")
    .update(scope)
    .update("\0")
    .update(template)
    .digest();
  const shared = await joinSharedOverlay(`claude-${digest}`, secret, async (dir) => {
    const file = join(dir, SETTINGS_FILE);
    const text = settingsText(file);
    // Anything else there (a crash mid-write, a lax mode, a link) is replaced, never trusted.
    if (!(await reusable(file, text))) await replaceSettings(file, text);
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
