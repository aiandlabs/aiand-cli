import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { auditRequestLog, startSmokeDouble } from "../scripts/smoke-double.mjs";

const CHOSEN_MODEL = "zai-org/glm-5.3";
const CHAT_COMPLETIONS_PATH = "/v1/chat/completions";
const WIRE_PATHS = [CHAT_COMPLETIONS_PATH, "/v1/responses"];
const COPILOT_REQUEST_KINDS = ["main", "title/background", "subagent"];
const HERMES_REQUEST_KINDS = ["main", "background/auxiliary", "subagent"];

function auditLogFixture(t, contents) {
  const dir = mkdtempSync(join(tmpdir(), "aiand-request-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, "requests.jsonl");
  if (contents !== undefined) writeFileSync(logPath, contents);
  return logPath;
}

function auditRowsFixture(t, rows) {
  return auditLogFixture(t, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

function validAuditRow(expectedPath) {
  return { method: "POST", path: expectedPath, model: CHOSEN_MODEL };
}

function copilotAuditRow(requestKind) {
  return { ...validAuditRow(CHAT_COMPLETIONS_PATH), copilotRequestKind: requestKind };
}

function hermesAuditRow(requestKind) {
  return { ...validAuditRow(CHAT_COMPLETIONS_PATH), hermesRequestKind: requestKind };
}

describe("smoke double request log", () => {
  test("records every completion model, including an absent model", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-smoke-double-"));
    const logPath = join(dir, "requests.jsonl");
    const { child, baseUrl } = await startSmokeDouble(dir, { logPath });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill();
        await closed;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    for (const body of [
      { model: "zai-org/glm-5.3" },
      { model: "other/model" },
      { noModel: true },
    ]) {
      const response = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      await response.text();
    }

    const rows = readFileSync(logPath, "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(rows, [
      { method: "POST", path: "/v1/chat/completions", model: "zai-org/glm-5.3" },
      { method: "POST", path: "/v1/chat/completions", model: "other/model" },
      { method: "POST", path: "/v1/chat/completions", model: null },
    ]);
  });

  test("serves the default streaming echo with its model and reasoning effort", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-smoke-double-"));
    const logPath = join(dir, "requests.jsonl");
    const { child, baseUrl } = await startSmokeDouble(dir, { logPath });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill();
        await closed;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const catalogResponse = await fetch(`${baseUrl}/v1/models`);
    assert.equal(catalogResponse.status, 200);
    const catalog = await catalogResponse.json();
    assert.equal(catalog.object, "list");
    assert.equal(catalog.data.length, 1);
    assert.equal(catalog.data[0].id, "zai-org/glm-5.3");

    const completionResponse = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "zai-org/glm-5.3", reasoning_effort: "high" }),
    });
    assert.equal(completionResponse.status, 200);
    assert.match(completionResponse.headers.get("content-type"), /^text\/event-stream/);
    const sse = await completionResponse.text();
    assert.ok(sse.includes("echo:zai-org/glm-5.3:effort=high"));
    assert.ok(sse.includes("[DONE]"));

    const rows = readFileSync(logPath, "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(rows, [
      { method: "POST", path: "/v1/chat/completions", model: "zai-org/glm-5.3" },
    ]);
  });

  test("serves the Codex model catalog and a Responses echo with its model and reasoning effort", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-smoke-double-"));
    const logPath = join(dir, "requests.jsonl");
    const { child, baseUrl } = await startSmokeDouble(dir, { logPath });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill();
        await closed;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const discoveryResponse = await fetch(`${baseUrl}/v1/models?client_version=0.165.0`);
    assert.equal(discoveryResponse.status, 200);
    assert.deepEqual(await discoveryResponse.json(), { models: [] });

    const response = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "zai-org/glm-5.3", reasoning: { effort: "high" } }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^text\/event-stream/);
    const events = Array.from((await response.text()).matchAll(/^data: (.+)$/gm), ([, data]) =>
      JSON.parse(data),
    );
    assert.deepEqual(
      events.map((event) => event.type),
      [
        "response.created",
        "response.output_item.added",
        "response.output_text.delta",
        "response.output_item.done",
        "response.completed",
      ],
    );
    const completedMessage = {
      id: "msg-smoke",
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "echo:zai-org/glm-5.3:effort=high", annotations: [] }],
    };
    assert.equal(events[1].item.id, completedMessage.id);
    assert.equal(events[2].delta, completedMessage.content[0].text);
    assert.deepEqual(events[3].item, completedMessage);
    assert.equal(events[4].response.status, "completed");
    assert.deepEqual(events[4].response.output, [completedMessage]);

    const withoutModel = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "Say hi" }),
    });
    assert.equal(withoutModel.status, 200);
    await withoutModel.text();

    const rows = readFileSync(logPath, "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(rows, [
      { method: "POST", path: "/v1/responses", model: "zai-org/glm-5.3" },
      { method: "POST", path: "/v1/responses", model: null },
    ]);
  });

  test("serves the caller-provided OpenCode model map", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-smoke-double-"));
    const opencodeModels = {
      "zai-org/glm-5.3": {
        id: "zai-org/glm-5.3",
        name: "GLM 5.3",
        attachment: false,
        reasoning: true,
      },
    };
    const { child, baseUrl } = await startSmokeDouble(dir, { opencodeModels });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill();
        await closed;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const response = await fetch(`${baseUrl}/v1/api.json`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { opencode: { models: opencodeModels } });
  });

  test("serves a caller-provided catalog as non-streaming JSON and logs its model", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-smoke-double-"));
    const logPath = join(dir, "requests.jsonl");
    const models = ["zai-org/glm-5.3", "other/model"].map((id) => ({ id, name: id }));
    const { child, baseUrl } = await startSmokeDouble(dir, { logPath, models, stream: false });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill();
        await closed;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const catalogResponse = await fetch(`${baseUrl}/v1/models`);
    assert.equal(catalogResponse.status, 200);
    assert.deepEqual(await catalogResponse.json(), { object: "list", data: models });

    const completionResponse = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "other/model" }),
    });
    assert.equal(completionResponse.status, 200);
    assert.match(completionResponse.headers.get("content-type"), /^application\/json/);
    const completion = await completionResponse.json();
    assert.equal(completion.object, "chat.completion");
    assert.equal(completion.model, "other/model");
    assert.deepEqual(completion.choices, [
      {
        index: 0,
        message: { role: "assistant", content: "echo:other/model" },
        finish_reason: "stop",
      },
    ]);

    const rows = readFileSync(logPath, "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(rows, [
      { method: "POST", path: "/v1/chat/completions", model: "other/model" },
    ]);
  });
});

describe("auditRequestLog", () => {
  function auditFailure(logPath, expectedPath) {
    let failure;
    try {
      auditRequestLog(logPath, { expectedModel: CHOSEN_MODEL, expectedPath });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof Error, "auditRequestLog must throw an Error");
    return failure;
  }

  test("auditRequestLog accepts nonempty chat-completions and Responses logs for the chosen model", (t) => {
    for (const expectedPath of WIRE_PATHS) {
      const rows = [validAuditRow(expectedPath), validAuditRow(expectedPath)];
      const logPath = auditRowsFixture(t, rows);
      assert.deepEqual(
        auditRequestLog(logPath, { expectedModel: CHOSEN_MODEL, expectedPath }),
        rows,
      );
    }
  });

  test("auditRequestLog accepts Copilot main and auxiliary requests on the chosen model", (t) => {
    const rows = COPILOT_REQUEST_KINDS.map(copilotAuditRow);
    const logPath = auditRowsFixture(t, rows);
    assert.deepEqual(
      auditRequestLog(logPath, {
        expectedModel: CHOSEN_MODEL,
        expectedPath: CHAT_COMPLETIONS_PATH,
      }),
      rows,
    );
  });

  test("auditRequestLog rejects a wrong or missing model on every Copilot request kind", (t) => {
    for (const requestKind of COPILOT_REQUEST_KINDS) {
      for (const model of ["other/model", null]) {
        const validRow = copilotAuditRow(requestKind);
        const rows = [validRow, { ...validRow, model }];
        const error = auditFailure(auditRowsFixture(t, rows), CHAT_COMPLETIONS_PATH);
        const context = `${requestKind} request with model ${JSON.stringify(model)}`;
        assert.match(error.message, /row 2/, context);
        assert.ok(error.message.includes(JSON.stringify(model)), context);
        assert.ok(error.message.includes(CHAT_COMPLETIONS_PATH), context);
      }
    }
  });

  test("auditRequestLog accepts Hermes main, background/auxiliary and subagent requests on the chosen model", (t) => {
    const rows = HERMES_REQUEST_KINDS.map(hermesAuditRow);
    const logPath = auditRowsFixture(t, rows);
    assert.deepEqual(
      auditRequestLog(logPath, {
        expectedModel: CHOSEN_MODEL,
        expectedPath: CHAT_COMPLETIONS_PATH,
      }),
      rows,
    );
  });

  test("auditRequestLog rejects a wrong or missing model on every Hermes request kind", (t) => {
    for (const requestKind of HERMES_REQUEST_KINDS) {
      for (const model of ["other/model", null]) {
        const validRow = hermesAuditRow(requestKind);
        const rows = [validRow, { ...validRow, model }];
        const error = auditFailure(auditRowsFixture(t, rows), CHAT_COMPLETIONS_PATH);
        const context = `${requestKind} request with model ${JSON.stringify(model)}`;
        assert.match(error.message, /row 2/, context);
        assert.ok(error.message.includes(JSON.stringify(model)), context);
        assert.ok(error.message.includes(CHAT_COMPLETIONS_PATH), context);
      }
    }
  });

  test("auditRequestLog rejects an empty request log", (t) => {
    for (const expectedPath of WIRE_PATHS) {
      const contents = expectedPath === "/v1/responses" ? " \n" : "";
      const error = auditFailure(auditLogFixture(t, contents), expectedPath);
      assert.match(error.message, /request log is empty/);
    }
    const whitespaceError = auditFailure(auditLogFixture(t, " \n"), CHAT_COMPLETIONS_PATH);
    assert.match(whitespaceError.message, /request log is empty/);
  });

  test("auditRequestLog rejects a wrong or missing model", (t) => {
    for (const expectedPath of WIRE_PATHS) {
      for (const model of ["other/model", null]) {
        const rows = [validAuditRow(expectedPath), { ...validAuditRow(expectedPath), model }];
        const error = auditFailure(auditRowsFixture(t, rows), expectedPath);
        assert.match(error.message, /row 2/);
        assert.ok(error.message.includes(JSON.stringify(model)), error.message);
        assert.ok(error.message.includes(expectedPath), error.message);
      }
    }
  });

  test("auditRequestLog rejects a wrong method or endpoint", (t) => {
    for (const expectedPath of WIRE_PATHS) {
      const otherPath = WIRE_PATHS.find((path) => path !== expectedPath);
      for (const badRow of [
        { ...validAuditRow(expectedPath), method: "GET" },
        { ...validAuditRow(expectedPath), path: otherPath },
      ]) {
        const error = auditFailure(
          auditRowsFixture(t, [validAuditRow(expectedPath), badRow]),
          expectedPath,
        );
        assert.match(error.message, /row 2/);
        assert.ok(error.message.includes(badRow.method), error.message);
        assert.ok(error.message.includes(badRow.path), error.message);
        assert.ok(error.message.includes(JSON.stringify(badRow.model)), error.message);
      }
    }
  });

  test("auditRequestLog rejects missing and malformed logs", (t) => {
    for (const expectedPath of WIRE_PATHS) {
      const missingError = auditFailure(auditLogFixture(t), expectedPath);
      assert.match(missingError.message, /could not read request log/);

      const malformedError = auditFailure(auditLogFixture(t, '{"method":\n'), expectedPath);
      assert.match(malformedError.message, /malformed request log/);
    }
  });
});
