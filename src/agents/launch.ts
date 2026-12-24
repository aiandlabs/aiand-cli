import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { constants } from "node:os";
import { join, posix, win32 } from "node:path";
import { CliError, EXIT } from "../cli/errors.js";
import { safeLine } from "../cli/output.js";
import { confirm, isInteractive } from "../cli/prompt.js";
import { agentPathEnv, childEnv, MASTER_KEY_VAR, scrubAgentEnv } from "../cli/spawn-env.js";
import { resolveWindowsCommand } from "../cli/win-spawn.js";
import { makePrivateTempDir, PRIVATE_DIR_MODE } from "../fsutil.js";
import { EXTRA_CA_VAR, withStoreTrust } from "./ca-trust.js";
import { findOnPath } from "./detect.js";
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

const NPM_PATH = /^npm_config_(cache|cafile|userconfig|globalconfig|logs[-_]dir|prefix)$/i;
const NPM_REFERENCE = /(?<!\\)(\\*)\$\{([^${}?]+)(\?)?\}/g;

// npm matches npm_config_* without regard to case, but reads PREFIX directly.
function isNpmPath(key: string, platform: NodeJS.Platform = process.platform): boolean {
  return NPM_PATH.test(key) || (platform === "win32" ? key.toUpperCase() : key) === "PREFIX";
}

// Pairs of backslashes give one literal backslash. An odd one quotes the reference.
const isEscaped = (escapes: string) => escapes.length % 2 === 1;

// npm 10 treats ${NAME?} literally. Newer npm can expand it to an empty
// string, which can turn a relative path into an absolute one. Only ask
// the installed npm when a path actually uses this syntax.
async function npmSupportsOptionalVars(
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<boolean | null> {
  const needed = Object.entries(env).some(([key, value]) => {
    if (!value || !isNpmPath(key)) return false;
    for (const [, escapes = "", , optional] of value.matchAll(NPM_REFERENCE)) {
      if (optional && !isEscaped(escapes)) return true;
    }
    return false;
  });
  if (!needed) return false;

  // Windows' npm.cmd uses the install prefix to choose which npm to run.
  // Keep that choice and use a private cache for this offline check.
  const probe = { ...env };
  resolveNpmInstallPaths(probe);
  for (const key of Object.keys(probe)) {
    if (/^npm_config_/i.test(key) && !/^npm_config_prefix$/i.test(key)) delete probe[key];
  }
  probe.npm_config_cache = join(cwd, "cache");
  probe.npm_config_logs_max = "0";
  probe.npm_config_update_notifier = "false";
  probe.npm_config_userconfig = join(cwd, "user.npmrc");
  probe.npm_config_globalconfig = join(cwd, "global.npmrc");
  probe.npm_config_heading = `test-\${AIAND_NPM_VALUE?}`;
  probe.AIAND_NPM_VALUE = "ok";
  let output = "";
  const result = await spawnChild(
    "npm",
    ["config", "get", "heading", "--global", "--offline"],
    { cwd, env: probe, stdio: ["ignore", "pipe", "ignore"], timeout: 5000 },
    (child) =>
      child.stdout?.on("data", (chunk) => {
        if (output.length < 64) output += chunk;
      }),
  );
  if (result.status !== 0) return null;
  const heading = output.trim();
  if (heading === "test-ok") return true;
  return heading === probe.npm_config_heading ? false : null;
}

// npm runs in a temporary directory. Resolve its paths from the directory
// where aiand started so they survive cleanup.
export function resolveNpmInstallPaths(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  cwd = process.cwd(),
  optionalVars = false,
): void {
  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  const fold = (key: string) => (windows ? key.toUpperCase() : key);
  // npm expands references once, before resolving paths. Using an already
  // absolute prefix in ./${npm_config_prefix} would repeat the working directory.
  const entries = Object.entries(env);
  const original = new Map(entries.map(([key, value]) => [fold(key), value]));
  for (const [key, value] of entries) {
    if (!value) continue;
    if (fold(key) === EXTRA_CA_VAR) {
      // Node reads this as a literal path.
      if (windows || !path.isAbsolute(value)) env[key] = path.resolve(cwd, value);
      continue;
    }
    if (!isNpmPath(key, platform)) continue;

    const file = value
      .trim()
      .replace(NPM_REFERENCE, (match, escapes: string, name: string, optional) => {
        if (isEscaped(escapes)) return match.slice((escapes.length + 1) / 2);
        const variable = optional && !optionalVars ? `${name}?` : name;
        const raw =
          original.get(fold(variable)) ??
          (optional && optionalVars ? "" : match.slice(escapes.length));
        return escapes.slice(escapes.length / 2) + raw;
      });
    // Leave the home directory to npm. Quote any literal references left after
    // substitution so npm can't expand them a second time.
    const fromHome = file.startsWith("~/") || (windows && file.startsWith("~\\"));
    const resolved = fromHome ? file : path.resolve(cwd, file);
    const quoted = resolved.replace(
      NPM_REFERENCE,
      (match, escapes: string) => `${escapes}\\${match}`,
    );
    // npm trims before expanding variables. A final "/." protects trailing
    // spaces from the second trim and disappears when npm resolves the path.
    env[key] = /\s$/.test(quoted) ? `${quoted}/.` : quoted;
  }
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
  // Install scripts run third-party code: never hand them the session key,
  // an untrusted repo cwd, $HOME, or a shared world-writable temp dir.
  const env = await withStoreTrust(scrubAgentEnv(process.env));
  const cwd = await makePrivateTempDir("aiand-npm-install-");
  let npm: { status: number | null; signal: NodeJS.Signals | null } | { error: Error };
  try {
    // An empty node_modules directory stops npm's ancestor walk from picking up
    // a package.json or .npmrc planted in a shared parent like /tmp.
    await mkdir(join(cwd, "node_modules"), { mode: PRIVATE_DIR_MODE });
    const optionalVars = await npmSupportsOptionalVars(env, cwd).catch(() => null);
    if (optionalVars === null)
      throw failed("could not check how npm expands optional variables in paths");
    resolveNpmInstallPaths(env, process.platform, process.cwd(), optionalVars);
    npm = await spawnChild(bin, args, { stdio: "inherit", env, cwd }).catch((error: Error) => ({
      error,
    }));
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
  if ("error" in npm) throw failed(npm.error.message);
  if (npm.status !== 0) throw failed(`npm exited with ${npm.status ?? "a signal"}`);
  if (!adapter.detect().installed) {
    throw new CliError(`${adapter.label} is installed, but ${adapter.bin} is not on your PATH.`, {
      exitCode: EXIT.NOT_FOUND,
      hint: "Add npm's global bin directory (under `npm prefix -g`) to PATH, then run this again.",
    });
  }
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
  // The npm check needs all of stdout, which can arrive after the process exits.
  child.once(child.stdout ? "close" : "exit", (status, signal) => resolve({ status, signal }));
  return promise;
}
