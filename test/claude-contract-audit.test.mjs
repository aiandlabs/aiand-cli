import assert from "node:assert/strict";
import test from "node:test";
import { auditClaudeRequests } from "../scripts/claude-contract/request-audit.mjs";

const EXPECTED_MODEL = "deepseek-ai/deepseek-v4-flash";
const TASK_TOKEN = "MODEL_AUDIT_MAIN";
const OPTIONS = { expectedModel: EXPECTED_MODEL, taskToken: TASK_TOKEN };

function validRows() {
  return [
    { label: "aiand", method: "GET", path: "/v1/models", prompt: "" },
    {
      label: "aiand",
      method: "POST",
      path: "/v1/messages",
      model: EXPECTED_MODEL,
      prompt: `say ${TASK_TOKEN}`,
    },
    {
      label: "aiand",
      method: "POST",
      path: "/v1/messages/count_tokens",
      model: EXPECTED_MODEL,
      prompt: "background token count",
    },
    {
      label: "aiand",
      method: "POST",
      path: "/v1/messages",
      model: EXPECTED_MODEL,
      prompt: "subagent task",
    },
  ];
}

test("accepts a nonempty task log when every inference request uses the chosen model", () => {
  assert.deepEqual(auditClaudeRequests(validRows(), OPTIONS), {
    requestCount: 4,
    inferenceCount: 3,
  });
});

test("rejects an empty request log", () => {
  assert.throws(() => auditClaudeRequests([], OPTIONS), /empty request log/i);
});

test("rejects a log without the real task request", () => {
  const rows = validRows().filter((row) => !row.prompt.includes(TASK_TOKEN));
  assert.throws(() => auditClaudeRequests(rows, OPTIONS), /MODEL_AUDIT_MAIN/);
});

test("rejects a missing model on an auxiliary request", () => {
  const rows = validRows();
  rows[2].model = null;
  assert.throws(
    () => auditClaudeRequests(rows, OPTIONS),
    /request 3.*POST \/v1\/messages\/count_tokens.*missing model/i,
  );
});

test("rejects a wrong model on a subagent request", () => {
  const rows = validRows();
  rows[3].model = "claude-haiku";
  assert.throws(
    () => auditClaudeRequests(rows, OPTIONS),
    /request 4.*POST \/v1\/messages.*claude-haiku.*subagent task/i,
  );
});

test("rejects task traffic that reaches Anthropic instead of aiand", () => {
  const rows = validRows();
  rows[1].label = "anthropic";
  assert.throws(
    () => auditClaudeRequests(rows, OPTIONS),
    /request 2.*POST \/v1\/messages.*anthropic/i,
  );
});
