#!/usr/bin/env node
// Policy Verification Metaharness CLI entry point.
//
// Usage:
//   node scripts/policy-metaharness/run.mjs [--agent <id>] [--live-binaries] [--require-live] [--json]
import { runPolicyMatrix, SUPPORTED_AGENTS } from "./scenarios.mjs";

const USAGE = `Usage: node scripts/policy-metaharness/run.mjs [options]

Options:
  --agent <id>       Run only the named coding agent (repeatable or comma-separated)
                     Agents: ${SUPPORTED_AGENTS.join(", ")}
  --live-binaries    Use real installed agent binaries from PATH (or AIAND_METAHARNESS_LIVE=1)
  --require-live     Fail instead of skipping when a live binary is missing on PATH
  --json             Emit machine-readable JSON report
  -h, --help         Show this help`;

function parseArgs(argv) {
  const agents = [];
  let liveBinaries = process.env.AIAND_METAHARNESS_LIVE === "1";
  let requireLive = false;
  let jsonOut = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--live-binaries") {
      liveBinaries = true;
    } else if (arg === "--require-live") {
      requireLive = true;
      liveBinaries = true;
    } else if (arg === "--json") {
      jsonOut = true;
    } else if (arg === "--agent") {
      const val = argv[i + 1];
      if (!val || val.startsWith("-")) {
        throw new Error("--agent requires a value");
      }
      agents.push(
        ...val
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      i += 1;
    } else if (arg.startsWith("--agent=")) {
      const val = arg.slice("--agent=".length);
      if (!val) throw new Error("--agent requires a value");
      agents.push(
        ...val
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    agents: agents.length > 0 ? [...new Set(agents)] : SUPPORTED_AGENTS,
    liveBinaries,
    requireLive,
    jsonOut,
    help,
  };
}

function phaseCell(result, phaseName) {
  if (result.status === "skipped") return "SKIP";
  const phase = result.phases.find((p) => p.name === phaseName);
  if (!phase) return "-";
  return phase.pass ? "PASS" : "FAIL";
}

function formatMatrixTable(report) {
  const columns = [
    { header: "AGENT", width: 10, value: (r) => r.agent },
    { header: "MODE", width: 6, value: (r) => r.mode },
    { header: "P1:CLEAN", width: 10, value: (r) => phaseCell(r, "phase1_clean_restricted") },
    { header: "P2:DRIFT", width: 10, value: (r) => phaseCell(r, "phase2_policy_tightening") },
    { header: "P3:MDM", width: 10, value: (r) => phaseCell(r, "phase3_mdm_policy") },
    { header: "P4:OFFLINE", width: 12, value: (r) => phaseCell(r, "phase4_offline_fail_closed") },
    { header: "RESULT", width: 8, value: (r) => r.status.toUpperCase() },
  ];

  const headerLine = columns.map((c) => c.header.padEnd(c.width)).join("  ");
  const divider = columns.map((c) => "-".repeat(c.width)).join("  ");
  const rows = report.results.map((r) =>
    columns.map((c) => String(c.value(r)).padEnd(c.width)).join("  "),
  );

  const lines = [
    `Policy Verification Metaharness (${report.mode} mode)`,
    "",
    headerLine,
    divider,
    ...rows,
    "",
    `Summary: ${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.skipped} skipped (${report.summary.total} total)`,
  ];

  for (const r of report.results) {
    if (r.status === "skipped" && r.reason) {
      lines.push(`  [${r.agent}] skipped: ${r.reason}`);
    }
    if (r.status === "fail") {
      if (r.reason) lines.push(`  [${r.agent}] ${r.reason}`);
      for (const p of r.phases) {
        if (!p.pass) {
          for (const err of p.errors) {
            lines.push(`  [${r.agent}:${p.name}] ${err}`);
          }
        }
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }

  const report = await runPolicyMatrix({
    agents: opts.agents,
    liveBinaries: opts.liveBinaries,
    requireLive: opts.requireLive,
  });

  if (opts.jsonOut) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatMatrixTable(report));
  }

  process.exit(report.ok ? 0 : 1);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Policy metaharness error: ${message}\n`);
  process.exit(1);
}
