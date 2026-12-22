import { toolCallingCatalog } from "../agents/catalog.js";
import {
  type AgentCompliance,
  buildComplianceContext,
  inspectAllCompliance,
} from "../agents/compliance.js";
import { formatDriftNotice } from "../agents/drift-ui.js";
import { AGENTS, findAgent } from "../agents/registry.js";
import { type AgentStatusResult, agentStatus, resolveSignedInCatalog } from "../agents/setup.js";
import type { AgentAdapter, DetectResult } from "../agents/types.js";
import { authStatus } from "../auth/identity.js";
import { requireSessionKey } from "../auth/session.js";
import { bool, parse, str } from "../cli/args.js";
import { CliError, EXIT } from "../cli/errors.js";
import { isJa, msg } from "../cli/i18n.js";
import {
  err,
  fields,
  json,
  out,
  printNotes,
  safeLine,
  style,
  styled,
  table,
} from "../cli/output.js";
import { resolveVerbosity, type Verbosity } from "../cli/verbosity.js";
import { resolveProfile } from "../config.js";
import { applyManagedBaseUrl } from "../endpoint-policy.js";
import { type LoadedPolicy, readManagedPolicy } from "../policy.js";
import { stateLabel } from "./agent.js";

const STATUS_CATALOG_TIMEOUT_MS = 3_000;

export const help = `${style.bold("aiand status")} -- sign-in state at a glance

Usage
  aiand status [options]

Options
      --json              machine-readable output
      --local             read the cached identity without calling the API
      --verbose           show full compliance and slot breakdown for wired agents
  -q, --quiet             minimal notices
      --profile <name>    inspect a specific profile
  -h, --help              show this help

Exit codes
  0  signed in, or the gateway could not be reached (sign-in unknown,
     so scripts must not treat it as signed out)
  1  not signed in

Shows who you are signed in as, where the active key comes from, which
storage tier holds it, and whether coding agents are wired to ai&.`;

export function statusHelp(): string {
  if (!isJa()) return help;
  return `${style.bold("aiand status")} -- サインイン状態とエージェント設定を確認する

使い方
  aiand status [options]

オプション
      --json              機械可読な JSON 出力
      --local             API を呼ばずにキャッシュ済みアカウント情報を読む
      --verbose           設定済みエージェントの全スロットとポリシー内訳を表示
  -q, --quiet             最小限の通知のみ表示
      --profile <name>    対象プロファイルを指定
      --lang <en|ja>      表示言語を指定（en または ja）
  -h, --help              ヘルプを表示

終了コード
  0  サインイン済み、またはゲートウェイ未到達（障害時にスクリプトを誤終了させないため）
  1  サインアウト中

サインイン中のアカウント、キーの取得元、保存ティア、各コーディングエージェントの
ai& 接続状態およびモデルポリシー適合状況を表示します。`;
}

export async function run(
  argv: string[],
  readPolicy: () => Promise<LoadedPolicy> = readManagedPolicy,
): Promise<void> {
  const parsed = parse(argv, {
    local: { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
    quiet: { type: "boolean", short: "q", default: false },
  });
  if (bool(parsed, "help")) return out(statusHelp());
  if (parsed.positionals.length > 0) {
    throw new CliError(
      msg(
        `Unknown argument "${parsed.positionals[0]}".`,
        `不明な引数 "${parsed.positionals[0]}" です。`,
      ),
      {
        hint: msg(
          "Run `aiand status --help` to see its flags.",
          "オプション一覧は `aiand status --help` で確認できます。",
        ),
      },
    );
  }

  const policy = await readPolicy();
  const profileName = str(parsed, "profile");
  applyManagedBaseUrl(policy);
  const profile = resolveProfile(profileName);
  const verbosity = resolveVerbosity({
    flagQuiet: bool(parsed, "quiet"),
    flagVerbose: bool(parsed, "verbose"),
    policyVerbosity: policy.settings.verbosity,
    profileVerbosity: profile.verbosity,
  });
  const local = bool(parsed, "local");
  const [auth, agents] = await Promise.all([
    authStatus({
      profile: profileName,
      local,
    }),
    Promise.all(AGENTS.map((adapter) => agentStatusRow(adapter))),
  ]);

  if (!local && auth.signed_in && auth.reachable && agents.some((a) => a.state === "on")) {
    const complianceMap = await fetchComplianceMap(profileName, profile.apiUrl, policy);
    if (complianceMap) {
      for (const agent of agents) {
        const compliance = complianceMap.get(agent.agent);
        if (compliance) agent.compliance = compliance;
      }
    }
  }

  if (bool(parsed, "json")) {
    json({ version: 1, auth, agents, locks: policy.sources });
    // Set the exit code and return rather than throw, so stdout stays pure
    // JSON. Only a reachable signed-out profile exits 1.
    if (!auth.signed_in && auth.reachable) process.exitCode = EXIT.ERROR;
    return;
  }

  if (!auth.reachable) {
    // Present-but-unreachable: exit 0 so scripts gating on this command do
    // not false-fail during an outage. The key is unverified, not absent.
    out(style.yellow(msg("Gateway unreachable.", "ゲートウェイに接続できません。")));
    err(
      style.dim(
        auth.reason
          ? safeLine(auth.reason)
          : msg("Check your network and retry.", "ネットワーク接続を確認して再試行してください。"),
      ),
    );
    printManagedPolicy(policy);
    printAgents(agents, verbosity);
    return;
  }

  if (!auth.signed_in) {
    out(style.yellow(msg("Not signed in.", "サインインしていません。")));
    err(
      style.dim(
        auth.reason
          ? safeLine(auth.reason)
          : msg("Run `aiand login` first.", "先に `aiand login` を実行してください。"),
      ),
    );
    printManagedPolicy(policy);
    printAgents(agents, verbosity);
    process.exitCode = EXIT.ERROR;
    return;
  }

  fields([
    [msg("email", "メール"), auth.email || styled(style.dim, msg("unknown", "不明"))],
    [msg("org", "組織"), auth.org || styled(style.dim, msg("none", "なし"))],
    [msg("profile", "プロファイル"), auth.profile],
    [msg("key", "キー"), styled(style.dim, auth.key ?? msg("unknown", "不明"))],
    [msg("source", "取得元"), styled(style.dim, auth.source ?? msg("unknown", "不明"))],
    [msg("storage", "保存先"), styled(style.dim, auth.storage ?? msg("unknown", "不明"))],
  ]);
  if (auth.storage_notice) {
    err(style.yellow(msg(`Note: ${auth.storage_notice}`, `注意: ${auth.storage_notice}`)));
  }

  printManagedPolicy(policy);
  printAgents(agents, verbosity);
}

/**
 * One agent's row. A probe that cannot answer (an Open WebUI instance that is
 * down, or no admin key to ask it with) reads `unknown` with the reason,
 * never aborting the whole status.
 */
async function agentStatusRow(adapter: AgentAdapter): Promise<AgentStatusResult> {
  try {
    return await agentStatus(adapter);
  } catch (error) {
    let detected: DetectResult = { installed: false, path: null };
    try {
      detected = adapter.detect();
    } catch {
      // A throwing detect() (e.g. invalid OPENWEBUI_API_KEY) still degrades to
      // `unknown` instead of aborting `aiand status`.
    }
    return {
      version: 1,
      agent: adapter.id,
      installed: detected.installed,
      binary: detected.path,
      state: "unknown",
      model: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function fetchComplianceMap(
  profileName: string | undefined,
  apiUrl: string,
  policy: LoadedPolicy,
): Promise<Map<string, AgentCompliance> | null> {
  try {
    const session = await requireSessionKey(profileName).catch(() => null);
    if (!session) return null;
    const signedIn = await resolveSignedInCatalog(session.key, apiUrl, {
      timeoutMs: STATUS_CATALOG_TIMEOUT_MS,
    });
    if (!signedIn) return null;
    const ctx = buildComplianceContext(
      toolCallingCatalog(signedIn.models),
      policy,
      signedIn.policyRestricted,
    );
    return await inspectAllCompliance(ctx);
  } catch {
    return null;
  }
}

function policyLabel(a: AgentStatusResult) {
  if (a.state !== "on") return styled(style.dim, "—");
  if (!a.compliance) return styled(style.dim, msg("unchecked", "未確認"));
  return a.compliance.state === "verified"
    ? style.green(msg("verified", "確認済み"))
    : style.yellow(msg("needs sync", "要同期"));
}

function printManagedPolicy(policy: LoadedPolicy): void {
  const locks = Object.entries(policy.sources);
  if (locks.length === 0) return;
  out("");
  out(style.bold(msg("Managed policy", "管理ポリシー")));
  table(locks, [
    { header: msg("setting", "設定項目"), value: ([setting]) => setting },
    { header: msg("locked by", "適用元"), value: ([, source]) => source },
  ]);
}

function printAgents(agents: AgentStatusResult[], verbosity: Verbosity): void {
  if (agents.length === 0) return;
  const hasCompliance = agents.some((a) => a.compliance !== undefined);
  out("");
  table(agents, [
    { header: msg("agent", "エージェント"), value: (a) => a.agent },
    { header: msg("state", "状態"), value: (a) => stateLabel(a.state) },
    { header: msg("model", "モデル"), value: (a) => a.model || "—" },
    ...(hasCompliance
      ? [{ header: msg("policy", "ポリシー"), value: (a: AgentStatusResult) => policyLabel(a) }]
      : []),
    {
      header: msg("binary", "バイナリ"),
      value: (a) =>
        a.installed
          ? a.surfaces
            ? a.surfaces
                .filter((surface) => surface.path !== null)
                .map((surface) => `${surface.name}: ${surface.path}`)
                .join(", ")
            : (a.binary ?? msg("yes", "あり"))
          : styled(style.dim, msg(`install: ${installCmd(a)}`, `導入: ${installCmd(a)}`)),
    },
  ]);
  for (const agent of agents) {
    if (agent.error) err(style.dim(`${agent.agent}: ${safeLine(agent.error)}`));
  }
  // A probe's own notes (the Copilot app's access) belong under the table;
  // slot warnings stay in `aiand <agent> status`.
  for (const a of agents) printNotes(a.notes ?? [], `${a.agent}: `);
  const drifted = agents.filter((a) => a.compliance?.state === "drifted");
  if (drifted.length > 0) {
    for (const row of drifted) {
      const adapter = findAgent(row.agent);
      if (!adapter || !row.compliance) continue;
      if (row.compliance.blockedSlots.length > 0) {
        for (const line of formatDriftNotice(adapter, row.compliance, verbosity)) err(line);
      } else if (verbosity === "verbose" && row.compliance.prunedPickerModels.length > 0) {
        err(
          style.dim(
            msg(
              `[${row.agent}] Picker has ${row.compliance.prunedPickerModels.length} disallowed model(s): ${row.compliance.prunedPickerModels.map(safeLine).join(", ")}`,
              `[${row.agent}] ピッカーに未許可のモデルが ${row.compliance.prunedPickerModels.length} 件あります: ${row.compliance.prunedPickerModels.map(safeLine).join(", ")}`,
            ),
          ),
        );
      }
    }
    err(
      style.dim(
        msg(
          "Run `aiand sync` to review and update wired agent configs.",
          "設定済みエージェントを確認・更新するには `aiand sync` を実行してください。",
        ),
      ),
    );
  }
}

function installCmd(a: AgentStatusResult): string {
  const adapter = AGENTS.find((entry) => entry.id === a.agent);
  return adapter?.install.command ?? "";
}
