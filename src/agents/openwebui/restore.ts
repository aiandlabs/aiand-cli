import { isDeepStrictEqual } from "node:util";
import { CliError } from "../../cli/errors.js";
import { normalizeBaseUrl } from "../../config.js";
import {
  type ConnectionConfig,
  displayUrl,
  NOT_A_URL,
  normalizeInstanceUrl,
  type OpenAIConfig,
  REDACTED_SEGMENT,
  readOpenAIConfig,
  requireAdminKey,
  sanitizeSnapshotUrl,
  writeOpenAIConfig,
} from "./api.js";
import {
  hashKey,
  matchesAnyKeyHash,
  mergeSecrets,
  sameUrl,
  withoutSecrets,
} from "./connections.js";

/** The pre-`on` capture: every key literal and URL credential left out. */
export type OpenWebUISnapshot = {
  instanceUrl: string;
  enable: boolean;
  urls: string[];
  /** Salted scrypt hashes of raw URLs redacted before saving, so restore matches them without writing credentials to disk. */
  urlHashes?: (string | null)[];
  /** Which connections had a key, so restore warns only about a lost one. */
  keyed: boolean[];
  /** Salted scrypt hashes of non-empty pre-`on` keys so duplicate URLs match without swapping keys. */
  keyHashes?: (string | null)[];
  configs: Record<string, ConnectionConfig>;
};

function isDenseStringArray(value: unknown[]): value is string[] {
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i) || typeof value[i] !== "string") return false;
  }
  return true;
}

function asNullableStringArray(value: unknown): (string | null)[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return Array.from({ length: value.length }, (_, i) =>
    Object.hasOwn(value, i) && typeof value[i] === "string" ? (value[i] as string) : null,
  );
}

function isRestorableSnapshotUrl(url: string): boolean {
  return url !== NOT_A_URL && !url.includes(REDACTED_SEGMENT);
}

export async function captureRemoteSnapshot(instance: string): Promise<OpenWebUISnapshot> {
  const key = requireAdminKey(`wire Open WebUI at ${instance}`);
  const config = await readOpenAIConfig(instance, key);
  const configs: Record<string, ConnectionConfig> = {};
  for (const [index, settings] of Object.entries(config.OPENAI_API_CONFIGS)) {
    if (!/^\d+$/.test(index)) continue;
    configs[index] = withoutSecrets(settings);
  }
  const sanitizedUrls = config.OPENAI_API_BASE_URLS.map(sanitizeSnapshotUrl);
  const hasRedactedUrl = sanitizedUrls.some((entry) => entry.redacted);
  return {
    instanceUrl: instance,
    enable: config.ENABLE_OPENAI_API,
    // Fail-closed URL redaction: never write userinfo, query, fragment,
    // non-allowlisted path segments (e.g. path tokens), or non-http(s) payloads to disk.
    urls: sanitizedUrls.map((entry) => entry.url),
    ...(hasRedactedUrl
      ? {
          urlHashes: sanitizedUrls.map((entry, index) =>
            entry.redacted ? hashKey((config.OPENAI_API_BASE_URLS[index] ?? "").trim()) : null,
          ),
        }
      : {}),
    keyed: config.OPENAI_API_KEYS.map((value) => value !== ""),
    keyHashes: config.OPENAI_API_KEYS.map((value) => (value !== "" ? hashKey(value) : null)),
    configs,
  };
}

function asSnapshot(value: object): OpenWebUISnapshot {
  const raw = value as Record<string, unknown>;
  const configs = raw.configs;
  if (
    typeof raw.instanceUrl !== "string" ||
    !Array.isArray(raw.urls) ||
    !isDenseStringArray(raw.urls) ||
    !configs ||
    typeof configs !== "object" ||
    Array.isArray(configs)
  ) {
    throw new CliError("The Open WebUI snapshot is corrupt.", {
      hint: "Delete the openwebui snapshot directory under the aiand config dir, or restore the connections in Admin › Settings › Connections.",
    });
  }
  const sanitizedConfigs: Record<string, ConnectionConfig> = {};
  for (const [index, entry] of Object.entries(configs as Record<string, unknown>)) {
    if (!/^\d+$/.test(index) || !entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    sanitizedConfigs[index] = withoutSecrets(entry as ConnectionConfig);
  }
  const urlHashes = asNullableStringArray(raw.urlHashes);
  const keyHashes = asNullableStringArray(raw.keyHashes);
  return {
    instanceUrl: normalizeInstanceUrl(raw.instanceUrl),
    enable: raw.enable !== false,
    urls: raw.urls.map((url) => sanitizeSnapshotUrl(url).url),
    ...(urlHashes ? { urlHashes } : {}),
    keyed: Array.isArray(raw.keyed)
      ? Array.from({ length: raw.keyed.length }, (_, i) =>
          Object.hasOwn(raw.keyed as unknown[], i) ? (raw.keyed as unknown[])[i] === true : false,
        )
      : [],
    ...(keyHashes ? { keyHashes } : {}),
    configs: sanitizedConfigs,
  };
}

/**
 * `restore --force`: put back the captured URL list, per-connection settings
 * and enabled flag. The snapshot holds no keys or URL secrets, so each restored
 * connection takes the live URL and key the instance holds now for that entry
 * (matched by raw URL hash, key hash, sanitized URL, and settings before
 * falling back to list order); ours is never one, and connections added after
 * `on` are preserved.
 */
export async function restoreRemoteSnapshot(
  value: object,
  findOursIndex: (live: OpenAIConfig, instanceUrl: string) => number,
): Promise<string[]> {
  const snapshot = asSnapshot(value);
  const key = requireAdminKey(`restore Open WebUI at ${snapshot.instanceUrl}`);
  const live = await readOpenAIConfig(snapshot.instanceUrl, key);
  const ours = findOursIndex(live, snapshot.instanceUrl);

  const used = new Set<number>(ours === -1 ? [] : [ours]);
  const matched = new Array<number>(snapshot.urls.length).fill(-1);
  const liveSanitizedUrls = live.OPENAI_API_BASE_URLS.map(
    (liveUrl) => sanitizeSnapshotUrl(liveUrl).url,
  );
  const liveSanitized = live.OPENAI_API_BASE_URLS.map((_, at) => {
    const cfg = live.OPENAI_API_CONFIGS[String(at)];
    return cfg ? withoutSecrets(cfg) : undefined;
  });

  const urlHashCache = new Map<string, boolean>();
  const keyHashCache = new Map<string, boolean>();

  const urlHashMatches = (at: number, index: number): boolean => {
    const hash = snapshot.urlHashes?.[index];
    if (typeof hash !== "string") return false;
    const cacheKey = `${at}:${index}`;
    const cached = urlHashCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const result = matchesAnyKeyHash((live.OPENAI_API_BASE_URLS[at] ?? "").trim(), [hash]);
    urlHashCache.set(cacheKey, result);
    return result;
  };
  const urlMatches = (at: number, url: string): boolean =>
    !used.has(at) && url !== NOT_A_URL && sameUrl(liveSanitizedUrls[at] ?? "", url);
  const hashMatches = (at: number, index: number): boolean => {
    const hash = snapshot.keyHashes?.[index];
    if (typeof hash !== "string") return false;
    const cacheKey = `${at}:${index}`;
    const cached = keyHashCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const result = matchesAnyKeyHash(live.OPENAI_API_KEYS[at] ?? "", [hash]);
    keyHashCache.set(cacheKey, result);
    return result;
  };
  const settingsMatch = (at: number, index: number): boolean => {
    const snap = snapshot.configs[String(index)];
    return snap !== undefined && isDeepStrictEqual(liveSanitized[at], snap);
  };

  // Multi-pass matching so duplicate or redacted URLs align by URL hash, key
  // fingerprint, and settings instead of swapping keys when reordered or
  // partially deleted.
  const assignPass = (predicate: (at: number, index: number, url: string) => boolean): void => {
    snapshot.urls.forEach((url, index) => {
      if (matched[index] !== -1) return;
      const found = live.OPENAI_API_BASE_URLS.findIndex(
        (_, at) => !used.has(at) && predicate(at, index, url),
      );
      if (found !== -1) {
        matched[index] = found;
        used.add(found);
      }
    });
  };

  assignPass(
    (at, index) => urlHashMatches(at, index) && hashMatches(at, index) && settingsMatch(at, index),
  );
  assignPass((at, index) => urlHashMatches(at, index) && hashMatches(at, index));
  assignPass((at, index) => urlHashMatches(at, index) && settingsMatch(at, index));
  assignPass((at, index) => urlHashMatches(at, index));
  assignPass(
    (at, index, url) => urlMatches(at, url) && hashMatches(at, index) && settingsMatch(at, index),
  );
  assignPass((at, index, url) => urlMatches(at, url) && hashMatches(at, index));
  assignPass((at, index, url) => urlMatches(at, url) && settingsMatch(at, index));

  // Count how many times each normalized URL appears in snapshot or live so we
  // warn if a duplicate URL had to fall back to ambiguous list-order matching.
  const snapshotUrlCounts = new Map<string, number>();
  for (const url of snapshot.urls) {
    if (url === NOT_A_URL) continue;
    const norm = normalizeBaseUrl(url);
    snapshotUrlCounts.set(norm, (snapshotUrlCounts.get(norm) ?? 0) + 1);
  }
  const liveUrlCounts = new Map<string, number>();
  liveSanitizedUrls.forEach((liveUrl, at) => {
    if (at === ours || liveUrl === NOT_A_URL) return;
    const norm = normalizeBaseUrl(liveUrl);
    liveUrlCounts.set(norm, (liveUrlCounts.get(norm) ?? 0) + 1);
  });

  let ambiguousDuplicateMatch = false;
  snapshot.urls.forEach((url, index) => {
    if (matched[index] !== -1) return;
    const found = live.OPENAI_API_BASE_URLS.findIndex((_, at) => urlMatches(at, url));
    if (found !== -1) {
      matched[index] = found;
      used.add(found);
      const norm = normalizeBaseUrl(url);
      if ((snapshotUrlCounts.get(norm) ?? 0) > 1 || (liveUrlCounts.get(norm) ?? 0) > 1) {
        ambiguousDuplicateMatch = true;
      }
    }
  });

  const urls: string[] = [];
  const keys: string[] = [];
  const configs: Record<string, ConnectionConfig> = {};
  const warnings: string[] = [];
  if (ambiguousDuplicateMatch) {
    warnings.push(
      "Multiple pre-on connections shared a URL; their keys were matched in list order. Check Admin › Settings › Connections.",
    );
  }
  snapshot.urls.forEach((url, index) => {
    const match = matched[index] ?? -1;
    if (match === -1 && !isRestorableSnapshotUrl(url)) {
      warnings.push(
        `Skipped restoring a pre-on connection (${url}) whose URL was redacted or invalid in the snapshot: re-add it in Admin › Settings › Connections.`,
      );
      return;
    }
    const outIndex = urls.length;
    // Keep the live URL so any userinfo/query/redacted path never had to sit on disk.
    urls.push(match === -1 ? url : (live.OPENAI_API_BASE_URLS[match] as string));
    if (match === -1 && snapshot.urlHashes?.[index]) {
      warnings.push(
        `Open WebUI no longer holds the full URL for ${url} (credentials or query were redacted from the snapshot): check it in Admin › Settings › Connections.`,
      );
    }
    const liveKey = match === -1 ? "" : (live.OPENAI_API_KEYS[match] ?? "");
    if (liveKey === "" && snapshot.keyed[index]) {
      warnings.push(
        `Open WebUI no longer holds a key for ${displayUrl(url)}: add it in Admin › Settings › Connections.`,
      );
    }
    keys.push(liveKey);
    const settings = snapshot.configs[String(index)];
    if (settings) {
      configs[String(outIndex)] = mergeSecrets(
        settings,
        match === -1 ? undefined : live.OPENAI_API_CONFIGS[String(match)],
      );
    }
  });

  // Preserve connections added after `on` (never ours) so restoring on a
  // shared instance does not delete another admin's entries.
  let keptNewer = 0;
  live.OPENAI_API_BASE_URLS.forEach((liveUrl, at) => {
    if (used.has(at)) return;
    const outIndex = urls.length;
    urls.push(liveUrl);
    keys.push(live.OPENAI_API_KEYS[at] ?? "");
    const liveSettings = live.OPENAI_API_CONFIGS[String(at)];
    if (liveSettings) configs[String(outIndex)] = liveSettings;
    keptNewer += 1;
  });
  const enable = snapshot.enable || (keptNewer > 0 && live.ENABLE_OPENAI_API);
  if (keptNewer > 0) {
    warnings.push(
      `Kept ${keptNewer} connection(s) added after aiand was turned on${!snapshot.enable && enable ? " and left the OpenAI API enabled" : ""}.`,
    );
  }

  await writeOpenAIConfig(snapshot.instanceUrl, key, {
    ENABLE_OPENAI_API: enable,
    OPENAI_API_BASE_URLS: urls,
    OPENAI_API_KEYS: keys,
    OPENAI_API_CONFIGS: configs,
  });
  return warnings;
}
