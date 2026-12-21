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
    if (!/^\d+$/.test(key)) continue;
    const at = Number(key);
    if (at === index) continue;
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
 * Fail-closed allowlist for Open WebUI per-connection settings written to disk
 * in snapshots. Only Open WebUI's known non-secret fields are persisted — and
 * only when their shape and values pass strict validation. Every other field
 * (headers, vendor credentials, opaque tokens, custom nested objects, unknown
 * future fields, or allowlisted fields carrying suspicious values) is left off
 * disk and re-attached from the live instance on restore.
 */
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
const SAFE_CONNECTION_TYPES = new Set(["", "external", "local"]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const API_VERSION_VALUE = /^[A-Za-z0-9._-]{0,64}$/;
const HEX_SECRET_VALUE = /^[0-9a-f]{32,}$/i;
const AUTH_SCHEME_VALUE =
  /(?:^|[\r\n])[ \t]*(?:bearer|basic|token|apikey|api-key|digest|oauth|aws4-hmac-sha256)[ \t]+\S+/i;
const HEADER_LINE_VALUE =
  /(?:^|[\r\n])[ \t]*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)[ \t]*:[ \t]*\S+/i;
const KEY_LITERAL_VALUE =
  /\b(?:(?:sk|rk|pk|gsk|xai|pplx|dsk)-[A-Za-z0-9_-]{8,}|(?:sk|pk|rk)_(?:live|test|proj|ant)_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:hf|r8|npm)_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*)\b/;
const PEM_PRIVATE_KEY_VALUE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
const MAX_SAFE_TEXT_LEN = 128;
const MAX_MODEL_ID_LEN = 256;
const MAX_LIST_ITEMS = 1000;
const MAX_CONFIG_DEPTH = 32;
const MAX_CONFIG_NODES = 10_000;
const OMIT = Symbol("omit");

type Budget = { remaining: number };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  if (DANGEROUS_KEYS.has(key)) return;
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isJsonPrimitive(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/** Defense-in-depth check rejecting credential-like strings even inside allowlisted fields. */
function isSecretString(value: string): boolean {
  return (
    HEX_SECRET_VALUE.test(value.trim()) ||
    AUTH_SCHEME_VALUE.test(value) ||
    HEADER_LINE_VALUE.test(value) ||
    KEY_LITERAL_VALUE.test(value) ||
    PEM_PRIVATE_KEY_VALUE.test(value)
  );
}

function isSafeText(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_SAFE_TEXT_LEN) return false;
  if (CONTROL_CHARS.test(value) || value.includes("://") || value.includes("=")) return false;
  return !isSecretString(value);
}

function isSafeModelId(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_MODEL_ID_LEN) return false;
  if (
    CONTROL_CHARS.test(value) ||
    /\s/.test(value) ||
    value.includes("://") ||
    value.includes("=")
  ) {
    return false;
  }
  return !isSecretString(value);
}

function isSafeApiVersion(value: unknown): value is string {
  if (typeof value !== "string" || !API_VERSION_VALUE.test(value)) return false;
  return !isSecretString(value);
}

function sanitizeModelIds(value: unknown): string[] | typeof OMIT {
  if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS) return OMIT;
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) return OMIT;
    const item = value[i];
    if (!isSafeModelId(item)) return OMIT;
    out.push(item);
  }
  return out;
}

function sanitizeTags(value: unknown): unknown[] | typeof OMIT {
  if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS) return OMIT;
  const out: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) return OMIT;
    const item = value[i];
    if (typeof item === "string") {
      if (!isSafeText(item)) return OMIT;
      out.push(item);
      continue;
    }
    if (!isPlainObject(item)) return OMIT;
    const entries = Object.entries(item);
    if (entries.length !== 1) return OMIT;
    const [key, tagName] = entries[0] as [string, unknown];
    if (key !== "name" || !isSafeText(tagName)) return OMIT;
    const cleanTag: Record<string, unknown> = {};
    setOwn(cleanTag, "name", tagName);
    out.push(cleanTag);
  }
  return out;
}

function sanitizeAllowlistedField(name: string, value: unknown): unknown {
  switch (name) {
    case "enable":
    case "azure":
      return typeof value === "boolean" ? value : OMIT;
    case "auth_type":
      return typeof value === "string" &&
        value === value.trim() &&
        SAFE_AUTH_TYPES.has(value.toLowerCase())
        ? value
        : OMIT;
    case "connection_type":
      return typeof value === "string" &&
        value === value.trim() &&
        SAFE_CONNECTION_TYPES.has(value.toLowerCase())
        ? value
        : OMIT;
    case "prefix_id":
      return isSafeText(value) ? value : OMIT;
    case "api_version":
      return isSafeApiVersion(value) ? value : OMIT;
    case "model_ids":
      return sanitizeModelIds(value);
    case "tags":
      return sanitizeTags(value);
    default:
      return OMIT;
  }
}

/**
 * Only the known-safe, validated Open WebUI settings fields of a connection.
 * Every unknown field, custom object, non-plain object, or suspicious value is
 * omitted (fail-closed) so no credential can ever be written to disk.
 */
export function withoutSecrets(settings: ConnectionConfig): ConnectionConfig {
  if (!isPlainObject(settings)) return {};
  const out: ConnectionConfig = {};
  for (const [name, value] of Object.entries(settings)) {
    if (DANGEROUS_KEYS.has(name)) continue;
    const safe = sanitizeAllowlistedField(name, value);
    if (safe !== OMIT) setOwn(out, name, safe);
  }
  return out;
}

function sanitizeJsonValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  budget: Budget,
): unknown {
  if (budget.remaining <= 0) return OMIT;
  budget.remaining -= 1;
  if (isJsonPrimitive(value)) return value;
  if (depth >= MAX_CONFIG_DEPTH) return OMIT;
  if (Array.isArray(value)) {
    if (seen.has(value)) return OMIT;
    seen.add(value);
    try {
      const out: unknown[] = [];
      for (const key of Object.keys(value)) {
        if (!/^\d+$/.test(key)) continue;
        if (budget.remaining <= 0) break;
        const clean = sanitizeJsonValue(value[Number(key)], depth + 1, seen, budget);
        if (clean !== OMIT) out.push(clean);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) return OMIT;
    seen.add(value);
    try {
      const out: ConnectionConfig = {};
      for (const [name, entry] of Object.entries(value)) {
        if (DANGEROUS_KEYS.has(name)) continue;
        if (budget.remaining <= 0) break;
        const clean = sanitizeJsonValue(entry, depth + 1, seen, budget);
        if (clean !== OMIT) setOwn(out, name, clean);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return OMIT;
}

/**
 * Every own field of a connection's settings that `withoutSecrets` withholds
 * from snapshots (credentials, headers, custom/unknown fields, and allowlisted
 * fields whose value failed safe validation). Re-attached from live on restore.
 */
export function secretsOf(settings: ConnectionConfig | undefined): ConnectionConfig {
  if (!isPlainObject(settings)) return {};
  const seen = new WeakSet<object>([settings]);
  const budget: Budget = { remaining: MAX_CONFIG_NODES };
  const out: ConnectionConfig = {};
  for (const [name, value] of Object.entries(settings)) {
    if (DANGEROUS_KEYS.has(name)) continue;
    if (sanitizeAllowlistedField(name, value) !== OMIT) continue;
    if (budget.remaining <= 0) break;
    const clean = sanitizeJsonValue(value, 1, seen, budget);
    if (clean !== OMIT) setOwn(out, name, clean);
  }
  return out;
}

/**
 * Re-attach non-snapshot fields (credentials, headers, custom settings) from
 * `live` onto a sanitized snapshot config.
 */
export function mergeSecrets(
  sanitized: ConnectionConfig,
  live: ConnectionConfig | undefined,
): ConnectionConfig {
  const out = withoutSecrets(sanitized);
  const secrets = secretsOf(live);
  for (const [name, value] of Object.entries(secrets)) {
    if (!Object.hasOwn(out, name)) setOwn(out, name, value);
  }
  return out;
}
