import { CliError } from "../../cli/errors.js";
import { OPENWEBUI_API_KEY_VAR } from "../../cli/spawn-env.js";
import { isRoutableBaseUrl, trimSlash } from "../../config.js";
import { SECOND_MS } from "../../time.js";

/**
 * Open WebUI's admin API for its OpenAI connections (backend
 * routers/openai.py): `GET /openai/config` reads the whole list and
 * `POST /openai/config/update` replaces it. Both need an admin's API key or
 * session token as a bearer credential.
 */

/** The instance aiand talks to when OPENWEBUI_URL is unset (Docker quick start). */
export const DEFAULT_OPENWEBUI_URL = "http://localhost:3000";

/** The admin credential's env var. Read per call, never stored or logged. */
export const ADMIN_KEY_ENV = OPENWEBUI_API_KEY_VAR;

const REQUEST_TIMEOUT_MS = 15 * SECOND_MS;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** An HTTP error from Open WebUI that tells callers whether the server definitely rejected the request. */
class OpenWebUIHttpError extends CliError {
  readonly status: number;
  readonly definiteRejection: boolean;

  constructor(
    message: string,
    opts: { hint?: string; status: number; definiteRejection: boolean },
  ) {
    super(message, { hint: opts.hint });
    this.status = opts.status;
    this.definiteRejection = opts.definiteRejection;
  }
}

/** True when an error proves Open WebUI rejected the request before applying it (3xx or 4xx). */
export function isDefiniteRejection(error: unknown): boolean {
  return error instanceof OpenWebUIHttpError && error.definiteRejection;
}

/** One connection's settings, keyed in the config by its list index as a string. */
export type ConnectionConfig = Record<string, unknown>;

/** The OpenAI connection config, exactly the four fields the API reads and writes. */
export type OpenAIConfig = {
  ENABLE_OPENAI_API: boolean;
  OPENAI_API_BASE_URLS: string[];
  OPENAI_API_KEYS: string[];
  OPENAI_API_CONFIGS: Record<string, ConnectionConfig>;
};

/** How to get an admin credential, for every refusal that needs one. */
export const ADMIN_KEY_HINT = [
  `Set ${ADMIN_KEY_ENV} to an Open WebUI API key that belongs to an admin.`,
  "Create one in Open WebUI under Settings › Account › API keys; an admin must",
  "first allow API keys in Admin › Settings › General. If API key endpoint",
  "restrictions are on, allow /openai/config and /openai/config/update.",
].join("\n");

export const NOT_A_URL = "(not a URL)";
export const REDACTED_SEGMENT = "(redacted)";

const DISPLAY_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

/**
 * Fail-closed allowlist of standard non-secret OpenAI-compatible API path
 * segments that may be written to disk in snapshots. Any other segment (custom
 * routes, opaque path tokens, embedded credentials) is redacted on disk and
 * matched against the live instance via a salted scrypt hash.
 */
const SAFE_API_PATH_SEGMENTS = new Set([
  "v1",
  "v2",
  "v1beta",
  "v1alpha",
  "api",
  "openai",
  "ollama",
  "compatible-mode",
  "chat",
  "completions",
  "models",
  "deployments",
  "litellm",
  "openrouter",
  "vllm",
  "lmstudio",
  "proxy",
  "gateway",
  "ai",
  "llm",
  "inference",
  "router",
  "openwebui",
  "open-webui",
]);

const SECRET_PATH_PREFIXES = new Set([
  "token",
  "tokens",
  "key",
  "keys",
  "apikey",
  "api-key",
  "api_key",
  "secret",
  "secrets",
  "auth",
  "credential",
  "credentials",
  "password",
  "passwd",
  "pwd",
  "bearer",
  "access-token",
  "access_token",
  "session",
  "sig",
  "signature",
  "webhook",
  "webhooks",
  "hook",
  "hooks",
]);

const PATH_SECRET_PATTERN =
  /(?:^[0-9a-f]{16,}$|\b(?:(?:sk|rk|pk|gsk|xai|pplx|dsk)-[A-Za-z0-9_-]{8,}|(?:sk|pk|rk)_(?:live|test|proj|ant)_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:hf|r8|npm)_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*)\b|(?:^|\s)(?:bearer|basic|token|apikey|api-key|digest|oauth)[ \t]+\S+)/i;

function decodeSegment(segment: string): string {
  let current = segment;
  for (let i = 0; i < 2; i++) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      current = next;
    } catch {
      break;
    }
  }
  return current;
}

function isOpaqueTokenSegment(segment: string): boolean {
  if (segment.length < 20) return false;
  let classes = 0;
  if (/[a-z]/.test(segment)) classes += 1;
  if (/[A-Z]/.test(segment)) classes += 1;
  if (/[0-9]/.test(segment)) classes += 1;
  if (classes >= 3) return true;
  return segment.length >= 24 && !/^[a-z]+(?:-[a-z]+)*$/.test(segment);
}

function isSuspiciousDisplaySegment(segment: string, previousSegment: string): boolean {
  if (segment === "" || segment === REDACTED_SEGMENT) return false;
  if (SECRET_PATH_PREFIXES.has(previousSegment.toLowerCase())) return true;
  const decoded = decodeSegment(segment);
  for (const candidate of [segment, decoded]) {
    if (
      DISPLAY_CONTROLS.test(candidate) ||
      /[\s=;@:?#]/.test(candidate) ||
      PATH_SECRET_PATTERN.test(candidate) ||
      isOpaqueTokenSegment(candidate)
    ) {
      return true;
    }
  }
  return false;
}

function parseHttpUrl(raw: string): { parsed: URL; trimmed: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.origin === "null" ||
    parsed.hostname === ""
  ) {
    return null;
  }
  return { parsed, trimmed };
}

/**
 * An instance or connection URL safe to print: http(s) origin and sanitized
 * path only, never a non-http(s) opaque payload, username, password, query,
 * fragment, or path-embedded credential.
 */
export function displayUrl(raw: string): string {
  const info = parseHttpUrl(raw);
  if (!info) return NOT_A_URL;
  const { parsed } = info;
  let previous = "";
  const safePath = parsed.pathname
    .split("/")
    .map((segment) => {
      if (segment === "") return "";
      const safe = isSuspiciousDisplaySegment(segment, previous) ? REDACTED_SEGMENT : segment;
      previous = segment;
      return safe;
    })
    .join("/");
  return trimSlash(`${parsed.origin}${safePath}`);
}

/**
 * Fail-closed URL sanitization for snapshots and records written to disk.
 * Only http(s) origins and allowlisted non-secret API path segments are
 * written verbatim; credentials, queries, fragments, non-allowlisted path
 * segments, and non-http(s) / invalid URLs are withheld so no secret or opaque
 * path token from another connection can ever be persisted.
 */
export function sanitizeSnapshotUrl(raw: string): { url: string; redacted: boolean } {
  const info = parseHttpUrl(raw);
  if (!info) return { url: NOT_A_URL, redacted: true };
  const { parsed, trimmed } = info;
  let pathRedacted = false;
  const safePath = parsed.pathname
    .split("/")
    .map((segment) => {
      if (segment === "") return "";
      if (SAFE_API_PATH_SEGMENTS.has(segment.toLowerCase())) return segment;
      pathRedacted = true;
      return REDACTED_SEGMENT;
    })
    .join("/");
  const hadExtra =
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("@");
  return {
    url: trimSlash(`${parsed.origin}${safePath}`),
    redacted: pathRedacted || hadExtra,
  };
}

/**
 * Normalize an instance URL. It carries both the ai& key and an admin
 * credential, so it must be https, or http on loopback.
 */
export function normalizeInstanceUrl(raw: string): string {
  const value = raw.trim();
  if (CONTROL_CHARS.test(value)) {
    throw new CliError("OPENWEBUI_URL must not contain control characters.", {
      hint: `For example ${DEFAULT_OPENWEBUI_URL} or https://chat.example.`,
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new CliError("OPENWEBUI_URL must be an absolute URL.", {
      hint: `For example ${DEFAULT_OPENWEBUI_URL} or https://chat.example.`,
    });
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new CliError("OPENWEBUI_URL must not embed credentials.", {
      hint: `Pass the admin key in ${ADMIN_KEY_ENV} instead.`,
    });
  }
  if (parsed.search !== "" || parsed.hash !== "" || value.includes("?") || value.includes("#")) {
    throw new CliError(
      `OPENWEBUI_URL must not have a query or fragment (got ${displayUrl(value)}?…).`,
      {
        hint: "Use the address you open Open WebUI at, e.g. https://chat.example.",
      },
    );
  }
  if (!isRoutableBaseUrl(value)) {
    throw new CliError(`OPENWEBUI_URL must use https (got ${displayUrl(value)}).`, {
      hint: "aiand sends your ai& key and an Open WebUI admin key to it, so plain http is allowed only on loopback (localhost, 127.0.0.1, ::1).",
    });
  }
  return trimSlash(`${parsed.origin}${parsed.pathname}`);
}

/** The admin credential from the environment, or undefined when unset. */
export function adminKey(): string | undefined {
  const value = process.env[ADMIN_KEY_ENV]?.trim();
  if (!value) return undefined;
  if (CONTROL_CHARS.test(value)) {
    throw new CliError(`${ADMIN_KEY_ENV} must not contain control characters.`, {
      hint: ADMIN_KEY_HINT,
    });
  }
  return value;
}

/** Refuse, naming what the user was trying to do, when no admin key is set. */
export function requireAdminKey(action: string): string {
  const key = adminKey();
  if (key) return key;
  throw new CliError(`Set ${ADMIN_KEY_ENV} to ${action}.`, { hint: ADMIN_KEY_HINT });
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => (typeof item === "string" ? item : "")) : [];
}

/** Shape the response like the server would store it: keys padded to the URL count. */
function parseConfig(body: unknown, instance: string): OpenAIConfig {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    !Array.isArray((body as Record<string, unknown>).OPENAI_API_BASE_URLS)
  ) {
    throw new CliError(`${instance} did not answer like Open WebUI's /openai/config.`, {
      hint: "Check that OPENWEBUI_URL is the address you open Open WebUI at.",
    });
  }
  const raw = body as Record<string, unknown>;
  const urls = asStringList(raw.OPENAI_API_BASE_URLS);
  const keys = asStringList(raw.OPENAI_API_KEYS).slice(0, urls.length);
  while (keys.length < urls.length) keys.push("");
  const configs: Record<string, ConnectionConfig> = {};
  const rawConfigs = raw.OPENAI_API_CONFIGS;
  if (rawConfigs && typeof rawConfigs === "object" && !Array.isArray(rawConfigs)) {
    for (const [index, config] of Object.entries(rawConfigs)) {
      if (DANGEROUS_KEYS.has(index)) continue;
      if (config && typeof config === "object" && !Array.isArray(config)) {
        configs[index] = config as ConnectionConfig;
      }
    }
  }
  return {
    ENABLE_OPENAI_API: raw.ENABLE_OPENAI_API !== false,
    OPENAI_API_BASE_URLS: urls,
    OPENAI_API_KEYS: keys,
    OPENAI_API_CONFIGS: configs,
  };
}

async function readBoundedText(
  response: Response,
  instance: string,
  path: string,
): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new CliError(`Open WebUI at ${instance} sent an oversized response for ${path}.`, {
      hint: "Check that OPENWEBUI_URL is the address you open Open WebUI at.",
    });
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new CliError(`Open WebUI at ${instance} sent an oversized response for ${path}.`, {
          hint: "Check that OPENWEBUI_URL is the address you open Open WebUI at.",
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function call(
  instance: string,
  key: string,
  path: string,
  body?: OpenAIConfig,
): Promise<OpenAIConfig> {
  let response: Response;
  try {
    response = await fetch(`${instance}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Never follow a redirect: the admin key must reach only the URL the
      // user named, and a login-page redirect would read as a bad answer.
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new CliError(`Could not reach Open WebUI at ${instance}.`, {
      hint: `Check that it is running, and set OPENWEBUI_URL if it is not at ${instance}.`,
    });
  }
  if (response.status === 401 || response.status === 403) {
    await response.arrayBuffer().catch(() => {});
    throw new OpenWebUIHttpError(
      `Open WebUI at ${instance} refused ${ADMIN_KEY_ENV} (HTTP ${response.status}).`,
      { hint: ADMIN_KEY_HINT, status: response.status, definiteRejection: true },
    );
  }
  if (response.status >= 300 && response.status < 400) {
    await response.arrayBuffer().catch(() => {});
    throw new OpenWebUIHttpError(`Open WebUI at ${instance} redirected ${path}.`, {
      hint: "Set OPENWEBUI_URL to the address Open WebUI is actually served at.",
      status: response.status,
      definiteRejection: true,
    });
  }
  if (!response.ok) {
    await response.arrayBuffer().catch(() => {});
    throw new OpenWebUIHttpError(
      `Open WebUI at ${instance} answered HTTP ${response.status} for ${path}.`,
      {
        hint: "Check the instance's logs, then run the command again.",
        status: response.status,
        definiteRejection: response.status >= 400 && response.status < 500,
      },
    );
  }
  const text = await readBoundedText(response, instance, path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return parseConfig(parsed, instance);
}

/** Read the instance's OpenAI connection list (admin). */
export function readOpenAIConfig(instance: string, key: string): Promise<OpenAIConfig> {
  return call(instance, key, "/openai/config");
}

/** Replace the instance's OpenAI connection list (admin); resolves what it stored. */
export function writeOpenAIConfig(
  instance: string,
  key: string,
  config: OpenAIConfig,
): Promise<OpenAIConfig> {
  return call(instance, key, "/openai/config/update", config);
}
