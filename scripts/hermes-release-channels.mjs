#!/usr/bin/env node

import { pathToFileURL } from "node:url";
import { HERMES_COMMIT, HERMES_INSTALL_SHA256 } from "../dist/agents/hermes/install.js";

const CHANNELS = new Set(["stable", "latest"]);
const DEFAULT_API_BASE_URL = "https://api.github.com/repos/NousResearch/hermes-agent";
const DEFAULT_GIT_REFS_URL =
  "https://github.com/NousResearch/hermes-agent.git/info/refs?service=git-upload-pack";
const RAW_INSTALLERS = "https://raw.githubusercontent.com/NousResearch/hermes-agent";
const COMMIT_SHA = /^[0-9a-f]{40}$/;

function parseMainRef(bytes) {
  let offset = 0;
  while (offset + 4 <= bytes.length) {
    const lenHex = bytes.subarray(offset, offset + 4).toString("ascii");
    if (!/^[0-9a-f]{4}$/i.test(lenHex)) break;
    const len = Number.parseInt(lenHex, 16);
    if (len === 0) {
      offset += 4;
      continue;
    }
    if (len < 4 || offset + len > bytes.length) break;
    const payload = bytes
      .subarray(offset + 4, offset + len)
      .toString("utf8")
      .replace(/\r?\n$/, "");
    const refPart = payload.split("\0", 1)[0];
    if (refPart.endsWith(" refs/heads/main")) {
      const sha = refPart.slice(0, -" refs/heads/main".length);
      if (COMMIT_SHA.exec(sha)?.[0] === sha) return sha;
    }
    offset += len;
  }
  return null;
}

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
  { apiBaseUrl = DEFAULT_API_BASE_URL, fetchImpl = fetch, gitRefsUrl } = {},
) {
  if (!CHANNELS.has(channel)) throw new Error(`unknown channel: ${channel}`);
  if (channel === "stable") return releaseDescriptor(channel, HERMES_COMMIT);

  let response;
  try {
    const base = apiBaseUrl.replace(/\/+$/, "");
    let isGitHubApi = false;
    try {
      isGitHubApi = new URL(base).origin === "https://api.github.com";
    } catch {
      isGitHubApi = false;
    }
    const token = isGitHubApi ? process.env.GITHUB_TOKEN || process.env.GH_TOKEN : undefined;
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "aiand-cli",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    response = await fetchImpl(`${base}/commits/main`, { headers });
  } catch (error) {
    throw new Error(`Hermes ${channel} commit request failed: ${message(error)}`, {
      cause: error,
    });
  }
  if (!response || typeof response.ok !== "boolean") {
    throw new Error(`Hermes ${channel} commit request returned no response`);
  }
  if (!response.ok) {
    const fallbackUrl =
      gitRefsUrl ??
      (apiBaseUrl === DEFAULT_API_BASE_URL && fetchImpl === fetch
        ? DEFAULT_GIT_REFS_URL
        : undefined);
    if ((response.status === 403 || response.status === 429) && fallbackUrl) {
      let refsResponse;
      try {
        refsResponse = await fetchImpl(fallbackUrl, {
          headers: { "User-Agent": "aiand-cli" },
        });
      } catch (error) {
        throw new Error(
          `Hermes ${channel} commit request failed with HTTP ${response.status} and git info/refs fallback failed: ${message(error)}`,
          { cause: error },
        );
      }
      if (!refsResponse || typeof refsResponse.ok !== "boolean" || !refsResponse.ok) {
        throw new Error(
          `Hermes ${channel} commit request failed with HTTP ${response.status} (git info/refs fallback HTTP ${refsResponse?.status ?? "error"})`,
        );
      }
      const sha = parseMainRef(Buffer.from(await refsResponse.arrayBuffer()));
      if (typeof sha === "string" && COMMIT_SHA.exec(sha)?.[0] === sha) {
        return releaseDescriptor(channel, sha);
      }
      throw new Error(
        `Hermes ${channel} git info/refs returned no exact lowercase 40-character sha`,
      );
    }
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
