// the long-session double behind test/mock-gateway.mjs's
// /stub/long-session/* scenario. It stands in for a model in a long agent
// session, in each wire format ai&'s agents speak: Anthropic Messages
// (Claude Code), OpenAI chat completions (OpenCode, Pi, Jouzu, Oh My Pi,
// Copilot, Hermes) and OpenAI Responses (Codex).
//
// Every main request (one that offers tools) gets one shell tool call, and
// its reported input size grows by LONG_SESSION.step per tool result already
// in the request, so the agent's context grows turn by turn until it
// compacts. A summary request gets a summary. Nothing here does I/O except
// writing the reply to `res`.

/**
 * A request's reported input: `start` (system prompt and tools) plus `step`
 * per tool result it carries, so whatever history an agent keeps after it
 * compacts still counts, and what it drops does not.
 */
export const LONG_SESSION = { start: 20_000, step: 15_000, maxMain: 24 };

/**
 * One session's state: after LONG_SESSION.maxMain main requests the double
 * stops calling tools and answers, so an agent with no turn limit of its own
 * still ends. `reset()` starts the next session.
 */
export function createLongSession() {
  let main = 0;
  return {
    turn(wire, body, raw) {
      const turn = longSessionTurn(wire, body, raw);
      if (turn.kind === "main") {
        main += 1;
        turn.final = main > LONG_SESSION.maxMain;
      }
      return turn;
    },
    reset() {
      main = 0;
    },
  };
}

const catalogModel = (id, extra) => ({
  id,
  name: id,
  object: "model",
  created: 0,
  owned_by: "aiand",
  provider: "aiand",
  context_window: 1048576,
  max_output_tokens: 32768,
  capabilities: ["tool_calling"],
  reasoning_efforts: null,
  reasoning_effort_default: null,
  description: null,
  currency: "usd",
  input_per_1m: "1",
  output_per_1m: "3",
  cached_input_per_1m: null,
  ...extra,
});

/** Ergo at its published 1M window, and a 1M model whose catalog entry publishes a 160K effective context. */
export const LONG_SESSION_CATALOG = [
  catalogModel("amazon-fmr/ergo", { max_output_tokens: 131072 }),
  catalogModel("vendor/effective-160k", { effective_context_window: 160000 }),
];

// Claude Code's compaction prompt, and the words every agent's summary
// request uses. A task prompt must not use them.
const CLAUDE_COMPACTION = "Your task is to create a detailed summary of";
const SUMMARY_WORDS = /\bsummar(?:y|ise|ize|ization|isation)\b|\bcompact(?:ion)?\b/i;
// An instruction to summarise ("Please create a detailed summary", Codex's
// "CONTEXT CHECKPOINT COMPACTION", Oh My Pi's "Write a handoff document"),
// not a history that already holds one ("was compacted into the following
// summary", "produced a summary").
const SUMMARY_INSTRUCTION =
  /\b(?:create|write|provide|produce|generate|make)\b[^.\n]{0,80}\b(?:summar|handoff)|CONTEXT CHECKPOINT COMPACTION/i;

const textOf = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part) => (typeof part?.text === "string" ? part.text : ""))
          .filter(Boolean)
          .join("\n")
      : "";

/** The neutral view of one request: tool results so far, last user text, tools offered. */
function view(wire, body) {
  if (wire === "messages") {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const toolResults = messages.reduce(
      (n, m) =>
        n +
        (Array.isArray(m?.content) ? m.content.filter((p) => p?.type === "tool_result").length : 0),
      0,
    );
    const lastUser = [...messages].reverse().find((m) => m?.role === "user");
    return { toolResults, lastUser: textOf(lastUser?.content), tools: body.tools ?? [] };
  }
  if (wire === "chat") {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const toolResults = messages.filter((m) => m?.role === "tool").length;
    // Only the final message: a summary request ends with its instruction,
    // a main turn with a tool result.
    const last = messages.at(-1);
    const tools = (body.tools ?? []).map((t) => t?.function ?? t);
    return { toolResults, lastUser: last?.role === "tool" ? "" : textOf(last?.content), tools };
  }
  // responses
  const input = Array.isArray(body.input) ? body.input : [];
  const toolResults = input.filter((item) => item?.type === "function_call_output").length;
  const last = input.at(-1);
  return {
    toolResults,
    lastUser: last?.type === "message" || last?.role ? textOf(last?.content) : "",
    tools: body.tools ?? [],
  };
}

/** Classify and size one request of the long-session scenario. */
export function longSessionTurn(wire, body, raw = "") {
  const { toolResults, lastUser, tools } = view(wire, body ?? {});
  // Claude Code's last user message also carries its system reminders, so
  // only its own compaction prompt counts there.
  const summary =
    wire === "messages"
      ? lastUser.includes(CLAUDE_COMPACTION)
      : lastUser.includes(CLAUDE_COMPACTION) ||
        SUMMARY_INSTRUCTION.test(lastUser) ||
        (tools.length === 0 && SUMMARY_WORDS.test(lastUser));
  const kind = summary
    ? "compaction"
    : Array.isArray(tools) && tools.length > 0
      ? "main"
      : "auxiliary";
  return {
    wire,
    kind,
    toolResults,
    inputTokens: kind === "main" ? LONG_SESSION.start + LONG_SESSION.step * toolResults : 1000,
    continued: toolResults === 0 && /continued|summary|summari[sz]ed|compact/i.test(raw),
  };
}

const SHELL =
  /^(bash|shell|exec_command|run_shell_command|terminal|run_terminal_cmd|powershell|execute_command|exec)$/i;

/**
 * The shell-like tool to call, and arguments shaped by its schema: each
 * required string gets the command, an array gets it split. A call the
 * agent refuses still comes back as a tool result, so the session grows.
 */
export function shellCall(tools, step, { output = false } = {}) {
  const named = tools.map((tool) => ({
    name: tool?.name ?? tool?.function?.name,
    schema: tool?.input_schema ?? tool?.parameters ?? tool?.function?.parameters ?? {},
  }));
  const tool =
    named.find((t) => SHELL.test(t.name ?? "")) ??
    named.find((t) => /bash|shell|exec|command|terminal/i.test(t.name ?? "")) ??
    named[0];
  if (!tool?.name) return null;
  // Real output (~40 KB) gives an agent history worth summarising: agents
  // keep their most recent ~20K tokens, measured on the text itself, and
  // skip a compaction that would cut nothing.
  const command = output
    ? `yes long-session-step-${step}-output | head -n 2000`
    : `echo long-session step ${step}`;
  const props = tool.schema?.properties ?? {};
  const required = Array.isArray(tool.schema?.required) ? tool.schema.required : [];
  const args = {};
  for (const key of required.length > 0 ? required : Object.keys(props).slice(0, 1)) {
    const type = props[key]?.type;
    if (type === "array") args[key] = ["bash", "-lc", command];
    else if (type === "number" || type === "integer") args[key] = 10_000;
    else if (type === "boolean") args[key] = false;
    else args[key] = /desc/i.test(key) ? "Long-session step" : command;
  }
  if (Object.keys(args).length === 0) args.command = command;
  return { name: tool.name, args };
}

const SUMMARY_TEXT =
  "<analysis>mock</analysis>\n<summary>1. Primary Request: keep running the long-session steps.</summary>";

const sse = (res) => {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  return (data, event) =>
    res.write(
      `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`,
    );
};

const json = (res, body) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

/** Answer one long-session request in `wire`'s own format, streamed or not. */
export function replyLongSession(res, wire, body, turn) {
  const call =
    turn.kind === "main" && !turn.final
      ? shellCall(view(wire, body).tools, turn.toolResults + 1, { output: wire !== "messages" })
      : null;
  const text =
    turn.kind === "compaction" ? SUMMARY_TEXT : turn.final ? "LONG_SESSION_DONE" : "Long session";
  const id = `call_long_${turn.toolResults + 1}_${Date.now()}`;
  const model = body?.model ?? "";
  const input = turn.inputTokens;
  if (wire === "messages") return replyMessages(res, body, { call, text, id, model, input });
  if (wire === "chat") return replyChat(res, body, { call, text, id, model, input });
  return replyResponses(res, body, { call, text, id, model, input });
}

function replyMessages(res, body, { call, text, id, model, input }) {
  const usage = {
    input_tokens: input,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 40,
  };
  const block = call
    ? { type: "tool_use", id, name: call.name, input: call.args }
    : { type: "text", text };
  const stopReason = call ? "tool_use" : "end_turn";
  const message = {
    id: "msg_mock_long",
    type: "message",
    role: "assistant",
    model,
    stop_sequence: null,
  };
  if (!body.stream)
    return json(res, { ...message, content: [block], stop_reason: stopReason, usage });
  const send = sse(res);
  send(
    {
      type: "message_start",
      message: {
        ...message,
        content: [],
        stop_reason: null,
        usage: { ...usage, output_tokens: 1 },
      },
    },
    "message_start",
  );
  send(
    {
      type: "content_block_start",
      index: 0,
      content_block: call
        ? { type: "tool_use", id, name: call.name, input: {} }
        : { type: "text", text: "" },
    },
    "content_block_start",
  );
  send(
    {
      type: "content_block_delta",
      index: 0,
      delta: call
        ? { type: "input_json_delta", partial_json: JSON.stringify(call.args) }
        : { type: "text_delta", text },
    },
    "content_block_delta",
  );
  send({ type: "content_block_stop", index: 0 }, "content_block_stop");
  send(
    {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 40 },
    },
    "message_delta",
  );
  send({ type: "message_stop" }, "message_stop");
  res.end();
}

function replyChat(res, body, { call, text, id, model, input }) {
  const usage = {
    prompt_tokens: input,
    completion_tokens: 40,
    total_tokens: input + 40,
    prompt_tokens_details: { cached_tokens: 0 },
  };
  const toolCall = call
    ? { id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }
    : null;
  const finish = call ? "tool_calls" : "stop";
  const base = { id: "chatcmpl-long", object: "chat.completion", created: 0, model };
  if (!body.stream) {
    return json(res, {
      ...base,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: call ? null : text,
            ...(call ? { tool_calls: [toolCall] } : {}),
          },
          finish_reason: finish,
        },
      ],
      usage,
    });
  }
  const send = sse(res);
  const chunk = (delta, finishReason = null) => ({
    ...base,
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  send(chunk({ role: "assistant", content: "" }));
  send(chunk(call ? { tool_calls: [{ index: 0, ...toolCall }] } : { content: text }));
  send(chunk({}, finish));
  // Usage rides its own final chunk, as stream_options.include_usage asks for; sent either way.
  send({ ...base, object: "chat.completion.chunk", choices: [], usage });
  send("[DONE]");
  res.end();
}

function replyResponses(res, body, { call, text, id, model, input }) {
  const usage = {
    input_tokens: input,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 40,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: input + 40,
  };
  const item = call
    ? {
        type: "function_call",
        id: `fc_${id}`,
        call_id: id,
        name: call.name,
        arguments: JSON.stringify(call.args),
        status: "completed",
      }
    : {
        type: "message",
        id: `msg_${id}`,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      };
  const response = {
    id: `resp_${id}`,
    object: "response",
    created_at: 0,
    model,
    status: "completed",
    output: [item],
    usage,
  };
  if (!body.stream) return json(res, response);
  const send = sse(res);
  send(
    {
      type: "response.created",
      response: { ...response, status: "in_progress", output: [], usage: null },
    },
    "response.created",
  );
  send(
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, ...(call ? { arguments: "" } : { content: [] }), status: "in_progress" },
    },
    "response.output_item.added",
  );
  if (call) {
    send(
      {
        type: "response.function_call_arguments.delta",
        item_id: item.id,
        output_index: 0,
        delta: item.arguments,
      },
      "response.function_call_arguments.delta",
    );
    send(
      {
        type: "response.function_call_arguments.done",
        item_id: item.id,
        output_index: 0,
        arguments: item.arguments,
      },
      "response.function_call_arguments.done",
    );
  } else {
    send(
      {
        type: "response.output_text.delta",
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        delta: text,
      },
      "response.output_text.delta",
    );
    send(
      {
        type: "response.output_text.done",
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        text,
      },
      "response.output_text.done",
    );
  }
  send({ type: "response.output_item.done", output_index: 0, item }, "response.output_item.done");
  send({ type: "response.completed", response }, "response.completed");
  res.end();
}
