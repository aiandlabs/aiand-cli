// the long-session double behind the mock gateway's
// /stub/long-session/* scenario, which harness B runs every agent against.
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { withMockGateway } from "./helpers.mjs";
import {
  createLongSession,
  LONG_SESSION,
  LONG_SESSION_CATALOG,
  longSessionTurn,
  shellCall,
} from "./long-session-double.mjs";

const bash = {
  name: "bash",
  parameters: {
    type: "object",
    properties: { command: { type: "string" } },
    required: ["command"],
  },
};
const chatTools = [{ type: "function", function: bash }];
const chatToolTurn = (n) => [
  {
    role: "assistant",
    content: null,
    tool_calls: [{ id: `c${n}`, type: "function", function: { name: "bash", arguments: "{}" } }],
  },
  { role: "tool", tool_call_id: `c${n}`, content: "output" },
];

describe("longSessionTurn", () => {
  test("chat: each tool result adds a step to the reported input", () => {
    const body = {
      tools: chatTools,
      messages: [{ role: "user", content: "go" }, ...chatToolTurn(1), ...chatToolTurn(2)],
    };
    assert.deepEqual(longSessionTurn("chat", body), {
      wire: "chat",
      kind: "main",
      toolResults: 2,
      inputTokens: LONG_SESSION.start + 2 * LONG_SESSION.step,
      continued: false,
    });
  });

  test("responses: function_call_output items are the tool results", () => {
    const body = {
      tools: [{ type: "function", name: "exec_command" }],
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
        { type: "function_call", call_id: "a", name: "exec_command", arguments: "{}" },
        { type: "function_call_output", call_id: "a", output: "x" },
      ],
    };
    assert.equal(longSessionTurn("responses", body).toolResults, 1);
    assert.equal(longSessionTurn("responses", body).kind, "main");
  });

  // Each agent's real summary request, as harness B logged it.
  for (const [agent, wire, body] of [
    [
      "claude",
      "messages",
      {
        tools: [{ name: "Bash" }],
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "Your task is to create a detailed summary of the conversation so far",
              },
            ],
          },
        ],
      },
    ],
    [
      "copilot (with tools)",
      "chat",
      {
        tools: chatTools,
        messages: [
          { role: "user", content: "Please create a detailed summary of the conversation so far." },
        ],
      },
    ],
    [
      "omp handoff (with tools)",
      "chat",
      {
        tools: chatTools,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "<critical>\nWrite a handoff document for another instance of yourself.",
              },
            ],
          },
        ],
      },
    ],
    [
      "pi / opencode (no tools)",
      "chat",
      {
        messages: [
          {
            role: "user",
            content:
              "Here is the conversation so far: <conversation>…</conversation> Summarize it.",
          },
        ],
      },
    ],
    [
      "codex (no tools)",
      "responses",
      {
        tools: [],
        input: [
          {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary",
              },
            ],
          },
        ],
      },
    ],
  ]) {
    test(`${agent}'s summary request is a compaction`, () => {
      assert.equal(longSessionTurn(wire, body).kind, "compaction");
    });
  }

  // A history that already holds a summary is the session going on.
  for (const [agent, wire, body] of [
    [
      "codex",
      "responses",
      {
        tools: [{ type: "function", name: "exec_command" }],
        input: [
          {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "Another language model started to solve this problem and produced a summary of its thinking process.",
              },
            ],
          },
        ],
      },
    ],
    [
      "jouzu",
      "chat",
      {
        tools: chatTools,
        messages: [
          {
            role: "user",
            content:
              "The conversation history before this point was compacted into the following summary: <summary>…</summary>",
          },
        ],
      },
    ],
  ]) {
    test(`${agent}'s history after a summary is a main turn`, () => {
      assert.equal(longSessionTurn(wire, body).kind, "main");
    });
  }

  test("a Claude Code reminder that mentions compaction is not a summary request", () => {
    const body = {
      tools: [{ name: "Bash" }],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "<system-reminder>Use /compact to summarize.</system-reminder> go",
            },
          ],
        },
      ],
    };
    assert.equal(longSessionTurn("messages", body).kind, "main");
  });

  test("a final tool result is never a summary request, whatever it says", () => {
    const body = {
      tools: chatTools,
      messages: [
        { role: "user", content: "go" },
        chatToolTurn(1)[0],
        { role: "tool", tool_call_id: "c1", content: "Please create a summary" },
      ],
    };
    assert.equal(longSessionTurn("chat", body).kind, "main");
  });
});

describe("shellCall", () => {
  test("picks the shell tool and fills its required arguments from the schema", () => {
    const tools = [
      {
        name: "read",
        parameters: { required: ["path"], properties: { path: { type: "string" } } },
      },
      {
        name: "exec_command",
        parameters: {
          required: ["cmd", "yield_time_ms"],
          properties: { cmd: { type: "array" }, yield_time_ms: { type: "integer" } },
        },
      },
    ];
    const call = shellCall(tools, 3, { output: true });
    assert.equal(call.name, "exec_command");
    assert.deepEqual(call.args.cmd, [
      "bash",
      "-lc",
      "yes long-session-step-3-output | head -n 2000",
    ]);
    assert.equal(call.args.yield_time_ms, 10_000);
  });

  test("Claude Code's Bash gets an echo and its description", () => {
    const call = shellCall(
      [
        {
          name: "Bash",
          input_schema: {
            required: ["command", "description"],
            properties: { command: { type: "string" }, description: { type: "string" } },
          },
        },
      ],
      1,
    );
    assert.deepEqual(call, {
      name: "Bash",
      args: { command: "echo long-session step 1", description: "Long-session step" },
    });
  });

  test("no tools, no call", () => {
    assert.equal(shellCall([], 1), null);
  });
});

test("a session stops calling tools after maxMain main turns, and reset starts another", () => {
  const session = createLongSession();
  const body = { tools: chatTools, messages: [{ role: "user", content: "go" }] };
  for (let i = 0; i < LONG_SESSION.maxMain; i += 1)
    assert.equal(session.turn("chat", body).final, false);
  assert.equal(session.turn("chat", body).final, true);
  session.reset();
  assert.equal(session.turn("chat", body).final, false);
});

test("Ergo is served at its published 1M window", () => {
  const ergo = LONG_SESSION_CATALOG.find((m) => m.id === "amazon-fmr/ergo");
  assert.equal(ergo.context_window, 1048576);
  assert.equal(ergo.effective_context_window, undefined);
});

test("the mock answers chat and responses in their own stream formats", async () => {
  await withMockGateway(async ({ url }) => {
    const base = `${url}/stub/long-session`;
    await fetch(`${base}/reset`, { method: "POST" });
    const chat = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "amazon-fmr/ergo",
        stream: true,
        tools: chatTools,
        messages: [{ role: "user", content: "go" }],
      }),
    });
    const chatText = await chat.text();
    assert.match(
      chatText,
      /"tool_calls":\[\{"index":0,"id":"call_long_1_\d+","type":"function","function":\{"name":"bash"/,
    );
    assert.match(chatText, /"usage":\{"prompt_tokens":20000/);
    assert.match(chatText, /data: \[DONE\]/);

    const responses = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "amazon-fmr/ergo",
        stream: true,
        tools: [],
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Create a handoff summary" }],
          },
        ],
      }),
    });
    const responsesText = await responses.text();
    assert.match(responsesText, /event: response\.output_text\.delta/);
    assert.match(responsesText, /<summary>/);
    assert.match(responsesText, /event: response\.completed/);

    const codexModels = await (await fetch(`${base}/v1/models?client_version=0.165.0`)).json();
    assert.deepEqual(codexModels, { models: [] });
  });
});
