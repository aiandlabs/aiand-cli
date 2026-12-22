import type { Model } from "../../api/models.js";
import { effectiveContextWindow } from "../catalog.js";

// Preferred over the catalog default, which can be the model's most expensive level.
const PREFERRED_EFFORT = "high";

/** `/v1/responses` rejects a level the model does not publish, so one it does is always pinned. */
export function effortFor(model: Model | undefined, current?: unknown): string | undefined {
  const levels = model?.reasoning_efforts ?? [];
  if (levels.length === 0) return undefined;
  if (typeof current === "string" && levels.includes(current)) return current;
  if (levels.includes(PREFERRED_EFFORT)) return PREFERRED_EFFORT;
  const fallback = model?.reasoning_effort_default;
  return fallback && levels.includes(fallback) ? fallback : levels[0];
}

/**
 * Codex compacts at 90% of the model's window, capped by
 * `model_auto_compact_token_limit`. It does not know ai&'s models, so it
 * falls back to a 272K window (or the gateway's). For a model whose catalog
 * publishes an `effective_context_window` below its window, the cap is 90%
 * of the effective context; a cap only ever compacts earlier, so it is safe
 * to keep across a `/model` switch.
 */
export function autoCompactLimit(model: Model | undefined): number | undefined {
  if (model === undefined) return undefined;
  const effective = effectiveContextWindow(model);
  return effective !== undefined && effective < model.context_window
    ? Math.floor(effective * 0.9)
    : undefined;
}
