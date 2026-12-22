#!/usr/bin/env node
// Harness B for every agent but Claude Code (which has its own,
// scripts/claude-contract/long-session.mjs): run the real agent binary on
// vendor/effective-160k, a 1M model whose catalog entry publishes an
// effective_context_window of 160K, through aiand against the mock gateway's
// long-session scenario, which reports a growing input size each turn, and
// check the agent compacts before that effective context. Offline, loopback
// only.
//
//   node scripts/long-session-agents.mjs --agent pi [--agent codex ...] [--aiand dist/index.js]
//
// The agent binary comes from PATH (or <AGENT>_LONG_SESSION_BIN), as the CI
// smoke jobs install it. An agent whose binary is missing is reported as
// skipped and fails the run only under --require. HOME and every agent home
// are a fresh temp directory; nothing touches the real ones.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditLongSession } from "./claude-contract/long-session-audit.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MODEL = "vendor/effective-160k";
const CEILING = 160_000;
// No word an agent's summary request uses (see test/long-session-double.mjs).
const TASK = "Run the long-session steps with the shell tool, one per turn, until told to stop.";
const RUN_TIMEOUT_MS = 240_000;

/**
 * How each agent runs one headless task. `run` is aiand's own launcher
 * (`aiand run-agent <id> ... -- <args>`); Jouzu has no session launch, so it
 * is wired with `on` and run as `aiand jouzu`.
 */
export const AGENTS = {
  opencode: { bin: "opencode", args: ["run", TASK] },
  codex: {
    bin: "codex",
    args: ["exec", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", TASK],
  },
  pi: { bin: "pi", args: ["--print", TASK] },
  omp: { bin: "omp", args: ["--no-session", "-p", TASK] },
  copilot: {
    bin: "copilot",
    args: ["-p", TASK, "-s", "--no-auto-update", "--allow-all-tools"],
    env: { COPILOT_OFFLINE: "true", CI: "1", NO_COLOR: "1" },
  },
  hermes: { bin: "hermes", args: ["-z", TASK] },
  jouzu: {
    bin: "jouzu",
    on: true,
    args: ["--print", TASK],
    env: { JOUZU_NO_UPDATE: "1", JOUZU_NO_PI_IMPORT: "1" },
  },
};

function parseArgs(argv) {
  const options = { agents: [], aiand: join(ROOT, "dist", "index.js"), out: null, require: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--agent") options.agents.push(argv[++i]);
    // Absolute: agents run with their own working directory.
    else if (arg === "--aiand") options.aiand = resolve(argv[++i]);
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--require") options.require = true;
    else throw new Error(`unknown option ${arg}`);
  }
  if (options.agents.length === 0 || options.agents.includes("all"))
    options.agents = Object.keys(AGENTS);
  for (const id of options.agents) {
    if (!Object.hasOwn(AGENTS, id))
      throw new Error(`unknown agent ${id}; use ${Object.keys(AGENTS).join(", ")}`);
  }
  return options;
}

function which(bin, path) {
  for (const dir of path.split(delimiter)) {
    if (dir && existsSync(join(dir, bin))) return join(dir, bin);
  }
  return null;
}

async function startGateway(log) {
  const child = spawn(
    process.execPath,
    [join(ROOT, "test", "mock-gateway.mjs"), "--port", "0", "--log", log, "--label", "aiand"],
    {
      stdio: ["ignore", "pipe", "inherit"],
    },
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

function run(command, argv, { env, cwd }) {
  return new Promise((resolve) => {
    const child = spawn(command, argv, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, RUN_TIMEOUT_MS);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, output });
    });
  });
}

const readRows = (log) =>
  readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

async function runAgent(id, options, out) {
  const spec = AGENTS[id];
  const override = process.env[`${id.toUpperCase()}_LONG_SESSION_BIN`];
  const binary = override ?? which(spec.bin, process.env.PATH ?? "");
  if (!binary) return { agent: id, skipped: `${spec.bin} is not on PATH` };

  const dir = mkdtempSync(join(tmpdir(), `aiand-long-${id}-`));
  const log = join(out, `${id}-requests.jsonl`);
  writeFileSync(log, "");
  const gateway = await startGateway(log);
  try {
    const home = join(dir, "home");
    const work = join(dir, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });
    // An override named like the agent goes on PATH as itself: aiand finds
    // and restores the agent's own store shims (Hermes) by that path.
    let binDir = null;
    if (override && basename(override) === spec.bin) binDir = dirname(override);
    else if (override) {
      binDir = join(dir, "bin");
      mkdirSync(binDir);
      writeFileSync(join(binDir, spec.bin), `#!/bin/sh\nexec ${JSON.stringify(override)} "$@"\n`, {
        mode: 0o755,
      });
    }
    const env = {
      PATH: [binDir, process.env.PATH].filter(Boolean).join(delimiter),
      HOME: home,
      AIAND_HOME: home,
      AIAND_CONFIG_DIR: join(home, ".config", "aiand"),
      AIAND_API_KEY: "long-session-mock-key",
      AIAND_BASE_URL: `${gateway.origin}/stub/long-session`,
      AIAND_ALLOW_KEY_TO: gateway.origin,
      AIAND_NO_BROWSER: "1",
      // Hermes runs from its install under ~/.hermes; run-agent overlays it
      // and leaves it unchanged (as scripts/hermes-smoke.mjs relies on).
      HERMES_HOME: process.env.HERMES_HOME || join(process.env.HOME ?? home, ".hermes"),
      JOUZU_HOME: join(home, ".jouzu"),
      TERM: "dumb",
      ...spec.env,
    };
    let result;
    if (spec.on) {
      const wired = await run(process.execPath, [options.aiand, id, "on", "--model", MODEL], {
        env,
        cwd: work,
      });
      if (wired.code !== 0)
        return { agent: id, error: `aiand ${id} on failed:\n${wired.output.slice(-1500)}` };
      writeFileSync(log, "");
      result = await run(process.execPath, [options.aiand, id, ...spec.args], { env, cwd: work });
    } else {
      result = await run(
        process.execPath,
        [options.aiand, "run-agent", id, "--model", MODEL, "--", ...spec.args],
        {
          env,
          cwd: work,
        },
      );
    }
    writeFileSync(join(out, `${id}-output.txt`), result.output);
    const report = auditLongSession(readRows(log), { ceiling: CEILING });
    writeFileSync(join(out, `${id}-audit.json`), `${JSON.stringify(report, null, 2)}\n`);
    return {
      agent: id,
      exit: result.code,
      signal: result.signal,
      timedOut: result.timedOut,
      processOk: !result.timedOut && result.signal === null && result.code === 0,
      report,
    };
  } finally {
    gateway.child.kill();
    // An agent's background helpers can still be writing here as it exits.
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (error) {
      console.log(`  (left ${dir}: ${error?.code ?? error})`);
    }
  }
}

const timeline = (report) =>
  report.timeline
    .map((t) =>
      t.kind === "main" ? Math.round(t.inputTokens / 1000) : t.kind === "compaction" ? "C" : "a",
    )
    .join(" ");

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const out = options.out ?? mkdtempSync(join(tmpdir(), "aiand-long-session-agents-"));
  mkdirSync(out, { recursive: true });
  try {
    execFileSync(process.execPath, [options.aiand, "--version"], { stdio: "ignore" });
  } catch {
    throw new Error(`cannot run ${options.aiand}; build first (npm run build)`);
  }
  const results = [];
  for (const id of options.agents) {
    console.log(`\n# ${id}`);
    const result = await runAgent(id, options, out);
    results.push(result);
    if (result.skipped) {
      console.log(`SKIP ${id}: ${result.skipped}`);
      continue;
    }
    if (result.error) {
      console.log(`FAIL ${id}: ${result.error}`);
      continue;
    }
    for (const check of result.report.checks)
      console.log(`${check.pass ? "PASS" : "FAIL"} ${id}.${check.id} ${check.what}`);
    console.log(
      `${result.processOk ? "PASS" : "FAIL"} ${id}.process exited cleanly without timeout (exit ${result.exit ?? result.signal}${result.timedOut ? ", timed out" : ""})`,
    );
    console.log(
      `  ${id}: exit ${result.exit ?? result.signal}, peak ${result.report.peak} (ceiling ${CEILING}), ${result.report.mainRequests} main requests, ${result.report.compactions} compactions, timeline ${timeline(result.report)}`,
    );
  }
  writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
  const failed = results.filter(
    (r) =>
      r.error || (r.report && (!r.report.ok || !r.processOk)) || (options.require && r.skipped),
  );
  const ran = results.filter((r) => r.report);
  console.log(
    `\n${ran.length - failed.filter((r) => r.report).length}/${ran.length} agents passed; ${results.length - ran.length} skipped or errored. Output: ${out}`,
  );
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(`long-session-agents: ${error?.message ?? error}`);
  process.exit(1);
});
