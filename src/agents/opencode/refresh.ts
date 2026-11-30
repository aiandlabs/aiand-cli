import { isDeepStrictEqual } from "node:util";
import { trimSlash } from "../../config.js";
import { PRIVATE_FILE_MODE } from "../../fsutil.js";
import { resolveDefault } from "../catalog.js";
import { asObject, jsoncSet, parseJsonc, readTextIfExists, writeKeyFile } from "../managed-file.js";
import { getAddedState, recordAddedState } from "../snapshot.js";
import { getApiModels } from "./models.js";
import {
  aiandProviderField,
  blockIsRecorded,
  configIsOurs,
  modelIsRecorded,
  OPENCODE_ID,
  OPENCODE_PROVIDER_ID,
  type OpencodeRecord,
  opencodeConfigPath,
  providerOptions,
  withoutApiKey,
} from "./ownership.js";

const MODELS_PATH = ["provider", OPENCODE_PROVIDER_ID, "models"];
const MODEL_SLOTS = [
  ["model", "model"],
  ["small_model", "smallModel"],
] as const;

/** How long an open waits on the gateway's model map before opening without it. */
const REFRESH_TIMEOUT_MS = 3_000;

/**
 * Bring a routed config's `provider.aiand.models` up to the gateway's current
 * map, so ids retired since `on` leave the picker and new ones appear. Only
 * while the whole block is one aiand recorded writing (a hand-edited block is
 * the user's). An ai& `model` / `small_model` the map no longer serves moves
 * to the current default when aiand wrote it, and is only named in a note
 * when it is the user's own: OpenCode opens on a retired default and fails
 * at the first request. Any failure leaves the file as it was, and the fetch
 * gives up after REFRESH_TIMEOUT_MS: a stale picker must never stop or stall
 * an open.
 *
 * The fetch awaits the network, so the write goes onto the text read before
 * it only if the file still holds exactly that text; anything written in
 * between wins and the next open retries. The record names the new values
 * and keeps the old ones under `refreshing` until the config write lands, so
 * a refresh that fails or is killed at any step leaves values the record
 * still owns: the next open finishes it (or just clears `refreshing` when the
 * config already landed) and `off` still strips it.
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
    if (!blockIsRecorded(block, added)) return [];

    const baseURL = String(providerOptions(current)?.baseURL);
    const models = await getApiModels(trimSlash(baseURL).replace(/\/v1$/, ""), {
      preferCache: true,
      timeoutMs: REFRESH_TIMEOUT_MS,
    });

    let text = raw;
    if (!isDeepStrictEqual(aiandProviderField(current, "models"), models)) {
      text = jsoncSet(text, MODELS_PATH, models);
    }
    const next: OpencodeRecord = { ...added };
    delete next.refreshing;
    const prefix = `${OPENCODE_PROVIDER_ID}/`;
    const notes: string[] = [];
    for (const [key, slot] of MODEL_SLOTS) {
      const ref = current[key];
      if (typeof ref !== "string" || !ref.startsWith(prefix)) continue;
      if (Object.hasOwn(models, ref.slice(prefix.length))) continue;
      if (modelIsRecorded(ref, added, slot)) {
        const replacement = `${prefix}${resolveDefault(Object.keys(models).map((id) => ({ id })))}`;
        text = jsoncSet(text, [key], replacement);
        next[slot] = replacement;
        notes.push(
          `OpenCode's ${key} ${ref} is no longer served by ai&; switched to ${replacement}.`,
        );
      } else {
        notes.push(
          `OpenCode's ${key} ${ref} is no longer served by ai&. Switch with aiand opencode on --model <id>.`,
        );
      }
    }

    if (text === raw) {
      if (added.refreshing) await recordAddedState(OPENCODE_ID, next);
      return notes;
    }
    if ((await readTextIfExists(path)) !== raw) return [];

    const written = asObject(parseJsonc(text))?.provider as Record<string, unknown>;
    next.providerAiand = withoutApiKey(written[OPENCODE_PROVIDER_ID]);
    await recordAddedState(OPENCODE_ID, {
      ...next,
      refreshing: {
        providerAiand: withoutApiKey(block),
        model: added.refreshing?.model ?? added.model,
        smallModel: added.refreshing?.smallModel ?? added.smallModel,
      },
    });
    await writeKeyFile(path, text, { mode: PRIVATE_FILE_MODE, agentId: OPENCODE_ID });
    await recordAddedState(OPENCODE_ID, next);
    return notes;
  } catch {
    return [];
  }
}
