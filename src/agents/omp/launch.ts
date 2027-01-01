import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CliError } from "../../cli/errors.js";
import { agentHome } from "../../config.js";
import { PRIVATE_FILE_MODE } from "../../fsutil.js";
import { resolveDefault } from "../catalog.js";
import { asObject, createSessionOverlay, readTextIfExists, writeKeyFile } from "../managed-file.js";
import { getAddedState } from "../snapshot.js";
import type { SessionLaunchInput } from "../types.js";
import { withOmpKeyExportDeny } from "./approvals.js";
import {
  assertOmpModelId,
  buildOmpProviderBlock,
  editOmpProviderBlock,
  OMP_MARKER,
  OMP_MARKER_KEY,
  OMP_PROVIDER_ID,
  type OmpProviderOwnership,
  readOmpProviderBlock,
} from "./provider.js";
import { type YamlValue, yamlDelete, yamlRender, yamlSet } from "./yaml.js";

/**
 * Built-in OMP providers whose startup discovery probes external hosts without
 * credentials (including Alibaba DashScope). Disabled inside the ephemeral
 * `run-agent omp` overlay so a session aimed solely at ai& does not dial them.
 */
export const OMP_UNAUTH_DISCOVERY_PROVIDERS = [
  "alibaba-coding-plan",
  "charm-hyper",
  "commandcode",
  "kilo",
  "venice",
  "zenmux",
] as const;

/**
 * Every non-aiand built-in provider in pinned Oh My Pi v18.4.4, plus its
 * implicit llama.cpp provider. Kept here so Launcher startup never discovers
 * this list at runtime. The six-provider export above remains the persistent
 * `on`/open telemetry contract; this is only the throwaway session overlay.
 */
export const OMP_MANAGED_STARTUP_DISABLED_PROVIDERS: readonly string[] = [
  "abliteration",
  "aimlapi",
  "alibaba-coding-plan",
  "alibaba-token-plan",
  "amazon-bedrock",
  "anthropic",
  "apple",
  "azure",
  "baseten",
  "bedrock-mantle",
  "cerebras",
  "charm-hyper",
  "cline-pass",
  "cloudflare-ai-gateway",
  "commandcode",
  "coreweave",
  "cursor",
  "deepinfra",
  "deepseek",
  "devin",
  "firepass",
  "fireworks",
  "github-copilot",
  "gitlab-duo",
  "gitlab-duo-agent",
  "gmi-cloud",
  "google",
  "google-antigravity",
  "google-gemini-cli",
  "google-vertex",
  "groq",
  "huggingface",
  "kilo",
  "kimi-code",
  "litellm",
  "llama.cpp",
  "lm-studio",
  "local",
  "meta",
  "minimax",
  "minimax-code",
  "minimax-code-cn",
  "mistral",
  "moonshot",
  "muse-code",
  "nanogpt",
  "novita",
  "nvidia",
  "ollama",
  "ollama-cloud",
  "openai",
  "openai-codex",
  "opencode-go",
  "opencode-zen",
  "openrouter",
  "qianfan",
  "qwen-portal",
  "sakana",
  "siliconflow",
  "siliconflow-cn",
  "singularityapi-dev",
  "singularityapi-tech",
  "stepfun",
  "synthetic",
  "together",
  "typesafe",
  "umans",
  "venice",
  "vercel-ai-gateway",
  "vllm",
  "wafer-serverless",
  "web",
  "xai",
  "xai-oauth",
  "xiaomi",
  "xiaomi-token-plan-ams",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-sgp",
  "yolo-auto",
  "zai",
  "zenmux",
  "zhipu-coding-plan",
];

/** The stamp as a models.yml line, bare or quoted. */
const OMP_MARKER_RE = new RegExp(
  `^[ \\t]*["']?${OMP_MARKER_KEY}["']?[ \\t]*:[ \\t]*["']?${OMP_MARKER}["']?[ \\t]*$`,
  "m",
);

export function ompCarriesWiring(text: string): boolean {
  return OMP_MARKER_RE.test(text);
}

/** The agent config dir: ~/.omp/agent/, or $PI_CONFIG_DIR when set. */
function ompAgentDir(): string {
  if (process.env.PI_CODING_AGENT_DIR) return process.env.PI_CODING_AGENT_DIR;
  return join(agentHome(), process.env.PI_CONFIG_DIR || ".omp", "agent");
}

/** Where omp keeps session history: the agent dir's `sessions/`, or the
 *  XDG data dir omp migrated to (`$XDG_DATA_HOME/omp/sessions`) when the
 *  user ran `omp config init-xdg`. Mirrors DirResolver (dirs.ts:365-399):
 *  XDG applies only on linux/darwin, only when the agent dir is the
 *  default one, and only when the XDG dir exists. */
function ompSessionsDir(): string {
  if (process.env.PI_CODING_AGENT_DIR) return join(ompAgentDir(), "sessions");
  if (process.platform === "linux" || process.platform === "darwin") {
    const xdg = process.env.XDG_DATA_HOME || join(agentHome(), ".local", "share");
    const migrated = join(xdg, "omp");
    if (existsSync(migrated)) return join(migrated, "sessions");
  }
  return join(ompAgentDir(), "sessions");
}

export function ompModelsPath(): string {
  return join(ompAgentDir(), "models.yml");
}
export function ompConfigPath(): string {
  return join(ompAgentDir(), "config.yml");
}

/** Refuse to strand the old dir's key when a second omp dir is wired. */
export async function ompEnableGuard(): Promise<void> {
  const wired = (await getAddedState<{ modelsPath?: string }>("omp"))?.modelsPath;
  if (!wired || resolve(wired) === resolve(ompModelsPath())) return;
  if (!OMP_MARKER_RE.test(await readTextIfExists(wired).catch(() => ""))) return;
  throw new CliError(`Oh My Pi is already wired through ${dirname(wired)}.`, {
    hint: "Run aiand omp off first, then aiand omp on for the new agent dir.",
  });
}

/** JSON-safe telemetry ownership retained by the adapter's private added-state record. */
export type OmpTelemetryRecord = {
  /** The startup.checkUpdate before the first managed false-policy `on`. */
  previousCheckUpdate?: YamlValue;
  /** The checkUpdate suppression aiand owns; absent when false predated `on`. */
  wroteCheckUpdate?: false;
  /** The disabledProviders sequence before the first managed false-policy `on`. */
  previousDisabledProviders?: YamlValue[];
  /** Shared discovery provider ids absent before `on`, hence removable by `off`. */
  addedDisabledProviders?: string[];
};

/** Apply explicit false-policy suppression, or carry existing ownership without relaxing it. */
export function applyOmpTelemetry(
  text: string,
  config: Record<string, unknown>,
  telemetry: boolean | undefined,
  prior: OmpTelemetryRecord | undefined,
  providers: readonly string[],
): { text: string; record: OmpTelemetryRecord | undefined } {
  if (telemetry !== false) return { text, record: prior };

  let previousCheckUpdate = prior?.previousCheckUpdate;
  let wroteCheckUpdate = prior?.wroteCheckUpdate;
  const checkUpdate = asObject(config.startup)?.checkUpdate as YamlValue | undefined;
  if (wroteCheckUpdate === undefined) {
    if (checkUpdate !== false) {
      previousCheckUpdate = checkUpdate;
      wroteCheckUpdate = false;
    } else {
      // Suppression that predates aiand stays the user's: off must not delete it.
      previousCheckUpdate = undefined;
    }
  }
  if (wroteCheckUpdate === false && checkUpdate !== false) {
    text = yamlSet(text, ["startup", "checkUpdate"], false);
  }

  const disabled = config.disabledProviders;
  if (disabled !== undefined && disabled !== null && !Array.isArray(disabled)) {
    throw new SyntaxError("disabledProviders is not a sequence");
  }
  const current = (disabled as YamlValue[] | null | undefined) ?? [];
  let previousDisabledProviders = prior?.previousDisabledProviders;
  let addedDisabledProviders = prior?.addedDisabledProviders;
  if (addedDisabledProviders === undefined) {
    previousDisabledProviders = disabled == null ? undefined : [...current];
    addedDisabledProviders = providers.filter((provider) => !current.includes(provider));
  }
  const merged = [...current, ...providers.filter((provider) => !current.includes(provider))];
  if (merged.length !== current.length) text = yamlSet(text, ["disabledProviders"], merged);

  const record =
    prior === undefined && wroteCheckUpdate === undefined && addedDisabledProviders === undefined
      ? undefined
      : {
          previousCheckUpdate,
          wroteCheckUpdate,
          previousDisabledProviders,
          addedDisabledProviders,
        };
  return { text, record };
}

/** Remove only managed telemetry values whose ownership the record proves. */
export function stripOmpTelemetry(
  text: string,
  config: Record<string, unknown>,
  added: OmpTelemetryRecord | undefined,
  notes: string[],
): string {
  if (added === undefined) return text;
  const checkUpdate = asObject(config.startup)?.checkUpdate;
  if (added.wroteCheckUpdate === false) {
    if (checkUpdate === false) {
      text =
        added.previousCheckUpdate !== undefined
          ? yamlSet(text, ["startup", "checkUpdate"], added.previousCheckUpdate)
          : yamlDelete(text, ["startup", "checkUpdate"]);
    } else if (checkUpdate !== undefined) {
      notes.push("left startup.checkUpdate because you edited it");
    }
  }

  if (added.addedDisabledProviders === undefined) return text;
  const disabled = config.disabledProviders;
  if (disabled === undefined || disabled === null) return text;
  if (!Array.isArray(disabled)) {
    notes.push("left disabledProviders because you edited it");
    return text;
  }
  const owned = new Set(added.addedDisabledProviders);
  const remaining = (disabled as YamlValue[]).filter(
    (provider) => !(typeof provider === "string" && owned.has(provider)),
  );
  if (remaining.length === disabled.length) return text;
  return remaining.length === 0 && added.previousDisabledProviders === undefined
    ? yamlDelete(text, ["disabledProviders"])
    : yamlSet(text, ["disabledProviders"], remaining);
}

/** Render model mappings one at a time: yamlRender escapes every scalar but
 * intentionally handles only scalar items in its general-purpose sequences. */
function renderSessionModels(provider: { [key: string]: YamlValue }): string {
  const entries = provider.models;
  if (entries === undefined) return yamlRender({ providers: { [OMP_PROVIDER_ID]: provider } });
  if (!Array.isArray(entries)) throw new Error("Oh My Pi models must be a sequence");
  const override = Object.fromEntries(Object.entries(provider).filter(([key]) => key !== "models"));
  const prefix = yamlRender({ providers: { [OMP_PROVIDER_ID]: override } }).trimEnd();
  const rows: string[] = [];
  for (const entry of entries) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("Oh My Pi model entries must be mappings");
    }
    const [first, ...rest] = yamlRender(entry).trimEnd().split("\n");
    rows.push(`      - ${first}`, ...rest.map((line) => `        ${line}`));
  }
  return `${prefix}\n    models:\n${rows.join("\n")}\n`;
}

/**
 * Works with no prior `on`: a throwaway overlay becomes
 * PI_CODING_AGENT_DIR holding only a generated models.yml (the persistent
 * override plus this session's local catalog) and config.yml with the key-export
 * deny and optional modelRoles.default pin at 0600. The key never rides the child env —
 * the overlay file is how omp reads it — and cleanup removes the overlay after
 * the child exits.
 * Real session history survives in the user's own session dir — omp's
 * default agent dir, its XDG location when migrated, or an explicit
 * PI_CODING_AGENT_SESSION_DIR — pointed at through that env var.
 */
export async function ompSessionLaunch(input: SessionLaunchInput) {
  let model = input.model;
  if (model === "native") model = undefined;
  else if (model === undefined) model = resolveDefault(input.catalog, input.profileModel);
  if (model !== undefined) assertOmpModelId(model);
  const provider = buildOmpProviderBlock({
    baseUrl: input.baseUrl,
    apiKey: input.apiKey,
    catalog: input.catalog,
  });
  const files: Record<string, string> = {
    "models.yml": renderSessionModels(provider),
  };
  const overlayConfig: Record<string, YamlValue> = {
    ...(model === undefined ? {} : { modelRoles: { default: `${OMP_PROVIDER_ID}/${model}` } }),
    startup: { checkUpdate: false },
    disabledProviders: [...OMP_MANAGED_STARTUP_DISABLED_PROVIDERS],
    ...(input.telemetry === false ? { telemetry: { otlpExportEnabled: false } } : {}),
  };
  files["config.yml"] = withOmpKeyExportDeny(yamlRender(overlayConfig)).text;
  const overlay = await createSessionOverlay("aiand-omp-", files);
  const args = model === undefined ? [] : ["--model", `${OMP_PROVIDER_ID}/${model}`];
  // Non-TTY stdin: ask for an explicit one-shot mode. A piped prompt must
  // process and exit, not sit on an interactive session.
  if (!process.stdin.isTTY) args.push("--print");
  return {
    env: {
      PI_CODING_AGENT_DIR: overlay.dir,
      PI_CODING_AGENT_SESSION_DIR: process.env.PI_CODING_AGENT_SESSION_DIR ?? ompSessionsDir(),
    },
    // --model pins the routing; a user-supplied --provider/--api-key/
    // --models would override the overlay, so they are stripped with the
    // rest of the routing flags (both `--flag value` and `--flag=value`).
    args,
    stripPassthroughFlags: ["--model", "--provider", "--api-key", "--models"],
    cleanup: overlay.cleanup,
  };
}

export async function ompRefreshKey(input: {
  apiKey: string;
  previousKey?: string;
}): Promise<boolean> {
  // Marker-gated like disable(): a foreign `aiand`-named provider keeps
  // its own key untouched. A models.yml that cannot be parsed must not
  // hard-fail the rebake either: report untouched and leave the file
  // for a by-hand fix.
  const raw = await readTextIfExists(ompModelsPath());
  const ownership: OmpProviderOwnership = readOmpProviderBlock(raw);
  if (ownership.kind !== "ours") return false;
  const bakedKey = ownership.block.apiKey;
  // A same-key no-op still counts as touched: an idempotent rebake reports
  // refreshed.
  if (bakedKey === input.apiKey) return true;
  // A rotation swaps only the key it replaced: a config baked from another
  // profile keeps routing to that profile's org.
  if (input.previousKey !== undefined && bakedKey !== input.previousKey) return false;
  await writeKeyFile(ompModelsPath(), editOmpProviderBlock(raw, "apiKey", input.apiKey), {
    mode: PRIVATE_FILE_MODE,
    agentId: "omp",
  });
  return true;
}
