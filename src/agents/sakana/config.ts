import { CliError } from "../../cli/errors.js";
import { msg } from "../../cli/i18n.js";
import { readTextIfExists } from "../managed-file.js";
import { checkedFile } from "./path.js";

function unsupported(): never {
  throw new CliError(
    msg(
      "Cannot read Sakana tool settings. Check the keys and lists in config.toml.",
      "Sakana のツール設定を読み取れません。config.toml のキーとリストを確認してください。",
    ),
  );
}

function stringValue(token: string): string {
  if (token.startsWith('"""') || token.startsWith("'''")) unsupported();
  if (token.startsWith("'")) return token.slice(1, -1);
  if (!token.startsWith('"')) unsupported();
  try {
    // Convert TOML-specific escapes in quoted keys, keeping escaped backslashes paired.
    const json = token.replace(/\\\\|\\(?:x[\da-fA-F]{2}|U[\da-fA-F]{8})/g, (sequence) => {
      if (sequence.length === 2) return sequence;
      const point = Number.parseInt(sequence.slice(2), 16);
      return JSON.stringify(String.fromCodePoint(point)).slice(1, -1);
    });
    return JSON.parse(json);
  } catch {
    return unsupported();
  }
}

const tokens =
  /#[^\r\n]*|"""(?:\\[\s\S]|[^"\\]|"(?!""))*"{3,5}|'''(?:[^']|'(?!''))*'{3,5}|"(?:[^"\\]|\\.)*"|'[^'\r\n]*'|[\w-]+|\n|\S/g;
const key = (token: string): string => (/^["']/.test(token) ? stringValue(token) : token);

// Split on newlines in the document and on commas inside an inline table.
// Strings (including multiline strings) and comments are single tokens.
function* entries(text: string, inline: boolean): Generator<string> {
  const separator = inline ? "," : "\n";
  let depth = 0;
  let start = 0;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    if (token === "[" || token === "{") depth++;
    else if (token === "]" || token === "}") depth--;
    else if (depth === 0 && token === separator) {
      // Keep each line ending verbatim. Rejoin only the retained inline fields.
      yield text.slice(start, inline ? index : index + 1);
      start = index + 1;
    }
  }
  if (depth !== 0) unsupported();
  if (inline || start < text.length) yield text.slice(start);
}

function readEntry(text: string) {
  const keys: string[] = [];
  let header = false;
  let inValue = false;
  let leadingEnd = 0;
  let start = -1;
  let end = -1;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    if (token === "\n" && !keys.length) leadingEnd = index + 1;
    if (token.startsWith("#") || token === "\n") continue;
    if (inValue) {
      if (start === -1) start = index;
      end = index + token.length;
    } else if (token === "=") inValue = true;
    else if (token === "[") header = true;
    else if (token !== "]" && token !== ".") keys.push(key(token));
  }
  return { keys, header, leadingEnd, start, end };
}

function withoutManifests(text: string, parent?: string[]): string {
  const inline = parent !== undefined;
  const kept: string[] = [];
  let table = parent ?? [];
  let comments = "";
  for (const raw of entries(text, inline)) {
    const { keys, header, leadingEnd, start, end } = readEntry(raw);
    if (header) table = keys;
    const path = header || !keys.length ? keys : [...table, ...keys];
    const tools = path[0] === "runtime" && (path[1] === "wasm_tools" || path[1] === "middleware");
    let output = raw;
    if (tools && path[2] === "manifests") {
      // [table], [[array.of.tables]] and dotted keys can define the same
      // subtree. Drop its headers and fields, empty direct assignments.
      if (header || path.length > 3) {
        // A comment after a comma belongs to the preceding inline field.
        comments += raw.slice(0, leadingEnd);
        continue;
      }
      if (start === -1) unsupported();
      output = `${raw.slice(0, start)}[]${raw.slice(end)}`;
    } else if ((path.length === 1 && path[0] === "runtime") || (path.length === 2 && tools)) {
      // serde also reads a struct from a list of its field values in order,
      // so `wasm_tools = [["tool.toml"]]` sets manifests without naming it.
      // Both tool sections hold only manifests; runtime holds other settings.
      if (raw[start] === "[") {
        if (!tools) unsupported();
        output = `${raw.slice(0, start)}{}${raw.slice(end)}`;
      } else if (raw[start] === "{") {
        if (raw[end - 1] !== "}") unsupported();
        const fields = withoutManifests(raw.slice(start + 1, end - 1), path);
        output = `${raw.slice(0, start + 1)}${fields}${raw.slice(end - 1)}`;
      }
    }
    kept.push(comments ? comments + output.replace(/^\r?\n/, "") : output);
    comments = "";
  }
  return kept.join(inline ? "," : "") + comments;
}

// A session must not load executable extensions from an environment-selected
// home. Only rewrite the temporary copy, leaving unrelated settings intact.
export async function sessionConfig(home: string): Promise<string> {
  const file = await checkedFile(home, "config.toml");
  if (!file) return "";
  const text = await readTextIfExists(file);
  if (!/manifests|(?:wasm_tools|middleware)(?![\w-])|\\[xuU]/.test(text)) return text;
  return withoutManifests(text);
}
