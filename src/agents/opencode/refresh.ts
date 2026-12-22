import { isDeepStrictEqual } from "node:util";
import type { Model } from "../../api/models.js";
import { trimSlash } from "../../config.js";
import { PRIVATE_FILE_MODE } from "../../fsutil.js";
import { asObject, jsoncSet, parseJsonc, readTextIfExists, writeKeyFile } from "../managed-file.js";
import { getAddedState, recordAddedState } from "../snapshot.js";
import type { RefreshModelsInput } from "../types.js";
import {
  getApiModels,
  modelsFromCatalog,
  type OpencodeModelEntry,
  withEffectiveLimits,
} from "./models.js";
import {
  aiandProviderField,
  blockIsRecorded,
  configIsOurs,
  OPENCODE_ID,
  OPENCODE_PROVIDER_ID,
  type OpencodeRecord,
  opencodeConfigPath,
  providerOptions,
  withoutApiKey,
} from "./ownership.js";

const MODELS_PATH = ["provider", OPENCODE_PROVIDER_ID, "models"];

/** How long an open waits on the gateway's model map before opening without it. */
const REFRESH_TIMEOUT_MS = 3_000;

/**
 * A note for each ai& `model` / `small_model` the served map no longer
 * carries. The refresh never changes them: the served map is public, and the
 * signed-in org may not be allowed the model a guess would pick.
 */
function retiredNotes(
  config: Record<string, unknown>,
  models: Record<string, OpencodeModelEntry>,
): string[] {
  const prefix = `${OPENCODE_PROVIDER_ID}/`;
  const notes: string[] = [];
  for (const key of ["model", "small_model"] as const) {
    const ref = config[key];
    if (
      typeof ref === "string" &&
      ref.startsWith(prefix) &&
      !ref.includes("{") && // `{env:}` / `{file:}` refs resolve inside OpenCode; never read them here.
      !Object.hasOwn(models, ref.slice(prefix.length))
    ) {
      notes.push(
        `OpenCode's ${key} ${ref} is no longer served by ai&. Switch with aiand opencode on --model <id>.`,
      );
    }
  }
  return notes;
}

/**
 * Bring a routed config's `provider.aiand.models` up to the gateway's current
 * map, so ids retired since `on` leave the picker and new ones appear. Only
 * the models field is replaced, and only while the whole block is one aiand
 * recorded writing (a hand-edited block is the user's). Any failure leaves the
 * file as it was, and the fetch gives up after REFRESH_TIMEOUT_MS: a stale
 * picker must never stop or stall an open.
 *
 * The fetch awaits the network, so the write goes onto the text read before
 * it only if the file still holds exactly that text, checked again just
 * before the config is replaced; anything written in between wins and the
 * next open retries. The record names the new block and keeps the old one as
 * `refreshing.providerAiand` until the config write lands, so a refresh that
 * fails or is killed at any step leaves a block the record still owns. The
 * next open records whichever block is on disk and clears `refreshing`, and
 * `off` strips either.
 */
function filterToCatalog(
  apiModels: Record<string, OpencodeModelEntry>,
  catalog: readonly Model[],
): Record<string, OpencodeModelEntry> {
  const allowed = new Set(catalog.map((m) => m.id));
  const filtered: Record<string, OpencodeModelEntry> = Object.fromEntries(
    Object.entries(apiModels).filter(([id]) => allowed.has(id)),
  );
  if (Object.keys(filtered).length === 0 && catalog.length > 0) {
    return modelsFromCatalog([...catalog]);
  }
  return filtered;
}

export async function refreshModels(input?: RefreshModelsInput): Promise<string[]> {
  try {
    const path = opencodeConfigPath();
    const raw = await readTextIfExists(path);
    if (!raw.trim()) return [];
    const current = asObject(parseJsonc(raw));
    if (current === undefined || !configIsOurs(current)) return [];
    const block = (current.provider as Record<string, unknown>)[OPENCODE_PROVIDER_ID];
    const added = await getAddedState<OpencodeRecord>(OPENCODE_ID);
    if (!added || added.providerAiand === undefined) return [];
    if (!blockIsRecorded(block, added)) return [];

    const baseURL = String(providerOptions(current)?.baseURL);
    const rawModels = await getApiModels(trimSlash(baseURL).replace(/\/v1$/, ""), {
      preferCache: true,
      timeoutMs: REFRESH_TIMEOUT_MS,
    }).catch(() => ({}) as Record<string, OpencodeModelEntry>);
    const models = input?.catalog
      ? withEffectiveLimits(filterToCatalog(rawModels, input.catalog), input.catalog)
      : withEffectiveLimits(rawModels);
    if (!input?.catalog && Object.keys(models).length === 0) return [];
    const notes = retiredNotes(current, models);
    const next: OpencodeRecord = { ...added };
    delete next.refreshing;

    if (isDeepStrictEqual(aiandProviderField(current, "models"), models)) {
      // Nothing to write. A leftover `refreshing` is settled to the block on disk,
      // whether the interrupted write landed or not.
      if (added.refreshing) {
        await recordAddedState(OPENCODE_ID, { ...next, providerAiand: withoutApiKey(block) });
      }
      return notes;
    }
    if ((await readTextIfExists(path)) !== raw) return [];

    const text = jsoncSet(raw, MODELS_PATH, models);
    const written = asObject(parseJsonc(text))?.provider as Record<string, unknown>;
    next.providerAiand = withoutApiKey(written[OPENCODE_PROVIDER_ID]);
    await recordAddedState(OPENCODE_ID, {
      ...next,
      refreshing: { providerAiand: withoutApiKey(block) },
    });
    if ((await readTextIfExists(path)) !== raw) return [];
    await writeKeyFile(path, text, { mode: PRIVATE_FILE_MODE, agentId: OPENCODE_ID });
    // The new map is live: its notes hold even if clearing `refreshing` fails (the next open settles it).
    await recordAddedState(OPENCODE_ID, next).catch(() => undefined);
    return notes;
  } catch {
    return [];
  }
}

export async function opencodeModelSlots(): Promise<
  { slots: { key: string; label: string; model: string | null }[]; warnings: string[] } | undefined
> {
  const path = opencodeConfigPath();
  let parsed: Record<string, unknown>;
  try {
    parsed = asObject(parseJsonc(await readTextIfExists(path))) ?? {};
  } catch {
    return undefined;
  }
  if (!configIsOurs(parsed)) return undefined;
  const prefix = `${OPENCODE_PROVIDER_ID}/`;
  const strip = (value: unknown): string | null =>
    typeof value === "string" && value.startsWith(prefix) && !value.includes("{")
      ? value.slice(prefix.length)
      : null;
  const primary = strip(parsed.model);
  const small = strip(parsed.small_model);
  const slots = [
    { key: "model", label: "model", model: primary },
    ...(small !== null ? [{ key: "small_model", label: "small_model", model: small }] : []),
  ];
  const warnings =
    primary && small && small !== primary
      ? [`OpenCode small_model is ${small}, not ${primary}.`]
      : [];
  return { slots, warnings };
}

export async function inspectOpencodePicker(
  allowedCatalog: readonly Model[],
): Promise<{ disallowedModels: string[]; stale: boolean } | undefined> {
  const path = opencodeConfigPath();
  let parsed: Record<string, unknown>;
  try {
    parsed = asObject(parseJsonc(await readTextIfExists(path))) ?? {};
  } catch {
    return undefined;
  }
  if (!configIsOurs(parsed)) return undefined;
  const models = asObject(aiandProviderField(parsed, "models")) ?? {};
  const allowed = new Set(allowedCatalog.map((m) => m.id));
  const currentIds = Object.keys(models);
  const disallowedModels = currentIds.filter((id) => !allowed.has(id));
  const missingAllowed = allowedCatalog.some((m) => !Object.hasOwn(models, m.id));
  return {
    disallowedModels,
    stale: disallowedModels.length > 0 || missingAllowed,
  };
}
