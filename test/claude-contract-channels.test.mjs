import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveClaudeCodeContractMatrix } from "../scripts/claude-contract/channels.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, "scripts", "claude-contract", "channels.mjs");
const ADAPTER_SOURCE = readFileSync(join(ROOT, "src", "agents", "claude", "adapter.ts"), "utf8");
const SAMPLE_ADAPTER = 'export const CLAUDE_CODE_VERSION = "2.1.312";\n';

describe("Claude Code contract channel resolver", () => {
  test("stable resolves CLAUDE_CODE_VERSION and ignores npm's stable tag", () => {
    const matrix = resolveClaudeCodeContractMatrix({
      adapterSource: SAMPLE_ADAPTER,
      distTags: { stable: "9.9.9", latest: "2.2.0" },
    });
    assert.deepEqual(matrix[0], { channel: "stable", version: "2.1.312" });
  });

  test("latest resolves npm's latest published release", () => {
    const matrix = resolveClaudeCodeContractMatrix({
      adapterSource: SAMPLE_ADAPTER,
      distTags: { latest: "2.2.5" },
    });
    assert.deepEqual(matrix[1], { channel: "latest", version: "2.2.5" });
  });

  test("next resolves the published prerelease channel", () => {
    const matrix = resolveClaudeCodeContractMatrix({
      adapterSource: SAMPLE_ADAPTER,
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
      adapterSource: SAMPLE_ADAPTER,
      distTags: { latest: "2.2.5" },
    });
    assert.deepEqual(matrix, [
      { channel: "stable", version: "2.1.312" },
      { channel: "latest", version: "2.2.5" },
    ]);
  });

  test("missing installer pin or latest channel fails closed", () => {
    assert.throws(
      () =>
        resolveClaudeCodeContractMatrix({
          adapterSource: "export const OTHER = '1.0.0';\n",
          distTags: { latest: "2.2.5" },
        }),
      /CLAUDE_CODE_VERSION/,
    );
    assert.throws(
      () =>
        resolveClaudeCodeContractMatrix({
          adapterSource: SAMPLE_ADAPTER,
          distTags: {},
        }),
      /latest/,
    );
    assert.throws(
      () =>
        resolveClaudeCodeContractMatrix({
          adapterSource: SAMPLE_ADAPTER,
          distTags: { latest: "   " },
        }),
      /latest/,
    );
  });

  test("a present but empty next channel fails instead of being skipped", () => {
    assert.throws(
      () =>
        resolveClaudeCodeContractMatrix({
          adapterSource: SAMPLE_ADAPTER,
          distTags: { latest: "2.2.5", next: "" },
        }),
      /next/,
    );
    assert.throws(
      () =>
        resolveClaudeCodeContractMatrix({
          adapterSource: SAMPLE_ADAPTER,
          distTags: { latest: "2.2.5", next: null },
        }),
      /next/,
    );
  });

  test("rejects non-semver versions and ignores commented CLAUDE_CODE_VERSION lines", () => {
    assert.throws(
      () =>
        resolveClaudeCodeContractMatrix({
          adapterSource: SAMPLE_ADAPTER,
          distTags: { latest: "1.0.0; echo pwn" },
        }),
      /semantic version/,
    );
    assert.throws(
      () =>
        resolveClaudeCodeContractMatrix({
          adapterSource: SAMPLE_ADAPTER,
          distTags: { latest: "2.2.5", next: "2.3.0 $(id)" },
        }),
      /semantic version/,
    );
    const commented = [
      '// export const CLAUDE_CODE_VERSION = "9.9.9";',
      '/* export const CLAUDE_CODE_VERSION = "8.8.8"; */',
      SAMPLE_ADAPTER,
    ].join("\n");
    const matrix = resolveClaudeCodeContractMatrix({
      adapterSource: commented,
      distTags: { latest: "2.2.5" },
    });
    assert.deepEqual(matrix[0], { channel: "stable", version: "2.1.312" });
  });

  test("the matrix CLI emits GitHub matrix JSON from local fixtures", () => {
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
      const expected = resolveClaudeCodeContractMatrix({
        adapterSource: ADAPTER_SOURCE,
        distTags: { stable: "0.0.1", latest: "2.4.0", next: "2.5.0-beta.1" },
      });
      assert.deepEqual(JSON.parse(out), { include: expected });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
