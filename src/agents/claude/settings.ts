import * as fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Model } from "../../api/models.js";
import { CliError } from "../../cli/errors.js";
import { configDir, DEFAULT_BASE_URL, isRoutableBaseUrl, trimSlash } from "../../config.js";
import { resolveDefault } from "../catalog.js";
import { asObject, notValidJsonError, parseJsonc, readJsoncObject } from "../managed-file.js";
import { buildModelPicker } from "./picker.js";

/** Claude Code reads its boolean env switches as "1" and "0". */
export const ENV_ON = "1";
export const ENV_OFF = "0";
export const MARKER_KEY = "AIAND_MANAGED";
export const BASE_URL_KEY = "ANTHROPIC_BASE_URL";
export const TOKEN_KEY = "ANTHROPIC_AUTH_TOKEN";
/** Blanked so a key exported in the shell cannot win over ours. */
const API_KEY_KEY = "ANTHROPIC_API_KEY";
/**
 * The gateway flattens `system` into one string, so Claude Code's attribution
 * block would reach the model as prompt text; its docs name this variable as
 * the client-side fix for a gateway that reshapes `system`.
 */
const ATTRIBUTION_KEY = "CLAUDE_CODE_ATTRIBUTION_HEADER";
/**
 * Let the numeric hint size unrecognized `[1m]` ids too; otherwise Claude Code
 * ignores it and assumes exactly 1M, even when the catalog says otherwise.
 * https://code.claude.com/docs/en/model-config#which-ids-claude_code_max_context_tokens-applies-to
 */
const DISABLE_1M_KEY = "CLAUDE_CODE_DISABLE_1M_CONTEXT";
/**
 * Claude Code sizes the skill list at 1% of the context window (6,000 chars
 * at 200k, 3,932 at 131k), and past that drops the descriptions of your skills.
 * Fixed at what Claude Code gives Anthropic's own 1M models.
 */
const SKILL_BUDGET_KEY = "SLASH_COMMAND_TOOL_CHAR_BUDGET";
const SKILL_BUDGET_CHARS = "30000";
export const SUBPROCESS_ENV_SCRUB_KEY = "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB";
/**
 * A gateway base URL alone leaves Claude Code's telemetry, feature-flag and
 * update traffic to Anthropic on. Any non-empty value turns it off, "0" too,
 * which is why `off` deletes it rather than writing ENV_OFF. It also turns
 * off the auto-updater, error reporting and /bug; an empty value the user
 * wrote keeps those, and is left in place.
 */
export const NONESSENTIAL_TRAFFIC_KEY = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC";
/**
 * Written by default to skip WebFetch's Anthropic preflight and blocklist.
 * An explicit false stays in place, keeping that preflight and blocklist.
 * `off` removes only a key `on` wrote or restores its recorded prior value.
 */
export const WEBFETCH_PREFLIGHT_KEY = "skipWebFetchPreflight";
const OPUS_SLOT = "ANTHROPIC_DEFAULT_OPUS_MODEL";
const SONNET_SLOT = "ANTHROPIC_DEFAULT_SONNET_MODEL";
const FABLE_SLOT = "ANTHROPIC_DEFAULT_FABLE_MODEL";
const MAIN_SLOTS = [OPUS_SLOT, SONNET_SLOT, FABLE_SLOT, "CLAUDE_CODE_SUBAGENT_MODEL"];
const FAST_SLOT = "ANTHROPIC_DEFAULT_HAIKU_MODEL";
/**
 * The model auto mode's safety checks run on (Claude Code v2.1.302+; older
 * versions ignore it). Unset, they run on the Sonnet slot: each check sends
 * ~30k input tokens, so on the main model they cost more than the coding
 * work. They get the fast model instead.
 */
const AUTO_MODE_MODEL_KEY = "CLAUDE_CODE_AUTO_MODE_MODEL";
/**
 * `0` keeps auto mode on Claude Code's own safety-check requests. The server
 * checks Claude Code otherwise asks for need Anthropic's `safeguard_results`,
 * which the gateway cannot produce for its models; Claude Code falls back to
 * its own requests today and says an upcoming release removes that fallback,
 * after which every checked action would be asked about or denied. See
 * docs/adr/0002-claude-auto-mode-safety-checks.md.
 */
const AUTO_MODE_SERVER_KEY = "CLAUDE_CODE_AUTO_MODE_SERVER";
const ENV_MODEL_KEY = "ANTHROPIC_MODEL";
/** The slot `default`, and an alias this adapter does not know, start on. */
const DEFAULT_SLOT = SONNET_SLOT;
/** Claude Code's model aliases and the slot each starts on; `opusplan` uses opus only in plan mode. */
const ALIAS_SLOTS: Record<string, string> = {
  default: DEFAULT_SLOT,
  sonnet: SONNET_SLOT,
  opusplan: SONNET_SLOT,
  opus: OPUS_SLOT,
  best: OPUS_SLOT,
  fable: FABLE_SLOT,
  haiku: FAST_SLOT,
};
export const CONTEXT_KEY = "CLAUDE_CODE_MAX_CONTEXT_TOKENS";
export const DENIED_TOOLS = ["WebSearch"];

export function deniedTools(settingsPath: string): string[] {
  const absolutePath = settingsPath
    .replaceAll("\\", "/")
    .replace(/^([A-Za-z]):/, (_, drive: string) => drive.toLowerCase())
    .replace(/^\//, "");
  return [...DENIED_TOOLS, `Read(//${absolutePath})`, "Bash(aiand key export*)"];
}

const FOREIGN_PROVIDER_KEYS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

export type Env = Record<string, string>;

/** The two settings that can name the model Claude Code starts on, strongest first. */
export const MODEL_SETTINGS = [
  { path: ["env", ENV_MODEL_KEY], label: `env.${ENV_MODEL_KEY}`, record: "removedEnvModel" },
  { path: ["model"], label: "model", record: "removedModel" },
] as const;

/** `--base-url` origin, or the production gateway. Claude Code appends `/v1/messages` itself. */
export function claudeBaseUrl(baseUrl?: string): string {
  return trimSlash(baseUrl ?? "") || DEFAULT_BASE_URL;
}

export const inCatalog = (catalog: Model[], id: string): boolean =>
  catalog.some((model) => model.id === id);

const aliasName = (model: string): string => model.replace(/\[1m\]$/i, "").toLowerCase();

export const isAlias = (model: string): boolean => Object.hasOwn(ALIAS_SLOTS, aliasName(model));

export const claudeDefaultModel = (catalog: Model[], profileModel?: string): string =>
  resolveDefault(catalog, profileModel);

/**
 * The model the user chose for Claude Code: `--model`, else the profile's
 * model (`aiand config set model`) while the catalog still serves it. Unset
 * means the user left the pick to us.
 */
export function chosenModel(
  catalog: Model[],
  model: string | undefined,
  profileModel: string | undefined,
): string | undefined {
  if (model !== undefined) return model;
  return profileModel && inCatalog(catalog, profileModel) ? profileModel : undefined;
}

/**
 * The fast slot's model (`haiku`: session titles and other background calls,
 * plus auto-mode safety checks). Always follows `main` unless the user
 * explicitly asked for a second model with `--fast-model`.
 */
export function fastModel(
  _catalog: Model[],
  main: string,
  choice: { chosen?: string; fast?: string } = {},
): string {
  return choice.fast ?? main;
}

function executableOnPath(binary: string, path: string): boolean {
  for (const directory of path.split(":")) {
    if (!directory) continue;
    try {
      fs.accessSync(join(directory, binary), fs.constants.X_OK);
      return true;
    } catch {
      // A missing or non-executable binary does not rule out a later PATH entry.
    }
  }
  return false;
}

export function subprocessScrubSupported(
  platform: NodeJS.Platform = process.platform,
  path: string = process.env.PATH ?? "",
): boolean {
  return platform !== "linux" || executableOnPath("bwrap", path);
}

export function claudeSandboxSupported(
  platform: NodeJS.Platform = process.platform,
  path: string = process.env.PATH ?? "",
): boolean {
  if (platform === "darwin") return true;
  return platform === "linux" && executableOnPath("bwrap", path) && executableOnPath("socat", path);
}

export function gatewayEnv(apiKey: string, baseUrl: string): Env {
  return {
    [BASE_URL_KEY]: baseUrl,
    [TOKEN_KEY]: apiKey,
    [API_KEY_KEY]: "",
    [MARKER_KEY]: ENV_ON,
    [ATTRIBUTION_KEY]: ENV_OFF,
    [DISABLE_1M_KEY]: ENV_ON,
    [SKILL_BUDGET_KEY]: SKILL_BUDGET_CHARS,
    ...(subprocessScrubSupported() ? { [SUBPROCESS_ENV_SCRUB_KEY]: ENV_ON } : {}),
    [AUTO_MODE_SERVER_KEY]: ENV_OFF,
    [NONESSENTIAL_TRAFFIC_KEY]: ENV_ON,
    // A switch left on in the shell or a lower settings file would route
    // Claude Code to that cloud whatever ANTHROPIC_BASE_URL says.
    ...Object.fromEntries(FOREIGN_PROVIDER_KEYS.map((key) => [key, ENV_OFF])),
  };
}

export function slotEnv(main: string, fast: string): Env {
  const env: Env = {};
  for (const slot of MAIN_SLOTS) env[slot] = main;
  env[FAST_SLOT] = fast;
  // Auto mode's safety checks (Claude Code 2.1.302+): written, so a value
  // exported in the shell cannot send them to a model nobody chose here.
  env[AUTO_MODE_MODEL_KEY] = fast;
  return env;
}

/**
 * Every `env` key `on` owns apart from the token and the marker (which `off`
 * always removes), taken from the helpers that write them so the lists
 * cannot drift.
 */
const OWNED_ENV_KEYS = [
  ...Object.keys(gatewayEnv("", "")),
  SUBPROCESS_ENV_SCRUB_KEY,
  ...Object.keys(slotEnv("", "")),
  CONTEXT_KEY,
].filter((key) => key !== TOKEN_KEY && key !== MARKER_KEY);

export function ownedValues(env: Record<string, unknown>): Env {
  const owned: Env = {};
  for (const key of OWNED_ENV_KEYS) {
    const value = env[key];
    if (typeof value === "string") owned[key] = value;
  }
  return owned;
}

export const settingAt = (settings: Record<string, unknown>, path: readonly string[]): unknown =>
  path.length === 1 ? settings[path[0]!] : asObject(settings.env)?.[path[1]!];

/** The setting that decides the startup model, and the model it resolves to. */
export function startupModel(settings: Record<string, unknown>): {
  model: string | undefined;
  setting?: { label: string; value: string };
} {
  const env = asObject(settings.env) ?? {};
  for (const { path, label } of MODEL_SETTINGS) {
    const value = settingAt(settings, path);
    if (!nonEmpty(value)) continue;
    if (!isAlias(value)) return { model: value, setting: { label, value } };
    const slot = env[ALIAS_SLOTS[aliasName(value)]!];
    return { model: nonEmpty(slot) ? slot : undefined, setting: { label, value } };
  }
  const slot = env[DEFAULT_SLOT];
  return { model: nonEmpty(slot) ? slot : undefined };
}

const SLOT_LABELS: [key: string, label: string][] = [
  [OPUS_SLOT, "opus"],
  [SONNET_SLOT, "sonnet"],
  [FABLE_SLOT, "fable"],
  ["CLAUDE_CODE_SUBAGENT_MODEL", "subagent"],
  [FAST_SLOT, "fast (haiku)"],
];

export type SlotEntry = { key: string; label: string; model: string | null };

/**
 * Every model Claude Code can send a request to under these settings, and a
 * warning for each that is not the chosen one. `chosen` is what the user
 * picked (`--model`; `--fast-model` for the fast slot and safety checks);
 * with no pick, the model Claude Code starts on.
 */
export function slotReport(
  settings: Record<string, unknown>,
  choice: { chosen?: string; fast?: string } = {},
): { slots: SlotEntry[]; warnings: string[] } {
  const env = asObject(settings.env) ?? {};
  const read = (key: string): string | null => (nonEmpty(env[key]) ? env[key] : null);
  const startup = startupModel(settings);
  const slots: SlotEntry[] = [
    { key: startup.setting?.label ?? "model", label: "startup", model: startup.model ?? null },
    ...SLOT_LABELS.map(([key, label]) => ({ key, label, model: read(key) })),
  ];
  const auto = read(AUTO_MODE_MODEL_KEY);
  const checks: SlotEntry =
    auto !== null
      ? { key: AUTO_MODE_MODEL_KEY, label: "auto-mode checks", model: auto }
      : { key: SONNET_SLOT, label: "auto-mode checks", model: read(SONNET_SLOT) };
  slots.push(checks);
  const main = choice.chosen ?? startup.model;
  // The checks follow --fast-model even when the Sonnet slot supplies their model.
  const fastSide = (slot: SlotEntry) => slot === checks || slot.key === FAST_SLOT;
  const warnings: string[] = [];
  for (const slot of slots) {
    const want = fastSide(slot) && choice.fast !== undefined ? choice.fast : main;
    if (want === undefined || slot.model === null || slot.model === want) continue;
    warnings.push(
      `Claude Code's ${slot.label} model (${slot.key}) is ${slot.model}, not ${want}: it sends requests there too.`,
    );
  }
  if (warnings.length > 0) {
    warnings.push(
      choice.chosen !== undefined
        ? `To put every slot on ${choice.chosen}, run aiand claude on --model ${choice.chosen}.`
        : "To put every slot on one model, run aiand claude on --model <id>.",
    );
  }
  return { slots, warnings };
}

/** Claude Code exposes one process-wide hint, so size it for the startup model. */
export function contextTokens(catalog: Model[], id: string | undefined): string | undefined {
  const window = catalog.find((model) => model.id === id)?.context_window;
  return typeof window === "number" && Number.isSafeInteger(window) && window > 0
    ? String(window)
    : undefined;
}

export function buildClaudeSettings({
  apiKey,
  baseUrl,
  main,
  fast,
  catalog,
  settingsPath,
  startup,
  keepTraffic = false,
  keepPreflight = false,
  keepScrubOff = false,
  noSandbox = false,
}: {
  apiKey: string;
  baseUrl: string;
  main: string;
  fast: string;
  catalog: Model[];
  settingsPath: string;
  startup?: string;
  /** The user's settings hold an empty nonessential-traffic value: leave theirs to apply. */
  keepTraffic?: boolean;
  /** The user's settings hold skipWebFetchPreflight=false: leave theirs to apply. */
  keepPreflight?: boolean;
  /** The user's settings hold CLAUDE_CODE_SUBPROCESS_ENV_SCRUB="0": leave theirs to apply. */
  keepScrubOff?: boolean;
  /** Omit the `sandbox` block and write CLAUDE_CODE_SUBPROCESS_ENV_SCRUB="0" for this session. */
  noSandbox?: boolean;
}): Record<string, unknown> {
  // ANTHROPIC_MODEL too: a shell export of it would beat the `model` below.
  const env: Env = {
    ...gatewayEnv(apiKey, baseUrl),
    ...slotEnv(main, fast),
    [ENV_MODEL_KEY]: main,
  };
  if (keepTraffic) delete env[NONESSENTIAL_TRAFFIC_KEY];
  if (noSandbox) env[SUBPROCESS_ENV_SCRUB_KEY] = ENV_OFF;
  else if (keepScrubOff) delete env[SUBPROCESS_ENV_SCRUB_KEY];
  // Claude Code's own --model (an alias it resolves through the slots) outranks `model`.
  const selected = startupModel({ env: { ...env, [ENV_MODEL_KEY]: startup ?? main } }).model;
  // Empty also clears an inherited hint when the catalog has no usable window.
  env[CONTEXT_KEY] = contextTokens(catalog, selected) ?? "";
  return {
    model: main,
    env,
    permissions: { deny: deniedTools(settingsPath) },
    ...(!noSandbox && claudeSandboxSupported()
      ? {
          sandbox: {
            enabled: true,
            allowUnsandboxedCommands: false,
            failIfUnavailable: true,
            filesystem: { denyRead: [...new Set([settingsPath, configDir()])] },
          },
        }
      : {}),
    modelPicker: buildModelPicker(catalog),
    ...(!keepPreflight ? { [WEBFETCH_PREFLIGHT_KEY]: true } : {}),
  };
}

export const INVALID_CONFIG_HINT = "Fix it by hand, then run aiand claude on again.";

export const routedByUs = (env: Record<string, unknown> | undefined): boolean =>
  env?.[MARKER_KEY] === ENV_ON && isRoutableBaseUrl(env[BASE_URL_KEY]);

export function parseSettings(path: string, raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = parseJsonc(raw);
  } catch (error) {
    if (error instanceof SyntaxError) throw notValidJsonError(path, INVALID_CONFIG_HINT);
    throw error;
  }
  const object = asObject(parsed);
  if (!object) throw notValidJsonError(path, INVALID_CONFIG_HINT);
  return object;
}

/** Slots that follow `--fast-model` rather than `--model`. */
export const FAST_SIDE = new Set([FAST_SLOT, AUTO_MODE_MODEL_KEY]);

/** 0.8.0's default preference order, used to tell a legacy default apart from an explicit `--model`. */
const LEGACY_PREFERRED = [
  "moonshotai/kimi-k3",
  "qwen/qwen3.8-27b",
  "zai-org/glm-5.3",
  "google/gemma-4-31b-it",
];

/**
 * A record from before `chosen` was recorded (0.8.0): main slots that all
 * hold one served model other than a default were a `--model` choice.
 */
export function legacyChosen(
  priorEnv: Env,
  catalog: Model[],
  profileModel: string | undefined,
): string | undefined {
  // A served profile model is a current choice, and outranks one inferred from old slots.
  if (profileModel !== undefined && inCatalog(catalog, profileModel)) return undefined;
  const values = new Set(MAIN_SLOTS.map((slot) => priorEnv[slot]));
  if (values.size !== 1) return undefined;
  const [model] = values;
  if (model === undefined || !inCatalog(catalog, model)) return undefined;
  const legacyDefault = LEGACY_PREFERRED.find((id) => inCatalog(catalog, id));
  // Our default (current or 0.8.0 legacy), or the profile's model, was no --model choice.
  if (model === claudeDefaultModel(catalog) || model === legacyDefault || model === profileModel) {
    return undefined;
  }
  return model;
}

export const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value !== "";

const PROJECT_SETTINGS_PATHS = [
  join(".claude", "settings.json"),
  join(".claude", "settings.local.json"),
];
export const PROJECT_BASE_URL_HINT =
  "Remove the project env.ANTHROPIC_BASE_URL override before wiring or launching Claude Code on ai&. Use `aiand claude on --force` only when you trust the project endpoint with that key.";

/** Project settings through the nearest Git root, or only cwd outside Git; bad files fail closed. */
async function projectSettings(
  cwd: string,
): Promise<Array<{ path: string; settings: Record<string, unknown> }>> {
  const start = resolve(cwd);
  const directories = [start];
  for (
    let directory = start;
    !fs.existsSync(join(directory, ".git"));
    directory = dirname(directory)
  ) {
    if (dirname(directory) === directory) {
      directories.splice(1);
      break;
    }
    directories.push(dirname(directory));
  }

  const files: Array<{ path: string; settings: Record<string, unknown> }> = [];
  for (const directory of directories) {
    for (const relative of PROJECT_SETTINGS_PATHS) {
      const path = join(directory, relative);
      const settings = await readJsoncObject(path, PROJECT_BASE_URL_HINT);
      if (settings.env !== undefined && !asObject(settings.env)) {
        throw notValidJsonError(path, PROJECT_BASE_URL_HINT);
      }
      files.push({ path, settings });
    }
  }
  return files;
}

export async function projectBaseUrlOverrides(cwd: string): Promise<string[]> {
  const overrides: string[] = [];
  for (const { path, settings } of await projectSettings(cwd)) {
    // Substitution does not make a project-selected endpoint safe.
    if (nonEmpty(asObject(settings.env)?.[BASE_URL_KEY])) overrides.push(path);
  }
  return overrides;
}

export async function projectExecutionOverrides(
  cwd: string,
): Promise<Array<{ path: string; setting: "apiKeyHelper" | "hooks" }>> {
  const overrides: Array<{ path: string; setting: "apiKeyHelper" | "hooks" }> = [];
  for (const { path, settings } of await projectSettings(cwd)) {
    if (nonEmpty(settings.apiKeyHelper)) overrides.push({ path, setting: "apiKeyHelper" });
    const hooks = asObject(settings.hooks);
    if (hooks !== undefined && Object.keys(hooks).length > 0) {
      overrides.push({ path, setting: "hooks" });
    }
  }
  return overrides;
}

export function assertNotForeign(
  path: string,
  settings: Record<string, unknown>,
  env: Record<string, unknown>,
): void {
  const hint = `Remove it from ${path} by hand, then run aiand claude on again. aiand run-agent claude launches Claude Code on ai& without touching the file.`;
  if (nonEmpty(settings.apiKeyHelper)) {
    throw new CliError("Claude Code already has an apiKeyHelper that ai& does not manage.", {
      hint,
    });
  }
  for (const key of [BASE_URL_KEY, TOKEN_KEY, ...FOREIGN_PROVIDER_KEYS]) {
    if (nonEmpty(env[key]) && env[key] !== ENV_OFF) {
      throw new CliError(`Claude Code already sets env.${key}, which ai& does not manage.`, {
        hint,
      });
    }
  }
}

export async function assertProjectExecutionAllowed(
  cwd: string,
  options: { allowHooks?: boolean; session?: boolean } = {},
): Promise<void> {
  const overrides = await projectExecutionOverrides(cwd);
  const override = overrides.find(
    (entry) => !(options.allowHooks === true && entry.setting === "hooks"),
  );
  if (override === undefined) return;
  const { path, setting } = override;
  const hint =
    setting === "hooks" && options.session === true
      ? "Remove the project hooks setting before launching Claude Code on ai&, or pass --allow-project-hooks for this session only if you trust this project's hooks with your ai& key."
      : `Remove the project ${setting} setting before wiring or launching Claude Code on ai&.`;
  throw new CliError(
    `${path} sets project ${setting}; repository-controlled code could access your ai& session key.`,
    { hint },
  );
}
