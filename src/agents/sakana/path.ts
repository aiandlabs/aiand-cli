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
  const personalHome = home && !existsSync(join(home, ".git")) ? home : undefined;
  const roots = new Set<string>();
  for (const path of [process.cwd(), ...values]) {
    const dir = canonical(path);
    if (!dir || dir === sep) continue;
    roots.add(dir);
    // A project can provide tools anywhere in its work tree.
    const checkout = checkoutRoot(dir);
    if (checkout) roots.add(checkout);
  }
  const original = process.env.PATH;
  const safe = absolutePathOnly(original)
    .split(delimiter)
    .filter((dir) => {
      const real = canonical(dir);
      if (!real || isPackageBin(dir) || isPackageBin(real)) return false;
      for (const root of roots) {
        if (real === root) return false;
        if (!real.startsWith(root + sep)) continue;
        // At home, keep personal tools but skip checkouts nested alongside
        // them. Elsewhere restrict only the project being launched.
        if (root !== personalHome || checkoutRoot(real, root)) return false;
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
export async function persistentHome(requested: string, temp = tmpdir()) {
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
  const state = [];
  for (const name of ["sessions.db", "trusted_repos.json"]) {
    const target = await checkedFile(home, name);
    // We create the home, but Sakana needs an existing directory for
    // linked state elsewhere. The file itself may still be missing.
    if (!target || (dirname(target) !== home && !existsSync(dirname(target)))) {
      throw unresolvedLink(join(home, name));
    }
    state.push({ name, target });
  }
  return { home, state, skills: await skillsDirectory(home) };
}
