import { mkdir, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Model } from "../../api/models.js";
import { CliError } from "../../cli/errors.js";
import { msg } from "../../cli/i18n.js";
import { printNotes, safeLine } from "../../cli/output.js";
import { isInteractive } from "../../cli/prompt.js";
import { agentHome } from "../../config.js";
import { printableModelId, resolveDefault, supportsToolCalling } from "../catalog.js";
import { detectBinary } from "../detect.js";
import { takeFlagValues } from "../launch.js";
import { asObject, createSessionOverlay, readJsoncObject } from "../managed-file.js";
import type { AgentAdapter } from "../types.js";
import { sessionConfig } from "./config.js";
import {
  checkedFile,
  checkedHome,
  nativeSakanaHome,
  persistentHome,
  withLaunchPath,
} from "./path.js";
import { startSakanaServer } from "./server.js";
import { copySharedSkills } from "./skills.js";
import { sakanaTempDir } from "./temp.js";

const SESSION_TOKEN = "AIAND_SAKANA_SESSION_TOKEN";

// Sakana trims IDs when looking up overrides. Never turn a malformed ID
// into another model's name or send an invisible choice to the picker.
function selectable(model: Model): boolean {
  const id = model?.id;
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id === id.trim() &&
    printableModelId(id) &&
    !/\p{Default_Ignorable_Code_Point}/u.test(id) &&
    Array.isArray(model.capabilities) &&
    supportsToolCalling(model)
  );
}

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

// The picker asks the local server for the same catalog used here.
function provider(catalog: Model[], baseUrl: string) {
  return {
    id: "aiand",
    base_url: baseUrl,
    env_keys: { api_key: SESSION_TOKEN },
    reasoning_efforts: [],
    model_override: Object.fromEntries(
      catalog.map((model) => [
        model.id,
        { is_representative: true, reasoning_efforts: efforts(model) },
      ]),
    ),
  };
}

// reqwest must reach the local session directly, including on machines
// where the CLI uses a corporate proxy for the upstream connection.
function bypassProxy(stripEnv: string[]) {
  const upper = stripEnv.includes("NO_PROXY") ? undefined : process.env.NO_PROXY;
  const lower = stripEnv.includes("no_proxy") ? undefined : process.env.no_proxy;
  const add = (value: string | undefined): string => {
    if (!value) return "127.0.0.1";
    return value.split(",").some((entry) => ["*", "127.0.0.1"].includes(entry.trim()))
      ? value
      : `${value},127.0.0.1`;
  };
  return { NO_PROXY: add(upper ?? lower), no_proxy: add(lower ?? upper) };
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

// Critical OS and runtime environment variables that a crafted providers.json
// must never strip from the Sakana process environment.
const PROTECTED_ENV_COMMON = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SHELL",
  "USER",
  "LOGNAME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "LANG",
  "LC_ALL",
];

const PROTECTED_ENV_POSIX = new Set(PROTECTED_ENV_COMMON);

const PROTECTED_ENV_WIN32 = new Set([
  ...PROTECTED_ENV_COMMON,
  "USERPROFILE",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "APPDATA",
  "LOCALAPPDATA",
]);

export function isProtectedEnv(
  name: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32"
    ? PROTECTED_ENV_WIN32.has(name.toUpperCase())
    : PROTECTED_ENV_POSIX.has(name);
}

// Sakana normally hides the API-key variables of *all* configured providers
// from tools. Preserve that protection when replacing the provider file.
async function providerKeys(home: string): Promise<string[]> {
  const file = await checkedFile(home, "providers.json");
  if (!file) return [];
  const { providers } = await readJsoncObject(file);
  if (!Array.isArray(providers)) return [];
  return providers.flatMap((entry) => {
    const name = asObject(asObject(entry)?.env_keys)?.api_key;
    return typeof name === "string" && !isProtectedEnv(name) ? [name] : [];
  });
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
  shadowEnv: ["OSC7577_TOKEN", "SAKANA_API_KEY", "SAKANA_MODEL", SESSION_TOKEN],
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
  validateSessionCatalog(catalog) {
    if (!catalog.some(selectable)) {
      throw new CliError(
        msg(
          "No coding models are available for Sakana Code.",
          "Sakana Code で利用できるコーディングモデルがありません。",
        ),
      );
    }
  },
  async sessionLaunch(input) {
    const args = input.args ?? [];
    const interactive = sessionMode(args) === "interactive";
    // Keep the provider file, picker and forwarded requests in agreement.
    const catalog = input.catalog.filter(selectable);
    if (input.model !== undefined && !catalog.some(({ id }) => id === input.model)) {
      throw new CliError(
        msg(
          "Choose a model from the Sakana session's model list.",
          "Sakana セッションのモデル一覧からモデルを選択してください。",
        ),
      );
    }
    const model =
      input.model ?? (catalog.length ? resolveDefault(catalog, input.profileModel) : undefined);
    const requested = resolve(process.env.SAKANA_HOME || join(agentHome(), ".sakana"));
    const temp = await sakanaTempDir();
    const home = await checkedHome(requested, temp.root);
    const persistent = home ? await persistentHome(home) : undefined;
    if (home && !persistent) {
      throw new CliError(
        msg(
          "Keep sessions.db and trusted_repos.json inside SAKANA_HOME. Move the linked files there or point SAKANA_HOME at the directory that stores them.",
          "sessions.db と trusted_repos.json は SAKANA_HOME 内に置いてください。リンク先のファイルを移動するか、保存先のディレクトリを SAKANA_HOME に指定してください。",
        ),
      );
    }
    const stripEnv = home ? await providerKeys(home) : [];
    // Either home override can hide the native provider list. Preserve
    // its exclusions even when the selected home is temporary.
    const nativeHome = nativeSakanaHome();
    if (requested !== nativeHome && home !== nativeHome) {
      stripEnv.push(...(await providerKeys(nativeHome)));
    }
    const config = home ? await sessionConfig(home) : "";
    const failure = Promise.withResolvers<CliError>();
    const server = await startSakanaServer({
      catalog,
      gatewayRequest: input.gatewayRequest,
      onFailure: failure.resolve,
    });
    let removeOverlay: (() => Promise<void>) | undefined;
    async function closeSession() {
      server.close();
      await removeOverlay?.();
    }
    try {
      const overlay = await createSessionOverlay(
        temp.prefix,
        {
          "providers.json": JSON.stringify({
            providers: [provider(catalog, server.baseUrl)],
          }),
          ...(config ? { "config.toml": config } : {}),
        },
        temp.root,
      );
      removeOverlay = overlay.cleanup;
      // Keep names and project trust across launches, including the first
      // one. Sakana creates both files itself when they are first needed.
      if (!persistent) {
        printNotes([
          msg(
            "SAKANA_HOME would be created inside a Git repository. Session names and project trust will only last until you exit.",
            "SAKANA_HOME の作成先が Git リポジトリ内のため、セッション名とプロジェクトの信頼設定は終了時に削除されます。",
          ),
        ]);
      } else {
        await mkdir(persistent.home, { recursive: true, mode: 0o700 });
        for (const { name, target } of persistent.state) {
          await symlink(target, join(overlay.dir, name));
        }
        if (persistent.skills) await symlink(persistent.skills, join(overlay.dir, "skills"));
        if (persistent.sharedSkills) await copySharedSkills(persistent.sharedSkills, overlay.dir);
      }
      if (interactive && isInteractive() && process.platform === "darwin") {
        printNotes([
          msg(
            "Sakana’s /login and /logout change your Mac’s usual Sakana login.",
            "Sakana の /login と /logout は、Mac に保存された通常の Sakana ログイン情報を変更します。",
          ),
        ]);
      }
      return {
        failure: failure.promise,
        stripEnv,
        env: {
          TMPDIR: temp.root,
          SAKANA_HOME: overlay.dir,
          ...(model ? { SAKANA_MODEL: model } : {}),
          SAKANA_BASE_URL: server.baseUrl,
          [SESSION_TOKEN]: server.token,
          ...bypassProxy(stripEnv),
          SAKANA_DISABLE_AUTOUPDATE: "1",
          AIAND_AGENT_SESSION: "1",
        },
        args: args.includes("--no-web-search") ? [] : ["--no-web-search"],
        async cleanup() {
          await closeSession();
          if (home && interactive && isInteractive()) {
            printNotes([resumeHint(input.profileName)]);
          }
        },
      };
    } catch (error) {
      await closeSession();
      throw error;
    }
  },
};
