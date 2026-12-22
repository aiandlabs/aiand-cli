import type { Model } from "../../api/models.js";
import { DEFAULT_BASE_URL, trimSlash } from "../../config.js";
import { cleanPickerText, isSafeModelId } from "./picker-text.js";

/** Provider name in providers.json and the qualifier in every model selection. */
export const COPILOT_PROVIDER_NAME = "aiand";
/** Model selections the CLI accepts for a BYOK provider are `aiand/<id>`. */
export const COPILOT_SELECTION_PREFIX = `${COPILOT_PROVIDER_NAME}/`;

/** The gateway base URL the provider row speaks to. */
export const copilotBaseUrl = (baseUrl?: string): string =>
  `${trimSlash(baseUrl ?? "") || DEFAULT_BASE_URL}/v1`;

/**
 * The provider row the CLI needs for BYOK: the OpenAI chat-completions
 * dialect over `baseUrl`, authenticating with the literal session key,
 * which (documented) bypasses GitHub sign-in entirely.
 */
export function buildCopilotProvider({
  apiKey,
  baseUrl,
}: {
  apiKey: string;
  baseUrl: string;
}): Record<string, unknown> {
  return {
    name: COPILOT_PROVIDER_NAME,
    type: "openai",
    wireApi: "completions",
    baseUrl,
    apiKey,
  };
}

/** The reasoning levels Copilot CLI recognizes in `reasoning_effort` (1.0.112). */
const COPILOT_REASONING_LEVELS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * One `models[]` row per catalog model. The CLI addresses BYOK models by
 * provider-qualified id, so `id` is what selection strings name (wireModel
 * is what the request body sends); both keep the catalog id verbatim.
 * `maxPromptTokens`/`maxContextWindowTokens` mirror the context window,
 * and no output cap is written.
 *
 * `capabilities.supports` follows the CLI's config reference, checked
 * against Copilot CLI 1.0.112:
 * - `reasoning_effort` lists the levels the model publishes, so the CLI
 *   offers exactly those (its ACP session config shows them as the
 *   reasoning-effort options). The boolean `reasoningEffort: true` this
 *   used to write enables no control at all. Levels the CLI does not
 *   recognize are left out. No level is chosen here: a request without
 *   one runs at the model's engine default.
 * - `vision` marks image input. Without it the CLI treats a BYOK model as
 *   text-only and drops images that tools return.
 */
export function buildCopilotModelEntries(catalog: readonly Model[]): Record<string, unknown>[] {
  if (!Array.isArray(catalog)) return [];
  const seen = new Set<string>();
  const entries: Record<string, unknown>[] = [];
  for (const model of catalog) {
    if (!model || typeof model !== "object" || Array.isArray(model)) continue;
    const rawId = Object.hasOwn(model, "id") ? model.id : undefined;
    if (!isSafeModelId(rawId) || seen.has(rawId)) continue;
    seen.add(rawId);

    const rawEfforts = Object.hasOwn(model, "reasoning_efforts")
      ? model.reasoning_efforts
      : undefined;
    const levels = Array.isArray(rawEfforts)
      ? [
          ...new Set(
            rawEfforts.filter(
              (level): level is string =>
                typeof level === "string" && COPILOT_REASONING_LEVELS.has(level),
            ),
          ),
        ]
      : [];
    const rawCapabilities = Object.hasOwn(model, "capabilities") ? model.capabilities : undefined;
    const vision = Array.isArray(rawCapabilities) && rawCapabilities.includes("vision");
    const supports = {
      ...(levels.length > 0 ? { reasoning_effort: levels } : {}),
      ...(vision ? { vision: true } : {}),
    };

    const rawName = Object.hasOwn(model, "name") ? model.name : undefined;
    const name = (typeof rawName === "string" ? cleanPickerText(rawName) : "") || rawId;

    const rawWindow = Object.hasOwn(model, "context_window") ? model.context_window : undefined;
    const contextWindow =
      typeof rawWindow === "number" && Number.isFinite(rawWindow) && rawWindow > 0
        ? Math.trunc(rawWindow)
        : undefined;

    entries.push({
      id: rawId,
      provider: COPILOT_PROVIDER_NAME,
      wireModel: rawId,
      name,
      ...(contextWindow !== undefined
        ? { maxPromptTokens: contextWindow, maxContextWindowTokens: contextWindow }
        : {}),
      ...(Object.keys(supports).length > 0 ? { capabilities: { supports } } : {}),
    });
  }
  return entries;
}
