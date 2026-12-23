import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildNodeTestArgs,
  classifyTestFile,
  discoverTestFiles,
  isUnitTestSource,
  LOCAL_MAX_CONCURRENCY,
  parseRunnerArgs,
  resolveTestConcurrency,
  selectTestFiles,
} from "../scripts/run-tests.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNNER = join(REPO_ROOT, "scripts", "run-tests.mjs");

describe("scripts/run-tests.mjs", () => {
  test("--unit and --integration form a clean non-empty partition of test/*.test.mjs", () => {
    const all = discoverTestFiles();
    const unit = selectTestFiles({ allFiles: all, suite: "unit" });
    const integration = selectTestFiles({ allFiles: all, suite: "integration" });

    assert.ok(unit.length > 0, "expected at least one unit test file");
    assert.ok(integration.length > 0, "expected at least one integration test file");
    assert.equal(unit.length + integration.length, all.length);

    const overlap = unit.filter((f) => integration.includes(f));
    assert.deepEqual(overlap, []);
    assert.equal(classifyTestFile("args.test.mjs"), "unit");
    assert.equal(classifyTestFile("interrupted-write.test.mjs"), "integration");
  });

  test("isUnitTestSource detects subprocess and gateway helpers", () => {
    assert.equal(isUnitTestSource('import test from "node:test";\nassert.equal(1, 1);'), true);
    assert.equal(isUnitTestSource('import { spawnSync } from "node:child_process";'), false);
    assert.equal(isUnitTestSource('import { runCli } from "./helpers.mjs";'), false);
    assert.equal(isUnitTestSource('import { withMockGateway } from "./helpers.mjs";'), false);
    assert.equal(isUnitTestSource('const cli = join(root, "dist/index.js");'), false);
  });

  test("caps local concurrency when CI is unset", () => {
    assert.equal(resolveTestConcurrency({ env: {}, availableParallelism: 16 }), 4);
    assert.equal(resolveTestConcurrency({ env: {}, availableParallelism: 15 }), 4);
    assert.equal(resolveTestConcurrency({ env: {}, availableParallelism: 8 }), 4);
    assert.equal(resolveTestConcurrency({ env: {}, availableParallelism: 6 }), 3);
    assert.equal(resolveTestConcurrency({ env: {}, availableParallelism: 4 }), 2);
    assert.equal(resolveTestConcurrency({ env: {}, availableParallelism: 2 }), 1);
    assert.equal(resolveTestConcurrency({ env: {}, availableParallelism: 1 }), 1);
    assert.equal(LOCAL_MAX_CONCURRENCY, 4);
  });

  test("treats CI=0 and CI=false as local, CI=true as uncapped CI", () => {
    assert.equal(
      resolveTestConcurrency({ env: { CI: "true" }, availableParallelism: 16 }),
      undefined,
    );
    assert.equal(resolveTestConcurrency({ env: { CI: "1" }, availableParallelism: 16 }), undefined);
    assert.equal(resolveTestConcurrency({ env: { CI: "false" }, availableParallelism: 16 }), 4);
    assert.equal(resolveTestConcurrency({ env: { CI: "0" }, availableParallelism: 16 }), 4);
    assert.equal(resolveTestConcurrency({ env: { CI: "   " }, availableParallelism: 16 }), 4);
  });

  test("honors AIAND_TEST_CONCURRENCY override and rejects invalid values", () => {
    assert.equal(
      resolveTestConcurrency({ env: { AIAND_TEST_CONCURRENCY: "2" }, availableParallelism: 16 }),
      2,
    );
    assert.equal(
      resolveTestConcurrency({
        env: { CI: "true", AIAND_TEST_CONCURRENCY: "6" },
        availableParallelism: 16,
      }),
      6,
    );
    assert.equal(
      resolveTestConcurrency({ env: { AIAND_TEST_CONCURRENCY: "auto" }, availableParallelism: 16 }),
      undefined,
    );
    assert.equal(
      resolveTestConcurrency({ env: { AIAND_TEST_CONCURRENCY: "MAX" }, availableParallelism: 16 }),
      undefined,
    );
    for (const bad of ["0", "-2", "abc", "1.5"]) {
      assert.throws(
        () =>
          resolveTestConcurrency({
            env: { AIAND_TEST_CONCURRENCY: bad },
            availableParallelism: 16,
          }),
        /Invalid AIAND_TEST_CONCURRENCY/,
      );
    }
  });

  test("defers to explicit --test-concurrency CLI flag", () => {
    assert.equal(
      resolveTestConcurrency({
        env: { AIAND_TEST_CONCURRENCY: "not-even-read" },
        availableParallelism: 16,
        hasExplicitFlag: true,
      }),
      undefined,
    );
  });

  test("parses runner flags, Node flags with values, and explicit file targets", () => {
    const parsed = parseRunnerArgs([
      "--unit",
      "--test-name-pattern",
      "foo bar",
      "--test-concurrency=8",
      "test/args.test.mjs",
    ]);
    assert.equal(parsed.suite, "unit");
    assert.equal(parsed.hasExplicitConcurrency, true);
    assert.deepEqual(parsed.forwardedFlags, [
      "--test-name-pattern",
      "foo bar",
      "--test-concurrency=8",
    ]);
    assert.deepEqual(parsed.explicitFiles, ["test/args.test.mjs"]);

    const afterDash = parseRunnerArgs(["--", "test/a.test.mjs", "test/b.test.mjs"]);
    assert.deepEqual(afterDash.explicitFiles, ["test/a.test.mjs", "test/b.test.mjs"]);

    assert.throws(
      () => parseRunnerArgs(["--unit", "--integration"]),
      /Cannot combine --unit and --integration/,
    );
    assert.throws(
      () => parseRunnerArgs(["--integration", "--unit"]),
      /Cannot combine --unit and --integration/,
    );
  });

  test("selects unit, integration, all, or explicit file lists", () => {
    const sample = ["args.test.mjs", "interrupted-write.test.mjs"];
    const classify = (f) => (f === "args.test.mjs" ? "unit" : "integration");

    assert.deepEqual(selectTestFiles({ allFiles: sample, classify }), [
      "test/args.test.mjs",
      "test/interrupted-write.test.mjs",
    ]);
    assert.deepEqual(selectTestFiles({ allFiles: sample, suite: "unit", classify }), [
      "test/args.test.mjs",
    ]);
    assert.deepEqual(selectTestFiles({ allFiles: sample, suite: "integration", classify }), [
      "test/interrupted-write.test.mjs",
    ]);
    assert.deepEqual(
      selectTestFiles({
        allFiles: sample,
        suite: "unit",
        explicitFiles: ["test/interrupted-write.test.mjs"],
        classify,
      }),
      ["test/interrupted-write.test.mjs"],
    );
  });

  test("builds full node --test invocation cleanly for local, CI, coverage, and targeted runs", () => {
    const sample = ["args.test.mjs", "interrupted-write.test.mjs"];
    const classify = (f) => (f === "args.test.mjs" ? "unit" : "integration");

    const local = buildNodeTestArgs([], {
      env: {},
      availableParallelism: 16,
      allFiles: sample,
      classify,
    });
    assert.deepEqual(local.args, [
      "--import",
      "./test/setup.mjs",
      "--test",
      "--test-concurrency=4",
      "test/args.test.mjs",
      "test/interrupted-write.test.mjs",
    ]);

    const ci = buildNodeTestArgs(["--experimental-test-coverage", "--test-coverage-lines=95"], {
      env: { CI: "true" },
      availableParallelism: 16,
      allFiles: sample,
      classify,
    });
    assert.deepEqual(ci.args, [
      "--import",
      "./test/setup.mjs",
      "--test",
      "--experimental-test-coverage",
      "--test-coverage-lines=95",
      "test/args.test.mjs",
      "test/interrupted-write.test.mjs",
    ]);

    const targeted = buildNodeTestArgs(["test/args.test.mjs"], {
      env: {},
      availableParallelism: 16,
      allFiles: sample,
      classify,
    });
    assert.deepEqual(targeted.args, [
      "--import",
      "./test/setup.mjs",
      "--test",
      "--test-concurrency=4",
      "test/args.test.mjs",
    ]);

    const explicitConcurrency = buildNodeTestArgs(
      ["--test-concurrency", "2", "test/args.test.mjs"],
      {
        env: {},
        availableParallelism: 16,
        allFiles: sample,
        classify,
      },
    );
    assert.deepEqual(explicitConcurrency.args, [
      "--import",
      "./test/setup.mjs",
      "--test",
      "--test-concurrency",
      "2",
      "test/args.test.mjs",
    ]);
  });

  test("CLI exits 2 with clear message on conflicting flags or bad AIAND_TEST_CONCURRENCY", () => {
    const conflict = spawnSync(process.execPath, [RUNNER, "--unit", "--integration"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(conflict.status, 2);
    assert.match(conflict.stderr, /Cannot combine --unit and --integration/);

    const badEnv = spawnSync(process.execPath, [RUNNER, "test/args.test.mjs"], {
      cwd: REPO_ROOT,
      env: { ...process.env, AIAND_TEST_CONCURRENCY: "0" },
      encoding: "utf8",
    });
    assert.equal(badEnv.status, 2);
    assert.match(badEnv.stderr, /Invalid AIAND_TEST_CONCURRENCY/);
  });

  test("CLI executes a targeted test file cleanly through test/setup.mjs", () => {
    const res = spawnSync(process.execPath, [RUNNER, "test/args.test.mjs"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
  });
});
