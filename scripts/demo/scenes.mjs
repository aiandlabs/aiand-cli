// The demo scenes, S1–S8. Each one says how to set the sandbox and gateway up
// (prepare), and what the viewer sees typed (steps). The same steps drive
// both renderings of a scene, so they cannot drift apart:
// - tapes.mjs turns them into scripts/demo/tapes/<scene>.<lang>.tape for VHS,
//   which types each command into a real terminal and presses `keys`;
// - run.mjs --transcript runs each command with NO_COLOR=1 and piped stdio,
//   giving the golden docs/assets/demos/<scene>.<lang>.txt. Interactive steps
//   record their non-interactive behaviour there (S2 and S3 fail closed),
//   as test/config-drift.test.mjs already checks.
//
// Step fields:
//   cmd            what is typed (and run, under `sh -c`, for the transcript)
//   transcriptCmd  run instead of `cmd` for the transcript (S8's policy file)
//   stdin          piped to the transcript run (the masked key paste)
//   keys           VHS key presses after Enter: "Down", "Enter",
//                  { secret: "…" } (typed fast, the terminal masks it),
//                  { sleep: seconds }, { still: "name" } (a PNG still)
//   settle         seconds for the command to finish before VHS checks for
//                  the prompt (default 1.5)
//   wait           seconds to hold on the result (default 2)
//   still          take a PNG still once the command finishes
// A `{ clear: true }` step clears the screen off camera.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACME_ALLOWED, ALL_MODELS, DEEPSEEK, DEMO_KEY, ERGO, KIMI, MUSE } from "./gateway.mjs";

export const LANGS = ["en", "ja"];

const MANAGED_POLICY_PATH = "/etc/aiand/policy.json";

/** Sign in with the demo key the way a user pastes one. */
async function signIn(ctx) {
  await ctx.aiand("login --with-token", { stdin: `${DEMO_KEY}\n` });
}

function editClaudeSettings(ctx, edit) {
  const path = join(ctx.sb.claudeConfigDir, "settings.json");
  const settings = JSON.parse(readFileSync(path, "utf8"));
  edit(settings);
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
}

/**
 * Claude Code wired on Ergo back when the org allowed everything, with the
 * subagent and fast (haiku) slots pinned to models the admin has since
 * blocked: drift case 3 (primary still allowed, auxiliary slots blocked).
 */
async function auxiliarySlotDrift(ctx) {
  ctx.gateway.setAllowedModels(ALL_MODELS);
  await signIn(ctx);
  await ctx.aiand(`claude on --model ${ERGO}`);
  editClaudeSettings(ctx, (settings) => {
    settings.env.CLAUDE_CODE_SUBAGENT_MODEL = KIMI;
    settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = DEEPSEEK;
  });
  ctx.gateway.setAllowedModels(ACME_ALLOWED);
}

export const SCENES = {
  s1: {
    summary: {
      en: "Hero: install, sign in with a pasted key, wire Claude Code, launch it.",
      ja: "ヒーロー: インストール、API キーでサインイン、Claude Code を接続して起動。",
    },
    outputs: { video: true, gif: true },
    async prepare(ctx) {
      ctx.gateway.setAllowedModels(ACME_ALLOWED);
    },
    steps: () => [
      { cmd: "npm install -g @aiand/cli", wait: 1 },
      {
        cmd: "aiand login --paste",
        stdin: `${DEMO_KEY}\n`,
        keys: [{ sleep: 0.8 }, { secret: DEMO_KEY }, "Enter"],
        settle: 2,
        wait: 1.5,
      },
      { cmd: "aiand claude on", settle: 2, wait: 2.5 },
      { clear: true },
      { cmd: "claude", wait: 3, still: "launch" },
    ],
  },

  s2: {
    summary: {
      en: "Drift case 3: the org blocked two auxiliary Claude Code slots; review the details, update, launch.",
      ja: "ドリフト (ケース 3): 組織が Claude Code の補助スロット 2 つをブロック。詳細を確認し、更新して起動。",
    },
    outputs: { video: true, gif: true },
    prepare: auxiliarySlotDrift,
    steps: () => [
      {
        cmd: "aiand claude",
        keys: [
          { sleep: 2 },
          { still: "menu" },
          "Down",
          { sleep: 0.6 },
          "Down",
          { sleep: 0.8 },
          "Enter",
          { sleep: 2.5 },
          { still: "details" },
          "Enter",
        ],
        settle: 4,
        wait: 3,
        still: "receipt",
      },
    ],
  },

  s3: {
    summary: {
      en: "Drift case 4: the primary model itself is blocked; pick an allowed one.",
      ja: "ドリフト (ケース 4): メインのモデル自体がブロック。許可済みモデルを選択。",
    },
    outputs: { video: true, gif: true },
    async prepare(ctx) {
      ctx.gateway.setAllowedModels(ALL_MODELS);
      await signIn(ctx);
      await ctx.aiand(`claude on --model ${KIMI}`);
      ctx.gateway.setAllowedModels(ACME_ALLOWED);
    },
    steps: () => [
      {
        cmd: "aiand claude",
        keys: [{ sleep: 2 }, { still: "picker" }, "Down", { sleep: 0.8 }, "Enter"],
        settle: 4,
        wait: 3,
        still: "receipt",
      },
    ],
  },

  s4: {
    summary: {
      en: "Per-slot policy proof in `aiand claude status`, then `aiand status`.",
      ja: "`aiand claude status` でスロットごとのポリシー確認、続いて `aiand status`。",
    },
    outputs: { video: true },
    prepare: auxiliarySlotDrift,
    steps: () => [
      { cmd: "aiand claude status", wait: 3, still: "claude-status" },
      { clear: true },
      { cmd: "aiand status", wait: 3, still: "status" },
    ],
  },

  s5: {
    summary: {
      en: "`aiand sync --check` finds the drift, `aiand sync --yes` fixes it.",
      ja: "`aiand sync --check` でドリフトを検出し、`aiand sync --yes` で修正。",
    },
    outputs: { video: true, gif: true },
    prepare: auxiliarySlotDrift,
    steps: () => [
      { cmd: "aiand sync --check", wait: 3, still: "check" },
      { cmd: "aiand sync --yes", settle: 2.5, wait: 1.5 },
      { cmd: "aiand sync --check", wait: 3, still: "verified" },
    ],
  },

  s6: {
    summary: {
      en: "The Japanese UI: help and per-slot status, in English and in Japanese.",
      ja: "日本語 UI: ヘルプとスロットごとのステータスを英語と日本語で。",
    },
    outputs: { video: true },
    rows: 60,
    async prepare(ctx) {
      await signIn(ctx);
      await ctx.aiand(`claude on --model ${ERGO}`);
    },
    steps: (lang) => {
      const flag = lang === "ja" ? "--lang ja " : "";
      return [
        { cmd: `aiand ${flag}--help`, wait: 3, still: "help" },
        { clear: true },
        { cmd: `aiand ${flag}claude status`, wait: 3, still: "claude-status" },
      ];
    },
  },

  s7: {
    summary: {
      en: "One sign-in, every agent: wire OpenCode, Codex, the Copilot CLI and Pi, then status.",
      ja: "1 回のサインインで全エージェント: OpenCode、Codex、Copilot CLI、Pi を接続してステータスを確認。",
    },
    outputs: { video: true },
    async prepare(ctx) {
      await signIn(ctx);
      await ctx.aiand(`claude on --model ${ERGO}`);
    },
    steps: () => [
      { cmd: "aiand opencode on", wait: 1.2 },
      { cmd: "aiand codex on", wait: 1.2 },
      { cmd: "aiand copilot on", wait: 1.2 },
      { cmd: "aiand pi on", wait: 1.2 },
      { clear: true },
      { cmd: "aiand status", wait: 3.5, still: "status" },
    ],
  },

  s8: {
    summary: {
      en: "Enterprise: /etc/aiand/policy.json pins the allowlist, language and verbosity; status shows the managed settings and the managed_policy drift.",
      ja: "エンタープライズ: /etc/aiand/policy.json で許可モデル・言語・表示レベルを固定。status に管理設定と managed_policy ドリフトを表示。",
    },
    outputs: { video: true, gif: true },
    async prepare(ctx) {
      ctx.gateway.setAllowedModels(ACME_ALLOWED);
      await signIn(ctx);
      await ctx.aiand(`claude on --model ${ERGO}`);
      editClaudeSettings(ctx, (settings) => {
        settings.env.CLAUDE_CODE_SUBAGENT_MODEL = MUSE;
        settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = MUSE;
      });
      // The IT-managed file arrives after the developer set Claude Code up.
      // language follows the recording's locale, so each render reads in it.
      const policy = { allowedModels: [ERGO], language: ctx.lang, verbosity: "quiet" };
      ctx.installManagedPolicy(`${JSON.stringify(policy, null, 2)}\n`);
    },
    // The managed policy, not AIAND_LANG, picks the language here.
    env: { AIAND_LANG: undefined },
    steps: () => [
      {
        cmd: `cat ${MANAGED_POLICY_PATH}`,
        // run.mjs's demo.bashrc redirects the same path in local interactive shells.
        transcriptCmd: `cat "\${AIAND_DEMO_POLICY_FILE:-${MANAGED_POLICY_PATH}}"`,
        wait: 2,
      },
      { cmd: "aiand status", wait: 3.5, still: "status" },
      { clear: true },
      { cmd: "aiand sync --check", wait: 2.5 },
      { cmd: "aiand sync --yes", settle: 2.5, wait: 3, still: "synced" },
    ],
  },
};

/**
 * Write the managed policy for scene S8: the real /etc/aiand/policy.json in
 * the root render container, otherwise a sandbox file that scripts/demo/preload.mjs
 * serves in its place. Returns the env the scene's commands need.
 */
export function writeManagedPolicy({ container, sandboxDir, contents }) {
  if (container) {
    mkdirSync("/etc/aiand", { recursive: true });
    writeFileSync(MANAGED_POLICY_PATH, contents, { mode: 0o644 });
    return {};
  }
  const file = join(sandboxDir, "policy.json");
  writeFileSync(file, contents, { mode: 0o600 });
  return { AIAND_DEMO_POLICY_FILE: file };
}
