import { safeLine } from "../cli/output.js";
import { redactSecrets } from "../cli/redact.js";

const SECRET_TAIL =
  "(?:[^A-Za-z0-9]+[A-Za-z0-9]+|(?=[A-Z0-9])[A-Za-z0-9]{5,}|[A-Za-z0-9]{6,})(?:[^A-Za-z0-9]*[A-Za-z0-9]+)*[^A-Za-z0-9]*";
const terminalSafe = (value: string): string =>
  safeLine(value)
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replaceAll(String.fromCodePoint(0xa0), "");
const PREFIX_SEPARATOR = String.raw`(?:\d|[^A-Za-z0-9]|\x1b[^\x1b]*)*?[A-Za-z]{0,2}(?:\d|[^A-Za-z0-9]|\x1b[^\x1b]*)*?`;
// Component-start forms accept arbitrary insertions. Embedded forms also
// require a credential-sized tail; other forms stay bounded.
const DASH_PREFIX_SEPARATOR = String.raw`(?:\d|[^A-Za-z0-9]|\x1b[^\x1b]*)*?[A-Za-z0-9]*(?:\d|[^A-Za-z0-9]|\x1b[^\x1b]*)*?`;
const HOMOGLYPHS: Record<string, string> = {
  Ѕ: "S",
  ѕ: "s",
  К: "K",
  к: "k",
  Σ: "S",
  σ: "s",
  ς: "s",
  Κ: "K",
  κ: "k",
  ʂ: "s",
  Е: "E",
  е: "e",
  О: "O",
  о: "o",
  Ο: "O",
  ο: "o",
  Ƨ: "S",
  ƨ: "s",
};
const BEARER_PATH_SPLIT = /(^|[/\\])(Bearer)([/\\ :{=]+)[A-Za-z0-9][A-Za-z0-9._-]{7,}(?=[/\\]|$)/gi;
const BEARER_JOINED = /(^|[/\\])(Bearer)([a-z][A-Za-z0-9._-]{7,})(?=[/\\]|$)/g;
const NON_ASCII_NEXT_CREDENTIAL =
  /(^|[/\\])[^/\\]*[^\x00-\x7F][^/\\]*[/\\][A-Za-z0-9][A-Za-z0-9._-]{4,}(?=[/\\]|$)/g;
const ENTROPY_COMPONENT = /(^|[/\\])([A-Za-z0-9]{16,})(?=[/\\]|$)/g;
const decodeTokenCharacters = (initial: string): string => {
  let value = initial;
  for (let depth = 0; depth < 3; depth += 1) {
    value = value.replace(/%([0-9A-Fa-f]{2})/g, (encoded, hex: string) => {
      const char = String.fromCharCode(Number.parseInt(hex, 16));
      return char === "/" || char === "\\" || /^[A-Za-z0-9._%:={\s-]$/.test(char) ? char : encoded;
    });
  }
  return value;
};
const prefixCharacter = (char: string): string => {
  if (char === "e") return "[eE3]";
  if (char === "s") return "[sS5]";
  if (char === "o") return "[oO0]";
  return `[${char}${char.toUpperCase()}]`;
};
const obfuscatedPrefix = (prefix: string, separator = PREFIX_SEPARATOR): string =>
  [...prefix]
    .map((char) => (/[A-Za-z0-9]/.test(char) ? prefixCharacter(char.toLowerCase()) : separator))
    .join(separator);
const AGENT_EXECUTABLE =
  /^(?:claude|codex|copilot(?:-app)?|hermes|jouzu|opencode|omp|pi|sakana)(?:\.(?:bat|cmd|com|exe))?$/i;
// No finite map covers every confusable. Conceal a credential-shaped suffix
// when an unhandled non-ASCII component precedes it.
const NON_ASCII_CREDENTIAL =
  /(^|[/\\])[^/\\]*[^\x00-\x7F][^/\\]*[-_‐‑‒–—−][A-Za-z0-9][A-Za-z0-9._-]{7,}(?=[/\\]|$)/g;
const NON_ASCII_RAW_CREDENTIAL =
  /(^|[/\\])[^/\\]*[^\x00-\x7F][^/\\]*[-_‐‑‒–—−]([A-Za-z0-9][A-Za-z0-9._-]{5,})(?=[/\\]|$)/g;
const NON_ASCII_ALNUM_COMPONENT = /(^|[/\\])[^/\\]*[^\x00-\x7F][^/\\]*(?=[/\\]|$)/g;
const DASH_TAIL = "[A-Za-z0-9]+(?:[^A-Za-z0-9]*[A-Za-z0-9]+)*[^A-Za-z0-9]*";
const DASH_INSERTION = "(?:[A-Za-z0-9]{1,2}|[A-Z0-9]+)?";
const SK_DASH_SPLIT = new RegExp(`${obfuscatedPrefix("sk")}${DASH_INSERTION}-${DASH_TAIL}`, "g");
const REFRESH_DASH_SPLIT = new RegExp(
  `${obfuscatedPrefix("refresh-token")}${DASH_INSERTION}-${DASH_TAIL}`,
  "g",
);
const SK_DASH_OBFUSCATED = new RegExp(
  String.raw`(?<![^/\\])${obfuscatedPrefix("sk", DASH_PREFIX_SEPARATOR)}${DASH_INSERTION}-${DASH_TAIL}`,
  "g",
);
const REFRESH_DASH_OBFUSCATED = new RegExp(
  String.raw`(?<![^/\\])${obfuscatedPrefix("refresh-token", DASH_PREFIX_SEPARATOR)}${DASH_INSERTION}-${DASH_TAIL}`,
  "g",
);
const EMBEDDED_CREDENTIAL_TAIL = String.raw`(?=[A-Za-z0-9][A-Za-z0-9._-]{7,}(?=[/\\]|$))`;
const SK_DASH_EMBEDDED = new RegExp(
  `${obfuscatedPrefix("sk", DASH_PREFIX_SEPARATOR)}${DASH_INSERTION}-${EMBEDDED_CREDENTIAL_TAIL}${DASH_TAIL}`,
  "g",
);
const REFRESH_DASH_EMBEDDED = new RegExp(
  `${obfuscatedPrefix("refresh-token", DASH_PREFIX_SEPARATOR)}${DASH_INSERTION}-${EMBEDDED_CREDENTIAL_TAIL}${DASH_TAIL}`,
  "g",
);
const TOKEN_DASH_FRAGMENT = new RegExp(
  `${obfuscatedPrefix("token", DASH_PREFIX_SEPARATOR)}${DASH_INSERTION}-${EMBEDDED_CREDENTIAL_TAIL}${DASH_TAIL}`,
  "g",
);
const SK_SPLIT = new RegExp(`(?<![A-Za-z0-9])${obfuscatedPrefix("sk")}${SECRET_TAIL}`, "g");
const REFRESH_SPLIT = new RegExp(
  `(?<![A-Za-z0-9])${obfuscatedPrefix("refresh-token")}${SECRET_TAIL}`,
  "g",
);
const SK_CONCATENATED = new RegExp(
  `${obfuscatedPrefix("sk", DASH_PREFIX_SEPARATOR)}(?=[A-Z0-9])[A-Za-z0-9]{8,}`,
  "g",
);
const REFRESH_CONCATENATED = new RegExp(
  `${obfuscatedPrefix("refresh-token", DASH_PREFIX_SEPARATOR)}(?=[A-Z0-9])[A-Za-z0-9]{8,}`,
  "g",
);

function redactBaseline(value: string): string {
  return redactSecrets(value)
    .replace(BEARER_PATH_SPLIT, "$1$2$3[redacted]")
    .replace(BEARER_JOINED, "$1$2[redacted]");
}

function redactObfuscated(value: string, pathSplit: boolean): string {
  return value
    .replace(REFRESH_CONCATENATED, pathSplit ? "[redacted]" : "refresh-token-[redacted]")
    .replace(SK_CONCATENATED, pathSplit ? "[redacted]" : "sk-[redacted]")
    .replace(REFRESH_DASH_EMBEDDED, pathSplit ? "[redacted]" : "refresh-token-[redacted]")
    .replace(SK_DASH_EMBEDDED, pathSplit ? "[redacted]" : "sk-[redacted]")
    .replace(REFRESH_DASH_OBFUSCATED, pathSplit ? "[redacted]" : "refresh-token-[redacted]")
    .replace(SK_DASH_OBFUSCATED, pathSplit ? "[redacted]" : "sk-[redacted]")
    .replace(REFRESH_DASH_SPLIT, pathSplit ? "[redacted]" : "refresh-token-[redacted]")
    .replace(SK_DASH_SPLIT, pathSplit ? "[redacted]" : "sk-[redacted]")
    .replace(REFRESH_SPLIT, pathSplit ? "[redacted]" : "refresh-token-[redacted]")
    .replace(SK_SPLIT, pathSplit ? "[redacted]" : "sk-[redacted]")
    .replace(TOKEN_DASH_FRAGMENT, pathSplit ? "[redacted]" : "token-[redacted]");
}

const hasStandardPrefix = (component: string): boolean =>
  /^(?:sk-|refresh[-_]?token[-_])/i.test(component);

function stripEscapeSequences(value: string): string {
  return value
    .replace(/\x1b\][^\u0007]*(?:\u0007|\x1b\\)?/gu, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/[\u0000-\u001F\u007F-\u009F]/gu, "");
}

function redactUnredactedPath(path: string): string {
  const separated = path
    .replace(NON_ASCII_NEXT_CREDENTIAL, "$1[redacted]")
    .replace(NON_ASCII_RAW_CREDENTIAL, (match, separator: string, secret: string) => {
      const component = match.slice(separator.length);
      if (hasStandardPrefix(component)) return match;
      const decomposed = match.normalize("NFKD").replace(/\p{M}/gu, "").slice(separator.length);
      return /[^\x00-\x7F]|[/\\]/.test(decomposed) || /\d/.test(secret)
        ? `${separator}[redacted]`
        : match;
    });
  const checked = stripEscapeSequences(separated).replace(
    ENTROPY_COMPONENT,
    (match, separator: string, secret: string) =>
      /[a-z]/.test(secret) && /[A-Z]/.test(secret) && /\d/.test(secret)
        ? `${separator}[redacted]`
        : match,
  );
  return checked.replace(NON_ASCII_ALNUM_COMPONENT, (match, separator: string) => {
    if (hasStandardPrefix(match.slice(separator.length))) return match;
    return /\d/.test(match) ||
      /(?<![A-Za-z0-9])[A-Z][A-Za-z0-9._-]{5}$|(?<=-)[a-z][A-Za-z0-9._-]{5}$|[A-Z][A-Za-z0-9._-]{6,}$|[a-z][A-Za-z0-9._-]{7,}$/.test(
        match,
      )
      ? `${separator}[redacted]`
      : match;
  });
}

// Redact credentials across punctuation and directory boundaries without
// hiding ordinary paths. Keep the executable name for a useful diagnostic.
export function displayBinaryPath(path: string): string {
  const original = redactUnredactedPath(path);
  const detection = decodeTokenCharacters(original)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[ЅѕКкΣσςΚκʂЕеОоΟοƧƨ]/gu, (char) => HOMOGLYPHS[char]!);
  let candidate = detection;
  let pathSplit = /(?:^|[/\\])(?:sk-|refresh[-_]token[-_])[/\\]/i.test(candidate);
  let sanitized = redactBaseline(candidate);
  let folded = redactObfuscated(sanitized, pathSplit).replace(NON_ASCII_CREDENTIAL, "$1[redacted]");
  if (sanitized === candidate && folded === candidate) {
    const originalSplit = /(?:^|[/\\])(?:sk-|refresh[-_]token[-_])[/\\]/i.test(original);
    const originalSanitized = redactBaseline(original);
    const originalFolded = redactObfuscated(originalSanitized, originalSplit).replace(
      NON_ASCII_CREDENTIAL,
      "$1[redacted]",
    );
    if (originalFolded !== original) {
      candidate = original;
      pathSplit = originalSplit;
      sanitized = originalSanitized;
      folded = originalFolded;
    }
  }
  const safe = terminalSafe(folded);
  if (sanitized === candidate && folded === candidate) {
    return terminalSafe(original);
  }
  const tail = candidate.split(/[/\\]/).at(-1);
  if (tail === undefined || tail === candidate) return safe;
  // Whole-path redaction can consume the final component. Restore only a
  // recognized agent executable, never arbitrary text that may be the secret.
  const rawTail = terminalSafe(tail);
  if (!AGENT_EXECUTABLE.test(tail)) {
    if (
      rawTail !== "" &&
      rawTail !== "[redacted]" &&
      (safe === rawTail || safe.endsWith(`/${rawTail}`) || safe.endsWith(`\\${rawTail}`))
    ) {
      return safe.slice(0, -rawTail.length).replace(/[/\\]$/, "");
    }
    return safe;
  }
  const safeTail = terminalSafe(redactObfuscated(redactBaseline(tail), pathSplit));
  if (safeTail === "" || safe.endsWith(`/${safeTail}`) || safe === safeTail) return safe;
  return `${safe}/${safeTail}`;
}

type StatusPaths = {
  binary: string | null;
  surfaces?: Array<{ path: string | null }>;
};

/** Apply terminal and log redaction equally to human-readable and JSON status. */
export function displayStatusPaths<T extends StatusPaths>(result: T): T {
  return {
    ...result,
    binary: result.binary === null ? null : displayBinaryPath(result.binary),
    ...(result.surfaces === undefined
      ? {}
      : {
          surfaces: result.surfaces.map((surface) => ({
            ...surface,
            path: surface.path === null ? null : displayBinaryPath(surface.path),
          })),
        }),
  };
}

// A prerelease identifier can be arbitrary text from the chosen program.
export function displayRelease(version: string): string {
  const release = /^(\d{1,10}\.\d{1,10}\.\d{1,10})(.*)$/u.exec(version);
  return release ? release[1] + (release[2] ? "-[redacted]" : "") : "[redacted]";
}
