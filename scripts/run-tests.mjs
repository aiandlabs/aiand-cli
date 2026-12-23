#!/usr/bin/env node
// Wrapper around `node --import ./test/setup.mjs --test` that keeps local
// runs thermally sane without changing CI behavior:
//
// - When `CI` is unset and no explicit concurrency override is given, caps
//   `--test-concurrency` at `Math.min(4, Math.floor(availableParallelism / 2))`
//   so 150+ subprocess-heavy test files do not saturate every laptop core at
//   once. CI keeps Node's full default concurrency.
// - Honors `AIAND_TEST_CONCURRENCY=<n|auto>` and explicit `--test-concurrency`.
// - Forwards explicit test file paths (`npm test -- test/foo.test.mjs`) instead
//   of appending them after a hardcoded `test/*.test.mjs` glob.
// - Supports `--unit` (`npm run test:unit`, in-process unit test files that do
//   not spawn CLI/gateway subprocesses) and `--integration` (their complement)
//   for quick local iteration while `npm test` and `npm run test:coverage`
//   always run the full suite.

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DIR = join(REPO_ROOT, "test");

export const LOCAL_MAX_CONCURRENCY = 4;

// Pattern identifying integration test files that spawn child processes or a
// loopback mock-gateway subprocess. Everything else is classified as an
// in-process unit test file for `--unit`.
const SUBPROCESS_TEST_RE =
  /\b(?:node:child_process|runCli|withMockGateway|mock-gateway)\b|dist\/index\.js/;

const FLAGS_WITH_VALUE = new Set([
  "--test-concurrency",
  "--test-coverage-branches",
  "--test-coverage-exclude",
  "--test-coverage-functions",
  "--test-coverage-include",
  "--test-coverage-lines",
  "--test-global-setup",
  "--test-isolation",
  "--test-name-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-rerun-failures",
  "--test-shard",
  "--test-skip-pattern",
  "--test-timeout",
]);

function isCiEnv(env) {
  const raw = env.CI;
  if (raw === undefined) return false;
  const trimmed = raw.trim().toLowerCase();
  return trimmed !== "" && trimmed !== "0" && trimmed !== "false";
}

export function resolveTestConcurrency({
  env = process.env,
  availableParallelism = os.availableParallelism(),
  hasExplicitFlag = false,
} = {}) {
  if (hasExplicitFlag) return undefined;

  const rawOverride = env.AIAND_TEST_CONCURRENCY;
  if (rawOverride !== undefined && rawOverride.trim() !== "") {
    const trimmed = rawOverride.trim().toLowerCase();
    if (trimmed === "auto" || trimmed === "max") return undefined;
    if (!/^[1-9]\d*$/.test(trimmed)) {
      throw new Error(
        `Invalid AIAND_TEST_CONCURRENCY="${rawOverride}": expected a positive integer or "auto".`,
      );
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new Error(
        `Invalid AIAND_TEST_CONCURRENCY="${rawOverride}": expected a positive integer or "auto".`,
      );
    }
    return parsed;
  }

  if (isCiEnv(env)) return undefined;

  const half = Math.floor(Math.max(1, availableParallelism) / 2);
  return Math.max(1, Math.min(LOCAL_MAX_CONCURRENCY, half));
}

export function discoverTestFiles(testDir = TEST_DIR) {
  return readdirSync(testDir)
    .filter((name) => name.endsWith(".test.mjs"))
    .sort((a, b) => a.localeCompare(b, "en"));
}

export function isUnitTestSource(source) {
  return !SUBPROCESS_TEST_RE.test(source);
}

export function classifyTestFile(file, testDir = TEST_DIR) {
  const source = readFileSync(join(testDir, file), "utf8");
  return isUnitTestSource(source) ? "unit" : "integration";
}

export function parseRunnerArgs(argv) {
  let suite = "all";
  let hasExplicitConcurrency = false;
  const forwardedFlags = [];
  const explicitFiles = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (afterDoubleDash) {
      explicitFiles.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "--unit") {
      if (suite === "integration") {
        throw new Error("Cannot combine --unit and --integration.");
      }
      suite = "unit";
      continue;
    }
    if (arg === "--integration") {
      if (suite === "unit") {
        throw new Error("Cannot combine --unit and --integration.");
      }
      suite = "integration";
      continue;
    }
    if (arg.startsWith("-")) {
      forwardedFlags.push(arg);
      if (arg === "--test-concurrency" || arg.startsWith("--test-concurrency=")) {
        hasExplicitConcurrency = true;
      }
      if (FLAGS_WITH_VALUE.has(arg)) {
        const next = argv[i + 1];
        if (next !== undefined) {
          forwardedFlags.push(next);
          i += 1;
        }
      }
      continue;
    }
    explicitFiles.push(arg);
  }

  return { suite, hasExplicitConcurrency, forwardedFlags, explicitFiles };
}

export function selectTestFiles({
  allFiles,
  suite = "all",
  explicitFiles = [],
  classify = classifyTestFile,
} = {}) {
  if (explicitFiles.length > 0) return [...explicitFiles];
  let selected = allFiles;
  if (suite === "unit" || suite === "integration") {
    selected = allFiles.filter((file) => classify(file) === suite);
  }
  return selected.map((file) => `test/${file}`);
}

export function buildNodeTestArgs(
  argv,
  {
    env = process.env,
    availableParallelism = os.availableParallelism(),
    allFiles = discoverTestFiles(),
    classify = classifyTestFile,
  } = {},
) {
  const { suite, hasExplicitConcurrency, forwardedFlags, explicitFiles } = parseRunnerArgs(argv);
  const concurrency = resolveTestConcurrency({
    env,
    availableParallelism,
    hasExplicitFlag: hasExplicitConcurrency,
  });
  const files = selectTestFiles({ allFiles, suite, explicitFiles, classify });
  if (files.length === 0) {
    throw new Error("No test files matched.");
  }

  const args = ["--import", "./test/setup.mjs", "--test"];
  if (concurrency !== undefined) {
    args.push(`--test-concurrency=${concurrency}`);
  }
  args.push(...forwardedFlags, ...files);
  return { args, concurrency, fileCount: files.length, suite };
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  let plan;
  try {
    plan = buildNodeTestArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }

  const result = spawnSync(process.execPath, plan.args, {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });

  if (result.error) {
    process.stderr.write(`${result.error.message}\n`);
    process.exit(1);
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
  }
  process.exit(result.status ?? 1);
}
