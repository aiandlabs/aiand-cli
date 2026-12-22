import type { Model } from "../../api/models.js";
import { DEFAULT_BASE_URL, trimSlash } from "../../config.js";
import { effectiveContextWindow } from "../catalog.js";
import { asObject } from "../managed-file.js";
import type { YamlValue } from "./yaml.js";
import { readYamlMapping, yamlSet } from "./yaml.js";

/** The provider id in models.yml; omp already bundles an `aiand` provider. */
export const OMP_PROVIDER_ID = "aiand";

/**
 * Ownership marker stamped inside the models.yml provider block. omp has no
 * auth.json (credentials live in agent.db or the provider block), and its
 * provider schema tolerates unknown keys — the block is the right carrier.
 */
export const OMP_MARKER_KEY = "managedBy";
export const OMP_MARKER = "aiand";

/** The gateway base URL omp's provider block speaks to. */
export const ompBaseUrl = (baseUrl?: string): string =>
  `${trimSlash(baseUrl ?? "") || DEFAULT_BASE_URL}/v1`;

/**
 * The one builder for the override-only aiand provider block omp reads:
 * baseUrl + apiKey + marker. omp reads effort levels from the catalog
 * bundled in its binary. Those aiand rows are low, medium, and high,
 * with default medium, and they lag the live catalog. The override
 * redirects route and key, and holds back the context of a model whose
 * catalog entry publishes a lower `effective_context_window`.
 *
 * omp takes each model's window from `/v1/models` and compacts at it minus
 * max(15%, 16,384). `modelOverrides.<id>.contextWindow`, applied after
 * discovery, sets the effective context instead, so such a model compacts
 * before it.
 */
export function buildOmpProviderBlock({
  baseUrl,
  apiKey,
  catalog = [],
}: {
  baseUrl?: string;
  apiKey: string;
  catalog?: readonly Model[];
}): {
  [key: string]: YamlValue;
} {
  const overrides: { [id: string]: YamlValue } = {};
  for (const model of catalog) {
    if (Object.hasOwn(Object.prototype, model.id)) continue;
    const effective = effectiveContextWindow(model);
    if (effective !== undefined && effective < model.context_window) {
      overrides[model.id] = { contextWindow: effective };
    }
  }
  return {
    baseUrl: ompBaseUrl(baseUrl),
    apiKey,
    ...(Object.keys(overrides).length > 0 ? { modelOverrides: overrides } : {}),
    [OMP_MARKER_KEY]: OMP_MARKER,
  };
}

/**
 * Who owns the `aiand` provider block in a models.yml text. `unknown`
 * covers everything `off` must refuse: a missing block, a foreign one,
 * and a file that does not parse at all — the caller reports untouched
 * and a mid-edit file never throws.
 */
export type OmpProviderOwnership =
  | { kind: "ours"; block: Record<string, unknown> }
  | { kind: "unknown" };

export function readOmpProviderBlock(raw: string): OmpProviderOwnership {
  let models: unknown;
  try {
    models = raw.trim() ? readYamlMapping(raw) : {};
  } catch {
    return { kind: "unknown" };
  }
  const block = asObject((models as Record<string, unknown>).providers);
  const provider = block === undefined ? undefined : asObject(block[OMP_PROVIDER_ID]);
  if (provider?.[OMP_MARKER_KEY] !== OMP_MARKER) return { kind: "unknown" };
  return { kind: "ours", block: provider };
}

export function editOmpProviderBlock(raw: string, key: string, value: string): string {
  return yamlSet(raw, ["providers", OMP_PROVIDER_ID, key], value);
}
