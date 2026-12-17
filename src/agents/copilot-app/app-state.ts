// The app's own state beside its provider rows: the model new sessions
// start on (app_state), and whether its GitHub accounts have Copilot access
// (accounts). Both are undocumented and read from the live app (1.4.x).
//
// Every string read here comes from a file another process writes. None of
// it reaches a warning, a note, `model` or aiand's own state unless it is
// proven plain: a selection only as one of the model ids `on` itself wrote,
// a login only when it has the shape of a GitHub login, and the user's own
// pick is never shown and kept only when it is plain.
import { msg } from "../../cli/i18n.js";
import { queryCopilotSql, sqlString } from "./sqlite.js";

/**
 * Printable ASCII with no space: what a selection (`<row id>/<model id>`,
 * or the app's `auto`) and an ai& model id look like. Anything else (a
 * control, a bidi or tag character, any non-ASCII) is not a value aiand
 * shows or keeps.
 */
const PLAIN_VALUE = /^[\x21-\x7e]{1,512}$/;
export const isPlainValue = (value: unknown): value is string =>
  typeof value === "string" && PLAIN_VALUE.test(value);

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
  if (model === null || !isPlainValue(model)) return null;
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
 * The rows a pick can name: a selection is `<model_providers row id>/<model
 * id>` (GitHub's own models included, under the app's `github_copilot:` row),
 * or the app's `auto`. A pick naming no row is one the app falls back from
 * anyway, so it is never worth keeping.
 */
async function appProviderIds(dbPath: string): Promise<string[]> {
  const rows = await queryCopilotSql(dbPath, "SELECT id FROM model_providers;");
  return rows.map((row) => String(row.id));
}

/** True when `value` is a plain pick the app could start a session on, given its rows. */
const isAppPick = (value: unknown, providerIds: string[]): value is string =>
  isPlainValue(value) &&
  (value === "auto" || providerIds.some((id) => selectionModel(value, id) !== null));

/** What `on` records about the selection it wrote, for the next `on` and `off`. */
export type SelectionRecord = {
  /** The row `on` last wrote (it may since be gone from the app). */
  providerId?: string;
  /** The exact selection `on` wrote; kept across a `--model native` re-on. */
  selection?: string;
  /** The pick before `on`, plain or null (none, or not one aiand keeps). */
  previousSelectedModel?: string | null;
};

/**
 * True when `current` is a selection aiand made: the exact value `on`
 * wrote, or any selection naming a row of ours (`ids`, gone or not). The
 * app only ever names a row in a selection when someone picked one of its
 * models, and an ai& pick cannot outlive `off`, which deletes the row: so
 * what `off` hands back for it is the pick from before `on`.
 */
function selectionIsOurs(
  current: string | null,
  record: SelectionRecord | null | undefined,
  ids: string[],
): boolean {
  if (current === null) return false;
  if (record?.selection !== undefined && current === record.selection) return true;
  return ids.some((id) => selectionModel(current, id) !== null);
}

/**
 * The pick `off` should hand back, given what `on` finds now. A selection of
 * ours (even one naming a row the app has since removed, after which `on`
 * mints a new row) keeps the recorded pick. Anything else is the user's own
 * pick, made since the last `on`: kept only when it is plain and names a
 * row the app has now (or is `auto`), otherwise recorded as none, so `off`
 * leaves the app to fall back to its own default.
 */
export async function previousSelection(
  dbPath: string,
  current: string | null,
  providerId: string,
  record: SelectionRecord | null | undefined,
): Promise<string | null> {
  const ids = [providerId, ...(record?.providerId !== undefined ? [record.providerId] : [])];
  if (selectionIsOurs(current, record, ids)) return record?.previousSelectedModel ?? null;
  return isAppPick(current, await appProviderIds(dbPath)) ? current : null;
}

/**
 * The app_state change that hands the selected model back: only while the
 * selection is still ours (see `selectionIsOurs`). The pick `on` replaced
 * comes back while its row is still there (`ids` are about to go); with
 * none, the key goes and the app falls back to its own default. An ai&
 * model the user picked since `on` cannot stay, since its row goes with
 * `off`, so the note says it was replaced. A pick of another provider's
 * model, made since, is the user's: it stays, and the note says so without
 * quoting it.
 */
export async function restoreSelection(
  dbPath: string,
  ids: string[],
  record: SelectionRecord | null | undefined,
): Promise<{ sql: string[]; note?: string }> {
  if (!(await hasAppState(dbPath))) return { sql: [] };
  const current = await readSelectedModel(dbPath);
  const previous = record?.previousSelectedModel;
  if (selectionIsOurs(current, record, ids)) {
    const remaining = (await appProviderIds(dbPath)).filter((id) => !ids.includes(id));
    const restore = isAppPick(previous, remaining) ? previous : null;
    // Only a selection `on` wrote can have been changed since.
    const replaced = record?.selection !== undefined && current !== record.selection;
    return {
      sql: [
        restore !== null
          ? setSelectedModelSql(restore)
          : `DELETE FROM app_state WHERE key = ${sqlString(SELECTED_MODEL_KEY)};`,
      ],
      ...(replaced
        ? {
            note:
              restore !== null
                ? msg(
                    "put back the model the GitHub Copilot app started new sessions on before aiand copilot-app on, in place of the ai& model you picked since (ai& models go with off)",
                    "aiand copilot-app on のあとに選んだ ai& のモデルに代えて、on の前に GitHub Copilot アプリの新しいセッションで使っていたモデルに戻しました(ai& のモデルは off で削除されます)",
                  )
                : msg(
                    "cleared the ai& model you picked in the GitHub Copilot app after aiand copilot-app on (ai& models go with off); new sessions start on the app's own default",
                    "aiand copilot-app on のあとに GitHub Copilot アプリで選んだ ai& のモデルを解除しました(ai& のモデルは off で削除されます)。新しいセッションはアプリ自身の既定のモデルで始まります",
                  ),
          }
        : {}),
    };
  }
  // Only a selection `on` wrote can have been changed since.
  if (record?.selection === undefined || current === null || current === previous)
    return { sql: [] };
  return {
    sql: [],
    note: msg(
      "left the model the GitHub Copilot app starts new sessions on, because you picked another provider's model after aiand copilot-app on",
      "GitHub Copilot アプリで新しいセッションに使うモデルは、aiand copilot-app on のあとにご自身で別のプロバイダーのモデルを選んだものなので、そのまま残しました",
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
type Lacking = {
  /** Their names, or null when any is not a plain GitHub login. */
  logins: string[] | null;
  count: number;
  /** Some account lacking access is on github.com, where Copilot Free is offered. */
  github: boolean;
  /** Some account lacking access is on GitHub Enterprise Server, which offers seats only. */
  enterprise: boolean;
};
export type CopilotAccess =
  | { state: "enabled" }
  | ({ state: "none" } & Lacking)
  | ({ state: "partial" } & Lacking)
  | { state: "signed-out" }
  /** Accounts are signed in, but the app cached no access for any of them. */
  | { state: "unreadable" }
  /** An app too old (or too new) to tell, or a database that could not be read. */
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
      `SELECT login, kind, settings_json FROM accounts WHERE kind IN ${ACCOUNT_KINDS} ORDER BY rowid;`,
    );
    if (accounts.length === 0) return { state: "signed-out" };
    const access = accounts.map((row) => ({
      login: row.login,
      enterprise: row.kind === "github_enterprise_server",
      enabled: accountAccess(row.settings_json),
    }));
    const without = access.filter((a) => a.enabled === false);
    if (without.length === 0) {
      return access.some((a) => a.enabled === true)
        ? { state: "enabled" }
        : { state: "unreadable" };
    }
    const lacking: Lacking = {
      logins: nameable(without.map((a) => a.login)),
      count: without.length,
      github: without.some((a) => !a.enterprise),
      enterprise: without.some((a) => a.enterprise),
    };
    return without.length === access.length
      ? { state: "none", ...lacking }
      : { state: "partial", ...lacking };
  } catch {
    // Access is advice, never a reason for on or status to fail.
    return { state: "unknown" };
  }
}

/**
 * How to get access: Copilot Free on github.com; Enterprise Server offers
 * seats only. Accounts of both kinds without access get both.
 */
const getAccess = ({ github, enterprise }: Lacking): string =>
  github && enterprise
    ? msg(
        `For a github.com account, turn on Copilot Free (${COPILOT_FREE_URL}) or get a Copilot seat; for a GitHub Enterprise Server account, ask its administrator for a Copilot seat. Then reopen the app.`,
        `github.com のアカウントでは Copilot Free を有効にする(${COPILOT_FREE_URL})か Copilot のシートを取得し、GitHub Enterprise Server のアカウントでは管理者に Copilot のシートを依頼してください。そのあと、アプリを開き直してください。`,
      )
    : enterprise
      ? msg(
          "Ask your GitHub Enterprise Server administrator for a Copilot seat, then reopen the app.",
          "GitHub Enterprise Server の管理者に Copilot のシートを依頼してから、アプリを開き直してください。",
        )
      : msg(
          `Turn on Copilot Free (${COPILOT_FREE_URL}) or get a Copilot seat, then reopen the app.`,
          `Copilot Free を有効にする(${COPILOT_FREE_URL})か、Copilot のシートを取得してから、アプリを開き直してください。`,
        );

/**
 * What `on` and `status` say about Copilot access. Both say what the app
 * cached when it last ran, never a live check. `on` always says something
 * unless access is confirmed; `status` says something whenever signed-in
 * accounts lack access or their access could not be read, and stays quiet
 * only on an app that keeps no access at all.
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
            `When the GitHub Copilot app last checked, its GitHub account${who} had no Copilot access, so it will not start a session, even on ai&. ${getAccess(access)}`,
            `GitHub Copilot アプリが最後に確認した時点で、サインイン中の GitHub アカウント${whoJa}には Copilot のアクセス権がありませんでした。そのため、ai& を使う場合でもセッションを開始できません。${getAccess(access)}`,
          )
        : msg(
            `When the GitHub Copilot app last checked, none of its GitHub accounts${who} had Copilot access, so it will not start a session, even on ai&. ${getAccess(access)}`,
            `GitHub Copilot アプリが最後に確認した時点で、サインイン中のどの GitHub アカウント${whoJa}にも Copilot のアクセス権がありませんでした。そのため、ai& を使う場合でもセッションを開始できません。${getAccess(access)}`,
          );
    }
    case "partial": {
      const who = access.logins ? ` (${access.logins.join(", ")})` : "";
      const whoJa = access.logins ? `(${access.logins.join(", ")})` : "";
      return msg(
        `When the GitHub Copilot app last checked, ${access.count === 1 ? "one" : "some"} of its GitHub accounts${who} had no Copilot access. The app picks an account for each project, and a project that uses one without access will not start a session, even on ai&. ${getAccess(access)}`,
        `GitHub Copilot アプリが最後に確認した時点で、サインイン中の GitHub アカウントの一部${whoJa}に Copilot のアクセス権がありませんでした。アプリはプロジェクトごとにアカウントを選ぶため、アクセス権のないアカウントを使うプロジェクトでは、ai& を使う場合でもセッションを開始できません。${getAccess(access)}`,
      );
    }
    case "signed-out":
      return msg(
        "No GitHub account is signed in to the GitHub Copilot app. It needs one with Copilot access to start a session, even on ai&; Copilot Free is enough.",
        "GitHub Copilot アプリに GitHub アカウントがサインインしていません。ai& を使う場合でも、セッションを開始するには Copilot のアクセス権があるアカウントが必要です(Copilot Free で十分です)。",
      );
    case "unreadable":
      return msg(
        "aiand could not read whether the GitHub Copilot app's GitHub account has Copilot access. The app needs it to start a session, even on ai&; Copilot Free is enough.",
        "GitHub Copilot アプリの GitHub アカウントに Copilot のアクセス権があるかどうかを読み取れませんでした。ai& を使う場合でも、セッションを開始するにはアクセス権が必要です(Copilot Free で十分です)。",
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
