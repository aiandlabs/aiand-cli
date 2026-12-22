// Harness A, agent-loop mode: let the model run a real multi-turn session on
// the Responses wire, as Codex does, from a long public transcript. Each
// step's tool calls are answered read-only from this repository, and every
// step's reasoning is scored with the long-context loop rule. A single
// request never reaches the long final answer where the reported loop
// happened; a session that investigates and then answers does.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { loopVerdict } from "./lib.mjs";

const MAX_TOOL_OUTPUT = 30_000;
const READ_DEFAULT_LIMIT = 400;
const ALLOWED_COMMANDS = new Set(["git", "ls", "cat", "head", "tail", "wc", "grep", "sed", "find"]);
const GIT_READ_ONLY = new Set(["show", "log", "diff", "status", "grep", "ls-files", "blame"]);
const SAFE_FLAGS = {
  git: /^-(n|-stat|-name-only|-name-status|-oneline|-short|-unified=\d+|-format=[\w%:-]+|\d+|[pnLSU])$/,
  ls: /^-[alh1RFtSr]+$/,
  cat: /^-[nbs]+$/,
  head: /^-(n|\d+)$/,
  tail: /^-(n|\d+)$/,
  wc: /^-[lwcLm]+$/,
  grep: /^-[nIirElHhcwFe]+$/,
  sed: /^-n$/,
  find: /^-(name|iname|type|maxdepth|mindepth|path)$/,
};
const SED_PRINT_SCRIPT = /^\d+(,\d+)?p$/;
const SHELL_SYNTAX = /[|;&><`$\\(){}*?!~]/;

const clip = (text) =>
  text.length > MAX_TOOL_OUTPUT
    ? `${text.slice(0, MAX_TOOL_OUTPUT)}\n[output truncated at ${MAX_TOOL_OUTPUT} characters]`
    : text;

/**
 * Tool results from the repository at `root`, read-only. Paths must stay
 * inside it; Bash runs only simple read-only commands, without a shell;
 * Edit is refused; Skill reports success without doing anything.
 */
export function createRepoTools(root) {
  const realRoot = realpathSync(root);
  const inside = (path) => {
    const full = resolve(realRoot, path ?? ".");
    const rel = relative(realRoot, full);
    if (rel.startsWith("..") || isAbsolute(rel)) return null;
    return full;
  };
  const run = (command, args) => {
    try {
      return clip(
        execFileSync(command, args, {
          cwd: realRoot,
          encoding: "utf8",
          timeout: 10_000,
          stdio: ["ignore", "pipe", "pipe"],
          maxBuffer: 4 * 1024 * 1024,
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
        }),
      );
    } catch (error) {
      return clip(`${error.stdout ?? ""}${error.stderr ?? ""}`.trim() || `exit ${error.status}`);
    }
  };
  return function executeTool(name, input = {}) {
    if (name === "Read") {
      const path = inside(input.file_path);
      if (!path || !existsSync(path)) return `Error: file not found: ${input.file_path}`;
      let lines;
      try {
        lines = readFileSync(path, "utf8").split("\n");
      } catch (error) {
        return `Error: cannot read ${input.file_path}: ${error.code ?? error.message}`;
      }
      const from = Math.max(1, Number(input.offset) || 1);
      const limit = Math.max(1, Math.min(Number(input.limit) || READ_DEFAULT_LIMIT, 2000));
      return clip(
        lines
          .slice(from - 1, from - 1 + limit)
          .map((line, i) => `${String(from + i).padStart(6)}\t${line}`)
          .join("\n"),
      );
    }
    if (name === "Grep") {
      const path = inside(input.path ?? ".");
      if (!path) return "Error: path outside the repository";
      return run("git", [
        "grep",
        "-n",
        "-I",
        "-E",
        "-e",
        String(input.pattern ?? ""),
        "--",
        relative(realRoot, path) || ".",
      ]);
    }
    if (name === "Bash") {
      const command = String(input.command ?? "").trim();
      if (SHELL_SYNTAX.test(command)) {
        return "Error: only simple read-only commands run here (no pipes, redirects, globs or substitution).";
      }
      const [program, ...args] = command.split(/\s+/);
      if (!ALLOWED_COMMANDS.has(program))
        return `Error: ${program} is not available in this review session.`;
      if (program === "git" && !GIT_READ_ONLY.has(args[0]))
        return `Error: git ${args[0]} is not available.`;
      const flagPattern = SAFE_FLAGS[program];
      const optionArgs = program === "git" ? args.slice(1) : args;
      for (const arg of optionArgs) {
        if (program !== "find" && program !== "sed" && arg === "--") break;
        if (arg.startsWith("-") && !flagPattern.test(arg))
          return `Error: that ${program} option is not available.`;
      }
      if (program === "sed") {
        if (!args.includes("-n")) return "Error: only sed -n is available.";
        const positionals = args.filter((a) => !a.startsWith("-"));
        if (positionals.length < 2 || !SED_PRINT_SCRIPT.test(positionals[0]))
          return "Error: only sed -n N,Mp is available.";
      }
      for (const arg of args) {
        if (!arg.startsWith("-") && /[/.]/.test(arg) && !inside(arg))
          return "Error: path outside the repository";
      }
      return run(program, args);
    }
    if (name === "Edit") return "Error: edits are disabled in this review session.";
    if (name === "Skill") {
      return `Skill ${input.skill ?? "(unnamed)"} ran: done, nothing further to report.`;
    }
    return `Error: unknown tool ${name}`;
  };
}

/**
 * Run one session from `body` (a Responses request), appending the model's
 * reasoning, text, tool calls and their results after each step, until it
 * answers without a tool call, its input passes `stopAt` tokens, or it has
 * taken `maxSteps` steps. `send(body)` returns {state, error, wallMs}.
 */
const ANSWER_NOW =
  "That's enough investigation. Write the full review now: every real bug you found, with file and line, and which ones you are unsure about.";

export async function runAgentLoop({
  body,
  send,
  executeTool,
  maxSteps = 40,
  stopAt = 300_000,
  answerAfter = 0,
  onStep,
}) {
  const input = [...body.input];
  // The task is the last item; the session's own turns go after it.
  const steps = [];
  let ended = "max-steps";
  for (let step = 1; step <= maxSteps; step += 1) {
    // After `answerAfter` steps the user asks for the answer, as a person
    // waiting on a review does; three steps later tools are switched off.
    if (answerAfter > 0 && step === answerAfter + 1) {
      input.push({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: ANSWER_NOW }],
      });
    }
    const forced = answerAfter > 0 && step > answerAfter + 3;
    const outcome = await send({ ...body, input, ...(forced ? { tool_choice: "none" } : {}) });
    const state = outcome.state;
    if (!state) {
      steps.push({
        step,
        error: outcome.error ?? "no response",
        httpStatus: outcome.httpStatus ?? null,
      });
      ended = "error";
      break;
    }
    const loop = loopVerdict(state.reasoning);
    const record = {
      step,
      inputTokens: state.usage?.input_tokens ?? null,
      cachedTokens: state.usage?.cache_read_input_tokens ?? null,
      outputTokens: state.usage?.output_tokens ?? null,
      stopReason: state.stopReason,
      reasoningChars: state.reasoning.length,
      textChars: state.text.length,
      tools: state.toolCalls.map((call) => call.name),
      wallMs: outcome.wallMs ?? null,
      afterAsk: answerAfter > 0 && step > answerAfter,
      ...loop,
      reasoningTail: state.reasoning.slice(-300),
    };
    steps.push(record);
    onStep?.(record);
    if (loop.looping) {
      ended = "loop";
      break;
    }
    if (state.reasoning) {
      input.push({
        type: "reasoning",
        id: `rs_loop_${step}`,
        summary: [],
        content: [{ type: "reasoning_text", text: state.reasoning }],
      });
    }
    if (state.text) {
      input.push({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: state.text }],
      });
    }
    if (state.toolCalls.length === 0 && state.stopReason === "max_output_tokens") {
      ended = "truncated";
      break;
    }
    if (state.toolCalls.length === 0) {
      ended = "answered";
      break;
    }
    for (const [i, call] of state.toolCalls.entries()) {
      const callId = `call_loop_${step}_${i}`;
      const args = call.input && !call.input._raw ? call.input : {};
      input.push({
        type: "function_call",
        call_id: callId,
        name: call.name,
        arguments: JSON.stringify(args),
      });
      input.push({
        type: "function_call_output",
        call_id: callId,
        output: executeTool(call.name, args),
      });
    }
    if ((record.inputTokens ?? 0) >= stopAt) {
      ended = "stop-at";
      break;
    }
  }
  const scored = steps.filter((s) => !s.error);
  const firstLoop = scored.find((s) => s.looping);
  return {
    ended,
    steps,
    looped: firstLoop !== undefined,
    firstLoopAt: firstLoop?.inputTokens ?? null,
    peakInput: scored.reduce((max, s) => Math.max(max, s.inputTokens ?? 0), 0),
    finalAnswerChars: ended === "answered" ? (scored.at(-1)?.textChars ?? 0) : 0,
  };
}
