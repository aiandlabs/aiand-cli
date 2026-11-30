import { isDeepStrictEqual } from "node:util";
import { trimSlash } from "../../config.js";
import { PRIVATE_FILE_MODE } from "../../fsutil.js";
import { asObject, jsoncSet, parseJsonc, readTextIfExists, writeKeyFile } from "../managed-file.js";
import { getAddedState, recordAddedState } from "../snapshot.js";
import { getApiModels } from "./models.js";
import {
  aiandProviderField,
  configIsOurs,
  OPENCODE_ID,
  OPENCODE_PROVIDER_ID,
  type OpencodeRecord,
  opencodeConfigPath,
  providerOptions,
  readOpencodeConfig,
  withoutApiKey,
} from "./ownership.js";

/**
 * Bring a routed config's `provider.aiand.models` up to the gateway's current
 * map, so ids retired since `on` leave the picker and new ones appear. Only
 * the models field is replaced, and only while the whole block is still what
 * `on` recorded (a hand-edited block is the user's). Any failure leaves the
 * file as it was: a stale picker must never stop OpenCode from opening.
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
    if (added?.providerAiand === undefined) return [];
    if (!isDeepStrictEqual(withoutApiKey(block), added.providerAiand)) return [];

    const baseURL = String(providerOptions(current)?.baseURL);
    const models = await getApiModels(trimSlash(baseURL).replace(/\/v1$/, ""), {
      preferCache: true,
    });
    if (isDeepStrictEqual(aiandProviderField(current, "models"), models)) return [];

    await writeKeyFile(path, jsoncSet(raw, ["provider", OPENCODE_PROVIDER_ID, "models"], models), {
      mode: PRIVATE_FILE_MODE,
      agentId: OPENCODE_ID,
    });
    const next = (await readOpencodeConfig()).provider as Record<string, unknown>;
    await recordAddedState(OPENCODE_ID, {
      ...added,
      providerAiand: withoutApiKey(next[OPENCODE_PROVIDER_ID]),
    });

    const prefix = `${OPENCODE_PROVIDER_ID}/`;
    const notes: string[] = [];
    for (const key of ["model", "small_model"] as const) {
      const ref = current[key];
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
  } catch {
    return [];
  }
}
