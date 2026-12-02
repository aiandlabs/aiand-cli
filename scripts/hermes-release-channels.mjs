#!/usr/bin/env node

import { pathToFileURL } from "node:url";
import { HERMES_COMMIT, HERMES_INSTALL_SHA256 } from "../dist/agents/hermes/install.js";

const CHANNELS = new Set(["stable", "latest"]);
const RAW_INSTALLERS = "https://raw.githubusercontent.com/NousResearch/hermes-agent";
const COMMIT_SHA = /^[0-9a-f]{40}$/;

function releaseDescriptor(channel, commit) {
  return {
    channel,
    commit,
    installerUrl: `${RAW_INSTALLERS}/${commit}/scripts/install.sh`,
    installerSha256: channel === "stable" ? HERMES_INSTALL_SHA256 : null,
  };
}

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Resolve a pinned or main-head Hermes installer without channel fallback. */
export async function resolveHermesRelease(
  channel,
  { apiBaseUrl = "https://api.github.com/repos/NousResearch/hermes-agent", fetchImpl = fetch } = {},
) {
  if (!CHANNELS.has(channel)) throw new Error(`unknown channel: ${channel}`);
  if (channel === "stable") return releaseDescriptor(channel, HERMES_COMMIT);

  let response;
  try {
    response = await fetchImpl(`${apiBaseUrl.replace(/\/+$/, "")}/commits/main`);
  } catch (error) {
    throw new Error(`Hermes ${channel} commit request failed: ${message(error)}`, {
      cause: error,
    });
  }
  if (!response || typeof response.ok !== "boolean") {
    throw new Error(`Hermes ${channel} commit request returned no response`);
  }
  if (!response.ok) {
    throw new Error(`Hermes ${channel} commit request failed with HTTP ${response.status}`);
  }

  let metadata;
  try {
    metadata = await response.json();
  } catch (error) {
    throw new Error(`Hermes ${channel} main-head metadata is not valid JSON`, { cause: error });
  }
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    throw new Error(`Hermes ${channel} main-head metadata is not an object`);
  }
  const sha = metadata.sha;
  // `$` also matches immediately before a final newline; compare the complete
  // match so metadata cannot add another line to an otherwise valid commit.
  if (typeof sha !== "string" || COMMIT_SHA.exec(sha)?.[0] !== sha) {
    throw new Error(`Hermes ${channel} main head has no exact lowercase 40-character sha`);
  }
  return releaseDescriptor(channel, sha);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length < 1 || args.length > 2) {
      throw new Error("usage: hermes-release-channels.mjs <stable|latest> [api-base-url]");
    }
    const [channel, apiBaseUrl] = args;
    const release = await resolveHermesRelease(channel, { apiBaseUrl });
    process.stdout.write(`${JSON.stringify(release)}\n`);
  } catch (error) {
    process.stderr.write(`hermes-release-channels: ${message(error)}\n`);
    process.exitCode = 1;
  }
}
