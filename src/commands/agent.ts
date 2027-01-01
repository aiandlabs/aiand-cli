import { displayBinaryPath, displayStatusPaths } from "../agents/binary-pin-display.js";
import { formatBinaryPinNotices } from "../agents/binary-pin-ui.js";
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
  assertAllowProjectHooksFlag,
  assertModelAllowedByPolicy,
  assertNoSandboxFlag,
  assertProjectHooksAllowedByPolicy,
  assertSandboxNotRequiredByPolicy,
  requireSignedInCatalog,
  resolveSignedInCatalog,
} from "../agents/setup.js";
import type { AgentAdapter, Verb } from "../agents/types.js";
import { applyManagedEndpoint, requireSessionKey } from "../auth/session.js";
import { bool, type Parsed, parse, str } from "../cli/args.js";
import { CliError } from "../cli/errors.js";
import { msg } from "../cli/i18n.js";
import {
  type CellValue,
  err,
  fields,
  json,
  out,
  printNotes,
  safeLine,
  style,
  styled,
} from "../cli/output.js";
import { resolveVerbosity } from "../cli/verbosity.js";
import { normalizeBaseUrl, resolveProfile } from "../config.js";
import { BRIDGE_MARKER } from "../net/system-bridge.js";
import { type LoadedPolicy, readManagedPolicy } from "../policy.js";
import { agentHelp } from "./agent-help.js";
import { run as runSession } from "./run-agent.js";

export { agentHelp };

const OPEN_CATALOG_TIMEOUT_MS = 3_000;

const VERBS: Verb[] = ["on", "off", "status"];

function extractSessionFlags(argv: string[]): {
  noSandbox: boolean;
  allowProjectHooks: boolean;
  passthrough: string[];
} {
  let noSandbox = false;
  let allowProjectHooks = false;
  const passthrough: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      if (passthrough.length > 0) passthrough.push(token);
      passthrough.push(...argv.slice(i + 1));
      break;
    }
    if (token === "--no-sandbox") {
      noSandbox = true;
      continue;
    }
    if (token.startsWith("--no-sandbox=")) {
      throw new CliError(
        msg("--no-sandbox does not take a value.", "--no-sandbox に値は指定できません。"),
      );
    }
    if (token === "--allow-project-hooks") {
      allowProjectHooks = true;
      continue;
    }
    if (token.startsWith("--allow-project-hooks=")) {
      throw new CliError(
        msg(
          "--allow-project-hooks does not take a value.",
          "--allow-project-hooks に値は指定できません。",
        ),
      );
    }
    passthrough.push(token);
  }
  return { noSandbox, allowProjectHooks, passthrough };
}

export async function runAgentCommand(
  adapter: AgentAdapter,
  argv: string[],
  globalArgs: string[] = [],
): Promise<void> {
  const [first] = argv;
  if (first !== "-h" && first !== "--help" && !VERBS.includes(first as Verb)) {
    return runOpen(adapter, argv, globalArgs);
  }

  // Only agent-specific flags here; json/profile/base-url/help come from
  // GLOBAL_OPTIONS so `-h` keeps its short (see args.ts preserve-short).
  const options = {
    model: { type: "string" },
    "fast-model": { type: "string" },
    "no-sandbox": { type: "boolean", default: false },
    "allow-project-hooks": { type: "boolean", default: false },
    force: { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
    quiet: { type: "boolean", short: "q", default: false },
  } as const;
  const parsed = parse([...argv, ...globalArgs], options);

  if (bool(parsed, "help")) return out(agentHelp(adapter));

  if (bool(parsed, "no-sandbox")) {
    if (adapter.noSandboxFlag) {
      throw new CliError(
        msg(
          `--no-sandbox is only for one-session launches, not \`aiand ${adapter.id} ${first}\`.`,
          `--no-sandbox は 1 セッション起動専用のため、\`aiand ${adapter.id} ${first}\` では使用できません。`,
        ),
        {
          hint: msg(
            "Use `aiand claude --no-sandbox` or `aiand run-agent claude --no-sandbox`.",
            "`aiand claude --no-sandbox` または `aiand run-agent claude --no-sandbox` を使用してください。",
          ),
        },
      );
    }
    assertNoSandboxFlag(adapter);
  }

  if (bool(parsed, "allow-project-hooks")) {
    if (adapter.allowProjectHooksFlag) {
      throw new CliError(
        msg(
          `--allow-project-hooks is only for one-session launches, not \`aiand ${adapter.id} ${first}\`.`,
          `--allow-project-hooks は 1 セッション起動専用のため、\`aiand ${adapter.id} ${first}\` では使用できません。`,
        ),
        {
          hint:
            first === "on"
              ? msg(
                  "Use `aiand claude --allow-project-hooks` or `aiand run-agent claude --allow-project-hooks`, or `aiand claude on --force` for permanent wiring.",
                  "`aiand claude --allow-project-hooks` または `aiand run-agent claude --allow-project-hooks` を使用するか、恒久的な設定には `aiand claude on --force` を使用してください。",
                )
              : msg(
                  "Use `aiand claude --allow-project-hooks` or `aiand run-agent claude --allow-project-hooks`.",
                  "`aiand claude --allow-project-hooks` または `aiand run-agent claude --allow-project-hooks` を使用してください。",
                ),
        },
      );
    }
    assertAllowProjectHooksFlag(adapter);
  }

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
  rawArgs: string[],
  globalArgs: string[],
): Promise<void> {
  const { noSandbox, allowProjectHooks, passthrough } = extractSessionFlags(rawArgs);
  if (noSandbox) assertNoSandboxFlag(adapter);
  if (allowProjectHooks) assertAllowProjectHooksFlag(adapter);
  const target = parse(globalArgs, {
    verbose: { type: "boolean", default: false },
    quiet: { type: "boolean", short: "q", default: false },
  });
  const profile = str(target, "profile");
  const retarget = profile !== undefined || str(target, "base-url") !== undefined;
  const policy = await readManagedPolicy();
  assertAgentAllowedByPolicy(adapter, policy);
  if (noSandbox) assertSandboxNotRequiredByPolicy(policy);
  if (allowProjectHooks) assertProjectHooksAllowedByPolicy(policy);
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
    if (noSandbox) flags.push("--no-sandbox");
    if (allowProjectHooks) flags.push("--allow-project-hooks");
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
  if (adapter.configOnly) {
    if (passthrough.length > 0) {
      throw new CliError(
        `The ${adapter.label} is a desktop app; aiand wires it but cannot launch it.`,
        {
          hint: "aiand copilot runs the GitHub Copilot CLI.",
        },
      );
    }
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
  const appOnly = adapter.appOnlyOpen?.();
  if (appOnly !== undefined) {
    if (passthrough.length > 0) {
      throw new CliError(
        `Only the ${adapter.label} desktop app is installed; it takes no arguments.`,
        {
          hint: `Install the terminal program to pass arguments: ${adapter.install.command}`,
        },
      );
    }
    out(appOnly);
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
    return json(displayStatusPaths(result));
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
    ...(result.surfaces
      ? result.surfaces.map((surface): [string, CellValue] => [
          surface.name,
          surface.path !== null
            ? displayBinaryPath(surface.path)
            : styled(style.dim, msg("not installed", "未導入")),
        ])
      : [
          [
            msg("installed", "導入済み"),
            result.installed
              ? result.binary !== null
                ? displayBinaryPath(result.binary)
                : styled(style.dim, msg("yes", "はい"))
              : styled(style.dim, msg("no", "いいえ")),
          ] as [string, CellValue],
        ]),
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
    ...(verbosity === "quiet" ? [] : formatBinaryPinNotices(result)),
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
