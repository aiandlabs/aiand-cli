import { isDeepStrictEqual } from "node:util";
import { trimSlash } from "../../config.js";
import { PRIVATE_FILE_MODE } from "../../fsutil.js";
import { asObject, jsoncSet, parseJsonc, readTextIfExists, writeKeyFile } from "../managed-file.js";
import { getAddedState, recordAddedState } from "../snapshot.js";
import { getApiModels, type OpencodeModelEntry } from "./models.js";
import {
  aiandProviderField,
  configIsOurs,
  OPENCODE_ID,
  OPENCODE_PROVIDER_ID,
  type OpencodeRecord,
  opencodeConfigPath,
  providerOptions,
  withoutApiKey,
} from "./ownership.js";

const MODELS_PATH = ["provider", OPENCODE_PROVIDER_ID, "models"];

/** A note for each ai& `model` / `small_model` the served map no longer carries. */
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
 * the models field is replaced, and only while the whole block is still what
 * `on` recorded (a hand-edited block is the user's). Any failure leaves the
 * file as it was: a stale picker must never stop OpenCode from opening.
 *
 * The fetch awaits the network, so the write goes onto the text read before
 * it only if the file still holds exactly that text; anything written in
 * between wins and the next open retries. The record is written before the
 * config and put back if the config write fails, so a failure at either step
 * never leaves the block disagreeing with the record (which would make later
 * refreshes skip it and `off` call it a user edit).
 */
export async function refreshModels(): Promise<string[]> {
  try {
    const path = opencodeConfigPath();
    const raw = await readTextIfExists(path);
    if (!raw.trim()) return [];
    const current = asObject(parseJsonc(raw));
    if (current === undefined || !configIsOurs(current)) return [];
    const block = (current.provider as Record<string, unknown>)[OPENCODE_PROVIDER_ID];
    const added = await getAddedState<OpencodeRecord>(OPENCODE_ID);
    if (!added || added.providerAiand === undefined) return [];
    if (!isDeepStrictEqual(withoutApiKey(block), added.providerAiand)) return [];

    const baseURL = String(providerOptions(current)?.baseURL);
    const models = await getApiModels(trimSlash(baseURL).replace(/\/v1$/, ""), {
      preferCache: true,
    });
    const notes = retiredNotes(current, models);
    if (isDeepStrictEqual(aiandProviderField(current, "models"), models)) return notes;
    if ((await readTextIfExists(path)) !== raw) return notes;

    const text = jsoncSet(raw, MODELS_PATH, models);
    const written = asObject(parseJsonc(text))?.provider as Record<string, unknown>;
    await recordAddedState(OPENCODE_ID, {
      ...added,
      providerAiand: withoutApiKey(written[OPENCODE_PROVIDER_ID]),
    });
    try {
      await writeKeyFile(path, text, { mode: PRIVATE_FILE_MODE, agentId: OPENCODE_ID });
    } catch (error) {
      await recordAddedState(OPENCODE_ID, added);
      throw error;
    }
    return notes;
  } catch {
    return [];
  }
}
