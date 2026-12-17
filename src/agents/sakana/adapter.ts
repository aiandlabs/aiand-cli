import { existsSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Model } from "../../api/models.js";
import { CliError } from "../../cli/errors.js";
import { msg } from "../../cli/i18n.js";
import { printNotes, safeLine } from "../../cli/output.js";
import { isInteractive } from "../../cli/prompt.js";
import { agentHome, DEFAULT_BASE_URL, trimSlash } from "../../config.js";
import { resolveDefault } from "../catalog.js";
import { detectBinary } from "../detect.js";
import { takeFlagValues } from "../launch.js";
import { asObject, createSessionOverlay, readJsoncObject } from "../managed-file.js";
import type { AgentAdapter, SessionLaunchInput } from "../types.js";
import { sessionConfig } from "./config.js";
import { persistentHome, SESSION_FILES, withLaunchPath } from "./path.js";

// Sakana picks the first effort unless the user chooses one. Each model
// advertises its own set, and some have no reasoning parameter at all.
function efforts(model: Model): string[] {
  if (!Array.isArray(model.reasoning_efforts)) return [];
  const label = (value: unknown) => (typeof value === "string" ? safeLine(value).trim() : "");
  const levels = [...new Set(model.reasoning_efforts.map(label).filter(Boolean))];
  const first = label(model.reasoning_effort_default);
  return first && levels.includes(first)
    ? [first, ...levels.filter((level) => level !== first)]
    : levels;
}

// Sakana reads the first provider, then fetches /models itself for /model.
// These overrides apply to the models in the launch-time catalog only.
function provider(input: SessionLaunchInput) {
  const overrides = Object.fromEntries([
    ...input.catalog.map((model) => [
      model.id,
      { is_representative: true, reasoning_efforts: efforts(model) },
    ]),
    ...(input.excludedModelIds ?? []).map((id) => [id, { disabled: true }]),
  ]);
  return {
    id: "aiand",
    base_url: `${trimSlash(input.baseUrl ?? DEFAULT_BASE_URL)}/v1`,
    env_keys: { api_key: "SAKANA_API_KEY" },
    reasoning_efforts: [],
    model_override: overrides,
  };
}

// In a temporary home, `install` would repoint the user's executable into
// a directory we're about to delete. Account commands can affect Keychain.
// Consume option values first so e.g. `exec "install"` stays a prompt.
function sessionMode(args: string[]): "interactive" | "headless" {
  const { rest } = takeFlagValues(args, [
    "--cwd",
    "--cd",
    "-C",
    "--engine",
    "--effort",
    "--permission-mode",
    "--output-last-message",
    "-o",
  ]);
  const command = rest.find(
    (arg) =>
      !arg.startsWith("-") ||
      arg === "--prompt" ||
      arg.startsWith("--prompt=") ||
      arg.startsWith("-p"),
  );
  if (command === undefined || command === "resume") return "interactive";
  if (command === "exec" || command.startsWith("-")) return "headless";
  throw new CliError(
    msg(
      "For commands other than exec and resume, run `sakana` directly.",
      "exec と resume 以外のコマンドは `sakana` で直接実行してください。",
    ),
  );
}

// Sakana normally hides the API-key variables of *all* configured providers
// from tools. Preserve that protection when replacing the provider file.
async function providerKeys(home: string): Promise<string[]> {
  const { providers } = await readJsoncObject(join(home, "providers.json"));
  if (!Array.isArray(providers)) return [];
  return providers.flatMap((entry) => {
    const name = asObject(asObject(entry)?.env_keys)?.api_key;
    return typeof name === "string" ? [name] : [];
  });
}

function checkPicker(input: SessionLaunchInput): void {
  // /model re-fetches the catalog, so an id added after launch would
  // escape a list of disabled ids. Headless requests use the validated id.
  if (input.managedModels) {
    throw new CliError(
      msg(
        "Sakana Code’s picker cannot enforce this device’s model policy. Use `aiand sakana exec <prompt>`.",
        "Sakana Code のモデル選択画面では、この端末のモデルポリシーを適用できません。`aiand sakana exec <prompt>` を使用してください。",
      ),
    );
  }
}

// Sakana prints a plain `sakana resume` on exit. It would use the normal
// provider. A profile alone also cannot restore an env key or restrictions.
export function resumeHint(profileName: string): string {
  const identity = process.env.AIAND_API_KEY?.trim()
    ? "AIAND_API_KEY"
    : msg(`profile (${profileName})`, `プロファイル（${profileName}）`);
  return msg(
    `To resume on ai&, use the resume subcommand of \`aiand sakana\` with the same ${identity}, endpoint, directory and permission flags.`,
    `ai& で再開するには、同じ ${identity}、接続先、ディレクトリ、権限オプションで \`aiand sakana\` の resume サブコマンドを使用してください。`,
  );
}

export const sakanaAdapter: AgentAdapter = {
  id: "sakana",
  label: "Sakana Code",
  bin: "sakana",
  install: {
    command: "curl -fsSL https://dl.code.sakana.ai/cli/install.sh | sh",
    url: "https://sakana.ai/code/",
  },
  detect: () => detectBinary("sakana"),
  // Terminal auto-resume would relaunch plain sakana without this provider.
  shadowEnv: ["OSC7577_TOKEN", "SAKANA_API_KEY"],
  launcherOnly: true,
  openLaunchesSession: true,
  withLaunchPath,
  infoFlags: ["--version", "-V", "--help", "-h"],
  launchModelFlags: ["--model"],
  managedFiles: () => [],
  probe: async () => ({ active: false, model: null }),
  async enable() {
    throw new CliError(
      msg(
        "Use `aiand sakana` for one session.",
        "セッションごとに `aiand sakana` を実行してください。",
      ),
    );
  },
  disable: async () => undefined,
  async sessionLaunch(input) {
    const args = input.args ?? [];
    const interactive = sessionMode(args) === "interactive";
    if (interactive) checkPicker(input);
    const model = input.model ?? resolveDefault(input.catalog, input.profileModel);
    const home = await persistentHome(
      resolve(process.env.SAKANA_HOME || join(agentHome(), ".sakana")),
    );
    const stripEnv = home ? await providerKeys(home) : [];
    // AIAND_HOME and temporary sessions can both hide the native provider
    // list. Keep its keys out of tools even when we use no saved settings.
    const nativeHome = join(homedir(), ".sakana");
    if (!home || (!process.env.SAKANA_HOME && home !== nativeHome)) {
      stripEnv.push(...(await providerKeys(nativeHome)));
    }
    const config = home ? await sessionConfig(home) : "";
    const aiand = provider(input);
    const overlay = await createSessionOverlay("aiand-sakana-", {
      "providers.json": JSON.stringify({ providers: [aiand] }),
      ...(config ? { "config.toml": config } : {}),
    });
    try {
      // Keep names and project trust across launches, including the first
      // one. Sakana creates both files itself when they are first needed.
      if (!home) {
        printNotes([
          msg(
            "SAKANA_HOME would be created inside a Git repository. Session names and project trust will only last until you exit.",
            "SAKANA_HOME の作成先が Git リポジトリ内のため、セッション名とプロジェクトの信頼設定は終了時に削除されます。",
          ),
        ]);
      } else if (process.platform !== "win32") {
        await mkdir(home, { recursive: true, mode: 0o700 });
        for (const name of SESSION_FILES) {
          await symlink(join(home, name), join(overlay.dir, name));
        }
      }
      const skills = home && join(home, "skills");
      if (skills && existsSync(skills)) await symlink(skills, join(overlay.dir, "skills"));
      if (interactive && isInteractive() && process.platform === "darwin") {
        printNotes([
          msg(
            "Sakana’s /login and /logout change your Mac’s usual Sakana login.",
            "Sakana の /login と /logout は、Mac に保存された通常の Sakana ログイン情報を変更します。",
          ),
        ]);
      }
      return {
        stripEnv,
        env: {
          SAKANA_HOME: overlay.dir,
          SAKANA_MODEL: model,
          SAKANA_BASE_URL: aiand.base_url,
          // Sakana strips this provider variable from shell commands. A key
          // file in a temporary SAKANA_HOME would be readable by those tools.
          SAKANA_API_KEY: input.apiKey,
          SAKANA_DISABLE_AUTOUPDATE: "1",
          AIAND_AGENT_SESSION: "1",
        },
        args: args.includes("--no-web-search") ? [] : ["--no-web-search"],
        async cleanup() {
          await overlay.cleanup();
          if (home && interactive && isInteractive()) {
            printNotes([resumeHint(input.profileName)]);
          }
        },
      };
    } catch (error) {
      await overlay.cleanup();
      throw error;
    }
  },
};
