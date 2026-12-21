import { activeProfileName, loadCredential, normalizeBaseUrl } from "../../config.js";
import { keyFingerprint } from "../known-keys.js";
import { getAddedState, recordAddedState } from "../snapshot.js";
import { KeyRefreshDeferredError } from "../types.js";
import type { SelectionRecord } from "./app-state.js";
import { execCopilotSql, isCopilotSchemaError, sqlString, vacuumCopilotSql } from "./sqlite.js";

export const COPILOT_APP_ID = "copilot-app";

/**
 * A key rotation the open app blocked: the SHA-256 fingerprint of the stale
 * key the row still holds (never the key), the aiand profile whose current
 * key replaces it, and the wired API origin so neither a different profile
 * nor a different endpoint can finish the swap.
 */
type PendingAppKey = {
  staleSha256: string;
  profile?: string;
  origin?: string;
};

/** Stored ownership record for the Copilot app provider row. */
export type CopilotAppRecord = SelectionRecord & {
  /** The model_providers row id `on` wrote (and reuses on re-on). */
  providerId?: string;
  pendingKey?: PendingAppKey;
};

/** The app provider row plus its settings object, parsed back for the header. */
export type AppProviderRow = {
  id: string;
  name: string;
  settings: Record<string, unknown>;
  apiKey: string | undefined;
};

const originOfBaseUrl = (baseUrl: unknown): string | undefined =>
  typeof baseUrl === "string" && baseUrl
    ? normalizeBaseUrl(baseUrl.replace(/\/v1\/*$/, ""))
    : undefined;

/** Write `apiKey` as the bearer inside the provider row's settings_json. */
async function swapAppKey(dbPath: string, provider: AppProviderRow, apiKey: string): Promise<void> {
  const headers = JSON.parse(String(provider.settings.headersJson ?? "{}")) as Record<
    string,
    unknown
  >;
  headers.Authorization = `Bearer ${apiKey}`;
  const settings = { ...provider.settings, headersJson: JSON.stringify(headers) };
  await execCopilotSql(dbPath, [
    `UPDATE model_providers SET settings_json = ${sqlString(JSON.stringify(settings))} WHERE id = ${sqlString(provider.id)};`,
  ]);
}

async function clearPendingKey(record: CopilotAppRecord): Promise<void> {
  const { pendingKey: _, ...rest } = record;
  await recordAddedState(COPILOT_APP_ID, rest satisfies CopilotAppRecord);
}

/** Swap the provider row's bearer key, or record a deferred rotation if the app is open. */
export async function refreshAppKey(
  input: { apiKey: string; previousKey?: string; profile?: string },
  deps: {
    dbPath: () => string;
    findProvider: (recordedId?: string) => Promise<AppProviderRow | null>;
    isRunning: () => boolean;
  },
): Promise<boolean> {
  const record = await getAddedState<CopilotAppRecord>(COPILOT_APP_ID);
  let provider: AppProviderRow | null;
  try {
    provider = await deps.findProvider(record?.providerId);
  } catch {
    return false;
  }
  if (!provider || provider.apiKey === undefined) return false;
  if (provider.apiKey === input.apiKey) return true;
  const savedPending = record?.pendingKey;
  const matchesPending = savedPending?.staleSha256 === keyFingerprint(provider.apiKey);
  const sameProfile =
    savedPending?.profile === undefined ||
    input.profile === undefined ||
    savedPending.profile === input.profile;
  if (matchesPending && !sameProfile) return false;
  const pending = matchesPending && sameProfile;
  if (input.previousKey !== undefined && provider.apiKey !== input.previousKey && !pending) {
    return false;
  }
  const wiredOrigin = originOfBaseUrl(provider.settings.baseUrl);
  // Guard only once a write is due: the app rewrites data.db on exit
  // and would clobber the swap. Blocked, the rotation is recorded so it
  // is finished later instead of lost.
  if (deps.isRunning()) {
    await recordAddedState(COPILOT_APP_ID, {
      ...record,
      pendingKey: {
        staleSha256: keyFingerprint(provider.apiKey),
        profile: (matchesPending ? savedPending?.profile : undefined) ?? input.profile,
        origin: (matchesPending ? savedPending?.origin : undefined) ?? wiredOrigin,
      },
    } satisfies CopilotAppRecord);
    throw new KeyRefreshDeferredError(
      "The GitHub Copilot app is open, so it keeps your old ai& key for now. Quit the app: the next aiand command you run updates the key (or run `aiand copilot-app on`).",
    );
  }
  const dbPath = deps.dbPath();
  try {
    await swapAppKey(dbPath, provider, input.apiKey);
  } catch (error) {
    if (isCopilotSchemaError(error)) return false;
    throw error;
  }
  if (record?.pendingKey) await clearPendingKey(record);
  // The committed replacement is already durable: a vacuum failure must
  // reject the refresh, not masquerade as an unchanged provider row.
  await vacuumCopilotSql(dbPath);
  return true;
}

/**
 * Finish a key rotation the open app blocked, once it is closed: called
 * after every aiand command. Silent unless a rotation is pending; returns
 * the line to print. Reads the recorded profile's current key and checks
 * the wired origin; a row or endpoint that changed since, or a profile
 * with no key, drops the pending note instead of guessing.
 */
export async function finishPendingKey(deps: {
  dbPath: () => string;
  findProvider: (recordedId?: string) => Promise<AppProviderRow | null>;
  isRunning: () => boolean;
}): Promise<string | undefined> {
  const record = await getAddedState<CopilotAppRecord>(COPILOT_APP_ID);
  const pending = record?.pendingKey;
  if (!record || !pending) return undefined;
  if (deps.isRunning()) return undefined;
  let provider: AppProviderRow | null;
  try {
    provider = await deps.findProvider(record.providerId);
  } catch {
    return undefined;
  }
  if (!provider?.apiKey || keyFingerprint(provider.apiKey) !== pending.staleSha256) {
    await clearPendingKey(record);
    return undefined;
  }
  const wiredOrigin = originOfBaseUrl(provider.settings.baseUrl);
  if (pending.origin !== undefined && wiredOrigin !== pending.origin) {
    await clearPendingKey(record);
    return undefined;
  }
  const profile = pending.profile ?? activeProfileName();
  const credential = await loadCredential(profile).catch(() => null);
  const credOrigin = credential?.bound_to?.api_url
    ? originOfBaseUrl(credential.bound_to.api_url)
    : undefined;
  if (
    !credential?.access_token ||
    credential.access_token === provider.apiKey ||
    (pending.origin !== undefined && credOrigin !== undefined && credOrigin !== pending.origin)
  ) {
    await clearPendingKey(record);
    return undefined;
  }
  const dbPath = deps.dbPath();
  try {
    await swapAppKey(dbPath, provider, credential.access_token);
  } catch (error) {
    if (isCopilotSchemaError(error)) {
      await clearPendingKey(record);
      return undefined;
    }
    throw error;
  }
  await clearPendingKey(record);
  await vacuumCopilotSql(dbPath);
  return "Updated the GitHub Copilot app's ai& key, which a key rotation could not reach while the app was open.";
}
