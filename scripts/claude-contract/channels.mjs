#!/usr/bin/env node

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const DEFAULT_ADAPTER_PATH = join(ROOT, "src", "agents", "claude", "adapter.ts");
// SemVer 2.0.0, with no shell metacharacters, ranges, or whitespace.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const CLAUDE_CODE_VERSION_LINE_RE =
  /^export\s+const\s+CLAUDE_CODE_VERSION\s*=\s*["']([^"']+)["']\s*;(?:\s*\/\/[^\n]*)?$/gm;

function stripBlockComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "");
}

function exactSemver(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (!SEMVER.test(trimmed)) {
    throw new Error(`${label} must be an exact semantic version: ${JSON.stringify(value)}`);
  }
  return trimmed;
}

/**
 * Resolve the Claude Code contract matrix from the adapter's pinned installer
 * version (`stable`) and npm's `dist-tags` (`latest` and optional `next`).
 */
export function resolveClaudeCodeContractMatrix({ adapterSource, distTags }) {
  if (typeof adapterSource !== "string") {
    throw new Error("adapterSource must be a string");
  }
  const matches = [...stripBlockComments(adapterSource).matchAll(CLAUDE_CODE_VERSION_LINE_RE)];
  if (matches.length !== 1) {
    throw new Error(
      `CLAUDE_CODE_VERSION in src/agents/claude/adapter.ts must appear exactly once (found ${matches.length})`,
    );
  }
  const stable = exactSemver(matches[0][1], "CLAUDE_CODE_VERSION in src/agents/claude/adapter.ts");

  if (distTags === null || typeof distTags !== "object" || Array.isArray(distTags)) {
    throw new Error("npm dist-tags must be an object");
  }
  const latest = exactSemver(distTags.latest, "npm dist-tag latest");

  const entries = [
    { channel: "stable", version: stable },
    { channel: "latest", version: latest },
  ];
  if (Object.hasOwn(distTags, "next")) {
    const next = exactSemver(distTags.next, "npm dist-tag next");
    entries.push({ channel: "next", version: next });
  }
  return entries;
}

function readRegularAdapterFile(adapterPath = DEFAULT_ADAPTER_PATH, root = ROOT) {
  const stat = lstatSync(adapterPath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${adapterPath} must be a regular file, not a symlink`);
  }
  const realRoot = realpathSync(root);
  const realFile = realpathSync(adapterPath);
  const rel = relative(realRoot, realFile);
  if (rel.startsWith("..") || rel === "") {
    throw new Error(`${adapterPath} resolves outside the repository root`);
  }
  return readFileSync(realFile, "utf8");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 1) {
      throw new Error("usage: channels.mjs <dist-tags.json>");
    }
    const adapterSource = readRegularAdapterFile();
    const distTags = JSON.parse(readFileSync(args[0], "utf8"));
    const include = resolveClaudeCodeContractMatrix({ adapterSource, distTags });
    process.stdout.write(`${JSON.stringify({ include })}\n`);
  } catch (error) {
    process.stderr.write(
      `claude-contract-channels: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
