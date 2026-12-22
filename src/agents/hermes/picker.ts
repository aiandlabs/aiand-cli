import type { Model } from "../../api/models.js";
import { writeFileAtomic } from "../../config.js";
import { existingFileMode } from "../../fsutil.js";
import { readTextIfExists } from "../managed-file.js";
import { getAddedState } from "../snapshot.js";
import type { RefreshModelsInput } from "../types.js";
import { HERMES_PROVIDER_API_KEY_ENV } from "./env.js";
import { HERMES_PLUGIN_STAMP, readProviderField } from "./routing.js";
import {
  HERMES_ID,
  type HermesRecord,
  hermesBlockIsOurs,
  hermesConfigPath,
  hermesInitPyPath,
  probeDetail,
} from "./state.js";
import {
  aiandBlockSpan,
  joinYamlLines,
  parseDoubleQuoted,
  splitYamlLines,
  stripTrailingComment,
} from "./yaml.js";

const OWNED_FAILURE =
  "Could not refresh the Hermes model picker because its owned configuration is unreadable or malformed; no picker files were changed.";
const EDITED_PLUGIN_FAILURE =
  "Could not refresh the Hermes model picker because the generated plugin was edited; no picker files were changed.";
const WRITE_FAILURE =
  "Could not refresh the Hermes model picker; the original picker bytes were restored where possible.";

type ScalarStyle = "yaml" | "python";
type Sequence = { items: string[]; trailingComma: boolean };
type ConfigModels = { lines: ReturnType<typeof splitYamlLines>; at: number; ids: string[] };
type PluginModels = { ids: string[]; render: (ids: readonly string[]) => string };
type PickerState = {
  configText: string;
  initText: string;
  configModels: ConfigModels;
  pluginModels: PluginModels;
};
type LoadResult = { state?: PickerState; note?: string };

/** Split one flow sequence without accepting nested collections or unterminated strings. */
function parseSequence(text: string, style: ScalarStyle): Sequence | undefined {
  if (text.trim() === "") return { items: [], trailingComma: false };
  const tokens: string[] = [];
  let token = "";
  let quote = "";
  let escaped = false;
  let trailingComma = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quote) {
      token += char;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\" && (quote === '"' || style === "python")) {
        escaped = true;
        continue;
      }
      if (char === quote) {
        if (style === "yaml" && quote === "'" && text[i + 1] === "'") {
          token += text[++i]!;
        } else {
          quote = "";
        }
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      token += char;
      trailingComma = false;
    } else if (char === ",") {
      if (token.trim() === "") return undefined;
      tokens.push(token.trim());
      token = "";
      trailingComma = true;
    } else {
      // Model ids are scalars, never nested flow collections.
      if (/[[\]{}()]/.test(char)) return undefined;
      token += char;
      if (!/\s/.test(char)) trailingComma = false;
    }
  }
  if (quote || escaped) return undefined;
  if (token.trim() !== "") tokens.push(token.trim());
  else if (!trailingComma) return undefined;

  const items: string[] = [];
  for (const raw of tokens) {
    try {
      let value: string;
      if (raw.startsWith('"')) {
        value = style === "yaml" ? parseDoubleQuoted(raw) : (JSON.parse(raw) as unknown as string);
      } else if (raw.startsWith("'")) {
        if (style === "python" || !/^'(?:[^']|'')*'$/.test(raw)) return undefined;
        value = raw.slice(1, -1).replaceAll("''", "'");
      } else {
        // Hermes writes quoted Python strings. Bare YAML scalars are fine in
        // config.yaml, but a bare Python expression is not a model tuple.
        if (style === "python" || /['"]/.test(raw)) return undefined;
        value = raw;
      }
      if (!value || /[\r\n]/.test(value)) return undefined;
      items.push(value);
    } catch {
      return undefined;
    }
  }
  return { items, trailingComma };
}

/** Locate and parse the managed provider's one-line models flow list. */
function readConfigModels(text: string): ConfigModels | undefined {
  const split = splitYamlLines(text);
  const span = aiandBlockSpan(split.lines);
  if (!span) return undefined;
  const start = span.at + 1 + span.subAt + 1;
  const end = span.at + 1 + span.subEnd;
  const field = new RegExp(`^${span.indent}  models[ \t]*:`);
  const matches: number[] = [];
  for (let at = start; at < end; at++) {
    if (field.test(split.lines[at]!)) matches.push(at);
  }
  if (matches.length !== 1) return undefined;
  const at = matches[0]!;
  const code = stripTrailingComment(split.lines[at]!);
  const match = /^([ \t]*models[ \t]*:[ \t]*)(\[.*\])([ \t]*)$/.exec(code);
  if (!match) return undefined;
  const parsed = parseSequence(match[2]!.slice(1, -1), "yaml");
  // YAML permits a trailing comma; only Python's singleton needs the tuple
  // marker, so config parsing has no further trailing-comma restriction.
  if (!parsed) return undefined;
  return { lines: split, at, ids: parsed.items };
}

/** Replace only the bracketed value, retaining spacing and the trailing comment. */
function renderConfigModels(models: ConfigModels, ids: readonly string[]): string {
  const original = models.lines.lines[models.at]!;
  const code = stripTrailingComment(original);
  const match = /^([ \t]*models[ \t]*:[ \t]*)(\[.*\])([ \t]*)$/.exec(code);
  if (!match) return "";
  const prefixLength = match[1]!.length;
  const valueLength = match[2]!.length;
  models.lines.lines[models.at] =
    match[1]! +
    JSON.stringify([...ids]) +
    code.slice(prefixLength + valueLength) +
    original.slice(code.length);
  return joinYamlLines(models.lines.lines, models.lines.trailingNewline, models.lines.eol);
}

/** Locate and parse the one-line fallback_models tuple in the generated provider call. */
function readPluginModels(text: string): PluginModels | undefined {
  const split = splitYamlLines(text);
  const matches = split.lines
    .map((line, at) => ({ line, at }))
    .filter(({ line }) => /^[ \t]*fallback_models[ \t]*=/.test(line));
  if (matches.length !== 1) return undefined;
  const original = matches[0]!.line;
  const open = /^[ \t]*fallback_models[ \t]*=[ \t]*\(/.exec(original);
  if (!open) return undefined;
  const prefix = open[0];
  let close = -1;
  let quote = "";
  let escaped = false;
  for (let i = prefix.length; i < original.length; i++) {
    const char = original[i]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === ")") {
      close = i;
      break;
    } else if (char === "(") return undefined;
  }
  if (quote || close === -1) return undefined;
  // Keep every byte after the tuple close: its comma, spacing and any comment.
  if (!/^[ \t]*,?[ \t]*(?:#.*)?$/.test(original.slice(close + 1))) return undefined;
  const body = original.slice(prefix.length, close);
  const parsed = parseSequence(body, "python");
  if (!parsed || (parsed.items.length === 1 && !parsed.trailingComma)) return undefined;
  return {
    ids: parsed.items,
    render(ids) {
      const values = ids.map((id) => JSON.stringify(id)).join(", ");
      const tuple = ids.length === 1 ? `${values},` : values;
      const lines = [...split.lines];
      lines[matches[0]!.at] = original.slice(0, prefix.length) + tuple + original.slice(close);
      return joinYamlLines(lines, split.trailingNewline, split.eol);
    },
  };
}

function sameIds(actual: readonly string[], allowed: readonly string[]): boolean {
  return actual.length === allowed.length && actual.every((id, index) => id === allowed[index]);
}

/**
 * Read both picker legs only after the normal persistent-routing probe has
 * proved ownership, credentials and endpoint. A second ownership/repoint
 * check covers the fresh config bytes used by the surgical refresh.
 */
async function loadPickerState(): Promise<LoadResult> {
  let detail: Awaited<ReturnType<typeof probeDetail>>;
  try {
    detail = await probeDetail();
  } catch {
    return {};
  }
  if (!detail.active) return {};
  try {
    const configPath = hermesConfigPath();
    const initPyPath = hermesInitPyPath();
    const [configText, initText, added] = await Promise.all([
      readTextIfExists(configPath),
      readTextIfExists(initPyPath),
      getAddedState<HermesRecord>(HERMES_ID),
    ]);
    if (
      !hermesBlockIsOurs(configText, added) ||
      readProviderField(configText, "key_env") !== HERMES_PROVIDER_API_KEY_ENV ||
      readProviderField(configText, "base_url") !== detail.baseUrl
    ) {
      return {};
    }
    if (!initText.includes(HERMES_PLUGIN_STAMP)) return { note: EDITED_PLUGIN_FAILURE };
    const configModels = readConfigModels(configText);
    const pluginModels = readPluginModels(initText);
    if (!configModels || !pluginModels) return { note: OWNED_FAILURE };
    return { state: { configText, initText, configModels, pluginModels } };
  } catch {
    return { note: OWNED_FAILURE };
  }
}

export async function inspectHermesPicker(
  allowedCatalog: readonly Model[],
): Promise<{ disallowedModels: string[]; stale: boolean } | undefined> {
  try {
    const { state } = await loadPickerState();
    if (!state) return undefined;
    const allowed = allowedCatalog.map((model) => model.id);
    const allowedSet = new Set(allowed);
    const disallowedModels = [
      ...new Set(
        [...state.configModels.ids, ...state.pluginModels.ids].filter((id) => !allowedSet.has(id)),
      ),
    ];
    return {
      disallowedModels,
      stale:
        disallowedModels.length > 0 ||
        !sameIds(state.configModels.ids, allowed) ||
        !sameIds(state.pluginModels.ids, allowed),
    };
  } catch {
    return undefined;
  }
}

/** Restore any file a multi-file write managed to replace before a later write failed. */
async function restoreAfterWriteFailure(
  originals: readonly { path: string; text: string; mode: number | undefined }[],
): Promise<void> {
  for (const original of [...originals].reverse()) {
    try {
      if ((await readTextIfExists(original.path)) !== original.text) {
        await writeFileAtomic(original.path, original.text, { mode: original.mode });
      }
    } catch {
      // The diagnostic deliberately says "where possible": a filesystem that
      // rejected the refresh may reject its rollback too.
    }
  }
}

export async function refreshHermesModels(input?: RefreshModelsInput): Promise<string[]> {
  if (!input?.catalog) return [];
  try {
    const loaded = await loadPickerState();
    if (!loaded.state) return loaded.note ? [loaded.note] : [];
    const { state } = loaded;
    const ids = input.catalog.map((model) => model.id);
    const nextConfig = sameIds(state.configModels.ids, ids)
      ? state.configText
      : renderConfigModels(state.configModels, ids);
    const nextInit = sameIds(state.pluginModels.ids, ids)
      ? state.initText
      : state.pluginModels.render(ids);
    if (!nextConfig || !nextInit) return [OWNED_FAILURE];
    // Compare complete bytes so an id-clean list is never reformatted.
    const candidates = [
      { path: hermesConfigPath(), text: state.configText, next: nextConfig },
      { path: hermesInitPyPath(), text: state.initText, next: nextInit },
    ];
    if (candidates.every((change) => change.next === change.text)) return [];

    // Validate both complete files and both modes before replacing either.
    // Identical re-reads prove no intervening edit invalidated our ownership,
    // stamp, comments or parse offsets.
    const validated = await Promise.all(
      candidates.map(async (change) => {
        const [current, mode] = await Promise.all([
          readTextIfExists(change.path),
          existingFileMode(change.path),
        ]);
        if (current !== change.text) throw new Error("picker changed during refresh");
        return { ...change, mode };
      }),
    );
    const originals = validated.filter((change) => change.next !== change.text);
    try {
      for (const original of originals) {
        await writeFileAtomic(original.path, original.next, { mode: original.mode });
      }
    } catch {
      await restoreAfterWriteFailure(originals);
      return [WRITE_FAILURE];
    }
    return [];
  } catch {
    return [OWNED_FAILURE];
  }
}
