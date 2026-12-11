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
  requireSignedInCatalog,
  resolveSignedInCatalog,
} from "../agents/setup.js";
import type { AgentAdapter, Verb } from "../agents/types.js";
import { applyManagedEndpoint, requireSessionKey } from "../auth/session.js";
import { bool, type Parsed, parse, str } from "../cli/args.js";
import { CliError } from "../cli/errors.js";
import { err, fields, json, out, printNotes, safeLine, style, styled } from "../cli/output.js";
import { resolveVerbosity } from "../cli/verbosity.js";
import { agentHome, normalizeBaseUrl, resolveProfile } from "../config.js";
import { BRIDGE_MARKER } from "../net/system-bridge.js";
import { type LoadedPolicy, readManagedPolicy } from "../policy.js";
import { run as runSession } from "./run-agent.js";

const OPEN_CATALOG_TIMEOUT_MS = 3_000;

const VERBS: Verb[] = ["on", "off", "status"];

export function agentHelp(adapter: AgentAdapter): string {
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

  const files = adapter
    .managedFiles()
    .map((file) => `  ${file.replace(agentHome(), "~")}`)
    .join("\n");

  const openUsage = adapter.configOnly
    ? `  aiand [--profile <name>] ${adapter.id}`
    : `  aiand [--profile <name>] ${adapter.id} [args…]`;
  const openPara = adapter.openLaunchesSession
    ? `  When you run \`aiand ${adapter.id}\` on its own, it starts one ${adapter.label} session on ai&. Your other ${adapter.label} windows stay as they are. If ${adapter.label} is not installed, aiand shows the install command (and runs npm installs if you say yes). Your args go straight to ${adapter.bin}. Put aiand's own flags before "${adapter.id}", and put \`--\` before an arg that is also an aiand command (on, off, status). To send every ${adapter.bin} through ai&, use \`aiand ${adapter.id} on\`.`
    : adapter.configOnly
      ? `  When you run \`aiand ${adapter.id}\` on its own, it sets up ${adapter.label} to use ai&. If ${adapter.label} is not installed, aiand shows the install command (and runs npm installs if you say yes). Then open the GitHub Copilot app yourself and pick the ai& model in its model menu.`
      : `  When you run \`aiand ${adapter.id}\` on its own, it opens ${adapter.label} on ai&. If ${adapter.label} is not installed, aiand shows the install command (and runs npm installs if you say yes). If it is not set up for ai& yet, aiand runs \`aiand ${adapter.id} on\` first. Your args go straight to ${adapter.bin}. Put aiand's own flags before "${adapter.id}", and put \`--\` before an arg that is also an aiand command (on, off, status).`;
  return `${style.bold(`aiand ${adapter.id}`)} -- ${adapter.label} on ai&

Usage
${openUsage}
  aiand ${adapter.id} on|off|status [options]

${openPara}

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
  const policy = await readManagedPolicy();
  const verbosity = resolveVerbosity({
    flagQuiet: bool(target, "quiet"),
    flagVerbose: bool(target, "verbose"),
    policyVerbosity: policy.settings.verbosity,
    profileVerbosity: resolveProfile(profile).verbosity,
  });
  if (adapter.openLaunchesSession) {
    await installIfMissing(adapter);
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
  if (retarget || !probe?.active || restoreManagedRoute) {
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
    err(style.green(`${adapter.label} is now using ai&.`));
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
    } else {
      printNotes((await adapter.refreshModels?.()) ?? []);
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
    out("Open the GitHub Copilot app and pick the ai& model in its model menu.");
    return;
  }
  const extras =
    (await adapter.openExtras?.({
      args: passthrough,
      profileModel: resolveProfile(profile).model,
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
  out(style.green(`${adapter.label} is now using ai&.`));
  fields([
    ["agent", result.agent],
    ["model", result.model],
    ["files", result.files.join(", ")],
  ]);
  printNotes(result.warnings ?? []);
}

async function runOff(adapter: AgentAdapter, parsed: Parsed, jsonOut: boolean): Promise<void> {
  const result = await agentOff(adapter, { force: bool(parsed, "force") });
  if (jsonOut) {
    return json(result);
  }
  out(result.note ? style.dim(safeLine(result.note)) : `${adapter.label} is off.`);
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
    return blockedKeys.has(key) ? `  ${style.red("✗ blocked")}` : `  ${style.green("✓ allowed")}`;
  };

  const modelLabel = result.model || styled(style.dim, "—");
  fields([
    ["agent", result.agent],
    [
      "installed",
      result.installed ? (result.binary ?? styled(style.dim, "yes")) : styled(style.dim, "no"),
    ],
    ["state", stateLabel(result.state)],
    ["model", modelLabel],
    ...(result.compliance
      ? ([
          [
            "policy",
            result.compliance.state === "verified"
              ? style.green("verified")
              : style.yellow("needs sync"),
          ],
        ] as [string, string][])
      : []),
    ...(result.state === "changed" && result.baseUrl !== undefined
      ? ([["endpoint", result.baseUrl]] as [string, string][])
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
          `Picker has ${result.compliance.prunedPickerModels.length} disallowed model(s): ${result.compliance.prunedPickerModels.map(safeLine).join(", ")}`,
        ),
      );
    }
    err(style.dim(`Run \`aiand sync ${adapter.id}\` to review and update.`));
  }
  printNotes([
    ...(result.error ? [result.error] : []),
    ...(result.hint ? [result.hint] : []),
    ...(result.warnings ?? []),
  ]);
  if (result.state === "changed") {
    printNotes([`Run \`aiand ${adapter.id} on\` to restore the endpoint aiand wrote.`]);
  }
  if (!result.installed) {
    err(style.dim(`Install it with: ${adapter.install.command}  See: ${adapter.install.url}`));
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
      return style.green("on");
    case "off":
      return style.dim("off");
    case "changed":
      return style.yellow("changed outside aiand");
    case "unknown":
      return style.yellow("unknown");
  }
}
