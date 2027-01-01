import { type ChildProcess, spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { constants } from "node:os";
import { delimiter, dirname, isAbsolute } from "node:path";
import { CliError, EXIT } from "../cli/errors.js";
import { safeLine } from "../cli/output.js";
import { confirm, isInteractive } from "../cli/prompt.js";
import { agentPathEnv, childEnv, MASTER_KEY_VAR, scrubAgentEnv } from "../cli/spawn-env.js";
import { resolveWindowsCommand } from "../cli/win-spawn.js";
import { pathIsInside } from "../fsutil.js";
import { withStoreTrust } from "./ca-trust.js";
import { findOnPath } from "./detect.js";
import { gitWorkTreeFor } from "./managed-file.js";
import type { AgentAdapter } from "./types.js";

/**
 * Take the values of `flags` out of an agent's args, in both `--flag value`
 * and `--flag=value` forms, the way run-agent strips owned flags: a value is
 * only taken when it is not itself a flag. `keep` leaves a value (and its
 * flag) in the args.
 */
export function takeFlagValues(
  args: readonly string[],
  flags: readonly string[],
  keep: (value: string) => boolean = () => false,
): { values: string[]; rest: string[] } {
  const values: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    const next = args[i + 1];
    if (flags.includes(token) && next !== undefined && !next.startsWith("-")) {
      if (keep(next)) rest.push(token, next);
      else values.push(next);
      i += 1;
      continue;
    }
    const flag = flags.find((name) => token.startsWith(`${name}=`));
    const value = flag === undefined ? undefined : token.slice(flag.length + 1);
    if (value) {
      if (keep(value)) rest.push(token);
      else values.push(value);
      continue;
    }
    rest.push(token);
  }
  return { values, rest };
}

export function notInstalledError(adapter: AgentAdapter): CliError {
  return new CliError(`${adapter.label} is not installed.`, {
    exitCode: EXIT.NOT_FOUND,
    hint: `Install it with: ${adapter.install.command}\nSee: ${adapter.install.url}`,
  });
}

/**
 * What to try when `npm install -g` fails on a locked-down machine. npm reads
 * its registry from the npm config, so a company mirror set there is already
 * the one used; without admin rights a global install also needs a prefix the
 * user owns (Windows' default prefix, under %APPDATA%, already is).
 */
export function npmInstallHelp(platform: NodeJS.Platform = process.platform): string[] {
  const help = [
    "npm installs from the registry in your npm config (npm config get registry). Where only a company npm mirror is reachable, set it first: npm config set registry <mirror-url>",
  ];
  if (platform !== "win32") {
    help.push(
      'Without admin rights, give npm a folder you own for global installs first: npm config set prefix "$HOME/.local" (agents then land in ~/.local/bin, next to aiand).',
    );
  }
  return help;
}

/** Where an administrator finds what to allow for aiand and each agent. */
export const WINDOWS_ADMIN_GUIDE =
  "https://github.com/aiandlabs/aiand-cli/blob/main/docs/it-admin-windows.md";

/**
 * The plain error for an agent Windows would not start, or null for any other
 * failure. Application control (AppLocker, App Control for Business, Software
 * Restriction Policies) refuses with ERROR_ACCESS_DISABLED_BY_POLICY (1260) or
 * an App Control violation (4551); libuv has no name for either and Node
 * reports `UNKNOWN`. EACCES and EPERM are an ACL or a policy refusing the
 * file. An agent behind an npm `.cmd` shim never gets here: cmd.exe starts,
 * prints Windows' own refusal, and exits 1.
 */
export function startRefusedError(
  adapter: Pick<AgentAdapter, "label">,
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): CliError | null {
  if (platform !== "win32") return null;
  const { code, path } = error as NodeJS.ErrnoException;
  if (code !== "UNKNOWN" && code !== "EACCES" && code !== "EPERM") return null;
  // The path is a file name from PATH or a repo, so it may carry escapes.
  const where = path ? ` (${safeLine(path)})` : "";
  return new CliError(`Windows would not start ${adapter.label}${where}.`, {
    hint: [
      "On a managed PC this is usually application control (AppLocker, App Control for Business,",
      "or a Software Restriction Policy) refusing programs in that folder. Ask IT to allow it.",
      `What aiand and each agent need: ${WINDOWS_ADMIN_GUIDE}`,
    ].join("\n"),
  });
}

export async function installIfMissing(adapter: AgentAdapter): Promise<void> {
  if (adapter.detect().installed) return;
  const { command, url } = adapter.install;
  const [bin, ...args] = command.split(" ");
  if (bin !== "npm" || !isInteractive()) throw notInstalledError(adapter);
  const prompt = `${adapter.label} is not installed. Install it with ${command}?`;
  if (!(await confirm(prompt, { default: true }))) {
    throw notInstalledError(adapter);
  }

  const failed = (reason: string): CliError =>
    new CliError(`Installing ${adapter.label} failed: ${reason}.`, {
      exitCode: EXIT.NOT_FOUND,
      hint: [`Install it yourself with: ${command}`, ...npmInstallHelp(), `See: ${url}`].join("\n"),
    });
  // Install scripts run third-party code: never hand them the session key.
  const env = await withStoreTrust(scrubAgentEnv(process.env));
  const npm = await spawnChild(bin, args, { stdio: "inherit", env }).catch((error: Error) => ({
    error,
  }));
  if ("error" in npm) throw failed(npm.error.message);
  if (npm.status !== 0) throw failed(`npm exited with ${npm.status ?? "a signal"}`);
  if (!adapter.detect().installed) {
    throw new CliError(`${adapter.label} is installed, but ${adapter.bin} is not on your PATH.`, {
      exitCode: EXIT.NOT_FOUND,
      hint: "Add npm's global bin directory (under `npm prefix -g`) to PATH, then run this again.",
    });
  }
}

const RESTRICTED_AGENT_ENV_NAMES = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_MESSAGES",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TZ",
  "CLAUDE_CONFIG_DIR",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "NODE_USE_ENV_PROXY",
  "NODE_USE_SYSTEM_CA",
  "NODE_EXTRA_CA_CERTS",
  "AIAND_SYSTEM_CA",
] as const;

const RESTRICTED_AGENT_ENV_POSIX = new Set<string>(RESTRICTED_AGENT_ENV_NAMES);
const RESTRICTED_AGENT_ENV_WINDOWS = new Set(
  [
    ...RESTRICTED_AGENT_ENV_NAMES,
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "COMSPEC",
    "PATHEXT",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "SystemRoot",
    "SystemDrive",
    "WINDIR",
    "OS",
    "PROCESSOR_ARCHITECTURE",
    "NoDefaultCurrentDirectoryInExePath",
  ].map((name) => name.toUpperCase()),
);

// A shell may interpret an editor or pager. Accept common programs and
// inert flags only. Never pass a command line supplied by a project verbatim.
function operationalSetting(key: string, value: string, windows: boolean): boolean {
  if (/[\r\n\0]/.test(value)) return false;
  if (key === "EDITOR" || key === "VISUAL" || key === "PAGER") {
    const [bin, ...args] = value.split(/[ \t]+/);
    if (!bin) return false;
    const name = windows ? bin : bin.replace(/^\/(?:usr\/(?:local\/)?)?bin\//, "");
    if (name === "code" || name === "codium")
      return args.every((arg) => arg === "--wait" || arg === "-w");
    if (name === "less") return args.every((arg) => /^-[RFX]+$/.test(arg));
    return (
      args.length === 0 &&
      /^(?:vi|vim|nvim|nano|emacs|emacsclient|more|cat|bat|notepad)$/.test(name)
    );
  }
  if (!key.startsWith("XDG_") && !key.startsWith("SSL_CERT_")) return false;
  if (value.split(/[\\/]/).includes("..")) return false;
  if (key === "XDG_CONFIG_HOME" || key === "XDG_DATA_HOME" || key === "XDG_CACHE_HOME") {
    return windows ? /^[A-Za-z]:[\\/]/.test(value) : value.startsWith("/");
  }
  // OpenSSL can replace the whole trust store or read multiple directories.
  // Pass only individual system locations, never a project CA or search list.
  if (!windows && (key === "SSL_CERT_FILE" || key === "SSL_CERT_DIR")) {
    return /^\/(?:etc\/(?:ssl|pki)|usr\/(?:local\/)?share\/ca-certificates)(?:\/[\w.+-]+)*\/?$/.test(
      value,
    );
  }
  return false;
}

/** Only the operational environment a policy-restricted agent session inherits. */
export function restrictedAgentEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const allowed = platform === "win32" ? RESTRICTED_AGENT_ENV_WINDOWS : RESTRICTED_AGENT_ENV_POSIX;
  const next: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    const key = platform === "win32" ? name.toUpperCase() : name;
    if (typeof value !== "string") continue;
    if (allowed.has(key) || operationalSetting(key, value, platform === "win32"))
      next[name] = value;
  }
  return next;
}

// Apply filesystem checks only at launch. A checkout must not be the
// fallback editor search location or supply a managed XDG directory.
export async function managedSessionEnv(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const next = restrictedAgentEnv(env);
  const cwd = await realpath(process.cwd()).catch(() => process.cwd());
  const home = env.HOME || env.USERPROFILE;
  const atHome = home && (await realpath(home).catch(() => undefined)) === cwd;
  const inProject = (dir: string) => !atHome && cwd !== dirname(cwd) && pathIsInside(cwd, dir);
  const outsideProject = async (dir: string): Promise<boolean> => {
    if (!isAbsolute(dir) || inProject(dir)) return false;
    const real = await realpath(dir).catch(() => undefined);
    if (real && inProject(real)) return false;
    return (await gitWorkTreeFor(dir, { directory: true }).catch(() => undefined)) === null;
  };
  for (const [name, value] of Object.entries(next)) {
    if (!value) continue;
    const key = process.platform === "win32" ? name.toUpperCase() : name;
    if (key.startsWith("XDG_") && !(await outsideProject(value))) delete next[name];
    if (key !== "PATH") continue;
    const dirs = await Promise.all(
      value.split(delimiter).map(async (dir) => {
        if (!(await outsideProject(dir))) return undefined;
        const entry = await stat(dir).catch(() => undefined);
        if (!entry?.isDirectory() || (process.platform !== "win32" && entry.mode & 0o002))
          return undefined;
        return dir;
      }),
    );
    next[name] = dirs.filter(Boolean).join(delimiter);
  }
  return next;
}

/**
 * What an agent's child environment starts from: ours without the secrets the
 * adapter's own injection replaces. Codex alone keeps the store master key,
 * because the `aiand key export` it runs for each key fetch must decrypt the
 * file tier with it.
 */
export function agentBaseEnv(
  adapter: AgentAdapter,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return scrubAgentEnv(env, platform, { keep: adapter.id === "codex" ? [MASTER_KEY_VAR] : [] });
}

export async function runAgentBinary(
  adapter: AgentAdapter,
  args: string[],
  env: NodeJS.ProcessEnv,
  cleanup?: () => Promise<void>,
): Promise<void> {
  // Ready before the signal handlers go in, so a termination during the
  // bundle write cannot be recorded as late and then start the agent anyway.
  const childEnv = await withStoreTrust(env, { agent: adapter.id });
  // Ctrl+C also reaches the agent through the terminal, and agents use it in-session.
  let child: ChildProcess | undefined;
  let lateSignal: NodeJS.Signals | undefined;
  const ignore = (): void => {};
  const forward = (signal: NodeJS.Signals): void => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill(signal);
    else lateSignal = signal;
  };
  process.on("SIGINT", ignore);
  process.on("SIGTERM", forward);
  process.on("SIGHUP", forward);
  process.stdin.pause();

  try {
    const { status, signal } = await spawnChild(
      adapter.bin,
      args,
      { env: childEnv, stdio: "inherit" },
      (c) => {
        child = c;
      },
    );
    process.exitCode =
      typeof status === "number" ? status : signal ? 128 + (constants.signals[signal] ?? 0) : 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw notInstalledError(adapter);
    throw startRefusedError(adapter, error) ?? error;
  } finally {
    try {
      await cleanup?.();
    } finally {
      process.removeListener("SIGINT", ignore);
      process.removeListener("SIGTERM", forward);
      process.removeListener("SIGHUP", forward);
      if (lateSignal) process.exitCode = 128 + (constants.signals[lateSignal] ?? 0);
    }
  }
}

function spawnChild(
  binary: string,
  args: string[],
  options: Parameters<typeof spawn>[2],
  onSpawn?: (child: ChildProcess) => void,
): Promise<{ status: number | null; signal: NodeJS.Signals | null }> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    status: number | null;
    signal: NodeJS.Signals | null;
  }>();
  let child: ChildProcess;
  const env = agentPathEnv(childEnv(options.env ?? process.env));
  if (process.platform === "win32") {
    const resolved = resolveWindowsCommand(binary, args, env);
    if (!resolved) {
      reject(Object.assign(new Error(`spawn ${binary} ENOENT`), { code: "ENOENT" }));
      return promise;
    }
    child = spawn(resolved.command, resolved.args, {
      ...options,
      env: resolved.env ?? env,
      windowsVerbatimArguments: resolved.verbatim,
    });
  } else {
    // The path detection accepted, not the bare name: execvp would also walk
    // an empty or `.` PATH entry into the current directory.
    const resolved = findOnPath(binary);
    if (!resolved) {
      reject(Object.assign(new Error(`spawn ${binary} ENOENT`), { code: "ENOENT" }));
      return promise;
    }
    child = spawn(resolved, args, { argv0: binary, ...options, env });
  }
  onSpawn?.(child);
  child.once("error", reject);
  child.once("exit", (status, signal) => resolve({ status, signal }));
  return promise;
}
