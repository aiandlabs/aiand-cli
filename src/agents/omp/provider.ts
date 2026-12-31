import type { Model } from "../../api/models.js";
import { DEFAULT_BASE_URL, trimSlash } from "../../config.js";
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

/** One local model definition for Oh My Pi's aiand provider. */
export function ompModelEntry(model: Model): Record<string, YamlValue> {
  const input: string[] = ["text"];
  if (model.capabilities.includes("vision")) input.push("image");
  const efforts = model.reasoning_efforts ?? [];
  const defaultLevel = model.reasoning_effort_default;
  const usd = model.currency === "usd";
  const price = (value: string | null): number => (usd ? Number.parseFloat(value ?? "0") : 0);
  return {
    id: model.id,
    name: model.name,
    reasoning: efforts.length > 0,
    ...(efforts.length > 0
      ? {
          thinking: {
            mode: "effort",
            efforts: [...efforts],
            ...(defaultLevel !== null && efforts.includes(defaultLevel) ? { defaultLevel } : {}),
          },
        }
      : {}),
    input,
    contextWindow: model.context_window,
    maxTokens: model.max_output_tokens ?? model.context_window,
    supportsTools: true,
    cost: {
      input: price(model.input_per_1m),
      output: price(model.output_per_1m),
      cacheRead: 0,
      cacheWrite: 0,
    },
  };
}

/**
 * The provider block used by persistent wiring and Launcher overlays. With
 * no local catalog this is the legacy override: route, key, and marker only.
 * Launcher entries keep model resolution on the authenticated catalog rather
 * than Oh My Pi's bundled rows. Descriptions never cross this boundary.
 */
export function buildOmpProviderBlock({
  baseUrl,
  apiKey,
  catalog = [],
}: {
  baseUrl?: string;
  apiKey: string;
  catalog?: readonly Model[];
}): { [key: string]: YamlValue } {
  const override = {
    baseUrl: ompBaseUrl(baseUrl),
    apiKey,
    [OMP_MARKER_KEY]: OMP_MARKER,
  };
  if (catalog.length === 0) return override;
  return {
    ...override,
    api: "openai-completions",
    models: catalog.map(ompModelEntry),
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
