import { isDeepStrictEqual } from "node:util";
import type { Model } from "../../api/models.js";
import { safeLine } from "../../cli/output.js";
import { PRIVATE_FILE_MODE } from "../../fsutil.js";
import { sanitizeCatalogModels, visionLabel } from "../catalog.js";
import {
  asObject,
  jsoncDelete,
  jsoncSet,
  readTextIfExists,
  writeKeyFile,
} from "../managed-file.js";
import { getAddedState, recordAddedState } from "../snapshot.js";
import type { RefreshModelsInput } from "../types.js";
import { CLAUDE_ID, type ClaudeRecord, wiredSettingsPath } from "./record.js";
import { parseSettings, routedByUs } from "./settings.js";

/**
 * Claude Code's gateway model discovery keeps only ids containing "claude" or
 * "anthropic", so ai&'s models never reach its /model picker on their own;
 * the `modelPicker` setting lists them instead.
 */
const PICKER_KEY = "modelPicker";

type PickerRow = { model: string; label: string; description: string };
export type ModelPicker = { options: PickerRow[]; replaceBuiltInOptions: boolean };

/** Picker labels describe the published window, independently of the startup hint. */
function contextLabel(tokens: number): string {
  if (!Number.isSafeInteger(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) {
    return ` · ${Number((tokens / (tokens % 1000 === 0 ? 1_000_000 : 1_048_576)).toFixed(2))}M context`;
  }
  const k = tokens % 1000 === 0 ? tokens / 1000 : Math.round(tokens / 1024);
  return ` · ${k}K context`;
}

/** Control, format/bidi, line/paragraph separator, private-use, and surrogate characters. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/u;
const UNPRINTABLE_ALL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/gu;

function cleanPickerText(value: string): string {
  return safeLine(value).replace(UNPRINTABLE_ALL, "").trim();
}

export function buildModelPicker(catalog: Model[]): ModelPicker {
  return {
    options: sanitizeCatalogModels(catalog)
      .filter((model) => !UNPRINTABLE.test(model.id))
      .map((model) => {
        const label = cleanPickerText(model.name ?? "") || model.id;
        const description = cleanPickerText(
          `ai&${contextLabel(model.context_window)}${visionLabel(model) === "text-only" ? " · text only" : ""}`,
        );
        return {
          model: model.id,
          label,
          description,
        };
      }),
    // The built-in Opus, Sonnet and Haiku rows would run ai&'s slot models
    // under Anthropic names, so the picker shows only ai&'s own.
    replaceBuiltInOptions: true,
  };
}

export function applyModelPicker(
  text: string,
  current: unknown,
  recorded: unknown,
  picker: ModelPicker,
): { text: string; recorded?: unknown; warning?: string } {
  if (current === undefined || (recorded !== undefined && isDeepStrictEqual(current, recorded))) {
    return { text: jsoncSet(text, [PICKER_KEY], picker), recorded: picker };
  }
  if (recorded !== undefined) {
    return { text, recorded, warning: "Left modelPicker because you edited it." };
  }
  return {
    text,
    warning:
      "Kept your own modelPicker, so /model does not list ai& models; remove it and run aiand claude on again to list them.",
  };
}

export function stripModelPicker(
  text: string,
  current: unknown,
  recorded: unknown,
): { text: string; note?: string } {
  if (recorded === undefined || current === undefined) return { text };
  if (isDeepStrictEqual(current, recorded)) return { text: jsoncDelete(text, [PICKER_KEY]) };
  return { text, note: "left modelPicker because you edited it" };
}

export async function inspectClaudePicker(
  allowedCatalog: readonly Model[],
): Promise<{ disallowedModels: string[]; stale: boolean } | undefined> {
  const path = await wiredSettingsPath();
  let settings: Record<string, unknown>;
  try {
    settings = parseSettings(path, await readTextIfExists(path));
  } catch {
    return undefined;
  }
  const env = asObject(settings.env);
  if (!routedByUs(env)) return undefined;
  const picker = asObject(settings.modelPicker);
  const options = Array.isArray(picker?.options) ? picker.options : [];
  const allowed = new Set(allowedCatalog.map((m) => m.id));
  const disallowedModels: string[] = [];
  for (const row of options) {
    const id = asObject(row)?.model;
    if (typeof id === "string" && !allowed.has(id)) disallowedModels.push(id);
  }
  const desired = buildModelPicker([...allowedCatalog]);
  const stale = disallowedModels.length > 0 || !isDeepStrictEqual(settings.modelPicker, desired);
  return { disallowedModels, stale };
}

export async function refreshClaudePicker(input?: RefreshModelsInput): Promise<string[]> {
  if (!input?.catalog) return [];
  try {
    const path = await wiredSettingsPath();
    const raw = await readTextIfExists(path);
    if (!raw.trim()) return [];
    const settings = parseSettings(path, raw);
    const env = asObject(settings.env);
    if (!routedByUs(env)) return [];
    const prior = await getAddedState<ClaudeRecord>(CLAUDE_ID);
    if (!prior) return [];
    const desired = buildModelPicker(input.catalog);
    if (isDeepStrictEqual(settings.modelPicker, desired)) return [];
    const picker = applyModelPicker(raw, settings.modelPicker, prior.modelPicker, desired);
    if (picker.warning) return [picker.warning];
    await writeKeyFile(path, picker.text, { mode: PRIVATE_FILE_MODE, agentId: CLAUDE_ID });
    await recordAddedState(CLAUDE_ID, { ...prior, modelPicker: picker.recorded });
    return [];
  } catch {
    return [];
  }
}
