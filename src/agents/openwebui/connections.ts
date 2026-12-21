import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

import { trimSlash } from "../../config.js";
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

export const sameUrl = (a: string, b: string): boolean => trimSlash(a) === trimSlash(b);

/**
 * The index of our connection: the recorded base URL with a key matching one
 * of the recorded hashes. -1 when none is ours. A connection to the same URL
 * with any other key is the user's.
 */
export function findOurs(
  config: OpenAIConfig,
  baseUrl: string,
  keyHashes: readonly string[],
): number {
  return config.OPENAI_API_BASE_URLS.findIndex(
    (url, index) =>
      sameUrl(url, baseUrl) && matchesAnyKeyHash(config.OPENAI_API_KEYS[index] ?? "", keyHashes),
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
  /key|token|secret|pass|pwd|header|auth|cred|cookie|bearer|jwt|session|cert|private/i;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const AUTH_SCHEME_VALUE = /^\s*(?:bearer|basic)\s+\S+/i;
const KEY_LITERAL_VALUE = /\bsk-[A-Za-z0-9_-]{8,}\b/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSecretField(name: string): boolean {
  return name !== "auth_type" && SECRET_FIELD.test(name);
}

/** True when a string value itself looks like a credential or credential-bearing URL. */
function isSecretValue(value: unknown): boolean {
  if (typeof value !== "string") return false;
  if (AUTH_SCHEME_VALUE.test(value) || KEY_LITERAL_VALUE.test(value)) return true;
  if (/^https?:\/\//i.test(value.trim())) {
    try {
      const parsed = new URL(value.trim());
      if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "") return true;
    } catch {
      return false;
    }
  }
  return false;
}

function scrubValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((item) => !isSecretValue(item)).map(scrubValue);
  }
  if (isPlainObject(value)) return withoutSecrets(value);
  return value;
}

/** A connection's settings without any field or nested value that can carry a credential. */
export function withoutSecrets(settings: ConnectionConfig): ConnectionConfig {
  const out: ConnectionConfig = {};
  for (const [name, value] of Object.entries(settings)) {
    if (DANGEROUS_KEYS.has(name) || isSecretField(name) || isSecretValue(value)) continue;
    out[name] = scrubValue(value);
  }
  return out;
}

/** Only the credential-bearing fields (top-level or nested) of a connection's settings. */
export function secretsOf(settings: ConnectionConfig | undefined): ConnectionConfig {
  if (!isPlainObject(settings)) return {};
  const out: ConnectionConfig = {};
  for (const [name, value] of Object.entries(settings)) {
    if (DANGEROUS_KEYS.has(name)) continue;
    if (isSecretField(name) || isSecretValue(value)) {
      out[name] = value;
    } else if (isPlainObject(value)) {
      const nested = secretsOf(value);
      if (Object.keys(nested).length > 0) out[name] = nested;
    }
  }
  return out;
}

/** Re-attach top-level and nested credential fields from `live` onto a sanitized snapshot config. */
export function mergeSecrets(
  sanitized: ConnectionConfig,
  live: ConnectionConfig | undefined,
): ConnectionConfig {
  const secrets = secretsOf(live);
  if (Object.keys(secrets).length === 0) return { ...sanitized };
  const out: ConnectionConfig = { ...sanitized };
  for (const [name, value] of Object.entries(secrets)) {
    if (DANGEROUS_KEYS.has(name)) continue;
    if (isPlainObject(value) && isPlainObject(out[name]) && !isSecretField(name)) {
      out[name] = mergeSecrets(out[name] as ConnectionConfig, value);
    } else {
      out[name] = value;
    }
  }
  return out;
}
