#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { CLAUDE_CODE_VERSION } from "../dist/agents/claude/adapter.js";
import { CODEX_VERSION } from "../dist/agents/codex/adapter.js";
import { OPENCODE_VERSION } from "../dist/agents/opencode/adapter.js";

const AGENTS = {
  claude: {
    packageName: "@anthropic-ai/claude-code",
    stableVersion: CLAUDE_CODE_VERSION,
    nextTag: "next",
  },
  opencode: {
    packageName: "@opencode/cli",
    stableVersion: OPENCODE_VERSION,
    nextTag: "next",
  },
  codex: {
    packageName: "@openai/codex",
    stableVersion: CODEX_VERSION,
    nextTag: "alpha",
  },
};

// SemVer 2.0.0, including prerelease and build identifiers, with no ranges or shell metacharacters.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Return true iff `value` is one exact SemVer 2.0.0 string with no trailing newline or whitespace. */
export function isExactSemver(value) {
  return typeof value === "string" && SEMVER.exec(value)?.[0] === value;
}

function npmDistTags(packageName) {
  const stdout = execFileSync("npm", ["view", packageName, "dist-tags", "--json"], {
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  return JSON.parse(stdout);
}

/** Build the stable, latest, and next descriptors from one npm metadata lookup. */
export function selectReleaseChannels({
  agent,
  packageName,
  stableVersion,
  distTags,
  nextTag = "next",
}) {
  if (!isExactSemver(stableVersion)) {
    throw new Error("stableVersion must be an exact semantic version");
  }
  if (distTags === null || typeof distTags !== "object" || Array.isArray(distTags)) {
    throw new Error("npm dist-tags must be an object");
  }

  const { latest } = distTags;
  if (!isExactSemver(latest)) {
    throw new Error("npm dist-tag latest must be an exact semantic version");
  }

  const channels = [
    { agent, channel: "stable", packageName, version: stableVersion, skip: null },
    { agent, channel: "latest", packageName, version: latest, skip: null },
  ];
  if (!Object.hasOwn(distTags, nextTag)) {
    channels.push({
      agent,
      channel: "next",
      packageName,
      version: null,
      skip: `npm dist-tag ${nextTag} is absent`,
    });
    return channels;
  }

  const next = distTags[nextTag];
  if (!isExactSemver(next)) {
    throw new Error(`npm dist-tag ${nextTag} must be an exact semantic version when present`);
  }
  channels.push({ agent, channel: "next", packageName, version: next, skip: null });
  return channels;
}

/** Resolve an agent's adapter pin and npm channels, optionally through a local lookup stub. */
export function resolveReleaseChannels(agent, { npmView = npmDistTags } = {}) {
  if (!Object.hasOwn(AGENTS, agent)) throw new Error(`unknown agent: ${String(agent)}`);
  const { packageName, stableVersion, nextTag } = AGENTS[agent];
  return selectReleaseChannels({
    agent,
    packageName,
    stableVersion,
    nextTag,
    distTags: npmView(packageName),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const channels = resolveReleaseChannels(process.argv[2]);
    process.stdout.write(`${JSON.stringify(channels, null, 2)}\n`);
  } catch (error) {
    console.error(`release-channels: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
