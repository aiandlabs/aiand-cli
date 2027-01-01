import { listModelsWithKeyDetailed, type Model } from "../api/models.js";
import { applyManagedEndpoint, requireSessionKey } from "../auth/session.js";
import { ApiError, CliError, EXIT, SYNTHETIC_STATUS } from "../cli/errors.js";
import { msg } from "../cli/i18n.js";
import { normalizeBaseUrl, redactUrl, resolveProfile } from "../config.js";
import { type LoadedPolicy, readManagedPolicy } from "../policy.js";
import { storeTrustNotes } from "./ca-trust.js";
import {
  readScopedCatalogCache,
  resolveDefault,
  type ScopedCatalog,
  sanitizeCatalogModels,
  servedModelId,
  toolCallingCatalog,
  validateAllowedCatalogModel,
  visionLabel,
  writeScopedCatalogCache,
} from "./catalog.js";
import type { AgentCompliance } from "./compliance.js";
import { inspectBinaryPin } from "./detect.js";
import { knownKeys } from "./known-keys.js";
import { notInstalledError } from "./launch.js";
import { AGENTS } from "./registry.js";
import { discardSnapshot, extendSnapshot } from "./snapshot.js";
import type { AgentAdapter, AgentBinaryPinResult, ModelSlots } from "./types.js";
import { forgetWired, recordWired } from "./wired.js";

/**
 * The agent on/off/status verbs. `agentOn` wires an adapter to ai& (after a
 * pre-aiand snapshot), `agentOff` subtracts what aiand added, and
 * `agentStatus` reads the ground-truth config state (on/off) without
 * trusting any local bookkeeping. The snapshot backs `restore --force`, not `off`.
 */

export type AgentOnOptions = {
  model?: string;
  fastModel?: string;
  /** A model named in the agent's own launch args: wired as --model when the catalog serves it. */
  launchModel?: string;
  force?: boolean;
  profile?: string;
};

export type AgentOnResult = {
  version: 1;
  agent: string;
  state: "on";
  model: string;
  files: string[];
  /** e.g. a warning when a wired model is text-only and can't take images. */
  warnings: string[];
};

export type AgentOffResult = {
  version: 1;
  agent: string;
  state: "off";
  note?: string;
  warnings?: string[];
};

export type AgentStatusResult = AgentBinaryPinResult & {
  version: 1;
  agent: string;
  installed: boolean;
  binary: string | null;
  state: "on" | "off" | "changed" | "unknown";
  model: string | null;
  error?: string;
  hint?: string;
  /** The actual configured endpoint, redacted for display, when changed outside aiand. */
  baseUrl?: string;
  /** Each program that reads the wiring, when there is more than one. */
  surfaces?: Array<{ name: string; path: string | null }>;
  /** Every model slot the wired config holds (adapters with more than one). */
  slots?: ModelSlots["slots"];
  /** A slot holding a model the user did not choose. */
  warnings?: string[];
  /** The probe's own notes: a known reason the wired agent still cannot work. */
  notes?: string[];
  /** Online compliance verification against the org's allowed catalog and managed policy. */
  compliance?: AgentCompliance;
};

/**
 * The rejected-key advice `on` refuses with before any write, mirroring the
 * 401 hints request() gives at request time: under an env key the fix is the
 * variable, under a stored key it is a fresh login.
 */
function rejectedKeyError(): CliError {
  if (process.env.AIAND_API_KEY) {
    return new CliError("Your AIAND_API_KEY was rejected.", {
      hint: "Check the key, or unset it to use your stored login instead.",
    });
  }
  return new CliError("Your key was rejected.", {
    hint: "Run `aiand login` again.",
  });
}

/**
 * Fetch the signed-in catalog for this exact API key, writing it to the
 * key-scoped cache on success. When the gateway cannot be reached, falls back
 * ONLY to that exact key's scoped cache (never to the unauthenticated public
 * cache), returning null when no scoped cache exists.
 */
export async function resolveSignedInCatalog(
  key: string,
  apiUrl: string,
  options: { timeoutMs?: number } = {},
): Promise<ScopedCatalog | null> {
  try {
    const detailed = await listModelsWithKeyDetailed(key, apiUrl, options);
    const models = sanitizeCatalogModels(detailed.models);
    await writeScopedCatalogCache(key, apiUrl, models, detailed.policyRestricted).catch(
      () => undefined,
    );
    return { models, policyRestricted: detailed.policyRestricted, fromCache: false };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) throw rejectedKeyError();
    if (error instanceof ApiError && error.status === SYNTHETIC_STATUS.UNREACHABLE) {
      return readScopedCatalogCache(key, apiUrl);
    }
    throw error;
  }
}

/**
 * Fetch the signed-in catalog or throw fail-closed when offline with no
 * prior key-scoped cache. Never falls back to the unauthenticated public catalog.
 */
export async function requireSignedInCatalog(
  key: string,
  apiUrl: string,
  options: { timeoutMs?: number } = {},
): Promise<ScopedCatalog> {
  const catalog = await resolveSignedInCatalog(key, apiUrl, options);
  if (catalog !== null) return catalog;
  throw new CliError(
    msg(
      "Could not reach the gateway to verify your organization's allowed models.",
      "組織の許可モデルを確認するためにゲートウェイへ接続できませんでした。",
    ),
    {
      hint: msg(
        "Check your network and retry when online.",
        "ネットワーク接続を確認し、オンライン状態で再試行してください。",
      ),
      exitCode: EXIT.ERROR,
    },
  );
}

/** `--fast-model` is for adapters with a separate fast model; elsewhere --model sets every model. */
export function assertFastModelFlag(adapter: AgentAdapter): void {
  if (adapter.fastModelFlag) return;
  throw new CliError(`${adapter.label} has no separate fast model.`, {
    hint: "--model sets every model it uses.",
  });
}

/** `--no-sandbox` is only for Claude Code one-session launches. */
export function assertNoSandboxFlag(adapter: AgentAdapter): void {
  if (adapter.noSandboxFlag) return;
  throw new CliError(
    msg(
      `--no-sandbox is only supported for Claude Code session launches, not ${adapter.label}.`,
      `--no-sandbox は Claude Code のセッション起動でのみ使用でき、${adapter.label} では使用できません。`,
    ),
    {
      hint: msg(
        "Use `aiand claude --no-sandbox` or `aiand run-agent claude --no-sandbox`.",
        "`aiand claude --no-sandbox` または `aiand run-agent claude --no-sandbox` を使用してください。",
      ),
    },
  );
}

/** `--allow-project-hooks` is only for Claude Code one-session launches. */
export function assertAllowProjectHooksFlag(adapter: AgentAdapter): void {
  if (adapter.allowProjectHooksFlag) return;
  throw new CliError(
    msg(
      `--allow-project-hooks is only supported for Claude Code session launches, not ${adapter.label}.`,
      `--allow-project-hooks は Claude Code のセッション起動でのみ使用でき、${adapter.label} では使用できません。`,
    ),
    {
      hint: msg(
        "Use `aiand claude --allow-project-hooks` or `aiand run-agent claude --allow-project-hooks`.",
        "`aiand claude --allow-project-hooks` または `aiand run-agent claude --allow-project-hooks` を使用してください。",
      ),
    },
  );
}

export function assertSandboxNotRequiredByPolicy(policy: LoadedPolicy): void {
  if (policy.settings.requireClaudeSandbox !== true) return;
  throw new CliError(
    msg(
      `Managed policy "${policy.sources.requireClaudeSandbox}" requires the Claude Code sandbox; --no-sandbox is not allowed.`,
      `管理ポリシー "${policy.sources.requireClaudeSandbox}" により Claude Code のサンドボックスが必須のため、--no-sandbox は使用できません。`,
    ),
  );
}

export function assertProjectHooksAllowedByPolicy(policy: LoadedPolicy): void {
  if (policy.settings.requireClaudeSandbox !== true) return;
  throw new CliError(
    msg(
      `Managed policy "${policy.sources.requireClaudeSandbox}" requires the Claude Code sandbox; --allow-project-hooks is not allowed.`,
      `管理ポリシー "${policy.sources.requireClaudeSandbox}" により Claude Code のサンドボックスが必須のため、--allow-project-hooks は使用できません。`,
    ),
  );
}

export function assertAgentAllowedByPolicy(adapter: AgentAdapter, policy: LoadedPolicy): void {
  const allowedAgents = policy.settings.allowedAgents;
  if (allowedAgents === undefined) return;

  const source = policy.sources.allowedAgents;
  for (const id of allowedAgents) {
    if (!AGENTS.some((agent) => agent.id === id)) {
      throw new CliError(
        `Managed policy "${source}" has an unknown agent "${id}" in "allowedAgents".`,
      );
    }
  }
  if (!allowedAgents.includes(adapter.id)) {
    throw new CliError(
      `Managed policy "${source}" does not allow agent "${adapter.id}" to be set up.`,
    );
  }
}

export function assertModelAllowedByPolicy(policy: LoadedPolicy, model: string): void {
  const allowedModels = policy.settings.allowedModels;
  if (allowedModels === undefined || (model !== "native" && allowedModels.includes(model))) return;
  throw new CliError(
    `Managed policy "${policy.sources.allowedModels}" does not allow model "${model}" to be written.`,
  );
}

export function catalogAllowedByPolicy(catalog: Model[], policy: LoadedPolicy): Model[] {
  const allowedModels = policy.settings.allowedModels;
  if (allowedModels === undefined) return catalog;
  return catalog.filter((model) => allowedModels.includes(model.id));
}

/**
 * Turn an agent on: enforce managed policy, detect the binary, resolve a
 * session key, resolve the model from the live catalog, snapshot when
 * inactive, then let the adapter write its config. An already-active probe
 * skips the snapshot so a re-`on` keeps the first pre-aiand capture.
 */
export async function agentOn(
  adapter: AgentAdapter,
  opts: AgentOnOptions = {},
  readPolicy: () => Promise<LoadedPolicy> = readManagedPolicy,
): Promise<AgentOnResult> {
  const policy = await readPolicy();
  assertAgentAllowedByPolicy(adapter, policy);

  // Launcher-only adapters have no persistent wiring to turn on.
  if (adapter.launcherOnly) {
    throw new CliError(
      msg(
        `${adapter.label} runs on ai& per session only.`,
        `${adapter.label} はセッションごとに ai& で起動します。`,
      ),
      {
        hint: msg(`Run \`aiand ${adapter.id}\`.`, `\`aiand ${adapter.id}\` を実行してください。`),
      },
    );
  }

  if (opts.fastModel !== undefined) assertFastModelFlag(adapter);

  if (opts.model !== undefined) assertModelAllowedByPolicy(policy, opts.model);
  if (opts.fastModel !== undefined) assertModelAllowedByPolicy(policy, opts.fastModel);

  // Detect before resolving a session: a missing binary exits 127 with an
  // Install hint, never a login ceremony for a binary that isn't there.
  if (!adapter.detect().installed) throw notInstalledError(adapter);
  applyManagedEndpoint(policy, opts.profile);
  const session = await requireSessionKey(opts.profile);

  const probe = await adapter.probe();

  // Pre-write guards run before any snapshot: refusing must never leave a
  // half-state behind, and --force must escape the gate.
  if (adapter.enableGuard) {
    await adapter.enableGuard({ force: opts.force ?? false });
  }

  const profile = resolveProfile(opts.profile);
  // Wire only from the catalog returned with this exact key (or its own
  // key-scoped cache when offline). Never fall back to the public catalog.
  const signedIn = await requireSignedInCatalog(session.key, profile.apiUrl);
  const servedCatalog = toolCallingCatalog(signedIn.models);
  const catalog = catalogAllowedByPolicy(servedCatalog, policy);

  let model: string;
  // Explicit means explicit: only undefined falls back to the catalog
  // default. An empty --model hits the membership check and errors instead
  // of silently resolving.
  const launchModel =
    opts.model === undefined && opts.launchModel !== undefined
      ? servedModelId(servedCatalog, opts.launchModel)
      : undefined;
  const requested =
    launchModel !== undefined && servedCatalog.some((entry) => entry.id === launchModel)
      ? launchModel
      : opts.model;
  if (requested !== undefined) {
    // The literal "native" leaves the model unpinned so the agent's own
    // default wins; it is not a catalog id, so it skips the membership check
    // and the adapter writes nothing for it.
    if (requested !== "native") validateAllowedCatalogModel(servedCatalog, requested);
    model = requested;
  } else {
    if (policy.settings.allowedModels !== undefined && catalog.length === 0) {
      throw new CliError(
        `Managed policy "${policy.sources.allowedModels}" does not allow any model in the signed-in catalog.`,
      );
    }
    model = resolveDefault(catalog, profile.model);
  }
  assertModelAllowedByPolicy(policy, model);
  if (opts.fastModel !== undefined) {
    validateAllowedCatalogModel(servedCatalog, opts.fastModel, "--fast-model");
  }

  // A re-`on` while routed skips the snapshot, and an inactive `on` only
  // adds paths the snapshot lacks (the managed file moved, e.g. a new
  // PI_CODING_AGENT_DIR), so the first pre-aiand capture of every path stays
  // authoritative. A file already carrying our marker or a known key is
  // recorded without a copy: it is not pre-aiand, and the copy would keep
  // the key past `off` and logout.
  let snapshottedThisCall = false;
  if (!probe.active) {
    snapshottedThisCall = await extendSnapshot(adapter.id, adapter.managedFiles(), {
      keys: await knownKeys(session.key),
      carriesWiring: adapter.carriesWiring?.bind(adapter),
    });
  }

  try {
    const written = await adapter.enable({
      apiKey: session.key,
      model,
      pinModel: requested !== undefined && requested !== "native",
      ...(opts.fastModel !== undefined ? { fastModel: opts.fastModel } : {}),
      profileModel: profile.model,
      profileName: profile.name,
      catalog,
      baseUrl: profile.apiUrl,
      telemetry: policy.settings.telemetry,
      ...(policy.settings.requireClaudeSandbox ? { requireClaudeSandbox: true } : {}),
    });
    await recordWired(adapter.id, profile.name, normalizeBaseUrl(profile.apiUrl));
    // The wired model warns when it is text-only and can't take images. A
    // model that is not ours (the literal "native", a foreign ref) never warns.
    const warnings: string[] = [
      ...(written.warnings ?? []),
      ...(await storeTrustNotes(adapter, { url: profile.apiUrl })),
    ];
    const entry = written.catalogModel
      ? catalog.find((model) => model.id === written.catalogModel)
      : undefined;
    if (entry && visionLabel(entry) === "text-only") {
      warnings.push(`${written.model} is text-only and can't take images.`);
    }

    return {
      version: 1,
      agent: adapter.id,
      state: "on",
      model: written.model,
      files: written.filesWritten,
      warnings,
    };
  } catch (error) {
    if (snapshottedThisCall) {
      // The snapshot is the only copy of the pre-aiand bytes. Discard it
      // only when enable wrote nothing (probe still inactive); otherwise
      // keep it so `restore --force` can still recover. Best-effort either
      // way: the original enable error is what the user must act on.
      let active = true;
      try {
        active = (await adapter.probe()).active;
      } catch {
        // Unreadable config: keep the snapshot rather than destroy recovery.
      }
      if (!active) {
        await discardSnapshot(adapter.id).catch(() => {});
      }
    }
    throw error;
  }
}

/**
 * Turn an agent off: subtract marked aiand keys. The snapshot is not replayed
 * here — it backs `aiand restore --force`. `stripped` false with a note
 * reports work off did but declines to claim ("left providers.aiand because
 * you edited it"); false and silent means nothing was there. Exit 0 either way.
 */
export async function agentOff(
  adapter: AgentAdapter,
  opts: { force?: boolean } = {},
): Promise<AgentOffResult> {
  // offGuard lets an adapter refuse, e.g. while a GUI app holds the file.
  if (adapter.offGuard) {
    await adapter.offGuard({ force: opts.force ?? false });
  }

  const result = (await adapter.disable()) ?? { stripped: false };
  await forgetWired(adapter.id);
  const notes = result.notes?.filter(Boolean) ?? [];
  if (!result.stripped && notes.length === 0) {
    return {
      version: 1,
      agent: adapter.id,
      state: "off",
      note: "Already your own config — nothing to turn off.",
    };
  }
  const warnings = result.warnings?.length ? { warnings: result.warnings } : {};
  if (notes.length > 0) {
    // `note` is one string by contract (agent.ts prints a single dim line, init
    // embeds it as `agent — note`, JSON carries it scalar), so a moved-dir strip
    // per file plus an edited-value note must stay readable: "; " separated.
    return { version: 1, agent: adapter.id, state: "off", note: notes.join("; "), ...warnings };
  }
  return { version: 1, agent: adapter.id, state: "off", ...warnings };
}

/**
 * Read-only status: whether the binary is present, and the ground-truth
 * config state (aiand-routed or not).
 */
export async function agentStatus(adapter: AgentAdapter): Promise<AgentStatusResult> {
  const detected = adapter.detect();
  const probe = await adapter.probe();
  const binaryPin = inspectBinaryPin(adapter, detected);
  const surfaces = adapter.surfaces?.();
  if (probe.statusError) {
    return {
      version: 1,
      agent: adapter.id,
      installed: detected.installed,
      binary: detected.path,
      state: "unknown",
      model: null,
      ...binaryPin,
      ...(surfaces ? { surfaces } : {}),
      error: probe.statusError.message,
      hint: probe.statusError.hint,
    };
  }
  const slots = probe.active ? await adapter.modelSlots?.() : undefined;
  return {
    version: 1,
    agent: adapter.id,
    installed: detected.installed,
    binary: detected.path,
    state: probe.changedOutsideAiand ? "changed" : probe.active ? "on" : "off",
    model: probe.model,
    ...binaryPin,
    ...(surfaces ? { surfaces } : {}),
    ...(probe.changedOutsideAiand ? { baseUrl: redactUrl(probe.changedOutsideAiand.baseUrl) } : {}),
    ...(slots ? { slots: slots.slots, warnings: slots.warnings } : {}),
    ...(probe.warnings?.length ? { notes: probe.warnings } : {}),
  };
}
