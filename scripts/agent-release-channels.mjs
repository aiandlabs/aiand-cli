#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { COPILOT_VERSION } from "../dist/agents/copilot/adapter.js";
import { JOUZU_VERSION } from "../dist/agents/jouzu/adapter.js";
import { PI_VERSION } from "../dist/agents/pi/adapter.js";
import { resolveWindowsCommand } from "../dist/cli/win-spawn.js";
import { isExactSemver } from "./release-channels.mjs";

const AGENTS = new Map([
  ["pi", { packageName: "@earendil-works/pi-coding-agent", stable: PI_VERSION, nextTag: "next" }],
  ["jouzu", { packageName: "jouzu", stable: JOUZU_VERSION, nextTag: "next" }],
  ["copilot", { packageName: "@github/copilot", stable: COPILOT_VERSION, nextTag: "prerelease" }],
]);
const CHANNELS = new Set(["stable", "latest", "next"]);

function isMissingDistTag(error) {
  if (error?.code === "E404") return true;
  const text = [error?.message, error?.stderr, error?.stdout].filter(Boolean).join("\n");
  return /npm error code E404|No match found for (?:dist-tag|version)|No matching version found/i.test(
    text,
  );
}

function defaultNpmView(packageName, tag) {
  const args = ["view", `${packageName}@${tag}`, "version"];
  const options = {
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  };
  try {
    let output;
    if (process.platform === "win32") {
      const resolved = resolveWindowsCommand("npm", args, process.env);
      if (resolved === null) {
        throw Object.assign(new Error("spawn npm ENOENT"), { code: "ENOENT" });
      }
      output = execFileSync(resolved.command, resolved.args, {
        ...options,
        env: resolved.env ?? process.env,
        windowsVerbatimArguments: resolved.verbatim,
      });
    } else {
      output = execFileSync("npm", args, options);
    }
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

  const distTag = channel === "next" ? selected.nextTag : channel;
  const output = npmView(packageName, distTag);
  if (output === null) {
    if (channel === "next") return null;
    throw new Error(`${packageName}@latest is unavailable`);
  }
  const version = typeof output === "string" ? output.trim() : "";
  if (!isExactSemver(version)) {
    throw new Error(
      `${packageName}@${distTag} did not return one exact semantic version: ${JSON.stringify(output)}`,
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
