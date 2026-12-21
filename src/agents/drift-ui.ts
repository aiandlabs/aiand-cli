import { stderr } from "node:process";
import type { Model } from "../api/models.js";
import { CliError, EXIT } from "../cli/errors.js";
import { msg } from "../cli/i18n.js";
import { safeLine, style } from "../cli/output.js";
import { isInteractive } from "../cli/prompt.js";
import { type Choice, type PromptInput, type PromptOutput, promptSelect } from "../cli/select.js";
import type { Verbosity } from "../cli/verbosity.js";
import { visionLabel } from "./catalog.js";
import {
  type AgentCompliance,
  type ComplianceContext,
  type DriftReason,
  pruneAgentPicker,
  recommendedModel,
  reconcileAgent,
} from "./compliance.js";
import type { AgentAdapter } from "./types.js";

const DETAILS_SENTINEL = "__aiand_show_details__";
const CHOOSE_SENTINEL = "__aiand_choose_model__";
const APPLY_SENTINEL = "__aiand_apply_recommended__";
const CANCEL_SENTINEL = "__aiand_cancel__";

export type DriftPromptIO = {
  interactive?: boolean;
  input?: PromptInput;
  output?: PromptOutput;
};

export function reasonLabel(reason: DriftReason | undefined, policySource?: string): string {
  switch (reason) {
    case "managed_policy":
      return msg(
        `blocked by managed policy (${policySource ? safeLine(policySource) : "managed policy"})`,
        `管理ポリシーによりブロック (${policySource ? safeLine(policySource) : "管理ポリシー"})`,
      );
    case "org_policy":
      return msg(
        "blocked by your organization's model policy (Settings → Models)",
        "組織のモデルポリシーによりブロック（設定 → モデル）",
      );
    default:
      return msg(
        "no longer available in your organization's catalog",
        "組織のカタログで利用できなくなりました",
      );
  }
}

export function formatDriftNotice(
  adapter: AgentAdapter,
  compliance: AgentCompliance,
  verbosity: Verbosity,
): string[] {
  const lines: string[] = [];
  const why = reasonLabel(compliance.reason, compliance.policySource);
  const slotCount = compliance.blockedSlots.length;
  const pickerCount = compliance.prunedPickerModels.length;

  if (verbosity === "quiet") {
    const models = [...new Set(compliance.blockedSlots.map((s) => safeLine(s.model)))].join(", ");
    lines.push(
      style.yellow(
        msg(
          `[${adapter.id}] ${slotCount} slot${slotCount === 1 ? "" : "s"} ${why}: ${models}.`,
          `[${adapter.id}] ${slotCount} 件のスロットが${why}: ${models}`,
        ),
      ),
    );
    return lines;
  }

  if (compliance.reason === "retired" && verbosity === "normal") {
    const models = [...new Set(compliance.blockedSlots.map((s) => safeLine(s.model)))].join(", ");
    lines.push(
      style.yellow(
        msg(
          `Model unavailable for ${adapter.label}: ${models} (${why}).`,
          `${adapter.label} のモデルが利用不可です: ${models}（${why}）。`,
        ),
      ),
    );
    if (pickerCount > 0) {
      lines.push(
        style.dim(
          msg(
            `  ${pickerCount} unavailable model${pickerCount === 1 ? "" : "s"} will also be removed from the picker.`,
            `  利用不可のモデル ${pickerCount} 件もピッカーから削除されます。`,
          ),
        ),
      );
    }
    return lines;
  }

  // Policy block (normal or verbose) or retired under verbose:
  lines.push(
    style.yellow(
      compliance.reason === "managed_policy" || compliance.reason === "org_policy"
        ? msg(
            `Your model policy changed since ${adapter.label} was last configured (${why}).`,
            `${adapter.label} の前回設定後にモデルポリシーが変更されました（${why}）。`,
          )
        : msg(
            `${adapter.label} references models ${why}.`,
            `${adapter.label} が利用できないモデルを参照しています（${why}）。`,
          ),
    ),
  );

  if (verbosity === "normal") {
    const labels = compliance.blockedSlots
      .map((s) => `${s.label} (${safeLine(s.model)})`)
      .join(", ");
    lines.push(
      msg(
        `  Blocked slots (${slotCount}): ${labels}`,
        `  ブロック中のスロット (${slotCount} 件): ${labels}`,
      ),
    );
    if (pickerCount > 0) {
      lines.push(
        style.dim(
          msg(
            `  Picker: ${pickerCount} disallowed model${pickerCount === 1 ? "" : "s"} will be removed.`,
            `  ピッカー: 未許可のモデル ${pickerCount} 件を削除します。`,
          ),
        ),
      );
    }
    return lines;
  }

  // Verbose: full compliance receipt before any change.
  const files = adapter.managedFiles();
  if (files.length > 0) {
    lines.push(
      style.dim(
        msg(
          `  Config: ${files.map(safeLine).join(", ")}`,
          `  設定ファイル: ${files.map(safeLine).join(", ")}`,
        ),
      ),
    );
  }
  if (compliance.policySource) {
    lines.push(
      style.dim(
        msg(
          `  Policy: ${safeLine(compliance.policySource)}`,
          `  ポリシー: ${safeLine(compliance.policySource)}`,
        ),
      ),
    );
  }
  lines.push(
    msg(
      "  Blocked slots (would fail with 403):",
      "  ブロック中のスロット（このまま実行すると 403 エラーになります）:",
    ),
  );
  for (const slot of compliance.blockedSlots) {
    lines.push(`    • ${slot.label} (${slot.slot}): ${safeLine(slot.model)}`);
  }
  if (pickerCount > 0) {
    lines.push(
      msg(
        `  Picker models to remove (${pickerCount}): ${compliance.prunedPickerModels.map(safeLine).join(", ")}`,
        `  ピッカーから削除するモデル (${pickerCount} 件): ${compliance.prunedPickerModels.map(safeLine).join(", ")}`,
      ),
    );
  }
  return lines;
}

export async function formatVerifiedReceipt(
  adapter: AgentAdapter,
  chosenModel: string,
  verbosity: Verbosity,
  prunedCount: number,
): Promise<string[]> {
  const slots = await adapter.modelSlots?.().catch(() => undefined);
  const count = slots?.slots.length ?? 0;
  const slotPhrase = count > 1 ? `All ${count} ${adapter.label} slots` : `${adapter.label}`;
  const slotPhraseJa = count > 1 ? `${adapter.label} の全 ${count} スロット` : `${adapter.label}`;
  const pruneSuffix =
    verbosity === "verbose" && prunedCount > 0
      ? msg(
          ` (${prunedCount} disallowed picker model${prunedCount === 1 ? "" : "s"} removed)`,
          `（未許可のピッカーモデル ${prunedCount} 件を削除）`,
        )
      : "";
  const lines = [
    style.green(
      msg(
        `✓ ${slotPhrase} verified on ${safeLine(chosenModel)} (org-allowed)${pruneSuffix}.`,
        `✓ ${slotPhraseJa}を ${safeLine(chosenModel)}（組織許可済み）で確認しました${pruneSuffix}。`,
      ),
    ),
  ];
  if (verbosity === "verbose" && slots && slots.slots.length > 0) {
    for (const slot of slots.slots) {
      lines.push(
        style.dim(`    ✓ ${slot.label} (${slot.key}): ${safeLine(slot.model ?? chosenModel)}`),
      );
    }
  }
  return lines;
}

function emptyAllowedCatalogError(adapter: AgentAdapter, ctx: ComplianceContext): CliError {
  const source = ctx.policy.sources.allowedModels
    ? msg(
        `managed policy "${ctx.policy.sources.allowedModels}"`,
        `管理ポリシー "${ctx.policy.sources.allowedModels}"`,
      )
    : msg(
        "your organization's model policy (Settings → Models)",
        "組織のモデルポリシー（設定 → モデル）",
      );
  return new CliError(
    msg(
      `No tool-calling models are currently allowed for ${adapter.label} under ${source}.`,
      `${source} のもとで ${adapter.label} に使用できるツール対応モデルがありません。`,
    ),
    {
      hint: msg(
        "Contact your organization's admin to allow at least one tool-calling model, then run `aiand sync`.",
        "組織の管理者にツール対応モデルを 1 つ以上許可するよう依頼し、その後 `aiand sync` を実行してください。",
      ),
      exitCode: EXIT.ERROR,
    },
  );
}

function nonInteractiveDriftError(
  adapter: AgentAdapter,
  compliance: AgentCompliance,
  recommended: string,
): CliError {
  const blocked = compliance.blockedSlots
    .map((s) => `${s.label} (${s.slot}=${safeLine(s.model)})`)
    .join(", ");
  const why = reasonLabel(compliance.reason, compliance.policySource);
  return new CliError(
    msg(
      `${adapter.label} has wired models ${why}: ${blocked}.`,
      `${adapter.label} の設定モデルが${why}: ${blocked}`,
    ),
    {
      hint: msg(
        `Run \`aiand sync --model ${safeLine(recommended)}\` or \`aiand ${adapter.id} on --model ${safeLine(recommended)}\` to update.`,
        `更新するには \`aiand sync --model ${safeLine(recommended)}\` または \`aiand ${adapter.id} on --model ${safeLine(recommended)}\` を実行してください。`,
      ),
      exitCode: EXIT.ERROR,
    },
  );
}

function modelChoiceList(
  allowedCatalog: readonly Model[],
  recommended: string,
  includeDetails: boolean,
): Choice[] {
  const sorted = [
    ...allowedCatalog.filter((m) => m.id === recommended),
    ...allowedCatalog.filter((m) => m.id !== recommended),
  ];
  const choices: Choice[] = sorted.map((model) => {
    const tags: string[] = [];
    if (model.id === recommended) tags.push(msg("recommended", "推奨"));
    if (visionLabel(model) === "vision") tags.push(msg("vision", "画像対応"));
    return {
      value: model.id,
      label: safeLine(model.id),
      ...(tags.length > 0 ? { hint: tags.join(", ") } : {}),
    };
  });
  if (includeDetails) {
    choices.push({ value: DETAILS_SENTINEL, label: msg("Show full details", "詳細を表示") });
  }
  choices.push({ value: CANCEL_SENTINEL, label: msg("Cancel", "キャンセル") });
  return choices;
}

/**
 * Execute the 5-case reassuring workflow before launching an already-wired
 * agent. Never silently switches active models; prunes picker-only drift
 * silently; fails closed when non-interactive or when zero models are allowed.
 */
export async function runPreLaunchComplianceCheck(options: {
  adapter: AgentAdapter;
  compliance: AgentCompliance;
  ctx: ComplianceContext;
  verbosity: Verbosity;
  profile?: string;
  profileModel?: string;
  io?: DriftPromptIO;
}): Promise<{ proceeded: boolean; updatedModel?: string }> {
  const { adapter, compliance, ctx, profile, profileModel } = options;
  const outStream: PromptOutput = options.io?.output ?? stderr;
  const interactive = options.io?.interactive ?? isInteractive();
  const writeLines = (lines: string[]) => {
    for (const line of lines) outStream.write(`${line}\n`);
  };

  // Case 1: Clean — launch immediately.
  if (compliance.state === "verified") {
    return { proceeded: true };
  }

  // Case 2: Picker-only drift (all active slots are allowed) — silently prune
  // dead 403 entries from the picker without changing any active routing.
  if (compliance.blockedSlots.length === 0 && compliance.stalePicker) {
    const notes = await pruneAgentPicker(adapter, ctx.allowedCatalog);
    if (options.verbosity === "verbose") {
      if (compliance.prunedPickerModels.length > 0) {
        writeLines([
          style.dim(
            msg(
              `[${adapter.id}] Pruned ${compliance.prunedPickerModels.length} disallowed picker model(s): ${compliance.prunedPickerModels.map(safeLine).join(", ")}`,
              `[${adapter.id}] 未許可のピッカーモデル ${compliance.prunedPickerModels.length} 件を削除しました: ${compliance.prunedPickerModels.map(safeLine).join(", ")}`,
            ),
          ),
        ]);
      } else {
        writeLines([
          style.dim(
            msg(
              `[${adapter.id}] Refreshed model picker from org catalog.`,
              `[${adapter.id}] 組織カタログからモデルピッカーを更新しました。`,
            ),
          ),
        ]);
      }
    }
    if (options.verbosity !== "quiet") {
      for (const note of notes) writeLines([style.dim(safeLine(note))]);
    }
    return { proceeded: true };
  }

  // Case 5a: Zero allowed models — hard fail closed regardless of interactivity/verbosity.
  const recommended = recommendedModel(compliance, ctx.allowedCatalog, profileModel);
  if (!recommended) {
    throw emptyAllowedCatalogError(adapter, ctx);
  }

  // Case 5b: Non-interactive / CI — fail closed, never silently switch models.
  if (!interactive) {
    throw nonInteractiveDriftError(adapter, compliance, recommended);
  }

  // Cases 3 & 4: Interactive pause with explicit diff, inline [details] toggle,
  // and 1-keypress recovery.
  let viewVerbosity: Verbosity = options.verbosity;
  let chosenModel: string | null = null;

  while (chosenModel === null) {
    writeLines(["", ...formatDriftNotice(adapter, compliance, viewVerbosity), ""]);

    if (compliance.primaryAllowed && compliance.primaryModel) {
      // Case 3: Auxiliary slot(s) blocked, primary still allowed (NEC Ergo case).
      const choices: Choice[] = [
        {
          value: APPLY_SENTINEL,
          label: msg(
            `Update all ${adapter.label} slots to ${safeLine(recommended)} and launch`,
            `${adapter.label} の全スロットを ${safeLine(recommended)} に更新して起動`,
          ),
          hint: msg("recommended", "推奨"),
        },
      ];
      if (ctx.allowedCatalog.length > 1) {
        choices.push({
          value: CHOOSE_SENTINEL,
          label: msg("Choose a different allowed model…", "別の許可済みモデルを選択…"),
        });
      }
      if (viewVerbosity !== "verbose") {
        choices.push({ value: DETAILS_SENTINEL, label: msg("Show full details", "詳細を表示") });
      }
      choices.push({
        value: CANCEL_SENTINEL,
        label: msg("Cancel without launching", "起動せずキャンセル"),
      });

      const picked = await promptSelect({
        message: msg(
          `${adapter.label} config update required`,
          `${adapter.label} の設定更新が必要です`,
        ),
        choices,
        initial: APPLY_SENTINEL,
        input: options.io?.input,
        output: outStream,
      });

      if (picked === null || picked === CANCEL_SENTINEL) return { proceeded: false };
      if (picked === DETAILS_SENTINEL) {
        viewVerbosity = "verbose";
        continue;
      }
      if (picked === APPLY_SENTINEL) {
        chosenModel = recommended;
      } else if (picked === CHOOSE_SENTINEL) {
        const pickedModel = await promptSelect({
          message: msg(
            `Select an allowed model for ${adapter.label}`,
            `${adapter.label} で使用する許可済みモデルを選択`,
          ),
          choices: modelChoiceList(ctx.allowedCatalog, recommended, false),
          initial: recommended,
          input: options.io?.input,
          output: outStream,
        });
        if (pickedModel === null || pickedModel === CANCEL_SENTINEL) return { proceeded: false };
        chosenModel = pickedModel;
      }
    } else {
      // Case 4: Primary model itself is blocked/retired — allowed-only picker.
      const picked = await promptSelect({
        message: msg(
          `Select an allowed model for ${adapter.label}`,
          `${adapter.label} で使用する許可済みモデルを選択`,
        ),
        choices: modelChoiceList(ctx.allowedCatalog, recommended, viewVerbosity !== "verbose"),
        initial: recommended,
        input: options.io?.input,
        output: outStream,
      });
      if (picked === null || picked === CANCEL_SENTINEL) return { proceeded: false };
      if (picked === DETAILS_SENTINEL) {
        viewVerbosity = "verbose";
        continue;
      }
      chosenModel = picked;
    }
  }

  await reconcileAgent(adapter, {
    targetModel: chosenModel,
    profile,
    readPolicy: async () => ctx.policy,
  });
  writeLines(
    await formatVerifiedReceipt(
      adapter,
      chosenModel,
      viewVerbosity,
      compliance.prunedPickerModels.length,
    ),
  );
  return { proceeded: true, updatedModel: chosenModel };
}
