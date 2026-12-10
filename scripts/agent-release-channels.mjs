#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { COPILOT_VERSION } from "../dist/agents/copilot/adapter.js";
import { JOUZU_VERSION } from "../dist/agents/jouzu/adapter.js";
import { PI_VERSION } from "../dist/agents/pi/adapter.js";

const AGENTS = new Map([
  ["pi", { packageName: "@earendil-works/pi-coding-agent", stable: PI_VERSION }],
  ["jouzu", { packageName: "jouzu", stable: JOUZU_VERSION }],
  ["copilot", { packageName: "@github/copilot", stable: COPILOT_VERSION }],
]);
const CHANNELS = new Set(["stable", "latest", "next"]);
// SemVer 2.0.0, including prerelease and build identifiers, with no ranges or prefixes.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function isMissingDistTag(error) {
  if (error?.code === "E404") return true;
  const text = [error?.message, error?.stderr, error?.stdout].filter(Boolean).join("\n");
  return /npm error code E404|No match found for (?:dist-tag|version)|No matching version found/i.test(
    text,
  );
}

function defaultNpmView(packageName, tag) {
  try {
    const output = execFileSync("npm", ["view", `${packageName}@${tag}`, "version"], {
      encoding: "utf8",
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return output.trim() === "" ? null : output;
  } catch (error) {
    if (isMissingDistTag(error)) return null;
    throw error;
  }
}

/** Resolve one pinned or npm-selected agent release without falling back between channels. */
export function resolveAgentRelease(agent, channel, npmView = defaultNpmView) {
  const selected = AGENTS.get(agent);
  if (!selected) throw new Error(`unknown agent: ${agent}`);
  if (!CHANNELS.has(channel)) throw new Error(`unknown channel: ${channel}`);

  const { packageName } = selected;
  if (channel === "stable") {
    return { agent, packageName, channel, version: selected.stable };
  }

  const output = npmView(packageName, channel);
  if (output === null) {
    if (channel === "next") return null;
    throw new Error(`${packageName}@latest is unavailable`);
  }
  const version = typeof output === "string" ? output.trim() : "";
  if (!SEMVER.test(version)) {
    throw new Error(
      `${packageName}@${channel} did not return one exact semantic version: ${JSON.stringify(output)}`,
    );
  }
  return { agent, packageName, channel, version };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 2) {
      throw new Error("usage: agent-release-channels.mjs <pi|jouzu|copilot> <stable|latest|next>");
    }
    const release = resolveAgentRelease(...args);
    if (release) process.stdout.write(`${release.version}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`agent-release-channels: ${message}\n`);
    process.exitCode = 1;
  }
}
