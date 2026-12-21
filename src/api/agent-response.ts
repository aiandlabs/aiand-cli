import { STATUS_CODES } from "node:http";
import { safeLine, sanitizeForTerminal, TerminalSanitizer } from "../cli/output.js";
import { redactSecrets } from "../cli/redact.js";

/** Native clients use the delay in seconds. Do not echo arbitrary header text. */
export function retryAfterSeconds(value: string | null): string | null {
  return value && /^\d{1,10}$/.test(value) ? value : null;
}

// Sakana distinguishes a full context window from a bad request and
// exhausted usage from temporary rate limits. Keep those signals only.
const CONTEXT_OVERFLOW =
  /context_length_exceeded|context length|context window|maximum context|too many tokens|request too long|prompt too long/i;
const FULL_CONTEXT = {
  code: "context_length_exceeded",
  message: "The model's context window is full.",
};

// Keep the gateway's explanation, such as a quota message. A message that
// quotes a key the request sent may quote more of it, so drop it whole.
// Sakana also reads context phrases in a message as a full context window,
// which a rate limit ("too many tokens per minute") is not.
function gatewayMessage(value: unknown, keys: readonly string[]): string | undefined {
  if (typeof value !== "string" || CONTEXT_OVERFLOW.test(value)) return undefined;
  const line = safeLine(value);
  const visible = line.replace(/\p{Default_Ignorable_Code_Point}/gu, "");
  if (keys.some((key) => key && [value, line, visible].some((text) => text.includes(key)))) {
    return undefined;
  }
  const message = redactSecrets(line).trim();
  return message && message.length < 256 ? message : undefined;
}

type ErrorBody = EventError & { type?: unknown; resets_at?: unknown };

// Read an error body once, for at most 10 seconds. Look for a full context
// window in all of it, but keep at most 64 KiB of JSON, with strings of 256
// characters or more emptied, so a long provider message cannot hide the
// fields after it. Track escapes across reads so quotes inside a message
// stay inside it.
async function readError(
  body: ReadableStream<Uint8Array>,
  findOverflow: boolean,
): Promise<{ overflow: boolean; error: ErrorBody }> {
  let tail = "";
  let json = "";
  let start = -1;
  let escaped = false;
  let complete = true;
  const signal = AbortSignal.timeout(10_000);
  for await (const chunk of body.pipeThrough(new TextDecoderStream(), { signal })) {
    if (findOverflow) {
      const text = tail + chunk;
      if (CONTEXT_OVERFLOW.test(text)) return { overflow: true, error: {} };
      // Keep enough for the longest phrase split across two reads.
      tail = text.slice(-32);
    }
    if (!complete) continue;
    for (const char of chunk) {
      if (start < 0) {
        if (char === '"') start = json.length;
        else if (char === " " || char === "\n" || char === "\r" || char === "\t") continue;
      } else if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        if (json.length - start > 256) json = json.slice(0, start + 1);
        start = -1;
      }
      if (start >= 0 && json.length - start > 256) continue;
      if (json.length >= 64 * 1024) {
        complete = false;
        break;
      }
      json += char;
    }
    if (!complete && !findOverflow) break;
  }
  let error: unknown;
  try {
    if (complete) error = JSON.parse(json)?.error;
  } catch {
    // Not JSON. The status and retry delay still apply.
  }
  return { overflow: false, error: typeof error === "object" && error ? error : {} };
}

async function agentError({ status, body }: Response, keys: readonly string[]) {
  try {
    if (body) {
      const { overflow, error } = await readError(body, status === 400 || status === 413);
      if (overflow) return FULL_CONTEXT;
      if (status === 429 && error.type === "usage_limit_reached") {
        return {
          type: "usage_limit_reached",
          resets_at: Number.isSafeInteger(error.resets_at) ? error.resets_at : undefined,
        };
      }
      const message = gatewayMessage(error.message, keys);
      if (message) return { message };
    }
  } catch {
    // An interrupted error still has an HTTP status and retry delay.
  }
  return { message: STATUS_CODES[status] ?? "Gateway request failed." };
}

const STREAM_CODES = new Set([
  "insufficient_quota",
  "invalid_prompt",
  "invalid_request_error",
  "invalid_api_key",
  "max_output_tokens",
  "content_filter",
  "rate_limit_exceeded",
  "server_error",
]);

type EventError = { code?: string; message?: string };
type ResponseEvent = EventError & {
  type?: string;
  delta?: string;
  item_id?: string;
  item?: unknown;
  arguments?: unknown;
  output_index?: number;
  content_index?: number;
  summary_index?: number;
  error?: EventError;
  response?: { error?: EventError; incomplete_details?: { reason?: string } };
};

const MAX_ITEM_CHANNELS = 64;

function escapeLineSeparators(text: string): string {
  // TerminalSanitizer maps U+2028/U+2029 to a literal LF, which is illegal
  // inside a JSON string. Escape them as JSON sequences first so valid
  // tool-call arguments keep parsing while raw ESC/ANSI/C0/C1/bidi go.
  return text.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function sanitizeJsonString(text: string): string {
  const sanitizer = new TerminalSanitizer();
  const safe = escapeLineSeparators(text);
  return sanitizer.push(safe) + sanitizer.flush();
}

// Keep terminal sanitizer state per channel so escape sequences split across
// SSE chunks are stripped whole without corrupting sibling items.
class DisplayChannel {
  private readonly sanitizer = new TerminalSanitizer();
  private readonly jsonSafe: boolean;
  private source: ResponseEvent = {};

  constructor(jsonSafe = false) {
    this.jsonSafe = jsonSafe;
  }

  render(event: ResponseEvent, line: string): string {
    if (typeof event.delta !== "string") return line;
    this.record(event);
    const delta = this.pushDelta(event.delta);
    return delta === event.delta ? line : `data: ${JSON.stringify({ ...event, delta })}`;
  }

  record(event: ResponseEvent): void {
    const { type, item_id, output_index, content_index, summary_index } = event;
    this.source = { type, item_id, output_index, content_index, summary_index };
  }

  pushDelta(delta: string): string {
    return this.sanitizer.push(this.jsonSafe ? escapeLineSeparators(delta) : delta);
  }

  matches(itemId?: string, outputIndex?: number): boolean {
    return (
      (itemId !== undefined && this.source.item_id === itemId) ||
      (outputIndex !== undefined && this.source.output_index === outputIndex)
    );
  }

  // A trailing CR can still be the first half of CRLF. Emit pending text
  // with its item identity before the client stops reading.
  flush(): string {
    const delta = this.sanitizer.flush();
    return delta ? `data: ${JSON.stringify({ ...this.source, delta })}\n\n` : "";
  }
}

function sanitizeValue(value: unknown, jsonFields = false): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    const next = jsonFields ? sanitizeJsonString(value) : sanitizeForTerminal(value);
    return { value: next, changed: next !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((entry) => {
      const result = sanitizeValue(entry);
      if (result.changed) changed = true;
      return result.value;
    });
    return { value: changed ? out : value, changed };
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const isFunctionCall = record.type === "function_call";
    let changed = false;
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(record)) {
      const safeKey = sanitizeForTerminal(key);
      const isArgs = key === "arguments" && (isFunctionCall || jsonFields);
      const entry = sanitizeValue(record[key], isArgs);
      if (safeKey !== key || entry.changed) changed = true;
      out[safeKey] = entry.value;
    }
    return { value: changed ? out : value, changed };
  }
  return { value, changed: false };
}

function sanitizeEvent(event: ResponseEvent, line: string, channel?: DisplayChannel): string {
  const isArgsDone = event.type === "response.function_call_arguments.done";
  const record = event as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(record)) {
    const safeKey = sanitizeForTerminal(key);
    let value: unknown;
    if (channel && key === "delta" && typeof record.delta === "string") {
      value = channel.pushDelta(record.delta);
      if (value !== record.delta) changed = true;
    } else {
      const isArgs = key === "arguments" && isArgsDone;
      const entry = sanitizeValue(record[key], isArgs);
      if (entry.changed) changed = true;
      value = entry.value;
    }
    if (safeKey !== key) changed = true;
    out[safeKey] = value;
  }
  if (channel) channel.record(out as ResponseEvent);
  return changed ? `data: ${JSON.stringify(out)}` : line;
}

function itemChannelKey(event: ResponseEvent): string {
  return JSON.stringify([
    event.type ?? "",
    event.item_id ?? "",
    event.output_index ?? "",
    event.content_index ?? "",
    event.summary_index ?? "",
  ]);
}

function agentLine(
  line: string,
  text: DisplayChannel,
  reasoning: DisplayChannel,
  items: Map<string, DisplayChannel>,
  keys: readonly string[],
): string {
  const flushAll = (): string => {
    let prefix = text.flush() + reasoning.flush();
    for (const channel of items.values()) prefix += channel.flush();
    items.clear();
    return prefix;
  };
  const flushItem = (itemId?: string, outputIndex?: number): string => {
    const safeId = itemId !== undefined ? sanitizeForTerminal(itemId) : undefined;
    let prefix = "";
    for (const [key, channel] of items) {
      if (channel.matches(safeId, outputIndex)) {
        prefix += channel.flush();
        items.delete(key);
      }
    }
    return prefix;
  };
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("data:")) return safeLine(line);
  const data = trimmed.slice(5).trim();
  if (data === "[DONE]") return flushAll() + line;
  if (!data.startsWith("{")) return safeLine(line);
  let event: ResponseEvent;
  try {
    event = JSON.parse(data);
  } catch {
    // Sakana ignores malformed events. Never forward their raw control bytes.
    return "";
  }
  if (
    typeof event.type === "string" &&
    /^response\.(?:output_text|refusal)\.delta$/.test(event.type)
  ) {
    return text.render(event, line);
  }
  switch (event.type) {
    case "response.reasoning_summary_text.delta":
      return reasoning.render(event, line);
    case "response.completed":
      return flushAll() + sanitizeEvent(event, line);
    case "response.incomplete":
    case "response.failed":
    case "error":
      return flushAll() + failureLine(event, keys);
    default: {
      if (
        typeof event.type === "string" &&
        event.type.endsWith(".delta") &&
        typeof event.delta === "string"
      ) {
        const key = itemChannelKey(event);
        let channel = items.get(key);
        let prefix = "";
        if (!channel) {
          if (items.size >= MAX_ITEM_CHANNELS) {
            const oldest = items.keys().next().value;
            if (oldest !== undefined) {
              prefix = items.get(oldest)?.flush() ?? "";
              items.delete(oldest);
            }
          }
          channel = new DisplayChannel(event.type === "response.function_call_arguments.delta");
          items.set(key, channel);
        }
        return prefix + sanitizeEvent(event, line, channel);
      }
      let prefix = "";
      if (
        event.type === "response.output_item.done" ||
        event.type === "response.function_call_arguments.done"
      ) {
        const item =
          typeof event.item === "object" && event.item !== null
            ? (event.item as Record<string, unknown>)
            : undefined;
        const itemId =
          typeof event.item_id === "string"
            ? event.item_id
            : typeof item?.id === "string"
              ? item.id
              : undefined;
        const outputIndex = typeof event.output_index === "number" ? event.output_index : undefined;
        if (itemId !== undefined || outputIndex !== undefined) {
          prefix = flushItem(itemId, outputIndex);
        }
      }
      return prefix + sanitizeEvent(event, line);
    }
  }
}

function failureLine(event: ResponseEvent, keys: readonly string[]): string {
  const { type } = event;
  // Sakana uses the terminal error code to decide whether to retry.
  if (type === "response.incomplete") {
    const value = event.response?.incomplete_details?.reason;
    const reason = value === "content_filter" || value === "max_output_tokens" ? value : "unknown";
    return `data: ${JSON.stringify({ type, response: { incomplete_details: { reason } } })}`;
  }
  const code = event.response?.error?.code ?? event.error?.code ?? event.code;
  const message = event.response?.error?.message ?? event.error?.message ?? event.message;
  // Without a message field, Sakana searches the whole event for overflow.
  const detail = typeof message === "string" ? message : JSON.stringify(event);
  const error =
    code === FULL_CONTEXT.code || CONTEXT_OVERFLOW.test(detail)
      ? FULL_CONTEXT
      : {
          code: code && STREAM_CODES.has(code) ? code : "server_error",
          message: gatewayMessage(message, keys) ?? "Gateway request failed.",
        };
  return `data: ${JSON.stringify(type === "error" ? { type, ...error } : { type, response: { error } })}`;
}

// Forward complete lines immediately, buffering at most one unfinished line.
export function agentStream(body: ReadableStream<Uint8Array>, keys: readonly string[] = []) {
  // A formatting sequence can span events. Keep display and per-item delta
  // channels independent and preserve the original event framing.
  const text = new DisplayChannel();
  const reasoning = new DisplayChannel();
  const items = new Map<string, DisplayChannel>();
  function render(line: string): string {
    if (line.endsWith("\r")) {
      return `${agentLine(line.slice(0, -1), text, reasoning, items, keys)}\r`;
    }
    return agentLine(line, text, reasoning, items, keys);
  }
  let pending = "";
  const lines = new TransformStream<string, string>({
    transform(chunk, controller) {
      const parts = chunk.split("\n");
      parts[0] = pending + parts[0];
      pending = parts.pop() ?? "";
      if (pending.length > 16 * 1024 * 1024) throw new Error("Gateway event is too long.");
      if (parts.length) controller.enqueue(`${parts.map(render).join("\n")}\n`);
    },
    flush(controller) {
      if (pending) controller.enqueue(render(pending));
      let tail = text.flush() + reasoning.flush();
      for (const channel of items.values()) tail += channel.flush();
      items.clear();
      if (tail) controller.enqueue(pending ? `\n\n${tail}` : tail);
    },
  });
  return body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(lines)
    .pipeThrough(new TextEncoderStream());
}

// The keys each response's request sent, so stream errors can be checked too.
const sentKeys = new WeakMap<Response, readonly string[]>();

/** The keys sent for a response from agentResponse, or none. */
export function responseKeys(response: Response): readonly string[] {
  return sentKeys.get(response) ?? [];
}

/** Errors may quote authorization headers. Rebuild them locally and
 * expose only the response headers used by the native session. */
export async function agentResponse(
  response: Response,
  original: string,
  current: string,
): Promise<Response> {
  const result = await rebuild(response, original, current);
  sentKeys.set(result, [original, current]);
  return result;
}

async function rebuild(response: Response, original: string, current: string) {
  const { status, body } = response;
  const headers = new Headers();
  const delay = retryAfterSeconds(response.headers.get("retry-after"));
  if (delay && delay !== original && delay !== current) headers.set("retry-after", delay);
  const id = response.headers.get("x-request-id");
  if (
    id &&
    /^[\w.:-]{1,128}$/.test(id) &&
    redactSecrets(id) === id &&
    !id.includes(original) &&
    !id.includes(current)
  ) {
    headers.set("x-request-id", id);
  }
  if (!response.ok) {
    const error = await agentError(response, [original, current]);
    return Response.json({ error }, { status, headers });
  }
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (type === "text/event-stream" || type === "application/json") {
    headers.set("content-type", type);
  }
  return new Response(body, { status, headers });
}
