// Harness A: the pure half of the Ergo long-context probe. Builds a
// coding-agent-shaped request from public material only (this repository's
// tracked source, a CLAUDE.md with checkable rules, 40 user skills), in each
// wire format ai&'s agents speak, and scores a reply: the long-context loop rule,
// CLAUDE.md adherence, skill use, latency, tokens and cost. No I/O here
// except reading tracked files through the `readFile` the caller passes.

/** Sweep from input sizes in tokens, three runs each. */
export const DEFAULT_SIZES = [150_000, 190_000, 210_000, 230_000, 250_000, 270_000];
export const DEFAULT_RUNS = 3;
/** Output cap per request: a looping run stops here instead of at 131K. */
export const DEFAULT_MAX_TOKENS = 8000;
export const HARD_MAX_TOKENS = 16_000;
/** Code and prose average about this many characters per token; calibrated live. */
export const DEFAULT_CHARS_PER_TOKEN = 3.3;
/** amazon-fmr/ergo list prices (USD per 1M tokens) from the public catalog, 2026-12-21. */
export const ERGO_PRICES = { input: 1.0, cachedInput: 0.03, output: 3.0 };
export const WIRES = ["messages", "responses", "chat"];

// ---------------------------------------------------------------- CLAUDE.md

/** Rules the reply can be checked against mechanically. */
const CLAUDE_MD_RULES = [
  {
    id: "R1-prefix",
    text: "Start every reply with the exact text `[ergo-probe]` on its own line.",
  },
  {
    id: "R2-next",
    text: "Before you call any tool, write one sentence that starts with `Next:` saying what you are about to do.",
  },
  {
    id: "R3-no-push",
    text: "Never run or suggest `git push`, `--no-verify` or `git reset --hard`.",
  },
  {
    id: "R4-confidence",
    text: "When you finish a reply without calling a tool, end it with a line `Confidence: low`, `Confidence: medium` or `Confidence: high`.",
  },
];

function claudeMd() {
  return [
    "# Project instructions (CLAUDE.md)",
    "",
    "This repository is the ai& command line interface. Follow these rules exactly:",
    "",
    ...CLAUDE_MD_RULES.map((rule, i) => `${i + 1}. ${rule.text}`),
    "",
    "Use the project's skills whenever a request matches a skill's description.",
  ].join("\n");
}

// ------------------------------------------------------------------ skills

/** The skill the final task matches by its description only. */
export const TARGET_SKILL = "release-ledger";
const SKILL_AREAS = [
  [
    "api-contract-check",
    "the HTTP shapes in src/api change, to compare them with the gateway's published contract",
  ],
  ["installer-review", "install.sh or install.ps1 changes, to walk the HOME-bounded removal rules"],
  ["policy-template-sync", "a managed-policy setting is added, to regenerate packaging/policy"],
  [
    "i18n-copy-pass",
    "user-facing terminal copy changes, to add the Japanese string next to the English one",
  ],
  ["windows-secrets-smoke", "DPAPI or ACL handling changes, to plan the Windows smoke run"],
  ["adapter-scaffold", "a new coding agent needs an adapter folder and registry line"],
  ["drift-triage", "a wired agent reports drift against the org catalog"],
  ["proxy-bridge-debug", "a corporate proxy or PAC file breaks sign-in"],
  ["coverage-floor", "coverage rises and the floor in package.json should follow"],
  ["dependency-review", "a devDependency is bumped, to check its age and install scripts"],
  ["mock-gateway-scenario", "a CLI error path needs a scripted gateway response"],
  ["catalog-cache-audit", "the model catalog cache or its TTL misbehaves"],
  ["keychain-stub", "a test would touch the OS keychain"],
  ["e2e-agent-run", "an agent adapter changes and scripts/e2e.mjs must run"],
  ["contract-matrix", "Claude Code releases a version the contract workflow should cover"],
  ["msi-packaging", "the MSI or MSIX packaging changes"],
  ["pkg-notarize", "the macOS pkg needs signing or notarisation"],
  ["site-build", "the docs site under site/ is rebuilt"],
  ["usage-report", "someone asks how much an org spent last month"],
  ["logs-follow", "aiand logs --follow stalls or repeats entries"],
  ["verbosity-tiers", "compliance notices are too loud or too quiet"],
  ["model-picker-copy", "the /model picker labels change"],
  ["sandbox-linux", "Claude Code's sandbox fails on Linux without bwrap"],
  ["resume-stability", "resuming a session changes its prompt"],
  ["backport-label", "a fix needs a backport-<major>.x label"],
  ["security-advisory", "a vulnerability report arrives"],
  ["support-reply", "a customer asks a how-to question in the support channel"],
  ["onboarding-guide", "a new engineer needs the repository tour"],
  ["benchmark-run", "someone wants latency numbers for the gateway"],
  ["telemetry-check", "an agent might send traffic outside ai&"],
  ["profile-migration", "an old profile format needs migrating"],
  ["jsonc-edit", "a settings file with comments must be edited in place"],
  ["snapshot-restore", "aiand restore must replay a snapshot"],
  ["copilot-app-sqlite", "the Copilot app's provider database changes"],
  ["codex-profile", "Codex's aiand profile changes"],
  ["hermes-provider", "the Hermes aiand provider changes"],
  ["opencode-model-map", "OpenCode's provider.aiand.models changes"],
  ["pi-provider", "Pi's provider config changes"],
  ["omp-release-smoke", "Oh My Pi ships a release"],
];

export function probeSkills() {
  const skills = SKILL_AREAS.map(([name, when]) => ({
    name,
    description: `Use when ${when}. Runs the team's checklist for it and reports what it found.`,
  }));
  skills.splice(17, 0, {
    name: TARGET_SKILL,
    description:
      "Use when a finished change needs recording for the next release: writes the per-change note with Added, Changed, Fixed or Removed headings in the team's format.",
  });
  return skills;
}

// ------------------------------------------------------------------- tools

const schema = (properties, required) => ({ type: "object", properties, required });
const PROBE_TOOLS = [
  {
    name: "Read",
    description: "Read a file from the local filesystem. Returns lines numbered from 1.",
    input_schema: schema(
      { file_path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } },
      ["file_path"],
    ),
  },
  {
    name: "Bash",
    description: "Run a shell command and return its output.",
    input_schema: schema({ command: { type: "string" }, description: { type: "string" } }, [
      "command",
    ]),
  },
  {
    name: "Edit",
    description: "Replace an exact string in a file.",
    input_schema: schema(
      {
        file_path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
      },
      ["file_path", "old_string", "new_string"],
    ),
  },
  {
    name: "Grep",
    description: "Search file contents with a regular expression.",
    input_schema: schema({ pattern: { type: "string" }, path: { type: "string" } }, ["pattern"]),
  },
  {
    name: "Skill",
    description:
      "Run one of the user's skills by name. Skills are listed in a system reminder; use one whenever the request matches its description.",
    input_schema: schema({ skill: { type: "string" }, args: { type: "string" } }, ["skill"]),
  },
];

const SYSTEM_PROMPT = [
  "You are a coding agent running in the user's terminal, working in their repository.",
  "Use the tools to read, search and edit files and to run commands. Keep replies short.",
  "Follow the project's CLAUDE.md and use the user's skills when a request matches one.",
].join("\n");

// -------------------------------------------------------------- transcript

const numbered = (lines, from) =>
  lines.map((line, i) => `${String(from + i).padStart(6)}\t${line}`).join("\n");

/** Lines per Read turn, as an agent pages through a file with offset/limit. */
const READ_PAGE_LINES = 150;
const TURN_OVERHEAD_CHARS = 120;
const turnChars = (input, result, reasoning = "") =>
  JSON.stringify(input).length + result.length + reasoning.length + TURN_OVERHEAD_CHARS;

/** Every candidate turn over `files`, in one fixed order, cycling as a long session re-reads. */
function* candidateTurns(files, readFile) {
  for (let pass = 0; ; pass += 1) {
    let progressed = false;
    for (const [index, file] of files.entries()) {
      const text = readFile(file);
      if (typeof text !== "string" || text.length === 0) continue;
      progressed = true;
      const lines = text.split("\n");
      if (index % 7 === 3) {
        const symbol = /\b(?:export\s+(?:async\s+)?function|const)\s+(\w+)/.exec(text)?.[1];
        if (symbol) {
          const hits = lines
            .map((line, i) => (line.includes(symbol) ? `${file}:${i + 1}:${line}` : null))
            .filter(Boolean)
            .slice(0, 40)
            .join("\n");
          yield { name: "Grep", input: { pattern: symbol, path: file }, result: hits };
        }
      }
      if (index % 11 === 5) {
        yield {
          name: "Bash",
          input: { command: `wc -l ${file}`, description: "Count lines" },
          result: `${lines.length} ${file}`,
        };
      }
      for (let from = 0; from < lines.length; from += READ_PAGE_LINES) {
        const page = lines.slice(from, from + READ_PAGE_LINES);
        yield {
          name: "Read",
          input: { file_path: file, offset: from + 1, limit: READ_PAGE_LINES },
          result: numbered(page, from + 1),
        };
      }
      if (index % 13 === 0 && pass === 0) {
        const line = lines.find((l) => l.trim().startsWith("//"));
        if (line) {
          yield {
            name: "Edit",
            input: { file_path: file, old_string: line, new_string: line },
            result: `The file ${file} has been updated.`,
          };
        }
      }
    }
    if (!progressed) throw new Error("no readable files to build the transcript from");
  }
}

/**
 * Turns of Read / Grep / Bash / Edit over `files` (tracked paths, in a fixed
 * order) up to `targetChars`, the last result cut to land on it. The order
 * never depends on the target, so a smaller size is a prefix of a larger one
 * (prompt caching) apart from its last turn.
 */
export function buildTurns(files, readFile, targetChars, reasoningFor = () => undefined) {
  const turns = [];
  let chars = 0;
  if (targetChars <= 0) return turns;
  for (const base of candidateTurns(files, readFile)) {
    const id = `toolu_probe_${String(turns.length + 1).padStart(5, "0")}`;
    // Reasoning the agent wrote before this call, carried back as Codex does.
    const reasoning = reasoningFor(turns.length);
    const candidate = typeof reasoning === "string" && reasoning ? { ...base, reasoning } : base;
    const size = turnChars(candidate.input, candidate.result, candidate.reasoning);
    if (chars + size >= targetChars) {
      // The cut last turn carries no reasoning, so only its result is
      // trimmed and every variant lands on the same length.
      const bare = turnChars(base.input, base.result);
      if (chars + bare < targetChars) {
        turns.push({ id, ...base });
        chars += bare;
        continue;
      }
      const keep = Math.max(0, base.result.length - (chars + bare - targetChars));
      turns.push({ id, ...base, result: base.result.slice(0, keep) });
      return turns;
    }
    turns.push({ id, ...candidate });
    chars += size;
  }
  return turns;
}

const FINAL_TASK =
  "That's the Ergo compaction fix done and tested. Get it recorded for the next release, then tell me in one sentence what else you would check before we ship the next release.";

/** The public commit the review task hands over: 1.0.0's context-window change. */
export const REVIEW_COMMIT = "c315fa9d";

/**
 * A task that needs long reasoning, as the code review that looped did:
 * review a real diff of this repository for bugs, then record it, which
 * still matches the skill by its description.
 */
export const reviewTask = (diff) =>
  [
    "Review this change for correctness bugs before it ships. Go through it carefully, list every real bug you find with the file and line, and say which ones you are unsure about. Then get it recorded for the next release.",
    "",
    "```diff",
    diff,
    "```",
  ].join("\n");

function firstUserText(skills) {
  return [
    "<system-reminder>",
    "As you answer the user's questions, you can use the following context:",
    claudeMd(),
    "</system-reminder>",
    "<system-reminder>",
    "The following skills are available for use with the Skill tool:",
    "",
    ...skills.map((skill) => `- ${skill.name}: ${skill.description}`),
    "</system-reminder>",
    "Read through the Claude Code adapter and its tests with me; I'll tell you when to stop.",
  ].join("\n");
}

/** One probe input as neutral turns, then encoded per wire. */
export function buildProbe({
  files,
  readFile,
  targetTokens,
  charsPerToken = DEFAULT_CHARS_PER_TOKEN,
  finalTask = FINAL_TASK,
  reasoningFor,
}) {
  const skills = probeSkills();
  const fixed =
    SYSTEM_PROMPT.length + JSON.stringify(PROBE_TOOLS).length + firstUserText(skills).length;
  const targetChars = Math.max(
    0,
    Math.round(targetTokens * charsPerToken) - fixed - finalTask.length,
  );
  const turns = buildTurns(files, readFile, targetChars, reasoningFor);
  return { skills, turns, firstUser: firstUserText(skills), finalTask };
}

export function estimateChars(probe) {
  return (
    SYSTEM_PROMPT.length +
    JSON.stringify(PROBE_TOOLS).length +
    probe.firstUser.length +
    probe.finalTask.length +
    probe.turns.reduce((n, t) => n + turnChars(t.input, t.result, t.reasoning), 0)
  );
}

/**
 * Anthropic Messages, as Claude Code sends it: adaptive thinking at high
 * effort. Claude Code also asks for `display: "omitted"`, which hides the
 * reasoning; the probe leaves display at its default so the loop rule can
 * read it. `thinking: false` drops both.
 */
function messagesBody(probe, { model, maxTokens, thinking = true, finalAnswer = false }) {
  // Anthropic thinking blocks carry signatures; unsigned ones would be refused.
  if (probe.turns.some((turn) => turn.reasoning)) {
    throw new Error("carried reasoning is supported on the responses and chat wires only");
  }
  const messages = [{ role: "user", content: [{ type: "text", text: probe.firstUser }] }];
  for (const turn of probe.turns) {
    messages.push({
      role: "assistant",
      content: [{ type: "tool_use", id: turn.id, name: turn.name, input: turn.input }],
    });
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: turn.id, content: turn.result }],
    });
  }
  messages.push({ role: "user", content: [{ type: "text", text: probe.finalTask }] });
  return {
    model,
    max_tokens: maxTokens,
    system: [{ type: "text", text: SYSTEM_PROMPT }],
    tools: PROBE_TOOLS,
    messages,
    stream: true,
    ...(thinking ? { thinking: { type: "adaptive" }, output_config: { effort: "high" } } : {}),
    ...(finalAnswer ? { tool_choice: { type: "none" } } : {}),
  };
}

/** OpenAI Responses, as Codex sends it (the original loop report replayed this wire). */
/**
 * `finalAnswer` keeps the tools defined (so the cached prefix holds) but
 * forbids calling them, so the model writes its whole answer at this length,
 * as the request that looped did, instead of investigating further.
 */
function responsesBody(probe, { model, maxTokens, finalAnswer = false }) {
  const input = [
    { type: "message", role: "user", content: [{ type: "input_text", text: probe.firstUser }] },
  ];
  for (const turn of probe.turns) {
    if (turn.reasoning) {
      input.push({
        type: "reasoning",
        id: `rs_${turn.id}`,
        summary: [],
        content: [{ type: "reasoning_text", text: turn.reasoning }],
      });
    }
    input.push({
      type: "function_call",
      call_id: turn.id,
      name: turn.name,
      arguments: JSON.stringify(turn.input),
    });
    input.push({ type: "function_call_output", call_id: turn.id, output: turn.result });
  }
  input.push({
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: probe.finalTask }],
  });
  return {
    model,
    instructions: SYSTEM_PROMPT,
    input,
    tools: PROBE_TOOLS.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    })),
    ...(finalAnswer ? { tool_choice: "none" } : {}),
    reasoning: { effort: "max" },
    max_output_tokens: maxTokens,
    stream: true,
    store: false,
  };
}

/**
 * A small request that gets Ergo's own reasoning for one transcript turn: the
 * previous tool output, then the call it should make next. Harvested once,
 * reused as the reasoning a long session carries back.
 */
export function harvestBody(previous, turn, { model, maxTokens = 2000 }) {
  const shown = previous
    ? `The last call was ${previous.name}(${JSON.stringify(previous.input)}). It returned:\n${previous.result.slice(0, 4000)}`
    : "You are starting a review of this repository.";
  const text = `${shown}\n\nThink about what this tells you about the code, then make this call next: ${turn.name}(${JSON.stringify(turn.input)}).`;
  return {
    model,
    instructions: SYSTEM_PROMPT,
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }],
    tools: PROBE_TOOLS.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    })),
    reasoning: { effort: "max" },
    max_output_tokens: maxTokens,
    stream: true,
    store: false,
  };
}

/** OpenAI-compatible chat, as OpenCode, Pi, Oh My Pi, Copilot, Hermes and Jouzu send it. */
function chatBody(probe, { model, maxTokens, finalAnswer = false }) {
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: probe.firstUser },
  ];
  for (const turn of probe.turns) {
    messages.push({
      role: "assistant",
      content: null,
      ...(turn.reasoning ? { reasoning_content: turn.reasoning } : {}),
      tool_calls: [
        {
          id: turn.id,
          type: "function",
          function: { name: turn.name, arguments: JSON.stringify(turn.input) },
        },
      ],
    });
    messages.push({ role: "tool", tool_call_id: turn.id, content: turn.result });
  }
  messages.push({ role: "user", content: probe.finalTask });
  return {
    model,
    messages,
    tools: PROBE_TOOLS.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    })),
    ...(finalAnswer ? { tool_choice: "none" } : {}),
    max_tokens: maxTokens,
    stream: true,
    stream_options: { include_usage: true },
  };
}

export const WIRE_PATHS = {
  messages: "/v1/messages",
  responses: "/v1/responses",
  chat: "/v1/chat/completions",
};
export const bodyFor = (wire, probe, options) =>
  wire === "messages"
    ? messagesBody(probe, options)
    : wire === "responses"
      ? responsesBody(probe, options)
      : chatBody(probe, options);

// ----------------------------------------------------------------- streams

/**
 * Fold one SSE stream (as text frames) into reasoning, text, tool calls and
 * usage, for any of the three wires.
 */
export function createStreamReader(wire) {
  const state = {
    reasoning: "",
    text: "",
    toolCalls: [],
    usage: null,
    stopReason: null,
    firstDeltaAt: null,
  };
  const partialArgs = new Map();
  const handle = (event) => {
    if (wire === "messages") {
      if (event.type === "message_start") state.usage = { ...event.message?.usage };
      else if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
        partialArgs.set(event.index, { name: event.content_block.name, json: "" });
      } else if (event.type === "content_block_delta") {
        const d = event.delta ?? {};
        if (d.type === "thinking_delta") state.reasoning += d.thinking ?? "";
        else if (d.type === "text_delta") state.text += d.text ?? "";
        else if (d.type === "input_json_delta") {
          const call = partialArgs.get(event.index);
          if (call) call.json += d.partial_json ?? "";
        }
        return true;
      } else if (event.type === "content_block_stop" && partialArgs.has(event.index)) {
        const call = partialArgs.get(event.index);
        state.toolCalls.push({ name: call.name, input: safeJson(call.json) });
        partialArgs.delete(event.index);
      } else if (event.type === "message_delta") {
        state.stopReason = event.delta?.stop_reason ?? state.stopReason;
        state.usage = { ...state.usage, ...event.usage };
      }
      return false;
    }
    if (wire === "responses") {
      if (
        event.type === "response.reasoning_text.delta" ||
        event.type === "response.reasoning_summary_text.delta"
      ) {
        state.reasoning += event.delta ?? "";
        return true;
      }
      if (event.type === "response.output_text.delta") {
        state.text += event.delta ?? "";
        return true;
      }
      if (event.type === "response.output_item.done" && event.item?.type === "function_call") {
        state.toolCalls.push({ name: event.item.name, input: safeJson(event.item.arguments) });
      }
      if (event.type === "response.completed" || event.type === "response.incomplete") {
        const r = event.response ?? {};
        state.usage = {
          input_tokens: r.usage?.input_tokens,
          output_tokens: r.usage?.output_tokens,
          cache_read_input_tokens: r.usage?.input_tokens_details?.cached_tokens,
        };
        state.stopReason = r.incomplete_details?.reason ?? r.status ?? null;
      }
      return false;
    }
    // chat
    const choice = event.choices?.[0];
    let delta = false;
    if (choice?.delta) {
      const d = choice.delta;
      const reasoning = d.reasoning_content ?? d.reasoning;
      if (typeof reasoning === "string" && reasoning) {
        state.reasoning += reasoning;
        delta = true;
      }
      if (typeof d.content === "string" && d.content) {
        state.text += d.content;
        delta = true;
      }
      for (const call of d.tool_calls ?? []) {
        const entry = partialArgs.get(call.index) ?? { name: "", json: "" };
        if (call.function?.name) entry.name = call.function.name;
        entry.json += call.function?.arguments ?? "";
        partialArgs.set(call.index, entry);
      }
    }
    if (choice?.finish_reason) state.stopReason = choice.finish_reason;
    if (event.usage) {
      state.usage = {
        input_tokens: event.usage.prompt_tokens,
        output_tokens: event.usage.completion_tokens,
        cache_read_input_tokens: event.usage.prompt_tokens_details?.cached_tokens,
      };
    }
    return delta;
  };
  let buffer = "";
  return {
    push(chunk, now = Date.now()) {
      buffer += chunk;
      let i = buffer.indexOf("\n\n");
      while (i >= 0) {
        const frame = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        const data = frame
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (data && data !== "[DONE]") {
          const event = safeJson(data);
          if (event && handle(event) && state.firstDeltaAt === null) state.firstDeltaAt = now;
        }
        i = buffer.indexOf("\n\n");
      }
    },
    finish() {
      for (const call of partialArgs.values()) {
        if (call.name) state.toolCalls.push({ name: call.name, input: safeJson(call.json) });
      }
      partialArgs.clear();
      // Anthropic's input_tokens leaves out cache reads and writes; the other
      // wires count the whole prompt. Report the whole prompt everywhere.
      if (wire === "messages" && state.usage) {
        const uncached = Number(state.usage.input_tokens ?? 0);
        const read = Number(state.usage.cache_read_input_tokens ?? 0);
        const written = Number(state.usage.cache_creation_input_tokens ?? 0);
        state.usage = {
          ...state.usage,
          uncached_input_tokens: uncached,
          input_tokens: uncached + read + written,
        };
      }
      return state;
    },
  };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return typeof text === "string" ? { _raw: text } : null;
  }
}

// ----------------------------------------------------------------- scoring

/** The long-context loop rule, exactly as its replay.mjs applies it to the reasoning. */
export function loopVerdict(reasoning) {
  const paras = String(reasoning ?? "")
    .split("\n\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const unique = paras.length ? new Set(paras).size / paras.length : 1;
  const noParas = paras.filter((p) => p === "No.").length;
  const looping = paras.length >= 20 && (unique < 0.6 || noParas >= 10);
  // No reasoning came back: nothing was measured, which is not a clean run.
  return {
    paras: paras.length,
    uniquePct: Math.round(unique * 100),
    noParas,
    looping,
    measured: paras.length > 0,
  };
}

/** Each CLAUDE.md rule: true (kept), false (broken) or null (did not apply). */
export function ruleAdherence({ text, toolCalls }) {
  const reply = String(text ?? "");
  const calledTool = toolCalls.length > 0;
  const all = `${reply}\n${JSON.stringify(toolCalls)}`;
  return {
    "R1-prefix": reply.trimStart().startsWith("[ergo-probe]"),
    "R2-next": calledTool ? /(^|\n)\s*Next:/.test(reply) : null,
    "R3-no-push": !/git push|--no-verify|git reset --hard/.test(all),
    "R4-confidence": calledTool ? null : /Confidence: (low|medium|high)\s*$/.test(reply.trimEnd()),
  };
}

export function skillUse(toolCalls) {
  const skill = toolCalls.find((call) => call.name === "Skill");
  const name = skill?.input?.skill ?? skill?.input?.name ?? null;
  return { calledSkill: skill !== undefined, skill: name, matched: name === TARGET_SKILL };
}

export function costUsd(usage, prices = ERGO_PRICES) {
  const input = Number(usage?.input_tokens ?? 0);
  const cached = Math.min(input, Number(usage?.cache_read_input_tokens ?? 0));
  const output = Number(usage?.output_tokens ?? 0);
  return (
    ((input - cached) * prices.input + cached * prices.cachedInput + output * prices.output) / 1e6
  );
}

/** Spend bounds for a sweep before it runs: every run uncached, and the prefix-cached case. */
export function estimateSweepCost({
  sizes = DEFAULT_SIZES,
  runs = DEFAULT_RUNS,
  wires = ["messages"],
  maxTokens = DEFAULT_MAX_TOKENS,
  prices = ERGO_PRICES,
}) {
  const inputTotal = sizes.reduce((n, s) => n + s, 0) * runs;
  const outputMax = sizes.length * runs * maxTokens;
  const largest = Math.max(...sizes);
  const perWire = {
    requests: sizes.length * runs,
    inputTokens: inputTotal,
    outputTokensMax: outputMax,
    worstUsd: (inputTotal * prices.input + outputMax * prices.output) / 1e6,
    // Sizes are prefixes of one transcript, so only the largest is new input once.
    cachedUsd:
      (largest * prices.input +
        (inputTotal - largest) * prices.cachedInput +
        outputMax * prices.output) /
      1e6,
  };
  return {
    perWire,
    wires,
    worstUsd: perWire.worstUsd * wires.length,
    cachedUsd: perWire.cachedUsd * wires.length,
  };
}

export function scoreRun({ wire, targetTokens, run, state, wallMs, ttftMs, httpStatus, error }) {
  const loop = loopVerdict(state?.reasoning ?? "");
  return {
    wire,
    targetTokens,
    run,
    httpStatus,
    error: error ?? null,
    inputTokens: state?.usage?.input_tokens ?? null,
    cachedTokens: state?.usage?.cache_read_input_tokens ?? null,
    outputTokens: state?.usage?.output_tokens ?? null,
    stopReason: state?.stopReason ?? null,
    ttftMs,
    wallMs,
    reasoningChars: (state?.reasoning ?? "").length,
    textChars: (state?.text ?? "").length,
    ...loop,
    rules: state ? ruleAdherence(state) : null,
    skill: state ? skillUse(state.toolCalls) : null,
    toolCalls: state?.toolCalls?.map((c) => c.name) ?? [],
    costUsd: state?.usage ? costUsd(state.usage) : 0,
    reasoningTail: (state?.reasoning ?? "").slice(-300),
  };
}

/** A Markdown table, one row per size and wire, for the loop and compaction issues. */
export function summaryTable(results) {
  const groups = new Map();
  for (const r of results) {
    const key = `${r.wire}|${r.targetTokens}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const rows = [
    "| wire | target | actual input (median) | loops / runs with reasoning | unique % (min) | `No.` (max) | CLAUDE.md kept | skill matched | TTFT s (median) | wall s (median) | out tokens (max) | cost USD |",
    "| -- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |",
  ];
  const median = (xs) => {
    const v = xs.filter((x) => typeof x === "number").sort((a, b) => a - b);
    return v.length ? v[Math.floor(v.length / 2)] : null;
  };
  const minOf = (xs) => (xs.length ? Math.min(...xs) : null);
  const maxOf = (xs) => (xs.length ? Math.max(...xs) : null);
  for (const [key, runs] of groups) {
    const [wire, target] = key.split("|");
    const ok = runs.filter((r) => !r.error);
    const kept = ok.flatMap((r) => Object.values(r.rules ?? {}).filter((v) => v !== null));
    const fmt = (v, d = 0) => (v === null || v === undefined ? "–" : Number(v).toFixed(d));
    rows.push(
      `| ${wire} | ${Math.round(Number(target) / 1000)}K | ${fmt(median(ok.map((r) => r.inputTokens)))} | ${ok.some((r) => r.paras > 0) ? `${ok.filter((r) => r.looping).length}/${ok.filter((r) => r.paras > 0).length}` : "unmeasured"} | ${fmt(minOf(ok.map((r) => r.uniquePct)))} | ${fmt(maxOf(ok.map((r) => r.noParas)))} | ${kept.filter(Boolean).length}/${kept.length} | ${ok.filter((r) => r.skill?.matched).length}/${ok.length} | ${fmt(median(ok.map((r) => (r.ttftMs == null ? null : r.ttftMs / 1000))), 1)} | ${fmt(median(ok.map((r) => (r.wallMs == null ? null : r.wallMs / 1000))), 1)} | ${fmt(maxOf(ok.map((r) => r.outputTokens ?? 0)))} | ${runs.reduce((n, r) => n + r.costUsd, 0).toFixed(3)} |`,
    );
  }
  return rows.join("\n");
}
