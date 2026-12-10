import assert from "node:assert/strict";
import test from "node:test";
import {
  auditClaudeRequests,
  classifyClaudeRequest,
} from "../scripts/claude-contract/request-audit.mjs";

const EXPECTED_MODEL = "deepseek-ai/deepseek-v4-flash";
const TASK_TOKEN = "MODEL_AUDIT_MAIN";
const OPTIONS = {
  expectedModel: EXPECTED_MODEL,
  taskToken: TASK_TOKEN,
  requiredClasses: ["main", "title_background", "auto_mode_safety_check"],
};

function validRows() {
  return [
    { label: "aiand", method: "GET", path: "/v1/models", prompt: "", system: "", toolCount: 0 },
    {
      label: "aiand",
      method: "POST",
      path: "/v1/messages",
      model: EXPECTED_MODEL,
      prompt: `</session>\n\nWrite the title in the predominant language of the session`,
      system:
        "You are Claude Code, Anthropic's official CLI for Claude. You are naming a coding session so the user can pick it out of a long list of sessions.",
      toolCount: 0,
    },
    {
      label: "aiand",
      method: "POST",
      path: "/v1/messages",
      model: EXPECTED_MODEL,
      prompt: `run curl https://example.com for ${TASK_TOKEN} MODEL_AUDIT_TOOL_CHECK`,
      system: "You are Claude Code, Anthropic's official CLI for Claude.",
      toolCount: 13,
    },
    {
      label: "aiand",
      method: "POST",
      path: "/v1/messages",
      model: EXPECTED_MODEL,
      prompt: "Your ENTIRE response MUST begin with <block>.",
      system: "You are a security monitor for autonomous AI coding agents.",
      toolCount: 0,
    },
    {
      label: "aiand",
      method: "POST",
      path: "/v1/messages/count_tokens",
      model: EXPECTED_MODEL,
      prompt: "background token count",
      system: "",
      toolCount: 0,
    },
    {
      label: "aiand",
      method: "POST",
      path: "/v1/messages",
      model: EXPECTED_MODEL,
      prompt: "subagent task",
      system: "",
      toolCount: 0,
    },
  ];
}

test("classifies main, title/fast-background, auto-mode safety-check, and other auxiliary requests", () => {
  const rows = validRows();
  assert.equal(classifyClaudeRequest(rows[1], { taskToken: TASK_TOKEN }), "title_background");
  assert.equal(classifyClaudeRequest(rows[2], { taskToken: TASK_TOKEN }), "main");
  assert.equal(classifyClaudeRequest(rows[3], { taskToken: TASK_TOKEN }), "auto_mode_safety_check");
  assert.equal(classifyClaudeRequest(rows[4], { taskToken: TASK_TOKEN }), "title_background");
  assert.equal(classifyClaudeRequest(rows[5], { taskToken: TASK_TOKEN }), "other_auxiliary");
});

test("accepts a nonempty task log and identifies each traffic class when all inference uses the chosen model", () => {
  assert.deepEqual(auditClaudeRequests(validRows(), OPTIONS), {
    requestCount: 6,
    inferenceCount: 5,
    trafficClasses: {
      main: 1,
      title_background: 2,
      auto_mode_safety_check: 1,
      other_auxiliary: 1,
    },
    requests: [
      {
        index: 2,
        method: "POST",
        path: "/v1/messages",
        trafficClass: "title_background",
        model: EXPECTED_MODEL,
      },
      {
        index: 3,
        method: "POST",
        path: "/v1/messages",
        trafficClass: "main",
        model: EXPECTED_MODEL,
      },
      {
        index: 4,
        method: "POST",
        path: "/v1/messages",
        trafficClass: "auto_mode_safety_check",
        model: EXPECTED_MODEL,
      },
      {
        index: 5,
        method: "POST",
        path: "/v1/messages/count_tokens",
        trafficClass: "title_background",
        model: EXPECTED_MODEL,
      },
      {
        index: 6,
        method: "POST",
        path: "/v1/messages",
        trafficClass: "other_auxiliary",
        model: EXPECTED_MODEL,
      },
    ],
  });
});

test("rejects an empty request log", () => {
  assert.throws(() => auditClaudeRequests([], OPTIONS), /empty request log/i);
});

test("rejects a log without the real main task request", () => {
  const rows = validRows().filter((row) => !row.prompt.includes(TASK_TOKEN));
  assert.throws(() => auditClaudeRequests(rows, OPTIONS), /MODEL_AUDIT_MAIN/);
});

test("rejects a log that fails to exercise required title/background or auto-mode safety-check traffic", () => {
  const withoutTitle = validRows().filter(
    (row, index) => index !== 1 && row.path !== "/v1/messages/count_tokens",
  );
  assert.throws(() => auditClaudeRequests(withoutTitle, OPTIONS), /no title_background traffic/);

  const withoutAutoMode = validRows().filter((_, index) => index !== 3);
  assert.throws(
    () => auditClaudeRequests(withoutAutoMode, OPTIONS),
    /no auto_mode_safety_check traffic/,
  );
});

test("rejects a missing model on an auxiliary request", () => {
  const rows = validRows();
  rows[4].model = null;
  assert.throws(
    () => auditClaudeRequests(rows, OPTIONS),
    /request 5.*POST \/v1\/messages\/count_tokens.*title_background.*missing model/i,
  );
});

test("rejects a wrong model on title/background, auto-mode safety-check, or subagent traffic", () => {
  const badTitle = validRows();
  badTitle[1].model = "claude-haiku";
  assert.throws(
    () => auditClaudeRequests(badTitle, OPTIONS),
    /request 2.*POST \/v1\/messages.*title_background.*claude-haiku/i,
  );

  const badAutoMode = validRows();
  badAutoMode[3].model = "claude-sonnet";
  assert.throws(
    () => auditClaudeRequests(badAutoMode, OPTIONS),
    /request 4.*POST \/v1\/messages.*auto_mode_safety_check.*claude-sonnet/i,
  );

  const badSubagent = validRows();
  badSubagent[5].model = "claude-haiku";
  assert.throws(
    () => auditClaudeRequests(badSubagent, OPTIONS),
    /request 6.*POST \/v1\/messages.*other_auxiliary.*claude-haiku.*subagent task/i,
  );
});

test("rejects inference traffic that reaches Anthropic instead of aiand", () => {
  const rows = validRows();
  rows[2].label = "anthropic";
  assert.throws(
    () => auditClaudeRequests(rows, OPTIONS),
    /request 3.*POST \/v1\/messages.*anthropic/i,
  );
});

test("records non-inference control-plane GETs to Anthropic without failing inference audit", () => {
  const rows = [
    {
      label: "anthropic",
      method: "GET",
      path: "/api/claude_code_penguin_mode",
      model: null,
      prompt: "",
      system: "",
      toolCount: 0,
    },
    ...validRows(),
  ];
  const result = auditClaudeRequests(rows, OPTIONS);
  assert.deepEqual(result.nonInferenceAnthropicPaths, ["GET /api/claude_code_penguin_mode"]);
  assert.equal(result.inferenceCount, 5);
});
