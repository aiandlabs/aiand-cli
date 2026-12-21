// The loopback gateway double the agent smokes share: one reasoning catalog
// model, an optional OpenCode model map, and a chat-completions echo that
// reports the model and reasoning level it got.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// One catalog model the double serves; aiand pi on renders it into
// models.json and pi --list-models must list it back.
const SMOKE_MODEL = {
  id: "zai-org/glm-5.3",
  name: "GLM 5.3",
  object: "model",
  created: 1,
  owned_by: "zai-org",
  provider: "zai-org",
  context_window: 200000,
  max_output_tokens: 32768,
  capabilities: ["text", "vision", "tool_calling"],
  // Pi's default thinking level is medium. This model does not publish
  // medium, so Pi moves up to high. The double is lenient, but the shape
  // must stay honest: the request must not send medium.
  reasoning_efforts: ["low", "high", "max"],
  reasoning_effort_default: "max",
  description: null,
  currency: "usd",
  input_per_1m: "0.60",
  output_per_1m: "2.40",
  cached_input_per_1m: "0.10",
};

// Loopback gateway double in its own process (the CLI child blocks in
// execFileSync, so the double cannot live here). Serves the catalog, an
// optional OpenCode model map at /v1/api.json, and a chat-completions echo.
//
// Why bespoke instead of test/mock-gateway.mjs + withMockGateway: the smoke
// must prove the clamped level, so the catalog serves a reasoning model
// (reasoning_efforts low, high, max) the shared double has no equivalent of.
// And pi streams chat completions: this double serves
// the SSE chunk + [DONE] dialect pi's openai-completions path expects,
// while the shared double replies with a single JSON body.
const DOUBLE = (
  logPath,
  models,
  stream,
  opencodeModels,
  logAuthorization,
  toolCall,
) => `import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
const MODELS = ${JSON.stringify(models)};
const LOG_PATH = ${JSON.stringify(logPath ?? null)};
const STREAM = ${JSON.stringify(stream)};
const OPENCODE_MODELS = ${JSON.stringify(opencodeModels)};
const LOG_AUTHORIZATION = ${JSON.stringify(logAuthorization)};
let toolCall = ${JSON.stringify(toolCall)};
const server = createServer((req, res) => {
  if (req.url === "/v1/api.json" && req.method === "GET" && OPENCODE_MODELS !== null) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ opencode: { models: OPENCODE_MODELS } }));
    return;
  }
  if (req.url?.startsWith("/v1/models?client_version=") && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ models: [] }));
    return;
  }
  if (req.url === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: MODELS }));
    return;
  }
  if (req.url === "/v1/responses" && req.method === "POST") {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let model = "";
      let loggedModel = null;
      let effort = "absent";
      let toolOutput;
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.input)) {
          toolOutput = parsed.input.find(item => item.type === "function_call_output" && item.call_id === "smoke-call")?.output;
        }
        model = parsed.model ?? "";
        loggedModel = parsed.model ?? null;
        if (parsed.reasoning?.effort != null) effort = String(parsed.reasoning.effort);
      } catch {}
      if (LOG_PATH !== null) {
        appendFileSync(
          LOG_PATH,
          JSON.stringify({
            method: "POST",
            path: "/v1/responses",
            model: loggedModel,
            toolOutput,
            ...(LOG_AUTHORIZATION ? { authorization: req.headers.authorization ?? null } : {}),
          }) + "\\n",
        );
      }
      const text = "echo:" + model + ":effort=" + effort;
      const message = {
        id: "msg-smoke",
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
      };
      const response = {
        id: "resp-smoke",
        object: "response",
        created_at: 1,
        status: "in_progress",
        model,
        output: [],
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (type, body) => {
        res.write("event: " + type + "\\n");
        res.write("data: " + JSON.stringify({ type, ...body }) + "\\n\\n");
      };
      send("response.created", { response });
      if (toolCall) {
        const item = { ...toolCall, id: "smoke-tool", type: "function_call", call_id: "smoke-call" };
        toolCall = null;
        send("response.output_item.added", { output_index: 0, item });
        send("response.output_item.done", { output_index: 0, item });
        send("response.completed", { response: { ...response, status: "completed", output: [item] } });
        res.end();
        return;
      }
      // Sakana Code assembles assistant text from deltas.
      send("response.output_item.added", {
        output_index: 0, item: { ...message, status: "in_progress", content: [] },
      });
      send("response.output_text.delta", {
        item_id: message.id, output_index: 0, content_index: 0, delta: text,
      });
      send("response.output_item.done", { output_index: 0, item: message });
      send("response.completed", {
        response: {
          ...response,
          status: "completed",
          output: [message],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      });
      res.end();
    });
    return;
  }
  if (req.url === "/v1/chat/completions" && req.method === "POST") {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let model = "";
      let loggedModel = null;
      let effort = "absent";
      try {
        const parsed = JSON.parse(raw);
        model = parsed.model ?? "";
        loggedModel = parsed.model ?? null;
        if (parsed.reasoning_effort != null) effort = String(parsed.reasoning_effort);
      } catch {}
      if (LOG_PATH !== null) {
        appendFileSync(
          LOG_PATH,
          JSON.stringify({
            method: "POST",
            path: "/v1/chat/completions",
            model: loggedModel,
            ...(LOG_AUTHORIZATION ? { authorization: req.headers.authorization ?? null } : {}),
          }) + "\\n",
        );
      }
      const content = STREAM ? "echo:" + model + ":effort=" + effort : "echo:" + model;
      const body = {
        id: "chatcmpl-smoke",
        object: "chat.completion",
        model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      };
      if (!STREAM) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
        return;
      }
      // Pi streams: serve SSE the openai-completions dialect expects.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: " + JSON.stringify({ ...body, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] }) + "\\n\\n");
      res.write("data: " + JSON.stringify({ ...body, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\\n\\n");
      res.write("data: [DONE]\\n\\n");
      res.end();
    });
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});
server.listen(0, "127.0.0.1", () => console.log("READY " + server.address().port));
`;

export function auditRequestLog(logPath, { expectedModel, expectedPath }) {
  let raw;
  try {
    raw = readFileSync(logPath, "utf8");
  } catch (error) {
    throw new Error(`could not read request log: ${error.message}`);
  }
  if (raw.trim() === "") {
    throw new Error("request log is empty; no inference requests were recorded");
  }

  let rows;
  try {
    rows = raw.trim().split("\n").map(JSON.parse);
  } catch {
    throw new Error(`malformed request log:\n${raw}`);
  }

  for (const [index, row] of rows.entries()) {
    if (row?.method !== "POST" || row.path !== expectedPath || row.model !== expectedModel) {
      throw new Error(
        `request log row ${index + 1} did not use POST ${expectedPath} with model ` +
          `${JSON.stringify(expectedModel)}: method=${JSON.stringify(row?.method)}, ` +
          `path=${JSON.stringify(row?.path)}, model=${JSON.stringify(row?.model)}`,
      );
    }
  }
  return rows;
}

/**
 * Start the double in its own process under `dir` (the CLI child blocks in
 * execFileSync, so it cannot live in the caller). Resolves the child and its
 * base URL once it prints READY. `opencodeModels` adds the OpenCode model map
 * at /v1/api.json; null keeps that endpoint's 404 response.
 * `logAuthorization` adds the completion request's authorization value (or
 * null) to its log row; it defaults to false and is never printed elsewhere.
 * `toolCall` requests one tool call before the first Responses echo.
 */
export async function startSmokeDouble(
  dir,
  {
    logPath,
    models = [SMOKE_MODEL],
    stream = true,
    opencodeModels = null,
    logAuthorization = false,
    toolCall = null,
  } = {},
) {
  // Start the double and wait for its READY line.
  writeFileSync(
    join(dir, "double.mjs"),
    DOUBLE(logPath, models, stream, opencodeModels, logAuthorization, toolCall),
  );
  const doubleChild = spawn(process.execPath, [join(dir, "double.mjs")], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const baseUrl = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      // A child that never says READY must not outlive the caller, which
      // only learns of it once this resolves.
      doubleChild.kill();
      reject(new Error("smoke double did not start"));
    }, 15_000);
    doubleChild.stdout.on("data", (chunk) => {
      buf += String(chunk);
      const ready = buf.match(/READY (\d+)/);
      if (ready) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${ready[1]}`);
      }
    });
    doubleChild.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  return { child: doubleChild, baseUrl };
}
