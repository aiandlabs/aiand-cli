import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { agentPathEnv, scrubAgentEnv } from "../../cli/spawn-env.js";
import { resolveWindowsCommand } from "../../cli/win-spawn.js";
import { agentHome, configDir, writeFileAtomic } from "../../config.js";
import { PRIVATE_FILE_MODE } from "../../fsutil.js";
import { detectBinary } from "../detect.js";
import type { AgentAdapter, DetectResult } from "../types.js";

/**
 * The two OpenCode programs that read one opencode.json, and the background
 * service between them in OpenCode 2.x. Checked against OpenCode Desktop
 * 2.3.0 (macOS) and its bundled CLI, the npm `@opencode/cli` 2.0.28 and
 * 2.3.0, and the npm `opencode-ai` 1.18.32:
 *
 * - `opencode` 1.x (`opencode-ai`) reads the config at every start.
 * - `opencode` 2.x (`@opencode/cli`) and OpenCode Desktop are clients of one
 *   per-user background service (`opencode serve --service`). The service
 *   re-reads opencode.json about a second after it changes, so `on` and
 *   `off` reach both without a restart. A client's OPENCODE_CONFIG_CONTENT
 *   never reaches the shared service; `--standalone` runs a private server
 *   that does read it.
 */

/** True when aiand was pointed at a home of its own (tests, WSL). */
const scoped = (): boolean => Boolean(process.env.AIAND_HOME);

/**
 * `$XDG_CONFIG_HOME/opencode/opencode.json`, else `~/.config/...`, on every
 * platform: both OpenCode lines resolve it that way. Under AIAND_HOME the
 * variable describes the real home, so the scoped home wins. A relative value
 * is invalid under the XDG spec and would put the key under the working
 * directory, so it is ignored.
 */
export function opencodeConfigDir(): string {
  const xdg = !scoped() && process.env.XDG_CONFIG_HOME?.trim();
  return join(xdg && isAbsolute(xdg) ? xdg : join(agentHome(), ".config"), "opencode");
}

/** OpenCode Desktop's app bundle, when installed. Verified on macOS only. */
function desktopAppPath(): string | null {
  if (process.platform !== "darwin") return null;
  const candidates = scoped()
    ? [join(agentHome(), "Applications", "OpenCode.app")]
    : ["/Applications/OpenCode.app", join(agentHome(), "Applications", "OpenCode.app")];
  return candidates.find((path) => existsSync(path)) ?? null;
}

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
const SEMVER_MAJOR_RE = /^([1-9]\d*)\.\d+\.\d+(?:[-+].*)?$/;
const NPM_SHIM_HEADER_RE = /^(?:#!|@(?:echo|if|setlocal)\b|\$basedir\s*=)/i;
const NPM_SHIM_TARGET_RE =
  /(?:%dp0%[/\\]|%~dp0[/\\]?|\$basedir[/\\])node_modules[/\\](opencode-ai|@opencode[/\\]cli)[/\\]bin[/\\]/gi;
const VERSION_MANAGER_RE = /\b(?:mise|volta|asdf|rtx|proto|fnm|nvm|nodenv|anyenv|vfox|corepack)\b/i;

/**
 * Read a small regular file safely from a single fd without blocking on FIFOs
 * or OOMing on oversized files. When `noFollow` is true, symlinks are refused.
 */
function readBoundedRegularFileSync(
  filePath: string,
  maxBytes: number,
  noFollow = false,
): string | null {
  let fd: number | undefined;
  try {
    if (noFollow && lstatSync(filePath).isSymbolicLink()) return null;
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NONBLOCK ?? 0) |
      (fsConstants.O_NOCTTY ?? 0) |
      (noFollow ? (fsConstants.O_NOFOLLOW ?? 0) : 0);
    fd = openSync(filePath, flags);
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > maxBytes) return null;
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
  } catch {
    return null;
  }
  if (expectedPkg !== undefined && !matchesNodeModulesPackage(realPkgDir, expectedPkg)) {
    return null;
  }
  const raw = readBoundedRegularFileSync(
    join(realPkgDir, "package.json"),
    MAX_PACKAGE_JSON_BYTES,
    true,
  );
  if (raw === null) return null;
  try {
    const pkg = JSON.parse(raw) as unknown;
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return null;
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
      /^rem(?:\s|$)/i.test(trimmed)
    ) {
      continue;
    }
    for (const match of trimmed.matchAll(NPM_SHIM_TARGET_RE)) {
      const normalized = match[1]!.replaceAll("\\", "/").toLowerCase();
      if (normalized === "opencode-ai") found.add("opencode-ai");
      else if (normalized === "@opencode/cli") found.add("@opencode/cli");
    }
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
    const shimText = readBoundedRegularFileSync(real, MAX_SHIM_SCRIPT_BYTES, true);
    if (shimText !== null) {
      const pkgName = npmShimPackage(shimText);
      if (pkgName !== null) {
        const segments = OPENCODE_PACKAGE_SEGMENTS[pkgName];
        return readPackageMajorFromDir(join(dirname(real), "node_modules", ...segments), pkgName);
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** What the last `--version` answered, for the binary file it asked. */
type VersionCache = { path: string; mtimeMs: number; size: number; ino: number; major: number };

const versionCachePath = (): string => join(configDir(), "opencode-version.json");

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
    const text = readBoundedRegularFileSync(real, MAX_SHIM_SCRIPT_BYTES, true);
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

/** The answer cached for exactly this file, unchanged since; else undefined. */
function cachedMajor(stamp: Omit<VersionCache, "major">): number | undefined {
  const raw = readBoundedRegularFileSync(versionCachePath(), MAX_VERSION_CACHE_BYTES, true);
  if (raw === null) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const cached = parsed as Partial<VersionCache>;
    const same =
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

/** Write the version cache only when the path is absent or an ordinary file, never through a symlink. */
async function writeVersionCache(entry: VersionCache): Promise<void> {
  const cachePath = versionCachePath();
  try {
    const existing = await lstat(cachePath);
    if (!existing.isFile()) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
  await writeFileAtomic(cachePath, JSON.stringify(entry), { mode: PRIVATE_FILE_MODE });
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

export const OPENCODE_V1_WARNING =
  "OpenCode 1 is installed. ai& supports OpenCode 2, and OpenCode 1 gets no more fixes. Upgrade with: opencode upgrade --major";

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

/**
 * 2.x subcommands that refuse `--standalone` (`<cmd> --help`, 2.3.0). The
 * TUI and `run`, `mini`, `api`, `models`, `stats`, `session` and `auth`
 * take it, as does a directory for the TUI.
 */
const OTHER_SUBCOMMANDS = new Set([
  "acp",
  "mcp",
  "plugin",
  "debug",
  "service",
  "upgrade",
  "update",
  "uninstall",
]);

/**
 * 2.x options that take a value as the next argument (`opencode --help`,
 * `opencode run --help`, 2.3.0). Their value is never the subcommand.
 */
const VALUE_FLAGS = new Set([
  "--server",
  "--session",
  "-s",
  "--prompt",
  "--model",
  "-m",
  "--agent",
  "--format",
  "--file",
  "-f",
  "--title",
  "--log-level",
  "--completions",
]);

/** The args without `--server <url>` / `--server=<url>`, as the launcher strips them. */
export function withoutServer(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--server") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) i += 1;
      continue;
    }
    if (arg.startsWith("--server=")) continue;
    out.push(arg);
  }
  return out;
}

/** The first positional argument, skipping the values of known options. */
function firstPositional(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") return args[i + 1];
    if (!arg.startsWith("-")) return arg;
    if (VALUE_FLAGS.has(arg)) i += 1;
  }
  return undefined;
}

/**
 * `--standalone` for a 2.x launch whose routing rides OPENCODE_CONFIG_CONTENT
 * or a just-written config: the shared service would ignore the first and
 * may predate the second. Nothing when the args already choose a server, or
 * run a subcommand that takes no `--standalone`.
 */
export function standaloneArgs(args: string[]): string[] {
  if (
    args.some((arg) => arg === "--standalone" || arg === "--server" || arg.startsWith("--server="))
  ) {
    return [];
  }
  // The first positional is a subcommand, or the directory the TUI opens;
  // only the subcommands that refuse --standalone get nothing.
  const first = firstPositional(args);
  if (first !== undefined && OTHER_SUBCOMMANDS.has(first)) return [];
  return ["--standalone"];
}

/**
 * Config for one run, through OPENCODE_CONFIG_CONTENT. OpenCode 2.x clients
 * use the shared background service, which never sees this process's
 * environment; a private server (`--standalone`) does. 1.x refuses the flag
 * and needs none.
 */
export async function inlineConfig(
  bin: string,
  config: Record<string, unknown>,
  args: string[],
): Promise<{ args: string[]; env: Record<string, string> }> {
  return {
    args: (await usesSharedService(bin)) ? standaloneArgs(args) : [],
    env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  };
}

/**
 * Prevent OpenCode from dialing models.dev / models.opencode.ai when aiand
 * already supplies the org-filtered model map, unless the user opted into
 * custom fetch or mirror settings.
 */
export function opencodeNoModelsFetchEnv(telemetry?: boolean): Record<string, string> {
  if (telemetry === false) return { OPENCODE_DISABLE_MODELS_FETCH: "1" };
  if (process.env.OPENCODE_DISABLE_MODELS_FETCH || process.env.OPENCODE_MODELS_URL) {
    return {};
  }
  return { OPENCODE_DISABLE_MODELS_FETCH: "1" };
}

/** The adapter members that tell the terminal program and the desktop app apart. */
export function opencodeSurfaces(
  bin: string,
): Pick<AgentAdapter, "helpScope" | "detect" | "surfaces" | "appOnlyOpen"> {
  return {
    helpScope:
      "Which OpenCode: on, off and status act on opencode.json, which the terminal `opencode` and OpenCode Desktop both read. `aiand opencode` and `aiand code` run the terminal `opencode` only; they never open the app (with only the app installed, they wire it and say how to reload it). `aiand run-agent opencode` is terminal only too. OpenCode 2.x and Desktop share a background service that picks up a changed opencode.json within a few seconds, so on and off reach an open Desktop window without a restart.",
    detect(): DetectResult {
      // Either program counts: `on` wires the config both of them read.
      const terminal = detectBinary(bin);
      if (terminal.installed) return terminal;
      const app = desktopAppPath();
      return app ? { installed: true, path: app } : terminal;
    },
    surfaces() {
      return [
        { name: "terminal", path: detectBinary(bin).path },
        ...(process.platform === "darwin" ? [{ name: "desktop", path: desktopAppPath() }] : []),
      ];
    },
    appOnlyOpen() {
      // Desktop without the terminal program: `open` wires, then says how
      // the app picks the config up. aiand never launches the app.
      if (detectBinary(bin).installed || !desktopAppPath()) return undefined;
      return "OpenCode Desktop picks this up within a few seconds, even while it is open. aiand does not launch the app: open OpenCode Desktop and pick an ai& model in its model menu.";
    },
  };
}
