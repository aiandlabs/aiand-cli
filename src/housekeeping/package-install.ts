import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, sep, win32 } from "node:path";
import { isSea } from "node:sea";

/** The file the MSI, MSIX and macOS packages put beside the executable. */
export const PACKAGE_MARKER = "aiand-package.json";

/** Fixed bin directory where the macOS pkg installs the executable and marker. */
export const MACOS_PACKAGE_BIN_DIR = "/usr/local/aiand/bin";

export type InstallPackage = "msi" | "msix" | "pkg";

export type PackageInstallOptions = {
  execPath?: string;
  platform?: NodeJS.Platform;
  sea?: boolean;
  env?: NodeJS.ProcessEnv;
  realpath?: (path: string) => string;
  lstat?: (path: string) => { isFile(): boolean; uid: number };
  readFile?: (path: string) => string;
};

function normalizeWindowsDir(path: string): string {
  return path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

const DRIVE_PROGRAM_FILES_ROOT = /^[a-z]:\/program files(?: \(x86\))?$/;
const POSIX_TEST_PROGRAM_FILES_ROOT = /^\/.+\/program files(?: \(x86\))?$/;

function isValidProgramFilesRoot(root: string): boolean {
  return (
    DRIVE_PROGRAM_FILES_ROOT.test(root) || (sep === "/" && POSIX_TEST_PROGRAM_FILES_ROOT.test(root))
  );
}

function isTrustedWindowsPackageDir(
  execDir: string,
  env: NodeJS.ProcessEnv,
  realpath: (path: string) => string,
): boolean {
  const normalized = normalizeWindowsDir(execDir);
  const configured = [env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramW6432]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .flatMap((value) => {
      if (!isValidProgramFilesRoot(normalizeWindowsDir(value))) return [];
      let resolved = value;
      try {
        resolved = realpath(value);
      } catch {
        // Keep the validated path when the root does not exist on disk (e.g.
        // synthetic Windows paths in POSIX unit tests).
      }
      const root = normalizeWindowsDir(resolved);
      return isValidProgramFilesRoot(root) ? [root] : [];
    });
  const roots = configured.length > 0 ? configured : ["c:/program files", "c:/program files (x86)"];
  return roots.some((base) => normalized === base || normalized.startsWith(`${base}/`));
}

/**
 * The operating-system package that installed the running executable, or
 * undefined for any other install. IT updates those copies by deploying a new
 * package, so the CLI does not offer an update of its own: the installer
 * scripts' `update` would put a second copy in the user's home.
 *
 * Only a prebuilt SEA executable with a regular-file marker beside its own
 * binary counts (never cwd, config dir, a symlink, or a non-SEA `node`
 * process). On macOS, the marker must live in the pkg's fixed root-owned bin
 * directory; on Windows, under a Program Files installation root.
 */
export function installPackage(options: PackageInstallOptions = {}): InstallPackage | undefined {
  if (!(options.sea ?? isSea())) return undefined;
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" && platform !== "darwin") return undefined;

  const execPath = options.execPath ?? process.execPath;
  const realpath = options.realpath ?? realpathSync;
  const pathOps = platform === "win32" && !execPath.startsWith("/") ? win32 : { dirname, join };
  let execDir: string;
  try {
    execDir = pathOps.dirname(realpath(execPath));
  } catch {
    return undefined;
  }
  if (platform === "darwin" && execDir !== MACOS_PACKAGE_BIN_DIR) return undefined;
  if (
    platform === "win32" &&
    !isTrustedWindowsPackageDir(execDir, options.env ?? process.env, realpath)
  ) {
    return undefined;
  }

  const markerPath = pathOps.join(execDir, PACKAGE_MARKER);
  const lstat = options.lstat ?? lstatSync;
  let stats: { isFile(): boolean; uid: number };
  try {
    stats = lstat(markerPath);
  } catch {
    return undefined;
  }
  if (!stats.isFile()) return undefined;
  if (platform === "darwin" && stats.uid !== 0) return undefined;

  const readFile = options.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(markerPath));
  } catch {
    return undefined;
  }
  const kind = (parsed as { package?: unknown } | null)?.package;
  if (platform === "darwin") return kind === "pkg" ? "pkg" : undefined;
  return kind === "msi" || kind === "msix" ? kind : undefined;
}
