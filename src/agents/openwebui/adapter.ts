import { CliError } from "../../cli/errors.js";
import { DEFAULT_BASE_URL, isRoutableBaseUrl, trimSlash } from "../../config.js";
import { detectBinary } from "../detect.js";
import {
  clearAddedState,
  getAddedState,
  getAddedStateSync,
  recordAddedState,
} from "../snapshot.js";
import type {
  AgentAdapter,
  DetectResult,
  DisableInput,
  DisableResult,
  EnableInput,
  EnableResult,
  OpenTarget,
  ProbeResult,
} from "../types.js";
import {
  ADMIN_KEY_ENV,
  ADMIN_KEY_HINT,
  adminKey,
  DEFAULT_OPENWEBUI_URL,
  displayUrl,
  isDefiniteRejection,
  NOT_A_URL,
  normalizeInstanceUrl,
  type OpenAIConfig,
  readOpenAIConfig,
  requireAdminKey,
  sanitizeSnapshotUrl,
  writeOpenAIConfig,
} from "./api.js";
import {
  aiandConnectionConfig,
  appendConnection,
  findByUrl,
  findOurs,
  hashKey,
  matchesAnyKeyHash,
  removeConnection,
  replaceKey,
  sameUrl,
} from "./connections.js";
import { captureRemoteSnapshot, type OpenWebUISnapshot, restoreRemoteSnapshot } from "./restore.js";

/**
 * Open WebUI is a self-hosted chat web app, usually shared. Its OpenAI
 * connections live in the instance's database, reached through the admin
 * API, so this adapter's managed config is remote: no managed files, and
 * snapshot/restore go through snapshotRemote/restore. See
 * docs/adr/0005-open-webui-support.md.
 */
const OPENWEBUI_ID = "openwebui";

/**
 * What `on` recorded. The connection editor rebuilds each connection's
 * settings from scratch on save, so an in-band marker would not survive:
 * ownership is the recorded base URL plus salted scrypt hashes of the key
 * `on` baked (both old and new hashes stay recorded while a write is in
 * flight). The key itself is never recorded.
 */
const MAX_KEY_HASHES = 16;
const MAX_PREVIOUS_BASE_URLS = 8;

type OpenWebUIRecord = {
  instanceUrl: string;
  baseUrl: string;
  /** Previous base URL(s) kept while a profile-switch write is in flight. */
  previousBaseUrls?: string[];
  keyHashes: string[];
  /** `on` turned ENABLE_OPENAI_API on; `off` hands that back. */
  enabledApi?: boolean;
  /**
   * The connection URLs (never keys, credentials redacted) when `on` turned
   * the API on. `off` turns it back off only while no connection outside this
   * list exists: one the user added since would go dark with it.
   */
  previousUrls?: string[];
  /** Salted scrypt hashes of pre-`on` URLs that were redacted before recording `previousUrls`. */
  previousUrlHashes?: string[];
};

/** The record's fields, or null when there is none or it is not ours to trust. */
function asRecord(value: unknown): OpenWebUIRecord | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const keyHashes = Array.isArray(raw.keyHashes)
    ? raw.keyHashes
        .filter((item): item is string => typeof item === "string")
        .slice(-MAX_KEY_HASHES)
    : [];
  if (
    typeof raw.instanceUrl !== "string" ||
    typeof raw.baseUrl !== "string" ||
    keyHashes.length === 0 ||
    !isRoutableBaseUrl(raw.baseUrl)
  ) {
    return null;
  }
  const previousBaseUrls = Array.isArray(raw.previousBaseUrls)
    ? raw.previousBaseUrls
        .filter((item): item is string => typeof item === "string" && isRoutableBaseUrl(item))
        .slice(-MAX_PREVIOUS_BASE_URLS)
    : [];
  return {
    // A hand-edited record must not point the admin key at plain http.
    instanceUrl: normalizeInstanceUrl(raw.instanceUrl),
    baseUrl: raw.baseUrl,
    ...(previousBaseUrls.length > 0 ? { previousBaseUrls } : {}),
    keyHashes,
    enabledApi: raw.enabledApi === true,
    ...(Array.isArray(raw.previousUrls) && raw.previousUrls.every((url) => typeof url === "string")
      ? { previousUrls: raw.previousUrls as string[] }
      : {}),
    ...(Array.isArray(raw.previousUrlHashes) &&
    raw.previousUrlHashes.every((hash) => typeof hash === "string")
      ? { previousUrlHashes: raw.previousUrlHashes as string[] }
      : {}),
  };
}

function trackedBaseUrls(record: OpenWebUIRecord): string[] {
  const urls = [record.baseUrl];
  for (const previous of record.previousBaseUrls ?? []) {
    if (!urls.some((existing) => sameUrl(existing, previous))) urls.push(previous);
  }
  return urls;
}

function findOursForRecord(config: OpenAIConfig, record: OpenWebUIRecord): number {
  return findOurs(config, trackedBaseUrls(record), record.keyHashes);
}

function appendPendingHash(existing: readonly string[], apiKey: string, newHash: string): string[] {
  if (matchesAnyKeyHash(apiKey, existing)) return existing.slice(-MAX_KEY_HASHES);
  const combined = [...existing, newHash];
  if (combined.length <= MAX_KEY_HASHES) return combined;
  // Keep the first recorded hash (what may still be committed on the server) plus the most recent pending hashes.
  return [combined[0] as string, ...combined.slice(-(MAX_KEY_HASHES - 1))];
}

async function loadRecord(): Promise<OpenWebUIRecord | null> {
  return asRecord(await getAddedState<object>(OPENWEBUI_ID));
}

/** OPENWEBUI_URL, normalized, or undefined when unset. */
function envInstance(): string | undefined {
  const raw = process.env.OPENWEBUI_URL?.trim();
  return raw ? normalizeInstanceUrl(raw) : undefined;
}

/**
 * The instance `on` targets: OPENWEBUI_URL, else the recorded one, else
 * the default. One instance at a time: a different OPENWEBUI_URL while
 * another instance is still wired refuses, so the record never loses
 * track of a live key.
 */
async function targetInstance(): Promise<string> {
  const fromEnv = envInstance();
  const record = await loadRecord();
  if (record && fromEnv && fromEnv !== record.instanceUrl) {
    throw new CliError(`Open WebUI at ${record.instanceUrl} is still wired to ai&.`, {
      hint: `Run \`aiand openwebui off\` first (it unwires ${record.instanceUrl}), then wire ${fromEnv}.`,
    });
  }
  return fromEnv ?? record?.instanceUrl ?? DEFAULT_OPENWEBUI_URL;
}

const gatewayBaseUrl = (baseUrl?: string): string =>
  `${trimSlash(baseUrl ?? "") || DEFAULT_BASE_URL}/v1`;

async function probe(): Promise<ProbeResult> {
  // No record means nothing of ours to look for: no network call at all.
  const record = await loadRecord();
  if (!record) return { active: false, model: null };
  const fromEnv = envInstance();
  if (fromEnv && fromEnv !== record.instanceUrl) {
    throw new CliError(`Open WebUI at ${record.instanceUrl} is still wired to ai&.`, {
      hint: `Run \`aiand openwebui off\` first (it unwires ${record.instanceUrl}), then wire ${fromEnv}.`,
    });
  }
  const key = adminKey();
  if (!key) {
    throw new CliError(`Set ${ADMIN_KEY_ENV} to check Open WebUI at ${record.instanceUrl}.`, {
      hint: ADMIN_KEY_HINT,
    });
  }
  const config = await readOpenAIConfig(record.instanceUrl, key);
  const ours = findOursForRecord(config, record);
  // Routing needs the OpenAI API on and our connection enabled: an admin
  // can switch either off in Admin › Settings › Connections.
  const live =
    ours !== -1 &&
    config.ENABLE_OPENAI_API === true &&
    config.OPENAI_API_CONFIGS[String(ours)]?.enable !== false;
  // Open WebUI picks the model per chat, so there is no model in effect.
  return { active: live, model: null };
}

async function snapshotRemote(): Promise<OpenWebUISnapshot> {
  return captureRemoteSnapshot(await targetInstance());
}

async function enable(input: EnableInput): Promise<EnableResult> {
  const instance = await targetInstance();
  const key = requireAdminKey(`wire Open WebUI at ${instance}`);
  const baseUrl = gatewayBaseUrl(input.baseUrl);
  const record = await loadRecord();
  const current = await readOpenAIConfig(instance, key);

  // Re-`on` while ours is there replaces its key (and URL, after a profile
  // switch) in place: position and the user's settings for it are kept.
  const ours = record ? findOursForRecord(current, record) : -1;
  const foreign = findByUrl(current, baseUrl).filter((index) => index !== ours);
  if (foreign.length > 0) {
    throw new CliError(`Open WebUI at ${instance} already has a connection to ${baseUrl}.`, {
      hint: "That connection already routes to ai&, and aiand did not add it, so aiand leaves it alone. To have aiand manage it instead, remove it in Admin › Settings › Connections, then run `aiand openwebui on` again.",
    });
  }

  let next =
    ours === -1
      ? appendConnection(current, baseUrl, input.apiKey, aiandConnectionConfig())
      : replaceKey(current, ours, input.apiKey, baseUrl);
  if (ours !== -1 && next.OPENAI_API_CONFIGS[String(ours)]?.enable === false) {
    // `on` routes: a connection of ours an admin switched off goes back on.
    next = {
      ...next,
      OPENAI_API_CONFIGS: {
        ...next.OPENAI_API_CONFIGS,
        [String(ours)]: { ...next.OPENAI_API_CONFIGS[String(ours)], enable: true },
      },
    };
  }
  let enabledApi = ours !== -1 && record?.enabledApi === true;
  let previousUrls = enabledApi ? record?.previousUrls : undefined;
  let previousUrlHashes = enabledApi ? record?.previousUrlHashes : undefined;
  if (!next.ENABLE_OPENAI_API) {
    next = { ...next, ENABLE_OPENAI_API: true };
    enabledApi = true;
    // The connections that were there before, never ours: a later one to
    // the same URL is the user's.
    const rawPrevious = current.OPENAI_API_BASE_URLS.filter((_, index) => index !== ours);
    const sanitizedPrevious = rawPrevious.map(sanitizeSnapshotUrl);
    previousUrls = sanitizedPrevious.map((entry) => entry.url);
    const redactedHashes = sanitizedPrevious.flatMap((entry, index) =>
      entry.redacted ? [hashKey((rawPrevious[index] ?? "").trim())] : [],
    );
    previousUrlHashes = redactedHashes.length > 0 ? redactedHashes : undefined;
  }

  // Keep both previous and new hashes (and previous base URLs on a profile
  // switch) while the write is in flight: if a re-`on` fails before applying,
  // `off` still finds the old connection; if the instance commits before the
  // response drops, `off` still finds the new one.
  const newHash = hashKey(input.apiKey);
  const pendingHashes =
    ours !== -1 && record ? appendPendingHash(record.keyHashes, input.apiKey, newHash) : [newHash];
  const previousBaseUrls =
    ours !== -1 && record
      ? trackedBaseUrls(record)
          .filter((url) => !sameUrl(url, baseUrl))
          .slice(-MAX_PREVIOUS_BASE_URLS)
      : [];
  const baseRecord = {
    instanceUrl: instance,
    baseUrl,
    enabledApi,
    ...(previousUrls ? { previousUrls } : {}),
    ...(previousUrlHashes ? { previousUrlHashes } : {}),
  };
  await recordAddedState(OPENWEBUI_ID, {
    ...baseRecord,
    ...(previousBaseUrls.length > 0 ? { previousBaseUrls } : {}),
    keyHashes: pendingHashes,
  } satisfies OpenWebUIRecord);
  let stored: OpenAIConfig;
  try {
    stored = await writeOpenAIConfig(instance, key, next);
  } catch (error) {
    // A 3xx/4xx response proves the instance did not apply the update, so roll
    // back the pre-flight record instead of leaving stale hashes/URLs on disk.
    if (isDefiniteRejection(error)) {
      if (ours !== -1 && record) await recordAddedState(OPENWEBUI_ID, record).catch(() => {});
      else await clearAddedState(OPENWEBUI_ID).catch(() => {});
    }
    throw error;
  }
  if (findOurs(stored, baseUrl, [newHash]) === -1) {
    // The server returned its actual state and did not keep the new entry;
    // reconcile our record to match what is actually live.
    if (ours !== -1 && record && findOursForRecord(stored, record) !== -1) {
      await recordAddedState(OPENWEBUI_ID, record).catch(() => {});
    } else {
      await clearAddedState(OPENWEBUI_ID).catch(() => {});
    }
    throw new CliError(`Open WebUI at ${instance} did not keep the ai& connection.`, {
      hint: "Check Admin › Settings › Connections, then run `aiand openwebui on` again.",
    });
  }
  await recordAddedState(OPENWEBUI_ID, {
    ...baseRecord,
    keyHashes: [newHash],
  } satisfies OpenWebUIRecord);

  return {
    // Informational: Open WebUI picks the model per chat.
    model: input.model,
    filesWritten: [`${instance} (OpenAI connections)`],
    warnings: [
      `Everyone on Open WebUI at ${instance} who can use these models spends this org's ai& credit.`,
      "Open WebUI picks the model per chat: choose an ai& model when you start one.",
    ],
  };
}

async function disable(input?: DisableInput): Promise<DisableResult> {
  const record = await loadRecord();
  if (!record) return { stripped: false };
  const key = adminKey();
  if (!key) {
    const message = `${ADMIN_KEY_ENV} is not set, so the ai& key is still on Open WebUI at ${record.instanceUrl}.`;
    // A silent skip would leave a live key on a shared server, and let
    // uninstall, logout, or sync carry on past it. Only an explicit `--force`
    // (never logout) forgets the record without reaching the instance.
    if (!input?.force || input.loggingOut !== undefined) {
      throw new CliError(message, { hint: ADMIN_KEY_HINT });
    }
    await clearAddedState(OPENWEBUI_ID);
    return {
      stripped: false,
      notes: [
        `${message} aiand forgot it (--force). Remove the ai& connection in Admin › Settings › Connections, and revoke the key in the ai& console.`,
      ],
    };
  }

  let current: OpenAIConfig;
  try {
    current = await readOpenAIConfig(record.instanceUrl, key);
  } catch (error) {
    // --force means the instance is out of reach: forget it, and say what
    // is still there. Without --force (or during logout) the failure stops `off`.
    if (!input?.force || input.loggingOut !== undefined || !(error instanceof CliError))
      throw error;
    await clearAddedState(OPENWEBUI_ID);
    return {
      stripped: false,
      notes: [
        `aiand could not reach Open WebUI at ${record.instanceUrl} (${error.message}), so the ai& key is still there. aiand forgot it (--force). Remove the ai& connection in Admin › Settings › Connections, and revoke the key in the ai& console.`,
      ],
    };
  }
  const ours = findOursForRecord(current, record);
  if (ours === -1) {
    await clearAddedState(OPENWEBUI_ID);
    // Same URL, another key: the user edited our connection, so it is theirs.
    if (trackedBaseUrls(record).some((url) => findByUrl(current, url).length > 0)) {
      return {
        stripped: false,
        notes: ["Left the ai& connection in Open WebUI because you edited it."],
      };
    }
    return { stripped: false };
  }

  let next = removeConnection(current, ours);
  const notes: string[] = [];
  // Hand ENABLE_OPENAI_API back only when `on` flipped it, it is still on,
  // and no connection appeared since: that one would go dark with it.
  if (record.enabledApi && next.ENABLE_OPENAI_API) {
    const before = record.previousUrls ?? [];
    const beforeHashes = record.previousUrlHashes ?? [];
    const added = next.OPENAI_API_BASE_URLS.filter((url) => {
      const sanitized = sanitizeSnapshotUrl(url);
      if (sanitized.redacted) {
        return !matchesAnyKeyHash(url.trim(), beforeHashes);
      }
      return !before.some((old) => old !== NOT_A_URL && sameUrl(old, sanitized.url));
    });
    if (added.length === 0) next = { ...next, ENABLE_OPENAI_API: false };
    else
      notes.push("left the OpenAI API on because connections were added after aiand turned it on");
  }
  let stored: OpenAIConfig;
  try {
    stored = await writeOpenAIConfig(record.instanceUrl, key, next);
  } catch (error) {
    if (!input?.force || input.loggingOut !== undefined || !(error instanceof CliError)) {
      throw error;
    }
    await clearAddedState(OPENWEBUI_ID);
    return {
      stripped: false,
      notes: [
        `aiand could not update Open WebUI at ${record.instanceUrl} (${error.message}), so the ai& key is still there. aiand forgot it (--force). Remove the ai& connection in Admin › Settings › Connections, and revoke the key in the ai& console.`,
      ],
    };
  }
  if (findOursForRecord(stored, record) !== -1) {
    throw new CliError(`Open WebUI at ${record.instanceUrl} did not remove the ai& connection.`, {
      hint: "Remove the ai& connection in Admin › Settings › Connections, or run `aiand openwebui off` again.",
    });
  }
  await clearAddedState(OPENWEBUI_ID);
  return { stripped: true, ...(notes.length > 0 ? { notes } : {}) };
}

async function refreshKey(input: { apiKey: string; previousKey?: string }): Promise<boolean> {
  const record = await loadRecord();
  if (!record) return false;
  const alreadyOurs = matchesAnyKeyHash(input.apiKey, record.keyHashes);
  // A rotation swaps only the key it replaced; the hash answers that without the network.
  if (
    input.previousKey !== undefined &&
    !matchesAnyKeyHash(input.previousKey, record.keyHashes) &&
    !alreadyOurs
  ) {
    return false;
  }
  const key = adminKey();
  if (!key) {
    throw new CliError(
      `Set ${ADMIN_KEY_ENV} and run \`aiand openwebui on\` to refresh the ai& key on Open WebUI at ${record.instanceUrl}.`,
    );
  }
  const current = await readOpenAIConfig(record.instanceUrl, key);
  const ours = findOursForRecord(current, record);
  if (ours === -1) return false;
  const liveBaseUrl = current.OPENAI_API_BASE_URLS[ours] ?? record.baseUrl;
  if (current.OPENAI_API_KEYS[ours] === input.apiKey) return true;
  const fresh = hashKey(input.apiKey);
  const pendingHashes = appendPendingHash(record.keyHashes, input.apiKey, fresh);
  await recordAddedState(OPENWEBUI_ID, {
    ...record,
    keyHashes: pendingHashes,
  } satisfies OpenWebUIRecord);
  let stored: OpenAIConfig;
  try {
    stored = await writeOpenAIConfig(
      record.instanceUrl,
      key,
      replaceKey(current, ours, input.apiKey),
    );
  } catch (error) {
    if (isDefiniteRejection(error)) {
      await recordAddedState(OPENWEBUI_ID, record).catch(() => {});
    }
    throw error;
  }
  if (findOurs(stored, liveBaseUrl, [fresh]) === -1) {
    if (findOursForRecord(stored, record) !== -1) {
      await recordAddedState(OPENWEBUI_ID, record).catch(() => {});
    } else {
      await clearAddedState(OPENWEBUI_ID).catch(() => {});
    }
    throw new CliError(`Open WebUI at ${record.instanceUrl} did not keep the refreshed ai& key.`, {
      hint: "Check Admin › Settings › Connections, then run `aiand openwebui on` again.",
    });
  }
  const { previousBaseUrls: _dropped, ...cleanRecord } = record;
  await recordAddedState(OPENWEBUI_ID, {
    ...cleanRecord,
    baseUrl: liveBaseUrl,
    keyHashes: [fresh],
  } satisfies OpenWebUIRecord);
  return true;
}

async function restore(value: object): Promise<string[]> {
  const record = await loadRecord();
  return restoreRemoteSnapshot(value, (live, instanceUrl) =>
    record && record.instanceUrl === instanceUrl ? findOursForRecord(live, record) : -1,
  );
}

/** The instance a record or the environment names, without the network. */
function knownInstance(): string | undefined {
  const fromEnv = process.env.OPENWEBUI_URL?.trim();
  // `status` prints this: never a username, password or query from the URL.
  if (fromEnv) return displayUrl(fromEnv);
  const recorded = getAddedStateSync<{ instanceUrl?: unknown }>(OPENWEBUI_ID)?.instanceUrl;
  if (typeof recorded === "string") return displayUrl(recorded);
  // An admin key with no URL means the default instance.
  return adminKey() ? DEFAULT_OPENWEBUI_URL : undefined;
}

/**
 * `off` without the admin key cannot reach the instance. It refuses unless
 * --force, which forgets the record and says the key is still there.
 */
async function offGuard({ force }: { force: boolean }): Promise<void> {
  const record = await loadRecord();
  if (!record || adminKey() || force) return;
  throw new CliError(
    `${ADMIN_KEY_ENV} is not set, so aiand cannot remove the ai& key from Open WebUI at ${record.instanceUrl}.`,
    {
      hint: `${ADMIN_KEY_HINT}\nIf you can no longer reach that instance, \`aiand openwebui off --force\` forgets it; then revoke the key in the ai& console.`,
    },
  );
}

/** A capture of another instance is not this one's: `on` takes a fresh one. */
async function remoteSnapshotCovers(snapshot: object): Promise<boolean> {
  const instance = (snapshot as { instanceUrl?: unknown }).instanceUrl;
  return (
    typeof instance === "string" && normalizeInstanceUrl(instance) === (await targetInstance())
  );
}

async function openConfigured(): Promise<OpenTarget> {
  return {
    url: await targetInstance(),
    message: "Open WebUI picks the model per chat: choose an ai& model when you start one.",
  };
}

export const openwebuiAdapter: AgentAdapter = {
  id: OPENWEBUI_ID,
  label: "Open WebUI",
  bin: "open-webui",
  // Open WebUI installs with pip or Docker, never npm: the hint is printed
  // with no offer to run it.
  install: {
    command: "pip install open-webui",
    url: "https://docs.openwebui.com/getting-started/quick-start/",
  },
  // The CLI never runs or manages the server: open wires it and opens the
  // browser.
  configOnly: true,
  helpNotes: `Environment
  OPENWEBUI_URL       the Open WebUI to wire (default ${DEFAULT_OPENWEBUI_URL});
                      https, or http on loopback. \`on\` records it, so later
                      commands reach the same instance without it.
  ${ADMIN_KEY_ENV}   an Open WebUI API key that belongs to an admin. aiand
                      reads it for each command and never stores it.

  \`on\` adds an ai& connection to the instance's OpenAI connections and
  leaves the others as they are. On a shared instance, everyone who can use
  these models spends your org's ai& credit, and Open WebUI keeps chats in
  its own database. Open WebUI is third-party software that ai& does not
  control.`,
  detect(): DetectResult {
    // A named or recorded instance counts as installed: it is usually a
    // Docker container or a server, with no binary on this machine.
    const instance = knownInstance();
    if (instance) return { installed: true, path: instance };
    return detectBinary("open-webui");
  },
  managedFiles(): string[] {
    return [];
  },
  probe,
  bakedBaseUrl: async () => (await loadRecord())?.baseUrl,
  enable,
  disable,
  refreshKey,
  snapshotRemote,
  remoteSnapshotCovers,
  offGuard,
  restore,
  openConfigured,
};
