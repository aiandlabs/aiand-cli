#!/usr/bin/env node

import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { OMP_VERSION, ompPinnedAssetSha256, ompReleaseAsset } from "../dist/agents/omp/install.js";

const CHANNELS = new Set(["stable", "latest", "next"]);
const RELEASE_DOWNLOADS = "https://github.com/can1357/oh-my-pi/releases/download";
// SemVer 2.0.0, including prerelease and build identifiers, with no ranges or prefixes.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function releaseDescriptor(channel, metadata, asset) {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    throw new Error(`Oh My Pi ${channel} release metadata is not an object`);
  }
  const tag = metadata.tag_name;
  if (typeof tag !== "string" || !tag.startsWith("v")) {
    throw new Error(`Oh My Pi release tag is not v followed by one exact semantic version: ${tag}`);
  }
  const version = tag.slice(1);
  // `$` also matches immediately before a final newline; compare the complete
  // match so metadata cannot smuggle a second line into an otherwise valid tag.
  if (SEMVER.exec(version)?.[0] !== version) {
    throw new Error(`Oh My Pi release tag is not v followed by one exact semantic version: ${tag}`);
  }
  if (!Array.isArray(metadata.assets)) {
    throw new Error(`Oh My Pi release ${tag} has no asset list`);
  }

  const binaries = metadata.assets.filter((candidate) => candidate?.name === asset);
  const checksums = metadata.assets.filter((candidate) => candidate?.name === "SHA256SUMS.txt");
  if (binaries.length !== 1) {
    throw new Error(`Oh My Pi release ${tag} must contain exactly one ${asset} asset`);
  }
  if (checksums.length !== 1) {
    throw new Error(`Oh My Pi release ${tag} must contain exactly one SHA256SUMS.txt asset`);
  }
  const assetUrl = binaries[0]?.browser_download_url;
  const checksumUrl = checksums[0]?.browser_download_url;
  if (typeof assetUrl !== "string" || assetUrl.trim() === "") {
    throw new Error(`Oh My Pi release ${tag} has no download URL for ${asset}`);
  }
  if (typeof checksumUrl !== "string" || checksumUrl.trim() === "") {
    throw new Error(`Oh My Pi release ${tag} has no download URL for SHA256SUMS.txt`);
  }

  return {
    channel,
    version,
    tag,
    asset,
    assetUrl,
    checksumUrl,
    pinnedSha256: null,
  };
}

function publishedTime(metadata) {
  if (typeof metadata?.published_at !== "string") return null;
  const time = Date.parse(metadata.published_at);
  return Number.isFinite(time) ? time : null;
}

/** Resolve a pinned or GitHub-selected Oh My Pi release without channel fallback. */
export async function resolveOmpRelease(
  channel,
  {
    platform = process.platform,
    arch = process.arch,
    apiBaseUrl = "https://api.github.com/repos/can1357/oh-my-pi",
    downloadBaseUrl = RELEASE_DOWNLOADS,
    fetchImpl = fetch,
  } = {},
) {
  if (!CHANNELS.has(channel)) throw new Error(`unknown channel: ${channel}`);
  const asset = ompReleaseAsset(platform, arch);

  if (channel === "stable") {
    const base = `${downloadBaseUrl.replace(/\/+$/, "")}/v${OMP_VERSION}`;
    return {
      channel,
      version: OMP_VERSION,
      tag: `v${OMP_VERSION}`,
      asset,
      assetUrl: `${base}/${asset}`,
      checksumUrl: `${base}/SHA256SUMS.txt`,
      pinnedSha256: ompPinnedAssetSha256(platform, arch),
    };
  }

  const suffix = channel === "latest" ? "/releases/latest" : "/releases?per_page=100";
  const response = await fetchImpl(`${apiBaseUrl.replace(/\/+$/, "")}${suffix}`);
  if (!response.ok) {
    throw new Error(`Oh My Pi ${channel} release request failed with HTTP ${response.status}`);
  }
  const metadata = await response.json();

  if (channel === "latest") {
    if (metadata === null) throw new Error("Oh My Pi latest release is unavailable");
    return releaseDescriptor(channel, metadata, asset);
  }
  if (!Array.isArray(metadata)) {
    throw new Error("Oh My Pi next release metadata is not an array");
  }

  let selected = null;
  let selectedTime = -Infinity;
  for (const candidate of metadata) {
    if (candidate?.draft === true || candidate?.prerelease !== true) continue;
    const time = publishedTime(candidate);
    if (time !== null && time > selectedTime) {
      selected = candidate;
      selectedTime = time;
    }
  }
  return selected === null ? null : releaseDescriptor(channel, selected, asset);
}

/** Download and verify one selected release asset before making it executable. */
export async function downloadOmpReleaseAsset(release, { directory, fetchImpl = fetch } = {}) {
  const checksumResponse = await fetchImpl(release.checksumUrl);
  if (!checksumResponse.ok) {
    throw new Error(
      `Oh My Pi ${release.channel} checksum request failed with HTTP ${checksumResponse.status}`,
    );
  }
  const checksumText = await checksumResponse.text();
  const lines = checksumText.split(/\r?\n/).filter((line) => line.trim() !== "");
  const selectedLines = lines.filter((line) => {
    const fields = line.trim().split(/[ \t]+/);
    return fields.at(-1)?.replace(/^\*/, "") === release.asset;
  });
  const checksumRow =
    selectedLines.length === 1 ? /^([0-9a-fA-F]{64}) ([ *])(.+)$/.exec(selectedLines[0]) : null;
  if (checksumRow?.[3] !== release.asset) {
    throw new Error(
      `Oh My Pi ${release.channel} SHA256SUMS.txt must contain exactly one well-formed row for ${release.asset}`,
    );
  }

  const assetResponse = await fetchImpl(release.assetUrl);
  if (!assetResponse.ok) {
    throw new Error(
      `Oh My Pi ${release.channel} asset request failed with HTTP ${assetResponse.status}`,
    );
  }
  const bytes = Buffer.from(await assetResponse.arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== checksumRow[1].toLowerCase()) {
    throw new Error(`Oh My Pi ${release.channel} asset SHA-256 does not match SHA256SUMS.txt`);
  }
  if (release.channel === "stable" && sha256 !== release.pinnedSha256) {
    throw new Error(`Oh My Pi stable asset SHA-256 does not match pinnedSha256`);
  }

  const binaryPath = resolve(directory, release.asset);
  mkdirSync(directory, { recursive: true });
  writeFileSync(binaryPath, bytes, { flag: "wx", mode: 0o755 });
  chmodSync(binaryPath, 0o755);
  return { binaryPath, sha256 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length < 1 || args.length > 2) {
      throw new Error("usage: omp-release-channels.mjs <stable|latest|next> [api-base-url]");
    }
    const [channel, apiBaseUrl] = args;
    const release = await resolveOmpRelease(channel, { apiBaseUrl });
    process.stdout.write(`${JSON.stringify(release)}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`omp-release-channels: ${message}\n`);
    process.exitCode = 1;
  }
}
