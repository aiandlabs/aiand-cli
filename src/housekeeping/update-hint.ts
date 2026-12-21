import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isSea } from "node:sea";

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
  const sea = opts?.sea ?? isSea();
  const launched =
    opts?.launched ?? (sea ? (opts?.execPath ?? process.execPath) : (process.argv[1] ?? ""));
  const home = stripTrailingSlashes(opts?.home ?? homedir());
  const root = installerRoot(
    launched,
    opts?.aiandDir ?? process.env.AIAND_DIR,
    sea,
    platform,
    home,
  );
  if (root === undefined) return "npm install -g @aiand/cli@latest";
  if (platform === "win32") {
    return `powershell -NoProfile -ExecutionPolicy Bypass -File "${root}\\install.ps1" update`;
  }
  const script =
    root === `${home}/.aiand/cli` ? "~/.aiand/cli/install.sh" : shellQuote(`${root}/install.sh`);
  return `bash ${script} update`;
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
  const normalizedRoot = normalizedCheck.slice(0, normalizedCheck.length - entry.length);
  if (sea) {
    // A prebuilt binary is the installer's only when it sits in the
    // installer's default directory next to the files that install wrote
    // there: a standalone download dropped into ~/.aiand/cli is not an
    // install. AIAND_DIR does not count for a prebuilt binary: the
    // environment can name any directory, and those files can be copied
    // into it, so the hint would run whatever install.sh sits there.
    if (!installerOwnsSeaRoot(root, platform)) return undefined;
    const homeNorm = home.replace(/\\/g, "/");
    const homeCheck = platform === "win32" ? homeNorm.toLowerCase() : homeNorm;
    if (normalizedRoot === `${homeCheck}/.aiand/cli`) return root;
    try {
      const realHomeNorm = stripTrailingSlashes(realpathSync(home)).replace(/\\/g, "/");
      const realHomeCheck = platform === "win32" ? realHomeNorm.toLowerCase() : realHomeNorm;
      if (normalizedRoot === `${realHomeCheck}/.aiand/cli`) return root;
    } catch {}
    return undefined;
  } else if (normalizedRoot.includes("/.aiand/")) {
    return root;
  }
  const dir = aiandDir ? stripTrailingSlashes(aiandDir).replace(/\\/g, "/") : undefined;
  const dirCheck = platform === "win32" ? dir?.toLowerCase() : dir;
  return dirCheck && normalizedRoot === dirCheck ? root : undefined;
}

/** The installer's ownership marker and update script, both beside the binary. */
function installerOwnsSeaRoot(root: string, platform: NodeJS.Platform): boolean {
  const script = platform === "win32" ? "install.ps1" : "install.sh";
  return [".aiand-installer-owned", script].every((name) => {
    try {
      return lstatSync(join(root, name)).isFile();
    } catch {
      return false;
    }
  });
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) end -= 1;
  return value.slice(0, end);
}

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}
