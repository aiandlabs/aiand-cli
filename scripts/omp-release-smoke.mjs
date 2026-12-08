#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { linkSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadOmpReleaseAsset, resolveOmpRelease } from "./omp-release-channels.mjs";

const args = process.argv.slice(2);
if (args.length < 1 || args.length > 3) {
  process.stderr.write(
    "omp-release-smoke: usage: omp-release-smoke.mjs <stable|latest|next> [api-base-url] [download-base-url]\n",
  );
  process.exitCode = 1;
} else {
  const [channel, apiBaseUrl, downloadBaseUrl] = args;
  const smoke = join(dirname(fileURLToPath(import.meta.url)), "omp-smoke.mjs");
  const directory = mkdtempSync(join(tmpdir(), "aiand-omp-release-smoke-"));
  try {
    const release = await resolveOmpRelease(channel, { apiBaseUrl, downloadBaseUrl });
    if (release === null) {
      process.stdout.write("SKIP Oh My Pi next: no published prerelease is available\n");
    } else {
      const { binaryPath, sha256 } = await downloadOmpReleaseAsset(release, { directory });
      process.stdout.write(
        `Oh My Pi release: channel=${release.channel} version=${release.version} asset=${release.asset} sha256=${sha256}\n`,
      );
      // `omp on` detects `omp` by name. Put a second hard link to these verified
      // bytes first on PATH without copying them or inheriting another leg's pin.
      const commandName = process.platform === "win32" ? "omp.exe" : "omp";
      linkSync(binaryPath, join(directory, commandName));
      const result = spawnSync(process.execPath, [smoke], {
        env: {
          ...process.env,
          OMP_SMOKE_BIN: binaryPath,
          PATH: `${directory}${delimiter}${process.env.PATH ?? ""}`,
        },
        stdio: "inherit",
      });
      if (result.error) throw result.error;
      if (result.signal) throw new Error(`Oh My Pi smoke exited with signal ${result.signal}`);
      if (result.status !== 0) process.exitCode = result.status ?? 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`omp-release-smoke: ${message}\n`);
    process.exitCode = 1;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
