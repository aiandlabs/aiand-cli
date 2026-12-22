#!/usr/bin/env node
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import os, { homedir } from "node:os";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { findAgent } from "./agents/registry.js";
import { VERSION } from "./api/client.js";
import { ApiError, CliError, EXIT } from "./cli/errors.js";
import {
  isJa,
  msg,
  normalizeLocale,
  parseStrictLocale,
  resolveLocale,
  setLocale,
} from "./cli/i18n.js";
import { err, out, safeLine, sanitizeForTerminal, style } from "./cli/output.js";
import {
  bridgeRelaunchPlan,
  forwardsInterrupt,
  proxyDebugLine,
  proxyUnsupportedWarning,
  relaunchPlan,
  wantsSystemProxy,
} from "./cli/proxy.js";
import { redactSecrets } from "./cli/redact.js";
import { protectProcessEnv } from "./cli/spawn-env.js";
import { printBanner } from "./cli/ui/banner.js";
import { agentHelp, runAgentCommand } from "./commands/agent.js";
import { COMMANDS, commandHelp, commandSummary, findCommand, suggest } from "./commands/index.js";
import { runAgentTarget } from "./commands/run-agent.js";
import { activeProfileName, loadConfig } from "./config.js";
import { finalizeOnVersionChange } from "./housekeeping/finalize.js";
import { installPackage } from "./housekeeping/package-install.js";
import { checkForUpdate } from "./housekeeping/update.js";
import {
  BRIDGE_MARKER,
  bridgeOrWarn,
  PROXY_PASSWORD_VAR,
  PROXY_USER_VAR,
  type SystemBridge,
  startSystemBridge,
} from "./net/system-bridge.js";
import { type LoadedPolicy, readManagedPolicy } from "./policy.js";

function renderUsage(): string {
  const commandLines = COMMANDS.map((c) => `  ${c.name.padEnd(9)} ${commandSummary(c)}`).join("\n");
  if (isJa()) {
    return `${style.bold("aiand")} -- ai& コマンドラインインターフェース

使い方
  aiand <command> [options]
  aiand <agent> [args…]
  aiand <agent> on|off|status [options]

コマンド
${commandLines}

エージェント
  aiand code [args…]             デフォルトエージェント（OpenCode）を ai& で起動
  aiand <agent> [args…]          コーディングエージェントを ai& で起動（必要に応じ設定）
  aiand <agent> on|off|status    コーディングエージェントの ai& 接続を管理
  aiand init                     エージェントを検出して接続設定
  aiand run-agent <agent>        コーディングエージェントを 1 セッション実行
  aiand status                   認証状態とエージェント設定を表示

グローバルオプション
  --profile <name>    使用するプロファイルを指定
  --base-url <url>    接続先の API エンドポイントを指定
  --lang <en|ja>      表示言語を指定（en または ja）
  --json              機械可読な JSON 出力
  -h, --help          ヘルプを表示
  -v, --version       バージョンを表示

クイックスタート
  aiand code
  aiand run "hello"

各コマンドのオプションは \`aiand <command> --help\` で確認できます。`;
  }
  return `${style.bold("aiand")} -- the ai& command line interface

Usage
  aiand <command> [options]
  aiand <agent> [args…]
  aiand <agent> on|off|status [options]

Commands
${commandLines}

Agents
  aiand code [args…]             open the terminal OpenCode on ai&, the default agent
                                 (aiand opencode on also wires OpenCode Desktop)
  aiand <agent> [args…]          open a coding agent on ai&, set up as needed
  aiand <agent> on|off|status    wire a coding agent to ai&
  aiand init                     detect and wire agents
  aiand run-agent <agent>        run a coding agent for one session
  aiand status                   show auth and agent wiring

Global options
  --profile <name>    use a stored profile
  --base-url <url>    point at a different API endpoint
  --lang <en|ja>      display language (en or ja)
  --json              machine-readable output
  -h, --help          help for any command
  -v, --version       print the version

Get started
  aiand code
  aiand run "hello"

Run \`aiand <command> --help\` for a command's own flags.`;
}

function showHelp(topicHelp?: string): void {
  printBanner({ version: VERSION });
  out("");
  out(topicHelp ?? renderUsage());
}

/** The command that upgrades this install: npm for an npm install, or the
 * installer's `update`, which fetches and verifies the latest release (a
 * plain re-run of an install's own installer would rebuild the same version).
 * Windows runs the script through `powershell -ExecutionPolicy Bypass -File`,
 * which works under the default policy, scoped to that one process. */
export function updateInstallHint(opts?: {
  platform?: NodeJS.Platform;
  launched?: string;
  aiandDir?: string | undefined;
  home?: string;
}): string {
  const platform = opts?.platform ?? process.platform;
  const launched = opts?.launched ?? process.argv[1] ?? "";
  const root = installerRoot(launched, opts?.aiandDir ?? process.env.AIAND_DIR);
  if (root === undefined) return "npm install -g @aiand/cli@latest";
  if (platform === "win32") {
    return `powershell -NoProfile -ExecutionPolicy Bypass -File "${root}\\install.ps1" update`;
  }
  const home = (opts?.home ?? homedir()).replace(/\/+$/, "");
  const script =
    root === `${home}/.aiand/cli` ? "~/.aiand/cli/install.sh" : shellQuote(`${root}/install.sh`);
  return `bash ${script} update`;
}

/** The installer's install directory this CLI runs from, or undefined for
 * any other install (npm, a dev checkout). */
function installerRoot(launched: string, aiandDir: string | undefined): string | undefined {
  const normalized = launched.replace(/\\/g, "/");
  const entry = "/dist/index.js";
  if (!normalized.endsWith(entry)) return undefined;
  const root = launched.slice(0, launched.length - entry.length);
  const normalizedRoot = normalized.slice(0, normalized.length - entry.length);
  if (normalizedRoot.includes("/.aiand/")) return root;
  const dir = aiandDir?.replace(/\\/g, "/").replace(/\/+$/, "");
  return dir && normalizedRoot === dir ? root : undefined;
}

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

function hasFlagBeforeDoubleDash(args: readonly string[], flags: readonly string[]): boolean {
  const shortChars = flags.filter((flag) => flag.length === 2 && flag[0] === "-").map((f) => f[1]!);
  for (const arg of args) {
    if (arg === "--") return false;
    if (flags.includes(arg)) return true;
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 2) {
      if (shortChars.some((ch) => arg.slice(1).includes(ch))) return true;
    }
  }
  return false;
}

/**
 * Finish work an earlier command could not: today, a key rotation the open
 * GitHub Copilot app blocked. Runs after non-teardown, non-help, non-key
 * commands outside agent sessions, and never fails the command it follows.
 */
async function finishPendingWork(options: { quiet?: boolean } = {}): Promise<void> {
  if (process.env.AIAND_AGENT_SESSION === "1" || process.env.CLAUDECODE || process.env.OPENCODE) {
    return;
  }
  let line: string | undefined;
  try {
    const { finishPendingAppKey } = await import("./agents/copilot-app/adapter.js");
    line = await finishPendingAppKey();
  } catch {
    return;
  }
  const quiet = options.quiet === true || process.env.AIAND_VERBOSITY?.trim() === "quiet";
  if (line && !quiet) err(style.dim(`[copilot-app] ${safeLine(line)}`));
}

/**
 * Background housekeeping shown only on an interactive terminal with a real
 * command (never --version, never --json, never CI). Update notice and
 * version-change notes both go to stderr as dim lines so they never pollute
 * a command's stdout. Registry/cache and version-change failures degrade
 * quietly, while managed-policy failures reach the top-level error handler.
 */
async function runSystemHousekeeping(): Promise<void> {
  const interactive =
    process.stderr.isTTY === true &&
    !process.argv.includes("--json") &&
    process.env.CI === undefined;
  if (!interactive) return;

  const [update, notes] = await Promise.all([
    installPackage() === undefined ? checkForUpdate() : Promise.resolve(null),
    finalizeOnVersionChange().catch(() => []),
  ]);
  if (update) {
    err(
      style.dim(
        msg(
          `Update available: v${safeLine(update.current)} → v${safeLine(update.latest)}  (${updateInstallHint()})`,
          `アップデートがあります: v${safeLine(update.current)} → v${safeLine(update.latest)}  (${updateInstallHint()})`,
        ),
      ),
    );
  }
  for (const note of notes) err(style.dim(note));
}

/**
 * Split leading `--profile`/`--base-url`/`--json` (USAGE globals) off argv so
 * `aiand --profile foo status` works like `aiand status --profile foo`. The
 * leading flags are returned separately so agent shorthands can keep them
 * apart from arguments intended for the agent.
 */
function splitLeadingGlobals(argv: string[]): {
  globalArgs: string[];
  rest: string[];
  agentJson: boolean;
} {
  const globalArgs: string[] = [];
  let json = false;
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
      i += 1;
    } else if (arg === "--profile" || arg === "--base-url" || arg === "--lang") {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new CliError(msg(`Missing value for ${arg}.`, `${arg} の値が指定されていません。`), {
          hint: msg(
            `Usage: aiand ${arg} <value> <command>`,
            `使い方: aiand ${arg} <value> <command>`,
          ),
        });
      }
      globalArgs.push(arg, value);
      i += 2;
    } else if (
      arg.startsWith("--profile=") ||
      arg.startsWith("--base-url=") ||
      arg.startsWith("--lang=")
    ) {
      globalArgs.push(arg);
      i += 1;
    } else {
      break;
    }
  }
  // run-agent has no JSON output of its own. A leading --json has always
  // gone to the agent, so it is kept apart and added last.
  const agentJson = json && argv[i] === "run-agent";
  if (json && !agentJson) globalArgs.push("--json");
  return { globalArgs, rest: argv.slice(i), agentJson };
}

/** True when this module is the CLI entry point (not imported by tests). */
function isMain(): boolean {
  if (isSea()) return true;
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/** Extract a flag value before `--` without strict parsing; optionally fail on missing operand. */
function findFlagValue(
  args: readonly string[],
  flag: string,
  requireOperand = false,
): string | undefined {
  let found: string | undefined;
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === flag) {
      if (args[i + 1] === undefined) {
        if (requireOperand) {
          throw new CliError(
            msg(`Missing value for ${flag}.`, `${flag} の値が指定されていません。`),
            {
              hint: msg(
                `Usage: aiand ${flag} <value> <command>`,
                `使い方: aiand ${flag} <value> <command>`,
              ),
            },
          );
        }
        break;
      }
      found = args[i + 1];
      i += 1;
    } else if (arg.startsWith(prefix)) {
      found = arg.slice(prefix.length);
    }
  }
  return found;
}

async function initLocale(effectiveArgs: readonly string[]): Promise<void> {
  const flagLang = findFlagValue(effectiveArgs, "--lang", true);
  if (flagLang !== undefined) {
    const parsed = parseStrictLocale(flagLang);
    if (!parsed) {
      throw new CliError(
        msg(`Invalid --lang value "${flagLang}".`, `--lang の値 "${flagLang}" は無効です。`),
        { hint: msg("Use one of: en, ja.", "en または ja を指定してください。") },
      );
    }
    setLocale(parsed);
    return;
  }
  const envLang = normalizeLocale(process.env.AIAND_LANG);
  if (envLang !== undefined) {
    setLocale(envLang);
    return;
  }
  const profileFlag = findFlagValue(effectiveArgs, "--profile");
  let profileLanguage: ReturnType<typeof loadConfig>["profiles"][string]["language"];
  try {
    const name = activeProfileName(profileFlag);
    profileLanguage = loadConfig().profiles[name]?.language;
  } catch {
    // Broken config.json should not crash `--help` or locale detection.
  }
  const policy: LoadedPolicy = await readManagedPolicy().catch(() => ({
    settings: {},
    sources: {},
  }));
  setLocale(
    resolveLocale({
      policyLanguage: policy.settings.language,
      profileLanguage,
    }),
  );
}

async function main(): Promise<number> {
  protectProcessEnv();
  const argv = process.argv.slice(2);
  const { globalArgs, rest, agentJson } = splitLeadingGlobals(argv);
  const first = rest[0];
  const restArgs = rest.slice(1);
  // Keep leading globals last among our flags, never in the agent's arguments.
  const commandArgs = [...restArgs];
  const separator = commandArgs.indexOf("--");
  commandArgs.splice(separator === -1 ? commandArgs.length : separator, 0, ...globalArgs);
  await initLocale(commandArgs);
  // Scripts may depend on that for existing agents. Sakana is new, so it
  // gets --json only where the user puts it, such as `exec --json`.
  if (agentJson && !runAgentTarget(restArgs)?.launcherOnly) commandArgs.push("--json");

  // Not listed in help.
  if (first === "banner") {
    printBanner({ version: VERSION });
    return 0;
  }

  if (!first || first === "help") {
    let topicName: string | undefined;
    for (let i = 1; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === "--lang" || arg === "--profile" || arg === "--base-url") {
        i += 1;
        continue;
      }
      if (!arg.startsWith("-")) {
        topicName = arg;
        break;
      }
    }
    if (!topicName) {
      showHelp();
      return 0;
    }
    const commandTopic = findCommand(topicName);
    if (commandTopic) {
      showHelp(commandHelp(commandTopic));
      return 0;
    }
    const agentTopic = findAgent(topicName);
    if (agentTopic) {
      showHelp(agentHelp(agentTopic));
      return 0;
    }
    err(
      style.red(
        msg(
          `Unknown help topic "${safeLine(topicName)}".`,
          `不明なヘルプトピック "${safeLine(topicName)}" です。`,
        ),
      ),
    );
    err(
      msg("Run `aiand help` to see the commands.", "コマンド一覧は `aiand help` で確認できます。"),
    );
    return 1;
  }
  if (first === "--version" || first === "-v") {
    out(VERSION);
    return 0;
  }
  if (first === "--help" || first === "-h") {
    showHelp();
    return 0;
  }

  const command = findCommand(first);
  if (!command) {
    const agent = findAgent(first);
    if (agent) {
      const skipPending =
        restArgs[0] === "off" || hasFlagBeforeDoubleDash(restArgs, ["--help", "-h"]);
      await runAgentCommand(agent, restArgs, globalArgs);
      if (!skipPending) {
        await finishPendingWork({
          quiet: hasFlagBeforeDoubleDash([...restArgs, ...globalArgs], ["--json", "--quiet", "-q"]),
        });
      }
      await runSystemHousekeeping();
      return 0;
    }
    const guess = suggest(first);
    err(
      style.red(
        msg(`Unknown command "${safeLine(first)}".`, `不明なコマンド "${safeLine(first)}" です。`),
      ),
    );
    err(
      guess
        ? msg(`Did you mean \`aiand ${guess}\`?`, `もしかして \`aiand ${guess}\` ですか？`)
        : msg(
            "Run `aiand help` to see the commands.",
            "コマンド一覧は `aiand help` で確認できます。",
          ),
    );
    return EXIT.NOT_FOUND;
  }

  const skipPending =
    command.name === "logout" ||
    command.name === "restore" ||
    command.name === "key" ||
    (command.name === "init" && hasFlagBeforeDoubleDash(commandArgs, ["--off"])) ||
    hasFlagBeforeDoubleDash(commandArgs, ["--help", "-h"]);
  await command.run(commandArgs);
  if (!skipPending) {
    await finishPendingWork({
      quiet: hasFlagBeforeDoubleDash(commandArgs, ["--json", "--quiet", "-q"]),
    });
  }

  // Housekeeping after a real command's output — never on the --version path,
  // which returns above after printing VERSION.
  await runSystemHousekeeping();

  return 0;
}

// An early-closing consumer turns the next stdout write into EPIPE. Exit
// quietly with the command's selected status instead of printing a stack trace.
process.stdout.on("error", (error: NodeJS.ErrnoException): void => {
  if (error.code === "EPIPE") process.exit(process.exitCode ?? 0);
  throw error;
});

if (isMain()) {
  start().catch((error: unknown) => {
    if (error instanceof CliError) {
      err(style.red(sanitizeForTerminal(error.message)));
      if (error.hint) err(style.dim(sanitizeForTerminal(error.hint)));
      process.exitCode = error.exitCode;
      return;
    }
    err(
      style.red(
        `aiand could not start: ${safeLine(error instanceof Error ? error.message : String(error))}`,
      ),
    );
    process.exitCode = EXIT.BUG;
  });
}

async function start(): Promise<void> {
  // A SEA already has both startup flags in its configuration: relaunching it
  // for a proxy variable would duplicate that startup and could lose the
  // embedded execArgv policy.
  const plan = isSea()
    ? null
    : relaunchPlan({
        env: process.env,
        execPath: process.execPath,
        execArgv: process.execArgv,
        argv: process.argv,
        version: process.version,
      });
  if (plan) {
    const debugLine = proxyDebugLine(process.env);
    if (debugLine !== null) err(debugLine);
    relaunch(plan);
    return;
  }
  if (wantsSystemProxy(process.env) && mayUseNetwork(process.argv.slice(2))) {
    const warn = (line: string): void => err(style.yellow(safeLine(line)));
    if (await bridgeOrWarn(relaunchThroughBridge, warn)) return;
  }
  const warning = proxyUnsupportedWarning(process.env, process.version);
  if (warning) err(style.yellow(warning));
  runMain();
}

/**
 * Start the proxy bridge when system settings route through a proxy, and
 * relaunch through it. Resolves false when the network is direct.
 */
async function relaunchThroughBridge(): Promise<boolean> {
  const debug = process.env.AIAND_DEBUG === "1";
  const system = await startSystemBridge({
    env: process.env,
    platform: process.platform,
    warn: (line) => err(style.yellow(safeLine(line))),
    ...(debug ? { log: (line: string) => err(style.dim(`Proxy: ${safeLine(line)}`)) } : {}),
  });
  if (system === null) return false;
  let plan: ReturnType<typeof bridgeRelaunchPlan>;
  try {
    plan = bridgeRelaunchPlan({
      env: process.env,
      execPath: process.execPath,
      execArgv: process.execArgv,
      argv: process.argv,
      sea: isSea(),
      argv0: process.argv0,
      platform: process.platform,
      bridgeUrl: system.bridge.url,
      bridgeMarker: BRIDGE_MARKER,
      dropVars: [PROXY_USER_VAR, PROXY_PASSWORD_VAR],
    });
  } catch (error) {
    await system.close();
    throw error;
  }
  if (debug) err(safeLine(system.describe));
  relaunch(plan, system);
  return true;
}

/**
 * Whether a command may make a network request, so is worth reading the
 * proxy settings for. Version, help and the local-only commands start
 * without them.
 */
function mayUseNetwork(argv: string[]): boolean {
  const { rest } = splitLeadingGlobals(argv);
  const first = rest[0];
  if (first === undefined) return false;
  if (["help", "banner", "--version", "-v", "--help", "-h", "config", "restore"].includes(first)) {
    return false;
  }
  if (rest.includes("--help") || rest.includes("-h")) return false;
  if (first === "status" && rest.includes("--local")) return false;
  const verb = rest[1];
  return !(findAgent(first) !== undefined && (verb === "off" || verb === "status"));
}

function relaunch(
  plan: { cmd: string; args: string[]; env: NodeJS.ProcessEnv },
  system?: SystemBridge,
): void {
  const child = spawn(plan.cmd, plan.args, { env: plan.env, stdio: "inherit" });
  process.on("SIGINT", () => {
    if (forwardsInterrupt(Boolean(process.stdin.isTTY))) child.kill("SIGINT");
  });
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  child.on("error", (error) => {
    err(style.red(`Could not restart aiand to use the proxy: ${safeLine(error.message)}`));
    process.exitCode = EXIT.BUG;
    void system?.close();
  });
  child.on("exit", (code, signal) => {
    process.exitCode = signal ? 128 + (os.constants.signals[signal] ?? 0) : (code ?? 0);
    if (system === undefined) return;
    if (process.exitCode !== 0) {
      for (const failure of system.bridge.failures()) {
        err(style.yellow(`The proxy from your system settings: ${safeLine(failure)}.`));
      }
    }
    void system.close();
  });
}

function runMain(): void {
  main()
    .then((code) => {
      // A command (run-agent) may set process.exitCode to propagate a child's
      // exit status without process.exit-ing (so stdio flushes); honor it when
      // the command itself did not return a nonzero code. Assign exitCode and
      // let the process end naturally — process.exit() can drop piped output.
      const finalCode = code !== 0 ? code : (process.exitCode ?? 0);
      process.exitCode = finalCode;
    })
    .catch((error: unknown) => {
      if (error instanceof CliError) {
        const prefix = error instanceof ApiError && error.status ? `HTTP ${error.status}: ` : "";
        // Messages can quote a gateway's error body, so they are server text.
        err(style.red(prefix + sanitizeForTerminal(error.message)));
        if (error instanceof ApiError && error.requestId) {
          err(style.dim(`request id: ${safeLine(error.requestId)}`));
        }
        if (error.hint) err(style.dim(sanitizeForTerminal(error.hint)));
        process.exit(error.exitCode);
      }

      err(style.red("Unexpected error:"));
      err(
        sanitizeForTerminal(
          redactSecrets(error instanceof Error ? (error.stack ?? error.message) : String(error)),
        ),
      );
      process.exit(EXIT.BUG);
    });
}
