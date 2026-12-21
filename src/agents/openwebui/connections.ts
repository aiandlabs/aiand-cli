import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

import { normalizeBaseUrl } from "../../config.js";
import type { ConnectionConfig, OpenAIConfig } from "./api.js";

/**
 * Pure edits on Open WebUI's OpenAI connection list. The list is three
 * parallel structures: base URLs, keys, and per-connection settings keyed by
 * the connection's index as a string. Removing a connection shifts every
 * later index down by one, settings included.
 */

const KEY_SALT_BYTES = 16;
const KEY_HASH_BYTES = 32;
const KEY_HASH_FORMAT = /^([0-9a-f]{32}):([0-9a-f]{64})$/;

/** The settings `on` writes for the ai& connection, as the connection editor would. */
export function aiandConnectionConfig(): ConnectionConfig {
  return {
    enable: true,
    tags: [],
    prefix_id: "",
    model_ids: [],
    connection_type: "external",
    auth_type: "bearer",
  };
}

/** Salted scrypt hash (`<saltHex>:<hashHex>`): the ownership proof kept instead of the key itself. */
export function hashKey(key: string): string {
  const salt = randomBytes(KEY_SALT_BYTES).toString("hex");
  const derived = scryptSync(key, salt, KEY_HASH_BYTES).toString("hex");
  return `${salt}:${derived}`;
}

/** Constant-time check of `key` against a salted scrypt hash produced by `hashKey`. */
function matchesKeyHash(key: string, stored: string): boolean {
  const match = KEY_HASH_FORMAT.exec(stored);
  if (!match) return false;
  const [, salt, expectedHex] = match;
  const expected = Buffer.from(expectedHex as string, "hex");
  const actual = scryptSync(key, salt as string, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** True when `key` matches any stored ownership hash. */
export function matchesAnyKeyHash(key: string, hashes: readonly string[]): boolean {
  return hashes.some((hash) => matchesKeyHash(key, hash));
}

export const sameUrl = (a: string, b: string): boolean =>
  normalizeBaseUrl(a) === normalizeBaseUrl(b);

/**
 * The index of our connection: any of the recorded base URLs with a key
 * matching one of the recorded hashes. -1 when none is ours. A connection to
 * the same URL with any other key is the user's.
 */
export function findOurs(
  config: OpenAIConfig,
  baseUrl: string | readonly string[],
  keyHashes: readonly string[],
): number {
  const urls = typeof baseUrl === "string" ? [baseUrl] : baseUrl;
  return config.OPENAI_API_BASE_URLS.findIndex(
    (url, index) =>
      urls.some((candidate) => sameUrl(url, candidate)) &&
      matchesAnyKeyHash(config.OPENAI_API_KEYS[index] ?? "", keyHashes),
  );
}

/** Indexes of connections to `baseUrl`, ours or not. */
export function findByUrl(config: OpenAIConfig, baseUrl: string): number[] {
  return config.OPENAI_API_BASE_URLS.flatMap((url, index) =>
    sameUrl(url, baseUrl) ? [index] : [],
  );
}

/** A copy of `config` with one more connection at the end. */
export function appendConnection(
  config: OpenAIConfig,
  url: string,
  key: string,
  settings: ConnectionConfig,
): OpenAIConfig {
  const index = config.OPENAI_API_BASE_URLS.length;
  return {
    ...config,
    OPENAI_API_BASE_URLS: [...config.OPENAI_API_BASE_URLS, url],
    OPENAI_API_KEYS: [...config.OPENAI_API_KEYS, key],
    OPENAI_API_CONFIGS: { ...config.OPENAI_API_CONFIGS, [String(index)]: settings },
  };
}

/**
 * A copy of `config` with connection `index`'s key (and, when given, its
 * URL) replaced; position and settings kept.
 */
export function replaceKey(
  config: OpenAIConfig,
  index: number,
  key: string,
  url?: string,
): OpenAIConfig {
  const keys = [...config.OPENAI_API_KEYS];
  keys[index] = key;
  const urls = [...config.OPENAI_API_BASE_URLS];
  if (url !== undefined) urls[index] = url;
  return { ...config, OPENAI_API_BASE_URLS: urls, OPENAI_API_KEYS: keys };
}

/** A copy of `config` without connection `index`; later settings move down one index. */
export function removeConnection(config: OpenAIConfig, index: number): OpenAIConfig {
  const configs: Record<string, ConnectionConfig> = {};
  for (const [key, settings] of Object.entries(config.OPENAI_API_CONFIGS)) {
    const at = Number(key);
    if (!Number.isInteger(at) || at === index) continue;
    configs[String(at > index ? at - 1 : at)] = settings;
  }
  return {
    ...config,
    OPENAI_API_BASE_URLS: config.OPENAI_API_BASE_URLS.filter((_, at) => at !== index),
    OPENAI_API_KEYS: config.OPENAI_API_KEYS.filter((_, at) => at !== index),
    OPENAI_API_CONFIGS: configs,
  };
}

/**
 * Settings fields that can carry a credential (custom headers, Azure keys,
 * tokens, auth blocks, cookies). They are left out of the snapshot written to
 * disk — at any nesting depth — and taken from the live instance again on
 * restore.
 */
const SECRET_FIELD =
  /key|token|secret|pass|pwd|header|auth|cred|cookie|bearer|jwt|session|cert|private|oauth|hmac|pem|signature|signing|proxy|vault|mnemonic|connection_?string|conn_?str|digest|refresh/i;
const SECRET_FIELD_WORD = /(?:^|[^a-z0-9])(?:pat|sas|otp|pin|dsn|sig|salt|env)(?:$|[^a-z0-9])/i;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_AUTH_TYPES = new Set([
  "",
  "none",
  "bearer",
  "session",
  "system_oauth",
  "azure_ad",
  "ollama",
  "basic",
  "oauth",
  "api_key",
]);
const AUTH_SCHEME_VALUE =
  /^\s*(?:bearer|basic|token|apikey|api-key|digest|oauth|aws4-hmac-sha256)\s+\S+/i;
const HEADER_LINE_VALUE =
  /^\s*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:\s*\S+/i;
const KEY_LITERAL_VALUE =
  /\b(?:(?:sk|rk|pk|gsk|xai|pplx|dsk)-[A-Za-z0-9_-]{8,}|(?:sk|pk|rk)_(?:live|test|proj|ant)_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:hf|r8|npm)_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*)\b/;
const PEM_PRIVATE_KEY_VALUE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const QUERY_SECRET_VALUE =
  /(?:^|[?&#\s;])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|token|secret|password|passwd|pwd|auth|key|sig|signature)=[^\s&#;]+/i;
const EMBEDDED_URL = /[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const MAX_CONFIG_DEPTH = 32;
const OMIT = Symbol("omit");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSecretField(name: string, value?: unknown): boolean {
  if (name === "auth_type") {
    return typeof value !== "string" || !SAFE_AUTH_TYPES.has(value.trim().toLowerCase());
  }
  return SECRET_FIELD.test(name) || SECRET_FIELD_WORD.test(name);
}

function urlCarriesCredential(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (trimmed.includes("?") || trimmed.includes("#")) return true;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== ""
    );
  } catch {
    // Fail closed on malformed URLs that look like they carry userinfo, query, or fragment.
    const afterScheme = trimmed.slice(trimmed.indexOf("://") + 3);
    const authority = afterScheme.split("/", 1)[0] ?? "";
    return authority.includes("@") || afterScheme.includes("?") || afterScheme.includes("#");
  }
}

/** True when a string value itself looks like a credential or credential-bearing URL. */
function isSecretValue(value: unknown): boolean {
  if (typeof value !== "string") return false;
  if (
    AUTH_SCHEME_VALUE.test(value) ||
    HEADER_LINE_VALUE.test(value) ||
    KEY_LITERAL_VALUE.test(value) ||
    PEM_PRIVATE_KEY_VALUE.test(value) ||
    QUERY_SECRET_VALUE.test(value)
  ) {
    return true;
  }
  if (value.includes("://")) {
    const trimmed = value.trim();
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && urlCarriesCredential(trimmed)) return true;
    for (const match of value.matchAll(EMBEDDED_URL)) {
      if (urlCarriesCredential(match[0])) return true;
    }
  }
  return false;
}

function scrubValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (Array.isArray(value)) {
    // Fail closed on cyclic or excessively deep arrays so uninspected secrets never hit disk.
    if (depth >= MAX_CONFIG_DEPTH || seen.has(value)) return OMIT;
    seen.add(value);
    try {
      const result: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        if (!Object.hasOwn(value, i)) continue;
        const item = value[i];
        if (isSecretValue(item)) continue;
        const scrubbed = scrubValue(item, depth + 1, seen);
        if (scrubbed !== OMIT) result.push(scrubbed);
      }
      return result;
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainObject(value)) {
    if (depth >= MAX_CONFIG_DEPTH || seen.has(value)) return OMIT;
    return withoutSecretsInternal(value, depth + 1, seen);
  }
  return value;
}

function withoutSecretsInternal(
  settings: ConnectionConfig,
  depth: number,
  seen: WeakSet<object>,
): ConnectionConfig {
  seen.add(settings);
  try {
    const out: ConnectionConfig = {};
    for (const [name, value] of Object.entries(settings)) {
      if (DANGEROUS_KEYS.has(name) || isSecretField(name, value) || isSecretValue(value)) continue;
      const scrubbed = scrubValue(value, depth, seen);
      if (scrubbed !== OMIT) out[name] = scrubbed;
    }
    return out;
  } finally {
    seen.delete(settings);
  }
}

/** A connection's settings without any field or nested value that can carry a credential. */
export function withoutSecrets(settings: ConnectionConfig): ConnectionConfig {
  if (!isPlainObject(settings)) return {};
  return withoutSecretsInternal(settings, 0, new WeakSet());
}

function valueHasSecret(value: unknown, depth: number, seen: WeakSet<object>): boolean {
  if (isSecretValue(value)) return true;
  if (Array.isArray(value)) {
    if (depth >= MAX_CONFIG_DEPTH) return true;
    if (seen.has(value)) return false;
    seen.add(value);
    try {
      for (let i = 0; i < value.length; i++) {
        if (!Object.hasOwn(value, i)) continue;
        if (valueHasSecret(value[i], depth + 1, seen)) return true;
      }
      return false;
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainObject(value)) {
    if (depth >= MAX_CONFIG_DEPTH) return true;
    if (seen.has(value)) return false;
    seen.add(value);
    try {
      for (const [name, entry] of Object.entries(value)) {
        if (DANGEROUS_KEYS.has(name)) continue;
        if (isSecretField(name, entry) || valueHasSecret(entry, depth + 1, seen)) return true;
      }
      return false;
    } finally {
      seen.delete(value);
    }
  }
  return false;
}

function secretsOfInternal(
  settings: ConnectionConfig,
  depth: number,
  seen: WeakSet<object>,
): ConnectionConfig {
  if (depth >= MAX_CONFIG_DEPTH || seen.has(settings)) return {};
  seen.add(settings);
  try {
    const out: ConnectionConfig = {};
    for (const [name, value] of Object.entries(settings)) {
      if (DANGEROUS_KEYS.has(name)) continue;
      if (isSecretField(name, value) || isSecretValue(value)) {
        out[name] = value;
      } else if (Array.isArray(value)) {
        if (valueHasSecret(value, depth + 1, seen)) out[name] = value;
      } else if (isPlainObject(value)) {
        if (depth + 1 >= MAX_CONFIG_DEPTH) {
          // Over-deep subtrees are omitted from snapshots; preserve from live on restore.
          if (!seen.has(value)) out[name] = value;
          continue;
        }
        const nested = secretsOfInternal(value, depth + 1, seen);
        if (Object.keys(nested).length > 0) out[name] = nested;
      }
    }
    return out;
  } finally {
    seen.delete(settings);
  }
}

/** Only the credential-bearing fields (top-level or nested) of a connection's settings. */
export function secretsOf(settings: ConnectionConfig | undefined): ConnectionConfig {
  if (!isPlainObject(settings)) return {};
  return secretsOfInternal(settings, 0, new WeakSet());
}

/** Shallow-to-deep copy of a plain config object with prototype-polluting keys stripped. */
export function stripDangerousKeys(
  value: ConnectionConfig,
  depth = 0,
  seen = new WeakSet<object>(),
): ConnectionConfig {
  if (!isPlainObject(value) || depth >= MAX_CONFIG_DEPTH || seen.has(value)) return {};
  seen.add(value);
  try {
    const out: ConnectionConfig = {};
    for (const [name, entry] of Object.entries(value)) {
      if (DANGEROUS_KEYS.has(name)) continue;
      if (isPlainObject(entry)) {
        out[name] = stripDangerousKeys(entry, depth + 1, seen);
      } else if (Array.isArray(entry)) {
        out[name] = stripDangerousArray(entry, depth + 1, seen);
      } else {
        out[name] = entry;
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function stripDangerousArray(value: unknown[], depth: number, seen: WeakSet<object>): unknown[] {
  if (depth >= MAX_CONFIG_DEPTH || seen.has(value)) return [];
  seen.add(value);
  try {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) continue;
      const entry = value[i];
      if (isPlainObject(entry)) out.push(stripDangerousKeys(entry, depth + 1, seen));
      else if (Array.isArray(entry)) out.push(stripDangerousArray(entry, depth + 1, seen));
      else out.push(entry);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function mergeSecretsInternal(
  sanitized: ConnectionConfig,
  secrets: ConnectionConfig,
  depth: number,
  seenSanitized: WeakSet<object>,
  seenSecrets: WeakSet<object>,
): ConnectionConfig {
  const out: ConnectionConfig = { ...sanitized };
  if (
    Object.keys(secrets).length === 0 ||
    depth >= MAX_CONFIG_DEPTH ||
    seenSanitized.has(sanitized) ||
    seenSecrets.has(secrets)
  ) {
    return out;
  }
  seenSanitized.add(sanitized);
  seenSecrets.add(secrets);
  try {
    for (const [name, value] of Object.entries(secrets)) {
      if (DANGEROUS_KEYS.has(name)) continue;
      if (isPlainObject(value) && isPlainObject(out[name]) && !isSecretField(name, value)) {
        out[name] = mergeSecretsInternal(
          out[name] as ConnectionConfig,
          value,
          depth + 1,
          seenSanitized,
          seenSecrets,
        );
      } else {
        out[name] = value;
      }
    }
    return out;
  } finally {
    seenSanitized.delete(sanitized);
    seenSecrets.delete(secrets);
  }
}

/** Re-attach top-level and nested credential fields from `live` onto a sanitized snapshot config. */
export function mergeSecrets(
  sanitized: ConnectionConfig,
  live: ConnectionConfig | undefined,
): ConnectionConfig {
  const cleanSanitized = stripDangerousKeys(sanitized);
  const secrets = secretsOf(live);
  if (Object.keys(secrets).length === 0) return cleanSanitized;
  return mergeSecretsInternal(cleanSanitized, secrets, 0, new WeakSet(), new WeakSet());
}
