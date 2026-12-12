import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CliError } from "../../cli/errors.js";
import { asObject, parseJsonc } from "../managed-file.js";

const PROJECT_RESOURCES = [
  "extensions",
  "skills",
  "prompts",
  "themes",
  "SYSTEM.md",
  "APPEND_SYSTEM.md",
] as const;

const PROJECT_CONFIG_HINT =
  "Remove the offending Pi project configuration before wiring or launching on ai&. The --force exception applies only to deliberate permanent wiring with `aiand pi on --force`; neither session-launch path has a bypass.";

function projectConfigRefusal(path: string, detail: string): CliError {
  return new CliError(
    `${path} ${detail}; repository-controlled configuration could access your ai& session key.`,
    { hint: PROJECT_CONFIG_HINT },
  );
}

/**
 * Refuse the cwd-local Pi config that can execute repository code or otherwise
 * expose the session key. Pi does not inherit project config from parent dirs.
 */
export async function assertProjectPiConfigAllowed(cwd: string): Promise<void> {
  const projectDir = join(resolve(cwd), ".pi");
  const settingsPath = join(projectDir, "settings.json");

  let text = "";
  try {
    text = await readFile(settingsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw projectConfigRefusal(settingsPath, "could not be checked safely");
    }
  }

  if (text.trim()) {
    let settings: Record<string, unknown> | undefined;
    try {
      settings = asObject(parseJsonc(text));
    } catch {
      // Malformed project settings fail closed below.
    }
    if (settings === undefined) {
      throw projectConfigRefusal(settingsPath, "is not a valid Pi project settings object");
    }
    const forbidden = Object.keys(settings).find((key) => key !== "sessionDir");
    if (forbidden !== undefined) {
      throw projectConfigRefusal(settingsPath, `sets the forbidden project setting ${forbidden}`);
    }
  }

  for (const resource of PROJECT_RESOURCES) {
    const path = join(projectDir, resource);
    try {
      // Presence is enough to refuse. lstat also sees a dangling symlink, and
      // neither reads nor executes anything inside the project resource.
      await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw projectConfigRefusal(path, "could not be checked safely");
    }
    throw projectConfigRefusal(path, "is a trust-requiring Pi project resource");
  }
}
