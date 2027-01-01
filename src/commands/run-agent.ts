import { binaryPinWarnings, inspectBinaryPin } from "../agents/binary-pin-launch.js";
import {
  servedModelId,
  toolCallingCatalog,
  validateAllowedCatalogModel,
} from "../agents/catalog.js";
import {
  agentBaseEnv,
  notInstalledError,
  runAgentBinary,
  takeFlagValues,
} from "../agents/launch.js";
import { STALE_OVERLAY_MS, sweepOverlays } from "../agents/overlays.js";
import { AGENTS, findAgent } from "../agents/registry.js";
import {
  assertAgentAllowedByPolicy,
  assertAllowProjectHooksFlag,
  assertFastModelFlag,
  assertModelAllowedByPolicy,
  assertNoSandboxFlag,
  assertProjectHooksAllowedByPolicy,
  assertSandboxNotRequiredByPolicy,
  catalogAllowedByPolicy,
  requireSignedInCatalog,
} from "../agents/setup.js";
import type { AgentAdapter } from "../agents/types.js";
import { requestRaw } from "../api/client.js";
import type { Model } from "../api/models.js";
import { applyManagedEndpoint, requireSessionKey } from "../auth/session.js";
import { CliError, EXIT } from "../cli/errors.js";
import { isJa, msg, parseStrictLocale, setLocale } from "../cli/i18n.js";
import { err, out, style } from "../cli/output.js";
import { assertHttpsBaseUrl, assertNoV1Suffix } from "../config.js";
import { type LoadedPolicy, readManagedPolicy } from "../policy.js";

// Aligns agent labels with the Options column below.
const HELP_ID_WIDTH = 28;

export const help = `${style.bold("aiand run-agent")} -- run a coding agent on ai& for one session

Usage
  aiand run-agent <agent> [--model <id>] [--fast-model <id>] [--no-sandbox] [--allow-project-hooks] [--] [args…]

Agents
${AGENTS.map((a) => `  ${a.id.padEnd(HELP_ID_WIDTH)} ${a.id === "opencode" ? "OpenCode (terminal only, not OpenCode Desktop)" : a.label}`).join("\n")}

Options
      --model <id>           model from the catalog for every model the agent uses
                             (default: the agent's own)
      --fast-model <id>      a separate model for background calls (Claude Code)
      --no-sandbox           leave Claude Code's Bash sandbox and env scrub off for this session
                             (Claude Code; shell commands can read the ai& key and other credentials in the environment)
      --allow-project-hooks  allow project hooks for this session
                             (Claude Code; hooks run on your machine and can read the ai& key)
      --profile <name>       use a stored profile
      --base-url <url>       point at a different API endpoint
  -h, --help                 show this help

Everything after \`--\` (and any bare positional before it) is passed to the
agent's binary as-is, except the routing flags the adapter owns — those are
stripped so the injected wiring cannot be overridden. The agent's own model
flag (--model) there counts as --model above.

Try: aiand run-agent opencode -- --version`;

export function runAgentHelp(): string {
  if (!isJa()) return help;
  return `${style.bold("aiand run-agent")} -- コーディングエージェントを ai& で 1 セッション実行

使い方
  aiand run-agent <agent> [--model <id>] [--fast-model <id>] [--no-sandbox] [--allow-project-hooks] [--] [args…]

エージェント
${AGENTS.map((a) => `  ${a.id.padEnd(HELP_ID_WIDTH)} ${a.id === "opencode" ? "OpenCode（ターミナル版のみ、OpenCode Desktop は対象外）" : a.label}`).join("\n")}

オプション
      --model <id>           エージェントが使うすべてのモデルをカタログから指定
                             （既定: エージェントの既定）
      --fast-model <id>      バックグラウンド呼び出し用モデル（Claude Code）
      --no-sandbox           このセッションの Bash サンドボックスと認証情報の環境変数除外を無効化
                             （Claude Code。シェルコマンドから ai& キーや環境内のほかの認証情報を読み取れます）
      --allow-project-hooks  このセッションでプロジェクトのフックを許可
                             （Claude Code。フックは端末上で実行され、ai& キーを読み取れます）
      --profile <name>       使用するプロファイルを指定
      --base-url <url>       別の API エンドポイントを指定
      --lang <en|ja>         表示言語を指定（en または ja）
  -h, --help                 ヘルプを表示

\`--\` より後ろの引数（およびその前の未認識の引数）はそのままエージェントの
バイナリに渡されます。ただしアダプターが管理するルーティング用フラグは
除外されます。エージェント自身のモデルフラグ（--model）は上の --model と同じ扱いです。

例: aiand run-agent opencode -- --version`;
}

type Invocation = {
  agent: string | undefined;
  model: string | undefined;
  fastModel: string | undefined;
  noSandbox: boolean;
  allowProjectHooks: boolean;
  profile: string | undefined;
  baseUrl: string | undefined;
  help: boolean;
  passthrough: string[];
};

/**
 * Split raw argv without the strict parse() (the trailing args must reach the
 * agent's binary byte-for-byte, including unknown flags). The first `--` is
 * the hard boundary: everything before it is ours unless we don't recognize
 * it (then it is prepended to the passthrough), everything after is
 * passthrough verbatim.
 */
function splitInvocation(argv: string[]): Invocation {
  const sep = argv.indexOf("--");
  const head = sep === -1 ? argv : argv.slice(0, sep);
  const tail = sep === -1 ? [] : argv.slice(sep + 1);

  let agent: string | undefined;
  let model: string | undefined;
  let fastModel: string | undefined;
  let noSandbox = false;
  let allowProjectHooks = false;
  let profile: string | undefined;
  let baseUrl: string | undefined;
  let help = false;
  const prepend: string[] = [];

  let i = 0;
  while (i < head.length) {
    const token = head[i]!;
    if (agent === undefined && !token.startsWith("-")) {
      agent = token;
      i += 1;
      continue;
    }
    if (token === "--help" || token === "-h") {
      help = true;
      i += 1;
    } else if (token === "--no-sandbox") {
      noSandbox = true;
      i += 1;
    } else if (token.startsWith("--no-sandbox=")) {
      throw new CliError(
        msg("--no-sandbox does not take a value.", "--no-sandbox に値は指定できません。"),
      );
    } else if (token === "--allow-project-hooks") {
      allowProjectHooks = true;
      i += 1;
    } else if (token.startsWith("--allow-project-hooks=")) {
      throw new CliError(
        msg(
          "--allow-project-hooks does not take a value.",
          "--allow-project-hooks に値は指定できません。",
        ),
      );
    } else if (token === "--model") {
      model = takeValue(head, i, "--model");
      i += 2;
    } else if (token.startsWith("--model=")) {
      model = inlineValue(token, "--model");
      i += 1;
    } else if (token === "--fast-model") {
      fastModel = takeValue(head, i, "--fast-model");
      i += 2;
    } else if (token.startsWith("--fast-model=")) {
      fastModel = inlineValue(token, "--fast-model");
      i += 1;
    } else if (token === "--profile") {
      profile = takeValue(head, i, "--profile");
      i += 2;
    } else if (token.startsWith("--profile=")) {
      profile = inlineValue(token, "--profile");
      i += 1;
    } else if (token === "--base-url") {
      baseUrl = takeValue(head, i, "--base-url");
      i += 2;
    } else if (token.startsWith("--base-url=")) {
      baseUrl = inlineValue(token, "--base-url");
      i += 1;
    } else if (token === "--lang" || token.startsWith("--lang=")) {
      const rawLang =
        token === "--lang" ? takeValue(head, i, "--lang") : inlineValue(token, "--lang");
      const parsedLang = parseStrictLocale(rawLang);
      if (!parsedLang) {
        throw new CliError(
          msg(`Invalid --lang value "${rawLang}".`, `--lang の値 "${rawLang}" は無効です。`),
          { hint: msg("Use one of: en, ja.", "en または ja を指定してください。") },
        );
      }
      setLocale(parsedLang);
      i += token === "--lang" ? 2 : 1;
    } else {
      // Anything unrecognized before the separator (flags we don't own, bare
      // positionals) is still the agent's, prepended ahead of the tail args.
      prepend.push(token);
      i += 1;
    }
  }

  return {
    agent,
    model,
    fastModel,
    noSandbox,
    allowProjectHooks,
    profile,
    baseUrl,
    help,
    passthrough: [...prepend, ...tail],
  };
}

/** The agent a run-agent argv names, or undefined if it does not parse. */
export function runAgentTarget(argv: string[]): AgentAdapter | undefined {
  try {
    const { agent } = splitInvocation(argv);
    return agent === undefined ? undefined : findAgent(agent);
  } catch {
    return undefined;
  }
}

/**
 * The session's models, with the agent's own model flag in the passthrough
 * counted as --model: left there, an adapter that owns the flag would drop
 * it, and one that does not would pass it to an agent whose other model
 * slots stay on our defaults. A value the agent resolves itself
 * (Claude Code's `opus`) stays in the passthrough.
 */
function launchModels(
  adapter: AgentAdapter,
  catalog: Model[],
  split: Pick<Invocation, "model" | "fastModel" | "passthrough">,
): { model: string | undefined; fastModel: string | undefined; passthrough: string[] } {
  const flags = adapter.launchModelFlags ?? [];
  const owned = adapter.fastModelFlag ? [...flags, "--fast-model"] : flags;
  // An empty inline value would otherwise drop out and leave the default model.
  for (const token of split.passthrough) {
    const flag = owned.find((name) => token === `${name}=`);
    if (flag !== undefined) throw new CliError(`${flag} needs a value.`);
  }
  const keep = (value: string): boolean => adapter.passesLaunchModel?.(value) === true;
  const lifted = takeFlagValues(split.passthrough, flags, keep);
  const fast = adapter.fastModelFlag
    ? takeFlagValues(lifted.rest, ["--fast-model"])
    : { values: [], rest: lifted.rest };
  const pick = (given: string | undefined, values: string[], flag: string): string | undefined => {
    let chosen = given;
    for (const value of values.map((v) => servedModelId(catalog, v))) {
      if (chosen !== undefined && chosen !== value) {
        throw new CliError(`${flag} was given twice: ${chosen} and ${value}.`, {
          hint: `Pass ${flag} once.`,
        });
      }
      chosen = value;
    }
    return chosen;
  };
  return {
    model: pick(split.model, lifted.values, "--model"),
    fastModel: pick(split.fastModel, fast.values, "--fast-model"),
    passthrough: fast.rest,
  };
}

function takeValue(head: string[], i: number, name: string): string {
  const value = head[i + 1];
  if (value === undefined) throw new CliError(`${name} needs a value.`);
  return value;
}

function inlineValue(token: string, name: string): string {
  const value = token.slice(name.length + 1);
  if (!value) throw new CliError(`${name} needs a value.`);
  return value;
}

export async function run(
  argv: string[],
  readPolicy: () => Promise<LoadedPolicy> = readManagedPolicy,
): Promise<void> {
  const split = splitInvocation(argv);
  if (split.help) {
    out(runAgentHelp());
    return;
  }
  if (split.baseUrl !== undefined) {
    assertHttpsBaseUrl(split.baseUrl);
    // Like `--base-url` at parse time (args.ts) and `config set api-url`:
    // adapters append /v1 themselves, so a suffixed URL doubles to
    // /v1/v1/... and the gateway misdiagnoses it as an expired key.
    assertNoV1Suffix(split.baseUrl);
    process.env.AIAND_BASE_URL = split.baseUrl;
  }

  const agentName = split.agent;
  if (!agentName) {
    throw new CliError("run-agent needs a coding agent name.", {
      hint: "Usage: aiand run-agent <agent> [--model <id>] [--] [args…]\nTry: aiand run-agent opencode -- --version",
    });
  }

  const adapter = findAgent(agentName);
  if (!adapter) {
    throw new CliError(`Unknown agent "${agentName}".`, {
      hint: `Agents: ${AGENTS.map((a) => a.id).join(", ")}`,
    });
  }

  const launch = () => launchSession(adapter, split, readPolicy);
  return adapter.withLaunchPath ? adapter.withLaunchPath(split.passthrough, launch) : launch();
}

function sessionEnv(adapter: AgentAdapter): NodeJS.ProcessEnv {
  const env = agentBaseEnv(adapter);
  for (const name of adapter.shadowEnv ?? []) delete env[name];
  return env;
}

async function launchSession(
  adapter: AgentAdapter,
  split: Invocation,
  readPolicy: () => Promise<LoadedPolicy>,
): Promise<void> {
  const policy = await readPolicy();
  assertAgentAllowedByPolicy(adapter, policy);

  if (split.fastModel !== undefined) assertFastModelFlag(adapter);
  if (split.noSandbox) {
    assertNoSandboxFlag(adapter);
    assertSandboxNotRequiredByPolicy(policy);
  }
  if (split.allowProjectHooks) {
    assertAllowProjectHooksFlag(adapter);
    assertProjectHooksAllowedByPolicy(policy);
  }

  if (split.model !== undefined) assertModelAllowedByPolicy(policy, split.model);
  if (split.fastModel !== undefined) assertModelAllowedByPolicy(policy, split.fastModel);

  // Detect before resolving a session: a missing binary exits 127 with an
  // Install hint, never a login ceremony for a binary that isn't there.
  const detected = adapter.detect();
  if (!detected.installed) throw notInstalledError(adapter);
  // Installed as a desktop app only (OpenCode Desktop): there is no
  // terminal program to launch, so no sign-in either.
  if (adapter.appOnlyOpen?.() !== undefined) {
    throw new CliError(`Only the ${adapter.label} desktop app is installed.`, {
      exitCode: EXIT.NOT_FOUND,
      hint: `run-agent runs the terminal program. Install it with: ${adapter.install.command}\nOr wire the app with: aiand ${adapter.id} on`,
    });
  }

  // Only a standalone flag can skip sign-in. A prompt, option value or
  // argument after an agent's own "--" can also look like a help flag.
  const [flag] = split.passthrough;
  if (split.passthrough.length === 1 && flag && adapter.infoFlags?.includes(flag)) {
    return runAgentBinary(adapter, [flag], sessionEnv(adapter));
  }

  // Capability before session, for the same reason: no sign-in for a launch
  // this adapter cannot do.
  if (!adapter.sessionLaunch) {
    throw new CliError(`${adapter.label} does not support session launches.`, {
      hint: `Run \`aiand ${adapter.id} on\` for permanent wiring.`,
    });
  }

  applyManagedEndpoint(policy, split.profile);
  const session = await requireSessionKey(split.profile);

  // Pin checks can execute --version, so they wait for launch authorization.
  for (const warning of binaryPinWarnings(adapter, detected, inspectBinaryPin(adapter, detected))) {
    err(style.yellow(warning));
  }

  // Another command can switch the active profile while the key is loading.
  // Keep the catalog and agent on the endpoint that issued this key.
  const { profile } = session;
  const baseUrl = profile.apiUrl;
  const signedIn = await requireSignedInCatalog(session.key, baseUrl);
  const servedCatalog = toolCallingCatalog(signedIn.models);
  const catalog = catalogAllowedByPolicy(servedCatalog, policy);
  const models = launchModels(adapter, servedCatalog, split);

  // --model is validated against the live catalog; without it the adapter
  // picks, with the profile default on hand for adapters that need one.
  // Adapters that opt in via allowUnpinnedModel read the literal "native"
  // as "leave the model unpinned"; every other adapter keeps the ordinary
  // catalog-membership error for it.
  const unpinned = models.model === "native" && adapter.allowUnpinnedModel === true;
  if (models.model !== undefined) {
    assertModelAllowedByPolicy(policy, models.model);
    if (!unpinned) validateAllowedCatalogModel(servedCatalog, models.model);
  } else if (
    models.model === undefined &&
    policy.settings.allowedModels !== undefined &&
    catalog.length === 0
  ) {
    throw new CliError(
      `Managed policy "${policy.sources.allowedModels}" does not allow any model in the signed-in catalog.`,
    );
  }
  if (models.fastModel !== undefined) {
    assertModelAllowedByPolicy(policy, models.fastModel);
    validateAllowedCatalogModel(servedCatalog, models.fastModel, "--fast-model");
  }

  adapter.validateSessionCatalog?.(catalog);

  // A session killed before its cleanup leaves its key in tmp. Sweeping
  // here, where overlays are made, keeps that cost off every other command
  // (Codex runs `aiand key export` on each request). Only a day-old overlay
  // whose aiand process is gone qualifies, so a parallel launch is safe.
  await sweepOverlays({ minAgeMs: STALE_OVERLAY_MS }).catch(() => {});

  // Keep one mutable login for the entire launch so a refresh carries over
  // to later requests, even if the active profile changes in the meantime.
  const gateway = { profile, token: session.key, credential: session.credential };
  const launch = await adapter.sessionLaunch({
    apiKey: session.key,
    gatewayRequest: (options) => requestRaw(gateway, options),
    model: models.model,
    ...(models.fastModel !== undefined ? { fastModel: models.fastModel } : {}),
    profileModel: profile.model,
    profileName: profile.name,
    catalog,
    baseUrl,
    telemetry: policy.settings.telemetry,
    ...(split.noSandbox ? { noSandbox: true } : {}),
    ...(split.allowProjectHooks ? { allowProjectHooks: true } : {}),
    ...(policy.settings.requireClaudeSandbox ? { requireClaudeSandbox: true } : {}),
    args: models.passthrough,
  });

  // Child env = inherited, plus the adapter's own injection.
  // An inherited AIAND_API_KEY would reach every process the agent spawns.
  const env = sessionEnv(adapter);
  for (const k of launch.stripEnv ?? []) delete env[k];
  Object.assign(env, launch.env);

  // The adapter may own routing flags in the passthrough (e.g. Pi's
  // --provider/--model/--api-key): drop the user's `--flag value` and
  // `--flag=value` forms so the injected routing cannot be overridden.
  // Everything else passes verbatim. A value is only consumed when it is
  // not itself a flag, so `--model --print` keeps --print and a trailing
  // `--model` eats nothing.
  const ownedFlags = launch.stripPassthroughFlags ?? [];
  const passthrough: string[] = [];
  for (let i = 0; i < models.passthrough.length; i += 1) {
    const token = models.passthrough[i]!;
    if (ownedFlags.includes(token)) {
      // `--flag value`: the value is the next token, when present and not
      // itself a flag.
      const next = models.passthrough[i + 1];
      if (next !== undefined && !next.startsWith("-")) i += 1;
      continue;
    }
    if (ownedFlags.some((flag) => token.startsWith(`${flag}=`))) continue;
    passthrough.push(token);
  }

  if (split.noSandbox) {
    err(
      style.yellow(
        msg(
          "Warning: Claude Code sandbox and credential scrubbing are off for this session; shell commands can read the ai& key and other credentials in the environment.",
          "警告: このセッションでは Claude Code のサンドボックスと認証情報の環境変数除外が無効です。シェルコマンドから ai& キーや環境内のほかの認証情報を読み取れます。",
        ),
      ),
    );
  }
  if (split.allowProjectHooks) {
    err(
      style.yellow(
        msg(
          "Warning: project hooks are allowed for this session; this project's hooks run on your machine and can read the ai& key.",
          "警告: このセッションではプロジェクトのフックが許可されています。このプロジェクトのフックは端末上で実行され、ai& キーを読み取れます。",
        ),
      ),
    );
  }

  await runAgentBinary(adapter, [...(launch.args ?? []), ...passthrough], env, launch.cleanup);
}
