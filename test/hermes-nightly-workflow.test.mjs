import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const WORKFLOW_PATH = join(ROOT, ".github", "workflows", "hermes-nightly.yml");
const WORKFLOW = readFileSync(WORKFLOW_PATH, "utf8");

describe("Hermes nightly workflow", () => {
  test("Hermes nightly selects exactly independent stable and latest commit legs", () => {
    assert.match(WORKFLOW, /^\s*schedule:\s*$/m);
    assert.match(WORKFLOW, /cron:\s*["'][^"']+\s+\*\s+\*\s+\*["']/);
    assert.match(WORKFLOW, /^\s*workflow_dispatch:\s*$/m);
    assert.doesNotMatch(WORKFLOW, /^\s*pull_request:/m);
    assert.match(WORKFLOW, /permissions:\s*\n\s*contents:\s*read/);
    assert.match(WORKFLOW, /fail-fast:\s*false/);
    assert.match(WORKFLOW, /channel:\s*\[stable,\s*latest\]/);
    assert.doesNotMatch(WORKFLOW, /channel:.*\bnext\b/);
    assert.doesNotMatch(WORKFLOW, /continue-on-error/);

    const resolverCalls = WORKFLOW.match(/node\s+scripts\/hermes-release-channels\.mjs/g) ?? [];
    assert.equal(resolverCalls.length, 1, "resolver must be called exactly once per leg");
    assert.match(WORKFLOW, /GITHUB_STEP_SUMMARY/);
    assert.match(WORKFLOW, /installer_url=/);
    assert.match(WORKFLOW, /--commit\s+"\$COMMIT"/);
  });

  test("Hermes nightly verifies stable and runs the unchanged offline smoke for both resolved commits", () => {
    assert.match(WORKFLOW, /if\s+\[\s+"\$CHANNEL"\s*=\s*"stable"\s*\];\s*then/);
    assert.match(WORKFLOW, /test\s+-n\s+"\$INSTALLER_SHA256"/);
    assert.match(WORKFLOW, /sha256sum\s+-c\s+-/);
    assert.match(
      WORKFLOW,
      /--commit\s+"\$COMMIT"\s+--non-interactive\s+--skip-browser\s+--skip-computer-use/,
    );
    assert.match(
      WORKFLOW,
      /PATH="\$PATH:\$HOME\/\.local\/bin"\s+node\s+scripts\/hermes-smoke\.mjs/,
    );
    assert.match(WORKFLOW, /set\s+-euo\s+pipefail/);
    assert.doesNotMatch(WORKFLOW, /AIAND_API_KEY/);
    assert.doesNotMatch(WORKFLOW, /^\s*environment:\s*live\b/m);
    assert.match(
      WORKFLOW,
      /uses:\s*actions\/checkout@[0-9a-f]{40}/,
      "checkout action must be SHA-pinned",
    );
    assert.match(
      WORKFLOW,
      /uses:\s*actions\/setup-node@[0-9a-f]{40}/,
      "setup-node action must be SHA-pinned",
    );
  });
});
