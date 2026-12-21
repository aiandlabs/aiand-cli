import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { isSeaRuntime } from "../sea.js";

const NPM_UPDATE_HINT = "npm install -g @aiand/cli@latest";
const OWNERSHIP_MARKER = ".aiand-installer-owned";
const OWNERSHIP_MARKER_TEXT = "aiand-cli installer ownership marker";
const MAX_MARKER_BYTES = 256;
const MARKER_READ_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);

const CONTROL_CHARS = /[\0-\x1f\x7f\u0080-\u009f]/;
const UNC_OR_DEVICE_PATH = /^[/\\]{2}/;
const WINDOWS_DRIVE_ABS = /^[a-z]:[\\/]/i;
const WINDOWS_UNSAFE_HINT_CHARS = /[\0-\x1f\x7f\u0080-\u009f"$`<>|?*]/;
const GROUP_OR_OTHER_WRITE = 0o022;
const STICKY = 0o1000;

/**
 * The command to update this installation: the installer script for an
 * install.sh / install.ps1 install, npm for anything else (npm global, npx,
 * a dev checkout, a standalone prebuilt binary).
 * Windows runs the script through `powershell -ExecutionPolicy Bypass -File`,
 * which works under the default policy, scoped to that one process.
 */
export function updateInstallHint(opts?: {
  platform?: NodeJS.Platform;
  launched?: string;
  execPath?: string;
  sea?: boolean;
  aiandDir?: string | undefined;
  home?: string;
}): string {
  const platform = opts?.platform ?? process.platform;
  const sea = opts?.sea ?? isSeaRuntime();
  const launched =
    opts?.launched ?? (sea ? (opts?.execPath ?? process.execPath) : (process.argv[1] ?? ""));
  const rawHome = opts?.home ?? (sea ? osHomeDir() : homedir());
  const home = rawHome === undefined ? "" : stripTrailingSlashes(rawHome);
  const root = installerRoot(
    launched,
    opts?.aiandDir ?? process.env.AIAND_DIR,
    sea,
    platform,
    home,
  );
  if (root === undefined) return NPM_UPDATE_HINT;
  if (platform === "win32") {
    return `powershell -NoProfile -ExecutionPolicy Bypass -File "${root}\\install.ps1" update`;
  }
  const script =
    sea || root === `${home}/.aiand/cli`
      ? "~/.aiand/cli/install.sh"
      : shellQuote(`${root}/install.sh`);
  return `bash ${script} update`;
}

/**
 * Resolve the OS-owned home directory without consulting ambient environment
 * variables (`HOME` / `USERPROFILE`). Used for SEA installs so environment
 * overrides cannot redirect the update hint to an attacker-controlled script.
 */
function osHomeDir(): string | undefined {
  try {
    const dir = userInfo().homedir;
    return dir ? stripTrailingSlashes(dir) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Syntactic check that `value` is a local, absolute path free of UNC/device
 * prefixes, traversal segments, control characters, and (on Windows) NTFS ADS
 * colons or PowerShell metacharacters. Runs before any filesystem syscall.
 */
function isSafeLocalPath(value: string, platform: NodeJS.Platform): boolean {
  if (value === "" || CONTROL_CHARS.test(value) || UNC_OR_DEVICE_PATH.test(value)) {
    return false;
  }
  if (platform === "win32") {
    if (WINDOWS_UNSAFE_HINT_CHARS.test(value)) return false;
    let tail: string;
    if (WINDOWS_DRIVE_ABS.test(value)) {
      if (value.slice(2).includes(":")) return false;
      tail = value.slice(3);
    } else if (value.startsWith("/")) {
      tail = value.slice(1);
    } else {
      return false;
    }
    tail = stripTrailingSlashes(tail);
    if (tail === "") return false;
    for (const segment of tail.split(/[\\/]/)) {
      if (segment === "" || segment === "." || segment === "..") return false;
      if (/[. ]$/.test(segment)) return false;
    }
    return true;
  }
  if (!value.startsWith("/")) return false;
  const tail = stripTrailingSlashes(value.slice(1));
  if (tail === "") return false;
  for (const segment of tail.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return false;
  }
  return true;
}

/** The installer's install directory this CLI runs from, or undefined for
 * any other install (npm, a dev checkout, a standalone prebuilt binary). */
function installerRoot(
  launched: string,
  aiandDir: string | undefined,
  sea: boolean,
  platform: NodeJS.Platform,
  home: string,
): string | undefined {
  if (CONTROL_CHARS.test(launched) || UNC_OR_DEVICE_PATH.test(launched)) return undefined;
  const normalized = launched.replace(/\\/g, "/");
  const normalizedCheck = platform === "win32" ? normalized.toLowerCase() : normalized;
  const entries = sea
    ? platform === "win32"
      ? ["/aiand.exe", "/aiand"]
      : ["/aiand"]
    : ["/dist/index.js"];
  const entry = entries.find((candidate) => normalizedCheck.endsWith(candidate));
  if (entry === undefined) return undefined;
  const root = launched.slice(0, launched.length - entry.length);
  if (!isSafeLocalPath(root, platform)) return undefined;
  const normalizedRoot = normalizedCheck.slice(0, normalizedCheck.length - entry.length);
  if (sea) {
    // A prebuilt binary is the installer's only when it sits in the user's
    // own default installer directory next to the files that install wrote
    // there: a standalone download dropped into ~/.aiand/cli is not an
    // install. AIAND_DIR, ambient HOME/USERPROFILE, UNC paths, and symlinked
    // directories do not count.
    if (!isSafeLocalPath(home, platform)) return undefined;
    if (!matchesSeaHomeRoot(normalizedRoot, home, platform)) return undefined;
    if (!installerOwnsSeaRoot(root, launched, platform)) return undefined;
    return root;
  } else if (normalizedRoot.includes("/.aiand/")) {
    return root;
  }
  const dir = aiandDir ? stripTrailingSlashes(aiandDir).replace(/\\/g, "/") : undefined;
  const dirCheck = platform === "win32" ? dir?.toLowerCase() : dir;
  return dirCheck && normalizedRoot === dirCheck ? root : undefined;
}

function matchesSeaHomeRoot(
  normalizedRoot: string,
  home: string,
  platform: NodeJS.Platform,
): boolean {
  const homeNorm = home.replace(/\\/g, "/");
  const homeCheck = platform === "win32" ? homeNorm.toLowerCase() : homeNorm;
  if (normalizedRoot === `${homeCheck}/.aiand/cli`) return true;
  // Allow OS-owned ancestor symlinks (e.g. macOS /var -> /private/var) when
  // resolving `home`, never user-owned symlinks.
  if (process.platform !== "win32" && platform !== "win32") {
    if (hasForeignSymlink(home, false)) return false;
  } else {
    try {
      if (lstatSync(home).isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  try {
    const realHome = stripTrailingSlashes(realpathSync(home));
    if (!isSafeLocalPath(realHome, platform)) return false;
    const realHomeNorm = realHome.replace(/\\/g, "/");
    const realHomeCheck = platform === "win32" ? realHomeNorm.toLowerCase() : realHomeNorm;
    return normalizedRoot === `${realHomeCheck}/.aiand/cli`;
  } catch {
    return false;
  }
}

/**
 * True when `target` (when `rejectTargetSymlink` is true) is a symlink or any
 * ancestor symlink is not owned by root (allowing OS symlinks like macOS /var).
 */
function hasForeignSymlink(target: string, rejectTargetSymlink: boolean): boolean {
  let current = target;
  let isTarget = true;
  for (;;) {
    let info: Stats;
    try {
      info = lstatSync(current);
    } catch {
      return true;
    }
    if (info.isSymbolicLink() && ((isTarget && rejectTargetSymlink) || info.uid !== 0)) {
      return true;
    }
    const up = dirname(current);
    if (up === current) return false;
    current = up;
    isTarget = false;
  }
}

function isOwnedPrivatePosix(info: Stats, uid: number | undefined): boolean {
  if ((info.mode & GROUP_OR_OTHER_WRITE) !== 0) return false;
  if (uid !== undefined && info.uid !== uid) return false;
  return true;
}

function isSafePosixSeaDir(root: string): boolean {
  if (hasForeignSymlink(root, true)) return false;
  const uid = process.getuid?.();
  const parent = dirname(root);
  for (const dir of [root, parent]) {
    let info: Stats;
    try {
      info = lstatSync(dir);
    } catch {
      return false;
    }
    if (!info.isDirectory() || !isOwnedPrivatePosix(info, uid)) return false;
  }
  let current = dirname(parent);
  for (;;) {
    let info: Stats;
    try {
      info = lstatSync(current);
    } catch {
      return false;
    }
    if (!info.isSymbolicLink()) {
      const writable = (info.mode & GROUP_OR_OTHER_WRITE) !== 0;
      if (
        writable &&
        ((info.mode & STICKY) === 0 || ((info.mode & 0o002) !== 0 && info.uid !== 0))
      ) {
        return false;
      }
    }
    const up = dirname(current);
    if (up === current) return true;
    current = up;
  }
}

function hasValidOwnershipMarker(markerPath: string, checkPosix: boolean): boolean {
  let fd: number;
  try {
    fd = openSync(markerPath, MARKER_READ_FLAGS);
  } catch {
    return false;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_MARKER_BYTES) return false;
    if (checkPosix) {
      if (!isOwnedPrivatePosix(info, process.getuid?.()) || info.nlink !== 1) return false;
    }
    const buf = Buffer.allocUnsafe(MAX_MARKER_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > MAX_MARKER_BYTES) return false;
    return buf.subarray(0, total).toString("utf8").trim() === OWNERSHIP_MARKER_TEXT;
  } catch {
    return false;
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

/** The installer's ownership marker and update script, both beside the binary. */
function installerOwnsSeaRoot(root: string, launched: string, platform: NodeJS.Platform): boolean {
  const checkPosix = process.platform !== "win32" && platform !== "win32";
  try {
    if (!lstatSync(root).isDirectory() || !lstatSync(dirname(root)).isDirectory()) return false;
  } catch {
    return false;
  }
  if (checkPosix && !isSafePosixSeaDir(root)) return false;

  const uid = checkPosix ? process.getuid?.() : undefined;
  const script = platform === "win32" ? "install.ps1" : "install.sh";
  for (const name of [OWNERSHIP_MARKER, script]) {
    let info: Stats;
    try {
      info = lstatSync(join(root, name));
    } catch {
      return false;
    }
    if (!info.isFile()) return false;
    if (checkPosix && (!isOwnedPrivatePosix(info, uid) || info.nlink !== 1)) return false;
  }

  if (!hasValidOwnershipMarker(join(root, OWNERSHIP_MARKER), checkPosix)) return false;

  // If the executable path exists on disk, verify it is a regular file (not a
  // symlink) and closed to other users' writes on POSIX.
  try {
    const execInfo = lstatSync(launched);
    if (!execInfo.isFile()) return false;
    if (checkPosix && !isOwnedPrivatePosix(execInfo, uid)) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") return false;
  }

  return true;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) end -= 1;
  return value.slice(0, end);
}

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}
