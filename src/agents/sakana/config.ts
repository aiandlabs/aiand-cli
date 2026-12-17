import { join, posix, win32 } from "node:path";
import { CliError } from "../../cli/errors.js";
import { msg } from "../../cli/i18n.js";
import { readTextIfExists } from "../managed-file.js";

function unsupported(): never {
  throw new CliError(
    msg(
      "Cannot resolve Sakana tool manifests. Use a list of single-line quoted paths in config.toml.",
      "Sakana のツールマニフェストを解決できません。config.toml で各パスを 1 行の引用符付き文字列として指定してください。",
    ),
  );
}

function stringValue(token: string): string {
  if (token.startsWith('"""') || token.startsWith("'''")) unsupported();
  if (token.startsWith("'")) return token.slice(1, -1);
  if (!token.startsWith('"')) unsupported();
  try {
    // TOML also permits eight-digit Unicode escapes. Consume escaped
    // backslashes in pairs to leave a literal backslash followed by U alone.
    const json = token.replace(/\\\\|\\U([0-9a-fA-F]{8})/g, (sequence, digits) => {
      if (!digits) return sequence;
      const point = Number.parseInt(digits, 16);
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

export function manifestPath(
  home: string,
  value: string,
  paths = process.platform === "win32" ? win32 : posix,
): string {
  const root = paths.parse(value).root;
  // A symlink before ".." matters. join/resolve would collapse it.
  if (!root) return home + paths.sep + value;
  // A single leading slash inherits the original drive or UNC share.
  if (paths.sep === "\\" && root.length === 1) return paths.parse(home).root + value.slice(1);
  return value;
}

// Sakana resolves manifest paths from SAKANA_HOME. Follow only the two
// runtime lists, including dotted keys and inline tables. Never rewrite the
// user's file, unrelated strings or tool switches also called "manifests".
export async function sessionConfig(home: string): Promise<string> {
  const text = await readTextIfExists(join(home, "config.toml"));
  if (!/manifests|\\[uU]/.test(text)) return text;
  let table: string[] = [];
  const scopes: string[][] = [];
  let path: string[] = [];
  let header = false;
  let inValue = false;
  let arrayDepth = 0;
  // Tokenize strings and line breaks together. Multiline TOML strings can
  // end in four or five quotes, and newlines inside them are not boundaries.
  return text.replace(tokens, (token) => {
    if (token.startsWith("#")) return token;
    if (token === "\n") {
      if (!arrayDepth && !scopes.length) {
        header = false;
        inValue = false;
        path = [...table];
      }
    } else if (header) {
      if (token !== "[" && token !== "]" && token !== ".") table.push(key(token));
    } else if (arrayDepth > 0) {
      if (token === "]") arrayDepth--;
      else if (token !== "," && isManifestList(path)) {
        const value = stringValue(token);
        const absolute = manifestPath(home, value);
        if (absolute !== value) return JSON.stringify(absolute);
      } else if (token === "[") arrayDepth++;
    } else if (token === "[" && !inValue) {
      header = true;
      table = [];
    } else if (token === "[") arrayDepth++;
    else if (token === "=") inValue = true;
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
    return token;
  });
}
