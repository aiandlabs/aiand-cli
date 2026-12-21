import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { msg } from "../../cli/i18n.js";
import { printNotes } from "../../cli/output.js";
import { fsCliError } from "../managed-file.js";

// The Sakana skills loader reads <id>/SKILL.md. A shared directory stays
// outside the writable session. Copy only these files, never nested links.
export async function copySharedSkills(source: string, overlay: string): Promise<void> {
  try {
    const skills = join(overlay, "skills");
    await mkdir(skills, { mode: 0o700 });
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(source, entry.name);
      try {
        if (await lstat(join(dir, ".git")).catch(missing)) continue;
        const file = join(dir, "SKILL.md");
        if (!(await lstat(file)).isFile()) continue;
        const dest = join(skills, entry.name);
        await mkdir(dest, { mode: 0o700 });
        await copyFile(file, join(dest, "SKILL.md"), constants.COPYFILE_EXCL);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue;
        if (code !== "EACCES" && code !== "EPERM") throw error;
        printNotes([
          msg(
            `Skipping unreadable skill folder ${dir}.`,
            `読み取れないスキルフォルダー ${dir} をスキップします。`,
          ),
        ]);
      }
    }
  } catch (error) {
    throw fsCliError(source, error) ?? error;
  }
}

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code === "ENOENT") return undefined;
  throw error;
}
