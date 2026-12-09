#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { CODEX_VERSION } from "../dist/agents/codex/adapter.js";
import { OPENCODE_VERSION } from "../dist/agents/opencode/adapter.js";

const AGENTS = {
  opencode: { packageName: "opencode-ai", stableVersion: OPENCODE_VERSION },
  codex: { packageName: "@openai/codex", stableVersion: CODEX_VERSION },
};
const ABSENT_NEXT_SKIP = "npm dist-tag next is absent";
// SemVer 2.0.0, including prerelease and build identifiers, with no ranges or shell metacharacters.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function npmDistTags(packageName) {
  const stdout = execFileSync("npm", ["view", packageName, "dist-tags", "--json"], {
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  return JSON.parse(stdout);
}

/** Build the stable, latest, and next descriptors from one npm metadata lookup. */
export function selectReleaseChannels({ agent, packageName, stableVersion, distTags }) {
  if (distTags === null || typeof distTags !== "object" || Array.isArray(distTags)) {
    throw new Error("npm dist-tags must be an object");
  }

  const { latest } = distTags;
  if (typeof latest !== "string" || latest.trim() === "" || !SEMVER.test(latest)) {
    throw new Error("npm dist-tag latest must be an exact semantic version");
  }

  const channels = [
    { agent, channel: "stable", packageName, version: stableVersion, skip: null },
    { agent, channel: "latest", packageName, version: latest, skip: null },
  ];
  if (!Object.hasOwn(distTags, "next")) {
    channels.push({
      agent,
      channel: "next",
      packageName,
      version: null,
      skip: ABSENT_NEXT_SKIP,
    });
    return channels;
  }

  const { next } = distTags;
  if (typeof next !== "string" || next.trim() === "" || !SEMVER.test(next)) {
    throw new Error("npm dist-tag next must be an exact semantic version when present");
  }
  channels.push({ agent, channel: "next", packageName, version: next, skip: null });
  return channels;
}

/** Resolve an agent's adapter pin and npm channels, optionally through a local lookup stub. */
export function resolveReleaseChannels(agent, { npmView = npmDistTags } = {}) {
  if (!Object.hasOwn(AGENTS, agent)) throw new Error(`unknown agent: ${String(agent)}`);
  const { packageName, stableVersion } = AGENTS[agent];
  return selectReleaseChannels({
    agent,
    packageName,
    stableVersion,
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
