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

type ScannerState = "start" | "comment" | "section" | "key" | "keyWs" | "value";

const MAX_SHORT_TOKEN_CHARS = 64;

const isHorizontalSpace = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v";

/**
 * Incremental parser for `core.worktree` across arbitrary-size git config files.
 * Whitespace, comments, and unrelated sections/keys/values are scanned in O(1)
 * memory so overlong lines never drop `[core]` or `worktree = ...`. If a
 * `core.worktree` value itself exceeds `MAX_CONFIG_LINE_CHARS`, the scanner
 * fails closed (`oversized`).
 */
function createCoreWorktreeScanner() {
  let state: ScannerState = "start";
  let inCore = false;
  let found: string | undefined;
  let oversized = false;
  let sectionBuf = "";
  let sectionTooLong = false;
  let sectionQuote = false;
  let sectionEscape = false;
  let keyBuf = "";
  let keyTooLong = false;
  let isWorktreeKey = false;
  let valueBuf = "";
  let pendingSpace = "";
  let pendingSpaceOverflow = false;
  let inQuote = false;
  let escaped = false;
  let escapedCr = false;
  const decoder = new StringDecoder("utf8");

  const startValue = (): void => {
    isWorktreeKey = inCore && !keyTooLong && keyBuf.toLowerCase() === "worktree";
    keyBuf = "";
    keyTooLong = false;
    valueBuf = "";
    pendingSpace = "";
    pendingSpaceOverflow = false;
    inQuote = false;
    escaped = false;
    escapedCr = false;
    state = "value";
  };

  const commitValue = (): void => {
    if (isWorktreeKey) found = valueBuf;
    isWorktreeKey = false;
    valueBuf = "";
    pendingSpace = "";
    pendingSpaceOverflow = false;
    inQuote = false;
    escaped = false;
    escapedCr = false;
  };

  const appendValueChar = (ch: string): void => {
    if (!isWorktreeKey) return;
    if (
      pendingSpaceOverflow ||
      valueBuf.length + pendingSpace.length + ch.length > MAX_CONFIG_LINE_CHARS
    ) {
      oversized = true;
      return;
    }
    if (pendingSpace.length > 0) {
      valueBuf += pendingSpace;
      pendingSpace = "";
    }
    valueBuf += ch;
  };

  const stepValue = (ch: string): void => {
    if (escapedCr) {
      escapedCr = false;
      if (ch === "\n") return;
    }
    if (escaped) {
      escaped = false;
      if (ch === "\n") return;
      if (ch === "\r") {
        escapedCr = true;
        return;
      }
      if (ch === "n") appendValueChar("\n");
      else if (ch === "t") appendValueChar("\t");
      else if (ch === "b") appendValueChar("\b");
      else appendValueChar(ch);
      return;
    }
    if (ch === "\\") {
      escaped = true;
      return;
    }
    if (ch === "\n") {
      commitValue();
      state = "start";
      return;
    }
    if (ch === '"') {
      if (!inQuote) appendValueChar("");
      inQuote = !inQuote;
      return;
    }
    if (!inQuote) {
      if (ch === "#" || ch === ";") {
        commitValue();
        state = "comment";
        return;
      }
      if (isHorizontalSpace(ch)) {
        if (isWorktreeKey && valueBuf.length > 0 && !pendingSpaceOverflow) {
          if (pendingSpace.length >= MAX_CONFIG_LINE_CHARS) {
            pendingSpaceOverflow = true;
          } else {
            pendingSpace += ch;
          }
        }
        return;
      }
    }
    appendValueChar(ch);
  };

  const appendSectionChar = (ch: string): void => {
    if (sectionTooLong) return;
    if (sectionBuf.length >= MAX_SHORT_TOKEN_CHARS) {
      sectionTooLong = true;
      sectionBuf = "";
    } else {
      sectionBuf += ch;
    }
  };

  const stepSection = (ch: string): void => {
    if (ch === "\n") {
      sectionBuf = "";
      sectionTooLong = false;
      sectionQuote = false;
      sectionEscape = false;
      state = "start";
      return;
    }
    if (sectionEscape) {
      sectionEscape = false;
      appendSectionChar(ch);
      return;
    }
    if (sectionQuote && ch === "\\") {
      sectionEscape = true;
      return;
    }
    if (ch === '"') {
      sectionQuote = !sectionQuote;
      appendSectionChar(ch);
      return;
    }
    if (!sectionQuote && ch === "]") {
      inCore = !sectionTooLong && sectionBuf.trim().toLowerCase() === "core";
      sectionBuf = "";
      sectionTooLong = false;
      state = "start";
      return;
    }
    appendSectionChar(ch);
  };

  const feedText = (text: string): void => {
    for (let i = 0; i < text.length && !oversized; i++) {
      if (state === "comment") {
        const nl = text.indexOf("\n", i);
        if (nl === -1) return;
        state = "start";
        i = nl;
        continue;
      }
      const ch = text[i] ?? "";
      if (state === "start") {
        if (ch === "\n" || ch === "\uFEFF" || isHorizontalSpace(ch)) continue;
        if (ch === "#" || ch === ";") {
          state = "comment";
        } else if (ch === "[") {
          sectionBuf = "";
          sectionTooLong = false;
          sectionQuote = false;
          sectionEscape = false;
          state = "section";
        } else {
          keyBuf = ch;
          keyTooLong = false;
          state = "key";
        }
      } else if (state === "section") {
        stepSection(ch);
      } else if (state === "key") {
        if (ch === "=") {
          startValue();
        } else if (ch === "\n") {
          keyBuf = "";
          keyTooLong = false;
          state = "start";
        } else if (ch === "#" || ch === ";") {
          keyBuf = "";
          keyTooLong = false;
          state = "comment";
        } else if (isHorizontalSpace(ch)) {
          state = "keyWs";
        } else if (!keyTooLong) {
          if (keyBuf.length >= MAX_SHORT_TOKEN_CHARS) {
            keyTooLong = true;
            keyBuf = "";
          } else {
            keyBuf += ch;
          }
        }
      } else if (state === "keyWs") {
        if (isHorizontalSpace(ch)) continue;
        if (ch === "=") {
          startValue();
        } else if (ch === "\n") {
          keyBuf = "";
          keyTooLong = false;
          state = "start";
        } else {
          keyBuf = "";
          keyTooLong = false;
          state = "comment";
        }
      } else {
        stepValue(ch);
      }
    }
  };

  return {
    push(chunk: Buffer): boolean {
      if (oversized) return false;
      feedText(decoder.write(chunk));
      return !oversized;
    },
    finish(): ConfigWorktreeResult {
      if (!oversized) {
        const rest = decoder.end();
        if (rest) feedText(rest);
      }
      if (oversized) return { kind: "oversized" };
      if (state === "value") commitValue();
      return found === undefined ? { kind: "none" } : { kind: "found", value: found };
    },
  };
}

/**
 * Scan a git config through a single non-blocking open + fstat check so FIFOs
 * never hang, TOCTOU swaps cannot redirect the read, and configs over 1 MiB
 * are still parsed in bounded memory. If a regular config exceeds the scan cap
 * or contains an oversized token, fail closed so padding cannot hide
 * `core.worktree`.
 */
async function readCoreWorktree(gitDir: string): Promise<ConfigWorktreeResult> {
  const configPath = join(gitDir, "config");
  const handle = await open(configPath, CONFIG_READ_FLAGS).catch(() => null);
  if (handle === null) return { kind: "none" };
  try {
    const info = await handle.stat().catch(() => null);
    if (!info?.isFile()) return { kind: "none" };
    if (info.size > MAX_CONFIG_SCAN_BYTES) return { kind: "oversized" };
    const scanner = createCoreWorktreeScanner();
    const buffer = Buffer.allocUnsafe(CONFIG_CHUNK_BYTES);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_CONFIG_SCAN_BYTES) return { kind: "oversized" };
      if (!scanner.push(buffer.subarray(0, bytesRead))) return { kind: "oversized" };
    }
    return scanner.finish();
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
    if (info.size > MAX_CONFIG_SCAN_BYTES) return { kind: "oversized" };
    const scanner = createCoreWorktreeScanner();
    const buffer = Buffer.allocUnsafe(CONFIG_CHUNK_BYTES);
    let total = 0;
    for (;;) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_CONFIG_SCAN_BYTES) return { kind: "oversized" };
      if (!scanner.push(buffer.subarray(0, bytesRead))) return { kind: "oversized" };
    }
    return scanner.finish();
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
