import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { constants } from "node:os";
import { CliError, EXIT } from "../cli/errors.js";
import { msg } from "../cli/i18n.js";
import { safeLine } from "../cli/output.js";
import { confirm, isInteractive } from "../cli/prompt.js";
import { redactSecrets } from "../cli/redact.js";
import {
  agentPathEnv,
  childEnv,
  MASTER_KEY_VAR,
  scrubAgentEnv,
  systemToolEnv,
} from "../cli/spawn-env.js";
import {
  cmdShimArgv,
  resolveWindowsCommand,
  shimEnv,
  windowsSystemTool,
} from "../cli/win-spawn.js";
import { withStoreTrust } from "./ca-trust.js";
import { findOnPath } from "./detect.js";
import { OMP_VERSION, ompPinnedAssetSha256 } from "./omp/install.js";
import type { AgentAdapter, DetectResult } from "./types.js";

export type AgentBinaryPinResult = {
  pinnedVersion: string | null;
  observedVersion: string | null;
  versionMatchesPin: boolean | null;
  pinnedSha256: string | null;
  observedSha256: string | null;
  sha256MatchesPin: boolean | null;
};

const matchesPin = (pinned: string | null, observed: string | null): boolean | null =>
  pinned !== null && observed !== null ? pinned === observed : null;

function probeOmpVersion(path: string): string | null {
  const env = systemToolEnv();
  // The policy metaharness captures route-labelled process calls. This probe
  // is not the subsequent session launch and must not count as one.
  if (env.AIAND_TEST_METAHARNESS_ROUTE === "launcher") {
    env.AIAND_TEST_METAHARNESS_ROUTE = "version-probe";
  }
  const args = ["--version"];
  const options = {
    encoding: "utf8" as const,
    timeout: 2_000,
    maxBuffer: 64 * 1024,
    stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
  };
  try {
    const shim = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(path);
    const probe = spawnSync(
      shim ? windowsSystemTool("cmd.exe", env) : path,
      shim ? cmdShimArgv(path, args) : args,
      {
        ...options,
        env: shim ? shimEnv(env) : env,
        windowsVerbatimArguments: shim,
      },
    );
    if (probe.error || probe.status !== 0) return null;
    return /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(probe.stdout ?? "")?.[1] ?? null;
  } catch {
    return null;
  }
}

const MAX_EXECUTABLE_BYTES = 512 * 1024 * 1024;

function selectedExecutableSha256(path: string): string | null {
  try {
    const resolved = realpathSync(path);
    const fd = openSync(
      resolved,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
    try {
      const info = fstatSync(fd);
      const executable =
        process.platform === "win32"
          ? /\.(?:exe|cmd|bat|com)$/i.test(resolved)
          : (info.mode & 0o111) !== 0;
      if (!info.isFile() || info.size > MAX_EXECUTABLE_BYTES || !executable) return null;
      return createHash("sha256").update(readFileSync(fd)).digest("hex");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Inspect only the executable selected by detect(), without changing the launch selection. */
export function inspectBinaryPin(
  adapter: AgentAdapter,
  detected: DetectResult,
): AgentBinaryPinResult {
  const pinnedVersion = adapter.id === "omp" ? OMP_VERSION : null;
  const pinnedAssetSha256 = adapter.id === "omp" ? ompPinnedAssetSha256() : undefined;
  const pinnedSha256 = pinnedAssetSha256 ?? null;
  let observedVersion: string | null = null;
  let observedSha256: string | null = null;
  if (detected.installed && detected.path) {
    if (pinnedVersion !== null) observedVersion = probeOmpVersion(detected.path);
    if (pinnedSha256 !== null) observedSha256 = selectedExecutableSha256(detected.path);
  }
  return {
    pinnedVersion,
    observedVersion,
    versionMatchesPin: matchesPin(pinnedVersion, observedVersion),
    pinnedSha256,
    observedSha256,
    sha256MatchesPin: matchesPin(pinnedSha256, observedSha256),
  };
}

const FORMAT_CHARACTERS = /[\p{Cf}\u{E0000}-\u{E007F}]/gu;

/** Human-readable, non-blocking drift warnings for the already-selected executable. */
export function binaryPinWarnings(
  adapter: Pick<AgentAdapter, "label" | "install">,
  detected: DetectResult,
  result: AgentBinaryPinResult,
): string[] {
  if (!detected.installed || !detected.path) return [];
  const path = safeLine(detected.path).replace(FORMAT_CHARACTERS, "");
  const label = safeLine(adapter.label);
  const warnings: string[] = [];
  const pinnedVersion = result.pinnedVersion;
  const observedVersion = result.observedVersion;
  const versionMismatch =
    result.versionMatchesPin === false && pinnedVersion !== null && observedVersion !== null;
  if (versionMismatch) {
    warnings.push(
      msg(
        `Warning: ${label} version mismatch at ${path}: observed ${redactSecrets(safeLine(observedVersion))}, pinned ${safeLine(pinnedVersion)}.`,
        `警告: ${path} の ${label} バージョンが一致しません: 検出 ${redactSecrets(safeLine(observedVersion))}、固定 ${safeLine(pinnedVersion)}。`,
      ),
    );
  } else if (pinnedVersion !== null && observedVersion === null) {
    warnings.push(
      msg(
        `Warning: ${label} version is unknown at ${path}; pinned version is ${safeLine(pinnedVersion)}.`,
        `警告: ${path} の ${label} バージョンは不明です。固定バージョンは ${safeLine(pinnedVersion)} です。`,
      ),
    );
  }

  const pinnedSha256 = result.pinnedSha256;
  const observedSha256 = result.observedSha256;
  const sha256Mismatch =
    result.sha256MatchesPin === false && pinnedSha256 !== null && observedSha256 !== null;
  if (sha256Mismatch) {
    warnings.push(
      msg(
        `Warning: ${label} SHA-256 mismatch at ${path}: observed ${safeLine(observedSha256)}, pinned ${safeLine(pinnedSha256)}.`,
        `警告: ${path} の ${label} SHA-256 が一致しません: 検出 ${safeLine(observedSha256)}、固定 ${safeLine(pinnedSha256)}。`,
      ),
    );
  }
  if (versionMismatch || sha256Mismatch) {
    warnings.push(
      msg(
        `Install the pinned ${label} executable with: ${safeLine(adapter.install.command)}`,
        `固定された ${label} 実行ファイルをインストールするには: ${safeLine(adapter.install.command)}`,
      ),
    );
  }
  return warnings;
}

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
