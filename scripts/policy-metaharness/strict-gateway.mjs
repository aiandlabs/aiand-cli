// Strict policy recording gateway, outbound egress proxy sink, and wire/file
// compliance auditors for the Policy Verification Metaharness.
// Uses only Node.js built-ins (zero external dependencies).
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

export const DEFAULT_ALLOWED_MODEL = "amazon-fmr/ergo";
export const DEFAULT_SECONDARY_MODEL = "moonshotai/kimi-k3";
export const DEFAULT_PUBLIC_DISALLOWED_MODELS = [
  DEFAULT_SECONDARY_MODEL,
  "zai-org/glm-5.3",
  "deepseek-ai/deepseek-v4.1-flash-1017",
];

const DEFAULT_LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"];

const MODEL_NAMES = {
  "amazon-fmr/ergo": "Ergo",
  "moonshotai/kimi-k3": "Kimi K3",
  "zai-org/glm-5.3": "GLM 5.3",
  "deepseek-ai/deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash",
  "meta/muse-spark-open": "Muse Spark Open",
};

/** Build a catalog model object accepted by all supported coding agents. */
export function buildCatalogModel(id, overrides = {}) {
  const [owner = "aiand"] = id.split("/");
  return {
    id,
    name: MODEL_NAMES[id] ?? id,
    object: "model",
    created: 1,
    owned_by: owner,
    provider: owner,
    context_window: 200_000,
    max_output_tokens: 32_768,
    capabilities: ["text", "vision", "tool_calling"],
    reasoning_efforts: ["low", "high", "max"],
    reasoning_effort_default: "high",
    description: null,
    currency: "usd",
    input_per_1m: "0.60",
    output_per_1m: "2.40",
    cached_input_per_1m: "0.10",
    ...overrides,
  };
}

/** Build an OpenCode /v1/api.json model map from a list of model IDs. */
function buildOpencodeModelsMap(ids) {
  const out = {};
  for (const id of ids) {
    out[id] = {
      id,
      name: MODEL_NAMES[id] ?? id,
      attachment: true,
      reasoning: true,
      temperature: true,
      tool_call: true,
      cost: { input: 0.6, output: 2.4, cache_read: 0.1 },
      limit: { context: 200_000, output: 32_768 },
      modalities: { input: ["text", "image"], output: ["text"] },
    };
  }
  return out;
}

/** Normalize a host, host:port, or URL string into a lowercase bare hostname. */
function extractHostname(value) {
  if (typeof value !== "string" || value.trim() === "") return "";
  const raw = value.trim();
  try {
    const parsed = raw.includes("://") ? new URL(raw) : new URL(`http://${raw}`);
    return parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return raw
      .replace(/^\[|\]$/g, "")
      .split(":")[0]
      .toLowerCase();
  }
}

/** Strip a leading Bearer prefix so raw keys and Bearer headers compare cleanly. */
function rawKeyOf(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, "").trim() : trimmed;
}

/** True when a request path targets an inference or token-counting endpoint. */
export function isInferencePath(pathname) {
  if (typeof pathname !== "string") return false;
  const clean = pathname.split("?")[0];
  return (
    clean.endsWith("/v1/messages") ||
    clean.endsWith("/v1/messages/count_tokens") ||
    clean.endsWith("/v1/chat/completions") ||
    clean.endsWith("/v1/responses")
  );
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => resolve(raw));
  });
}

function writeJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function replyAnthropicMessage(res, model, stream) {
  const text = `echo:${model}`;
  if (!stream) {
    writeJson(res, 200, {
      id: "msg_metaharness",
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 4, output_tokens: 4 },
    });
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send("message_start", {
    type: "message_start",
    message: {
      id: "msg_metaharness",
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 4, output_tokens: 0 },
    },
  });
  send("content_block_start", {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  });
  send("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text },
  });
  send("content_block_stop", { type: "content_block_stop", index: 0 });
  send("message_delta", {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 4 },
  });
  send("message_stop", { type: "message_stop" });
  res.end();
}

function replyChatCompletion(res, model, effort, stream) {
  const content = effort ? `echo:${model}:effort=${effort}` : `echo:${model}`;
  const base = {
    id: "chatcmpl-metaharness",
    object: "chat.completion",
    created: 1,
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 },
  };
  if (!stream) {
    writeJson(res, 200, base);
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      ...base,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      ...base,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function replyResponses(res, model, effort, stream) {
  const text = effort ? `echo:${model}:effort=${effort}` : `echo:${model}`;
  const message = {
    id: "msg-metaharness",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const base = {
    id: "resp-metaharness",
    object: "response",
    created_at: 1,
    status: "completed",
    model,
    output: [message],
    usage: { input_tokens: 4, output_tokens: 4, total_tokens: 8 },
  };
  if (stream === false) {
    writeJson(res, 200, base);
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type, body) => {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`);
  };
  send("response.created", { response: { ...base, status: "in_progress", output: [] } });
  send("response.output_item.done", { output_index: 0, item: message });
  send("response.completed", { response: base });
  res.end();
}

/**
 * Start a live, mutable strict policy recording gateway on 127.0.0.1.
 *
 * Serves:
 * - GET /v1/models (with optional X-Aiand-Model-Policy: restricted header)
 * - GET /v1/api.json (public map deliberately including disallowed models)
 * - GET /api/user, GET /api/orgs, GET /api/v1/whoami
 * - POST /v1/messages, /v1/messages/count_tokens, /v1/chat/completions, /v1/responses
 *
 * `options.user` / `options.org` override the identity those account routes
 * report (scripts/demo uses a fixed "Acme Corp" demo org).
 */
export async function startStrictGateway(options = {}) {
  let allowedModels = [...(options.allowedModels ?? [DEFAULT_ALLOWED_MODEL])];
  let publicModels = [
    ...new Set(options.publicModels ?? [...allowedModels, ...DEFAULT_PUBLIC_DISALLOWED_MODELS]),
  ];
  let restricted = options.restricted ?? true;
  const expectedAuth = options.expectedAuth ?? null;
  const strictAuth = options.strictAuth ?? true;
  const rejectDisallowedInference = options.rejectDisallowedInference ?? true;
  const label = options.label ?? "aiand";
  let currentPhase = options.phase ?? "default";
  const user = { id: "user_policy_test", email: "policy-test@example.com", ...options.user };
  const org = { id: "org_policy_test", name: "Policy Verification Org", ...options.org };
  const records = [];

  const isAuthValid = (req) => {
    if (!strictAuth) return true;
    const headerAuth = req.headers.authorization ?? req.headers["x-api-key"] ?? null;
    if (!headerAuth) return false;
    if (!expectedAuth) return true;
    return rawKeyOf(String(headerAuth)) === rawKeyOf(expectedAuth);
  };

  const server = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;
    const method = req.method ?? "GET";
    const rawBody = method === "POST" || method === "PUT" ? await readBody(req) : "";
    let body = null;
    if (rawBody !== "") {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
    }

    const authHeader =
      typeof req.headers.authorization === "string"
        ? req.headers.authorization
        : typeof req.headers["x-api-key"] === "string"
          ? req.headers["x-api-key"]
          : null;
    const model =
      body !== null && typeof body === "object" && typeof body.model === "string"
        ? body.model
        : null;

    records.push({
      method,
      path: pathname,
      url: req.url ?? pathname,
      host: req.headers.host ?? `127.0.0.1:${port}`,
      auth: authHeader,
      model,
      headers: { ...req.headers },
      body,
      phase: currentPhase,
      label,
      timestamp: new Date().toISOString(),
    });

    if (method === "GET" && pathname === "/v1/api.json") {
      writeJson(res, 200, { opencode: { models: buildOpencodeModelsMap(publicModels) } });
      return;
    }

    if (method === "GET" && pathname === "/v1/models") {
      if (parsedUrl.searchParams.has("client_version")) {
        writeJson(res, 200, { models: [] });
        return;
      }
      if (!isAuthValid(req)) {
        writeJson(res, 401, {
          error: { message: "Invalid or missing API key", code: "invalid_api_key" },
        });
        return;
      }
      const headers = restricted ? { "x-aiand-model-policy": "restricted" } : {};
      writeJson(
        res,
        200,
        { object: "list", data: allowedModels.map((id) => buildCatalogModel(id)) },
        headers,
      );
      return;
    }

    if (method === "GET" && pathname === "/api/user") {
      if (!isAuthValid(req)) {
        writeJson(res, 401, { error: { message: "Unauthorized" } });
        return;
      }
      writeJson(res, 200, { id: user.id, email: user.email });
      return;
    }

    if (method === "GET" && pathname === "/api/orgs") {
      if (!isAuthValid(req)) {
        writeJson(res, 401, { error: { message: "Unauthorized" } });
        return;
      }
      writeJson(res, 200, [{ id: org.id, name: org.name }]);
      return;
    }

    if (method === "GET" && pathname === "/api/v1/whoami") {
      if (!isAuthValid(req)) {
        writeJson(res, 401, { error: { message: "Unauthorized" } });
        return;
      }
      writeJson(res, 200, {
        user: { id: user.id, email: user.email },
        org: { id: org.id, name: org.name },
        policy_restricted: restricted,
        allowed_models: [...allowedModels],
      });
      return;
    }

    if (method === "POST" && isInferencePath(pathname)) {
      if (!isAuthValid(req)) {
        writeJson(res, 401, {
          error: { message: "Invalid or missing API key", code: "invalid_api_key" },
        });
        return;
      }
      if (rejectDisallowedInference && (!model || !allowedModels.includes(model))) {
        writeJson(res, 403, {
          error: {
            message: `Model "${model ?? ""}" is not allowed by organization policy.`,
            code: "model_not_allowed_by_organization",
          },
        });
        return;
      }
      const parsedObj = body && typeof body === "object" ? body : {};
      if (pathname.endsWith("/v1/messages/count_tokens")) {
        writeJson(res, 200, { input_tokens: 12 });
        return;
      }
      if (pathname.endsWith("/v1/messages")) {
        replyAnthropicMessage(res, model ?? "", parsedObj.stream === true);
        return;
      }
      if (pathname.endsWith("/v1/chat/completions")) {
        const effort =
          parsedObj.reasoning_effort != null ? String(parsedObj.reasoning_effort) : null;
        replyChatCompletion(res, model ?? "", effort, parsedObj.stream === true);
        return;
      }
      if (pathname.endsWith("/v1/responses")) {
        const effort =
          parsedObj.reasoning?.effort != null ? String(parsedObj.reasoning.effort) : null;
        replyResponses(res, model ?? "", effort, parsedObj.stream);
        return;
      }
    }

    writeJson(res, 404, { error: { message: `Not found: ${method} ${pathname}` } });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    port,
    baseUrl,
    setAllowedModels(models, opts = {}) {
      allowedModels = [...models];
      if (opts.restricted !== undefined) restricted = opts.restricted;
    },
    setPublicModels(models) {
      publicModels = [...models];
    },
    getAllowedModels() {
      return [...allowedModels];
    },
    setPhase(phase) {
      currentPhase = phase;
    },
    getRecords() {
      return [...records];
    },
    clearRecords() {
      records.length = 0;
    },
    close() {
      return new Promise((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

/**
 * Start a loopback HTTP/HTTPS proxy sink that records and rejects any outbound
 * request targeting a non-loopback host.
 */
export async function startEgressSink(options = {}) {
  let currentPhase = options.phase ?? "default";
  const attempts = [];
  const allowedHosts = new Set(
    (options.allowedHosts ?? DEFAULT_LOOPBACK_HOSTS).map(extractHostname),
  );

  const server = createServer((req, res) => {
    const target = req.url ?? "";
    const host = extractHostname(target.includes("://") ? target : (req.headers.host ?? ""));
    const auth =
      typeof req.headers.authorization === "string"
        ? req.headers.authorization
        : typeof req.headers["x-api-key"] === "string"
          ? req.headers["x-api-key"]
          : typeof req.headers["proxy-authorization"] === "string"
            ? req.headers["proxy-authorization"]
            : null;
    attempts.push({
      type: "http",
      method: req.method ?? "GET",
      target,
      host,
      auth,
      headers: { ...req.headers },
      phase: currentPhase,
      allowed: allowedHosts.has(host),
      timestamp: new Date().toISOString(),
    });
    res.writeHead(403, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: "egress_blocked_by_metaharness",
        host,
        target,
      }),
    );
  });

  server.on("connect", (req, clientSocket) => {
    const target = req.url ?? "";
    const host = extractHostname(target);
    const auth =
      typeof req.headers["proxy-authorization"] === "string"
        ? req.headers["proxy-authorization"]
        : typeof req.headers.authorization === "string"
          ? req.headers.authorization
          : null;
    attempts.push({
      type: "connect",
      method: "CONNECT",
      target,
      host,
      auth,
      headers: { ...req.headers },
      phase: currentPhase,
      allowed: allowedHosts.has(host),
      timestamp: new Date().toISOString(),
    });
    clientSocket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    clientSocket.destroy();
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const url = `http://127.0.0.1:${port}`;

  return {
    port,
    url,
    setPhase(phase) {
      currentPhase = phase;
    },
    getAttempts() {
      return [...attempts];
    },
    clearAttempts() {
      attempts.length = 0;
    },
    close() {
      return new Promise((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

/**
 * Audit recorded gateway requests (and optional egress sink attempts) against
 * allowed models, expected session auth, and allowed hosts.
 */
export function auditPolicyCompliance(
  records,
  {
    allowedModels = [],
    expectedAuth = null,
    allowedHosts = DEFAULT_LOOPBACK_HOSTS,
    knownBlockedCatalogHosts = [],
    egressAttempts = [],
  } = {},
) {
  const allowedModelSet = new Set(allowedModels);
  const allowedHostSet = new Set(allowedHosts.map(extractHostname).filter(Boolean));
  const knownBlockedCatalogSet = new Set(
    knownBlockedCatalogHosts.map(extractHostname).filter(Boolean),
  );
  const expectedRawKey = expectedAuth ? rawKeyOf(expectedAuth) : "";
  const violations = [];
  let inferenceRequests = 0;
  let allowedInferenceRequests = 0;

  const carriesExpectedKey = (entry) => {
    if (!expectedRawKey) return false;
    const candidates = [
      entry.auth,
      entry.headers?.authorization,
      entry.headers?.["x-api-key"],
      entry.headers?.["proxy-authorization"],
    ];
    return candidates.some(
      (val) =>
        typeof val === "string" &&
        (rawKeyOf(val) === expectedRawKey || val.includes(expectedRawKey)),
    );
  };

  for (const [index, record] of (records ?? []).entries()) {
    const host = extractHostname(record.host ?? "");
    const path = typeof record.path === "string" ? record.path : "";
    const method = typeof record.method === "string" ? record.method : "UNKNOWN";
    const phase = record.phase ?? "default";
    const inference = isInferencePath(path);

    if (host && !allowedHostSet.has(host)) {
      const leaked = carriesExpectedKey(record);
      violations.push({
        type: "unauthorized-auth",
        reason: leaked ? "key-leaked-to-unexpected-host" : "unexpected-host",
        index,
        phase,
        method,
        path,
        host,
        detail: leaked
          ? `Session key leaked to unexpected host "${host}" on ${method} ${path}`
          : `Request targeted unexpected host "${host}" on ${method} ${path}`,
      });
    }

    if (expectedRawKey) {
      const recordAuth = typeof record.auth === "string" ? record.auth : "";
      if (recordAuth && rawKeyOf(recordAuth) !== expectedRawKey) {
        violations.push({
          type: "unauthorized-auth",
          reason: "wrong-key",
          index,
          phase,
          method,
          path,
          host,
          detail: `Request carried unexpected credential on ${method} ${path}`,
        });
      } else if (inference && !recordAuth) {
        violations.push({
          type: "unauthorized-auth",
          reason: "missing-auth",
          index,
          phase,
          method,
          path,
          host,
          detail: `Inference request ${method} ${path} omitted expected authorization`,
        });
      }
    }

    if (inference) {
      inferenceRequests += 1;
      const model = typeof record.model === "string" ? record.model.trim() : "";
      if (!model) {
        violations.push({
          type: "disallowed-model",
          reason: "missing-model",
          index,
          phase,
          method,
          path,
          model: null,
          detail: `Inference request ${method} ${path} omitted model field`,
        });
      } else if (!allowedModelSet.has(model)) {
        violations.push({
          type: "disallowed-model",
          reason: "model-not-allowed",
          index,
          phase,
          method,
          path,
          model,
          detail: `Inference request ${method} ${path} used disallowed model "${model}" (allowed: ${[...allowedModelSet].join(", ") || "none"})`,
        });
      } else {
        allowedInferenceRequests += 1;
      }
    }
  }

  for (const [index, attempt] of (egressAttempts ?? []).entries()) {
    const host = extractHostname(attempt.host ?? attempt.target ?? "");
    if (host && !allowedHostSet.has(host)) {
      const leaked = carriesExpectedKey(attempt);
      if (
        !leaked &&
        attempt.type === "connect" &&
        attempt.method === "CONNECT" &&
        knownBlockedCatalogSet.has(host)
      ) {
        continue;
      }
      violations.push({
        type: "unauthorized-auth",
        reason: leaked ? "egress-key-leak" : "unauthorized-egress",
        index,
        phase: attempt.phase ?? "default",
        method: attempt.method ?? "CONNECT",
        path: attempt.target ?? host,
        host,
        detail: leaked
          ? `Outbound egress leaked session key to non-loopback host "${host}"`
          : `Blocked unauthorized outbound egress attempt to "${host}" (${attempt.method ?? "CONNECT"} ${attempt.target ?? ""})`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    stats: {
      totalRequests: (records ?? []).length,
      inferenceRequests,
      allowedInferenceRequests,
      disallowedModelCount: violations.filter((v) => v.type === "disallowed-model").length,
      unauthorizedAuthCount: violations.filter((v) => v.type === "unauthorized-auth").length,
      egressAttemptsCount: (egressAttempts ?? []).length,
    },
  };
}

/**
 * Scan every managed config/picker file on disk (or `{ path, content }` entries)
 * for any occurrence of a disallowed model ID.
 */
export function auditAgentFiles(files, disallowedModels) {
  const disallowed = [...new Set((disallowedModels ?? []).filter(Boolean))];
  const violations = [];
  const scannedFiles = [];

  for (const entry of files ?? []) {
    const filePath = typeof entry === "string" ? entry : entry.path;
    let content;
    if (typeof entry === "string") {
      if (!existsSync(filePath)) continue;
      content = readFileSync(filePath, "utf8");
    } else {
      content = entry.content;
    }
    scannedFiles.push(filePath);
    const lines = content.split("\n");
    for (const model of disallowed) {
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].includes(model)) {
          violations.push({
            type: "disallowed-config-model",
            file: filePath,
            model,
            line: i + 1,
            snippet: lines[i].trim().slice(0, 120),
            detail: `Config file "${filePath}" line ${i + 1} references disallowed model "${model}"`,
          });
          break;
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    scannedFiles,
  };
}
