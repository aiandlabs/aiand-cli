import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { CLAUDE_CODE_VERSION } from "../dist/agents/claude/adapter.js";
import { resolveClaudeCodeContractMatrix } from "../scripts/claude-contract/channels.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, "scripts", "claude-contract", "channels.mjs");

describe("Claude Code contract channel resolver", () => {
  test("stable resolves CLAUDE_CODE_VERSION and ignores npm's stable tag", () => {
    const matrix = resolveClaudeCodeContractMatrix({
      stableVersion: "2.1.312",
      distTags: { stable: "9.9.9", latest: "2.2.0" },
    });
    assert.deepEqual(matrix[0], { channel: "stable", version: "2.1.312" });
  });

  test("latest resolves npm's latest published release", () => {
    const matrix = resolveClaudeCodeContractMatrix({
      stableVersion: "2.1.312",
      distTags: { latest: "2.2.5" },
    });
    assert.deepEqual(matrix[1], { channel: "latest", version: "2.2.5" });
  });

  test("next resolves the published prerelease channel", () => {
    const matrix = resolveClaudeCodeContractMatrix({
      stableVersion: "2.1.312",
      distTags: { latest: "2.2.5", next: "2.3.0-rc.1" },
    });
    assert.deepEqual(matrix, [
      { channel: "stable", version: "2.1.312" },
      { channel: "latest", version: "2.2.5" },
      { channel: "next", version: "2.3.0-rc.1" },
    ]);
  });

  test("an absent next tag is the only skipped channel", () => {
    const matrix = resolveClaudeCodeContractMatrix({
      stableVersion: "2.1.312",
      distTags: { latest: "2.2.5" },
    });
    assert.deepEqual(matrix, [
      { channel: "stable", version: "2.1.312" },
      { channel: "latest", version: "2.2.5" },
    ]);
  });

  test("invalid installer pin or missing latest channel fails closed", () => {
    assert.throws(
      () =>
        resolveClaudeCodeContractMatrix({
          stableVersion: "not-a-semver",
          distTags: { latest: "2.2.5" },
        }),
      /stableVersion/,
    );
    assert.throws(
      () =>
        resolveClaudeCodeContractMatrix({
          stableVersion: "2.1.312",
          distTags: {},
        }),
      /latest/,
    );
    assert.throws(
      () =>
        resolveClaudeCodeContractMatrix({
          stableVersion: "2.1.312",
          distTags: { latest: "   " },
        }),
      /latest/,
    );
  });

  test("a present but empty next channel fails instead of being skipped", () => {
    assert.throws(
      () =>
        resolveClaudeCodeContractMatrix({
          stableVersion: "2.1.312",
          distTags: { latest: "2.2.5", next: "" },
        }),
      /next/,
    );
    assert.throws(
      () =>
        resolveClaudeCodeContractMatrix({
          stableVersion: "2.1.312",
          distTags: { latest: "2.2.5", next: null },
        }),
      /next/,
    );
  });

  test("rejects non-semver versions for latest and next", () => {
    assert.throws(
      () =>
        resolveClaudeCodeContractMatrix({
          stableVersion: "2.1.312",
          distTags: { latest: "1.0.0; echo pwn" },
        }),
      /semantic version/,
    );
    assert.throws(
      () =>
        resolveClaudeCodeContractMatrix({
          stableVersion: "2.1.312",
          distTags: { latest: "2.2.5", next: "2.3.0 $(id)" },
        }),
      /semantic version/,
    );
  });

  test("the matrix CLI emits GitHub matrix JSON from local fixtures using CLAUDE_CODE_VERSION", () => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-claude-channels-"));
    try {
      const fixture = join(dir, "dist-tags.json");
      writeFileSync(
        fixture,
        JSON.stringify({ stable: "0.0.1", latest: "2.4.0", next: "2.5.0-beta.1" }),
      );
      const env = {
        ...process.env,
        HOME: join(dir, "home"),
        AIAND_HOME: join(dir, "home"),
        AIAND_CONFIG_DIR: join(dir, "cfg"),
      };
      delete env.AIAND_API_KEY;
      const out = execFileSync(process.execPath, [CLI, fixture], {
        cwd: ROOT,
        env,
        encoding: "utf8",
      });
      assert.deepEqual(JSON.parse(out), {
        include: [
          { channel: "stable", version: CLAUDE_CODE_VERSION },
          { channel: "latest", version: "2.4.0" },
          { channel: "next", version: "2.5.0-beta.1" },
        ],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
