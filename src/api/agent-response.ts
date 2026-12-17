import { STATUS_CODES } from "node:http";
import { safeLine, TerminalSanitizer } from "../cli/output.js";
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

async function contextOverflow(body: ReadableStream<Uint8Array>): Promise<boolean> {
  let tail = "";
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    const text = tail + chunk;
    if (CONTEXT_OVERFLOW.test(text)) return true;
    // Keep enough for the longest phrase split across two reads.
    tail = text.slice(-32);
  }
  return false;
}

// A long provider message can precede the reset time. Discard oversized
// strings while reading, then let JSON.parse validate the bounded result.
// Track escapes across reads so quotes inside a message stay inside it.
async function usageLimit(body: ReadableStream<Uint8Array>) {
  let json = "";
  let start = -1;
  let escaped = false;
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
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
      if (json.length >= 64 * 1024) return undefined;
      json += char;
    }
  }
  const error = JSON.parse(json)?.error;
  if (error?.type === "usage_limit_reached") {
    return {
      type: "usage_limit_reached",
      resets_at: Number.isSafeInteger(error.resets_at) ? error.resets_at : undefined,
    };
  }
  return undefined;
}

async function agentError({ status, body }: Response) {
  try {
    if (body && (status === 400 || status === 413)) {
      if (await contextOverflow(body)) return FULL_CONTEXT;
    } else if (body && status === 429) {
      const limit = await usageLimit(body);
      if (limit) return limit;
    } else {
      await body?.cancel();
    }
  } catch {
    // A non-JSON or interrupted error still has an HTTP status and retry delay.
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
  output_index?: number;
  content_index?: number;
  summary_index?: number;
  error?: EventError;
  response?: { error?: EventError; incomplete_details?: { reason?: string } };
};

// Only the deltas Sakana displays go through the terminal sanitizer.
// Completed items and tool arguments are replayed verbatim on later turns.
class DisplayChannel {
  private readonly sanitizer = new TerminalSanitizer();
  private source: ResponseEvent = {};

  render(event: ResponseEvent, line: string): string {
    if (typeof event.delta !== "string") return line;
    const { type, item_id, output_index, content_index, summary_index } = event;
    this.source = { type, item_id, output_index, content_index, summary_index };
    const delta = this.sanitizer.push(event.delta);
    return delta === event.delta ? line : `data: ${JSON.stringify({ ...event, delta })}`;
  }

  // A trailing CR can still be the first half of CRLF. Emit pending text
  // with its item identity before the client stops reading.
  flush(): string {
    const delta = this.sanitizer.flush();
    return delta ? `data: ${JSON.stringify({ ...this.source, delta })}\n\n` : "";
  }
}

function agentLine(line: string, text: DisplayChannel, reasoning: DisplayChannel): string {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("data:")) return safeLine(line);
  const data = trimmed.slice(5).trim();
  if (data === "[DONE]") return text.flush() + reasoning.flush() + line;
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
      return text.flush() + reasoning.flush() + line;
    case "response.incomplete":
    case "response.failed":
    case "error":
      return text.flush() + reasoning.flush() + failureLine(event);
    default:
      return line;
  }
}

function failureLine(event: ResponseEvent): string {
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
          message: "Gateway request failed.",
        };
  return `data: ${JSON.stringify(type === "error" ? { type, ...error } : { type, response: { error } })}`;
}

// Forward complete lines immediately, buffering at most one unfinished line.
export function agentStream(body: ReadableStream<Uint8Array>) {
  // A formatting sequence can span events. Keep the two display channels
  // independent and preserve the original event framing.
  const text = new DisplayChannel();
  const reasoning = new DisplayChannel();
  function render(line: string): string {
    if (line.endsWith("\r")) return `${agentLine(line.slice(0, -1), text, reasoning)}\r`;
    return agentLine(line, text, reasoning);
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
      const tail = text.flush() + reasoning.flush();
      if (tail) controller.enqueue(pending ? `\n\n${tail}` : tail);
    },
  });
  return body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(lines)
    .pipeThrough(new TextEncoderStream());
}

/** Errors may quote authorization headers. Rebuild them locally and
 * expose only the response headers used by the native session. */
export async function agentResponse(
  response: Response,
  original: string,
  current: string,
): Promise<Response> {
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
    return Response.json({ error: await agentError(response) }, { status, headers });
  }
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (type === "text/event-stream" || type === "application/json") {
    headers.set("content-type", type);
  }
  return new Response(body, { status, headers });
}
