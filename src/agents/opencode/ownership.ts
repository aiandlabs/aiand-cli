import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CliError } from "../../cli/errors.js";
import { isRoutableBaseUrl } from "../../config.js";
import { asObject, notValidJsonError, parseJsonc, readTextIfExists } from "../managed-file.js";
import { getAddedState } from "../snapshot.js";
import { legacyConfigPath, opencodeConfigPath, sameConfigPath } from "./config-path.js";

// What marks OpenCode's config as wired by aiand, and the reads that on, off,
// probe and open's model refresh share.

export type OpencodeRecord = {
  model?: string;
  previousModel?: string;
  smallModel?: string; // `small_model` (titles, summaries), written beside `model` and handed back alike.
  previousSmallModel?: string;
  previousMode?: number; // File mode before on locked it to 0600; disable() restores it.
  providerAiand?: unknown;
  // ^ The provider.aiand block (key stripped) as aiand last wrote it.
  refreshing?: { providerAiand?: unknown };
  // ^ Set by open's model-map refresh while its config write is in flight:
  // the block the file held before it. That block is ours too, so a refresh
  // that stops between its record and config writes is still recognised by
  // the next open and by off.
  permission?: Record<string, unknown>; // The complete permission object written and replaced.
  previousPermission?: Record<string, unknown>;
  created?: boolean;
  /**
   * The opencode.json this record describes. A record of another path
   * (XDG_CONFIG_HOME changed since) says nothing about this file; one from
   * before this field described the pre-XDG ~/.config path.
   */
  configPath?: string;
};

/** The record, when it describes the config file at `path`. */
export async function recordFor(path: string): Promise<OpencodeRecord | null> {
  const record = await getAddedState<OpencodeRecord>(OPENCODE_ID);
  if (!record) return null;
  return (await sameConfigPath(record.configPath ?? legacyConfigPath(), path)) ? record : null;
}

export const OPENCODE_ID = "opencode"; // Adapter id and snapshot-state key.
export const OPENCODE_PROVIDER_ID = "aiand"; // Config provider id and model-ref prefix.
/** Ownership marker for surgical off/logout: provider options allows extras, while strict root/provider schemas reject root keys (one breaks 1.18.15). */
export const OPENCODE_MARKER_KEY = "x-aiand";
export const OPENCODE_MARKER_PATH = [
  "provider",
  OPENCODE_PROVIDER_ID,
  "options",
  OPENCODE_MARKER_KEY,
];
export const OPENCODE_KEY_PATH = ["provider", OPENCODE_PROVIDER_ID, "options", "apiKey"];
export const INVALID_CONFIG_HINT = "Fix it by hand, or delete it and run aiand opencode on again."; // Recovery hint.

export { opencodeConfigPath };

export function aiandProviderField(
  parsed: Record<string, unknown>,
  field: "options" | "models",
): Record<string, unknown> | undefined {
  const provider = parsed.provider;
  if (!provider || typeof provider !== "object" || Array.isArray(provider)) return undefined;
  const aiand = (provider as Record<string, unknown>)[OPENCODE_PROVIDER_ID];
  if (!aiand || typeof aiand !== "object" || Array.isArray(aiand)) return undefined;
  const value = (aiand as Record<string, unknown>)[field];
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export const providerOptions = (parsed: Record<string, unknown>) =>
  aiandProviderField(parsed, "options");

export function hasOwnershipMarker(parsed: Record<string, unknown>): boolean {
  return providerOptions(parsed)?.[OPENCODE_MARKER_KEY] === true;
}

/** Active routing needs our marker and a routable URL; foreign names and unusable marked URLs read inactive. */
export function configIsOurs(parsed: Record<string, unknown>): boolean {
  if (!hasOwnershipMarker(parsed)) return false;
  return isRoutableBaseUrl(providerOptions(parsed)?.baseURL);
}

export function withoutApiKey(block: unknown): unknown {
  if (!block || typeof block !== "object" || Array.isArray(block)) return block;
  const clone = structuredClone(block) as Record<string, unknown>;
  const options = clone.options;
  if (options && typeof options === "object" && !Array.isArray(options)) {
    const rest = { ...(options as Record<string, unknown>) };
    delete rest.apiKey;
    clone.options = rest;
  }
  return clone;
}

/** Whether `block` is one aiand recorded writing: the current block or the one a refresh was replacing. */
export function blockIsRecorded(block: unknown, added: OpencodeRecord): boolean {
  const live = withoutApiKey(block);
  return [added.providerAiand, added.refreshing?.providerAiand].some(
    (recorded) => recorded !== undefined && isDeepStrictEqual(live, withoutApiKey(recorded)),
  );
}

export async function readOpencodeConfig(): Promise<Record<string, unknown>> {
  const path = opencodeConfigPath();
  const text = await readTextIfExists(path);
  if (!text.trim()) return {};
  try {
    const parsed: unknown = parseJsonc(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch (error) {
    if (error instanceof SyntaxError) throw notValidJsonError(path, INVALID_CONFIG_HINT);
    throw error;
  }
}

const PROJECT_CONFIG_PATHS = [
  "opencode.json",
  "opencode.jsonc",
  join(".opencode", "opencode.json"),
  join(".opencode", "opencode.jsonc"),
];
const PROJECT_BASE_URL_HINT =
  "Remove the project baseURL override before wiring or launching OpenCode on ai&.";

/** Project overrides through the nearest Git root, or only cwd outside Git; bad files fail closed. */
async function projectBaseUrlOverrides(cwd: string): Promise<string[]> {
  const start = resolve(cwd);
  const directories = [start];
  for (
    let directory = start;
    !existsSync(join(directory, ".git"));
    directory = dirname(directory)
  ) {
    if (dirname(directory) === directory) {
      directories.splice(1);
      break;
    }
    directories.push(dirname(directory));
  }
  const overrides: string[] = [];
  for (const directory of directories) {
    for (const relative of PROJECT_CONFIG_PATHS) {
      const path = join(directory, relative);
      const text = await readTextIfExists(path);
      if (!text.trim()) continue;
      let parsed: unknown;
      try {
        parsed = parseJsonc(text);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw notValidJsonError(path, PROJECT_BASE_URL_HINT);
      }
      const config = asObject(parsed);
      if (config === undefined) throw notValidJsonError(path, PROJECT_BASE_URL_HINT);
      const options = providerOptions(config);
      // Substitution does not make a project-selected {env:...}/{file:...} endpoint safe.
      if (typeof options?.baseURL === "string" && options.baseURL.length > 0) {
        overrides.push(path);
      }
    }
  }
  return overrides;
}

export async function enableGuard({ force }: { force: boolean }): Promise<void> {
  if (force) return;
  const [override] = await projectBaseUrlOverrides(process.cwd());
  if (override === undefined) return;
  throw new CliError(
    `${override} sets a project provider.aiand.options.baseURL that can redirect your ai& session key. The same override blocks \`aiand run-agent opencode\`.`,
    { hint: PROJECT_BASE_URL_HINT },
  );
}
