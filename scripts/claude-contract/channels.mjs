#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { CLAUDE_CODE_VERSION } from "../../dist/agents/claude/adapter.js";
import { selectReleaseChannels } from "../release-channels.mjs";

/**
 * Resolve the Claude Code contract matrix from the adapter's pinned installer
 * version (`stable`) and npm's `dist-tags` (`latest` and optional `next`),
 * delegating validation and selection to `scripts/release-channels.mjs`.
 */
export function resolveClaudeCodeContractMatrix({ stableVersion = CLAUDE_CODE_VERSION, distTags }) {
  const channels = selectReleaseChannels({
    agent: "claude",
    packageName: "@anthropic-ai/claude-code",
    stableVersion,
    distTags,
    nextTag: "next",
  });
  return channels
    .filter((entry) => entry.version !== null)
    .map(({ channel, version }) => ({ channel, version }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 1) {
      throw new Error("usage: channels.mjs <dist-tags.json>");
    }
    const distTags = JSON.parse(readFileSync(args[0], "utf8"));
    const include = resolveClaudeCodeContractMatrix({ distTags });
    process.stdout.write(`${JSON.stringify({ include })}\n`);
  } catch (error) {
    process.stderr.write(
      `claude-contract-channels: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
