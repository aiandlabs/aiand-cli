import {
  toolCallingCatalog,
  validateAllowedCatalogModel,
  type validateCatalogModel,
} from "../agents/catalog.js";
import { buildComplianceContext, inspectAgentCompliance } from "../agents/compliance.js";
import { formatDriftNotice, runPreLaunchComplianceCheck } from "../agents/drift-ui.js";
import {
  agentBaseEnv,
  installIfMissing,
  runAgentBinary,
  takeFlagValues,
} from "../agents/launch.js";
import { proxyNoteForOn } from "../agents/proxy-support.js";
import { AGENTS } from "../agents/registry.js";
import {
  agentOff,
  agentOn,
  agentStatus,
  assertAgentAllowedByPolicy,
  assertModelAllowedByPolicy,
  requireSignedInCatalog,
  resolveSignedInCatalog,
} from "../agents/setup.js";
import type { AgentAdapter, Verb } from "../agents/types.js";
import { applyManagedEndpoint, requireSessionKey } from "../auth/session.js";
import { bool, type Parsed, parse, str } from "../cli/args.js";
import { openBrowser } from "../cli/browser.js";
import { CliError } from "../cli/errors.js";
import { isJa, msg } from "../cli/i18n.js";
import { err, fields, json, out, printNotes, safeLine, style, styled } from "../cli/output.js";
import { resolveVerbosity } from "../cli/verbosity.js";
import { agentHome, normalizeBaseUrl, resolveProfile } from "../config.js";
import { BRIDGE_MARKER } from "../net/system-bridge.js";
import { type LoadedPolicy, readManagedPolicy } from "../policy.js";
import { run as runSession } from "./run-agent.js";

const OPEN_CATALOG_TIMEOUT_MS = 3_000;

const VERBS: Verb[] = ["on", "off", "status"];

export function agentHelp(adapter: AgentAdapter): string {
  if (adapter.launcherOnly) {
    return `${style.bold(`aiand ${adapter.id}`)} -- ${msg(
      `Open one ${adapter.label} session on ai&`,
      `${adapter.label} を ai& で 1 セッション起動`,
    )}

${msg("Usage", "使い方")}
  aiand [--profile <name>] [--base-url <url>] ${adapter.id} [--model <id>] [args…]
  aiand ${adapter.id} status [--json]

${msg(
  "Choose a model with /model. Your usual connection settings stay unchanged.",
  "/model でモデルを選択できます。既存の接続設定は変更しません。",
)}

${msg("Options", "オプション")}
      --model <id>       ${msg("start with this ai& model", "指定した ai& モデルで起動")}
      --profile <name>   ${msg("use a stored profile", "使用するプロファイルを指定")}
      --base-url <url>   ${msg("use a different API endpoint", "API エンドポイントを指定")}
      --json             ${msg("show status as JSON", "状態を JSON で表示")}
  -h, --help             ${msg("show this help", "ヘルプを表示")}

${msg("Install", "インストール")}
  ${adapter.install.command}
  ${adapter.install.url}`;
  }

  const files = adapter
    .managedFiles()
    .map((file) => `  ${file.replace(agentHome(), "~")}`)
    .join("\n");

  const openUsage = adapter.configOnly
    ? `  aiand [--profile <name>] ${adapter.id}`
    : `  aiand [--profile <name>] ${adapter.id} [args…]`;

  if (isJa()) {
    const flagsJa = [
      "      --model <id>        エージェントが送信するモデルを指定（既定: カタログ推奨）",
      ...(adapter.fastModelFlag
        ? ["      --fast-model <id>   バックグラウンド呼び出し用モデル（既定: --model と同じ）"]
        : []),
      "      --force             アプリ起動中の終了ガードを回避して強制更新",
      "      --verbose           全スロットおよびポリシー詳細を表示",
      "  -q, --quiet             最小限の通知のみ表示",
      "      --json              機械可読な JSON 出力",
      "      --profile <name>    使用するプロファイルを指定",
      "      --base-url <url>    接続先の API エンドポイントを指定",
      "      --lang <en|ja>      表示言語を指定（en または ja）",
      "  -h, --help              ヘルプを表示",
    ].join("\n");
    return `${style.bold(`aiand ${adapter.id}`)} -- ${adapter.label} を ai& で使用する

使い方
${openUsage}
  aiand ${adapter.id} on|off|status [options]

サブコマンド
  on       ${adapter.label} を ai& に接続設定する
  off      aiand の設定を解除する（ユーザー編集は保持）
  status   ${adapter.label} の接続状態とポリシー適合状況を表示する

オプション
${flagsJa}

${files === "" ? "" : `設定ファイル\n${files}\n\n`}インストール
  インストール手順: ${adapter.install.command}
  詳細: ${adapter.install.url}`;
  }

  const flags = [
    "      --model <id>        model for everything the agent sends (default: catalog preferred)",
    ...(adapter.fastModelFlag
      ? ["      --fast-model <id>   a separate model for background calls (default: --model)"]
      : []),
    "      --force             escape quit-guards when the app holds config in memory",
    "      --verbose           show full compliance and slot details",
    "  -q, --quiet             minimal notices",
    "      --json              machine-readable output",
    "      --profile <name>    use a stored profile",
    "      --base-url <url>    point at a different API endpoint",
    "  -h, --help              show this help",
  ].join("\n");

  const openPara = adapter.openLaunchesSession
    ? `  When you run \`aiand ${adapter.id}\` on its own, it starts one ${adapter.label} session on ai&. Your other ${adapter.label} windows stay as they are. If ${adapter.label} is not installed, aiand shows the install command (and runs npm installs if you say yes). Your args go straight to ${adapter.bin}. Put aiand's own flags before "${adapter.id}", and put \`--\` before an arg that is also an aiand command (on, off, status). To send every ${adapter.bin} through ai&, use \`aiand ${adapter.id} on\`.`
    : adapter.configOnly && adapter.openConfigured
      ? `  When you run \`aiand ${adapter.id}\` on its own, it sets up ${adapter.label} to use ai& if it is not set up yet, then opens ${adapter.label} in your browser (or prints its address when AIAND_NO_BROWSER=1). If ${adapter.label} is not found, aiand shows the install command.`
      : adapter.configOnly
        ? `  When you run \`aiand ${adapter.id}\` on its own, it sets up ${adapter.label} to use ai&. If ${adapter.label} is not installed, aiand shows the install command (and runs npm installs if you say yes). Then open the GitHub Copilot app yourself: new sessions start on the ai& model. The app needs Copilot access on its GitHub account, even on ai&; Copilot Free is enough.`
        : `  When you run \`aiand ${adapter.id}\` on its own, it opens ${adapter.label} on ai&. If ${adapter.label} is not installed, aiand shows the install command (and runs npm installs if you say yes). If it is not set up for ai& yet, aiand runs \`aiand ${adapter.id} on\` first. Your args go straight to ${adapter.bin}. Put aiand's own flags before "${adapter.id}", and put \`--\` before an arg that is also an aiand command (on, off, status).`;
  return `${style.bold(`aiand ${adapter.id}`)} -- ${adapter.label} on ai&

Usage
${openUsage}
  aiand ${adapter.id} on|off|status [options]

${openPara}
${adapter.helpNotes ? `\n${adapter.helpNotes}\n` : ""}
Verbs
  on       wire ${adapter.label} to ai&
  off      remove aiand routing (keeps your edits)
  status   show whether ${adapter.label} is wired to ai&

Options
${flags}

${files === "" ? "" : `Config files\n${files}\n\n`}Install
  Install it with: ${adapter.install.command}
  See: ${adapter.install.url}`;
}

export async function runAgentCommand(
  adapter: AgentAdapter,
  argv: string[],
  globalArgs: string[] = [],
): Promise<void> {
  const [first] = argv;
  if (first !== "-h" && first !== "--help" && !VERBS.includes(first as Verb)) {
    return runOpen(adapter, first === "--" ? argv.slice(1) : argv, globalArgs);
  }

  // Only agent-specific flags here; json/profile/base-url/help come from
  // GLOBAL_OPTIONS so `-h` keeps its short (see args.ts preserve-short).
  const options = {
    model: { type: "string" },
    "fast-model": { type: "string" },
    force: { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
    quiet: { type: "boolean", short: "q", default: false },
  } as const;
  const parsed = parse([...argv, ...globalArgs], options);

  if (bool(parsed, "help")) return out(agentHelp(adapter));

  if (parsed.positionals.length > 1) {
    throw new CliError("Agent command takes at most one verb.", {
      hint: `You passed: ${parsed.positionals.join(" ")}\nVerbs: on, off, status`,
    });
  }
  const jsonOut = bool(parsed, "json");

  switch (first as Verb) {
    case "on":
      return runOn(adapter, parsed, jsonOut);
    case "off":
      return runOff(adapter, parsed, jsonOut);
    case "status":
      return runStatus(adapter, parsed, jsonOut);
  }
}

async function runOpen(
  adapter: AgentAdapter,
  passthrough: string[],
  globalArgs: string[],
): Promise<void> {
  const target = parse(globalArgs, {
    verbose: { type: "boolean", default: false },
    quiet: { type: "boolean", short: "q", default: false },
  });
  const profile = str(target, "profile");
  const retarget = profile !== undefined || str(target, "base-url") !== undefined;
  // A config-only agent takes no args: refuse before anything is
  // installed, signed in or wired.
  if (adapter.configOnly && passthrough.length > 0) {
    if (adapter.openConfigured) {
      throw new CliError(`aiand ${adapter.id} takes no arguments for ${adapter.label}.`, {
        hint: `Run \`aiand ${adapter.id}\` on its own to open ${adapter.label}.`,
      });
    }
    throw new CliError(
      `The ${adapter.label} is a desktop app; aiand wires it but cannot launch it.`,
      {
        hint: "aiand copilot runs the GitHub Copilot CLI.",
      },
    );
  }
  const policy = await readManagedPolicy();
  assertAgentAllowedByPolicy(adapter, policy);
  const [namedModel] = takeFlagValues(
    passthrough,
    adapter.launchModelFlags ?? ["--model"],
  ).values.slice(-1);
  if (namedModel !== undefined) {
    const model = namedModel.startsWith("aiand/") ? namedModel.slice("aiand/".length) : namedModel;
    const modelPolicy =
      model === "native" && policy.settings.allowedModels !== undefined
        ? {
            ...policy,
            settings: {
              ...policy.settings,
              // Native never proves that the agent's own default is allowlisted.
              allowedModels: policy.settings.allowedModels.filter(
                (allowed) => allowed !== "native",
              ),
            },
          }
        : policy;
    assertModelAllowedByPolicy(modelPolicy, model);
  }
  const verbosity = resolveVerbosity({
    flagQuiet: bool(target, "quiet"),
    flagVerbose: bool(target, "verbose"),
    policyVerbosity: policy.settings.verbosity,
    profileVerbosity: resolveProfile(profile).verbosity,
  });
  if (adapter.openLaunchesSession) {
    // Session-only agents are detected in runSession under their restricted PATH.
    if (!adapter.launcherOnly) await installIfMissing(adapter);
    // If a persistent config is also wired and has blocked slots, reconcile it
    // cleanly before starting the session so plain launches stay compliant too.
    const wiredProbe = await adapter.probe().catch(() => undefined);
    if (wiredProbe?.active && !wiredProbe.statusError) {
      applyManagedEndpoint(policy, profile);
      const resolved = resolveProfile(profile);
      const session = await requireSessionKey(profile).catch(() => null);
      if (session) {
        const signedIn = await resolveSignedInCatalog(session.key, resolved.apiUrl, {
          timeoutMs: OPEN_CATALOG_TIMEOUT_MS,
        }).catch(() => null);
        if (signedIn) {
          const ctx = buildComplianceContext(
            toolCallingCatalog(signedIn.models),
            policy,
            signedIn.policyRestricted,
          );
          const compliance = await inspectAgentCompliance(adapter, ctx);
          if (compliance && compliance.state === "drifted") {
            const outcome = await runPreLaunchComplianceCheck({
              adapter,
              compliance,
              ctx,
              verbosity,
              profile,
              profileModel: resolved.model,
            });
            if (!outcome.proceeded) return;
          }
        }
      }
    }
    const flags = ["profile", "base-url"].flatMap((flag) => {
      const value = str(target, flag);
      return value === undefined ? [] : [`--${flag}`, value];
    });
    return runSession([adapter.id, ...flags, "--", ...passthrough]);
  }
  applyManagedEndpoint(policy, profile);
  await installIfMissing(adapter);
  const probe = retarget ? undefined : await adapter.probe();
  let restoreManagedRoute = false;
  if (policy.settings.baseUrl !== undefined && probe?.active) {
    const bakedBaseUrl = await adapter.bakedBaseUrl?.().catch(() => undefined);
    const bakedOrigin =
      bakedBaseUrl === undefined
        ? undefined
        : normalizeBaseUrl(bakedBaseUrl.replace(/\/v1\/*$/, ""));
    restoreManagedRoute = bakedOrigin !== normalizeBaseUrl(resolveProfile(profile).apiUrl);
  }
  let prefetchedSignedIn: Awaited<ReturnType<typeof resolveSignedInCatalog>> = null;
  if (adapter.id === "copilot" && probe?.active && !restoreManagedRoute) {
    const [requestedModel] = takeFlagValues(passthrough, ["--model"]).values.slice(-1);
    if (requestedModel !== undefined) {
      const { key } = await requireSessionKey(profile);
      const { apiUrl } = resolveProfile(profile);
      prefetchedSignedIn = await requireSignedInCatalog(key, apiUrl);
      const catalog = toolCallingCatalog(prefetchedSignedIn.models);
      const validateModel: typeof validateCatalogModel = validateAllowedCatalogModel;
      validateModel(catalog, requestedModel);
      if (probe.model !== null && probe.model !== requestedModel) {
        throw new CliError("GitHub Copilot is already configured for a different model.", {
          hint: `Run \`aiand copilot on --model ${requestedModel}\` to change it.`,
        });
      }
    }
  }
  const wired = !retarget && probe?.active === true && !restoreManagedRoute;
  if (!wired) {
    // A model in the agent's own args is the one to wire, not our default:
    // otherwise later plain launches stay on a model the user never picked.
    const [launchModel] = takeFlagValues(
      passthrough,
      adapter.launchModelFlags ?? ["--model"],
    ).values.slice(-1);
    const result = await agentOn(
      adapter,
      {
        profile,
        launchModel,
        // Copilot's raw catalog id must be rejected, not silently replaced by a
        // default. Keep native on the existing launch-model path.
        ...(adapter.id === "copilot" && launchModel !== undefined && launchModel !== "native"
          ? { model: launchModel }
          : {}),
      },
      async () => policy,
    );
    err(
      style.green(
        msg(
          `${adapter.label} is now using ai&.`,
          `${adapter.label} で ai& を使用する設定にしました。`,
        ),
      ),
    );
    printNotes(result.warnings);
  } else {
    const session = await requireSessionKey(profile);
    const resolved = resolveProfile(profile);
    const signedIn =
      prefetchedSignedIn ??
      (await resolveSignedInCatalog(session.key, resolved.apiUrl, {
        timeoutMs: OPEN_CATALOG_TIMEOUT_MS,
      }).catch(() => null));
    if (signedIn) {
      const ctx = buildComplianceContext(
        toolCallingCatalog(signedIn.models),
        policy,
        signedIn.policyRestricted,
      );
      const compliance = await inspectAgentCompliance(adapter, ctx);
      if (compliance) {
        const outcome = await runPreLaunchComplianceCheck({
          adapter,
          compliance,
          ctx,
          verbosity,
          profile,
          profileModel: resolved.model,
        });
        if (!outcome.proceeded) return;
        // When slots were verified and no picker prune ran inside the drift check,
        // still let the adapter refresh its live model map (e.g., OpenCode /v1/api.json).
        if (compliance.state === "verified") {
          printNotes((await adapter.refreshModels?.({ catalog: ctx.allowedCatalog })) ?? []);
        }
      } else {
        printNotes((await adapter.refreshModels?.({ catalog: ctx.allowedCatalog })) ?? []);
      }
    }
  }
  if (adapter.configOnly && adapter.openConfigured) {
    const target = await adapter.openConfigured();
    if (await openBrowser(target.url)) {
      out(`Opened ${adapter.label} at ${target.url}`);
    } else {
      out(`Open ${adapter.label} at ${target.url}`);
    }
    if (target.message) err(style.dim(target.message));
    return;
  }
  if (adapter.configOnly) {
    const after = await adapter.probe();
    // `on` already said why the app may not work; an app wired before says it here.
    if (wired) printNotes(after.warnings ?? []);
    out(
      after.model
        ? msg(
            `Open the GitHub Copilot app. New sessions start on ${safeLine(after.model)}.`,
            `GitHub Copilot アプリを開いてください。新しいセッションは ${safeLine(after.model)} で始まります。`,
          )
        : msg(
            "Open the GitHub Copilot app and pick the ai& model in its model menu.",
            "GitHub Copilot アプリを開き、モデルメニューで ai& のモデルを選んでください。",
          ),
    );
    return;
  }
  const extras =
    (await adapter.openExtras?.({
      args: passthrough,
      profileModel: resolveProfile(profile).model,
      telemetry: policy.settings.telemetry,
    })) ?? {};
  // Same precedent as run-agent.ts: the adapter injection carries the key, so the spawn env starts scrubbed.
  const env = agentBaseEnv(adapter);
  // Same drop as run-agent: names the adapter lists would outrank the
  // config `on` just wrote (Hermes reads ANTHROPIC_* / OPENAI_* over its files).
  for (const key of adapter.shadowEnv ?? []) delete env[key];
  Object.assign(env, extras.env);
  await runAgentBinary(adapter, [...(extras.args ?? []), ...passthrough], env);
}

async function runOn(adapter: AgentAdapter, parsed: Parsed, jsonOut: boolean): Promise<void> {
  const result = await agentOn(adapter, {
    model: str(parsed, "model"),
    fastModel: str(parsed, "fast-model"),
    force: bool(parsed, "force"),
    profile: str(parsed, "profile"),
  });
  const proxyNote = proxyNoteForOn(adapter, process.env, BRIDGE_MARKER);
  if (proxyNote !== null) result.warnings = [...(result.warnings ?? []), proxyNote];

  if (jsonOut) {
    return json(result);
  }
  out(
    style.green(
      msg(
        `${adapter.label} is now using ai&.`,
        `${adapter.label} で ai& を使用する設定にしました。`,
      ),
    ),
  );
  fields([
    [msg("agent", "エージェント"), result.agent],
    [msg("model", "モデル"), result.model],
    [msg("files", "設定ファイル"), result.files.join(", ")],
  ]);
  printNotes(result.warnings ?? []);
}

async function runOff(adapter: AgentAdapter, parsed: Parsed, jsonOut: boolean): Promise<void> {
  const result = await agentOff(adapter, { force: bool(parsed, "force") });
  if (jsonOut) {
    return json(result);
  }
  out(
    result.note
      ? style.dim(safeLine(result.note))
      : msg(`${adapter.label} is off.`, `${adapter.label} の ai& 接続を解除しました。`),
  );
  printNotes(result.warnings ?? []);
}

async function runStatus(adapter: AgentAdapter, parsed: Parsed, jsonOut: boolean): Promise<void> {
  const result = await agentStatus(adapter);
  const policy: LoadedPolicy = await readManagedPolicy().catch(() => ({
    settings: {},
    sources: {},
  }));
  const profileName = str(parsed, "profile");
  const profile = resolveProfile(profileName);
  const verbosity = resolveVerbosity({
    flagQuiet: bool(parsed, "quiet"),
    flagVerbose: bool(parsed, "verbose"),
    policyVerbosity: policy.settings.verbosity,
    profileVerbosity: profile.verbosity,
  });

  if (result.state === "on") {
    try {
      const session = await requireSessionKey(profileName).catch(() => null);
      if (session) {
        const signedIn = await resolveSignedInCatalog(session.key, profile.apiUrl, {
          timeoutMs: OPEN_CATALOG_TIMEOUT_MS,
        });
        if (signedIn) {
          const ctx = buildComplianceContext(
            toolCallingCatalog(signedIn.models),
            policy,
            signedIn.policyRestricted,
          );
          const compliance = await inspectAgentCompliance(adapter, ctx);
          if (compliance) result.compliance = compliance;
        }
      }
    } catch {
      // Best-effort: status never fails when offline or when auth cannot be read.
    }
  }

  if (jsonOut) {
    return json(result);
  }

  const blockedKeys = new Set(result.compliance?.blockedSlots.map((s) => s.slot) ?? []);
  const slotStatusSuffix = (key: string, model: string | null): string => {
    if (!result.compliance || !model) return "";
    return blockedKeys.has(key)
      ? `  ${style.red(msg("✗ blocked", "✗ ブロック"))}`
      : `  ${style.green(msg("✓ allowed", "✓ 許可"))}`;
  };

  const modelLabel = result.model || styled(style.dim, "—");
  fields([
    [msg("agent", "エージェント"), result.agent],
    [
      msg("installed", "導入済み"),
      result.installed
        ? (result.binary ?? styled(style.dim, msg("yes", "はい")))
        : styled(style.dim, msg("no", "いいえ")),
    ],
    [msg("state", "状態"), stateLabel(result.state)],
    [msg("model", "モデル"), modelLabel],
    ...(result.compliance
      ? ([
          [
            msg("policy", "ポリシー"),
            result.compliance.state === "verified"
              ? style.green(msg("verified", "確認済み"))
              : style.yellow(msg("needs sync", "要同期")),
          ],
        ] as [string, string][])
      : []),
    ...(result.state === "changed" && result.baseUrl !== undefined
      ? ([[msg("endpoint", "エンドポイント"), result.baseUrl]] as [string, string][])
      : []),
    // Every model the agent can send requests to, so none is a surprise.
    ...(result.slots ?? []).map(
      ({ key, label, model }) =>
        [
          `  ${label}`,
          model ? `${model}${slotStatusSuffix(key, model)}` : styled(style.dim, "—"),
        ] as [string, string],
    ),
  ]);
  if (result.compliance?.state === "drifted") {
    if (result.compliance.blockedSlots.length > 0) {
      for (const line of formatDriftNotice(adapter, result.compliance, verbosity)) err(line);
    } else if (verbosity === "verbose" && result.compliance.prunedPickerModels.length > 0) {
      err(
        style.dim(
          msg(
            `Picker has ${result.compliance.prunedPickerModels.length} disallowed model(s): ${result.compliance.prunedPickerModels.map(safeLine).join(", ")}`,
            `ピッカーに未許可のモデルが ${result.compliance.prunedPickerModels.length} 件あります: ${result.compliance.prunedPickerModels.map(safeLine).join(", ")}`,
          ),
        ),
      );
    }
    err(
      style.dim(
        msg(
          `Run \`aiand sync ${adapter.id}\` to review and update.`,
          `確認して更新するには \`aiand sync ${adapter.id}\` を実行してください。`,
        ),
      ),
    );
  }
  printNotes([
    ...(result.error ? [result.error] : []),
    ...(result.hint ? [result.hint] : []),
    ...(result.notes ?? []),
    ...(result.warnings ?? []),
  ]);
  if (adapter.launcherOnly && result.installed) {
    printNotes([
      msg(
        `Start a session with \`aiand ${adapter.id}\`. No permanent setup is needed.`,
        `\`aiand ${adapter.id}\` でセッションを開始できます。常設の設定は不要です。`,
      ),
    ]);
  }
  if (result.state === "changed") {
    printNotes([
      msg(
        `Run \`aiand ${adapter.id} on\` to restore the endpoint aiand wrote.`,
        `aiand の設定へ戻すには \`aiand ${adapter.id} on\` を実行してください。`,
      ),
    ]);
  }
  if (!result.installed) {
    err(
      style.dim(
        msg(
          `Install it with: ${adapter.install.command}  See: ${adapter.install.url}`,
          `インストール手順: ${adapter.install.command}  詳細: ${adapter.install.url}`,
        ),
      ),
    );
  }
}

/**
 * Registered agents whose real config probes as aiand-routed. Launcher-only
 * adapters are never wired by `on`, so they are never routed. A probe that
 * throws is either counted (`"include"`: `init --off` then attempts `off` and
 * reports that agent's failure instead of aborting the batch) or ignored
 * (`"exclude"`: an unreadable config does not block a profile switch).
 */
export async function routedAgents(probeFailure: "include" | "exclude"): Promise<AgentAdapter[]> {
  const routed: AgentAdapter[] = [];
  for (const adapter of AGENTS) {
    if (adapter.launcherOnly) continue;
    try {
      if ((await adapter.probe()).active) routed.push(adapter);
    } catch {
      if (probeFailure === "include") routed.push(adapter);
    }
  }
  return routed;
}

/** Colored routing state for an agent (agent status and aiand status). */
export function stateLabel(state: "on" | "off" | "changed" | "unknown"): string {
  switch (state) {
    case "on":
      return style.green(msg("on", "有効"));
    case "off":
      return style.dim(msg("off", "無効"));
    case "changed":
      return style.yellow(msg("changed outside aiand", "aiand 外で変更済み"));
    case "unknown":
      return style.yellow(msg("unknown", "不明"));
  }
}
