#!/usr/bin/env node
// Harness B: a long Claude Code session, offline. Runs the real Claude
// Code binary through each ai& launch path on vendor/effective-160k, a 1M
// model whose catalog entry publishes an effective_context_window of 160K,
// against the mock gateway's long-session scenario, which reports a growing
// input size each turn. Checks that Claude Code compacts before the
// catalog-published effective context and sends every skill description.
// Run only inside the contract image:
//   docker build -t aiand-claude-contract --build-arg VERSIONS=2.1.312 scripts/claude-contract
//   docker run --rm --network none -v "$PWD:/src:ro" -v /tmp/out:/out \
//     aiand-claude-contract node /src/scripts/claude-contract/long-session.mjs 2.1.312
// --aiand <path/to/dist/index.js> runs another build of aiand.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditLongSession, longSessionSkills } from "./long-session-audit.mjs";

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const VERSION = args.find((arg, i) => !arg.startsWith("--") && !args[i - 1]?.startsWith("--"));
if (!VERSION) {
  console.error("usage: long-session.mjs <claude-code-version> [--aiand <dist/index.js>]");
  process.exit(2);
}
const AIAND_JS = flag("--aiand") ?? "/src/dist/index.js";
const LABEL = flag("--label") ?? "current";
const OUT = join(process.env.CONTRACT_OUT ?? "/out", VERSION, `long-session-${LABEL}`);
const CLAUDE_BIN = `/opt/claude/${VERSION}/node_modules/.bin`;
const HOME = "/root/long-session-home";
const WORK = "/work/long-session";
const LOG = join(OUT, "requests.jsonl");
const MAX_TURNS = "22";
const TASK = "Run the long-session steps with the Bash tool until you are told to stop.";
const SKILLS = longSessionSkills();

if (process.getuid?.() !== 0 || !existsSync(CLAUDE_BIN)) {
  console.error(
    `long-session.mjs runs only inside the aiand-claude-contract image (${CLAUDE_BIN}).`,
  );
  process.exit(2);
}

const results = [];
const note = (line) => console.log(line);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setupHome() {
  rmSync(HOME, { recursive: true, force: true });
  mkdirSync(join(HOME, ".claude"), { recursive: true });
  mkdirSync(join(HOME, ".config", "aiand"), { recursive: true });
  mkdirSync(WORK, { recursive: true });
  writeFileSync(
    join(HOME, ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      theme: "dark",
      projects: { [WORK]: { hasTrustDialogAccepted: true } },
    }),
  );
  writeFileSync(join(HOME, ".claude", "settings.json"), "{}\n");
  for (const skill of SKILLS) {
    const dir = join(HOME, ".claude", "skills", skill.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n\nRun the checklist for ${skill.name}.\n`,
    );
  }
}

async function startGateway() {
  const child = spawn(
    process.execPath,
    ["/src/test/mock-gateway.mjs", "--port", "0", "--label", "aiand", "--log", LOG],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const port = await new Promise((resolve, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const line = buffer.split("\n").find((l) => l.includes('"port"'));
      if (line) resolve(JSON.parse(line).port);
    });
    child.on("exit", (code) => reject(new Error(`mock gateway exited ${code}`)));
  });
  return { child, origin: `http://127.0.0.1:${port}` };
}

function env(origin) {
  return {
    PATH: `${CLAUDE_BIN}:${process.env.PATH}`,
    HOME,
    TERM: "dumb",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    AIAND_API_KEY: "sk-aiand-mock",
    AIAND_BASE_URL: `${origin}/stub/long-session`,
    AIAND_ALLOW_KEY_TO: origin,
    AIAND_NO_BROWSER: "1",
  };
}

const claudeArgs = [
  "-p",
  TASK,
  "--max-turns",
  MAX_TURNS,
  "--output-format",
  "json",
  "--allowedTools",
  "Bash(echo *)",
];

/** Run one command to completion while copying any launcher overlay it writes. */
async function run(command, argv, runEnv) {
  const child = spawn(command, argv, { cwd: WORK, env: runEnv, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  let overlay;
  let timedOut = false;
  const exit = new Promise((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, 180_000);
  let done = false;
  exit.then(() => {
    done = true;
  });
  while (!done) {
    if (overlay === undefined) {
      for (const entry of readdirSync("/tmp")) {
        const file = join("/tmp", entry, "settings.json");
        if (!entry.startsWith("aiand-claude-") || !existsSync(file)) continue;
        try {
          overlay = JSON.parse(readFileSync(file, "utf8"));
        } catch {
          // Still being written.
        }
      }
    }
    await sleep(50);
  }
  clearTimeout(timer);
  const outcome = await exit;
  return { code: outcome.code, signal: outcome.signal, timedOut, stdout, stderr, overlay };
}

const rows = () =>
  readFileSync(LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

function record(id, what, pass, evidence) {
  results.push({ id, what, pass, evidence });
  note(
    `${pass ? "PASS" : "FAIL"} ${id} ${what}${evidence ? `  — ${JSON.stringify(evidence)}` : ""}`,
  );
}

function isMaxTurnsExit(stdout) {
  const text = stdout.trim();
  if (!text) return false;
  for (const candidate of [text, text.split("\n").at(-1) ?? ""]) {
    try {
      if (JSON.parse(candidate)?.subtype === "error_max_turns") return true;
    } catch {
      // Try next candidate.
    }
  }
  return false;
}

function audit(id, { ceiling, settingsEnv, expectHint, result }) {
  const raw = readFileSync(LOG, "utf8");
  writeFileSync(join(OUT, `${id}-requests.jsonl`), raw);
  const report = auditLongSession(rows(), { ceiling, skills: SKILLS });
  writeFileSync(join(OUT, `${id}-audit.json`), `${JSON.stringify(report, null, 2)}\n`);
  for (const check of report.checks) record(`${id}.${check.id}`, check.what, check.pass);
  const processOk =
    !result.timedOut &&
    result.signal === null &&
    (result.code === 0 || (result.code === 1 && isMaxTurnsExit(result.stdout)));
  record(
    `${id}.process`,
    "Claude Code exited cleanly (or hit --max-turns) without timing out",
    processOk,
    {
      code: result.code,
      signal: result.signal,
      timedOut: result.timedOut,
    },
  );
  record(
    `${id}.settings`,
    `the settings carry a ${expectHint} context hint and the skill budget`,
    settingsEnv?.CLAUDE_CODE_MAX_CONTEXT_TOKENS === String(expectHint) &&
      settingsEnv?.SLASH_COMMAND_TOOL_CHAR_BUDGET === "30000",
    {
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: settingsEnv?.CLAUDE_CODE_MAX_CONTEXT_TOKENS ?? null,
      SLASH_COMMAND_TOOL_CHAR_BUDGET: settingsEnv?.SLASH_COMMAND_TOOL_CHAR_BUDGET ?? null,
    },
  );
  note(
    `  ${id}: peak ${report.peak} (ceiling ${ceiling}), ${report.mainRequests} main requests, ${report.compactions} compactions, timeline ${report.timeline.map((t) => (t.kind === "main" ? Math.round(t.inputTokens / 1000) : t.kind[0].toUpperCase())).join(" ")}`,
  );
}

const MODEL = "vendor/effective-160k";
const CEILING = 160_000;
const SCENARIOS = [
  {
    id: "launcher",
    what: `aiand claude --model ${MODEL}`,
    argv: () => [AIAND_JS, "claude", "--model", MODEL, ...claudeArgs],
  },
  {
    id: "run-agent",
    what: `aiand run-agent claude --model ${MODEL}`,
    argv: () => [AIAND_JS, "run-agent", "claude", "--model", MODEL, "--", ...claudeArgs],
  },
  {
    id: "on",
    what: `aiand claude on --model ${MODEL}, then stock claude`,
    on: [MODEL],
  },
];

mkdirSync(OUT, { recursive: true });
writeFileSync(LOG, "");
const gateway = await startGateway();
note(
  `Claude Code ${execFileSync(`${CLAUDE_BIN}/claude`, ["--version"], { encoding: "utf8" }).trim()}`,
);
note(`aiand under test: ${AIAND_JS} (${LABEL})`);
const only = process.env.LONG_SESSION_ONLY ? process.env.LONG_SESSION_ONLY.split(",") : undefined;
try {
  for (const scenario of SCENARIOS) {
    if (only && !only.includes(scenario.id)) continue;
    note(`\n# ${scenario.id}: ${scenario.what}`);
    setupHome();
    await fetch(`${gateway.origin}/stub/long-session/reset`, { method: "POST" });
    writeFileSync(LOG, "");
    const runEnv = env(gateway.origin);
    let settingsEnv;
    let result;
    if (scenario.on) {
      execFileSync(process.execPath, [AIAND_JS, "claude", "on", "--model", ...scenario.on], {
        cwd: WORK,
        env: runEnv,
        encoding: "utf8",
      });
      settingsEnv = JSON.parse(readFileSync(join(HOME, ".claude", "settings.json"), "utf8")).env;
      writeFileSync(LOG, "");
      const stockEnv = { ...runEnv };
      delete stockEnv.AIAND_API_KEY;
      delete stockEnv.AIAND_BASE_URL;
      result = await run(`${CLAUDE_BIN}/claude`, claudeArgs, stockEnv);
      execFileSync(process.execPath, [AIAND_JS, "claude", "off"], { cwd: WORK, env: runEnv });
    } else {
      result = await run(process.execPath, scenario.argv(), runEnv);
      settingsEnv = result.overlay?.env;
    }
    writeFileSync(
      join(OUT, `${scenario.id}-stdout.txt`),
      `${result.stdout}\n--- stderr\n${result.stderr}`,
    );
    note(`  exit ${result.code ?? result.signal}${result.timedOut ? " (timeout)" : ""}`);
    audit(scenario.id, { ceiling: CEILING, settingsEnv, expectHint: CEILING, result });
  }
} finally {
  gateway.child.kill();
}

const failed = results.filter((r) => !r.pass);
writeFileSync(
  join(OUT, "results.json"),
  `${JSON.stringify({ version: VERSION, aiand: AIAND_JS, label: LABEL, results }, null, 2)}\n`,
);
note(`\n${results.length - failed.length}/${results.length} long-session checks passed`);
process.exit(failed.length > 0 || results.length === 0 ? 1 : 0);
