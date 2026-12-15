import { stderr } from "node:process";
import { toolCallingCatalog, validateAllowedCatalogModel } from "../agents/catalog.js";
import {
  type AgentCompliance,
  buildComplianceContext,
  inspectAgentCompliance,
  pruneAgentPicker,
  recommendedModel,
  reconcileAgent,
} from "../agents/compliance.js";
import {
  type DriftPromptIO,
  formatDriftNotice,
  formatVerifiedReceipt,
  reasonLabel,
  runPreLaunchComplianceCheck,
} from "../agents/drift-ui.js";
import { AGENTS, findAgent } from "../agents/registry.js";
import {
  agentOff,
  assertAgentAllowedByPolicy,
  assertModelAllowedByPolicy,
  requireSignedInCatalog,
} from "../agents/setup.js";
import type { AgentAdapter } from "../agents/types.js";
import { applyManagedEndpoint, requireSessionKey } from "../auth/session.js";
import { bool, parse, str } from "../cli/args.js";
import { CliError, EXIT } from "../cli/errors.js";
import { isJa, msg } from "../cli/i18n.js";
import { err, json, out, printNotes, safeLine, style, table } from "../cli/output.js";
import { isInteractive } from "../cli/prompt.js";
import { resolveVerbosity } from "../cli/verbosity.js";
import { resolveProfile } from "../config.js";
import { type LoadedPolicy, readManagedPolicy } from "../policy.js";

export const help = `${style.bold("aiand sync")} -- reconcile wired coding agents with your org's allowed models

Usage
  aiand sync [agent ...] [options]

Options
      --model <id>        pin an allowed model across synced agents
      --yes               apply recommended replacements without prompting
      --dry-run           preview planned changes without writing
      --check             exit non-zero if any wired agent is drifted (read-only)
      --force             escape quit-guards when an app holds config in memory
      --verbose           show every slot, config path, and pruned picker model
  -q, --quiet             minimal notices
      --json              machine-readable compliance and sync report
      --profile <name>    use a stored profile
      --base-url <url>    point at a different API endpoint
  -h, --help              show this help

Inspects wired coding agents against your organization's signed-in model
catalog and any managed policy. Wired agents removed from managed
allowedAgents are turned off automatically (previews stay read-only);
disallowed picker entries are pruned and blocked or retired model slots
are updated with confirmation.`;

export function syncHelp(): string {
  if (!isJa()) return help;
  return `${style.bold("aiand sync")} -- 設定済みコーディングエージェントを組織の許可モデルに同期する

使い方
  aiand sync [agent ...] [options]

オプション
      --model <id>        同期対象エージェントに指定する許可済みモデル
      --yes               確認プロンプトなしで推奨モデルへ更新
      --dry-run           変更を書き込まずに更新予定をプレビュー
      --check             未同期のエージェントがあれば非ゼロ終了（読み取り専用）
      --force             アプリ起動中の終了ガードを回避して強制更新
      --verbose           全スロット・設定パス・削除ピッカーモデルを表示
  -q, --quiet             最小限の通知のみ表示
      --json              機械可読な JSON レポートを出力
      --profile <name>    使用するプロファイルを指定
      --base-url <url>    接続先の API エンドポイントを指定
      --lang <en|ja>      表示言語を指定（en または ja）
  -h, --help              ヘルプを表示

サインイン中の組織カタログおよび管理ポリシーと設定済みエージェントを照合します。
管理ポリシーの allowedAgents から削除された設定済みエージェントは自動的に
オフにします（プレビューは読み取り専用）。未許可のピッカー項目を削除し、
ブロック済み・廃止済みスロットは確認のうえ更新します。`;
}

type SyncAction =
  | "verified"
  | "picker-pruned"
  | "updated"
  | "would-update"
  | "drifted"
  | "skipped"
  | "turned-off"
  | "would-turn-off";

type SyncEntry = {
  agent: string;
  action: SyncAction;
  model?: string;
  compliance: AgentCompliance;
  warnings?: string[];
  note?: string;
  error?: string;
};

function selectAdapters(names: string[]): AgentAdapter[] {
  if (names.length === 0) return AGENTS.filter((a) => !a.launcherOnly);
  const selected: AgentAdapter[] = [];
  for (const name of names) {
    const adapter = findAgent(name);
    if (!adapter) {
      throw new CliError(msg(`Unknown agent "${name}".`, `不明なエージェント "${name}" です。`), {
        hint: msg(
          `Agents: ${AGENTS.filter((a) => !a.launcherOnly)
            .map((a) => a.id)
            .join(", ")}`,
          `対応エージェント: ${AGENTS.filter((a) => !a.launcherOnly)
            .map((a) => a.id)
            .join(", ")}`,
        ),
      });
    }
    if (adapter.launcherOnly) {
      throw new CliError(
        msg(
          `${adapter.label} runs per session only and has no wired config to sync.`,
          `${adapter.label} はセッション単位でのみ動作するため、同期対象の常設設定はありません。`,
        ),
      );
    }
    if (!selected.includes(adapter)) selected.push(adapter);
  }
  return selected;
}

export async function run(
  argv: string[],
  deps: {
    readPolicy?: () => Promise<LoadedPolicy>;
    io?: DriftPromptIO;
  } = {},
): Promise<void> {
  const parsed = parse(argv, {
    model: { type: "string" },
    yes: { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
    check: { type: "boolean", default: false },
    force: { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
    quiet: { type: "boolean", short: "q", default: false },
  });
  if (bool(parsed, "help")) return out(syncHelp());

  const policy = await (deps.readPolicy ?? readManagedPolicy)();
  const profileName = str(parsed, "profile");
  applyManagedEndpoint(policy, profileName);
  const profile = resolveProfile(profileName);
  const verbosity = resolveVerbosity({
    flagQuiet: bool(parsed, "quiet"),
    flagVerbose: bool(parsed, "verbose"),
    policyVerbosity: policy.settings.verbosity,
    profileVerbosity: profile.verbosity,
  });

  const explicitModel = str(parsed, "model");
  const yes = bool(parsed, "yes");
  const dryRun = bool(parsed, "dry-run");
  const checkOnly = bool(parsed, "check");
  const force = bool(parsed, "force");
  const jsonOut = bool(parsed, "json");

  if (explicitModel !== undefined) {
    assertModelAllowedByPolicy(policy, explicitModel);
  }

  const adapters = selectAdapters(parsed.positionals);
  const session = await requireSessionKey(profileName);
  const signedIn = await requireSignedInCatalog(session.key, profile.apiUrl);
  const servedCatalog = toolCallingCatalog(signedIn.models);
  const ctx = buildComplianceContext(servedCatalog, policy, signedIn.policyRestricted);

  if (explicitModel !== undefined) {
    validateAllowedCatalogModel(ctx.allowedCatalog, explicitModel);
  }

  const entries: SyncEntry[] = [];
  let anyDrifted = false;
  let anyFailed = false;

  for (const adapter of adapters) {
    const compliance = await inspectAgentCompliance(adapter, ctx);
    if (!compliance) continue;

    const allowedAgents = policy.settings.allowedAgents;
    if (allowedAgents !== undefined && !allowedAgents.includes(adapter.id)) {
      anyDrifted = true;
      if (checkOnly || dryRun) {
        entries.push({
          agent: adapter.id,
          action: "would-turn-off",
          model: compliance.primaryModel ?? undefined,
          compliance,
        });
        continue;
      }

      try {
        const result = await agentOff(adapter, { force });
        entries.push({
          agent: adapter.id,
          action: "turned-off",
          model: compliance.primaryModel ?? undefined,
          compliance,
          ...(result.note !== undefined ? { note: result.note } : {}),
          ...(result.warnings?.length ? { warnings: result.warnings } : {}),
        });
      } catch (error) {
        anyFailed = true;
        entries.push({
          agent: adapter.id,
          action: "drifted",
          model: compliance.primaryModel ?? undefined,
          compliance,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      continue;
    }

    const needsActiveUpdate =
      compliance.blockedSlots.length > 0 ||
      (explicitModel !== undefined && compliance.primaryModel !== explicitModel);
    const needsPickerPrune = compliance.stalePicker;

    if (!needsActiveUpdate && !needsPickerPrune) {
      entries.push({
        agent: adapter.id,
        action: "verified",
        model: compliance.primaryModel ?? undefined,
        compliance,
      });
      continue;
    }

    anyDrifted = true;

    if (checkOnly) {
      entries.push({
        agent: adapter.id,
        action: "drifted",
        model: compliance.primaryModel ?? undefined,
        compliance,
      });
      continue;
    }

    if (dryRun) {
      const target =
        explicitModel ?? recommendedModel(compliance, ctx.allowedCatalog, profile.model);
      entries.push({
        agent: adapter.id,
        action: "would-update",
        model: target,
        compliance,
      });
      continue;
    }

    // Picker-only drift (no active slot blocked and no explicit --model pin):
    if (!needsActiveUpdate && needsPickerPrune) {
      const warnings = await pruneAgentPicker(adapter, ctx.allowedCatalog);
      entries.push({
        agent: adapter.id,
        action: "picker-pruned",
        model: compliance.primaryModel ?? undefined,
        compliance,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
      continue;
    }

    // Active slot / primary drift (or explicit --model pin):
    try {
      assertAgentAllowedByPolicy(adapter, policy);
      if (yes || explicitModel !== undefined) {
        const target =
          explicitModel ?? recommendedModel(compliance, ctx.allowedCatalog, profile.model);
        if (!target) {
          throw new CliError(
            msg(
              `No tool-calling models are currently allowed for ${adapter.label}.`,
              `現在 ${adapter.label} で許可されているツール対応モデルがありません。`,
            ),
            {
              hint: msg(
                "Contact your organization's admin to allow at least one tool-calling model.",
                "組織の管理者にツール対応モデルを 1 つ以上許可するよう依頼してください。",
              ),
              exitCode: EXIT.ERROR,
            },
          );
        }
        const res = await reconcileAgent(adapter, {
          targetModel: target,
          profile: profileName,
          force,
          readPolicy: async () => policy,
        });
        entries.push({
          agent: adapter.id,
          action: "updated",
          model: res.model,
          compliance,
          ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
        });
      } else {
        const interactive = deps.io?.interactive ?? (!jsonOut && isInteractive());
        const outcome = await runPreLaunchComplianceCheck({
          adapter,
          compliance,
          ctx,
          verbosity,
          profile: profileName,
          profileModel: profile.model,
          io: { ...deps.io, interactive },
        });
        entries.push({
          agent: adapter.id,
          action: outcome.proceeded ? "updated" : "skipped",
          model: outcome.updatedModel ?? compliance.primaryModel ?? undefined,
          compliance,
        });
        if (!outcome.proceeded) anyFailed = true;
      }
    } catch (error) {
      anyFailed = true;
      const message = error instanceof Error ? error.message : String(error);
      entries.push({
        agent: adapter.id,
        action: "drifted",
        model: compliance.primaryModel ?? undefined,
        compliance,
        error: message,
      });
    }
  }

  if (jsonOut) {
    json({
      version: 1,
      mode: checkOnly ? "check" : dryRun ? "dry-run" : "sync",
      compliant: !anyDrifted || (!checkOnly && !dryRun && !anyFailed),
      agents: entries,
    });
    if ((checkOnly && anyDrifted) || anyFailed) process.exitCode = EXIT.ERROR;
    return;
  }

  if (entries.length === 0) {
    out(
      style.dim(
        msg("No wired coding agents to sync.", "同期対象の設定済みエージェントはありません。"),
      ),
    );
    return;
  }

  if (checkOnly || dryRun) {
    const actionLabel = (action: SyncAction): string => {
      if (action === "verified") return style.green(msg("verified", "確認済み"));
      if (action === "would-turn-off") return style.yellow(msg("would-turn-off", "オフ予定"));
      if (action === "would-update") return style.yellow(msg("would-update", "更新予定"));
      if (action === "drifted") return style.yellow(msg("drifted", "要同期"));
      return style.yellow(action);
    };
    table(entries, [
      { header: msg("agent", "エージェント"), value: (e) => e.agent },
      {
        header: msg("policy", "ポリシー"),
        value: (e) => actionLabel(e.action),
      },
      { header: msg("model", "モデル"), value: (e) => e.model ?? "—" },
    ]);
    for (const entry of entries) {
      if (entry.action === "verified") continue;
      const adapter = findAgent(entry.agent)!;
      if (entry.action === "would-turn-off") {
        err(
          style.yellow(
            msg(
              `${adapter.label} is no longer allowed by managed policy; sync would turn off its ai& wiring.`,
              `${adapter.label} は管理ポリシーで許可されていないため、同期すると ai& 連携がオフになります。`,
            ),
          ),
        );
        continue;
      }
      if (entry.compliance.blockedSlots.length > 0) {
        for (const line of formatDriftNotice(adapter, entry.compliance, verbosity)) err(line);
      } else if (verbosity === "verbose" && entry.compliance.prunedPickerModels.length > 0) {
        err(
          style.dim(
            msg(
              `[${entry.agent}] Picker has ${entry.compliance.prunedPickerModels.length} disallowed model(s): ${entry.compliance.prunedPickerModels.map(safeLine).join(", ")}`,
              `[${entry.agent}] ピッカーに未許可のモデルが ${entry.compliance.prunedPickerModels.length} 件あります: ${entry.compliance.prunedPickerModels.map(safeLine).join(", ")}`,
            ),
          ),
        );
      }
    }
    if (checkOnly && anyDrifted) {
      err(
        style.dim(
          msg(
            "Run `aiand sync` to review and update drifted configs.",
            "設定を確認して更新するには `aiand sync` を実行してください。",
          ),
        ),
      );
      process.exitCode = EXIT.ERROR;
    }
    return;
  }

  // Standard sync summary (non-interactive --yes/--model or picker-pruned or clean):
  for (const entry of entries) {
    const adapter = findAgent(entry.agent)!;
    if (entry.error) {
      err(style.red(`[${entry.agent}] ${safeLine(entry.error)}`));
      continue;
    }
    if (entry.action === "turned-off") {
      if (verbosity !== "quiet") {
        out(
          style.green(
            msg(
              `✓ ${adapter.label} turned off because managed policy no longer allows it.`,
              `✓ ${adapter.label} は管理ポリシーで許可されなくなったため、ai& 連携をオフにしました。`,
            ),
          ),
        );
      }
      if (entry.note !== undefined) out(style.dim(safeLine(entry.note)));
      printNotes(entry.warnings ?? []);
      continue;
    }
    if (entry.action === "verified") {
      if (verbosity !== "quiet") {
        out(
          style.green(
            msg(
              `✓ ${adapter.label} verified on ${safeLine(entry.model ?? "—")}.`,
              `✓ ${adapter.label} は ${safeLine(entry.model ?? "—")} で確認済みです。`,
            ),
          ),
        );
      }
      continue;
    }
    if (entry.action === "picker-pruned") {
      const count = entry.compliance.prunedPickerModels.length;
      if (verbosity === "verbose" && count > 0) {
        out(
          style.green(
            msg(
              `✓ ${adapter.label} picker updated (removed ${count}: ${entry.compliance.prunedPickerModels.map(safeLine).join(", ")}).`,
              `✓ ${adapter.label} のピッカーを更新しました（${count} 件削除: ${entry.compliance.prunedPickerModels.map(safeLine).join(", ")}）。`,
            ),
          ),
        );
      } else if (verbosity !== "quiet") {
        out(
          style.green(
            msg(
              `✓ ${adapter.label} picker updated${count > 0 ? ` (${count} disallowed model${count === 1 ? "" : "s"} removed)` : ""}.`,
              `✓ ${adapter.label} のピッカーを更新しました${count > 0 ? `（未許可モデル ${count} 件を削除）` : ""}。`,
            ),
          ),
        );
      }
      continue;
    }
    if (entry.action === "updated" && (yes || explicitModel !== undefined)) {
      const receipt = await formatVerifiedReceipt(
        adapter,
        entry.model ?? "",
        verbosity,
        entry.compliance.prunedPickerModels.length,
      );
      for (const line of receipt) out(line);
      if (verbosity === "verbose" && entry.compliance.blockedSlots.length > 0) {
        for (const slot of entry.compliance.blockedSlots) {
          stderr.write(
            `${style.dim(
              msg(
                `  replaced ${slot.label} (${slot.slot}): ${safeLine(slot.model)} (${reasonLabel(slot.reason, entry.compliance.policySource)})`,
                `  置換済み ${slot.label} (${slot.slot}): ${safeLine(slot.model)}（${reasonLabel(slot.reason, entry.compliance.policySource)}）`,
              ),
            )}\n`,
          );
        }
      }
    }
  }

  if (anyFailed) process.exitCode = EXIT.ERROR;
}
