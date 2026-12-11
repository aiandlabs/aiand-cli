import type { Model } from "../api/models.js";
import type { LoadedPolicy } from "../policy.js";
import { resolveDefault } from "./catalog.js";
import { AGENTS } from "./registry.js";
import { agentOn, catalogAllowedByPolicy } from "./setup.js";
import type { AgentAdapter } from "./types.js";

export type DriftReason = "managed_policy" | "org_policy" | "retired";

type BlockedSlot = {
  slot: string;
  label: string;
  model: string;
  reason: DriftReason;
};

type ComplianceState = "verified" | "drifted" | "unchecked";

export type AgentCompliance = {
  agent: string;
  state: ComplianceState;
  primaryModel: string | null;
  primaryAllowed: boolean;
  blockedSlots: BlockedSlot[];
  stalePicker: boolean;
  prunedPickerModels: string[];
  reason?: DriftReason;
  policySource?: string;
};

export type ComplianceContext = {
  /** Signed-in org tool-calling models (before managed policy filter). */
  servedCatalog: Model[];
  /** Effective allowed tool-calling models: servedCatalog ∩ managed policy allowedModels. */
  allowedCatalog: Model[];
  policy: LoadedPolicy;
  /** True when the gateway signalled X-Aiand-Model-Policy: restricted. */
  policyRestricted: boolean;
};

export function buildComplianceContext(
  servedCatalog: Model[],
  policy: LoadedPolicy,
  policyRestricted: boolean,
): ComplianceContext {
  return {
    servedCatalog,
    allowedCatalog: catalogAllowedByPolicy(servedCatalog, policy),
    policy,
    policyRestricted,
  };
}

function classifyDisallowed(
  model: string,
  ctx: ComplianceContext,
): { reason: DriftReason; policySource?: string } {
  const managed = ctx.policy.settings.allowedModels;
  if (managed !== undefined && !managed.includes(model)) {
    return {
      reason: "managed_policy",
      policySource: ctx.policy.sources.allowedModels ?? "managed policy",
    };
  }
  if (ctx.policyRestricted) {
    return { reason: "org_policy", policySource: "org model policy (Settings → Models)" };
  }
  return { reason: "retired" };
}

function dominantReason(reasons: DriftReason[]): DriftReason | undefined {
  if (reasons.includes("managed_policy")) return "managed_policy";
  if (reasons.includes("org_policy")) return "org_policy";
  if (reasons.includes("retired")) return "retired";
  return undefined;
}

/**
 * Inspect one wired persistent agent against the signed-in org catalog and
 * managed policy. Returns undefined for unwired, launcher-only, or unreadable
 * configs.
 */
export async function inspectAgentCompliance(
  adapter: AgentAdapter,
  ctx: ComplianceContext,
): Promise<AgentCompliance | undefined> {
  if (adapter.launcherOnly) return undefined;
  let probe: Awaited<ReturnType<AgentAdapter["probe"]>>;
  try {
    probe = await adapter.probe();
  } catch {
    return undefined;
  }
  if (!probe.active || probe.statusError) return undefined;

  const allowedIds = new Set(ctx.allowedCatalog.map((m) => m.id));
  const primaryModel = probe.model;
  const blockedSlots: BlockedSlot[] = [];
  const seenKeys = new Set<string>();
  const sources = new Set<string>();

  const checkModel = (slot: string, label: string, model: string | null) => {
    if (!model || model === "native") return;
    if (seenKeys.has(slot)) return;
    seenKeys.add(slot);
    if (allowedIds.has(model)) return;
    const { reason, policySource } = classifyDisallowed(model, ctx);
    blockedSlots.push({ slot, label, model, reason });
    if (policySource) sources.add(policySource);
  };

  const slotData = await adapter.modelSlots?.().catch(() => undefined);
  if (slotData && slotData.slots.length > 0) {
    for (const entry of slotData.slots) {
      checkModel(entry.key, entry.label, entry.model);
    }
  } else if (primaryModel && primaryModel !== "native" && !allowedIds.has(primaryModel)) {
    checkModel("model", "primary", primaryModel);
  }

  const picker = await adapter.inspectPicker?.(ctx.allowedCatalog).catch(() => undefined);
  const prunedPickerModels = picker?.disallowedModels ?? [];
  const stalePicker = picker?.stale ?? false;
  for (const id of prunedPickerModels) {
    const { policySource } = classifyDisallowed(id, ctx);
    if (policySource) sources.add(policySource);
  }

  const primaryAllowed =
    primaryModel !== null && primaryModel !== "native" && allowedIds.has(primaryModel);
  const drifted = blockedSlots.length > 0 || stalePicker;
  const allReasons = [
    ...blockedSlots.map((s) => s.reason),
    ...prunedPickerModels.map((id) => classifyDisallowed(id, ctx).reason),
  ];
  const reason = dominantReason(allReasons);
  const policySource = sources.size > 0 ? [...sources].join(", ") : undefined;

  return {
    agent: adapter.id,
    state: drifted ? "drifted" : "verified",
    primaryModel,
    primaryAllowed,
    blockedSlots,
    stalePicker,
    prunedPickerModels,
    ...(reason ? { reason } : {}),
    ...(policySource ? { policySource } : {}),
  };
}

export async function inspectAllCompliance(
  ctx: ComplianceContext,
  adapters: readonly AgentAdapter[] = AGENTS,
): Promise<Map<string, AgentCompliance>> {
  const results = new Map<string, AgentCompliance>();
  const entries = await Promise.all(
    adapters.map(
      async (adapter) => [adapter.id, await inspectAgentCompliance(adapter, ctx)] as const,
    ),
  );
  for (const [id, compliance] of entries) {
    if (compliance) results.set(id, compliance);
  }
  return results;
}

/** Pick the safest recommended model from allowedCatalog for a drifted agent. */
export function recommendedModel(
  compliance: AgentCompliance,
  allowedCatalog: readonly Model[],
  profileModel?: string,
): string | undefined {
  if (allowedCatalog.length === 0) return undefined;
  if (compliance.primaryAllowed && compliance.primaryModel) return compliance.primaryModel;
  return resolveDefault(allowedCatalog, profileModel);
}

/** Prune disallowed/retired entries from an adapter's baked picker without changing active slots. */
export async function pruneAgentPicker(
  adapter: AgentAdapter,
  allowedCatalog: Model[],
): Promise<string[]> {
  if (!adapter.refreshModels) return [];
  return adapter.refreshModels({ catalog: allowedCatalog });
}

/** Reconcile an agent whose active slots or primary model drifted by re-wiring onto `targetModel`. */
export async function reconcileAgent(
  adapter: AgentAdapter,
  options: {
    targetModel: string;
    profile?: string;
    force?: boolean;
    readPolicy?: () => Promise<LoadedPolicy>;
  },
): Promise<{ model: string; warnings: string[] }> {
  const res = await agentOn(
    adapter,
    {
      model: options.targetModel,
      profile: options.profile,
      force: options.force,
    },
    options.readPolicy,
  );
  return { model: res.model, warnings: res.warnings };
}
