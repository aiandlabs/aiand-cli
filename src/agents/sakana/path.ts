import { existsSync, lstatSync, realpathSync } from "node:fs";
import { readlink, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, sep } from "node:path";
import { CliError } from "../../cli/errors.js";
import { msg } from "../../cli/i18n.js";
import { absolutePathOnly } from "../../cli/spawn-env.js";
import { takeFlagValues } from "../launch.js";
import { fsCliError, gitWorkTreeFor } from "../managed-file.js";

function canonical(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

// A package runner can leave its project's tools on PATH after a change
// of directory. Check the entry as written and through directory links.
function isPackageBin(dir: string): boolean {
  return basename(dir) === ".bin" && basename(dirname(dir)) === "node_modules";
}

// Sakana runs Git before asking about project trust. Exclude project tools
// from the whole launch, including aiand's binary and keychain lookups.
export async function withLaunchPath(args: string[], launch: () => Promise<void>): Promise<void> {
  // Sakana ships for macOS and Linux. Stop before binary lookup or sign-in
  // on native Windows, where these PATH and symlink rules do not apply.
  if (process.platform === "win32") {
    throw new CliError(
      msg(
        "Sakana Code requires macOS or Linux. Native Windows is unsupported.",
        "Sakana Code には macOS または Linux が必要です。Windows 版はありません。",
      ),
    );
  }
  const { values } = takeFlagValues(args, ["-C", "--cwd", "--cd"]);
  for (const arg of args) {
    if (/^-C[^=]/.test(arg)) values.push(arg.slice(2));
  }
  const home = canonical(homedir());
  const roots = new Set<string>();
  for (const path of [process.cwd(), ...values]) {
    const dir = canonical(path);
    if (!dir || dir === sep) continue;
    roots.add(dir);
    // A project can provide tools anywhere in its work tree.
    for (let root = dir; root !== home && root !== sep; root = dirname(root)) {
      if (existsSync(join(root, ".git"))) {
        roots.add(root);
        break;
      }
    }
  }
  const original = process.env.PATH;
  const safe = absolutePathOnly(original)
    .split(delimiter)
    .filter((dir) => {
      const real = canonical(dir);
      if (!real || isPackageBin(dir) || isPackageBin(real)) return false;
      for (const root of roots) {
        // At home, exclude the directory itself but keep personal tools
        // such as ~/.local/bin, where Sakana normally installs.
        if (real === root || (root !== home && real.startsWith(root + sep))) return false;
      }
      return true;
    });
  try {
    process.env.PATH = absolutePathOnly(safe.join(delimiter));
    await launch();
  } finally {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
  }
}

export const SESSION_FILES = ["sessions.db", "trusted_repos.json"];

function unresolvedLink(file: string): CliError {
  return new CliError(
    msg(
      `Cannot resolve the symbolic link at ${file}. Check for a loop or a missing directory.`,
      `${file} のシンボリックリンクを解決できません。循環参照や存在しないディレクトリがないか確認してください。`,
    ),
  );
}

// A linked state file may not exist until the first session. Resolve each
// link's parent so we can check where Sakana will create the file.
async function linkedTarget(file: string, optional: boolean): Promise<string | undefined> {
  let path = file;
  try {
    const seen = new Set<string>();
    while (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      if (seen.has(path)) throw unresolvedLink(file);
      seen.add(path);
      const link = await readlink(path);
      // Let the filesystem resolve ".." after following directory links.
      const target = isAbsolute(link) ? link : `${dirname(path)}${sep}${link}`;
      path = join(await realpath(dirname(target)), basename(target));
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // The settings readers treat missing files as empty. Only session
    // files need an existing directory for Sakana to write into.
    if (code === "ENOENT" && optional) return undefined;
    if (code === "ENOENT" || code === "ELOOP") throw unresolvedLink(file);
    throw fsCliError(file, error) ?? error;
  }
  return path === file ? undefined : path;
}

// Use the directory we checked even if the user's skills link changes.
// A dangling link is optional, but its destination must also be outside Git.
async function skillsDirectory(home: string): Promise<string | undefined> {
  const dir = join(home, "skills");
  let skills: string | undefined;
  try {
    skills = await realpath(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw unresolvedLink(dir);
    if (code !== "ENOENT") throw fsCliError(dir, error) ?? error;
  }
  const target = skills ?? (await linkedTarget(dir, true));
  if (target && (await gitWorkTreeFor(target, { directory: true }))) {
    throw new CliError(
      msg(
        "Sakana Code cannot use a skills directory inside a Git repository. Keep SAKANA_HOME/skills outside the repository.",
        "Git リポジトリ内のスキルディレクトリは使えません。SAKANA_HOME/skills をリポジトリの外に置いてください。",
      ),
    );
  }
  return skills;
}

// Check both homes before creating or reading files. A linked file can
// land in a different work tree, so check its destination separately.
export async function persistentHome(
  home: string,
): Promise<{ home: string; skills?: string } | undefined> {
  if (await gitWorkTreeFor(tmpdir(), { directory: true })) {
    throw new CliError(
      msg(
        "Sakana Code needs a temporary directory outside any Git repository.",
        "Sakana Code には Git リポジトリの外にある一時ディレクトリが必要です。",
      ),
    );
  }
  if (await gitWorkTreeFor(home, { directory: true })) {
    // A first launch can run entirely in the temporary home. Never
    // silently ignore an existing home with settings or trust decisions.
    if (!existsSync(home)) return undefined;
    throw new CliError(
      msg(
        "Sakana Code cannot use a home inside a Git repository. Set SAKANA_HOME outside the repository.",
        "Git リポジトリ内のホームは使えません。SAKANA_HOME をリポジトリの外に設定してください。",
      ),
    );
  }
  for (const name of ["config.toml", "providers.json", ...SESSION_FILES]) {
    const target = await linkedTarget(join(home, name), !SESSION_FILES.includes(name));
    if (target && (await gitWorkTreeFor(target))) {
      throw new CliError(
        msg(
          `The link for ${name} in SAKANA_HOME points into a Git repository.`,
          `SAKANA_HOME の ${name} のリンク先が Git リポジトリ内にあります。`,
        ),
      );
    }
  }
  return { home, skills: await skillsDirectory(home) };
}
