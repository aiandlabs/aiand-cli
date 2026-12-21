import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { readlink, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, sep } from "node:path";
import { CliError } from "../../cli/errors.js";
import { msg } from "../../cli/i18n.js";
import { absolutePathOnly } from "../../cli/spawn-env.js";
import { pathIsInside } from "../../fsutil.js";
import { dotfilesRepoFor } from "../git-tree.js";
import { takeFlagValues } from "../launch.js";
import { fsCliError, gitWorkTreeFor } from "../managed-file.js";

function canonical(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

// A system alias such as /var -> /private/var is part of the home
// directory, not a link from the provider file into a different project.
export function nativeSakanaHome(): string {
  const home = homedir();
  return join(canonical(home) ?? home, ".sakana");
}

// A package runner can leave its project's tools on PATH after a change
// of directory. Check the entry as written and through directory links.
function isPackageBin(dir: string): boolean {
  return basename(dir) === ".bin" && basename(dirname(dir)) === "node_modules";
}

function checkoutRoot(dir: string, stop?: string): string | undefined {
  for (let root = dir; root !== stop && root !== sep; root = dirname(root)) {
    if (existsSync(join(root, ".git"))) return root;
  }
  return undefined;
}

// realpath returns only the destination. A personal directory can get there
// through a link in the project. Resolve components in filesystem order so
// that ".." after a link refers to the destination's parent.
function linksAllowed(
  entry: string,
  allowed: (location: string, parent: string) => boolean,
): boolean {
  const parts = entry.split(sep).reverse();
  let parent: string = sep;
  let links = 0;
  try {
    while (parts.length) {
      const part = parts.pop();
      if (!part || part === ".") continue;
      const path = join(parent, part);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) {
        // An uninstalled tool may leave a dangling link. Keep its siblings
        // only if the walk up to the missing component was safe.
        const source = canonical(parent);
        return !!source && allowed(join(source, part), source);
      }
      if (!stat.isSymbolicLink()) {
        parent = path;
        continue;
      }
      // Bound the walk even if a link changes after realpath succeeded.
      const source = canonical(parent);
      if (++links > 40 || !source || !allowed(join(source, part), source)) return false;
      const target = readlinkSync(path);
      if (isAbsolute(target)) parent = sep;
      parts.push(...target.split(sep).reverse());
    }
    return true;
  } catch {
    return false;
  }
}

// Check the commands used for lookup, authentication and launch without
// excluding a personal bin directory for an unrelated development link.
const LAUNCH_TOOLS = [
  "which",
  "sakana",
  "git",
  "sh",
  "bash",
  "node",
  process.platform === "darwin" ? "security" : "secret-tool",
];
const EDITORS = ["VISUAL", "EDITOR", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR"];

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

// Sakana and Git run editor settings through the shell. Keep a single
// executable with simple flags (e.g. code --wait) without interpreting
// shell expressions or letting a relative path select a project tool.
function editorAllowed(
  value: string,
  dirs: string[],
  allowedFile: (file: string) => boolean,
): boolean {
  const match = /^[ \t]*(?:"([^"$\x60\\\r\n]+)"|'([^'\r\n]+)'|([\w./@+-]+))(?=[ \t]|$)/.exec(value);
  if (!match) return false;
  const bin = match[1] ?? match[2] ?? match[3];
  if (!bin) return false;
  if (!isAbsolute(bin) && !/^\w[\w.+-]*$/.test(bin)) return false;
  // Split once so a later argument cannot make the parser retry earlier flags.
  for (const flag of value.slice(match[0].length).split(/[ \t]+/)) {
    if (flag && !/^-[\w-]+$/.test(flag)) return false;
  }
  // Match the shell's first executable. A link in a personal bin directory
  // can still point into the project even when its parent is allowed.
  const candidates = isAbsolute(bin) ? [bin] : dirs.map((dir) => join(dir, bin));
  const file = candidates.find(executable);
  return !!file && allowedFile(file);
}

// Sakana runs Git before asking about project trust. Exclude project tools
// from the whole launch, including aiand's binary and keychain lookups.
// Only Sakana launches use this filter so far. Other agents could use it
// too, but each has its own launch path, so sharing it is a separate change.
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
  const homeDotfiles = home ? await dotfilesRepoFor(home, home) : null;
  const personalHome = home && !existsSync(join(home, ".git")) && !homeDotfiles ? home : undefined;
  const roots = new Set<string>();
  if (homeDotfiles) roots.add(canonical(homeDotfiles) ?? homeDotfiles);
  for (const path of [process.cwd(), ...values]) {
    const dir = canonical(path);
    if (!dir || dir === sep) continue;
    roots.add(dir);
    // A project can provide tools anywhere in its work tree.
    const checkout = checkoutRoot(dir);
    if (checkout) roots.add(checkout);
    else if (home && homeDotfiles && pathIsInside(home, dir)) roots.add(home);
  }
  function allowedLocation(path: string, checkoutDir = path): boolean {
    if (isPackageBin(path) || isPackageBin(checkoutDir)) return false;
    for (const root of roots) {
      if (path === root) return false;
      if (!path.startsWith(root + sep)) continue;
      // At home, keep personal tools but skip checkouts nested alongside
      // them. Elsewhere restrict only the project being launched.
      // A link belongs to its parent. Checking for .git inside the link
      // would inspect the destination, which we check separately.
      if (root !== personalHome || checkoutRoot(checkoutDir, root)) return false;
    }
    return true;
  }
  function allowedFile(file: string): boolean {
    const real = canonical(file);
    if (isPackageBin(dirname(file)) || (real && !allowedLocation(dirname(real)))) return false;
    return real === file || linksAllowed(file, allowedLocation);
  }
  function allowedDirectory(dir: string): boolean {
    const real = canonical(dir);
    if (!real || isPackageBin(dir) || !allowedLocation(real)) return false;
    if (real !== dir && !linksAllowed(dir, allowedLocation)) return false;
    try {
      for (const name of LAUNCH_TOOLS) {
        const file = join(real, name);
        if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() && !allowedFile(file)) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }
  const original = process.env.PATH;
  let dirs = absolutePathOnly(original).split(delimiter).filter(allowedDirectory);
  if (!dirs.length) dirs = absolutePathOnly(undefined).split(delimiter).filter(allowedDirectory);
  if (!dirs.length) {
    throw new CliError(
      msg(
        "No safe directories on PATH for Sakana Code.",
        "Sakana Code で使える安全な PATH がありません。",
      ),
    );
  }
  const removed = new Map<string, string>();
  try {
    process.env.PATH = dirs.join(delimiter);
    for (const key of EDITORS) {
      const value = process.env[key];
      // Git uses ":" to accept the current message without opening an editor.
      if (key.startsWith("GIT_") && value === ":") continue;
      if (value !== undefined && !editorAllowed(value, dirs, allowedFile)) {
        removed.set(key, value);
        delete process.env[key];
      }
    }
    await launch();
  } finally {
    for (const [key, value] of removed) process.env[key] = value;
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
  }
}

function unresolvedLink(file: string): CliError {
  return new CliError(
    msg(
      `Cannot resolve the symbolic link at ${file}. Check for a loop or a missing directory.`,
      `${file} のシンボリックリンクを解決できません。循環参照や存在しないディレクトリがないか確認してください。`,
    ),
  );
}

// realpath alone cannot resolve a link to a home or state file that
// Sakana will create on first use. Keep the missing tail while following
// links, including links in a parent of the missing directory.
async function resolvedTarget(file: string): Promise<string | undefined> {
  let path = file;
  const tail: string[] = [];
  const seen = new Set<string>();
  try {
    for (;;) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) {
        if (dirname(path) === path) throw unresolvedLink(file);
        // A trailing slash can hide a dangling directory link from lstat.
        if (path.endsWith(sep)) {
          path = path.slice(0, -1);
          continue;
        }
        // The filesystem cannot traverse ".." through a missing directory.
        // Normalizing it away would select a different, possibly real file.
        if (basename(path) === "..") return undefined;
        tail.push(basename(path));
        path = dirname(path);
        continue;
      }
      if (!stat.isSymbolicLink()) return join(await realpath(path), ...tail.reverse());
      const parent = await realpath(dirname(path));
      const current = join(parent, basename(path));
      if (seen.has(current)) throw unresolvedLink(file);
      seen.add(current);
      const link = await readlink(current);
      // Let the filesystem resolve ".." after following directory links.
      path = isAbsolute(link) ? link : `${parent}${sep}${link}`;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") throw unresolvedLink(file);
    throw fsCliError(file, error) ?? error;
  }
}

// Return the checked destination so readers and the session never need
// to follow the user's original link a second time.
export async function checkedFile(home: string, name: string): Promise<string | undefined> {
  const file = join(home, name);
  const target = await resolvedTarget(file);
  if (target && target !== file && (await gitWorkTreeFor(target))) {
    throw new CliError(
      msg(
        `The link for ${name} in SAKANA_HOME points into a Git repository.`,
        `SAKANA_HOME の ${name} のリンク先が Git リポジトリ内にあります。`,
      ),
    );
  }
  return target;
}

async function skillsDirectory(home: string): Promise<string | undefined> {
  const target = await resolvedTarget(join(home, "skills"));
  if (!target) return undefined;
  if (await gitWorkTreeFor(target, { directory: true })) {
    throw new CliError(
      msg(
        "Sakana Code cannot use a skills directory inside a Git repository. Keep SAKANA_HOME/skills outside the repository.",
        "Git リポジトリ内のスキルディレクトリは使えません。SAKANA_HOME/skills をリポジトリの外に置いてください。",
      ),
    );
  }
  return existsSync(target) ? target : undefined;
}

// Check both homes before creating or reading files.
export async function checkedHome(requested: string, temp: string): Promise<string | undefined> {
  const configured = tmpdir();
  if (
    (await gitWorkTreeFor(temp, { directory: true })) ||
    (temp !== configured && (await gitWorkTreeFor(configured, { directory: true })))
  ) {
    throw new CliError(
      msg(
        "Sakana Code needs a temporary directory outside any Git repository.",
        "Sakana Code には Git リポジトリの外にある一時ディレクトリが必要です。",
      ),
    );
  }
  const home = await resolvedTarget(requested);
  if (!home) throw unresolvedLink(requested);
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
  return home;
}

// Only offer writable destinations inside the checked, physical home.
// Keep links within it, including a file Sakana will create on first use.
export async function persistentHome(home: string) {
  const state = [];
  for (const name of ["sessions.db", "trusted_repos.json"]) {
    const target = await checkedFile(home, name);
    if (target && !pathIsInside(home, target)) return undefined;
    if (!target || (dirname(target) !== home && !existsSync(dirname(target)))) {
      throw unresolvedLink(join(home, name));
    }
    state.push({ name, target });
  }
  const skills = await skillsDirectory(home);
  const shared = skills && !pathIsInside(home, skills);
  return {
    home,
    state,
    skills: shared ? undefined : skills,
    sharedSkills: shared ? skills : undefined,
  };
}
