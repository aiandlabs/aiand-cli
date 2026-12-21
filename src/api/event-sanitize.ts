import { sanitizeForTerminal, TerminalSanitizer } from "../cli/output.js";

const JSON_ESCAPED_CHAR: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

const JSON_DELIMITERS = new Set(["{", "}", "[", "]", ":", ","]);

function escapeJsonContent(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const code = text.charCodeAt(i);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (code === 0x0a) out += "\\n";
    else if (code === 0x0d) out += "\\r";
    else if (code === 0x09) out += "\\t";
    else if (code === 0x2028) out += "\\u2028";
    else if (code === 0x2029) out += "\\u2029";
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return out;
}

/**
 * JSON-aware terminal sanitizer for tool-call arguments (complete strings and
 * streaming deltas). Strips ESC/CSI/OSC/DCS/SOS/PM/APC/C0/C1/DEL/bidi controls
 * and escapes literal U+2028/U+2029 while preserving JSON string boundaries,
 * escape sequences, and structural delimiters so valid JSON (such as
 * `{"x":"\u009b"}`) stays parseable.
 */
export class JsonTerminalSanitizer {
  private readonly sanitizer = new TerminalSanitizer();
  private inString = false;
  private pendingEscape = false;
  private pendingUnicode: string | null = null;

  push(chunk: string): string {
    let out = "";
    for (let i = 0; i < chunk.length; i += 1) {
      out += this.step(chunk[i]!, chunk.charCodeAt(i));
    }
    return out;
  }

  flush(): string {
    if (!this.inString) return this.sanitizer.flush();
    let out = "";
    if (this.pendingUnicode !== null) {
      out += escapeJsonContent(this.sanitizer.push(`u${this.pendingUnicode}`));
      this.pendingUnicode = null;
    }
    if (this.pendingEscape) {
      out += this.sanitizer.inSequence ? "" : "\\";
      this.pendingEscape = false;
    }
    out += escapeJsonContent(this.sanitizer.flush());
    return out;
  }

  private step(ch: string, code: number): string {
    if (!this.inString) {
      if (ch === '"') {
        const prefix = this.sanitizer.flush();
        this.inString = true;
        return `${prefix}"`;
      }
      if (JSON_DELIMITERS.has(ch) && this.sanitizer.inSequence) {
        return this.sanitizer.flush() + ch;
      }
      return this.sanitizer.push(ch);
    }

    if (this.pendingUnicode !== null) {
      if (/^[0-9a-fA-F]$/.test(ch)) {
        this.pendingUnicode += ch;
        if (this.pendingUnicode.length === 4) {
          const decoded = String.fromCharCode(Number.parseInt(this.pendingUnicode, 16));
          this.pendingUnicode = null;
          return escapeJsonContent(this.sanitizer.push(decoded));
        }
        return "";
      }
      const held = this.pendingUnicode;
      this.pendingUnicode = null;
      return escapeJsonContent(this.sanitizer.push(`u${held}`)) + this.step(ch, code);
    }

    if (this.pendingEscape) {
      this.pendingEscape = false;
      if (!this.sanitizer.inSequence) {
        const prefix = escapeJsonContent(this.sanitizer.flush());
        if (code >= 0x20 && code <= 0x7e) return `${prefix}\\${ch}`;
        return prefix + escapeJsonContent(this.sanitizer.push(ch));
      }
      if (ch === "u") {
        this.pendingUnicode = "";
        return "";
      }
      const mapped = JSON_ESCAPED_CHAR[ch];
      if (mapped !== undefined) {
        return escapeJsonContent(this.sanitizer.push(mapped));
      }
      return escapeJsonContent(this.sanitizer.push(ch));
    }

    if (ch === '"') {
      const prefix = escapeJsonContent(this.sanitizer.flush());
      this.inString = false;
      return `${prefix}"`;
    }
    if (ch === "\\") {
      this.pendingEscape = true;
      return "";
    }
    if (code === 0x2028 || code === 0x2029) {
      if (this.sanitizer.inStringSequence) return escapeJsonContent(this.sanitizer.push(ch));
      const prefix = escapeJsonContent(this.sanitizer.flush());
      return `${prefix}${code === 0x2028 ? "\\u2028" : "\\u2029"}`;
    }
    return escapeJsonContent(this.sanitizer.push(ch));
  }
}

function sanitizeJsonString(text: string): string {
  const sanitizer = new JsonTerminalSanitizer();
  return sanitizer.push(text) + sanitizer.flush();
}

type ArrayFrame = {
  kind: "array";
  source: unknown[];
  out: unknown[];
  index: number;
  jsonFields: boolean;
  changed: boolean;
};

type ObjectFrame = {
  kind: "object";
  source: Record<string, unknown>;
  keys: string[];
  out: Record<string, unknown>;
  index: number;
  isToolCall: boolean;
  jsonFields: boolean;
  changed: boolean;
};

type SanitizeFrame = ArrayFrame | ObjectFrame;

function sanitizePrimitive(
  value: unknown,
  jsonFields: boolean,
): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    const next = jsonFields ? sanitizeJsonString(value) : sanitizeForTerminal(value);
    return { value: next, changed: next !== value };
  }
  return { value, changed: false };
}

function makeSanitizeFrame(value: unknown, jsonFields: boolean): SanitizeFrame | null {
  if (Array.isArray(value)) {
    return {
      kind: "array",
      source: value,
      out: new Array(value.length),
      index: 0,
      jsonFields,
      changed: false,
    };
  }
  if (typeof value === "object" && value !== null) {
    const source = value as Record<string, unknown>;
    const isToolCall = typeof source.type === "string" && source.type.endsWith("_call");
    return {
      kind: "object",
      source,
      keys: Object.keys(source),
      out: Object.create(null) as Record<string, unknown>,
      index: 0,
      isToolCall,
      jsonFields,
      changed: false,
    };
  }
  return null;
}

/**
 * Iterative traversal so deeply nested JSON payloads that JSON.parse accepts
 * never overflow the JavaScript call stack.
 */
export function sanitizeEventValue(
  value: unknown,
  jsonFields = false,
): { value: unknown; changed: boolean } {
  const rootFrame = makeSanitizeFrame(value, jsonFields);
  if (!rootFrame) return sanitizePrimitive(value, jsonFields);

  const stack: SanitizeFrame[] = [rootFrame];
  let completed: { value: unknown; changed: boolean } | undefined;

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (completed !== undefined) {
      if (frame.kind === "array") {
        frame.out[frame.index] = completed.value;
        if (completed.changed) frame.changed = true;
      } else {
        const key = frame.keys[frame.index]!;
        const safeKey = sanitizeForTerminal(key);
        if (safeKey !== key || completed.changed) frame.changed = true;
        if (safeKey === key || !Object.hasOwn(frame.source, safeKey)) {
          frame.out[safeKey] = completed.value;
        }
      }
      frame.index += 1;
      completed = undefined;
    }

    if (frame.kind === "array") {
      if (frame.index >= frame.source.length) {
        stack.pop();
        completed = { value: frame.changed ? frame.out : frame.source, changed: frame.changed };
        continue;
      }
      const entry = frame.source[frame.index];
      const child = makeSanitizeFrame(entry, frame.jsonFields);
      if (child) {
        stack.push(child);
      } else {
        completed = sanitizePrimitive(entry, frame.jsonFields);
      }
    } else {
      if (frame.index >= frame.keys.length) {
        stack.pop();
        completed = { value: frame.changed ? frame.out : frame.source, changed: frame.changed };
        continue;
      }
      const key = frame.keys[frame.index]!;
      const isArgs = key === "arguments" && (frame.isToolCall || frame.jsonFields);
      const entry = frame.source[key];
      const child = makeSanitizeFrame(entry, isArgs);
      if (child) {
        stack.push(child);
      } else {
        completed = sanitizePrimitive(entry, isArgs);
      }
    }
  }

  return completed!;
}

type StringifyFrame =
  | { kind: "array"; value: unknown[]; index: number; first: boolean }
  | {
      kind: "object";
      value: Record<string, unknown>;
      keys: string[];
      index: number;
      first: boolean;
    };

function iterativeJsonStringify(root: unknown): string {
  const parts: string[] = [];
  const pushValue = (value: unknown, stack: StringifyFrame[]): void => {
    if (Array.isArray(value)) {
      parts.push("[");
      stack.push({ kind: "array", value, index: 0, first: true });
    } else if (typeof value === "object" && value !== null) {
      parts.push("{");
      const record = value as Record<string, unknown>;
      stack.push({
        kind: "object",
        value: record,
        keys: Object.keys(record),
        index: 0,
        first: true,
      });
    } else {
      parts.push(JSON.stringify(value) ?? "null");
    }
  };

  const stack: StringifyFrame[] = [];
  pushValue(root, stack);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === "array") {
      if (frame.index >= frame.value.length) {
        parts.push("]");
        stack.pop();
        continue;
      }
      if (!frame.first) parts.push(",");
      frame.first = false;
      const entry = frame.value[frame.index];
      frame.index += 1;
      pushValue(entry, stack);
    } else {
      if (frame.index >= frame.keys.length) {
        parts.push("}");
        stack.pop();
        continue;
      }
      const key = frame.keys[frame.index]!;
      frame.index += 1;
      const entry = frame.value[key];
      if (entry === undefined) continue;
      if (!frame.first) parts.push(",");
      frame.first = false;
      parts.push(`${JSON.stringify(key)}:`);
      pushValue(entry, stack);
    }
  }
  return parts.join("");
}

/** JSON.stringify with an iterative fallback when deep nesting overflows V8's stack. */
export function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return iterativeJsonStringify(value);
  }
}
