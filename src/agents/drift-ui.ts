import { stderr } from "node:process";
import type { Model } from "../api/models.js";
import { CliError, EXIT } from "../cli/errors.js";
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
      return `blocked by managed policy (${policySource ? safeLine(policySource) : "managed policy"})`;
    case "org_policy":
      return "blocked by your organization's model policy (Settings → Models)";
    default:
      return "no longer available in your organization's catalog";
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
        `[${adapter.id}] ${slotCount} slot${slotCount === 1 ? "" : "s"} ${why}: ${models}.`,
      ),
    );
    return lines;
  }

  if (compliance.reason === "retired" && verbosity === "normal") {
    const models = [...new Set(compliance.blockedSlots.map((s) => safeLine(s.model)))].join(", ");
    lines.push(style.yellow(`Model unavailable for ${adapter.label}: ${models} (${why}).`));
    if (pickerCount > 0) {
      lines.push(
        style.dim(
          `  ${pickerCount} unavailable model${pickerCount === 1 ? "" : "s"} will also be removed from the picker.`,
        ),
      );
    }
    return lines;
  }

  // Policy block (normal or verbose) or retired under verbose:
  lines.push(
    style.yellow(
      compliance.reason === "managed_policy" || compliance.reason === "org_policy"
        ? `Your model policy changed since ${adapter.label} was last configured (${why}).`
        : `${adapter.label} references models ${why}.`,
    ),
  );

  if (verbosity === "normal") {
    const labels = compliance.blockedSlots
      .map((s) => `${s.label} (${safeLine(s.model)})`)
      .join(", ");
    lines.push(`  Blocked slots (${slotCount}): ${labels}`);
    if (pickerCount > 0) {
      lines.push(
        style.dim(
          `  Picker: ${pickerCount} disallowed model${pickerCount === 1 ? "" : "s"} will be removed.`,
        ),
      );
    }
    return lines;
  }

  // Verbose: full compliance receipt before any change.
  const files = adapter.managedFiles();
  if (files.length > 0) {
    lines.push(style.dim(`  Config: ${files.map(safeLine).join(", ")}`));
  }
  if (compliance.policySource) {
    lines.push(style.dim(`  Policy: ${safeLine(compliance.policySource)}`));
  }
  lines.push("  Blocked slots (would fail with 403):");
  for (const slot of compliance.blockedSlots) {
    lines.push(`    • ${slot.label} (${slot.slot}): ${safeLine(slot.model)}`);
  }
  if (pickerCount > 0) {
    lines.push(
      `  Picker models to remove (${pickerCount}): ${compliance.prunedPickerModels.map(safeLine).join(", ")}`,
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
  const pruneSuffix =
    verbosity === "verbose" && prunedCount > 0
      ? ` (${prunedCount} disallowed picker model${prunedCount === 1 ? "" : "s"} removed)`
      : "";
  const lines = [
    style.green(
      `✓ ${slotPhrase} verified on ${safeLine(chosenModel)} (org-allowed)${pruneSuffix}.`,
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
    ? `managed policy "${ctx.policy.sources.allowedModels}"`
    : "your organization's model policy (Settings → Models)";
  return new CliError(
    `No tool-calling models are currently allowed for ${adapter.label} under ${source}.`,
    {
      hint: "Contact your organization's admin to allow at least one tool-calling model, then run `aiand sync`.",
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
  return new CliError(`${adapter.label} has wired models ${why}: ${blocked}.`, {
    hint: `Run \`aiand sync --model ${safeLine(recommended)}\` or \`aiand ${adapter.id} on --model ${safeLine(recommended)}\` to update.`,
    exitCode: EXIT.ERROR,
  });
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
    if (model.id === recommended) tags.push("recommended");
    if (visionLabel(model) === "vision") tags.push("vision");
    return {
      value: model.id,
      label: safeLine(model.id),
      ...(tags.length > 0 ? { hint: tags.join(", ") } : {}),
    };
  });
  if (includeDetails) {
    choices.push({ value: DETAILS_SENTINEL, label: "Show full details" });
  }
  choices.push({ value: CANCEL_SENTINEL, label: "Cancel" });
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
            `[${adapter.id}] Pruned ${compliance.prunedPickerModels.length} disallowed picker model(s): ${compliance.prunedPickerModels.map(safeLine).join(", ")}`,
          ),
        ]);
      } else {
        writeLines([style.dim(`[${adapter.id}] Refreshed model picker from org catalog.`)]);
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
          label: `Update all ${adapter.label} slots to ${safeLine(recommended)} and launch`,
          hint: "recommended",
        },
      ];
      if (ctx.allowedCatalog.length > 1) {
        choices.push({ value: CHOOSE_SENTINEL, label: "Choose a different allowed model…" });
      }
      if (viewVerbosity !== "verbose") {
        choices.push({ value: DETAILS_SENTINEL, label: "Show full details" });
      }
      choices.push({ value: CANCEL_SENTINEL, label: "Cancel without launching" });

      const picked = await promptSelect({
        message: `${adapter.label} config update required`,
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
          message: `Select an allowed model for ${adapter.label}`,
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
        message: `Select an allowed model for ${adapter.label}`,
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
