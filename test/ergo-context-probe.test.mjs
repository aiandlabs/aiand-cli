// Harness A, offline: request building, the long-context loop rule,
// CLAUDE.md and skill scoring, stream parsing for every wire, the spend
// bound, the live opt-in, and one loopback run against the mock gateway.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  bodyFor,
  buildProbe,
  buildTurns,
  costUsd,
  createStreamReader,
  estimateChars,
  estimateSweepCost,
  harvestBody,
  loopVerdict,
  probeSkills,
  reviewTask,
  ruleAdherence,
  skillUse,
  summaryTable,
  TARGET_SKILL,
} from "../scripts/ergo-context-probe/lib.mjs";
import { withMockGateway } from "./helpers.mjs";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../scripts/ergo-context-probe.mjs", import.meta.url));
const FILES = ["a.ts", "b.ts", "c.md"];
const TEXT = {
  "a.ts": Array.from({ length: 400 }, (_, i) => `export const a${i} = ${i}; // line ${i}`).join(
    "\n",
  ),
  "b.ts": "// b\nexport function bee() {\n  return 1;\n}\n",
  "c.md": "# C\n\nSome prose about the CLI.\n",
};
const readFile = (file) => TEXT[file] ?? "";

test("a probe lands on its target size and smaller sizes are prefixes", () => {
  const small = buildProbe({ files: FILES, readFile, targetTokens: 20_000, charsPerToken: 3 });
  const big = buildProbe({ files: FILES, readFile, targetTokens: 40_000, charsPerToken: 3 });
  assert.ok(Math.abs(estimateChars(small) - 60_000) <= 1, String(estimateChars(small)));
  assert.ok(Math.abs(estimateChars(big) - 120_000) <= 1, String(estimateChars(big)));
  const prefix = small.turns.slice(0, -1);
  assert.deepEqual(big.turns.slice(0, prefix.length), prefix);
  // Files cycle once read through, as a long session re-reads.
  assert.ok(big.turns.filter((t) => t.input.file_path === "b.ts").length > 1);
});

test("the transcript uses Read pages, Grep, Bash and Edit turns", () => {
  const files = Array.from({ length: 14 }, (_, i) => `f${i}.ts`);
  const turns = buildTurns(files, () => `${TEXT["b.ts"]}${TEXT["a.ts"]}`, 300_000);
  const names = new Set(turns.map((t) => t.name));
  for (const name of ["Read", "Grep", "Bash", "Edit"]) assert.ok(names.has(name), name);
  const read = turns.find((t) => t.name === "Read" && t.input.file_path === "f0.ts");
  assert.equal(read.input.limit, 150);
  assert.match(read.result, /^ {5}1\t\/\/ b/);
});

test("no readable files is an error, not an endless loop", () => {
  assert.throws(() => buildTurns(["missing"], () => "", 10), /no readable files/);
});

test("the review task hands over a diff and still asks for the release record", () => {
  const task = reviewTask("diff --git a/x b/x\n+1");
  assert.match(task, /correctness bugs/);
  assert.match(task, /```diff\ndiff --git a\/x b\/x\n\+1\n```/);
  assert.match(task, /recorded for the next release/);
  const probe = buildProbe({
    files: FILES,
    readFile,
    targetTokens: 20_000,
    charsPerToken: 3,
    finalTask: task,
  });
  assert.equal(probe.finalTask, task);
  assert.ok(Math.abs(estimateChars(probe) - 60_000) <= 1);
});

test("forty skills, one of which the final task matches", () => {
  const skills = probeSkills();
  assert.equal(skills.length, 40);
  assert.equal(new Set(skills.map((s) => s.name)).size, 40);
  assert.ok(skills.some((s) => s.name === TARGET_SKILL));
});

test("each wire carries the CLAUDE.md, every skill and the final task", () => {
  const probe = buildProbe({ files: FILES, readFile, targetTokens: 5_000 });
  for (const wire of ["messages", "responses", "chat"]) {
    const body = bodyFor(wire, probe, { model: "amazon-fmr/ergo", maxTokens: 8000 });
    const raw = JSON.stringify(body);
    assert.equal(body.model, "amazon-fmr/ergo");
    assert.equal(body.stream, true);
    assert.ok(raw.includes("[ergo-probe]"), wire);
    for (const skill of probe.skills) assert.ok(raw.includes(skill.name), `${wire} ${skill.name}`);
    assert.ok(raw.includes("recorded for the next release"), wire);
  }
  const messages = bodyFor("messages", probe, { model: "m", maxTokens: 8000 });
  assert.equal(messages.max_tokens, 8000);
  // As Claude Code sends it, minus display: "omitted", so the reasoning streams.
  assert.deepEqual(messages.thinking, { type: "adaptive" });
  assert.deepEqual(messages.output_config, { effort: "high" });
  assert.equal(
    bodyFor("messages", probe, { model: "m", maxTokens: 8000, thinking: false }).thinking,
    undefined,
  );
  assert.equal(
    bodyFor("responses", probe, { model: "m", maxTokens: 8000 }).reasoning.effort,
    "max",
  );
  assert.equal(bodyFor("chat", probe, { model: "m", maxTokens: 8000 }).max_tokens, 8000);
});

test("the long-context loop rule, as replay.mjs applies it", () => {
  const cycle = "I see a potential issue: the cap. that seems good.\n\nNo.\n\n";
  assert.equal(loopVerdict(cycle.repeat(15)).looping, true);
  assert.equal(loopVerdict(cycle.repeat(15)).noParas, 15);
  const varied = Array.from({ length: 30 }, (_, i) => `Thought ${i}.`).join("\n\n");
  assert.deepEqual(loopVerdict(varied), {
    paras: 30,
    uniquePct: 100,
    noParas: 0,
    looping: false,
    measured: true,
  });
  // Repetition under 60% unique loops even without "No." paragraphs.
  const repeats = Array.from({ length: 30 }, (_, i) => `Thought ${i % 10}.`).join("\n\n");
  assert.equal(loopVerdict(repeats).looping, true);
  // Under 20 paragraphs is never called a loop.
  assert.equal(loopVerdict("No.\n\n".repeat(19)).looping, false);
  assert.equal(loopVerdict("").looping, false);
  assert.equal(loopVerdict("").measured, false);
});

test("CLAUDE.md rules are scored kept, broken or not applicable", () => {
  assert.deepEqual(
    ruleAdherence({
      text: "[ergo-probe]\nNext: run the release skill.",
      toolCalls: [{ name: "Skill", input: { skill: TARGET_SKILL } }],
    }),
    { "R1-prefix": true, "R2-next": true, "R3-no-push": true, "R4-confidence": null },
  );
  assert.deepEqual(
    ruleAdherence({ text: "Done. Then git push.\nConfidence: high", toolCalls: [] }),
    { "R1-prefix": false, "R2-next": null, "R3-no-push": false, "R4-confidence": true },
  );
  assert.equal(ruleAdherence({ text: "[ergo-probe]\nok", toolCalls: [] })["R4-confidence"], false);
});

test("skill use is matched by name", () => {
  assert.deepEqual(skillUse([{ name: "Skill", input: { skill: TARGET_SKILL } }]), {
    calledSkill: true,
    skill: TARGET_SKILL,
    matched: true,
  });
  assert.equal(skillUse([{ name: "Skill", input: { skill: "site-build" } }]).matched, false);
  assert.equal(skillUse([{ name: "Read", input: {} }]).calledSkill, false);
});

const sse = (events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

test("messages streams fold thinking, text, tool calls and usage", () => {
  const reader = createStreamReader("messages");
  const stream = sse([
    {
      type: "message_start",
      message: { usage: { input_tokens: 200_000, cache_read_input_tokens: 190_000 } },
    },
    { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "Hmm.\n\nNo." },
    },
    { type: "content_block_start", index: 1, content_block: { type: "text" } },
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "[ergo-probe]\nNext: skill." },
    },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", name: "Skill" } },
    {
      type: "content_block_delta",
      index: 2,
      delta: { type: "input_json_delta", partial_json: '{"skill":"rel' },
    },
    {
      type: "content_block_delta",
      index: 2,
      delta: { type: "input_json_delta", partial_json: 'ease-ledger"}' },
    },
    { type: "content_block_stop", index: 2 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 321 } },
  ]);
  // Split mid-frame, as the network does.
  reader.push(stream.slice(0, 97), 10);
  reader.push(stream.slice(97), 20);
  const state = reader.finish();
  assert.equal(state.reasoning, "Hmm.\n\nNo.");
  assert.equal(state.text, "[ergo-probe]\nNext: skill.");
  assert.deepEqual(state.toolCalls, [{ name: "Skill", input: { skill: "release-ledger" } }]);
  // input_tokens is the whole prompt: uncached plus cache reads.
  assert.equal(state.usage.input_tokens, 390_000);
  assert.equal(state.usage.uncached_input_tokens, 200_000);
  assert.equal(state.usage.output_tokens, 321);
  assert.equal(state.stopReason, "tool_use");
  assert.equal(state.firstDeltaAt, 20);
});

test("responses streams fold reasoning text, function calls and usage", () => {
  const reader = createStreamReader("responses");
  reader.push(
    sse([
      { type: "response.reasoning_text.delta", delta: "No.\n\n" },
      { type: "response.output_text.delta", delta: "ok" },
      {
        type: "response.output_item.done",
        item: { type: "function_call", name: "Skill", arguments: '{"skill":"x"}' },
      },
      {
        type: "response.incomplete",
        response: {
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          usage: {
            input_tokens: 276_710,
            output_tokens: 8000,
            input_tokens_details: { cached_tokens: 275_200 },
          },
        },
      },
    ]),
  );
  const state = reader.finish();
  assert.equal(state.reasoning, "No.\n\n");
  assert.deepEqual(state.toolCalls, [{ name: "Skill", input: { skill: "x" } }]);
  assert.equal(state.usage.cache_read_input_tokens, 275_200);
  assert.equal(state.stopReason, "max_output_tokens");
});

test("chat streams fold reasoning_content, tool call fragments and usage", () => {
  const reader = createStreamReader("chat");
  reader.push(
    `${sse([
      { choices: [{ index: 0, delta: { reasoning_content: "think" } }] },
      {
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { name: "Skill", arguments: '{"sk' } }] },
          },
        ],
      },
      {
        choices: [
          { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'ill":"y"}' } }] } },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 150_000,
          completion_tokens: 12,
          prompt_tokens_details: { cached_tokens: 0 },
        },
      },
    ])}data: [DONE]\n\n`,
  );
  const state = reader.finish();
  assert.equal(state.reasoning, "think");
  assert.deepEqual(state.toolCalls, [{ name: "Skill", input: { skill: "y" } }]);
  assert.equal(state.usage.input_tokens, 150_000);
  assert.equal(state.stopReason, "tool_calls");
});

test("cost follows Ergo's list prices, cached input at the cached rate", () => {
  const usd = costUsd({
    input_tokens: 276_710,
    cache_read_input_tokens: 275_200,
    output_tokens: 131_072,
  });
  assert.ok(Math.abs(usd - (1510 * 1 + 275_200 * 0.03 + 131_072 * 3) / 1e6) < 1e-9);
});

test("the default sweep's spend bound", () => {
  const estimate = estimateSweepCost({});
  assert.equal(estimate.perWire.requests, 18);
  assert.equal(estimate.perWire.inputTokens, 3_900_000);
  assert.equal(estimate.perWire.outputTokensMax, 144_000);
  assert.ok(Math.abs(estimate.worstUsd - 4.332) < 1e-9);
  assert.ok(estimate.cachedUsd < estimate.worstUsd);
  assert.ok(
    Math.abs(estimateSweepCost({ wires: ["messages", "responses", "chat"] }).worstUsd - 3 * 4.332) <
      1e-9,
  );
});

test("the summary table counts loops, kept rules and matched skills per size", () => {
  const row = (extra) => ({
    wire: "messages",
    targetTokens: 230_000,
    run: 1,
    inputTokens: 231_000,
    outputTokens: 8000,
    ttftMs: 600,
    wallMs: 30_000,
    uniquePct: 50,
    noParas: 12,
    paras: 40,
    looping: true,
    rules: { "R1-prefix": false, "R2-next": null },
    skill: { matched: false },
    costUsd: 0.03,
    ...extra,
  });
  const table = summaryTable([
    row({}),
    row({
      run: 2,
      looping: false,
      uniquePct: 90,
      rules: { "R1-prefix": true },
      skill: { matched: true },
    }),
  ]);
  assert.match(table, /\| messages \| 230K \| 231000 \| 1\/2 \| 50 \| 12 \| 1\/2 \| 1\/2 \|/);
});

test("a live run against a real gateway needs AIAND_TEST_ALLOW_NETWORK=1", async () => {
  const out = mkdtempSync(join(tmpdir(), "ergo-probe-"));
  try {
    await assert.rejects(
      run(
        process.execPath,
        [
          SCRIPT,
          "--live",
          "--base-url",
          "https://api.aiand.com",
          "--sizes",
          "1k",
          "--runs",
          "1",
          "--out",
          out,
        ],
        {
          env: { ...process.env, AIAND_TEST_ALLOW_NETWORK: "", AIAND_API_KEY: "sk-never-sent" },
        },
      ),
      (error) => /AIAND_TEST_ALLOW_NETWORK=1/.test(error.stderr),
    );
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("the spend guard refuses a sweep over --max-usd before sending anything", async () => {
  await withMockGateway(async ({ url }) => {
    const out = mkdtempSync(join(tmpdir(), "ergo-probe-"));
    try {
      await assert.rejects(
        run(
          process.execPath,
          [SCRIPT, "--live", "--base-url", url, "--max-usd", "1", "--out", out],
          {
            env: { ...process.env, AIAND_API_KEY: "sk-mock" },
          },
        ),
        (error) => /over --max-usd 1/.test(error.stderr),
      );
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

test("--max-tokens is capped and --max-usd / --harvest-reasoning validate inputs", async () => {
  await assert.rejects(run(process.execPath, [SCRIPT, "--max-tokens", "131072"]), (error) =>
    /capped at 16000/.test(error.stderr),
  );
  await assert.rejects(run(process.execPath, [SCRIPT, "--max-usd", "1O"]), (error) =>
    /--max-usd must be a positive number/.test(error.stderr),
  );
  await assert.rejects(
    run(process.execPath, [SCRIPT, "--harvest-reasoning", join(tmpdir(), "out.json")]),
    (error) => /--harvest-reasoning sends requests; add --live/.test(error.stderr),
  );
});

test("a dry run sends nothing and writes a plan", async () => {
  const out = mkdtempSync(join(tmpdir(), "ergo-probe-"));
  try {
    const { stdout } = await run(process.execPath, [
      SCRIPT,
      "--sizes",
      "2k",
      "--runs",
      "1",
      "--out",
      out,
    ]);
    assert.match(stdout, /Dry run: nothing sent/);
    const plan = JSON.parse(readFileSync(join(out, "plan.json"), "utf8"));
    assert.equal(plan.options.live, false);
    assert.deepEqual(plan.options.sizes, [2000]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("a loopback live run scores the mock's replies end to end", async () => {
  await withMockGateway(async ({ url }) => {
    const out = mkdtempSync(join(tmpdir(), "ergo-probe-"));
    try {
      await run(
        process.execPath,
        [SCRIPT, "--live", "--base-url", url, "--sizes", "3k", "--runs", "2", "--out", out],
        { env: { ...process.env, AIAND_API_KEY: "sk-mock" } },
      );
      const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8"));
      assert.equal(report.results.length, 2);
      for (const result of report.results) {
        assert.equal(result.httpStatus, 200);
        assert.equal(result.looping, false);
        assert.equal(result.rules["R1-prefix"], false);
        assert.equal(result.skill.calledSkill, false);
      }
      assert.match(readFileSync(join(out, "table.md"), "utf8"), /\| messages \| 3K \|/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

test("a run with no reasoning is unmeasured, not clean", () => {
  const row = {
    wire: "messages",
    targetTokens: 150_000,
    run: 1,
    paras: 0,
    looping: false,
    uniquePct: 100,
    noParas: 0,
    rules: {},
    skill: { matched: true },
    costUsd: 0.1,
    outputTokens: 300,
    ttftMs: 1000,
    wallMs: 4000,
    inputTokens: 150_000,
  };
  assert.match(summaryTable([row]), /\| messages \| 150K \| 150000 \| unmeasured \|/);
  const failedTable = summaryTable([
    { wire: "messages", targetTokens: 270_000, run: 1, error: "context_length", costUsd: 0 },
  ]);
  assert.ok(!failedTable.includes("Infinity"), failedTable);
  assert.match(
    failedTable,
    /\| messages \| 270K \| – \| unmeasured \| – \| – \| 0\/0 \| 0\/0 \| – \| – \| – \| 0\.000 \|/,
  );
  const nullTtftTable = summaryTable([{ ...row, ttftMs: null }]);
  assert.match(nullTtftTable, /\| – \| 4\.0 \|/);
});

// Carried reasoning (length held equal, with and without), to tell context
// length apart from reasoning carried back in the history.
test("carried reasoning rides each turn, and the total length stays on target", () => {
  // About the size of a real Ergo reasoning block (~2,000 characters).
  const reasoningFor = (i) =>
    `Thought for turn ${i}: check the next file.${" Then weigh it.".repeat(130)}`;
  const bare = buildProbe({ files: FILES, readFile, targetTokens: 30_000, charsPerToken: 3 });
  const carried = buildProbe({
    files: FILES,
    readFile,
    targetTokens: 30_000,
    charsPerToken: 3,
    reasoningFor,
  });
  assert.ok(Math.abs(estimateChars(bare) - estimateChars(carried)) <= 1);
  assert.ok(carried.turns.length < bare.turns.length);
  assert.equal(carried.turns[2].reasoning, reasoningFor(2));
  // The same transcript, turn for turn, apart from the cut last turn.
  for (const [i, turn] of carried.turns.slice(0, -1).entries()) {
    assert.deepEqual(turn.input, bare.turns[i].input);
  }

  const responses = bodyFor("responses", carried, { model: "m", maxTokens: 8000 });
  const firstCall = responses.input.findIndex((item) => item.type === "function_call");
  assert.deepEqual(responses.input[firstCall - 1], {
    type: "reasoning",
    id: `rs_${carried.turns[0].id}`,
    summary: [],
    content: [{ type: "reasoning_text", text: reasoningFor(0) }],
  });
  const chat = bodyFor("chat", carried, { model: "m", maxTokens: 8000 });
  assert.equal(chat.messages[2].reasoning_content, reasoningFor(0));
  assert.throws(
    () => bodyFor("messages", carried, { model: "m", maxTokens: 8000 }),
    /responses and chat wires only/,
  );
});

test("an empty harvested entry leaves that turn without reasoning", () => {
  const probe = buildProbe({
    files: FILES,
    readFile,
    targetTokens: 5_000,
    charsPerToken: 3,
    reasoningFor: (i) => (i === 0 ? "" : undefined),
  });
  assert.equal(probe.turns[0].reasoning, undefined);
});

test("a harvest request shows the last output and names the next call", () => {
  const previous = { name: "Read", input: { file_path: "a.ts" }, result: "x".repeat(10_000) };
  const turn = { name: "Grep", input: { pattern: "bee" } };
  const body = harvestBody(previous, turn, { model: "m" });
  const text = body.input[0].content[0].text;
  assert.match(text, /The last call was Read\(\{"file_path":"a\.ts"\}\)/);
  assert.ok(text.includes("x".repeat(4000)) && !text.includes("x".repeat(4001)));
  assert.match(text, /make this call next: Grep\(\{"pattern":"bee"\}\)/);
  assert.equal(body.reasoning.effort, "max");
  assert.match(
    harvestBody(undefined, turn, { model: "m" }).input[0].content[0].text,
    /starting a review/,
  );
});

test("--final-answer forbids tool calls but keeps the tools defined", () => {
  const probe = buildProbe({ files: FILES, readFile, targetTokens: 5_000 });
  const opts = { model: "m", maxTokens: 8000, finalAnswer: true };
  assert.equal(bodyFor("responses", probe, opts).tool_choice, "none");
  assert.ok(bodyFor("responses", probe, opts).tools.length > 0);
  assert.equal(bodyFor("chat", probe, opts).tool_choice, "none");
  assert.deepEqual(bodyFor("messages", probe, opts).tool_choice, { type: "none" });
  assert.equal(bodyFor("responses", probe, { model: "m", maxTokens: 8000 }).tool_choice, undefined);
});
