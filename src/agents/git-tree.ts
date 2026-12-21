import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { agentHome, pathIsInside } from "../fsutil.js";

/**
 * The bare-repo dotfiles setup (`git --git-dir=~/.dotfiles --work-tree=~`)
 * leaves no `.git` anywhere above the config files it tracks, so the walk
 * up for one never finds it. The repository is a directory directly in HOME
 * instead (or, for yadm and vcsh, in their own directories), and what it tracks is named by its own `core.worktree`, or, when
 * the work tree only ever rides on the command line, implied by an `index`
 * file: a bare repository has none until something is added through an
 * external work tree. Both async (`dotfilesRepoFor`) and sync
 * (`dotfilesRepoForSync`, for the Codex launcher check) variants are provided.
 */

const CONFIG_CHUNK_BYTES = 64 * 1024;
const MAX_CONFIG_LINE_CHARS = 64 * 1024;
const MAX_CONFIG_SCAN_BYTES = 16 * 1024 * 1024;
const CONFIG_READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);

type ConfigWorktreeResult =
  | { kind: "found"; value: string }
  | { kind: "none" }
  | { kind: "oversized" };

/** A git directory, by what git itself needs to see: HEAD, objects/ and refs/. */
async function isGitDir(dir: string): Promise<boolean> {
  if (!existsSync(join(dir, "HEAD"))) return false;
  const [objects, refs] = await Promise.all([
    stat(join(dir, "objects")).catch(() => null),
    stat(join(dir, "refs")).catch(() => null),
  ]);
  return objects?.isDirectory() === true && refs?.isDirectory() === true;
}

function isGitDirSync(dir: string): boolean {
  if (!existsSync(join(dir, "HEAD"))) return false;
  const isDir = (path: string): boolean => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  return isDir(join(dir, "objects")) && isDir(join(dir, "refs"));
}

/** Incremental parser for `core.worktree` across arbitrary-size git config files. */
function createCoreWorktreeScanner() {
  let inCore = false;
  let found: string | undefined;
  let pending = "";
  let discardLine = false;
  const decoder = new StringDecoder("utf8");

  const processLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const section = /^\s*\[([^\]]*)\]/.exec(line);
    if (section) {
      inCore = section[1]?.trim().toLowerCase() === "core";
      return;
    }
    if (!inCore) return;
    const value = /^\s*worktree\s*=\s*(.*?)\s*$/i.exec(line)?.[1];
    if (value !== undefined) found = value.replace(/^"(.*)"$/, "$1");
  };

  const feedText = (text: string): void => {
    let start = 0;
    for (;;) {
      const nl = text.indexOf("\n", start);
      if (nl === -1) break;
      if (!discardLine) {
        const segment = text.slice(start, nl);
        if (pending.length + segment.length <= MAX_CONFIG_LINE_CHARS) {
          processLine(pending + segment);
        }
      }
      pending = "";
      discardLine = false;
      start = nl + 1;
    }
    if (!discardLine) {
      const tail = text.slice(start);
      if (pending.length + tail.length > MAX_CONFIG_LINE_CHARS) {
        pending = "";
        discardLine = true;
      } else {
        pending += tail;
      }
    }
  };

  return {
    push(chunk: Buffer): void {
      feedText(decoder.write(chunk));
    },
    finish(): string | undefined {
      const rest = decoder.end();
      if (rest) feedText(rest);
      if (!discardLine && pending.length > 0) processLine(pending);
      return found;
    },
  };
}

/**
 * Scan a git config through a single non-blocking open + fstat check so FIFOs
 * never hang, TOCTOU swaps cannot redirect the read, and configs over 1 MiB
 * are still parsed in bounded memory. If a regular config exceeds the scan cap,
 * fail closed so an oversized padding attack cannot hide `core.worktree`.
 */
async function readCoreWorktree(gitDir: string): Promise<ConfigWorktreeResult> {
  const configPath = join(gitDir, "config");
  const handle = await open(configPath, CONFIG_READ_FLAGS).catch(() => null);
  if (handle === null) return { kind: "none" };
  try {
    const info = await handle.stat().catch(() => null);
    if (!info?.isFile()) return { kind: "none" };
    const scanner = createCoreWorktreeScanner();
    const buffer = Buffer.allocUnsafe(CONFIG_CHUNK_BYTES);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_CONFIG_SCAN_BYTES) return { kind: "oversized" };
      scanner.push(buffer.subarray(0, bytesRead));
    }
    const found = scanner.finish();
    return found === undefined ? { kind: "none" } : { kind: "found", value: found };
  } catch {
    return { kind: "none" };
  } finally {
    await handle.close().catch(() => {});
  }
}

function readCoreWorktreeSync(gitDir: string): ConfigWorktreeResult {
  const configPath = join(gitDir, "config");
  let fd: number;
  try {
    fd = openSync(configPath, CONFIG_READ_FLAGS);
  } catch {
    return { kind: "none" };
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return { kind: "none" };
    const scanner = createCoreWorktreeScanner();
    const buffer = Buffer.allocUnsafe(CONFIG_CHUNK_BYTES);
    let total = 0;
    for (;;) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_CONFIG_SCAN_BYTES) return { kind: "oversized" };
      scanner.push(buffer.subarray(0, bytesRead));
    }
    const found = scanner.finish();
    return found === undefined ? { kind: "none" } : { kind: "found", value: found };
  } catch {
    return { kind: "none" };
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

function declaredWorktreePath(
  gitDir: string,
  scanned: ConfigWorktreeResult,
  home: string,
): string | null {
  if (scanned.kind === "oversized") return home;
  if (scanned.kind === "found") {
    const declared = scanned.value;
    // Git does not tilde-expand a bare `~` in core.worktree (it names `<gitDir>/~`);
    // expand only `~/` prefixes against `home` and resolve everything else against `gitDir`.
    const expanded = declared.startsWith("~/") ? join(home, declared.slice(2)) : declared;
    return resolve(gitDir, expanded);
  }
  if (existsSync(join(gitDir, "index"))) {
    return home;
  }
  return null;
}

async function resolveWorktree(
  gitDir: string,
  scanned: ConfigWorktreeResult,
  home: string,
): Promise<string | null> {
  const tree = declaredWorktreePath(gitDir, scanned, home);
  if (tree === null) return null;
  return realpath(tree).catch(() => resolve(tree));
}

function resolveWorktreeSync(
  gitDir: string,
  scanned: ConfigWorktreeResult,
  home: string,
): string | null {
  const tree = declaredWorktreePath(gitDir, scanned, home);
  if (tree === null) return null;
  try {
    return realpathSync(tree);
  } catch {
    return resolve(tree);
  }
}

/** Directories in `dir` named `*.git` (vcsh keeps one repository per name); none when unreadable. */
async function bareReposIn(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((name) => name.endsWith(".git")).map((name) => join(dir, name));
}

function readNamesSync(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function bareReposInSync(dir: string): string[] {
  return readNamesSync(dir)
    .filter((name) => name.endsWith(".git"))
    .map((name) => join(dir, name));
}

function managerRoots(home: string): {
  yadm: string[];
  vcshDirs: string[];
} {
  const absolute = (value: string | undefined): string | null =>
    value && isAbsolute(value) ? value : null;
  const dataDirs = [join(home, ".local", "share"), absolute(process.env.XDG_DATA_HOME)];
  const configDirs = [join(home, ".config"), absolute(process.env.XDG_CONFIG_HOME)];
  const yadm = new Set<string>();
  const yadmEnv = absolute(process.env.YADM_REPO);
  if (yadmEnv !== null) yadm.add(yadmEnv);
  for (const dir of dataDirs) if (dir !== null) yadm.add(join(dir, "yadm", "repo.git"));
  const vcshDirs: string[] = [];
  for (const dir of configDirs) if (dir !== null) vcshDirs.push(join(dir, "vcsh", "repo.d"));
  return { yadm: [...yadm], vcshDirs };
}

/**
 * Where a dotfiles manager keeps its repository, besides the directory in
 * HOME that a hand-made bare setup uses. yadm: `repo.git` under its data dir
 * (`YADM_REPO` moves it). vcsh: one `<name>.git` per repository under
 * `vcsh/repo.d` in the config dir. Both set `core.worktree` to HOME, so the
 * walk up from a config file never meets a `.git` for them either.
 */
async function managerRepos(home: string): Promise<string[]> {
  const { yadm, vcshDirs } = managerRoots(home);
  const found = new Set<string>(yadm);
  for (const dir of vcshDirs) {
    for (const repo of await bareReposIn(dir)) found.add(repo);
  }
  return [...found];
}

function managerReposSync(home: string): string[] {
  const { yadm, vcshDirs } = managerRoots(home);
  const found = new Set<string>(yadm);
  for (const dir of vcshDirs) {
    for (const repo of bareReposInSync(dir)) found.add(repo);
  }
  return [...found];
}

/**
 * The dotfiles repository whose work tree covers `real`, or null: a bare-style
 * directory directly in HOME, or one a dotfiles manager keeps (yadm, vcsh).
 * Reads files only: git is never spawned, since `git` off PATH is a program a
 * cloned repository can plant, and git could not be pointed at these
 * repositories without already knowing where they are.
 */
export async function dotfilesRepoFor(real: string, home = agentHome()): Promise<string | null> {
  const inHome = await readdir(home).catch(() => [] as string[]);
  const candidates = [...inHome.map((name) => join(home, name)), ...(await managerRepos(home))];
  for (const gitDir of candidates) {
    if (!(await isGitDir(gitDir))) continue;
    const scanned = await readCoreWorktree(gitDir);
    const tree = await resolveWorktree(gitDir, scanned, home);
    if (tree !== null && pathIsInside(tree, real)) return gitDir;
  }
  return null;
}

/** Synchronous counterpart of `dotfilesRepoFor` for the Codex launcher check. */
export function dotfilesRepoForSync(real: string, home = agentHome()): string | null {
  const candidates = [
    ...readNamesSync(home).map((name) => join(home, name)),
    ...managerReposSync(home),
  ];
  for (const gitDir of candidates) {
    if (!isGitDirSync(gitDir)) continue;
    const scanned = readCoreWorktreeSync(gitDir);
    const tree = resolveWorktreeSync(gitDir, scanned, home);
    if (tree !== null && pathIsInside(tree, real)) return gitDir;
  }
  return null;
}
