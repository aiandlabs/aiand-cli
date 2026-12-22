#!/usr/bin/env node
// Harness A: probe Ergo's long-context behaviour with a
// coding-agent-shaped request built from public material only (see
// scripts/ergo-context-probe/lib.mjs). Dry run by default: it builds every
// request, prints sizes and the spend bound, and sends nothing.
//
//   node scripts/ergo-context-probe.mjs                      # dry run
//   AIAND_TEST_ALLOW_NETWORK=1 AIAND_API_KEY=... \
//     node scripts/ergo-context-probe.mjs --live [--wires messages,responses,chat]
//
// Live runs against a non-loopback gateway need both --live and
// AIAND_TEST_ALLOW_NETWORK=1 (the opt-in test/e2e-live.test.mjs uses). The
// key is read from AIAND_API_KEY and never printed. Never run in CI.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRepoTools, runAgentLoop } from "./ergo-context-probe/agent-loop.mjs";
import {
  bodyFor,
  buildProbe,
  buildTurns,
  costUsd,
  createStreamReader,
  DEFAULT_CHARS_PER_TOKEN,
  DEFAULT_MAX_TOKENS,
  DEFAULT_RUNS,
  DEFAULT_SIZES,
  ERGO_PRICES,
  estimateChars,
  estimateSweepCost,
  HARD_MAX_TOKENS,
  harvestBody,
  REVIEW_COMMIT,
  reviewTask,
  scoreRun,
  summaryTable,
  WIRE_PATHS,
  WIRES,
} from "./ergo-context-probe/lib.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const REQUEST_TIMEOUT_MS = 10 * 60_000;
// Enough transcript for the largest sweep size (~300K tokens) with room to spare.
const HARVEST_TRANSCRIPT_CHARS = 1_200_000;

function parseArgs(argv) {
  const options = {
    live: false,
    sizes: DEFAULT_SIZES,
    runs: DEFAULT_RUNS,
    wires: ["messages"],
    maxTokens: DEFAULT_MAX_TOKENS,
    model: "amazon-fmr/ergo",
    baseUrl: process.env.AIAND_BASE_URL || "https://api.aiand.com",
    out: join(tmpdir(), `ergo-context-probe-${new Date().toISOString().replace(/[:.]/g, "-")}`),
    maxUsd: 10,
    charsPerToken: DEFAULT_CHARS_PER_TOKEN,
    thinking: true,
    task: "review",
    calibrate: true,
    carryReasoning: null,
    harvestReasoning: null,
    harvestTurns: 160,
    finalAnswer: false,
    agentLoop: false,
    maxSteps: 40,
    stopAt: 300_000,
    answerAfter: 0,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === "--live") options.live = true;
    else if (arg === "--dry-run") options.live = false;
    else if (arg === "--sizes") options.sizes = value().split(",").map(sizeToTokens);
    else if (arg === "--runs") options.runs = positive(value(), arg);
    else if (arg === "--wires") options.wires = value().split(",");
    else if (arg === "--max-tokens") options.maxTokens = positive(value(), arg);
    else if (arg === "--model") options.model = value();
    else if (arg === "--base-url") options.baseUrl = value().replace(/\/+$/, "");
    else if (arg === "--out") options.out = value();
    else if (arg === "--max-usd") options.maxUsd = positiveNumber(value(), arg);
    else if (arg === "--chars-per-token") options.charsPerToken = positiveNumber(value(), arg);
    else if (arg === "--no-thinking") options.thinking = false;
    else if (arg === "--task") options.task = value();
    else if (arg === "--no-calibrate") options.calibrate = false;
    else if (arg === "--carry-reasoning") options.carryReasoning = value();
    else if (arg === "--final-answer") options.finalAnswer = true;
    else if (arg === "--agent-loop") options.agentLoop = true;
    else if (arg === "--max-steps") options.maxSteps = positive(value(), arg);
    else if (arg === "--stop-at") options.stopAt = sizeToTokens(value());
    else if (arg === "--answer-after") options.answerAfter = positive(value(), arg);
    else if (arg === "--harvest-reasoning") options.harvestReasoning = value();
    else if (arg === "--harvest-turns") options.harvestTurns = positive(value(), arg);
    else if (arg === "-h" || arg === "--help") {
      process.stdout.write(
        "usage: ergo-context-probe.mjs [--live] [--sizes 150k,190k,...] [--runs 3] [--wires messages,responses,chat]\n" +
          "  [--max-tokens 8000] [--model amazon-fmr/ergo] [--base-url URL] [--out DIR] [--max-usd 10]\n" +
          "  [--chars-per-token 3.3] [--no-calibrate] [--no-thinking] [--task review|skill]\n" +
          "  [--carry-reasoning FILE] [--harvest-reasoning FILE [--harvest-turns 160]] [--final-answer]\n" +
          "  [--agent-loop [--max-steps 40] [--stop-at 300k] [--answer-after N]]\n",
      );
      process.exit(0);
    } else throw new Error(`unknown option ${arg}`);
  }
  if (!["review", "skill"].includes(options.task)) throw new Error("--task is review or skill");
  for (const wire of options.wires) {
    if (!WIRES.includes(wire)) throw new Error(`unknown wire ${wire}; use ${WIRES.join(", ")}`);
  }
  if (options.maxTokens > HARD_MAX_TOKENS) {
    throw new Error(`--max-tokens is capped at ${HARD_MAX_TOKENS} so a looping run stays cheap`);
  }
  return options;
}

function sizeToTokens(text) {
  const match = /^(\d+(?:\.\d+)?)([kKmM]?)$/.exec(text.trim());
  if (!match) throw new Error(`bad size ${text}`);
  const scale = { "": 1, k: 1000, K: 1000, m: 1e6, M: 1e6 }[match[2]];
  return Math.round(Number(match[1]) * scale);
}

function positive(text, name) {
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

function positiveNumber(text, name) {
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
}

const isLoopback = (url) => {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
};

/** Tracked text files under src, test, scripts and docs: the public material. */
function sourceFiles() {
  return execFileSync("git", ["ls-files", "src", "test", "scripts", "docs"], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .split("\n")
    .filter((f) => /\.(ts|mjs|js|md|json|sh|ps1|yml)$/.test(f))
    .sort();
}

const cache = new Map();
const readFile = (file) => {
  if (!cache.has(file)) {
    try {
      cache.set(file, readFileSync(join(ROOT, file), "utf8"));
    } catch {
      cache.set(file, "");
    }
  }
  return cache.get(file);
};

async function send({ baseUrl, wire, body, apiKey }) {
  const started = Date.now();
  const reader = createStreamReader(wire);
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${apiKey}`,
    ...(wire === "messages" ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" } : {}),
  };
  const response = await fetch(`${baseUrl}${WIRE_PATHS[wire]}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const text = (await response.text()).slice(0, 600);
    return { httpStatus: response.status, error: text, wallMs: Date.now() - started, state: null };
  }
  const decoder = new TextDecoder();
  for await (const chunk of response.body) reader.push(decoder.decode(chunk, { stream: true }));
  const state = reader.finish();
  const wallMs = Date.now() - started;
  return {
    httpStatus: response.status,
    state,
    wallMs,
    ttftMs: state.firstDeltaAt === null ? null : state.firstDeltaAt - started,
  };
}

/**
 * Ask Ergo, one small request per transcript turn, for the reasoning it
 * writes before that turn's tool call, and save them in order. The turns are
 * the probe's own, so a carried history matches the transcript it rides on.
 */
async function harvest(options, files) {
  if (!isLoopback(options.baseUrl) && process.env.AIAND_TEST_ALLOW_NETWORK !== "1") {
    throw new Error("a harvest against a real gateway needs AIAND_TEST_ALLOW_NETWORK=1");
  }
  const apiKey = process.env.AIAND_API_KEY;
  if (!apiKey) throw new Error("set AIAND_API_KEY to harvest");
  const turns = buildTurns(files, readFile, HARVEST_TRANSCRIPT_CHARS).slice(
    0,
    options.harvestTurns,
  );
  // Each request: ~2K input tokens, at most 2K output.
  const boundUsd = (turns.length * (2000 * ERGO_PRICES.input + 2000 * ERGO_PRICES.output)) / 1e6;
  console.log(`Harvesting reasoning for ${turns.length} turns, at most $${boundUsd.toFixed(2)}`);
  if (boundUsd > options.maxUsd) throw new Error(`over --max-usd ${options.maxUsd}`);
  const texts = new Array(turns.length).fill("");
  let spent = 0;
  let next = 0;
  const worker = async () => {
    while (next < turns.length) {
      const i = next++;
      const body = harvestBody(turns[i - 1], turns[i], { model: options.model });
      try {
        const outcome = await send({ baseUrl: options.baseUrl, wire: "responses", body, apiKey });
        texts[i] = outcome.state?.reasoning?.trim() ?? "";
        spent += outcome.state?.usage ? costUsd(outcome.state.usage) : 0;
      } catch (error) {
        console.log(`  turn ${i + 1}: ${error?.message ?? error}`);
      }
      if ((i + 1) % 20 === 0)
        console.log(`  ${i + 1}/${turns.length}, $${spent.toFixed(3)} so far`);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  writeFileSync(options.harvestReasoning, `${JSON.stringify(texts, null, 2)}\n`);
  const kept = texts.filter(Boolean);
  console.log(
    `Saved ${kept.length}/${turns.length} reasoning blocks (${kept.reduce((n, t) => n + t.length, 0).toLocaleString("en-US")} chars) to ${options.harvestReasoning}; spent ≈ $${spent.toFixed(2)}`,
  );
}

/** Per step: a mostly cached long prompt plus up to max_tokens of output. */
const AGENT_STEP_BOUND_USD = (300_000 * ERGO_PRICES.cachedInput + 20_000 * ERGO_PRICES.input) / 1e6;

/**
 * One real session per run on the Responses wire, from a transcript of each
 * size: the model investigates this repository read-only, then answers.
 */
async function agentLoops(options, files, finalTask, reasoningFor, apiKey) {
  const bound =
    options.sizes.length *
    options.runs *
    options.maxSteps *
    (AGENT_STEP_BOUND_USD + (options.maxTokens * ERGO_PRICES.output) / 1e6);
  console.log(
    `Agent loop: at most $${bound.toFixed(2)} (guard $${options.maxUsd}, checked before every step)`,
  );
  const executeTool = createRepoTools(ROOT);
  let spent = 0;
  const sessions = [];
  for (const startTokens of options.sizes) {
    const probe = buildProbe({
      files,
      readFile,
      targetTokens: startTokens,
      charsPerToken: options.charsPerToken,
      finalTask,
      reasoningFor,
    });
    const body = bodyFor("responses", probe, {
      model: options.model,
      maxTokens: options.maxTokens,
    });
    for (let run = 1; run <= options.runs; run += 1) {
      console.log(`\n# start ${startTokens / 1000}K, run ${run}`);
      const session = await runAgentLoop({
        body,
        executeTool,
        maxSteps: options.maxSteps,
        stopAt: options.stopAt,
        answerAfter: options.answerAfter,
        send: async (request) => {
          if (spent >= options.maxUsd)
            return { error: `spend guard reached ($${spent.toFixed(2)})` };
          let outcome;
          try {
            outcome = await send({
              baseUrl: options.baseUrl,
              wire: "responses",
              body: request,
              apiKey,
            });
          } catch (error) {
            return { error: String(error?.message ?? error) };
          }
          spent += outcome.state?.usage ? costUsd(outcome.state.usage) : 0;
          return outcome;
        },
        onStep: (s) =>
          console.log(
            `  step ${s.step}: in ${s.inputTokens} out ${s.outputTokens} ${s.looping ? "LOOP" : "clean"} ${s.paras} paras ${s.uniquePct}% unique ${s.noParas} No. tools ${s.tools.join(",") || "-"} text ${s.textChars} ($${spent.toFixed(2)})`,
          ),
      });
      sessions.push({ startTokens, run, ...session });
      console.log(
        `  ended: ${session.ended}, peak ${session.peakInput}, ${session.looped ? `LOOPED at ${session.firstLoopAt}` : "no loop"}, final answer ${session.finalAnswerChars} chars`,
      );
      writeFileSync(
        join(options.out, "agent-loop.json"),
        `${JSON.stringify({ options, spent, sessions }, null, 2)}\n`,
      );
    }
  }
  console.log(
    `\nTotal spend ≈ $${spent.toFixed(2)}. Report: ${join(options.out, "agent-loop.json")}`,
  );
}

function loadReviewDiff() {
  for (const rev of [REVIEW_COMMIT, "HEAD"]) {
    try {
      const diff = execFileSync("git", ["show", "--format=", rev, "--", "src"], {
        cwd: ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (diff) return diff;
    } catch {
      // Shallow CI clones may omit REVIEW_COMMIT; fall back to HEAD or a static diff.
    }
  }
  return "diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-export const ok = false;\n+export const ok = true;";
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const files = sourceFiles();
  // The review task hands over a real public diff of this repository's src.
  const finalTask = options.task === "review" ? reviewTask(loadReviewDiff()) : undefined;
  // Reasoning harvested from Ergo for each transcript turn, carried back in
  // the history as Codex does (one string per turn, in transcript order).
  const carried = options.carryReasoning
    ? JSON.parse(readFileSync(options.carryReasoning, "utf8"))
    : null;
  if (carried !== null && !Array.isArray(carried)) {
    throw new Error("--carry-reasoning wants a JSON array of reasoning strings");
  }
  const reasoningFor = carried ? (index) => carried[index] : undefined;
  if (options.harvestReasoning) {
    if (!options.live) throw new Error("--harvest-reasoning sends requests; add --live");
    return harvest(options, files);
  }
  const estimate = estimateSweepCost({
    sizes: options.sizes,
    runs: options.runs,
    wires: options.wires,
    maxTokens: options.maxTokens,
  });
  console.log(
    `Ergo context probe: ${options.wires.join(", ")} × ${options.sizes.map((s) => `${s / 1000}K`).join(", ")} × ${options.runs} runs, max_tokens ${options.maxTokens}`,
  );
  console.log(
    `  ${estimate.perWire.requests * options.wires.length} requests, ${(estimate.perWire.inputTokens * options.wires.length).toLocaleString("en-US")} input tokens, at most ${(estimate.perWire.outputTokensMax * options.wires.length).toLocaleString("en-US")} output tokens`,
  );
  console.log(
    `  spend at list price ($${ERGO_PRICES.input}/M in, $${ERGO_PRICES.cachedInput}/M cached, $${ERGO_PRICES.output}/M out): $${estimate.cachedUsd.toFixed(2)} with prompt caching, $${estimate.worstUsd.toFixed(2)} at most`,
  );

  mkdirSync(options.out, { recursive: true });
  const planned = options.sizes.map((targetTokens) => {
    const probe = buildProbe({
      files,
      readFile,
      targetTokens,
      charsPerToken: options.charsPerToken,
      finalTask,
      reasoningFor,
    });
    return { targetTokens, turns: probe.turns.length, estChars: estimateChars(probe) };
  });
  for (const p of planned) {
    console.log(
      `  ${p.targetTokens / 1000}K: ${p.turns} tool turns, ~${p.estChars.toLocaleString("en-US")} chars (~${Math.round(p.estChars / options.charsPerToken).toLocaleString("en-US")} tokens at ${options.charsPerToken} chars/token)`,
    );
  }

  if (!options.live) {
    const sample = buildProbe({
      files,
      readFile,
      targetTokens: options.sizes[0],
      charsPerToken: options.charsPerToken,
      finalTask,
      reasoningFor,
    });
    for (const wire of options.wires) {
      writeFileSync(
        join(options.out, `sample-${wire}-${options.sizes[0]}.json`),
        JSON.stringify(
          bodyFor(wire, sample, {
            model: options.model,
            maxTokens: options.maxTokens,
            thinking: options.thinking,
            finalAnswer: options.finalAnswer,
          }),
        ),
      );
    }
    writeFileSync(
      join(options.out, "plan.json"),
      `${JSON.stringify({ options, estimate, planned }, null, 2)}\n`,
    );
    console.log(`\nDry run: nothing sent. Sample bodies and plan in ${options.out}`);
    return;
  }

  if (!isLoopback(options.baseUrl) && process.env.AIAND_TEST_ALLOW_NETWORK !== "1") {
    throw new Error(
      "live runs against a real gateway need AIAND_TEST_ALLOW_NETWORK=1 as well as --live",
    );
  }
  const apiKey = process.env.AIAND_API_KEY;
  if (!apiKey) throw new Error("set AIAND_API_KEY for a live run");
  if (estimate.worstUsd > options.maxUsd) {
    throw new Error(
      `the sweep could spend up to $${estimate.worstUsd.toFixed(2)}, over --max-usd ${options.maxUsd}; raise it to run`,
    );
  }

  if (options.agentLoop) return agentLoops(options, files, finalTask, reasoningFor, apiKey);
  const results = [];
  const calibration = {};
  for (const wire of options.wires) {
    let charsPerToken = options.charsPerToken;
    for (const targetTokens of options.sizes) {
      const probe = buildProbe({
        files,
        readFile,
        targetTokens,
        charsPerToken,
        finalTask,
        reasoningFor,
      });
      const body = bodyFor(wire, probe, {
        model: options.model,
        maxTokens: options.maxTokens,
        thinking: options.thinking,
        finalAnswer: options.finalAnswer,
      });
      for (let run = 1; run <= options.runs; run += 1) {
        let outcome;
        try {
          outcome = await send({ baseUrl: options.baseUrl, wire, body, apiKey });
        } catch (error) {
          outcome = { error: String(error?.message ?? error), state: null, wallMs: null };
        }
        const scored = scoreRun({ wire, targetTokens, run, ...outcome });
        results.push(scored);
        console.log(
          `${wire} ${targetTokens / 1000}K #${run}: ${scored.error ? `ERROR ${scored.httpStatus ?? ""} ${scored.error.slice(0, 120)}` : `in ${scored.inputTokens} out ${scored.outputTokens} ${scored.looping ? "LOOP" : "clean"} ${scored.uniquePct}% unique, ${scored.noParas} No., skill ${scored.skill?.skill ?? "none"}, ${(scored.wallMs / 1000).toFixed(1)}s $${scored.costUsd.toFixed(3)}`}`,
        );
        writeFileSync(
          join(options.out, "results.jsonl"),
          `${results.map((r) => JSON.stringify(r)).join("\n")}\n`,
        );
        // The first real count sizes the rest of the sweep for this wire.
        if (options.calibrate && calibration[wire] === undefined && scored.inputTokens > 0) {
          charsPerToken = estimateChars(probe) / scored.inputTokens;
          calibration[wire] = charsPerToken;
          console.log(`  calibrated ${wire}: ${charsPerToken.toFixed(3)} chars/token`);
        }
      }
    }
  }
  const table = summaryTable(results);
  const total = results.reduce((n, r) => n + r.costUsd, 0);
  writeFileSync(
    join(options.out, "report.json"),
    `${JSON.stringify({ options: { ...options }, calibration, totalUsd: total, results }, null, 2)}\n`,
  );
  writeFileSync(join(options.out, "table.md"), `${table}\n`);
  console.log(`\n${table}\n\nTotal spend ≈ $${total.toFixed(2)}. Report: ${options.out}`);
}

main().catch((error) => {
  console.error(`ergo-context-probe: ${error?.message ?? error}`);
  process.exit(1);
});
