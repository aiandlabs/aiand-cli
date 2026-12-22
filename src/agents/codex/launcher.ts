import { lstatSync, realpathSync, type Stats, statSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { isSeaRuntime } from "../../sea.js";
import { findOnPath } from "../detect.js";
import { dotfilesRepoForSync } from "../git-tree.js";

/** Also the ownership marker: --strict-config rejects unknown keys, so no marker key can be added. */
export const AUTH_COMMAND = "aiand";

/** What Codex runs for the key: the program and the arguments that precede `key export`. */
export type AuthLauncher = { command: string; lead: string[] };

export type AuthLauncherRuntime = {
  execPath: string;
  entry: string;
  sea?: boolean;
  /** OS-verified LocalAppData path (never populated from ambient env). */
  knownLocalAppData?: string;
  /** Ignored for WindowsApps resolution; accepted for caller compatibility. */
  env?: NodeJS.ProcessEnv;
  /** Tests only: the shared temp roots a POSIX SEA fallback refuses (default /tmp and kin). */
  sharedTempRoots?: readonly string[];
};

/** This install's entry point (`dist/index.js`), when running under plain Node. */
function defaultAiandEntry(): string {
  if (isSeaRuntime()) return "";
  return fileURLToPath(new URL("../../index.js", import.meta.url));
}

const WINDOWS_ABS_PATH = /^[a-z]:[\\/]/i;
const CONTROL_CHARS = /[\0-\x1f\x7f]/;
const WINDOWS_INVALID_PATH_CHARS = /[\0-\x1f\x7f"<>|?*]/;
const WINDOWS_APPS_PACKAGE_EXE =
  /^[a-z]:\/program files(?: \(x86\))?\/windowsapps\/aiand\.cli_[^/]+\/aiand\.exe$/i;
const DISALLOWED_RECORDED_EXT =
  /\.(?:cmd|bat|com|ps1|vbs|vbe|js|jse|mjs|cjs|wsf|wsh|msc|lnk|scr|pif|sh|bash|zsh|py|pl|rb)$/i;
const STANDALONE_AIAND_TOKEN = /(?:^|[-_.])aiand(?:$|[-_.])/;
const NODE_PROGRAM_PREFIX = /^node(?:$|[-_.]|\d|js)/;

function hasUnsafeWindowsSegments(value: string): boolean {
  // Colons are only valid as the drive separator at index 1 (reject NTFS ADS).
  if (value.slice(2).includes(":")) return true;
  const tail = value.slice(3).replace(/[\\/]+$/, "");
  if (tail === "") return true;
  for (const segment of tail.split(/[\\/]/)) {
    if (segment === "" || segment === "." || segment === "..") return true;
    // Windows strips trailing dots and spaces, turning ".. " into "..".
    if (/[. ]$/.test(segment)) return true;
  }
  return false;
}

function isSafeWindowsFilePath(value: string): boolean {
  if (!WINDOWS_ABS_PATH.test(value) || WINDOWS_INVALID_PATH_CHARS.test(value)) return false;
  if (/[\\/]$/.test(value)) return false;
  return !hasUnsafeWindowsSegments(value);
}

function isSafePosixFilePath(value: string): boolean {
  if (!value.startsWith("/") || value.startsWith("//") || value.endsWith("/")) return false;
  if (CONTROL_CHARS.test(value)) return false;
  for (const segment of value.slice(1).split("/")) {
    if (segment === "" || segment === "." || segment === "..") return false;
  }
  return true;
}

function isSafeWindowsRoot(value: string): string | null {
  const trimmed = value.trim();
  if (!WINDOWS_ABS_PATH.test(trimmed) || WINDOWS_INVALID_PATH_CHARS.test(trimmed)) return null;
  if (hasUnsafeWindowsSegments(trimmed)) return null;
  const resolved = win32.resolve(trimmed);
  // Refuse a bare drive root like `C:\`.
  if (/^[a-z]:\\?$/i.test(resolved)) return null;
  return resolved;
}

/** True when `execPath` sits inside our versioned MSIX WindowsApps package directory. */
function isWindowsAppsPackagePath(execPath: string): boolean {
  if (!isSafeWindowsFilePath(execPath)) return false;
  const resolved = win32.resolve(execPath).replaceAll("\\", "/");
  return WINDOWS_APPS_PACKAGE_EXE.test(resolved);
}

/**
 * Resolve the OS-owned Windows user profile directory without consulting
 * ambient environment variables (`LOCALAPPDATA` / `USERPROFILE`). On Windows,
 * `os.userInfo().homedir` reads the process token via `GetUserProfileDirectoryW`.
 */
function osWindowsLocalAppData(knownLocalAppData?: string): string | null {
  if (knownLocalAppData !== undefined) {
    return isSafeWindowsRoot(knownLocalAppData);
  }
  if (process.platform !== "win32") return null;
  try {
    const home = userInfo().homedir;
    const safeHome = home ? isSafeWindowsRoot(home) : null;
    if (safeHome) {
      return isSafeWindowsRoot(win32.join(safeHome, "AppData", "Local"));
    }
  } catch {}
  return null;
}

/**
 * The executable path an external process (like `codex.exe`) can spawn for a
 * SEA binary. On MSIX, external processes cannot invoke the versioned binary
 * inside `C:\Program Files\WindowsApps\...` directly, so use the stable
 * App Execution Alias under the OS-verified LocalAppData WindowsApps directory.
 */
function resolveSeaExecutable(
  execPath: string,
  platform: NodeJS.Platform = process.platform,
  knownLocalAppData?: string,
): string {
  if (platform === "win32" && isWindowsAppsPackagePath(execPath)) {
    const localAppData = osWindowsLocalAppData(knownLocalAppData);
    if (localAppData) {
      return win32.join(localAppData, "Microsoft", "WindowsApps", `${AUTH_COMMAND}.exe`);
    }
  }
  return execPath;
}

const SHARED_TEMP_DIRS = ["/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp", "/dev/shm"];
const STICKY = 0o1000;

function underSharedTemp(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => path === root || path.startsWith(`${root}/`));
}

/**
 * True when nobody but the owner (or root) can swap the file at `normalized`:
 * it is outside the shared temp directories and any git work tree (a later
 * `git pull` would replace it), whether marked by a `.git` above it or by a
 * bare-style dotfiles repository whose work tree covers it, it and its
 * directory are closed to group and other writes, and every ancestor is too,
 * except a sticky directory that only root owns (where others cannot rename
 * what is not theirs).
 */
function pathExistsNoFollow(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isSafePosixPath(normalized: string, sharedTempRoots: readonly string[]): boolean {
  if (underSharedTemp(normalized, sharedTempRoots)) return false;
  if (dotfilesRepoForSync(normalized) !== null) return false;
  try {
    const target = statSync(normalized);
    if (!target.isFile() || (target.mode & 0o022) !== 0) return false;
  } catch {
    return false;
  }
  let current = dirname(normalized);
  let isDirectParent = true;
  for (;;) {
    if (pathExistsNoFollow(`${current}/.git`)) return false;
    let info: Stats;
    try {
      info = statSync(current);
    } catch {
      return false;
    }
    const writable = (info.mode & 0o022) !== 0;
    if (writable && (isDirectParent || (info.mode & STICKY) === 0 || info.uid !== 0)) {
      return false;
    }
    const up = dirname(current);
    if (up === current) return true;
    current = up;
    isDirectParent = false;
  }
}

/**
 * True when the path to `normalized` passes through a symbolic link that
 * root does not own. The executable itself must not be a link at all; an
 * ancestor may be one only when root owns it (macOS's /var, a merged /bin),
 * since whoever owns a link can repoint it after its path is baked.
 */
function hasForeignSymlink(normalized: string): boolean {
  let current = normalized;
  let isTarget = true;
  for (;;) {
    let info: Stats;
    try {
      info = lstatSync(current);
    } catch {
      return true;
    }
    if (info.isSymbolicLink() && (isTarget || info.uid !== 0)) return true;
    const up = dirname(current);
    if (up === current) return false;
    current = up;
    isTarget = false;
  }
}

function isSafePosixSeaExecutable(
  execPath: string,
  sharedTempRoots: readonly string[] = SHARED_TEMP_DIRS,
): boolean {
  if (!isAbsolute(execPath)) return false;
  const normalized = resolve(execPath);
  if (hasForeignSymlink(normalized)) return false;
  if (!isSafePosixPath(normalized, sharedTempRoots)) return false;
  try {
    const real = realpathSync(normalized);
    if (real !== normalized && !isSafePosixPath(real, sharedTempRoots)) return false;
  } catch {
    return false;
  }
  return true;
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
 * executable path when running a standalone SEA binary off PATH, only from a
 * location other users and git cannot change (isSafePosixSeaExecutable).
 */
export function resolveAuthLauncher(
  platform: NodeJS.Platform = process.platform,
  find: (bin: string) => string | null = findOnPath,
  node?: AuthLauncherRuntime,
): AuthLauncher | null {
  const sea = node?.sea ?? isSeaRuntime();
  const execPath = node?.execPath ?? process.execPath;
  if (platform === "win32") {
    if (sea) {
      return {
        command: resolveSeaExecutable(execPath, platform, node?.knownLocalAppData),
        lead: [],
      };
    }
    return { command: execPath, lead: [node?.entry ?? defaultAiandEntry()] };
  }
  if (find(AUTH_COMMAND) !== null) return { command: AUTH_COMMAND, lead: [] };
  if (sea && isSafePosixSeaExecutable(execPath, node?.sharedTempRoots)) {
    return { command: execPath, lead: [] };
  }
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
  if (sea) {
    return {
      command: resolveSeaExecutable(execPath, platform, runtime?.knownLocalAppData),
      lead: [],
    };
  }
  return { command: execPath, lead: [runtime?.entry ?? defaultAiandEntry()] };
}

export const spawnableByCodex = (command: unknown): boolean =>
  process.platform !== "win32" || (typeof command === "string" && /[\\/]/.test(command));

const isAbsoluteCommand = (command: unknown): command is string => {
  if (typeof command !== "string" || command === "" || CONTROL_CHARS.test(command)) return false;
  if (WINDOWS_ABS_PATH.test(command)) return isSafeWindowsFilePath(command);
  if (process.platform === "win32") return false;
  return isSafePosixFilePath(command);
};

const programName = (command: unknown): string | null =>
  typeof command === "string"
    ? command
        .split(/[\\/]/)
        .at(-1)!
        .toLowerCase()
        .replace(/\.(?:cmd|exe|bat)$/, "")
    : null;

/**
 * True when `command` has the shape of a standalone prebuilt `aiand` binary
 * (never `node`, a shell/script wrapper, or an unrelated executable).
 */
export function isRecordableStandaloneCommand(command: unknown): command is string {
  if (!isAbsoluteCommand(command)) return false;
  const base = command.split(/[\\/]/).at(-1)!.toLowerCase();
  if (base === "" || DISALLOWED_RECORDED_EXT.test(base)) return false;
  const stem = base.replace(/\.exe$/, "");
  if (stem === "" || stem === AUTH_COMMAND) return false;
  if (NODE_PROGRAM_PREFIX.test(stem)) return false;
  return STANDALONE_AIAND_TOKEN.test(stem);
}

function isSafePosixAncestors(
  startDir: string,
  startIsDirectParent: boolean,
  sharedTempRoots: readonly string[],
): boolean {
  let current = startDir;
  let isDirectParent = startIsDirectParent;
  for (;;) {
    if (underSharedTemp(current, sharedTempRoots)) return false;
    let linkInfo: Stats;
    try {
      linkInfo = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const up = dirname(current);
        if (up === current) return false;
        current = up;
        isDirectParent = false;
        continue;
      }
      return false;
    }
    if (linkInfo.isSymbolicLink() && linkInfo.uid !== 0) return false;
    if (pathExistsNoFollow(`${current}/.git`)) return false;
    let info: Stats;
    try {
      info = statSync(current);
    } catch {
      return false;
    }
    if (!info.isDirectory()) return false;
    const writable = (info.mode & 0o022) !== 0;
    if (writable && (isDirectParent || (info.mode & STICKY) === 0 || info.uid !== 0)) {
      return false;
    }
    const up = dirname(current);
    if (up === current) return true;
    current = up;
    isDirectParent = false;
  }
}

function isSafePosixRecordedCommand(
  command: string,
  sharedTempRoots: readonly string[] = SHARED_TEMP_DIRS,
): boolean {
  const normalized = resolve(command);
  if (underSharedTemp(normalized, sharedTempRoots)) return false;
  if (dotfilesRepoForSync(normalized) !== null) return false;
  try {
    const info = lstatSync(normalized);
    if (info.isSymbolicLink() || !info.isFile()) return false;
    return isSafePosixSeaExecutable(normalized, sharedTempRoots);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  if (!isSafePosixAncestors(dirname(normalized), true, sharedTempRoots)) return false;
  let existing = dirname(normalized);
  for (;;) {
    try {
      const real = realpathSync(existing);
      if (real !== existing) {
        const suffix = normalized.slice(existing === "/" ? 1 : existing.length);
        const resolvedFull = real === "/" ? `/${suffix}` : `${real}${suffix}`;
        if (
          underSharedTemp(real, sharedTempRoots) ||
          underSharedTemp(resolvedFull, sharedTempRoots)
        ) {
          return false;
        }
        if (dotfilesRepoForSync(resolvedFull) !== null) return false;
        if (!isSafePosixAncestors(real, existing === dirname(normalized), sharedTempRoots)) {
          return false;
        }
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      const up = dirname(existing);
      if (up === existing) return false;
      existing = up;
    }
  }
}

function isSafeWindowsRecordedCommand(command: string): boolean {
  try {
    const info = lstatSync(command);
    if (info.isSymbolicLink() || !info.isFile()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  let current = win32.dirname(command);
  for (;;) {
    try {
      const info = lstatSync(current);
      if (info.isSymbolicLink() || !info.isDirectory()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    const up = win32.dirname(current);
    if (up === current) return true;
    current = up;
  }
}

function isSafeRecordedCommand(command: unknown): command is string {
  if (!isRecordableStandaloneCommand(command)) return false;
  if (WINDOWS_ABS_PATH.test(command)) {
    return process.platform === "win32" ? isSafeWindowsRecordedCommand(command) : true;
  }
  return isSafePosixRecordedCommand(command);
}

function matchesRunningSeaExecutable(command: unknown): boolean {
  if (!isSeaRuntime() || !isAbsoluteCommand(command)) return false;
  try {
    const info = lstatSync(command);
    if (info.isSymbolicLink() || !info.isFile()) return false;
  } catch {
    return false;
  }
  if (process.platform !== "win32" && hasForeignSymlink(resolve(command))) return false;
  if (programName(process.execPath) !== programName(command)) return false;
  try {
    const a = realpathSync(command);
    const b = realpathSync(process.execPath);
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

// `node <install>/dist/index.js`: how Windows Node installs reach this aiand with no shim.
const isNodeEntryLaunch = (command: unknown, args: unknown[]): boolean =>
  programName(command) === "node" &&
  typeof args[0] === "string" &&
  args[0].replaceAll("/", "\\").toLowerCase().endsWith("\\dist\\index.js");

/** The arguments after the aiand program, or undefined when this is not aiand. */
export function authArguments(
  auth: Record<string, unknown> | undefined,
  recordedCommand?: string,
): unknown[] | undefined {
  const args = auth?.args;
  if (!Array.isArray(args)) return undefined;
  const name = programName(auth?.command);
  if (name === AUTH_COMMAND) return args;
  if (isNodeEntryLaunch(auth?.command, args)) return args.slice(1);
  // A renamed standalone prebuilt is ours when it is this very SEA binary or
  // matches a safe standalone auth command `on` recorded in CodexRecord.
  if (name !== null && matchesRunningSeaExecutable(auth?.command)) return args;
  if (
    recordedCommand !== undefined &&
    auth?.command === recordedCommand &&
    isSafeRecordedCommand(recordedCommand)
  ) {
    return args;
  }
  return undefined;
}
