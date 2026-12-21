import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, Server } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startSakanaServer } from "../dist/agents/sakana/server.js";
import { agentStream } from "../dist/api/agent-response.js";
import { requestRaw, withRefreshLock } from "../dist/api/client.js";
import { ApiError, NotLoggedInError } from "../dist/cli/errors.js";
import { saveCredential } from "../dist/config.js";
import { CLOSED_URL, catalogModel, FAKE_API_KEY, withTestEnv } from "./helpers.mjs";
import { sakanaRequest } from "./sakana-request.mjs";

withTestEnv("aiand-sakana-gateway-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = dir;
  process.env.AIAND_KEY_STORAGE = "plaintext";
  delete process.env.AIAND_API_KEY;
});

const model = "example/coding";
const prompt = JSON.stringify({ model, input: "Hello", stream: true });

async function session(t, handler, { refresh = false } = {}) {
  let baseUrl = CLOSED_URL;
  if (handler) {
    const gateway = createServer(handler);
    gateway.listen(0, "127.0.0.1");
    await once(gateway, "listening");
    t.after(() => {
      gateway.close();
      gateway.closeAllConnections();
    });
    baseUrl = `http://127.0.0.1:${gateway.address().port}/organization`;
  }
  const login = {
    profile: { name: "test", apiUrl: baseUrl, authUrl: baseUrl },
    token: FAKE_API_KEY,
    credential: { access_token: FAKE_API_KEY, bound_to: { api_url: baseUrl, auth_url: baseUrl } },
  };
  if (refresh) {
    login.credential.origin = "device";
    login.credential.refresh_token = "rt-test";
    await saveCredential(login.profile.name, login.credential);
  }
  const finished = Promise.withResolvers();
  const server = await startSakanaServer({
    gatewayRequest: (options) => requestRaw(login, options).finally(finished.resolve),
    catalog: [catalogModel(model)],
  });
  t.after(() => server.close());
  const headers = { authorization: `Bearer ${server.token}` };
  return {
    ...server,
    firstRequestDone: finished.promise,
    headers,
    send: (body = prompt, options = {}) =>
      sakanaRequest(`${server.baseUrl}/responses`, { method: "POST", headers, body, ...options }),
  };
}

test("Sakana reports a local connection error if the system refuses the port", async (t) => {
  t.mock.method(Server.prototype, "listen", function () {
    queueMicrotask(() => this.emit("error", new Error("permission denied")));
    return this;
  });
  await assert.rejects(session(t), /local connection for Sakana/);
});

test("Sakana distinguishes expired logins from temporary gateway failures", async (t) => {
  const failures = [new NotLoggedInError(), new ApiError(0, "internal details")];
  const server = await startSakanaServer({
    catalog: [catalogModel(model)],
    gatewayRequest: async () => {
      throw failures.shift();
    },
  });
  t.after(() => server.close());
  for (const status of [401, 502]) {
    const response = await sakanaRequest(`${server.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}` },
      body: prompt,
    });
    assert.equal(response.status, status);
    assert.doesNotMatch(await response.text(), /internal details/);
  }
});

test("Sakana preserves temporary refresh failures and only requests sign-in for a rejected login", async (t) => {
  const statuses = [429, 503, 502, 400];
  const server = await session(
    t,
    (req, res) => {
      if (req.url.endsWith("/auth/device/token")) {
        const status = statuses.shift();
        res.writeHead(status, { "retry-after": status === 502 ? "private" : "4" });
        res.end("private login response");
      } else {
        res.writeHead(401).end();
      }
    },
    { refresh: true },
  );
  const observed = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await server.send();
    observed.push([response.status, response.headers.get("retry-after")]);
    assert.doesNotMatch(await response.text(), /private login response/);
  }
  assert.deepEqual(observed, [
    [429, "4"],
    [503, "4"],
    [502, null],
    [401, null],
  ]);
});

test("a late rejection from an earlier Sakana prompt reuses the renewed key", {
  timeout: 10000,
}, async (t) => {
  const pending = Promise.withResolvers();
  let grants = 0;
  const server = await session(
    t,
    (req, res) => {
      if (req.url.endsWith("/auth/device/token")) {
        grants++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "sk-current",
            refresh_token: "rt-current",
            expires_in: 3600,
            token_type: "Bearer",
          }),
        );
      } else if (req.headers.authorization === "Bearer sk-current") {
        res.end("done");
      } else if (req.headers["x-session-id"] === "delayed") {
        pending.resolve(res);
      } else {
        res.writeHead(401).end();
      }
    },
    { refresh: true },
  );
  const delayed = server.send(prompt, {
    headers: { ...server.headers, "x-session-id": "delayed" },
  });
  const waiting = await pending.promise;
  assert.equal(await (await server.send()).text(), "done");
  waiting.writeHead(401).end();
  assert.equal(await (await delayed).text(), "done");
  assert.equal(grants, 1);
});

test("closing Sakana stops waiting for the refresh lock", { timeout: 10000 }, async (t) => {
  const rejected = Promise.withResolvers();
  let grants = 0;
  const server = await session(
    t,
    (req, res) => {
      if (req.url.endsWith("/auth/device/token")) grants++;
      res.writeHead(401).end();
      rejected.resolve();
    },
    { refresh: true },
  );
  const stopped = await withRefreshLock("test", async () => {
    const answer = server.send().catch(() => null);
    await rejected.promise;
    await delay(100);
    server.close();
    await answer;
    return Promise.race([
      server.firstRequestDone.then(() => true),
      delay(1500, false, { ref: false }),
    ]);
  });
  await server.firstRequestDone;
  assert.equal(grants, 0);
  assert.equal(stopped, true);
});

test("Sakana accepts only its own session and the allowed catalog and prompt routes", async (t) => {
  let hits = 0;
  const first = await session(t, (_req, res) => {
    hits += 1;
    res.end();
  });
  const second = await session(t);
  assert.match(first.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.notEqual(first.token, FAKE_API_KEY);
  assert.notEqual(first.token, second.token);
  for (const headers of [{}, second.headers]) {
    assert.equal((await sakanaRequest(`${first.baseUrl}/models`, { headers })).status, 401);
    assert.equal((await first.send(prompt, { headers })).status, 401);
  }
  const { headers, baseUrl } = first;
  const list = await sakanaRequest(`${baseUrl}/models`, { headers });
  assert.deepEqual((await list.json()).data, [catalogModel(model)]);
  for (const path of ["/responses", "/models?all=1", "/other"]) {
    assert.equal((await sakanaRequest(baseUrl + path, { headers })).status, 404);
  }
  assert.equal((await sakanaRequest(`${baseUrl}/models`, { headers, method: "POST" })).status, 404);
  assert.equal((await first.send("{")).status, 400);
  for (const body of ["null", "{}", '{"model":"other"}']) {
    assert.equal((await first.send(body)).status, 403);
  }
  assert.equal(hits, 0);
  first.close();
  await assert.rejects(fetch(`${baseUrl}/models`, { headers }), /fetch failed/);
  assert.equal(
    (await sakanaRequest(`${second.baseUrl}/models`, { headers: second.headers })).status,
    200,
  );
});

test("Sakana accepts native requests only at the address and port of its listener", async (t) => {
  let hits = 0;
  const server = await session(t, (_req, res) => {
    hits++;
    res.end();
  });
  const { port } = new URL(server.baseUrl);
  for (const [extra, status] of [
    [{ host: `localhost:${port}` }, 400],
    [{ host: "127.0.0.1:0" }, 400],
    [{ origin: "null" }, 403],
    [{ "sec-fetch-mode": "cors" }, 403],
  ]) {
    const headers = { ...server.headers, ...extra };
    assert.equal((await sakanaRequest(`${server.baseUrl}/models`, { headers })).status, status);
    assert.equal((await server.send(prompt, { headers })).status, status);
  }
  assert.equal(hits, 0);
  assert.equal((await server.send()).status, 200);
  assert.equal(hits, 1);
});

test("Sakana sends the key only upstream and streams the first event before the second", {
  timeout: 10000,
}, async (t) => {
  const first = "data: first\n\n";
  const last = "data: last\n\n";
  let received;
  let finish;
  const server = await session(t, async (req, res) => {
    received = { path: req.url, method: req.method, headers: req.headers, body: await text(req) };
    res.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "private=1" });
    finish = () => res.end(last);
    res.write(first);
  });
  const answer = await server.send(prompt, {
    headers: {
      ...server.headers,
      "x-session-id": "demo",
      "x-session-affinity": "demo",
      cookie: "private=2",
    },
  });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("content-type"), "text/event-stream");
  assert.equal(answer.headers.get("set-cookie"), null);
  const reader = answer.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), first);
  finish();
  assert.equal(new TextDecoder().decode((await reader.read()).value), last);
  assert.equal((await reader.read()).done, true);
  assert.equal(received.path, "/organization/v1/responses");
  assert.equal(received.method, "POST");
  assert.equal(received.headers.authorization, `Bearer ${FAKE_API_KEY}`);
  assert.equal(received.headers["x-session-id"], "demo");
  assert.equal(received.headers["x-session-affinity"], "demo");
  assert.equal(received.headers.cookie, undefined);
  assert.deepEqual(JSON.parse(received.body), JSON.parse(prompt));
});

test("Sakana streams text immediately and replaces a split failure with a local error", {
  timeout: 10000,
}, async (t) => {
  const first = 'data: {"type":"response.output_text.delta","delta":"hello 世界"}\r\n\r\n';
  const failure = {
    type: "response.failed",
    response: { error: { code: "invalid_prompt", message: `private ${FAKE_API_KEY}` } },
  };
  const line = `data: ${JSON.stringify(failure)}\n\n`;
  const split = line.indexOf("private");
  let finish;
  const server = await session(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    finish = () => res.end(line.slice(split));
    res.write(first + line.slice(0, split));
  });
  const response = await server.send();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  assert.equal(decoder.decode((await reader.read()).value), first);
  finish();
  let remaining = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    remaining += decoder.decode(value, { stream: true });
  }
  assert.ok(!remaining.includes(FAKE_API_KEY));
  assert.doesNotMatch(remaining, /private/);
  assert.match(remaining, /^data: /);
  const event = JSON.parse(remaining.slice(6));
  assert.equal(event.type, "response.failed");
  assert.equal(event.response.error.code, "invalid_prompt");
});

test("Sakana keeps stream retry decisions and the gateway's own explanation", async (t) => {
  const events = [
    { type: "error", message: "private: too many tokens" },
    { type: "error", error: "private: prompt too long" },
    { type: "error", error: { code: "invalid_api_key", message: "Key \x1b[31mrevoked" } },
    { type: "error", code: "private", message: "Quota used up" },
    {
      type: "response.incomplete",
      response: { incomplete_details: { reason: "max_output_tokens" } },
    },
    { type: "response.incomplete", response: { incomplete_details: { reason: "private" } } },
  ];
  const server = await session(t, (_req, res) => {
    res.end(`data: ${JSON.stringify(events.shift())}`);
  });
  for (const [code, message] of [
    ["context_length_exceeded", "The model's context window is full."],
    ["context_length_exceeded", "The model's context window is full."],
    ["invalid_api_key", "Key revoked"],
    ["server_error", "Quota used up"],
    ["max_output_tokens"],
    ["unknown"],
  ]) {
    const body = await (await server.send()).text();
    assert.doesNotMatch(body, /private/);
    const event = JSON.parse(body.slice(6));
    assert.equal(event.code ?? event.response.incomplete_details.reason, code);
    assert.equal(event.message, message);
  }
});

test("Sakana strips terminal formatting from displayed text and non-delta events while preserving valid tool JSON", async (t) => {
  const tool = JSON.stringify({ text: "literal \\u001b[31m", code: "a\n\tb\u2028c" });
  const events = [
    { type: "response.output_text.delta", delta: "世界 \x1b[3" },
    { type: "response.reasoning_summary_text.delta", delta: "thinking…\t" },
    { type: "response.output_text.delta", delta: "1mred\x1b[0m\n" },
    { type: "response.refusal.delta", delta: "try\u202e again" },
    { type: "response.function_call_arguments.delta", delta: tool },
    { type: "response.output_item.done", item: { type: "function_call", arguments: tool } },
    {
      type: "response.output_item.done",
      item: { type: "reasoning", id: "r1", summary: [{ text: "first\u2028second" }] },
    },
  ];
  const server = await session(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of events) res.write(`data: ${JSON.stringify(event)}\r\n\r\n`);
    res.end("data: [DONE]\r\n\r\n");
  });
  const reply = await (await server.send()).text();
  const lines = reply.split("\r\n\r\n");
  assert.deepEqual(lines.splice(-2), ["data: [DONE]", ""]);
  const actual = lines.map((line) => JSON.parse(line.slice(6)));
  assert.deepEqual(
    actual.map(({ type }) => type),
    events.map(({ type }) => type),
  );
  assert.deepEqual(
    actual.slice(0, 4).map(({ delta }) => delta),
    ["世界 ", "thinking…\t", "red\n", "try again"],
  );
  // Tool JSON stays valid and round-trips; literal U+2028 is JSON-escaped.
  assert.ok(!actual[4].delta.includes("\u2028"));
  assert.deepEqual(JSON.parse(actual[4].delta), JSON.parse(tool));
  assert.ok(!actual[5].item.arguments.includes("\u2028"));
  assert.deepEqual(JSON.parse(actual[5].item.arguments), JSON.parse(tool));
  // Non-JSON text in output_item.done is sanitized with TerminalSanitizer.
  assert.equal(actual[6].item.summary[0].text, "first\nsecond");
});

test("Sakana sanitizes nested strings and split escape sequences in non-text stream events", async () => {
  const events = [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        type: "function_call",
        id: "call_1",
        name: "run\x1b[31m_tool\x1b]0;title\x07",
        arguments: "",
      },
    },
    {
      type: "response.function_call_arguments.delta",
      item_id: "call_1",
      output_index: 0,
      delta: '{"cmd":"echo \x1b[3',
    },
    {
      type: "response.function_call_arguments.delta",
      item_id: "call_2",
      output_index: 1,
      delta: '{"note":"hi\u202e\x9b2J\x00',
    },
    {
      type: "response.function_call_arguments.delta",
      item_id: "call_1",
      output_index: 0,
      delta: '1mhi\u2029ok"}',
    },
    {
      type: "response.function_call_arguments.delta",
      item_id: "call_2",
      output_index: 1,
      delta: 'there"}',
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "function_call",
        id: "call_1",
        name: "run\x1b[2J_tool",
        arguments: '{"cmd":"echo \x1b[31mhi\x00\u2028there"}',
      },
    },
    {
      type: "response.output_item.done",
      output_index: 1,
      item: {
        type: "message",
        id: "msg_1",
        content: [{ type: "output_text", text: "a\x1b[32mb\x1b]52;c;QUFB\x07c\u202ed" }],
      },
    },
    {
      type: "response.function_call_arguments.done",
      item_id: "call_1",
      output_index: 0,
      arguments: '{"k":"v\x1b[1m\u2029end"}',
    },
    {
      type: "response.completed",
      response: {
        output: [
          {
            type: "function_call",
            id: "call_1",
            name: "safe\x1b[31m",
            arguments: '{"x":"ok\x1b[0m\u2028!"}',
          },
          {
            type: "reasoning",
            summary: [{ text: "why\x1b[33m\x9bK\x07" }],
          },
        ],
      },
    },
  ];
  const stream = agentStream(
    new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")).body,
  );
  const raw = await new Response(stream).text();
  const parsed = raw
    .trim()
    .split("\n\n")
    .map((frame) => JSON.parse(frame.slice(6)));
  assert.equal(parsed[0].item.name, "run_tool");
  assert.deepEqual(JSON.parse(parsed[1].delta + parsed[3].delta), { cmd: "echo hi\u2029ok" });
  assert.deepEqual(JSON.parse(parsed[2].delta + parsed[4].delta), { note: "hithere" });
  assert.equal(parsed[5].item.name, "run_tool");
  assert.deepEqual(JSON.parse(parsed[5].item.arguments), { cmd: "echo hi\u2028there" });
  assert.equal(parsed[6].item.content[0].text, "abcd");
  assert.deepEqual(JSON.parse(parsed[7].arguments), { k: "v\u2029end" });
  assert.equal(parsed[8].response.output[0].name, "safe");
  assert.deepEqual(JSON.parse(parsed[8].response.output[0].arguments), { x: "ok\u2028!" });
  assert.equal(parsed[8].response.output[1].summary[0].text, "why");
  // No raw ESC, C0 (other than \t/\n/\r), DEL, C1, bidi, or literal U+2028/U+2029 remain.
  const control = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
  for (const frame of raw.trim().split("\n\n")) {
    const obj = JSON.parse(frame.slice(6));
    const check = (value) => {
      if (typeof value === "string") assert.doesNotMatch(value, control);
      else if (Array.isArray(value)) value.forEach(check);
      else if (typeof value === "object" && value !== null) {
        for (const [k, v] of Object.entries(value)) {
          assert.doesNotMatch(k, control);
          check(v);
        }
      }
    };
    check(obj);
  }
});

test("Sakana preserves valid JSON delimiters when sanitizing C1/ESC in tool arguments", async () => {
  const c1Only = JSON.stringify({ x: "\u009b" });
  const c1Sibling = JSON.stringify({ x: "\u009b", y: "keep" });
  const c1EscapedQuote = JSON.stringify({ x: 'a\u009b"b', z: "ok" });
  const c1EscapedSlash = JSON.stringify({ x: "a\u009b\\b" });
  const unterminatedOsc = '{"x":"hello\x1b]0;title","y":"stay"}';
  const rawCrInString = '{"x":"a\rb"}';
  const events = [
    {
      type: "response.function_call_arguments.delta",
      item_id: "c1",
      output_index: 0,
      delta: '{"x":"\u009b',
    },
    {
      type: "response.function_call_arguments.delta",
      item_id: "c1",
      output_index: 0,
      delta: '","y":"ok"}',
    },
    {
      type: "response.function_call_arguments.delta",
      item_id: "c2",
      output_index: 1,
      delta: '{"q":"a\\',
    },
    {
      type: "response.function_call_arguments.delta",
      item_id: "c2",
      output_index: 1,
      delta: '"b"}',
    },
    {
      type: "response.function_call_arguments.done",
      item_id: "c1",
      output_index: 0,
      arguments: c1Only,
    },
    {
      type: "response.mcp_call_arguments.done",
      item_id: "m1",
      output_index: 2,
      arguments: c1Sibling,
    },
    {
      type: "response.output_item.done",
      output_index: 3,
      item: { type: "function_call", id: "c3", arguments: c1EscapedQuote },
    },
    {
      type: "response.output_item.done",
      output_index: 4,
      item: { type: "mcp_call", id: "m2", arguments: c1EscapedSlash },
    },
    {
      type: "response.completed",
      response: {
        output: [
          { type: "function_call", id: "c4", arguments: unterminatedOsc },
          { type: "function_call", id: "c5", arguments: rawCrInString },
        ],
      },
    },
  ];
  const stream = agentStream(
    new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")).body,
  );
  const raw = await new Response(stream).text();
  const parsed = raw
    .trim()
    .split("\n\n")
    .map((frame) => JSON.parse(frame.slice(6)));
  assert.deepEqual(JSON.parse(parsed[0].delta + parsed[1].delta), { x: "", y: "ok" });
  assert.deepEqual(JSON.parse(parsed[2].delta + parsed[3].delta), { q: 'a"b' });
  assert.deepEqual(JSON.parse(parsed[4].arguments), { x: "" });
  assert.deepEqual(JSON.parse(parsed[5].arguments), { x: "", y: "keep" });
  assert.deepEqual(JSON.parse(parsed[6].item.arguments), { x: "a", z: "ok" });
  assert.deepEqual(JSON.parse(parsed[7].item.arguments), { x: "ab" });
  assert.deepEqual(JSON.parse(parsed[8].response.output[0].arguments), { x: "hello", y: "stay" });
  assert.deepEqual(JSON.parse(parsed[8].response.output[1].arguments), { x: "a\nb" });
});

test("Sakana handles deeply nested JSON events without overflowing the call stack", async () => {
  const depth = 3000;
  const extremeDepth = 10000;
  const deepClean = `data: {"type":"response.completed","a":${"[".repeat(depth)}1${"]".repeat(depth)}}\n\n`;
  const deepDirty = `data: {"type":"response.completed","a":${"[".repeat(depth)}"hi\\u001b[31m!"${"]".repeat(depth)}}\n\n`;
  const deepObj = `data: {"type":"response.completed","o":${'{"x":'.repeat(depth)}"ok\\u001b[0m"${"}".repeat(depth)}}\n\n`;
  const extremeDirty = `data: {"type":"response.completed","a":${"[".repeat(extremeDepth)}"hi\\u001b[31m!"${"]".repeat(extremeDepth)}}\n\n`;
  const extremeObj = `data: {"type":"response.completed","o":${'{"x":'.repeat(extremeDepth)}"ok\\u001b[0m"${"}".repeat(extremeDepth)}}\n\n`;
  const stream = agentStream(
    new Response(deepClean + deepDirty + deepObj + extremeDirty + extremeObj).body,
  );
  const raw = await new Response(stream).text();
  const frames = raw.trim().split("\n\n");
  assert.equal(frames.length, 5);
  assert.equal(frames[0], deepClean.trim());
  assert.ok(frames[1].includes('"hi!"'));
  assert.ok(!frames[1].includes("\x1b"));
  assert.ok(frames[2].includes('"ok"'));
  assert.ok(!frames[2].includes("\x1b"));
  assert.ok(frames[3].includes('"hi!"'));
  assert.ok(!frames[3].includes("\x1b"));
  assert.ok(frames[4].includes('"ok"'));
  assert.ok(!frames[4].includes("\x1b"));
});

test("Sakana handles unicode escapes, OSC separators, and outside-string C1 in tool JSON", async () => {
  const events = [
    {
      type: "response.function_call_arguments.done",
      item_id: "u1",
      output_index: 0,
      arguments: '{"x":"a\u009b\\u0041ok","y":"b\u009b\\u12z","z":"c\x1b]0;hi\u2028bye\x07end"}',
    },
    {
      type: "response.function_call_arguments.done",
      item_id: "u2",
      output_index: 1,
      arguments: '\u009b{"x":"ok"\u009b}',
    },
    {
      type: "response.function_call_arguments.delta",
      item_id: "u3",
      output_index: 2,
      delta: '{"x":"a\r',
    },
    {
      type: "response.output_item.done",
      output_index: 2,
      item: { type: "function_call", id: "u3", arguments: '{"x":"a\\n"}' },
    },
  ];
  const stream = agentStream(
    new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")).body,
  );
  const raw = await new Response(stream).text();
  const parsed = raw
    .trim()
    .split("\n\n")
    .map((frame) => JSON.parse(frame.slice(6)));
  assert.deepEqual(JSON.parse(parsed[0].arguments), { x: "aok", y: "b12z", z: "cend" });
  assert.deepEqual(JSON.parse(parsed[1].arguments), { x: "ok" });
  assert.equal(parsed[2].delta, '{"x":"a');
  assert.equal(parsed[3].delta, "\\n");
  assert.deepEqual(JSON.parse(parsed[4].item.arguments), { x: "a\n" });
});

test("Sakana sanitizes metadata on display deltas and stops dirty keys clobbering clean keys", async () => {
  const events = [
    {
      type: "response.output_text.delta",
      item_id: "msg\x1b[31m_1",
      delta: "hi",
      "type\x1b[31m": "fake",
    },
    {
      type: "response.completed",
      response: { id: "resp_1", "id\x1b[32m": "spoofed", "extra\x1b[33m": "val\x1b[0m" },
    },
  ];
  const stream = agentStream(
    new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")).body,
  );
  const raw = await new Response(stream).text();
  const parsed = raw
    .trim()
    .split("\n\n")
    .map((frame) => JSON.parse(frame.slice(6)));
  assert.equal(parsed[0].type, "response.output_text.delta");
  assert.equal(parsed[0].item_id, "msg_1");
  assert.equal(parsed[1].response.id, "resp_1");
  assert.equal(parsed[1].response.extra, "val");
});

test("Sakana finishes pending display text before a terminal event", async (t) => {
  const endings = ['{"type":"response.completed"}', "[DONE]"];
  const gateway = await session(t, (_req, res) => {
    res.write(
      'data: {"type":"response.reasoning_summary_text.delta","item_id":"r1","summary_index":1,"delta":"why\\r"}\n\n',
    );
    res.write('data: {"type":"response.output_text.delta","delta":"line\\r"}\n\n');
    res.end(`data: ${endings.shift()}\n\n`);
  });
  for (const end of ['{"type":"response.completed"}', "[DONE]"]) {
    const frames = (await (await gateway.send()).text()).trim().split("\n\n");
    assert.equal(frames.pop(), `data: ${end}`);
    const events = frames.map((frame) => JSON.parse(frame.slice(6)));
    const text = events.filter((event) => event.type === "response.output_text.delta");
    const reasoning = events.filter((event) => event.item_id === "r1" && event.summary_index === 1);
    assert.equal(text.map((event) => event.delta).join(""), "line\n");
    assert.equal(reasoning.map((event) => event.delta).join(""), "why\n");
  }
});

test("keys sent before and after a renewal stay out of the request ID", async (t) => {
  let login;
  let echo;
  const gateway = createServer((req, res) => {
    if (req.url.endsWith("/auth/device/token")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "renewed-key-1",
          refresh_token: "rt-next",
          expires_in: 3600,
          token_type: "Bearer",
        }),
      );
    } else if (req.headers.authorization === "Bearer renewed-key-1") {
      // Another request renews again while this retry is in flight.
      login.token = "renewed-key-2";
      res.writeHead(200, { "x-request-id": echo }).end();
    } else {
      res.writeHead(401).end();
    }
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => gateway.close());
  const baseUrl = `http://127.0.0.1:${gateway.address().port}/organization`;
  // Without an sk- prefix, only the token comparison removes the echo.
  for (echo of ["first-key-0", "renewed-key-1", "request-7"]) {
    login = {
      profile: { name: "race", apiUrl: baseUrl, authUrl: baseUrl },
      token: "first-key-0",
      credential: {
        access_token: "first-key-0",
        origin: "device",
        refresh_token: "rt-test",
        bound_to: { api_url: baseUrl, auth_url: baseUrl },
      },
    };
    await saveCredential(login.profile.name, login.credential);
    const response = await requestRaw(login, { method: "POST", path: "/v1/responses", body: {} });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-request-id"), echo === "request-7" ? echo : null);
  }
});

test("Sakana finishes an unterminated display line without joining two events", async (t) => {
  const server = await session(t, (_req, res) => {
    res.end('data: {"type":"response.output_text.delta","delta":"line\\r"}');
  });
  const frames = (await (await server.send()).text()).trim().split("\n\n");
  assert.deepEqual(
    frames.map((frame) => JSON.parse(frame.slice(6)).delta),
    ["line", "\n"],
  );
});

test("Sakana discards malformed events at the local listener and continues streaming", async (t) => {
  const server = await startSakanaServer({
    catalog: [catalogModel(model)],
    gatewayRequest: async () =>
      new Response(
        'data: {"type":"response.output_text.delta","delta":"\x1b[31m"}\n\ndata: [DONE]\n\n',
      ),
  });
  t.after(() => server.close());
  const reply = await sakanaRequest(`${server.baseUrl}/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${server.token}` },
    body: prompt,
  });
  assert.equal((await reply.text()).trim(), "data: [DONE]");
});

test("Sakana drops gateway errors that quote the key and keeps private headers out", async (t) => {
  const server = await session(t, (_req, res) => {
    res.writeHead(500, {
      "content-type": "application/json",
      "x-request-id": FAKE_API_KEY,
      "retry-after": FAKE_API_KEY,
    });
    res.end(JSON.stringify({ error: { message: `private details ${FAKE_API_KEY}` } }));
  });
  const response = await server.send();
  assert.equal(response.status, 500);
  assert.equal(response.headers.get("x-request-id"), null);
  assert.equal(response.headers.get("retry-after"), null);
  const body = await response.text();
  assert.ok(!body.includes(FAKE_API_KEY));
  assert.doesNotMatch(body, /private details/);
});

test("Sakana shows gateway error messages, without keys or a retry delay equal to a key", async (t) => {
  // A key with no sk- prefix is found only by comparing it with the key sent.
  const key = "1234567";
  const replies = [
    [429, { "retry-after": key }, `Slow down, ${key}`],
    [402, { "retry-after": "12" }, "Quota \x1b[31mused up. Bearer abc"],
    [403, {}, `Bad key 123\u200b4567`],
    // Sakana would read this as a full context window.
    [429, {}, "Rate limit: too many tokens per minute"],
  ];
  const gateway = createServer((_req, res) => {
    const [status, headers, message] = replies.shift();
    res.writeHead(status, headers).end(JSON.stringify({ error: { message } }));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => gateway.close());
  const baseUrl = `http://127.0.0.1:${gateway.address().port}/organization`;
  const login = {
    profile: { name: "digits", apiUrl: baseUrl, authUrl: baseUrl },
    token: key,
    credential: { access_token: key, bound_to: { api_url: baseUrl, auth_url: baseUrl } },
  };
  const send = () => requestRaw(login, { method: "POST", path: "/v1/responses", body: {} });
  const limited = await send();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), null);
  assert.equal((await limited.json()).error.message, "Too Many Requests");
  const quota = await send();
  assert.equal(quota.status, 402);
  assert.equal(quota.headers.get("retry-after"), "12");
  assert.equal((await quota.json()).error.message, "Quota used up. Bearer [redacted]");
  assert.equal((await (await send()).json()).error.message, "Forbidden");
  assert.equal((await (await send()).json()).error.message, "Too Many Requests");
  const event = { type: "error", code: "invalid_api_key", message: `Bad key ${key}` };
  const stream = agentStream(new Response(`data: ${JSON.stringify(event)}`).body, [key, key]);
  const forwarded = JSON.parse((await new Response(stream).text()).slice(6));
  assert.equal(forwarded.message, "Gateway request failed.");
});

test("Sakana uploads at most two requests at a time", async (t) => {
  let active = 0;
  let most = 0;
  const waiting = [];
  const server = await startSakanaServer({
    catalog: [catalogModel(model)],
    gatewayRequest: async () => {
      most = Math.max(most, ++active);
      await new Promise((resolve) => waiting.push(resolve));
      active--;
      return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  t.after(() => server.close());
  const send = async () => {
    const reply = await sakanaRequest(`${server.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}` },
      body: prompt,
    });
    await reply.text();
    return reply.status;
  };
  let finished = false;
  const replies = Promise.all([send(), send(), send()]).finally(() => {
    finished = true;
  });
  await delay(100);
  assert.equal(waiting.length, 2);
  while (!finished) {
    for (const release of waiting.splice(0)) release();
    await delay(10);
  }
  assert.deepEqual(await replies, [200, 200, 200]);
  assert.equal(most, 2);
});

test("Sakana recognizes context and usage limits without quoting gateway messages", async (t) => {
  const longMessage = 'private"\\'.repeat(12000);
  const replies = [
    [400, JSON.stringify({ error: { code: "context_length_exceeded", message: "private" } })],
    [413, `${longMessage}Prompt too long`],
    [
      429,
      JSON.stringify({
        error: { message: longMessage, type: "usage_limit_reached", resets_at: 1800000000 },
      }),
    ],
  ];
  const server = await session(t, (_req, res) => {
    const [status, body] = replies.shift();
    res.writeHead(status).end(body);
  });
  for (const status of [400, 413, 429]) {
    const response = await server.send();
    assert.equal(response.status, status);
    const body = await response.text();
    assert.doesNotMatch(body, /private/);
    const { error } = JSON.parse(body);
    if (status === 429) {
      assert.equal(error.type, "usage_limit_reached");
      assert.equal(error.resets_at, 1800000000);
    } else {
      assert.equal(error.code, "context_length_exceeded");
    }
  }
});

test("Sakana keeps retry guidance and refuses gateway redirects", async (t) => {
  let hits = 0;
  const server = await session(t, (_req, res) => {
    if (++hits === 1) {
      res.writeHead(429, { "retry-after": "12", "x-request-id": "request-1" });
      res.end("Try later");
    } else {
      res.writeHead(307, { location: "/moved" });
      res.end();
    }
  });
  const paused = await server.send();
  assert.equal(paused.status, 429);
  assert.equal(paused.headers.get("retry-after"), "12");
  assert.equal(paused.headers.get("x-request-id"), "request-1");
  assert.equal((await paused.json()).error.message, "Too Many Requests");
  const refused = await server.send();
  assert.equal(refused.status, 403);
  assert.ok(!(await refused.text()).includes(FAKE_API_KEY));
  assert.equal(hits, 2);
});

test("Sakana can cancel before the gateway sends headers", { timeout: 10000 }, async (t) => {
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const server = await session(t, (_req, res) => {
    res.once("close", closed.resolve);
    started.resolve();
  });
  const controller = new AbortController();
  const response = server.send(prompt, { signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(response, { name: "AbortError" });
  await closed.promise;
});

test("Sakana preserves empty gateway responses", async (t) => {
  const statuses = [204, 205];
  const server = await session(t, (_req, res) => res.writeHead(statuses.shift()).end());
  for (const status of [204, 205]) {
    const response = await server.send();
    assert.equal(response.status, status);
    assert.equal(response.body, null);
  }
});

for (const reason of ["Sakana disconnects", "Sakana cancels", "the session closes"]) {
  test(`Sakana stops the upstream stream when ${reason}`, { timeout: 10000 }, async (t) => {
    const closed = Promise.withResolvers();
    const server = await session(t, (_req, res) => {
      res.once("close", closed.resolve);
      res.write("data: first\n\n");
    });
    const controller = new AbortController();
    const response = await server.send(prompt, { signal: controller.signal });
    if (reason === "Sakana disconnects") await response.body.cancel();
    else if (reason === "Sakana cancels") {
      const reader = response.body.getReader();
      assert.equal((await reader.read()).done, false);
      controller.abort();
      await assert.rejects(reader.read());
    } else server.close();
    await closed.promise;
  });
}
