// The CLI takes no runtime dependencies, so this is only the TOML the Codex adapter needs.

export type TomlValue = string | boolean | string[] | { [key: string]: TomlValue };
export type TomlTable = Record<string, TomlValue>;

// A JSON string is a valid TOML basic string.
const renderString = (value: string): string => JSON.stringify(value);

const BARE_KEY = /^[A-Za-z0-9_-]+$/;
const renderKey = (key: string): string => (BARE_KEY.test(key) ? key : renderString(key));

export function renderInline(value: TomlValue): string {
  if (typeof value === "string") return renderString(value);
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(renderString).join(", ")}]`;
  const entries = Object.entries(value).map(
    ([key, inner]) => `${renderKey(key)} = ${renderInline(inner)}`,
  );
  return `{${entries.join(", ")}}`;
}

export function renderTable(name: string, table: TomlTable): string {
  const lines = Object.entries(table).map(
    ([key, value]) => `${renderKey(key)} = ${renderInline(value)}`,
  );
  return `${name ? `[${name}]\n` : ""}${lines.join("\n")}\n`;
}

export type TomlSection = { name: string; text: string };

type ScanState = { multi: string | null; depth: number };

function scanLine(line: string, state: ScanState): ScanState {
  let { multi, depth } = state;
  for (let i = 0; i < line.length; i++) {
    if (multi) {
      if (multi === '"""' && line[i] === "\\") i++;
      else if (line.startsWith(multi, i)) {
        multi = null;
        i += 2;
      }
      continue;
    }
    const char = line[i];
    if (char === "#") break;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      multi = line.slice(i, i + 3);
      i += 2;
    } else if (char === '"') {
      for (i++; i < line.length && line[i] !== '"'; i++) if (line[i] === "\\") i++;
    } else if (char === "'") {
      i = line.indexOf("'", i + 1);
      if (i < 0) break;
    } else if (char === "[" || char === "{") depth++;
    else if (char === "]" || char === "}") depth = Math.max(0, depth - 1);
  }
  return { multi, depth };
}

/** Physical lines, with a multi-line string or array kept whole as one entry. */
export function logicalLines(text: string): string[] {
  const lines: string[] = [];
  let state: ScanState = { multi: null, depth: 0 };
  for (const line of text.split(/(?<=\n)/)) {
    if (state.multi !== null || state.depth > 0) lines[lines.length - 1] += line;
    else lines.push(line);
    state = scanLine(line, state);
  }
  return lines;
}

const HEADER = /^\s*\[\[?\s*([^\],=]+?)\s*\]\]?\s*(?:#.*)?\s*$/;
const KEY_TOKEN = String.raw`(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')`;
const KEY_EXPRESSION = new RegExp(String.raw`^\s*${KEY_TOKEN}(?:\s*\.\s*${KEY_TOKEN})*\s*$`);
const BASIC_KEY_ESCAPES: Record<string, string> = {
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  '"': '"',
  "\\": "\\",
};

/** Decode a bare, literal, or basic TOML key. */
function unquoteKey(part: string): string {
  if (part.startsWith("'")) return part.slice(1, -1);
  if (!part.startsWith('"')) return part;
  return part
    .slice(1, -1)
    .replace(/\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)/g, (raw, escaped: string) => {
      if (escaped.length === 1) return BASIC_KEY_ESCAPES[escaped] ?? raw;
      const codePoint = Number.parseInt(escaped.slice(1), 16);
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : raw;
    });
}

function keyParts(raw: string): string[] | null {
  if (!KEY_EXPRESSION.test(raw)) return null;
  return raw.match(new RegExp(KEY_TOKEN, "g"))!.map(unquoteKey);
}

const canonicalName = (raw: string): string => keyParts(raw)?.map(renderKey).join(".") ?? raw;

export function splitSections(text: string): TomlSection[] {
  const sections: TomlSection[] = [{ name: "", text: "" }];
  for (const line of logicalLines(text)) {
    const header = HEADER.exec(line);
    if (header) sections.push({ name: canonicalName(header[1]!), text: "" });
    sections.at(-1)!.text += line;
  }
  return sections;
}

const KEY_VALUE = new RegExp(
  String.raw`^\s*(${KEY_TOKEN}(?:\s*\.\s*${KEY_TOKEN})*)\s*=\s*([\s\S]+?)\s*$`,
);
const OWN_VALUE = /^("(?:[^"\\]|\\.)*"|\[(?:"(?:[^"\\]|\\.)*"|[^\]"])*\]|true|false)\s*(?:#.*)?$/;

const SIMPLE_KEY = new RegExp(String.raw`^\s*(${KEY_TOKEN})\s*=`);

export function simpleKey(line: string): string | undefined {
  const raw = SIMPLE_KEY.exec(line)?.[1];
  return raw === undefined ? undefined : unquoteKey(raw);
}

const UPDATE_KEY = "check_for_update_on_startup";

/** The added-state file is writable by other local processes. Restore only assignments. */
function restorableUpdatePreference(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  return logicalLines(value).every((line) => {
    if (simpleKey(line) !== UPDATE_KEY) return false;
    const body = line.replace(/\r?\n$/, "");
    const assignment = /^\s*(?:true|false)\s*(?:#(.*))?$/.exec(body.slice(body.indexOf("=") + 1));
    if (assignment === null) return false;
    return assignment[1] === undefined || !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(assignment[1]);
  });
}

// Only managed sessions own this root key. Preserve the original assignment
// (including quoting and comments) across repeated writes. A null record
// means we added the key, while undefined means we never managed it.
export function updatePreference(
  sections: TomlSection[],
  previous: string | null | undefined,
  manage: boolean,
  edited?: string[],
): string | null | undefined {
  if (!manage && previous === undefined) return undefined;
  const safePrevious =
    previous === undefined || previous === null || restorableUpdatePreference(previous)
      ? previous
      : null;
  const root = sections[0]!;
  const lines = logicalLines(root.text);
  const matches = lines.flatMap((line, i) => (simpleKey(line) === UPDATE_KEY ? [i] : []));
  const first = matches[0];
  const ours =
    safePrevious !== undefined &&
    first !== undefined &&
    matches.length === 1 &&
    /^\s*false\s*$/.test(lines[first]!.slice(lines[first]!.indexOf("=") + 1));
  // Keep each original assignment for removal, even in a malformed profile
  // with duplicates. During management there must be just one effective key.
  const original = ours ? safePrevious : matches.map((i) => lines[i]).join("") || null;
  const stored = restorableUpdatePreference(original) || original === null ? original : null;
  if (first !== undefined && (manage || ours)) {
    for (const i of matches) lines[i] = "";
    if (!manage && stored != null) lines[first] = stored.replace(/\n?$/, "\n");
    root.text = lines.join("");
  } else if (first !== undefined && safePrevious !== undefined) {
    edited?.push(UPDATE_KEY);
  }
  return manage ? stored : undefined;
}

export function originalHeader(section: TomlSection): string {
  const rawFirst = section.text.split("\n", 1)[0]!;
  const eol = rawFirst.endsWith("\r") ? "\r\n" : "\n";
  const firstLine = rawFirst.replace(/\r$/, "");
  // Keep an intact single-table header (for example quoted keys or a trailing
  // comment); fall back to canonical `[name]` for array-of-tables (`[[...]]`)
  // or malformed headers.
  if (
    !/^\s*\[[^[]/.test(firstLine) ||
    !/\](?:\s*#.*)?\s*$/.test(firstLine) ||
    /\]\](?:\s*#.*)?\s*$/.test(firstLine)
  ) {
    return `[${section.name}]${eol}`;
  }
  return `${firstLine}${eol}`;
}

const DOTTED_KEY = /^(\s*)([A-Za-z0-9_.-]+)\.([A-Za-z0-9_-]+)(\s*=)/;

/** Fold root dotted keys for `ownedTables` into their matching `[table]` sections. */
export function foldDottedKeys(
  sections: TomlSection[],
  ownedTables: ReadonlySet<string>,
): TomlSection[] {
  const moved = new Map<string, string>();
  const root = logicalLines(sections[0]!.text).filter((line) => {
    const dotted = DOTTED_KEY.exec(line);
    if (!dotted || !ownedTables.has(dotted[2]!)) return true;
    const body = line.replace(DOTTED_KEY, "$1$3$4");
    moved.set(
      dotted[2]!,
      `${moved.get(dotted[2]!) ?? ""}${body.endsWith("\n") ? body : `${body}\n`}`,
    );
    return false;
  });
  if (moved.size === 0) return sections;
  const folded = [{ name: "", text: root.join("") }, ...sections.slice(1)];
  for (const [name, lines] of moved) {
    const section = folded.find((entry) => entry.name === name);
    if (section) section.text = `${section.text.replace(/\n*$/, "\n")}${lines}`;
    else folded.push({ name, text: `[${name}]\n${lines}` });
  }
  return folded;
}

export function readKeys(sections: TomlSection[]): Record<string, Record<string, unknown>> {
  const keys: Record<string, Record<string, unknown>> = Object.create(null) as Record<
    string,
    Record<string, unknown>
  >;
  for (const section of sections) {
    const table: Record<string, unknown> = Object.hasOwn(keys, section.name)
      ? keys[section.name]!
      : (Object.create(null) as Record<string, unknown>);
    for (const line of logicalLines(section.text)) {
      const pair = KEY_VALUE.exec(line);
      if (!pair) continue;
      const raw = pair[2]!;
      let value: unknown;
      try {
        value = JSON.parse(OWN_VALUE.exec(raw)?.[1] ?? raw);
      } catch {
        value = raw;
      }
      const parts = keyParts(pair[1]!)!;
      let target = table;
      for (const part of parts.slice(0, -1)) {
        const current = Object.hasOwn(target, part) ? target[part] : undefined;
        if (typeof current !== "object" || current === null || Array.isArray(current)) {
          target[part] = Object.create(null);
        }
        target = target[part] as Record<string, unknown>;
      }
      target[parts.at(-1)!] = value;
    }
    keys[section.name] = table;
  }
  return keys;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Collect every `base_url` defined for `provider` across table and dotted forms; null on ambiguous/inline definitions. */
export function providerBaseUrls(
  sections: TomlSection[],
  keys: Record<string, Record<string, unknown>>,
  provider: string,
): unknown[] | null {
  const providerTable = `model_providers.${provider}`;
  const authTable = `${providerTable}.auth`;
  if (sections.filter((s) => s.name === providerTable).length > 1) return null;
  if (sections.filter((s) => s.name === authTable).length > 1) return null;
  if (sections.filter((s) => s.name === "model_providers").length > 1) return null;
  const bases: unknown[] = [];
  const direct = keys[providerTable];
  if (direct) {
    if ("auth" in direct) return null;
    if ("base_url" in direct) bases.push(direct.base_url);
  }
  const inspectContainer = (container: unknown): boolean => {
    if (container === undefined) return true;
    if (!isRecord(container)) return false;
    if (!(provider in container)) return true;
    const entry = container[provider];
    if (!isRecord(entry) || "auth" in entry) return false;
    if ("base_url" in entry) bases.push(entry.base_url);
    return true;
  };
  if (!inspectContainer(keys.model_providers)) return null;
  if (!inspectContainer(keys[""]?.model_providers)) return null;
  return bases;
}
