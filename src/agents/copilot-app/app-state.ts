// The app's own state beside its provider rows: the model new sessions
// start on (app_state), and whether its GitHub accounts have Copilot access
// (accounts). Both are undocumented and read from the live app (1.4.x).
//
// Every string read here comes from a file another process writes. None of
// it reaches a warning, a note or `model` unless it is proven plain: a
// selection only as one of the model ids `on` itself wrote, a login only
// when it has the shape of a GitHub login, and the user's own pick never.
import { msg } from "../../cli/i18n.js";
import { safeLine } from "../../cli/output.js";
import { queryCopilotSql, sqlString } from "./sqlite.js";

/**
 * The app_state key naming the model new sessions start on, as
 * `<provider row id>/<model id>`. The app writes it whenever the user picks
 * a model, and a new session opens on it; with none, or one naming a
 * provider that is gone, a new session opens on Copilot Fusion (GitHub's
 * own model routing), which never reaches ai&.
 */
const SELECTED_MODEL_KEY = "copilot-selected-model";

export const selectionFor = (providerId: string, model: string): string => `${providerId}/${model}`;

/** The model id in a selection naming `providerId`, or null when it names another provider. */
const selectionModel = (value: string | null, providerId: string): string | null =>
  value?.startsWith(`${providerId}/`) ? value.slice(providerId.length + 1) : null;

export async function hasAppState(dbPath: string): Promise<boolean> {
  const rows = await queryCopilotSql(
    dbPath,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_state';",
  );
  return rows.length === 1;
}

export async function readSelectedModel(dbPath: string): Promise<string | null> {
  if (!(await hasAppState(dbPath))) return null;
  const rows = await queryCopilotSql(
    dbPath,
    `SELECT value FROM app_state WHERE key = ${sqlString(SELECTED_MODEL_KEY)};`,
  );
  const value = rows[0]?.value;
  return typeof value === "string" ? value : null;
}

/**
 * The ai& model new sessions start on: the selection's model only when it is
 * one of the model rows `on` wrote under `providerId` (ids that already
 * passed the catalog's plain-line filter) and is itself a plain line. Any
 * other value, hostile bytes included, reads as no ai& model.
 */
export async function selectedAiandModel(
  dbPath: string,
  providerId: string,
): Promise<string | null> {
  const model = selectionModel(await readSelectedModel(dbPath), providerId);
  if (model === null || safeLine(model) !== model) return null;
  const rows = await queryCopilotSql(
    dbPath,
    `SELECT model_id FROM provider_models WHERE provider_id = ${sqlString(providerId)} AND model_id = ${sqlString(model)};`,
  );
  return rows.length === 1 ? model : null;
}

export function setSelectedModelSql(value: string): string {
  return `INSERT INTO app_state (key, value, updated_at) VALUES (${sqlString(SELECTED_MODEL_KEY)}, ${sqlString(value)}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;`;
}

/**
 * The pick `off` should hand back, given what `on` finds now. A selection
 * still naming the recorded row (even one the app has since removed, after
 * which `on` mints a new row) is ours: keep the recorded pick. One naming
 * the row about to be written, with no record naming it, has no pick to
 * give back. Anything else is the user's own pick, made since the last `on`.
 */
export function previousSelection(
  current: string | null,
  providerId: string,
  record: { providerId?: string; previousSelectedModel?: string | null } | null | undefined,
): string | null {
  if (record?.providerId !== undefined && selectionModel(current, record.providerId) !== null) {
    return record.previousSelectedModel ?? null;
  }
  if (selectionModel(current, providerId) !== null) return null;
  return current;
}

/**
 * The app_state change that hands the selected model back: only while it
 * still names one of our rows (`ids`, which may already be gone from the
 * app). The pick `on` replaced comes back; with none recorded, the key goes
 * and the app falls back to its own default. A pick the user made since is
 * theirs: it stays, and the note says so without quoting it.
 */
export async function restoreSelection(
  dbPath: string,
  ids: string[],
  previous: string | null | undefined,
): Promise<{ sql: string[]; note?: string }> {
  if (!(await hasAppState(dbPath))) return { sql: [] };
  const current = await readSelectedModel(dbPath);
  if (ids.some((id) => selectionModel(current, id) !== null)) {
    return {
      sql: [
        typeof previous === "string"
          ? setSelectedModelSql(previous)
          : `DELETE FROM app_state WHERE key = ${sqlString(SELECTED_MODEL_KEY)};`,
      ],
    };
  }
  // Only a selection `on` wrote (a recorded previous) can have been changed since.
  if (previous === undefined || current === null || current === previous) return { sql: [] };
  return {
    sql: [],
    note: msg(
      "left the model the GitHub Copilot app starts new sessions on, because you picked it after aiand copilot-app on",
      "GitHub Copilot アプリで新しいセッションに使うモデルは、aiand copilot-app on のあとにご自身で選んだものなので、そのまま残しました",
    ),
  };
}

const COPILOT_FREE_URL = "https://github.com/settings/copilot";

/**
 * Whether the GitHub accounts signed in to the app can start a session.
 * The app needs Copilot access (Copilot Free or a seat) even when every
 * request goes to a BYOK provider such as ai&: without it, it stops at a
 * subscription screen and refuses to start sessions. The app caches
 * `/copilot_internal/user`'s `copilot_app_enabled` per account as
 * `copilotAppEnabled` in accounts.settings_json, refreshed when it runs.
 * It can hold several accounts and picks one per project, so every
 * account counts, not just the default. Only login, kind and settings_json
 * are read; never the token columns.
 */
export type CopilotAccess =
  | { state: "enabled" }
  | { state: "none"; logins: string[] | null; count: number }
  | { state: "partial"; logins: string[] | null; count: number }
  | { state: "signed-out" }
  | { state: "unknown" };

const ACCOUNT_COLUMNS = ["login", "kind", "settings_json"];
/** The account kinds the app signs in with (github.com and GitHub Enterprise Server). */
const ACCOUNT_KINDS = "('github', 'github_enterprise_server')";
/**
 * What a login must look like to be named in a message: GitHub's own login
 * alphabet, plus `_` for Enterprise Managed Users and Enterprise Server.
 * Anything else is described without its name.
 */
const PLAIN_LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** One account's cached access: true, false, or undefined when it cannot tell. */
function accountAccess(settingsJson: unknown): boolean | undefined {
  try {
    const value = (JSON.parse(String(settingsJson ?? "{}")) as Record<string, unknown>)
      .copilotAppEnabled;
    return typeof value === "boolean" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The logins to name, or null when any of them is not a plain GitHub login. */
function nameable(logins: unknown[]): string[] | null {
  const names = logins.map((login) => (typeof login === "string" ? login : ""));
  return names.every((name) => PLAIN_LOGIN.test(name)) ? names : null;
}

export async function copilotAccess(dbPath: string): Promise<CopilotAccess> {
  try {
    const columns = await queryCopilotSql(
      dbPath,
      "SELECT name FROM pragma_table_info('accounts');",
    );
    const names = new Set(columns.map((row) => String(row.name)));
    if (!ACCOUNT_COLUMNS.every((name) => names.has(name))) return { state: "unknown" };
    const accounts = await queryCopilotSql(
      dbPath,
      `SELECT login, settings_json FROM accounts WHERE kind IN ${ACCOUNT_KINDS} ORDER BY rowid;`,
    );
    if (accounts.length === 0) return { state: "signed-out" };
    const access = accounts.map((row) => ({
      login: row.login,
      enabled: accountAccess(row.settings_json),
    }));
    const without = access.filter((a) => a.enabled === false);
    if (without.length === 0) {
      return access.some((a) => a.enabled === true) ? { state: "enabled" } : { state: "unknown" };
    }
    const logins = nameable(without.map((a) => a.login));
    return without.length === access.length
      ? { state: "none", logins, count: without.length }
      : { state: "partial", logins, count: without.length };
  } catch {
    // Access is advice, never a reason for on or status to fail.
    return { state: "unknown" };
  }
}

const getAccess = (): string =>
  msg(
    `Turn on Copilot Free (${COPILOT_FREE_URL}) or get a Copilot seat, then reopen the app.`,
    `Copilot Free を有効にする(${COPILOT_FREE_URL})か、Copilot のシートを取得してから、アプリを開き直してください。`,
  );

/**
 * What `on` and `status` say about Copilot access. Both say what the app
 * cached when it last ran, never a live check. `on` always says something
 * unless access is confirmed; `status` only a known problem.
 */
export function accessWarning(access: CopilotAccess, verb: "on" | "status"): string | undefined {
  switch (access.state) {
    case "enabled":
      return undefined;
    case "none": {
      const who = access.logins ? ` (${access.logins.join(", ")})` : "";
      const whoJa = access.logins ? `(${access.logins.join(", ")})` : "";
      return access.count === 1
        ? msg(
            `When the GitHub Copilot app last checked, its GitHub account${who} had no Copilot access, so it will not start a session, even on ai&. ${getAccess()}`,
            `GitHub Copilot アプリが最後に確認した時点で、サインイン中の GitHub アカウント${whoJa}には Copilot のアクセス権がありませんでした。そのため、ai& を使う場合でもセッションを開始できません。${getAccess()}`,
          )
        : msg(
            `When the GitHub Copilot app last checked, none of its GitHub accounts${who} had Copilot access, so it will not start a session, even on ai&. ${getAccess()}`,
            `GitHub Copilot アプリが最後に確認した時点で、サインイン中のどの GitHub アカウント${whoJa}にも Copilot のアクセス権がありませんでした。そのため、ai& を使う場合でもセッションを開始できません。${getAccess()}`,
          );
    }
    case "partial": {
      const who = access.logins ? ` (${access.logins.join(", ")})` : "";
      const whoJa = access.logins ? `(${access.logins.join(", ")})` : "";
      return msg(
        `When the GitHub Copilot app last checked, ${access.count === 1 ? "one" : "some"} of its GitHub accounts${who} had no Copilot access. The app picks an account for each project, and a project that uses one without access will not start a session, even on ai&. ${getAccess()}`,
        `GitHub Copilot アプリが最後に確認した時点で、サインイン中の GitHub アカウントの一部${whoJa}に Copilot のアクセス権がありませんでした。アプリはプロジェクトごとにアカウントを選ぶため、アクセス権のないアカウントを使うプロジェクトでは、ai& を使う場合でもセッションを開始できません。${getAccess()}`,
      );
    }
    case "signed-out":
      return msg(
        "No GitHub account is signed in to the GitHub Copilot app. It needs one with Copilot access to start a session, even on ai&; Copilot Free is enough.",
        "GitHub Copilot アプリに GitHub アカウントがサインインしていません。ai& を使う場合でも、セッションを開始するには Copilot のアクセス権があるアカウントが必要です(Copilot Free で十分です)。",
      );
    case "unknown":
      return verb === "on"
        ? msg(
            "The GitHub Copilot app needs Copilot access on its GitHub account, even though every request goes to ai&. Copilot Free is enough.",
            "GitHub Copilot アプリでは、すべてのリクエストが ai& に送られる場合でも、GitHub アカウントに Copilot のアクセス権が必要です(Copilot Free で十分です)。",
          )
        : undefined;
  }
}
