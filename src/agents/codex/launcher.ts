import { win32 } from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { findOnPath } from "../detect.js";

/** Also the ownership marker: --strict-config rejects unknown keys, so no marker key can be added. */
export const AUTH_COMMAND = "aiand";

/** What Codex runs for the key: the program and the arguments that precede `key export`. */
export type AuthLauncher = { command: string; lead: string[] };

export type AuthLauncherRuntime = {
  execPath: string;
  entry: string;
  sea?: boolean;
  env?: NodeJS.ProcessEnv;
};

/** Safe check for Node's Single Executable Application runtime. */
function isSeaRuntime(): boolean {
  try {
    return isSea();
  } catch {
    return false;
  }
}

/** This install's entry point (`dist/index.js`), when running under plain Node. */
function defaultAiandEntry(): string {
  if (isSeaRuntime()) return "";
  return fileURLToPath(new URL("../../index.js", import.meta.url));
}

/** Read `name` case-insensitively: a copied `process.env` loses Windows' case folding. */
function windowsEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const upper = name.toUpperCase();
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === upper);
  return key === undefined ? undefined : env[key];
}

const WINDOWS_APPS_PACKAGE_DIR = /(?:^[a-z]:)?\/program files(?: \(x86\))?\/windowsapps\//i;

/** True when `execPath` sits inside a versioned MSIX WindowsApps package directory. */
function isWindowsAppsPackagePath(execPath: string): boolean {
  const normalized = execPath.replaceAll("\\", "/");
  return WINDOWS_APPS_PACKAGE_DIR.test(normalized);
}

/**
 * The executable path an external process (like `codex.exe`) can spawn for a
 * SEA binary. On MSIX, external processes cannot invoke the versioned binary
 * inside `C:\Program Files\WindowsApps\...` directly, so use the stable
 * App Execution Alias under `%LOCALAPPDATA%\Microsoft\WindowsApps\aiand.exe`.
 */
function resolveSeaExecutable(
  execPath: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === "win32" && isWindowsAppsPackagePath(execPath)) {
    const localAppData = windowsEnv(env, "LOCALAPPDATA")?.trim();
    if (localAppData) {
      return win32.join(localAppData, "Microsoft", "WindowsApps", `${AUTH_COMMAND}.exe`);
    }
    const userProfile = windowsEnv(env, "USERPROFILE")?.trim();
    if (userProfile) {
      return win32.join(
        userProfile,
        "AppData",
        "Local",
        "Microsoft",
        "WindowsApps",
        `${AUTH_COMMAND}.exe`,
      );
    }
  }
  return execPath;
}

/**
 * What to bake as the auth command, or null when no aiand resolves outside
 * the current directory. Windows Node installs bake `node` and the absolute
 * entry script: the `aiand.cmd` (or npm) shim would be run by cmd.exe, which
 * tries Codex's working directory, a project repo, before PATH for the `node`
 * it falls back to, and a bare `aiand` would search that directory too (Codex
 * also spawns without a PATHEXT lookup, so it misses `aiand.cmd`). Windows SEA
 * installs invoke the executable directly (using the WindowsApps alias for
 * MSIX) with no entry script. POSIX keeps the bare name when `aiand` is on
 * PATH so a Node/prebuilt switch keeps working, and falls back to the SEA
 * executable path when running a standalone SEA binary off PATH.
 */
export function resolveAuthLauncher(
  platform: NodeJS.Platform = process.platform,
  find: (bin: string) => string | null = findOnPath,
  node?: AuthLauncherRuntime,
): AuthLauncher | null {
  const sea = node?.sea ?? isSeaRuntime();
  const execPath = node?.execPath ?? process.execPath;
  const env = node?.env ?? process.env;
  if (platform === "win32") {
    if (sea) return { command: resolveSeaExecutable(execPath, platform, env), lead: [] };
    return { command: execPath, lead: [node?.entry ?? defaultAiandEntry()] };
  }
  if (find(AUTH_COMMAND) !== null) return { command: AUTH_COMMAND, lead: [] };
  if (sea) return { command: execPath, lead: [] };
  return null;
}

/**
 * What `run-agent codex` passes for `model_providers.aiand.auth`: this very
 * aiand, so the session works from npx, a checkout, or a standalone SEA binary
 * with no aiand on PATH.
 */
export function resolveSessionAuthLauncher(
  platform: NodeJS.Platform = process.platform,
  runtime?: AuthLauncherRuntime,
): AuthLauncher {
  const sea = runtime?.sea ?? isSeaRuntime();
  const execPath = runtime?.execPath ?? process.execPath;
  const env = runtime?.env ?? process.env;
  if (sea) {
    return { command: resolveSeaExecutable(execPath, platform, env), lead: [] };
  }
  return { command: execPath, lead: [runtime?.entry ?? defaultAiandEntry()] };
}

export const spawnableByCodex = (command: unknown): boolean =>
  process.platform !== "win32" || (typeof command === "string" && /[\\/]/.test(command));

const programName = (command: unknown): string | null =>
  typeof command === "string"
    ? command
        .split(/[\\/]/)
        .at(-1)!
        .toLowerCase()
        .replace(/\.(?:cmd|exe|bat)$/, "")
    : null;

const AIAND_PROGRAM = /^aiand(?:-(?:darwin|linux|win32)-(?:arm64|x64))?$/;

// `node <install>/dist/index.js`: how Windows Node installs reach this aiand with no shim.
const isNodeEntryLaunch = (command: unknown, args: unknown[]): boolean =>
  programName(command) === "node" &&
  typeof args[0] === "string" &&
  args[0].replaceAll("/", "\\").toLowerCase().endsWith("\\dist\\index.js");

/** The arguments after the aiand program, or undefined when this is not aiand. */
export function authArguments(auth: Record<string, unknown> | undefined): unknown[] | undefined {
  const args = auth?.args;
  if (!Array.isArray(args)) return undefined;
  const name = programName(auth?.command);
  if (name !== null && AIAND_PROGRAM.test(name)) return args;
  return isNodeEntryLaunch(auth?.command, args) ? args.slice(1) : undefined;
}
