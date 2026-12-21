import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { Model } from "../../api/models.js";
import { safeLine } from "../../cli/output.js";
import { systemToolEnv } from "../../cli/spawn-env.js";
import { findWindowsExecutable, type PathLookup } from "../../cli/win-spawn.js";
import { PRIVATE_FILE_MODE, restrictToOwner } from "../../fsutil.js";
import { gitWorkTreeFor } from "../managed-file.js";

/**
 * SQLite access to the Copilot desktop app's provider store in data.db.
 *
 * The app (github.com/github/app) keeps BYOK providers in two tables whose
 * schema is undocumented and reverse-engineered (app issues #3602/#4249):
 *
 *   model_providers (id, name, type, settings_json, account_id, ...)
 *   provider_models (id, provider_id, model_id, wire_model, display_name,
 *                    max_prompt_tokens, max_output_tokens,
 *                    wire_api_override, supported_reasoning_efforts)
 *
 * Calls use the recorded provider id for reads and writes: the stable
 * `aiand-` id prefix is a naming convention, never ownership by itself.
 *
 * Two execution paths, tried in order: `node:sqlite` and the `sqlite3` CLI.
 * Both run a batch as one transaction, so a half-applied write is
 * impossible.
 */

let databaseSync: typeof DatabaseSync | null | undefined;

async function loadDatabaseSync(): Promise<typeof DatabaseSync | null> {
  if (databaseSync === undefined) {
    try {
      // Runtime-selected on purpose: node:sqlite is flag-free only on Node
      // >= 22.13 and the engines floor is 22.0.0 — a static import would
      // crash the CLI at load below that. The sqlite3 CLI is the fallback.
      const sqlite = await import("node:sqlite");
      databaseSync = sqlite.DatabaseSync;
    } catch {
      databaseSync = null;
    }
  }
  return databaseSync;
}

/**
 * What to spawn for the sqlite3 CLI, or null. On Windows it is resolved by our
 * PATH walk and spawned by absolute path, since a bare name would let libuv try
 * the current directory first. Only a real `sqlite3.exe` counts: spawnSync
 * cannot run a `.cmd` or `.bat` (CVE-2024-27980), and routing one through
 * cmd.exe would put the SQL on a command line. Asking for the `.exe` by name
 * also finds one that sits after a shim on PATH.
 */
export function sqlite3Command(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  lookup?: PathLookup,
): string | null {
  return platform === "win32" ? findWindowsExecutable("sqlite3.exe", env, lookup) : "sqlite3";
}

function runSqlite3(args: string[], options: SpawnSyncOptionsWithStringEncoding) {
  const command = sqlite3Command();
  if (command === null) {
    const error = Object.assign(new Error("spawn sqlite3 ENOENT"), { code: "ENOENT" });
    return { error, status: null, stdout: "", stderr: "" };
  }
  return spawnSync(command, args, { ...options, env: systemToolEnv() });
}

/** Escape a JS string into a SQL string literal body (single quotes doubled). */
export function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** A finite number as a SQL literal, else NULL. */
function sqlNumberOrNull(value: number | null): string {
  return value !== null && Number.isFinite(value) ? String(Math.trunc(value)) : "NULL";
}

/** A non-empty string as a quoted SQL literal, else NULL. */
function sqlTextOrNull(value: string | null | undefined): string {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? sqlString(text) : "NULL";
}

/** True for failures that mean the undocumented app schema moved under us. */
export function isCopilotSchemaError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /no such (?:table|column)|not a database/i.test(message);
}

/**
 * True when data.db could not be opened at all (mode 000, a locked-down
 * parent dir, ACLs). node:sqlite reports "unable to open database file";
 * the sqlite3 CLI and Node fs probes surface the errno text instead.
 */
export function isCopilotDbAccessError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /unable to open database file|EACCES|EPERM|permission denied/i.test(message);
}

/** Restrict only the provider database before a mutation exposes a key in it. */
export async function hardenCopilotDbPermissions(dbPath: string): Promise<void> {
  await chmod(dbPath, PRIVATE_FILE_MODE);
  await restrictToOwner(dbPath, { dir: false });
}

/** Execute a batch of statements as one atomic unit; any failure rolls back all. */
export async function execCopilotSql(dbPath: string, statements: string[]): Promise<void> {
  if (statements.length === 0) return;
  await hardenCopilotDbPermissions(dbPath);
  const Database = await loadDatabaseSync();
  if (Database) {
    const db = new Database(dbPath);
    try {
      db.exec("BEGIN");
      try {
        for (const statement of statements) db.exec(statement);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      db.close();
    }
    return;
  }
  // sqlite3 auto-commits per statement; the explicit BEGIN/COMMIT is what
  // makes the batch atomic, matching the node:sqlite path above. -bail stops
  // the shell at the first error so a mid-batch failure never reaches COMMIT.
  const result = runSqlite3(["-bail", dbPath], {
    input: `BEGIN;\n${statements.join("\n")}\nCOMMIT;`,
    encoding: "utf8",
  });
  if (result.error) throw new Error(`sqlite3 failed: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`sqlite3 exited ${result.status}: ${(result.stderr ?? "").trim()}`);
  }
}

/**
 * Rebuild data.db in place. A DELETE only unlinks rows: their bytes stay
 * readable in freed pages until the file is rewritten, so the session key
 * baked into settings_json must be VACUUM-ed away. VACUUM cannot run inside
 * a transaction — call it after the delete batch commits.
 */
export async function vacuumCopilotSql(dbPath: string): Promise<void> {
  const Database = await loadDatabaseSync();
  if (Database) {
    const db = new Database(dbPath);
    try {
      db.exec("VACUUM");
    } finally {
      db.close();
    }
    await hardenCopilotDbPermissions(dbPath);
    return;
  }
  const result = runSqlite3(["-bail", dbPath], { input: "VACUUM;", encoding: "utf8" });
  if (result.error) throw new Error(`sqlite3 failed: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`sqlite3 exited ${result.status}: ${(result.stderr ?? "").trim()}`);
  }
  await hardenCopilotDbPermissions(dbPath);
}

/** Run one SELECT and return object rows; legacy lookups treat a missing table as empty. */
export async function queryCopilotSql(
  dbPath: string,
  sql: string,
  options: { strictSchema?: boolean } = {},
): Promise<Record<string, string | number | null>[]> {
  if (!existsSync(dbPath)) return [];
  const Database = await loadDatabaseSync();
  if (Database) {
    const db = new Database(dbPath, { readOnly: true });
    try {
      return db.prepare(sql).all() as Record<string, string | number | null>[];
    } catch (error) {
      if (!options.strictSchema && /no such (?:table|column)/i.test((error as Error).message)) {
        return [];
      }
      throw error;
    } finally {
      db.close();
    }
  }
  const result = runSqlite3(["-json", dbPath, sql], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (!options.strictSchema && /no such (?:table|column)/i.test(result.stderr ?? "")) return [];
    throw new Error(`sqlite3 exited ${result.status}: ${(result.stderr ?? "").trim()}`);
  }
  const text = result.stdout.trim();
  return text ? (JSON.parse(text) as Record<string, string | number | null>[]) : [];
}

/** Stable prefix for newly generated provider ids, not an ownership proof by itself. */
export const COPILOT_APP_PROVIDER_PREFIX = "aiand-";

/** A fresh owned provider id. */
export function newCopilotProviderId(): string {
  return `${COPILOT_APP_PROVIDER_PREFIX}${randomUUID()}`;
}

/** True when `id` is a non-empty string with our prefix and no NUL bytes. */
export function isCopilotProviderId(id: unknown): id is string {
  return typeof id === "string" && id.startsWith(COPILOT_APP_PROVIDER_PREFIX) && !id.includes("\0");
}

/** One catalog model rendered for the app's provider_models row shape. */
export type CopilotAppModel = {
  id: string;
  name: string;
  maxPromptTokens: number;
  maxOutputTokens: number | null;
  /** JSON text of the effort list; the app hides its picker for NULL. */
  reasoningEfforts: string;
};

/**
 * The app sends max_output_tokens as max_tokens, and the gateway rejects a
 * prompt plus max_tokens over the context window, so the two share it.
 * Output takes at most half, because a catalog cap can equal the whole
 * window and leave the prompt nothing. A missing or sub-1 cap writes NULL.
 */
function tokenBudget(model: Model): Pick<CopilotAppModel, "maxPromptTokens" | "maxOutputTokens"> {
  const cap = model.max_output_tokens;
  const output =
    typeof cap === "number" && cap >= 1 ? Math.min(cap, Math.floor(model.context_window / 2)) : 0;
  return {
    maxPromptTokens: model.context_window - output,
    maxOutputTokens: output >= 1 ? output : null,
  };
}

/** Render only the app-specific values; enable preserves the catalog insertion order. */
export function copilotAppModels(catalog: readonly Model[]): CopilotAppModel[] {
  return catalog.map((model) => ({
    id: model.id,
    name: model.name,
    ...tokenBudget(model),
    // NULL hides the app's effort picker (live-app finding); an empty
    // JSON array is the honest "no efforts" answer.
    reasoningEfforts: JSON.stringify(model.reasoning_efforts ?? []),
  }));
}

/** The provider_models INSERT for one model; the column list lives here only. */
export function copilotModelInsert(providerId: string, model: CopilotAppModel): string {
  return `INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name, max_prompt_tokens, max_output_tokens, wire_api_override, supported_reasoning_efforts) VALUES (${sqlString(randomUUID())}, ${sqlString(providerId)}, ${sqlString(model.id)}, ${sqlString(model.id)}, ${sqlString(model.name)}, ${sqlNumberOrNull(model.maxPromptTokens)}, ${sqlNumberOrNull(model.maxOutputTokens)}, ${sqlString("completions")}, ${sqlTextOrNull(model.reasoningEfforts)});`;
}

/** Stable picker columns only: generated row ids and timestamps never participate. */
export async function readCopilotAppModels(
  dbPath: string,
  providerId: string,
): Promise<Record<string, string | number | null>[]> {
  return queryCopilotSql(
    dbPath,
    `SELECT model_id, wire_model, display_name, max_prompt_tokens, max_output_tokens, wire_api_override, supported_reasoning_efforts FROM provider_models WHERE provider_id = ${sqlString(providerId)} ORDER BY model_id;`,
    { strictSchema: true },
  );
}

function copilotModelReplacement(providerId: string, models: readonly CopilotAppModel[]): string[] {
  return [
    `DELETE FROM provider_models WHERE provider_id = ${sqlString(providerId)};`,
    ...models.map((model) => copilotModelInsert(providerId, model)),
  ];
}

/** Replace exactly one owned provider's picker in one transaction; no bearer data moves. */
export async function replaceCopilotAppModels(
  dbPath: string,
  providerId: string,
  models: readonly CopilotAppModel[],
): Promise<void> {
  const parent = resolve(dirname(dbPath));
  const expectedParent =
    process.platform === "darwin" && /^\/(?:var|tmp)(?:\/|$)/.test(parent)
      ? `/private${parent}`
      : parent;
  const [database, directory, realParent] = await Promise.all([
    lstat(dbPath),
    lstat(parent),
    realpath(parent),
  ]);
  if (
    !database.isFile() ||
    database.nlink !== 1 ||
    !directory.isDirectory() ||
    (realParent !== parent && realParent !== expectedParent)
  ) {
    throw new Error("The Copilot app's provider database is not a regular file.");
  }
  if ((await gitWorkTreeFor(dbPath)) !== null) {
    throw new Error("The Copilot app's provider database is inside a git work tree.");
  }
  await execCopilotSql(dbPath, copilotModelReplacement(providerId, models));
}

type PickerRow = {
  model_id: string;
  wire_model: string | null;
  display_name: string;
  max_prompt_tokens: number | null;
  max_output_tokens: number | null;
  wire_api_override: string | null;
  supported_reasoning_efforts: string | null;
};

function stringColumn(
  row: Record<string, string | number | null>,
  column: keyof PickerRow,
  nullable = false,
): string | null {
  const value = row[column];
  if (typeof value === "string" || (nullable && value === null)) return value;
  throw new Error(`The owned Copilot app model has a malformed ${column} value.`);
}

function numberColumn(
  row: Record<string, string | number | null>,
  column: "max_prompt_tokens" | "max_output_tokens",
): number | null {
  const value = row[column];
  if (value === null || (typeof value === "number" && Number.isFinite(value))) return value;
  throw new Error(`The owned Copilot app model has a malformed ${column} value.`);
}

function storedNumber(value: number | null): number | null {
  return value !== null && Number.isFinite(value) ? Math.trunc(value) : null;
}

function desiredPickerRows(catalog: readonly Model[]): PickerRow[] {
  return copilotAppModels(catalog)
    .map((model) => ({
      model_id: model.id,
      wire_model: model.id,
      display_name: model.name,
      max_prompt_tokens: storedNumber(model.maxPromptTokens),
      max_output_tokens: storedNumber(model.maxOutputTokens),
      wire_api_override: "completions",
      supported_reasoning_efforts: model.reasoningEfforts.trim() || null,
    }))
    .sort((a, b) => a.model_id.localeCompare(b.model_id));
}

const UNPRINTABLE_ALL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}\u{e0000}-\u{e007f}]/gu;

/** Strip escape sequences, control, bidi, format, private-use, and Unicode tag characters. */
export function cleanPickerText(value: string): string {
  return safeLine(value).replace(UNPRINTABLE_ALL, "");
}

/** Compare stable picked values; only read-only reporting may skip metadata validation. */
export function compareCopilotAppModels(
  rows: Record<string, string | number | null>[],
  catalog: readonly Model[],
  validateMetadata = true,
): { disallowedModels: string[]; stale: boolean } {
  const identified = rows
    .map((row) => {
      const modelId = stringColumn(row, "model_id");
      if (!modelId?.trim()) {
        throw new Error("The owned Copilot app model has a malformed model_id value.");
      }
      return { row, modelId };
    })
    .sort((a, b) => a.modelId.localeCompare(b.modelId));
  const allowed = new Set(catalog.map((model) => model.id));
  const disallowedModels = identified
    .filter(({ modelId }) => !allowed.has(modelId))
    .map(({ modelId }) => modelId);
  if (!validateMetadata && disallowedModels.length > 0) return { disallowedModels, stale: true };
  const current: PickerRow[] = identified.map(({ row, modelId }) => ({
    model_id: modelId,
    wire_model: stringColumn(row, "wire_model", true),
    display_name: stringColumn(row, "display_name")!,
    max_prompt_tokens: numberColumn(row, "max_prompt_tokens"),
    max_output_tokens: numberColumn(row, "max_output_tokens"),
    wire_api_override: stringColumn(row, "wire_api_override", true),
    supported_reasoning_efforts: stringColumn(row, "supported_reasoning_efforts", true),
  }));
  const desired = desiredPickerRows(catalog);
  return {
    disallowedModels,
    stale: disallowedModels.length > 0 || !isDeepStrictEqual(current, desired),
  };
}
