// Harness A's agent-loop mode, offline: the read-only repository tools and
// the session runner, driven by a scripted fake model.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, describe } from "node:test";
import { createRepoTools, runAgentLoop } from "../scripts/ergo-context-probe/agent-loop.mjs";

const root = mkdtempSync(join(tmpdir(), "ergo-agent-loop-"));
mkdirSync(join(root, "src"));
writeFileSync(
  join(root, "src", "a.ts"),
  "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
);
after(() => rmSync(root, { recursive: true, force: true }));
const tools = createRepoTools(root);

describe("createRepoTools", () => {
  test("Read numbers lines, honours offset and limit, and rejects directories", () => {
    assert.equal(
      tools("Read", { file_path: "src/a.ts", offset: 2, limit: 1 }),
      "     2\texport const b = 2;",
    );
    assert.match(tools("Read", { file_path: "src" }), /^Error: cannot read src:/);
  });

  test("Grep passes dash-prefixed patterns literally with -e", () => {
    const out = tools("Grep", { pattern: "-f/etc/passwd", path: "." });
    assert.ok(!out.includes("root:"), out);
  });

  test("nothing outside the repository can be read", () => {
    assert.match(tools("Read", { file_path: "../../etc/passwd" }), /file not found/);
    assert.match(tools("Read", { file_path: "/etc/passwd" }), /file not found/);
    assert.match(tools("Bash", { command: "cat /etc/passwd" }), /outside the repository/);
    assert.match(tools("Grep", { pattern: "x", path: "../.." }), /outside the repository/);
  });

  test("Bash runs only simple read-only commands", () => {
    assert.match(tools("Bash", { command: "wc -l src/a.ts" }), /3 src\/a\.ts/);
    assert.equal(
      tools("Bash", { command: "sed -n 1,2p src/a.ts" }).trim(),
      "export const a = 1;\nexport const b = 2;",
    );
    for (const command of [
      "rm -rf src",
      "cat src/a.ts | head",
      "echo hi > x",
      "ls; rm x",
      "cat $(echo src/a.ts)",
      "git push",
      "git checkout .",
      "git diff --output=src/x",
      "git log --output=x",
      "sed -i s/a/b/ src/a.ts",
      "sed -n wsrc/x src/a.ts",
      "sed -n w/tmp/x src/a.ts",
      "sed -n 1e src/a.ts",
      "find . -delete",
      "find . -fprint x",
      "find . -fprintf x %p",
      "find . -fls x",
      "ls src/*",
      "curl https://example.com",
    ]) {
      assert.match(tools("Bash", { command }), /^Error:/, command);
    }
  });

  test("Edit is refused and Skill reports success", () => {
    assert.match(
      tools("Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b" }),
      /disabled/,
    );
    assert.match(tools("Skill", { skill: "release-ledger" }), /Skill release-ledger ran/);
  });
});

const state = ({ reasoning = "Thinking.", text = "", toolCalls = [], input = 100_000 } = {}) => ({
  reasoning,
  text,
  toolCalls,
  usage: { input_tokens: input, output_tokens: 50, cache_read_input_tokens: input - 1000 },
  stopReason: "completed",
});

const scripted = (states) => {
  const requests = [];
  return {
    requests,
    send: async (body) => {
      requests.push(structuredClone(body));
      return { state: states[requests.length - 1], wallMs: 10 };
    },
  };
};

const body = {
  model: "m",
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Review" }] }],
};

describe("runAgentLoop", () => {
  test("tool calls are answered and the session goes on until it answers", async () => {
    const fake = scripted([
      state({
        reasoning: "Read a first.",
        toolCalls: [{ name: "Read", input: { file_path: "src/a.ts" } }],
      }),
      state({ text: "No bugs found.\nConfidence: high", input: 101_000 }),
    ]);
    const session = await runAgentLoop({ body, send: fake.send, executeTool: tools });
    assert.equal(session.ended, "answered");
    assert.equal(session.looped, false);
    assert.equal(session.finalAnswerChars, "No bugs found.\nConfidence: high".length);
    const second = fake.requests[1].input;
    assert.deepEqual(
      second.slice(1).map((item) => item.type),
      ["reasoning", "function_call", "function_call_output"],
    );
    assert.equal(second[1].content[0].text, "Read a first.");
    assert.match(second[3].output, /export const a = 1;/);
    // The first request is the transcript as given.
    assert.equal(fake.requests[0].input.length, 1);
  });

  test("a looping step ends the session and is reported with its input size", async () => {
    const cycle = "I see a potential issue: x. that seems good.\n\nNo.\n\n".repeat(20);
    const fake = scripted([
      state({ toolCalls: [{ name: "Grep", input: { pattern: "const" } }] }),
      state({ reasoning: cycle, input: 240_000 }),
    ]);
    const session = await runAgentLoop({ body, send: fake.send, executeTool: tools });
    assert.equal(session.ended, "loop");
    assert.equal(session.looped, true);
    assert.equal(session.firstLoopAt, 240_000);
  });

  test("the session stops past stopAt, after maxSteps, or on an error", async () => {
    const call = { name: "Bash", input: { command: "ls" } };
    const past = await runAgentLoop({
      body,
      send: scripted([state({ toolCalls: [call], input: 310_000 })]).send,
      executeTool: tools,
    });
    assert.equal(past.ended, "stop-at");
    const capped = await runAgentLoop({
      body,
      send: scripted(Array.from({ length: 5 }, () => state({ toolCalls: [call] }))).send,
      executeTool: tools,
      maxSteps: 3,
    });
    assert.equal(capped.ended, "max-steps");
    assert.equal(capped.steps.length, 3);
    const failed = await runAgentLoop({
      body,
      send: async () => ({ error: "spend guard reached" }),
      executeTool: tools,
    });
    assert.equal(failed.ended, "error");
    assert.equal(failed.steps[0].error, "spend guard reached");
    const truncated = await runAgentLoop({
      body,
      send: scripted([{ ...state({ text: "partial" }), stopReason: "max_output_tokens" }]).send,
      executeTool: tools,
    });
    assert.equal(truncated.ended, "truncated");
    assert.equal(truncated.finalAnswerChars, 0);
  });
});

test("answerAfter asks for the answer, then switches tools off three steps later", async () => {
  const call = { name: "Bash", input: { command: "ls" } };
  const fake = scripted([
    state({ toolCalls: [call] }),
    state({ toolCalls: [call] }),
    state({ toolCalls: [call] }),
    state({ toolCalls: [call] }),
    state({ toolCalls: [call] }),
    state({ text: "Review: no bugs." }),
  ]);
  const session = await runAgentLoop({ body, send: fake.send, executeTool: tools, answerAfter: 2 });
  assert.equal(session.ended, "answered");
  const asked = (request) =>
    request.input.some(
      (item) => item.role === "user" && item.content[0].text.startsWith("That's enough"),
    );
  assert.deepEqual(fake.requests.map(asked), [false, false, true, true, true, true]);
  assert.deepEqual(
    fake.requests.map((request) => request.tool_choice ?? null),
    [null, null, null, null, null, "none"],
  );
  assert.deepEqual(
    session.steps.map((s) => s.afterAsk),
    [false, false, true, true, true, true],
  );
});
