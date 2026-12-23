import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { Model } from "../../api/models.js";
import { systemToolEnv } from "../../cli/spawn-env.js";
import { findWindowsExecutable, type PathLookup } from "../../cli/win-spawn.js";
import { PRIVATE_FILE_MODE, restrictToOwner } from "../../fsutil.js";
import { cleanPickerText, isSafeModelId } from "../copilot/picker-text.js";
import { gitWorkTreeFor } from "../managed-file.js";

export { cleanPickerText };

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
let databaseSyncLoad: Promise<typeof DatabaseSync | null> | undefined;

/** True for Node 22's experimental node:sqlite warning that would pollute --json stderr. */
function isSqliteExperimentalWarning(warning: unknown, type?: unknown): boolean {
  const name =
    typeof type === "string"
      ? type
      : typeof type === "object" && type !== null && "type" in type
        ? String((type as { type?: unknown }).type ?? "")
        : warning instanceof Error
          ? warning.name
          : "";
  const message = warning instanceof Error ? warning.message : String(warning ?? "");
  return name === "ExperimentalWarning" && /^SQLite is an experimental feature\b/i.test(message);
}

/** Run `fn` while dropping only Node's SQLite ExperimentalWarning from stderr. */
export async function withSqliteWarningSuppressed<T>(fn: () => Promise<T>): Promise<T> {
  const originalEmitWarning = process.emitWarning;
  const originalListeners = process.listeners("warning");
  const filterWarning = (warning: Error): void => {
    if (isSqliteExperimentalWarning(warning)) return;
    for (const listener of originalListeners) {
      (listener as (w: Error) => void).call(process, warning);
    }
  };
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    if (isSqliteExperimentalWarning(warning, args[0])) return;
    return (originalEmitWarning as (...params: unknown[]) => void).call(process, warning, ...args);
  }) as typeof process.emitWarning;
  if (originalListeners.length > 0) {
    for (const listener of originalListeners) {
      process.removeListener("warning", listener as (...args: unknown[]) => void);
    }
    process.prependListener("warning", filterWarning);
  }
  try {
    return await fn();
  } finally {
    // Drain any warning queued via process.nextTick during import before restoring listeners.
    await new Promise<void>((resolve) => process.nextTick(resolve));
    if (process.emitWarning !== originalEmitWarning) {
      process.emitWarning = originalEmitWarning;
    }
    if (originalListeners.length > 0) {
      process.removeListener("warning", filterWarning);
      for (let i = originalListeners.length - 1; i >= 0; i -= 1) {
        process.prependListener("warning", originalListeners[i] as (...args: unknown[]) => void);
      }
    }
  }
}

async function loadDatabaseSync(): Promise<typeof DatabaseSync | null> {
  if (databaseSync !== undefined) return databaseSync;
  databaseSyncLoad ??= withSqliteWarningSuppressed(async () => {
    try {
      // Runtime-selected on purpose: node:sqlite is flag-free only on Node
      // >= 22.13 and the engines floor is 22.0.0 — a static import would
      // crash the CLI at load below that. The sqlite3 CLI is the fallback.
      const sqlite = await import("node:sqlite");
      return sqlite.DatabaseSync;
    } catch {
      return null;
    }
  }).then((loaded) => {
    databaseSync = loaded;
    return loaded;
  });
  return databaseSyncLoad;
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

/**
 * Escape a JS string into a single-line SQL string literal. Rejects NUL bytes
 * (which truncate C strings in sqlite3 and node:sqlite) and hex-encodes CR/LF
 * so sqlite3 CLI stdin never splits a literal across lines.
 */
export function sqlString(value: string): string {
  if (value.includes("\0")) {
    throw new Error("SQL string literal cannot contain NUL bytes.");
  }
  if (/[\r\n]/.test(value)) {
    return `CAST(X'${Buffer.from(value, "utf8").toString("hex")}' AS TEXT)`;
  }
  return `'${value.replaceAll("'", "''")}'`;
}

/** A bound parameter accepted by execCopilotSql / queryCopilotSql. */
type SqlParam = string | number | null;

/** Either a raw SQL string or a `?`-parameterized statement. */
type SqlStatement = string | { sql: string; params: readonly SqlParam[] };

/** A finite number as a SQL literal, else NULL. */
function sqlNumberOrNull(value: number | null): string {
  return value !== null && Number.isFinite(value) ? String(Math.trunc(value)) : "NULL";
}

function assertNoNulSql(sql: string): void {
  if (sql.includes("\0")) {
    throw new Error("SQL statement cannot contain NUL bytes.");
  }
}

function normalizeSqlParams(params: readonly SqlParam[]): SqlParam[] {
  return params.map((value) => {
    if (value === null) return null;
    if (typeof value === "number") return storedNumber(value);
    if (value.includes("\0")) {
      throw new Error("SQL parameter cannot contain NUL bytes.");
    }
    return value;
  });
}

function sqlParamLiteral(value: SqlParam): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return sqlNumberOrNull(value);
  return sqlString(value);
}

function renderSqlStatement(statement: SqlStatement): string {
  if (typeof statement === "string") {
    assertNoNulSql(statement);
    return statement;
  }
  assertNoNulSql(statement.sql);
  const params = normalizeSqlParams(statement.params);
  let index = 0;
  const rendered = statement.sql.replace(/\?/g, () => {
    if (index >= params.length) {
      throw new Error("SQL statement has more placeholders than parameters.");
    }
    return sqlParamLiteral(params[index++]!);
  });
  if (index !== params.length) {
    throw new Error("SQL statement has unused parameters.");
  }
  return rendered;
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
export async function execCopilotSql(dbPath: string, statements: SqlStatement[]): Promise<void> {
  if (statements.length === 0) return;
  for (const statement of statements) {
    if (typeof statement === "string") assertNoNulSql(statement);
    else {
      assertNoNulSql(statement.sql);
      normalizeSqlParams(statement.params);
    }
  }
  await hardenCopilotDbPermissions(dbPath);
  const Database = await loadDatabaseSync();
  if (Database) {
    const db = new Database(dbPath);
    try {
      db.exec("PRAGMA trusted_schema = OFF;");
      db.exec("BEGIN");
      try {
        for (const statement of statements) {
          if (typeof statement === "string") {
            db.exec(statement);
          } else {
            db.prepare(statement.sql).run(...normalizeSqlParams(statement.params));
          }
        }
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {}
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
  const rendered = statements.map(renderSqlStatement);
  const result = runSqlite3(["-batch", "-bail", resolve(dbPath)], {
    input: `PRAGMA trusted_schema = OFF;\nBEGIN;\n${rendered.join("\n")}\nCOMMIT;`,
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
      db.exec("PRAGMA trusted_schema = OFF;");
      db.exec("VACUUM");
    } finally {
      db.close();
    }
    await hardenCopilotDbPermissions(dbPath);
    return;
  }
  const result = runSqlite3(["-batch", "-bail", resolve(dbPath)], {
    input: "PRAGMA trusted_schema = OFF;\nVACUUM;",
    encoding: "utf8",
  });
  if (result.error) throw new Error(`sqlite3 failed: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`sqlite3 exited ${result.status}: ${(result.stderr ?? "").trim()}`);
  }
  await hardenCopilotDbPermissions(dbPath);
}

/** Run one SELECT and return object rows; legacy lookups treat a missing table as empty. */
export async function queryCopilotSql(
  dbPath: string,
  sql: SqlStatement,
  options: { strictSchema?: boolean } = {},
): Promise<Record<string, string | number | null>[]> {
  if (!existsSync(dbPath)) return [];
  const Database = await loadDatabaseSync();
  if (Database) {
    const db = new Database(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA trusted_schema = OFF;");
      if (typeof sql === "string") {
        assertNoNulSql(sql);
        return db.prepare(sql).all() as Record<string, string | number | null>[];
      }
      assertNoNulSql(sql.sql);
      return db.prepare(sql.sql).all(...normalizeSqlParams(sql.params)) as Record<
        string,
        string | number | null
      >[];
    } catch (error) {
      if (!options.strictSchema && /no such (?:table|column)/i.test((error as Error).message)) {
        return [];
      }
      throw error;
    } finally {
      db.close();
    }
  }
  const rendered = renderSqlStatement(sql);
  const result = runSqlite3(
    ["-batch", "-json", resolve(dbPath), `PRAGMA trusted_schema = OFF; ${rendered}`],
    {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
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

const COPILOT_PROVIDER_ID = /^aiand-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when `id` has the `aiand-<uuid>` format generated by newCopilotProviderId(). */
export function isCopilotProviderId(id: unknown): id is string {
  return typeof id === "string" && COPILOT_PROVIDER_ID.test(id);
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
  const window =
    typeof model.context_window === "number" &&
    Number.isFinite(model.context_window) &&
    model.context_window > 0
      ? Math.trunc(model.context_window)
      : 0;
  const cap = model.max_output_tokens;
  const output =
    typeof cap === "number" && Number.isFinite(cap) && cap >= 1
      ? Math.min(Math.trunc(cap), Math.floor(window / 2))
      : 0;
  return {
    maxPromptTokens: window - output,
    maxOutputTokens: output >= 1 ? output : null,
  };
}

/** Render only the app-specific values; enable preserves the catalog insertion order. */
export function copilotAppModels(catalog: readonly Model[]): CopilotAppModel[] {
  const seen = new Set<string>();
  const out: CopilotAppModel[] = [];
  for (const model of catalog) {
    if (!isSafeModelId(model?.id) || seen.has(model.id)) continue;
    seen.add(model.id);
    const name = cleanPickerText(typeof model.name === "string" ? model.name : "") || model.id;
    const efforts = Array.isArray(model.reasoning_efforts)
      ? model.reasoning_efforts.filter(
          (effort): effort is string =>
            typeof effort === "string" &&
            effort.length > 0 &&
            effort.length <= 64 &&
            cleanPickerText(effort) === effort,
        )
      : [];
    out.push({
      id: model.id,
      name,
      ...tokenBudget(model),
      // NULL hides the app's effort picker (live-app finding); an empty
      // JSON array is the honest "no efforts" answer.
      reasoningEfforts: JSON.stringify(efforts),
    });
  }
  return out;
}

/** The provider_models INSERT for one model; the column list lives here only. */
export function copilotModelInsert(providerId: string, model: CopilotAppModel): SqlStatement {
  if (!isCopilotProviderId(providerId)) {
    throw new Error("Invalid Copilot app provider id.");
  }
  if (!isSafeModelId(model.id)) {
    throw new Error("Invalid Copilot app model id.");
  }
  if (
    typeof model.name !== "string" ||
    typeof model.reasoningEfforts !== "string" ||
    model.name.includes("\0") ||
    model.reasoningEfforts.includes("\0")
  ) {
    throw new Error("Copilot app model fields cannot contain NUL bytes.");
  }
  const displayName = cleanPickerText(model.name) || model.id;
  const reasoningEfforts = model.reasoningEfforts.trim();
  return {
    sql: "INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name, max_prompt_tokens, max_output_tokens, wire_api_override, supported_reasoning_efforts) VALUES (?, ?, ?, ?, ?, ?, ?, 'completions', ?);",
    params: [
      randomUUID(),
      providerId,
      model.id,
      model.id,
      displayName,
      storedNumber(model.maxPromptTokens),
      storedNumber(model.maxOutputTokens),
      reasoningEfforts || null,
    ],
  };
}

/** Stable picker columns only: generated row ids and timestamps never participate. */
export async function readCopilotAppModels(
  dbPath: string,
  providerId: string,
): Promise<Record<string, string | number | null>[]> {
  if (!isCopilotProviderId(providerId)) {
    throw new Error("Invalid Copilot app provider id.");
  }
  return queryCopilotSql(
    dbPath,
    {
      sql: "SELECT model_id, wire_model, display_name, max_prompt_tokens, max_output_tokens, wire_api_override, supported_reasoning_efforts FROM provider_models WHERE provider_id = ? ORDER BY model_id;",
      params: [providerId],
    },
    { strictSchema: true },
  );
}

function copilotModelReplacement(
  providerId: string,
  models: readonly CopilotAppModel[],
): SqlStatement[] {
  if (!isCopilotProviderId(providerId)) {
    throw new Error("Invalid Copilot app provider id.");
  }
  return [
    { sql: "DELETE FROM provider_models WHERE provider_id = ?;", params: [providerId] },
    ...models.map((model) => copilotModelInsert(providerId, model)),
  ];
}

function isOwnedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== "function" || uid === process.getuid();
}

export async function assertRegularSidecars(dbPath: string): Promise<void> {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      const sidecar = await lstat(`${dbPath}${suffix}`);
      if (!sidecar.isFile() || sidecar.nlink !== 1 || !isOwnedByCurrentUser(sidecar.uid)) {
        throw new Error("The Copilot app's provider database sidecar is not a regular file.");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
}

/** Replace exactly one owned provider's picker in one transaction; no bearer data moves. */
export async function replaceCopilotAppModels(
  dbPath: string,
  providerId: string,
  models: readonly CopilotAppModel[],
): Promise<void> {
  if (!isCopilotProviderId(providerId)) {
    throw new Error("Invalid Copilot app provider id.");
  }
  const parent = resolve(dirname(dbPath));
  const expectedParent =
    process.platform === "darwin" && /^\/(?:var|tmp)(?:\/|$)/.test(parent)
      ? `/private${parent}`
      : parent;
  const [database, directory, realParent, realDb] = await Promise.all([
    lstat(dbPath),
    lstat(parent),
    realpath(parent),
    realpath(dbPath),
  ]);
  if (
    !database.isFile() ||
    database.nlink !== 1 ||
    !isOwnedByCurrentUser(database.uid) ||
    !directory.isDirectory() ||
    !isOwnedByCurrentUser(directory.uid) ||
    (realParent !== parent && realParent !== expectedParent) ||
    realDb !== join(realParent, basename(dbPath))
  ) {
    throw new Error("The Copilot app's provider database is not a regular file.");
  }
  await assertRegularSidecars(realDb);
  if ((await gitWorkTreeFor(realDb)) !== null) {
    throw new Error("The Copilot app's provider database is inside a git work tree.");
  }
  await execCopilotSql(realDb, copilotModelReplacement(providerId, models));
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
  const value = Object.hasOwn(row, column) ? row[column] : undefined;
  if (typeof value === "string" || (nullable && value === null)) return value;
  throw new Error(`The owned Copilot app model has a malformed ${column} value.`);
}

function numberColumn(
  row: Record<string, string | number | null>,
  column: "max_prompt_tokens" | "max_output_tokens",
): number | null {
  const value = Object.hasOwn(row, column) ? row[column] : undefined;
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
  const desired = desiredPickerRows(catalog);
  const allowed = new Set(desired.map((row) => row.model_id));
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
  return {
    disallowedModels,
    stale: disallowedModels.length > 0 || !isDeepStrictEqual(current, desired),
  };
}
