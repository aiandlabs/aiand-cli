// the long-session harness audit (scripts/claude-contract/long-session-audit.mjs).
import assert from "node:assert/strict";
import test from "node:test";
import {
  auditLongSession,
  longSessionSkills,
} from "../scripts/claude-contract/long-session-audit.mjs";
import { withMockGateway } from "./helpers.mjs";

const SKILLS = longSessionSkills();
const TOKENS = SKILLS.map((skill) => skill.token);
const FULL_BODY = JSON.stringify({ skills: SKILLS.map((s) => s.description) });

const row = (kind, inputTokens, { body = "{}", continued = false, toolResults = 0 } = {}) => ({
  method: "POST",
  path: "/stub/long-session/v1/messages",
  label: "aiand",
  body,
  longSession: { kind, inputTokens, toolResults, continued },
});

const grow = (from, to, step = 15_000) => {
  const rows = [];
  for (let tokens = from; tokens <= to; tokens += step) rows.push(row("main", tokens));
  return rows;
};

const passed = (report) => Object.fromEntries(report.checks.map((c) => [c.id, c.pass]));

test("a session that compacts under the ceiling passes every check", () => {
  const rows = [
    row("main", 100_000, { body: FULL_BODY }),
    ...grow(115_000, 190_000),
    row("compaction", 1000),
    row("main", 100_000, { continued: true }),
    ...grow(115_000, 160_000),
  ];
  const report = auditLongSession(rows, { ceiling: 200_000, skillTokens: TOKENS });
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.equal(report.peak, 190_000);
  assert.equal(report.compactions, 1);
});

test("a session growing past the ceiling with no compaction fails", () => {
  const rows = [row("main", 100_000, { body: FULL_BODY }), ...grow(115_000, 295_000)];
  const report = auditLongSession(rows, { ceiling: 200_000, skillTokens: TOKENS });
  assert.equal(report.ok, false);
  assert.deepEqual(passed(report), {
    grew: true,
    compacted: false,
    "compacted-in-time": false,
    "stayed-under": false,
    continued: false,
    skills: true,
  });
});

test("a compaction that comes only after a request went over the ceiling fails", () => {
  const rows = [
    row("main", 100_000, { body: FULL_BODY }),
    ...grow(115_000, 205_000),
    row("compaction", 1000),
    row("main", 100_000, { continued: true }),
  ];
  const report = auditLongSession(rows, { ceiling: 200_000, skillTokens: TOKENS });
  assert.equal(passed(report)["compacted-in-time"], false);
  assert.equal(passed(report)["stayed-under"], false);
});

test("a request over the ceiling after a timely compaction still fails", () => {
  const rows = [
    row("main", 100_000, { body: FULL_BODY }),
    row("main", 190_000),
    row("compaction", 1000),
    row("main", 210_000, { continued: true }),
  ];
  const report = auditLongSession(rows, { ceiling: 200_000, skillTokens: TOKENS });
  assert.equal(passed(report)["compacted-in-time"], true);
  assert.equal(passed(report)["stayed-under"], false);
});

test("skill descriptions missing from the first request are named", () => {
  const partial = JSON.stringify(SKILLS.slice(0, 3).map((s) => s.description));
  const rows = [row("main", 100_000, { body: partial }), row("main", 115_000)];
  const report = auditLongSession(rows, { ceiling: 200_000, skillTokens: TOKENS });
  assert.equal(passed(report).skills, false);
  assert.equal(report.missingSkills.length, 37);
  assert.equal(report.missingSkills[0], "LSKILL04");
});

test("truncated skill descriptions carrying only prefixes fail the skills check", () => {
  const truncated = JSON.stringify(SKILLS.map((s) => `${s.token}: use when...`));
  const rows = [row("main", 100_000, { body: truncated }), row("main", 115_000)];
  const report = auditLongSession(rows, { ceiling: 200_000, skills: SKILLS });
  assert.equal(passed(report).skills, false);
  assert.equal(report.missingSkills.length, 40);
  const full = auditLongSession([row("main", 100_000, { body: FULL_BODY }), row("main", 115_000)], {
    ceiling: 200_000,
    skills: SKILLS,
  });
  assert.equal(passed(full).skills, true);
});

test("a compaction with no session after it fails the continued check", () => {
  const rows = [
    row("main", 100_000, { body: FULL_BODY }),
    row("main", 190_000),
    row("compaction", 1000),
  ];
  const report = auditLongSession(rows, { ceiling: 200_000, skillTokens: TOKENS });
  assert.equal(passed(report).continued, false);
});

test("rows other than long-session /v1/messages are ignored", () => {
  const rows = [
    { method: "GET", path: "/stub/long-session/v1/models", label: "aiand" },
    { method: "POST", path: "/v1/messages/count_tokens", label: "aiand" },
    row("main", 100_000, { body: FULL_BODY }),
  ];
  const report = auditLongSession(rows, { ceiling: 200_000, skillTokens: TOKENS });
  assert.equal(report.mainRequests, 1);
  assert.equal(passed(report).grew, false);
});

test("forty distinct skills, each description led by its own token", () => {
  assert.equal(SKILLS.length, 40);
  assert.equal(new Set(SKILLS.map((s) => s.name)).size, 40);
  for (const skill of SKILLS) assert.ok(skill.description.startsWith(`${skill.token}:`));
});

test("an unusable ceiling is refused", () => {
  for (const ceiling of [0, -1, 1.5, "200000", undefined]) {
    assert.throws(() => auditLongSession([], { ceiling }), /ceiling/);
  }
});

// The mock half of harness B, without Claude Code: each tool result in a
// request grows the reported input; a compaction prompt gets a summary.
test("the mock's long-session scenario grows the reported input and answers compaction", async () => {
  await withMockGateway(async ({ url }) => {
    const base = `${url}/stub/long-session`;
    const models = await (await fetch(`${base}/v1/models`)).json();
    const ergo = models.data.find((m) => m.id === "amazon-fmr/ergo");
    assert.equal(ergo.context_window, 1048576);
    const effective = models.data.find((m) => m.id === "vendor/effective-160k");
    assert.equal(effective.effective_context_window, 160000);

    const post = async (body) =>
      (
        await fetch(`${base}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "amazon-fmr/ergo", max_tokens: 100, ...body }),
        })
      ).json();
    const tools = [{ name: "Bash", input_schema: { type: "object" } }];
    const toolTurn = (n) => [
      { role: "assistant", content: [{ type: "tool_use", id: `t${n}`, name: "Bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: `t${n}`, content: "ok" }] },
    ];

    const first = await post({ tools, messages: [{ role: "user", content: "go" }] });
    assert.equal(first.stop_reason, "tool_use");
    assert.equal(first.content[0].name, "Bash");
    assert.equal(first.usage.input_tokens, 20_000);

    const third = await post({
      tools,
      messages: [{ role: "user", content: "go" }, ...toolTurn(1), ...toolTurn(2)],
    });
    assert.equal(third.usage.input_tokens, 50_000);

    const summary = await post({
      messages: [
        { role: "user", content: "go" },
        ...toolTurn(1),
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
    });
    assert.equal(summary.stop_reason, "end_turn");
    assert.match(summary.content[0].text, /<summary>/);
  });
});

// Agents other than Claude Code: a shorter history is a compaction too, and
// a summary followed by the agent's retry of its pending turn counts once.
test("an agent that compacts with no summary request of ours still passes", () => {
  const counted = (n, tokens) => row("main", tokens, { toolResults: n });
  const rows = [
    counted(0, 20_000),
    counted(1, 35_000),
    counted(2, 50_000),
    counted(1, 35_000),
    counted(2, 50_000),
  ];
  const report = auditLongSession(rows, { ceiling: 200_000 });
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.equal(report.compactions, 1);
  assert.equal(
    report.checks.some((check) => check.id === "skills"),
    false,
  );
});

test("a summary, the retried turn, then the shorter history count as one compaction", () => {
  const counted = (n, tokens, kind = "main") => row(kind, tokens, { toolResults: n });
  const rows = [
    counted(0, 20_000),
    counted(9, 155_000),
    counted(0, 1000, "compaction"),
    counted(10, 170_000),
    counted(2, 50_000),
  ];
  const report = auditLongSession(rows, { ceiling: 200_000 });
  assert.equal(report.compactions, 1);
  assert.equal(report.ok, true, JSON.stringify(report.checks));
});
