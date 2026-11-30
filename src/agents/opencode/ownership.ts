import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { agentHome, isRoutableBaseUrl } from "../../config.js";
import { notValidJsonError, parseJsonc, readTextIfExists } from "../managed-file.js";

// What marks OpenCode's config as wired by aiand, and the reads that on, off,
// probe and open's model refresh share.

export type OpencodeRecord = {
  model?: string;
  previousModel?: string;
  smallModel?: string; // `small_model` (titles, summaries), written beside `model` and handed back alike.
  previousSmallModel?: string;
  previousMode?: number; // File mode before on locked it to 0600; disable() restores it.
  providerAiand?: unknown;
  // ^ The provider.aiand block (key stripped) as aiand last wrote it.
  refreshing?: { providerAiand?: unknown; model?: string; smallModel?: string };
  // ^ Set by open's model-map refresh while its config write is in flight:
  // what the record named before it. Those values are ours too, so a refresh
  // that stops between its record and config writes is still recognised by
  // the next open and by off.
  permission?: Record<string, unknown>; // The complete permission object written and replaced.
  previousPermission?: Record<string, unknown>;
  created?: boolean;
};

export const OPENCODE_ID = "opencode"; // Adapter id and snapshot-state key.
export const OPENCODE_PROVIDER_ID = "aiand"; // Config provider id and model-ref prefix.
/** Ownership marker for surgical off/logout: provider options allows extras, while strict root/provider schemas reject root keys (one breaks 1.18.15). */
export const OPENCODE_MARKER_KEY = "x-aiand";
export const OPENCODE_MARKER_PATH = [
  "provider",
  OPENCODE_PROVIDER_ID,
  "options",
  OPENCODE_MARKER_KEY,
];
export const OPENCODE_KEY_PATH = ["provider", OPENCODE_PROVIDER_ID, "options", "apiKey"];
export const INVALID_CONFIG_HINT = "Fix it by hand, or delete it and run aiand opencode on again."; // Recovery hint.

export function opencodeConfigPath(): string {
  return join(agentHome(), ".config", "opencode", "opencode.json");
}

export function aiandProviderField(
  parsed: Record<string, unknown>,
  field: "options" | "models",
): Record<string, unknown> | undefined {
  const provider = parsed.provider;
  if (!provider || typeof provider !== "object" || Array.isArray(provider)) return undefined;
  const aiand = (provider as Record<string, unknown>)[OPENCODE_PROVIDER_ID];
  if (!aiand || typeof aiand !== "object" || Array.isArray(aiand)) return undefined;
  const value = (aiand as Record<string, unknown>)[field];
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export const providerOptions = (parsed: Record<string, unknown>) =>
  aiandProviderField(parsed, "options");

export function hasOwnershipMarker(parsed: Record<string, unknown>): boolean {
  return providerOptions(parsed)?.[OPENCODE_MARKER_KEY] === true;
}

/** Active routing needs our marker and a routable URL; foreign names and unusable marked URLs read inactive. */
export function configIsOurs(parsed: Record<string, unknown>): boolean {
  if (!hasOwnershipMarker(parsed)) return false;
  return isRoutableBaseUrl(providerOptions(parsed)?.baseURL);
}

export function withoutApiKey(block: unknown): unknown {
  if (!block || typeof block !== "object" || Array.isArray(block)) return block;
  const clone = structuredClone(block) as Record<string, unknown>;
  const options = clone.options;
  if (options && typeof options === "object" && !Array.isArray(options)) {
    const rest = { ...(options as Record<string, unknown>) };
    delete rest.apiKey;
    clone.options = rest;
  }
  return clone;
}

/** Whether `block` is one aiand recorded writing: the current block or the one a refresh was replacing. */
export function blockIsRecorded(block: unknown, added: OpencodeRecord): boolean {
  const live = withoutApiKey(block);
  return [added.providerAiand, added.refreshing?.providerAiand].some(
    (recorded) => recorded !== undefined && isDeepStrictEqual(live, withoutApiKey(recorded)),
  );
}

/** Whether `value` is the `model` / `small_model` aiand recorded writing, before or during a refresh. */
export function modelIsRecorded(
  value: string,
  added: OpencodeRecord,
  key: "model" | "smallModel",
): boolean {
  return value !== "" && (value === added[key] || value === added.refreshing?.[key]);
}

export async function readOpencodeConfig(): Promise<Record<string, unknown>> {
  const path = opencodeConfigPath();
  const text = await readTextIfExists(path);
  if (!text.trim()) return {};
  try {
    const parsed: unknown = parseJsonc(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch (error) {
    if (error instanceof SyntaxError) throw notValidJsonError(path, INVALID_CONFIG_HINT);
    throw error;
  }
}
