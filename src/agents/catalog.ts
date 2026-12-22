import { scryptSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { listModels, type Model } from "../api/models.js";
import { CliError, EXIT } from "../cli/errors.js";
import { msg } from "../cli/i18n.js";
import { safeLine } from "../cli/output.js";
import { configDir, writeFileAtomic } from "../config.js";
import { PRIVATE_FILE_MODE } from "../fsutil.js";
import { HOUR_MS } from "../time.js";

const CATALOG_CACHE_FILE = "model-catalog.json";
const SCOPED_CATALOG_CACHE_FILE = "model-catalog-scoped.json";
export const CATALOG_TTL_MS = 6 * HOUR_MS;

/** Vision-capable means the capability list contains "vision". */
export function visionLabel(model: Model): "vision" | "text-only" {
  return model.capabilities.includes("vision") ? "vision" : "text-only";
}

export function supportsToolCalling(model: Model): boolean {
  return model.capabilities.includes("tool_calling") || model.capabilities.includes("tools");
}

const positiveTokens = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * Smallest `effective_context_window` the CLI will honour from the catalog.
 * Claude Code reserves up to 33K tokens (min(max output, 20K) + 13K), OpenCode
 * reserves 20K, and Pi / Oh My Pi reserve 16,384; an effective window at or
 * below those reserves leaves no usable room before compaction. Models whose
 * own `context_window` is smaller still keep their `context_window`.
 */
const MIN_EFFECTIVE_CONTEXT_WINDOW = 40_000;

/**
 * The context an agent should let a session grow to on this model before it
 * compacts: the catalog's `effective_context_window` when the gateway
 * publishes a usable one, never above `context_window`, else the window
 * itself. Undefined when the catalog has no usable window.
 */
export function effectiveContextWindow(
  model: Pick<Model, "context_window" | "effective_context_window">,
): number | undefined {
  const window = model.context_window;
  if (!positiveTokens(window)) return undefined;
  const published = Object.hasOwn(model, "effective_context_window")
    ? model.effective_context_window
    : undefined;
  return positiveTokens(published) && published >= MIN_EFFECTIVE_CONTEXT_WINDOW
    ? Math.min(window, published)
    : window;
}

/** Keep only models that coding agents can use for tool calls, in catalog order. */
export function toolCallingCatalog(catalog: readonly Model[]): Model[] {
  return catalog.filter(supportsToolCalling);
}

// Curated non-Chinese fallback order, filtered through the live catalog so
// retired or disallowed ids are never written into an agent's config.
const PREFERRED_DEFAULTS = [
  "meta/muse-spark-open",
  "amazon-fmr/ergo",
  "google/gemma-4-31b-it",
  "openai/gpt-oss-120b",
  "motif-technologies/motif-3",
];

type CatalogCache = {
  fetchedAt: number;
  baseUrl: string;
  models: Model[];
  policyRestricted?: boolean;
};

export type ScopedCatalog = {
  models: Model[];
  policyRestricted: boolean;
  fromCache: boolean;
};

function catalogCachePath(): string {
  return join(configDir(), CATALOG_CACHE_FILE);
}

function scopedCatalogCachePath(): string {
  return join(configDir(), SCOPED_CATALOG_CACHE_FILE);
}

const SCOPE_SALT = "aiand-catalog-scope-v1";
const scopeMemo = new Map<string, string>();

/** Non-reversible cache key scope for an API key; never writes the key to disk. */
function scopeForKey(apiKey: string): string {
  const cached = scopeMemo.get(apiKey);
  if (cached !== undefined) return cached;
  const scope = `key:${scryptSync(apiKey, SCOPE_SALT, 8).toString("hex")}`;
  scopeMemo.set(apiKey, scope);
  return scope;
}

function scopedEntryKey(apiKey: string, baseUrl: string): string {
  return `${scopeForKey(apiKey)}|${baseUrl}`;
}

function parseCache(value: unknown): CatalogCache | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.fetchedAt !== "number" || !Number.isFinite(record.fetchedAt)) return null;
  if (typeof record.baseUrl !== "string" || record.baseUrl.length === 0) return null;
  if (!Array.isArray(record.models)) return null;
  const models: Model[] = [];
  for (const entry of record.models) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
    const model = entry as Record<string, unknown>;
    if (typeof model.id !== "string" || model.id.length === 0) return null;
    if (!Array.isArray(model.capabilities)) return null;
    if (!model.capabilities.every((cap) => typeof cap === "string")) return null;
    models.push(entry as Model);
  }
  return {
    fetchedAt: record.fetchedAt,
    baseUrl: record.baseUrl,
    models,
    ...(typeof record.policyRestricted === "boolean"
      ? { policyRestricted: record.policyRestricted }
      : {}),
  };
}

async function readScopedCacheMap(): Promise<Record<string, CatalogCache>> {
  try {
    const raw = await readFile(scopedCatalogCachePath(), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, CatalogCache> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const entry = parseCache(v);
      if (entry) out[k] = entry;
    }
    return out;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    if (error instanceof SyntaxError) return {};
    throw error;
  }
}

export async function readScopedCatalogCache(
  apiKey: string,
  baseUrl: string,
): Promise<ScopedCatalog | null> {
  const map = await readScopedCacheMap();
  const key = scopedEntryKey(apiKey, baseUrl);
  const entry = Object.hasOwn(map, key) ? map[key] : undefined;
  if (!entry || !isFresh(entry, baseUrl)) return null;
  return {
    models: withoutUnsafeIds(entry.models),
    policyRestricted: entry.policyRestricted === true,
    fromCache: true,
  };
}

export async function writeScopedCatalogCache(
  apiKey: string,
  baseUrl: string,
  models: Model[],
  policyRestricted = false,
): Promise<void> {
  const safe = withoutUnsafeIds(models);
  const existing = await readScopedCacheMap();
  const key = scopedEntryKey(apiKey, baseUrl);
  const current = Object.hasOwn(existing, key) ? existing[key] : undefined;
  // Avoid churning the cache file on disk when a fresh entry already holds the
  // exact same catalog and policy flag.
  if (
    current &&
    isFresh(current, baseUrl) &&
    (current.policyRestricted === true) === policyRestricted &&
    isDeepStrictEqual(current.models, safe)
  ) {
    return;
  }
  const next: Record<string, CatalogCache> = {};
  const now = Date.now();
  // Drop expired entries on write so stale scopes do not accumulate.
  for (const [k, entry] of Object.entries(existing)) {
    if (now - entry.fetchedAt < CATALOG_TTL_MS) next[k] = entry;
  }
  next[key] = {
    fetchedAt: now,
    baseUrl,
    models: safe,
    policyRestricted,
  };
  await writeFileAtomic(scopedCatalogCachePath(), `${JSON.stringify(next, null, 2)}\n`, {
    mode: PRIVATE_FILE_MODE,
  });
}

export function sanitizeCatalogModels(models: Model[]): Model[] {
  return withoutUnsafeIds(models);
}

/** Native pickers must be able to display the exact ID sent to the gateway. */
export function printableModelId(id: string): boolean {
  return !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/u.test(id);
}

async function readCache(): Promise<CatalogCache | null> {
  try {
    const raw = await readFile(catalogCachePath(), "utf8");
    return parseCache(JSON.parse(raw));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function isFresh(cache: CatalogCache, baseUrl: string): boolean {
  return cache.baseUrl === baseUrl && Date.now() - cache.fetchedAt < CATALOG_TTL_MS;
}

/**
 * Drop catalog entries whose id carries a control, escape or bidi character.
 * Ids flow into agent configs, banners, hints and warnings, so one that is not
 * a plain line is refused here rather than escaped at every place it is shown.
 */
function withoutUnsafeIds(models: Model[]): Model[] {
  const safe = models.filter(
    (model) => typeof model?.id === "string" && safeLine(model.id) === model.id,
  );
  if (safe.length < models.length && process.env.AIAND_DEBUG === "1") {
    process.stderr.write(
      `[aiand] ignored ${models.length - safe.length} catalog model(s) whose id has control characters\n`,
    );
  }
  return safe;
}

/**
 * The live /v1/models list, cached for 6h at <configDir>/model-catalog.json.
 * A fresh cache short-circuits the network entirely; a failed fetch does not
 * serve an expired cache. Entries with an unsafe id are dropped on the way in
 * and again on the way out of the cache, which anything can have written.
 */
export async function getCatalog(baseUrl: string): Promise<Model[]> {
  const cached = await readCache();
  if (cached && isFresh(cached, baseUrl)) return withoutUnsafeIds(cached.models);

  try {
    const models = withoutUnsafeIds(await listModels(null, baseUrl));
    const next: CatalogCache = { fetchedAt: Date.now(), baseUrl, models };
    await writeFileAtomic(catalogCachePath(), `${JSON.stringify(next, null, 2)}\n`, {
      mode: PRIVATE_FILE_MODE,
    });
    return models;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("Could not reach the model catalog.", {
      hint: "Check your network and retry.",
      exitCode: EXIT.ERROR,
    });
  }
}

/**
 * Refuse a model id that is not in the live catalog. `flag` is the CLI flag
 * named in the error (`--model`). Callers that accept the
 * literal `"native"` escape hatch must skip this check themselves.
 */
export function validateCatalogModel(catalog: Model[], id: string, flag = "--model"): void {
  if (catalog.some((entry) => entry.id === id)) return;
  throw new CliError(`${flag} "${id}" is not in the catalog.`, {
    hint: `Valid ids: ${catalog.map((entry) => entry.id).join(", ")}`,
  });
}

/** Refuse a model the signed-in organization catalog does not allow. */
export function validateAllowedCatalogModel(catalog: Model[], id: string, flag = "--model"): void {
  if (catalog.some((entry) => entry.id === id)) return;
  throw new CliError(
    msg(
      `${flag} "${id}" is not in the signed-in catalog.`,
      `${flag} "${id}" はサインイン中の組織カタログに含まれていません。`,
    ),
    {
      hint: msg(
        `Use an allowed id from \`aiand models\` instead of "${id}", or ask your organization's admin to allow "${id}".`,
        `"${id}" の代わりに \`aiand models\` で確認できる許可済みモデルを指定するか、組織の管理者に "${id}" の許可を依頼してください。`,
      ),
      exitCode: EXIT.ERROR,
    },
  );
}

/**
 * A model named in an agent's own args as its catalog id: the id itself, or
 * the `aiand/<id>` ref the agents' provider form uses. Anything else comes
 * back as given, for the caller's catalog check to refuse.
 */
export function servedModelId(catalog: readonly Pick<Model, "id">[], value: string): string {
  const has = (id: string): boolean => catalog.some((model) => model.id === id);
  if (has(value)) return value;
  const bare = value.startsWith(AGENT_PROVIDER_PREFIX)
    ? value.slice(AGENT_PROVIDER_PREFIX.length)
    : value;
  return has(bare) ? bare : value;
}

/** The provider id every adapter registers ai& under, as an agent model-ref prefix. */
const AGENT_PROVIDER_PREFIX = "aiand/";

/**
 * Pick the model written into agent configs: an explicit profile model wins
 * when it still exists in the catalog, then the curated default order, then
 * whatever the gateway lists first.
 */
/** `preferred` is an adapter's own order, tried ahead of the global one. */
export function resolveDefault(
  models: readonly Pick<Model, "id">[],
  profileModel?: string,
  preferred: readonly string[] = [],
): string {
  if (profileModel && models.some((model) => model.id === profileModel)) {
    return profileModel;
  }
  for (const candidate of [...preferred, ...PREFERRED_DEFAULTS]) {
    if (models.some((model) => model.id === candidate)) return candidate;
  }
  const first = models[0];
  if (!first) {
    throw new CliError("The model catalog is empty.", {
      hint: "The gateway listed no models; retry later or check the base URL.",
    });
  }
  return first.id;
}

/**
 * Effective model for one-shot inference: an explicit --model flag wins
 * as-is, otherwise resolve through the live catalog (profile model when
 * still listed, else the curated default).
 */
export async function resolveEffectiveModel(
  flag: string | undefined,
  baseUrl: string,
  profileModel?: string,
): Promise<string> {
  if (flag !== undefined) return flag;
  return resolveDefault(await getCatalog(baseUrl), profileModel);
}
