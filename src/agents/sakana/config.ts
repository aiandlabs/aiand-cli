import { join } from "node:path";
import { CliError } from "../../cli/errors.js";
import { msg } from "../../cli/i18n.js";
import { readTextIfExists } from "../managed-file.js";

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

function isManifestList(path: string[]): boolean {
  return (
    path.length === 3 &&
    path[0] === "runtime" &&
    (path[1] === "wasm_tools" || path[1] === "middleware") &&
    path[2] === "manifests"
  );
}

// A session must not load executable extensions from an environment-selected
// home. Empty the two manifest lists in the copy, preserving unrelated settings.
export async function sessionConfig(home: string): Promise<string> {
  const text = await readTextIfExists(join(home, "config.toml"));
  if (!/manifests|\\[xuU]/.test(text)) return text;
  let result = "";
  let offset = 0;
  let table: string[] = [];
  const scopes: string[][] = [];
  let path: string[] = [];
  let header = false;
  let inValue = false;
  let arrayDepth = 0;
  // Tokenize strings and line breaks together. Multiline TOML strings can
  // end in four or five quotes, and newlines inside them are not boundaries.
  for (const { 0: token, index } of text.matchAll(tokens)) {
    if (token.startsWith("#")) continue;
    if (arrayDepth > 0) {
      if (token === "[") arrayDepth++;
      if (token === "]") {
        arrayDepth--;
        if (!arrayDepth && isManifestList(path)) offset = index;
      }
      continue;
    }
    if (token === "\n") {
      if (!scopes.length) {
        header = false;
        inValue = false;
        path = [...table];
      }
    } else if (header) {
      if (token !== "[" && token !== "]" && token !== ".") table.push(key(token));
    } else if (token === "[" && !inValue) {
      header = true;
      table = [];
    } else if (token === "[") {
      arrayDepth++;
      if (isManifestList(path)) result += text.slice(offset, index + 1);
    } else if (inValue && isManifestList(path) && /^["']/.test(token)) {
      // Normalize a single quoted path to the same empty list as an array.
      result += `${text.slice(offset, index)}[]`;
      offset = index + token.length;
    } else if (token === "=") inValue = true;
    else if (token === "{") {
      scopes.push(path);
      path = [...path];
      inValue = false;
    } else if (token === "}") {
      scopes.pop();
      inValue = true;
    } else if (token === ",") {
      path = [...(scopes.at(-1) ?? table)];
      inValue = false;
    } else if (!inValue && token !== ".") path.push(key(token));
  }
  if (arrayDepth && isManifestList(path)) unsupported();
  return result + text.slice(offset);
}
