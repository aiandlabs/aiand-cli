import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { withRefreshLock } from "../../api/refresh-lock.js";
import { CliError } from "../../cli/errors.js";
import { isValidKeyShape } from "../../cli/redact.js";
import {
  assertSafeProfileName,
  isRoutableBaseUrl,
  loadCredential,
  normalizeBaseUrl,
} from "../../config.js";
import { type LoadedPolicy, readManagedPolicy } from "../../policy.js";
import { gitWorkTreeFor } from "../managed-file.js";
import { withAgentConfigLock } from "../pi/lock.js";
import { getAddedState, recordAddedState } from "../snapshot.js";
import { KeyRefreshDeferredError } from "../types.js";
import type { SelectionRecord } from "./app-state.js";
import {
  assertRegularSidecars,
  execCopilotSql,
  isCopilotProviderId,
  isCopilotSchemaError,
  vacuumCopilotSql,
} from "./sqlite.js";

export const COPILOT_APP_ID = "copilot-app";
export const COPILOT_APP_LOCK = { id: COPILOT_APP_ID, label: "GitHub Copilot app" } as const;
const COPILOT_APP_PROVIDER_NAME = "ai&";
const FINISH_LOCK_WAIT_MS = 5_000;
const MAX_KEY_LENGTH = 4096;

const SCRYPT_BYTES = 32;
const SCRYPT_SALT_BYTES = 16;
const HEX_PATTERN = /^[0-9a-f]+$/i;

function isValidPendingKey(key: unknown): key is string {
  return typeof key === "string" && key.length <= MAX_KEY_LENGTH && isValidKeyShape(key);
}

function isValidScryptHash(encoded: unknown): encoded is string {
  if (typeof encoded !== "string" || !encoded) return false;
  const parts = encoded.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, saltHex, hashHex] = parts;
  return Boolean(
    saltHex &&
      hashHex &&
      saltHex.length === SCRYPT_SALT_BYTES * 2 &&
      hashHex.length === SCRYPT_BYTES * 2 &&
      HEX_PATTERN.test(saltHex) &&
      HEX_PATTERN.test(hashHex),
  );
}

function hashStaleKey(key: string): string {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = scryptSync(key, salt, SCRYPT_BYTES);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

function matchesStaleHash(key: string, encoded: unknown): boolean {
  if (!isValidPendingKey(key) || !isValidScryptHash(encoded)) return false;
  const [, saltHex, hashHex] = encoded.split("$");
  const salt = Buffer.from(saltHex!, "hex");
  const expected = Buffer.from(hashHex!, "hex");
  if (salt.length !== SCRYPT_SALT_BYTES || expected.length !== SCRYPT_BYTES) return false;
  const actual = scryptSync(key, salt, SCRYPT_BYTES);
  return timingSafeEqual(actual, expected);
}

/**
 * A key rotation the open app blocked: salted scrypt hashes of the stale key
 * the row still holds and the deferred replacement key (never plaintext keys),
 * the aiand profile whose current key replaces it, the wired API origin, and
 * the canonical database path so neither another profile, endpoint, nor db can
 * finish or hijack the swap.
 */
type PendingAppKey = {
  staleHash: string;
  nextHash?: string;
  providerId?: string;
  profile?: string;
  origin?: string;
  dbPath?: string;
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

function originOfBaseUrl(baseUrl: unknown): string | undefined {
  if (typeof baseUrl !== "string" || !baseUrl || baseUrl !== baseUrl.trim()) return undefined;
  if (!isRoutableBaseUrl(baseUrl)) return undefined;
  try {
    const parsed = new URL(baseUrl);
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return normalizeBaseUrl(baseUrl.replace(/\/v1\/*$/, ""));
}

function isSafeProfile(name: unknown): name is string {
  if (typeof name !== "string" || !name) return false;
  try {
    assertSafeProfileName(name);
    return true;
  } catch {
    return false;
  }
}

function sameFilesystemPath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function ownNonEmptyString(record: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(record, key)) return undefined;
  const value = record[key];
  return typeof value === "string" && value ? value : undefined;
}

function parsePendingAppKey(raw: unknown): PendingAppKey | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const staleHash = ownNonEmptyString(record, "staleHash");
  if (!staleHash) return undefined;
  const nextHash = ownNonEmptyString(record, "nextHash");
  const providerId = ownNonEmptyString(record, "providerId");
  const profile = ownNonEmptyString(record, "profile");
  const origin = ownNonEmptyString(record, "origin");
  const dbPath = ownNonEmptyString(record, "dbPath");
  return {
    staleHash,
    ...(nextHash ? { nextHash } : {}),
    ...(providerId ? { providerId } : {}),
    ...(profile ? { profile } : {}),
    ...(origin ? { origin } : {}),
    ...(dbPath ? { dbPath } : {}),
  };
}

function isOwnedProviderShape(provider: AppProviderRow): boolean {
  return (
    isCopilotProviderId(provider.id) &&
    provider.name === COPILOT_APP_PROVIDER_NAME &&
    provider.settings.authKind === "none" &&
    provider.settings.wireApi === "completions"
  );
}

/**
 * Verify `dbPath` is a regular, single-linked file inside a real directory
 * and outside any git work tree before writing a bearer key or tightening
 * permissions on it. Returns the canonical file path.
 */
async function assertSafeCopilotDbFile(dbPath: string): Promise<string> {
  const resolvedDb = resolve(dbPath);
  const parent = dirname(resolvedDb);
  const expectedParent =
    process.platform === "darwin" && /^\/(?:var|tmp)(?:\/|$)/.test(parent)
      ? `/private${parent}`
      : parent;
  const [database, directory, realParent] = await Promise.all([
    lstat(resolvedDb),
    lstat(parent),
    realpath(parent),
  ]);
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (
    !database.isFile() ||
    database.nlink !== 1 ||
    (uid !== undefined && (database.uid !== uid || directory.uid !== uid)) ||
    !directory.isDirectory() ||
    (!sameFilesystemPath(realParent, parent) && !sameFilesystemPath(realParent, expectedParent))
  ) {
    throw new CliError("The Copilot app's provider database is not a regular file.");
  }
  const realDb = await realpath(resolvedDb);
  const expectedDb = join(realParent, basename(resolvedDb));
  if (!sameFilesystemPath(realDb, expectedDb)) {
    throw new CliError("The Copilot app's provider database is not a regular file.");
  }
  if ((await gitWorkTreeFor(resolvedDb)) !== null || (await gitWorkTreeFor(realDb)) !== null) {
    throw new CliError("The Copilot app's provider database is inside a git work tree.");
  }
  try {
    await assertRegularSidecars(realDb);
  } catch (error) {
    throw new CliError(
      error instanceof Error
        ? error.message
        : "The Copilot app's provider database sidecar is not a regular file.",
    );
  }
  return realDb;
}

type ManagedPolicyStatus = "allow" | "defer-blocked" | "deny";

async function managedPolicyStatus(
  wiredOrigin: string,
  readPolicy: () => Promise<LoadedPolicy> = readManagedPolicy,
): Promise<ManagedPolicyStatus> {
  let policy: LoadedPolicy;
  try {
    policy = await readPolicy();
  } catch {
    // Unreadable or invalid managed policy fails closed.
    return "deny";
  }
  if (
    policy.settings.allowedAgents !== undefined &&
    !policy.settings.allowedAgents.includes(COPILOT_APP_ID)
  ) {
    return "deny";
  }
  if (
    policy.settings.baseUrl !== undefined &&
    originOfBaseUrl(policy.settings.baseUrl) !== wiredOrigin
  ) {
    return "deny";
  }
  if (policy.settings.allowedModels !== undefined) {
    // Managed model allowlists require verified signed-in catalog compliance
    // (see rebakeForBinding), which local post-command finish cannot prove.
    return "defer-blocked";
  }
  return "allow";
}

/** Write `apiKey` as the bearer inside the provider row's settings_json. */
async function swapAppKey(dbPath: string, provider: AppProviderRow, apiKey: string): Promise<void> {
  const parsed: unknown = JSON.parse(String(provider.settings.headersJson ?? "{}"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError(
      "The Copilot app's ai& provider row is corrupt (its settings are not valid JSON).",
    );
  }
  const headers = parsed as Record<string, unknown>;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === "authorization") delete headers[key];
  }
  headers.Authorization = `Bearer ${apiKey}`;
  const settings = { ...provider.settings, headersJson: JSON.stringify(headers) };
  await execCopilotSql(dbPath, [
    {
      sql: "UPDATE model_providers SET settings_json = ? WHERE id = ?;",
      params: [JSON.stringify(settings), provider.id],
    },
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
    readPolicy?: () => Promise<LoadedPolicy>;
  },
): Promise<boolean> {
  if (!isValidPendingKey(input.apiKey)) return false;
  return withAgentConfigLock(COPILOT_APP_LOCK, async () => {
    const record = await getAddedState<CopilotAppRecord>(COPILOT_APP_ID);
    const dbPath = deps.dbPath();
    let realDb: string;
    try {
      realDb = await assertSafeCopilotDbFile(dbPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      if (record === null) return false;
      throw error;
    }
    let provider: AppProviderRow | null;
    try {
      provider = await deps.findProvider(record?.providerId);
    } catch {
      return false;
    }
    if (!provider || !isOwnedProviderShape(provider) || !isValidPendingKey(provider.apiKey)) {
      return false;
    }
    const savedPending = parsePendingAppKey(record?.pendingKey);
    const matchesPending = matchesStaleHash(provider.apiKey, savedPending?.staleHash);
    const pendingProfile = savedPending?.profile;
    if (provider.apiKey === input.apiKey) {
      if (
        record?.pendingKey &&
        (!isCompletePendingAppKey(savedPending) ||
          !matchesPending ||
          input.profile === undefined ||
          input.profile === pendingProfile)
      ) {
        await clearPendingKey(record);
      }
      return true;
    }

    const wiredOrigin = originOfBaseUrl(provider.settings.baseUrl);
    if (wiredOrigin === undefined) return false;
    const policyStatus = await managedPolicyStatus(wiredOrigin, deps.readPolicy);
    if (policyStatus === "deny") return false;

    const sameProfile =
      isSafeProfile(pendingProfile) &&
      isSafeProfile(input.profile) &&
      pendingProfile === input.profile;
    const sameOrigin = savedPending?.origin !== undefined && savedPending.origin === wiredOrigin;
    const sameProvider =
      savedPending?.providerId !== undefined && savedPending.providerId === provider.id;
    if (matchesPending && pendingProfile !== undefined && input.profile !== pendingProfile) {
      return false;
    }
    // A deferred rotation only chains a later rotation's previousKey when the
    // stale key, provider row, profile, origin, canonical db path, and previous
    // deferred key all match — never when any binding is missing, and never for
    // an unrelated previousKey.
    const sameDb =
      savedPending?.dbPath !== undefined && sameFilesystemPath(savedPending.dbPath, realDb);
    const chainsPendingKey =
      matchesPending &&
      sameProfile &&
      sameOrigin &&
      sameProvider &&
      sameDb &&
      input.previousKey !== undefined &&
      matchesStaleHash(input.previousKey, savedPending.nextHash);
    if (
      input.previousKey !== undefined &&
      provider.apiKey !== input.previousKey &&
      !chainsPendingKey
    ) {
      return false;
    }

    // Guard only once a write is due: the app rewrites data.db on exit
    // and would clobber the swap. Blocked, the rotation is recorded so it
    // is finished later instead of lost.
    if (deps.isRunning()) {
      const hasRecordedOwnership =
        record !== null &&
        isCopilotProviderId(record.providerId) &&
        record.providerId === provider.id;
      if (!hasRecordedOwnership || !isSafeProfile(input.profile) || policyStatus !== "allow") {
        throw new CliError(
          "The GitHub Copilot app is open, so it keeps your old ai& key for now. Quit the app and run `aiand copilot-app on`.",
        );
      }
      const reusePending =
        matchesPending && sameProfile && sameOrigin && sameProvider && sameDb
          ? savedPending
          : undefined;
      await recordAddedState(COPILOT_APP_ID, {
        ...record,
        pendingKey: {
          staleHash: reusePending ? reusePending.staleHash : hashStaleKey(provider.apiKey),
          nextHash: hashStaleKey(input.apiKey),
          providerId: provider.id,
          profile: input.profile,
          origin: wiredOrigin,
          dbPath: realDb,
        },
      } satisfies CopilotAppRecord);
      throw new KeyRefreshDeferredError(
        "The GitHub Copilot app is open, so it keeps your old ai& key for now. Quit the app: the next aiand command you run updates the key (or run `aiand copilot-app on`).",
      );
    }
    const currentRealDb = await assertSafeCopilotDbFile(dbPath);
    if (!sameFilesystemPath(currentRealDb, realDb)) {
      throw new CliError("The Copilot app's provider database changed during key refresh.");
    }
    try {
      await swapAppKey(currentRealDb, provider, input.apiKey);
    } catch (error) {
      if (isCopilotSchemaError(error)) return false;
      throw error;
    }
    if (record?.pendingKey) await clearPendingKey(record);
    // The committed replacement is already durable: a vacuum failure must
    // reject the refresh, not masquerade as an unchanged provider row.
    await vacuumCopilotSql(currentRealDb);
    return true;
  });
}

type CompletePendingAppKey = Required<PendingAppKey>;

function isCompletePendingAppKey(
  pending: PendingAppKey | undefined,
): pending is CompletePendingAppKey {
  return Boolean(
    pending &&
      isValidScryptHash(pending.staleHash) &&
      isValidScryptHash(pending.nextHash) &&
      isCopilotProviderId(pending.providerId) &&
      isSafeProfile(pending.profile) &&
      pending.origin !== undefined &&
      originOfBaseUrl(pending.origin) === pending.origin &&
      pending.dbPath,
  );
}

/**
 * Finish a key rotation the open app blocked, once it is closed: called
 * after commands that are not teardown or help. Silent unless a rotation is
 * pending; returns the line to print. Reads the recorded profile's current key
 * under its refresh lock and checks managed policy, database file safety, and
 * the wired origin; a row or endpoint that changed since, or a profile with no
 * key, drops the pending note instead of guessing.
 */
export async function finishPendingKey(deps: {
  dbPath: () => string;
  findProvider: (recordedId?: string) => Promise<AppProviderRow | null>;
  isRunning: () => boolean;
  readPolicy?: () => Promise<LoadedPolicy>;
}): Promise<string | undefined> {
  const record = await getAddedState<CopilotAppRecord>(COPILOT_APP_ID);
  const rawPending = record?.pendingKey;
  if (!record || !rawPending) return undefined;
  const pending = parsePendingAppKey(rawPending);
  if (!isCompletePendingAppKey(pending)) {
    await withAgentConfigLock(
      COPILOT_APP_LOCK,
      async () => {
        const current = await getAddedState<CopilotAppRecord>(COPILOT_APP_ID);
        if (
          current?.pendingKey &&
          !isCompletePendingAppKey(parsePendingAppKey(current.pendingKey))
        ) {
          await clearPendingKey(current);
        }
      },
      FINISH_LOCK_WAIT_MS,
    );
    return undefined;
  }
  const profile = pending.profile;
  if (deps.isRunning()) return undefined;
  const dbPath = deps.dbPath();
  let realDb: string;
  try {
    realDb = await assertSafeCopilotDbFile(dbPath);
  } catch {
    return undefined;
  }
  if (!sameFilesystemPath(realDb, pending.dbPath)) {
    return undefined;
  }
  return withRefreshLock(profile, () =>
    withAgentConfigLock(
      COPILOT_APP_LOCK,
      async () => {
        const latestRecord = await getAddedState<CopilotAppRecord>(COPILOT_APP_ID);
        if (!latestRecord?.pendingKey) return undefined;
        const latestPending = parsePendingAppKey(latestRecord.pendingKey);
        if (!isCompletePendingAppKey(latestPending)) {
          await clearPendingKey(latestRecord);
          return undefined;
        }
        if (latestPending.profile !== profile) return undefined;
        if (
          !isCopilotProviderId(latestRecord.providerId) ||
          latestRecord.providerId !== latestPending.providerId
        ) {
          await clearPendingKey(latestRecord);
          return undefined;
        }
        if (deps.isRunning()) return undefined;
        try {
          const lockedRealDb = await assertSafeCopilotDbFile(dbPath);
          if (!sameFilesystemPath(lockedRealDb, latestPending.dbPath)) {
            return undefined;
          }
        } catch {
          return undefined;
        }
        let provider: AppProviderRow | null;
        try {
          provider = await deps.findProvider(latestRecord.providerId);
        } catch {
          return undefined;
        }
        if (
          !provider ||
          !isOwnedProviderShape(provider) ||
          !isValidPendingKey(provider.apiKey) ||
          provider.id !== latestPending.providerId ||
          !matchesStaleHash(provider.apiKey, latestPending.staleHash)
        ) {
          await clearPendingKey(latestRecord);
          return undefined;
        }
        const wiredOrigin = originOfBaseUrl(provider.settings.baseUrl);
        if (!wiredOrigin || wiredOrigin !== latestPending.origin) {
          await clearPendingKey(latestRecord);
          return undefined;
        }
        if ((await managedPolicyStatus(wiredOrigin, deps.readPolicy)) !== "allow") {
          return undefined;
        }
        let credential: Awaited<ReturnType<typeof loadCredential>>;
        try {
          credential = await loadCredential(profile);
        } catch {
          return undefined;
        }
        const credOrigin = originOfBaseUrl(credential?.bound_to?.api_url);
        if (
          !credential?.access_token ||
          !isValidPendingKey(credential.access_token) ||
          credential.access_token === provider.apiKey ||
          !matchesStaleHash(credential.access_token, latestPending.nextHash) ||
          !credOrigin ||
          credOrigin !== latestPending.origin
        ) {
          await clearPendingKey(latestRecord);
          return undefined;
        }
        if (deps.isRunning()) return undefined;
        let currentRealDb: string;
        try {
          currentRealDb = await assertSafeCopilotDbFile(dbPath);
          if (!sameFilesystemPath(currentRealDb, latestPending.dbPath)) {
            return undefined;
          }
          await swapAppKey(currentRealDb, provider, credential.access_token);
        } catch (error) {
          if (isCopilotSchemaError(error)) {
            await clearPendingKey(latestRecord);
            return undefined;
          }
          throw error;
        }
        await clearPendingKey(latestRecord);
        await vacuumCopilotSql(currentRealDb);
        return "Updated the GitHub Copilot app's ai& key, which a key rotation could not reach while the app was open.";
      },
      FINISH_LOCK_WAIT_MS,
    ),
  );
}
