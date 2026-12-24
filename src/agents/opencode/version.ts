import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { lstat, mkdir, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { agentPathEnv, scrubAgentEnv } from "../../cli/spawn-env.js";
import { resolveWindowsCommand } from "../../cli/win-spawn.js";
import { configDir } from "../../config.js";
import { PRIVATE_DIR_MODE, restrictToOwner, syncConfigMarker } from "../../fsutil.js";
import { detectBinary } from "../detect.js";
import { writePrivateFileExclusive } from "../overlay-key.js";

/** The two npm packages that ship `opencode`, and their fixed path segments under `node_modules`. */
const OPENCODE_PACKAGE_SEGMENTS: Readonly<
  Record<"opencode-ai" | "@opencode/cli", readonly string[]>
> = {
  "opencode-ai": ["opencode-ai"],
  "@opencode/cli": ["@opencode", "cli"],
};
const OPENCODE_PACKAGES = new Set<string>(Object.keys(OPENCODE_PACKAGE_SEGMENTS));
const MAX_PACKAGE_JSON_BYTES = 64 * 1024;
const MAX_VERSION_CACHE_BYTES = 4096;
const VERSION_CACHE_FILE = "opencode-version.json";
const SEMVER_MAJOR_RE = /^([1-9]\d*)\.\d+\.\d+(?:[-+].*)?$/;
const NPM_SHIM_HEADER_RE = /^(?:#!|@(?:echo|if|setlocal)\b|\$basedir\s*=)/i;
const NPM_SHIM_TARGET_RE =
  /(?:%dp0%[/\\]|%~dp0[/\\]?|\$basedir[/\\])node_modules[/\\](opencode-ai|@opencode[/\\]cli)[/\\]bin[/\\]opencode(?:\.(?:exe|cmd|bat|ps1|c?m?js)|\$exe)?(?=$|["'\s&|;])/i;
// npm's cmd-shim invokes the binary directly or through Node, forwarding all args.
const NPM_SHIM_COMMANDS = [
  /^exec\s+(?:(?:node|"\$basedir\/node(?:\.exe)?")\s+)?"<target>"\s+"\$@"$/,
  /^(?:\$input\s*\|\s*)?&\s+(?:"(?:\$basedir\/)?node\$exe"\s+)?"<target>"\s+\$args$/i,
  /^(?:endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & )?(?:"%_prog%"\s+)?"<target>"\s+%\*$/i,
];
const VERSION_MANAGER_RE = /\b(?:mise|volta|asdf|rtx|proto|fnm|nvm|nodenv|anyenv|vfox|corepack)\b/i;

type ReadRegularFileOptions = {
  noFollow?: boolean;
  requireCurrentUser?: boolean;
  /** POSIX mode bits that must be clear (e.g. `0o077` for private files, `0o002` for non-world-writable). */
  forbidModeBits?: number;
  requireSingleLink?: boolean;
};

/**
 * Read a small regular file safely from a single fd without blocking on FIFOs
 * or OOMing on oversized files. When `noFollow` is true, symlinks are refused
 * and `dev`/`ino` are matched between `lstat` and `fstat` to close TOCTOU gaps.
 */
function readBoundedRegularFileSync(
  filePath: string,
  maxBytes: number,
  options: ReadRegularFileOptions = {},
): string | null {
  const {
    noFollow = false,
    requireCurrentUser = false,
    forbidModeBits = 0,
    requireSingleLink = false,
  } = options;
  let fd: number | undefined;
  try {
    let pre: ReturnType<typeof lstatSync> | undefined;
    if (noFollow) {
      pre = lstatSync(filePath);
      if (!pre.isFile()) return null;
    }
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NONBLOCK ?? 0) |
      (fsConstants.O_NOCTTY ?? 0) |
      (noFollow ? (fsConstants.O_NOFOLLOW ?? 0) : 0);
    fd = openSync(filePath, flags);
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > maxBytes) return null;
    if (pre !== undefined && (stats.dev !== pre.dev || stats.ino !== pre.ino)) return null;
    if (requireSingleLink && stats.nlink !== 1) return null;
    const uid = process.getuid?.();
    if (uid !== undefined) {
      if (requireCurrentUser && stats.uid !== uid) return null;
      if (forbidModeBits !== 0 && (stats.mode & forbidModeBits) !== 0) return null;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(maxBytes + 1, 8192));
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

const sameCanonicalPath = (a: string, b: string): boolean => {
  const fold = process.platform === "win32";
  return fold ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
};

/**
 * Walk `segments` below canonical `baseDir` without traversing any symlink or
 * world-writable directory, confirming the final realpath stays at the exact
 * expected location inside `baseDir`.
 */
function resolveDirectSubdirNoSymlinks(
  baseDir: string,
  segments: readonly string[],
): string | null {
  const uid = process.getuid?.();
  try {
    const baseStats = lstatSync(baseDir);
    if (!baseStats.isDirectory() || (uid !== undefined && (baseStats.mode & 0o002) !== 0)) {
      return null;
    }
  } catch {
    return null;
  }
  let cur = baseDir;
  for (const seg of segments) {
    cur = join(cur, seg);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch {
      return null;
    }
    if (!st.isDirectory()) return null;
    if (uid !== undefined && (st.mode & 0o002) !== 0) return null;
  }
  try {
    const realCur = realpathSync(cur);
    return sameCanonicalPath(realCur, cur) ? realCur : null;
  } catch {
    return null;
  }
}

/** True when `pkgDir` ends with `node_modules/<pkgName>` (e.g. `node_modules/@opencode/cli`). */
function matchesNodeModulesPackage(pkgDir: string, pkgName: string): boolean {
  const expected = ["node_modules", ...pkgName.split("/")];
  const parts = resolve(pkgDir)
    .split(/[/\\]+/)
    .filter(Boolean);
  if (parts.length < expected.length) return false;
  const tail = parts.slice(-expected.length);
  const fold = process.platform === "win32";
  return expected.every((seg, i) =>
    fold ? tail[i]!.toLowerCase() === seg.toLowerCase() : tail[i] === seg,
  );
}

function readPackageMajorFromDir(
  pkgDir: string,
  expectedPkg?: "opencode-ai" | "@opencode/cli",
): number | null {
  let realPkgDir: string;
  try {
    realPkgDir = realpathSync(pkgDir);
    const dirStats = lstatSync(realPkgDir);
    const uid = process.getuid?.();
    if (!dirStats.isDirectory() || (uid !== undefined && (dirStats.mode & 0o002) !== 0)) {
      return null;
    }
  } catch {
    return null;
  }
  if (expectedPkg !== undefined && !matchesNodeModulesPackage(realPkgDir, expectedPkg)) {
    return null;
  }
  const raw = readBoundedRegularFileSync(join(realPkgDir, "package.json"), MAX_PACKAGE_JSON_BYTES, {
    noFollow: true,
    forbidModeBits: 0o002,
  });
  if (raw === null) return null;
  try {
    const pkg = JSON.parse(raw) as unknown;
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return null;
    if (!Object.hasOwn(pkg, "name") || !Object.hasOwn(pkg, "version")) return null;
    const { name, version } = pkg as { name?: unknown; version?: unknown };
    if (typeof name !== "string" || !OPENCODE_PACKAGES.has(name)) return null;
    if (expectedPkg !== undefined && name !== expectedPkg) return null;
    if (!matchesNodeModulesPackage(realPkgDir, name)) return null;
    const match = typeof version === "string" ? SEMVER_MAJOR_RE.exec(version) : null;
    const major = match ? Number(match[1]) : Number.NaN;
    return Number.isSafeInteger(major) ? major : null;
  } catch {
    return null;
  }
}

/**
 * The single npm OpenCode package referenced by an npm `cmd-shim` script
 * (`.cmd`, `.ps1`, or POSIX sh shim next to `node_modules/<pkg>`), or null
 * when the file is not an unambiguous npm shim.
 */
function npmShimPackage(shimText: string): "opencode-ai" | "@opencode/cli" | null {
  if (shimText.includes("\0")) return null;
  const clean = (shimText.startsWith("\uFEFF") ? shimText.slice(1) : shimText).trimStart();
  if (!NPM_SHIM_HEADER_RE.test(clean) || VERSION_MANAGER_RE.test(clean)) return null;
  const found = new Set<"opencode-ai" | "@opencode/cli">();
  for (const line of clean.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (
      !trimmed ||
      trimmed.startsWith("#") ||
      trimmed.startsWith("::") ||
      /^rem(?:\s|$)/i.test(trimmed) ||
      /^@?echo(?:\s|$)/i.test(trimmed)
    ) {
      continue;
    }
    const match = NPM_SHIM_TARGET_RE.exec(trimmed);
    if (!match) {
      // The npm package may be a fallback for a different executable.
      if (/\bexec\s|\$@|\$args\b|%\*/i.test(trimmed)) return null;
      continue;
    }
    // Printed paths and other shell expressions tell us nothing about what runs.
    const command = trimmed.replace(match[0], "<target>");
    if (!NPM_SHIM_COMMANDS.some((pattern) => pattern.test(command))) return null;
    const normalized = match[1]!.replaceAll("\\", "/").toLowerCase();
    if (normalized === "opencode-ai") found.add("opencode-ai");
    else if (normalized === "@opencode/cli") found.add("@opencode/cli");
  }
  if (found.size !== 1) return null;
  return found.values().next().value ?? null;
}

/**
 * The npm package version behind a resolved `opencode`, read from its
 * package.json without running it: `<node_modules>/<pkg>/bin/opencode[.exe]`
 * on POSIX, or an npm shim next to `node_modules/<pkg>` (e.g. Windows `.cmd`)
 * for both `opencode-ai` (1.x) and `@opencode/cli` (2.x).
 */
function packageMajor(bin: string, resolved: string): number | null {
  try {
    const real = realpathSync(resolved);
    if (basename(dirname(real)).toLowerCase() === "bin") {
      const direct = readPackageMajorFromDir(dirname(dirname(real)));
      if (direct !== null) return direct;
    }
    if (isVersionManagerPath(bin, resolved, real)) return null;
    // `$basedir` / `%~dp0` in an npm shim resolves relative to `resolved`, not a
    // symlink target in another directory, so require both to share one real dir.
    const shimDir = dirname(real);
    if (!sameCanonicalPath(realpathSync(dirname(resolved)), shimDir)) return null;
    const shimText = readBoundedRegularFileSync(real, MAX_SHIM_SCRIPT_BYTES, {
      noFollow: true,
      forbidModeBits: 0o002,
    });
    if (shimText !== null) {
      const pkgName = npmShimPackage(shimText);
      if (pkgName !== null) {
        const segments = OPENCODE_PACKAGE_SEGMENTS[pkgName];
        const pkgDir = resolveDirectSubdirNoSymlinks(shimDir, ["node_modules", ...segments]);
        if (pkgDir !== null) return readPackageMajorFromDir(pkgDir, pkgName);
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** What the last `--version` answered, for the binary file it asked. */
type VersionCache = { path: string; mtimeMs: number; size: number; ino: number; major: number };

const SHIM_DIR_SEGMENTS = new Set(["shims", ".volta", "volta"]);
const SHIM_SCRIPT_RE =
  /(?:\b(?:mise|volta|asdf|rtx|proto|fnm|nvm|nodenv|anyenv|vfox|corepack)\b|^\s*exec\s)/im;
const MAX_SHIM_SCRIPT_BYTES = 4096;

function hasPathSegment(filePath: string, segments: ReadonlySet<string>): boolean {
  return dirname(filePath)
    .split(/[/\\]+/)
    .some((part) => segments.has(part.toLowerCase()));
}

function isInsideDir(filePath: string, dir: string | undefined): boolean {
  const trimmed = dir?.trim();
  if (!trimmed) return false;
  const fold = process.platform === "win32";
  const base = (fold ? resolve(trimmed).toLowerCase() : resolve(trimmed)).replace(/[/\\]+$/, "");
  const target = fold ? resolve(filePath).toLowerCase() : resolve(filePath);
  return target === base || target.startsWith(`${base}/`) || target.startsWith(`${base}\\`);
}

function isVersionManagerPath(bin: string, resolved: string, real: string): boolean {
  if (hasPathSegment(resolved, SHIM_DIR_SEGMENTS) || hasPathSegment(real, SHIM_DIR_SEGMENTS)) {
    return true;
  }
  if (
    isInsideDir(resolved, process.env.VOLTA_HOME) ||
    isInsideDir(real, process.env.VOLTA_HOME) ||
    isInsideDir(resolved, process.env.MISE_SHIMS_DIR) ||
    isInsideDir(real, process.env.MISE_SHIMS_DIR)
  ) {
    return true;
  }
  // Multi-tool shim dispatchers (e.g. a symlink to `mise` or `volta-shim`)
  // resolve to a binary whose name does not name `opencode`.
  const realBase = basename(real)
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat|ps1)$/, "");
  return !realBase.includes(bin.toLowerCase());
}

/**
 * True when `resolved` looks like a version-manager shim (mise, volta, asdf,
 * proto, scoop, etc.) or a tiny wrapper script that dispatches to another
 * binary. A shim's own realpath, size and mtime never change when the target
 * `opencode` is upgraded, downgraded, or switched per directory, so caching
 * its `--version` answer on disk would go stale.
 */
function isShimBinary(bin: string, resolved: string, real: string, size: number): boolean {
  if (isVersionManagerPath(bin, resolved, real)) return true;
  if (size > 0 && size <= MAX_SHIM_SCRIPT_BYTES) {
    const text = readBoundedRegularFileSync(real, MAX_SHIM_SCRIPT_BYTES, { noFollow: true });
    if (
      text !== null &&
      (text.startsWith("#!") || /^@(?:echo|")/i.test(text)) &&
      SHIM_SCRIPT_RE.test(text)
    ) {
      return true;
    }
  }
  return false;
}

/** True when `real` matches `dir` with no unexpected symlink hops (allowing macOS `/var` and `/tmp`). */
function matchesExpectedRealDir(dir: string, real: string): boolean {
  if (process.platform === "win32") return true;
  const darwinExpected =
    process.platform === "darwin" && (dir.startsWith("/var/") || dir.startsWith("/tmp/"))
      ? `/private${dir}`
      : dir;
  return real === dir || real === darwinExpected;
}

/** Canonical config dir when it is a real, user-owned, non-group/world-writable directory. */
function trustedConfigDirSync(dir: string): string | null {
  try {
    // A dotfiles manager may link ~/.config. Resolve the parent, but never
    // follow a link at the aiand directory or the cache file itself.
    const resolved = resolve(dir);
    const realDir = join(realpathSync(dirname(resolved)), basename(resolved));
    const dirStats = lstatSync(realDir);
    if (!dirStats.isDirectory()) return null;
    const uid = process.getuid?.();
    if (uid !== undefined && (dirStats.uid !== uid || (dirStats.mode & 0o022) !== 0)) {
      return null;
    }
    return realDir;
  } catch {
    return null;
  }
}

/** True when the nearest existing ancestor of `dir` is a real directory with no symlink hop. */
function hasTrustedAncestorSync(dir: string): boolean {
  let cur = resolve(dir);
  for (;;) {
    try {
      const st = lstatSync(cur);
      if (!st.isDirectory()) return false;
      return matchesExpectedRealDir(cur, realpathSync(cur));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      const parent = dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
  }
}

/** The answer cached for exactly this file, unchanged since; else undefined. */
function cachedMajor(stamp: Omit<VersionCache, "major">): number | undefined {
  let cacheDir: string | null;
  try {
    cacheDir = trustedConfigDirSync(configDir());
  } catch {
    return undefined;
  }
  if (cacheDir === null) return undefined;
  const raw = readBoundedRegularFileSync(
    join(cacheDir, VERSION_CACHE_FILE),
    MAX_VERSION_CACHE_BYTES,
    {
      noFollow: true,
      requireCurrentUser: true,
      forbidModeBits: 0o077,
      requireSingleLink: true,
    },
  );
  if (raw === null) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const cached = parsed as Partial<VersionCache>;
    const same =
      Object.hasOwn(cached, "path") &&
      Object.hasOwn(cached, "mtimeMs") &&
      Object.hasOwn(cached, "size") &&
      Object.hasOwn(cached, "ino") &&
      Object.hasOwn(cached, "major") &&
      cached.path === stamp.path &&
      cached.mtimeMs === stamp.mtimeMs &&
      cached.size === stamp.size &&
      cached.ino === stamp.ino;
    return same &&
      typeof cached.major === "number" &&
      Number.isSafeInteger(cached.major) &&
      cached.major >= 1
      ? cached.major
      : undefined;
  } catch {
    return undefined;
  }
}

/** Write the version cache in a trusted config dir via exclusive temp + rename, never following a symlink. */
async function writeVersionCache(entry: VersionCache): Promise<void> {
  let dir: string;
  try {
    dir = resolve(configDir());
  } catch {
    return;
  }
  let trustedDir = trustedConfigDirSync(dir);
  if (trustedDir === null) {
    try {
      await lstat(dir);
      // Exists already, and failed the trust check (symlink, foreign owner, or lax mode).
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    if (!hasTrustedAncestorSync(dir)) return;
    await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
    trustedDir = trustedConfigDirSync(dir);
    if (trustedDir === null) return;
  }
  if (process.platform === "win32" && !(await restrictToOwner(trustedDir, { dir: true }))) return;
  await syncConfigMarker();
  const cachePath = join(trustedDir, VERSION_CACHE_FILE);
  const uid = process.getuid?.();
  try {
    const existing = await lstat(cachePath);
    if (!existing.isFile()) return;
    if (uid !== undefined && existing.uid !== uid) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
  const tempPath = join(trustedDir, `.${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writePrivateFileExclusive(tempPath, JSON.stringify(entry));
    await rename(tempPath, cachePath);
  } catch {
    await unlink(tempPath).catch(() => {});
  }
}

/**
 * `opencode --version` ("1.18.32" or "opencode v2.3.0"), for at most a few
 * seconds. The binary is the absolute path detection resolved, never one in
 * the current directory, and its PATH holds absolute entries only, so a
 * `#!/usr/bin/env node` cannot pick up a `node` planted where aiand runs.
 */
function askVersion(bin: string, resolved: string): number | null {
  const env = agentPathEnv(scrubAgentEnv(process.env));
  let command = resolved;
  let args = ["--version"];
  let verbatim = false;
  let runEnv = env;
  if (process.platform === "win32") {
    const windows = resolveWindowsCommand(bin, args, env);
    if (!windows) return null;
    ({ command, args, verbatim } = windows);
    runEnv = windows.env ?? env;
  }
  const run = spawnSync(command, args, {
    env: runEnv,
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
    windowsVerbatimArguments: verbatim,
  });
  if (run.error || run.status !== 0) return null;
  const match = /(?:^|\s|v)([1-9]\d*)\.\d+\.\d+/.exec(run.stdout ?? "");
  const major = match ? Number(match[1]) : Number.NaN;
  return Number.isSafeInteger(major) ? major : null;
}

/**
 * The major version of the `opencode` on PATH: 1 for `opencode-ai`, 2+ for
 * `@opencode/cli`; null when it cannot tell. npm installs are read from
 * their package.json; anything else (a standalone binary) is asked with
 * `--version`, once per binary file: the answer is kept until the file's
 * path, size, inode or mtime changes. Version-manager shims (mise, volta,
 * asdf, etc.) bypass the cache because the shim file does not change on an
 * upgrade or downgrade. A failed ask is not kept.
 */
export async function terminalMajor(
  bin: string,
  options?: { spawn?: boolean },
): Promise<number | null> {
  const spawn = options?.spawn ?? true;
  const resolved = detectBinary(bin).path;
  if (resolved === null) return null;
  const fromPackage = packageMajor(bin, resolved);
  if (fromPackage !== null) return fromPackage;
  let stamp: Omit<VersionCache, "major">;
  try {
    const path = realpathSync(resolved);
    const stats = lstatSync(path);
    if (!stats.isFile()) return null;
    const { mtimeMs, size, ino } = stats;
    stamp = { path, mtimeMs, size, ino };
  } catch {
    return null;
  }
  if (isShimBinary(bin, resolved, stamp.path, stamp.size)) {
    return spawn ? askVersion(bin, resolved) : null;
  }
  const cached = cachedMajor(stamp);
  if (cached !== undefined) return cached;
  if (!spawn) return null;
  const major = askVersion(bin, resolved);
  if (major !== null) {
    await writeVersionCache({ ...stamp, major }).catch(() => {});
  }
  return major;
}

/**
 * True unless the terminal `opencode` is known to be 1.x. 1.x is the line
 * that refuses `--standalone`, and every 1.x the CLI installs comes from npm,
 * whose package.json is always read; guessing 1.x for a 2.x install would
 * leave its session on the shared service, which never sees the inline config.
 */
export async function usesSharedService(bin: string): Promise<boolean> {
  const major = await terminalMajor(bin);
  return major === null || major >= 2;
}
