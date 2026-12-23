import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";

const {
  PREBUILT_PLATFORMS,
  nextVersion,
  cutRelease,
  prebuiltReleaseManifest,
  readReleaseAsset,
  readVerifiedRelease,
  readChangeNotes,
  releaseNotes,
  nextChannelVersion,
  compareVersions,
  stableDistTag,
  releaseBranchAllows,
} = await import("../scripts/release.mjs");

const CHANGELOG = `# Changelog

## [Unreleased]

### Fixed

- A fix.

## [0.2.0] - 2026-09-24

- Older.
`;

const ROOT = join(import.meta.dirname, "..");

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "aiand-release-notes-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function symlinkOrSkip(t, target, path, type) {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch (error) {
    if (process.platform === "win32" && (error.code === "EPERM" || error.code === "EACCES")) {
      t.skip("creating a symlink requires a privilege on Windows");
      return false;
    }
    throw error;
  }
}

function stagePrebuiltInputs(directory, version) {
  const inputs = [
    `aiand-cli-${version}.tgz`,
    "install.sh",
    "install.ps1",
    "aiand-darwin-arm64",
    "aiand-darwin-x64",
    "aiand-linux-x64",
    "aiand-linux-arm64",
    "aiand-win32-x64.exe",
    "aiand-win32-arm64.exe",
  ];
  for (const [index, name] of inputs.entries()) {
    writeFileSync(join(directory, name), `prebuilt asset ${index}: ${name}\n`);
  }
  return inputs;
}

describe("prebuiltReleaseManifest", () => {
  test("PREBUILT_PLATFORMS covers all 6 standalone release targets including win32-arm64 and is frozen", () => {
    assert.deepEqual(PREBUILT_PLATFORMS, [
      ["darwin-arm64", "aiand-darwin-arm64"],
      ["darwin-x64", "aiand-darwin-x64"],
      ["linux-x64", "aiand-linux-x64"],
      ["linux-arm64", "aiand-linux-arm64"],
      ["win32-x64", "aiand-win32-x64.exe"],
      ["win32-arm64", "aiand-win32-arm64.exe"],
    ]);
    assert.equal(Object.isFrozen(PREBUILT_PLATFORMS), true);
    for (const entry of PREBUILT_PLATFORMS) assert.equal(Object.isFrozen(entry), true);
  });

  test("returns the complete asset list and deterministic lowercase SHA256SUMS", (t) => {
    const directory = temporaryDirectory(t);
    const inputs = stagePrebuiltInputs(directory, "1.2.3");

    const { assets, sha256sums } = prebuiltReleaseManifest(directory, "1.2.3");

    assert.deepEqual(assets, [...inputs, "SHA256SUMS"]);
    const expectedLines = inputs.map((name) => {
      const digest = createHash("sha256")
        .update(readFileSync(join(directory, name)))
        .digest("hex");
      return `${digest}  ${name}`;
    });
    assert.deepEqual(sha256sums.split("\n"), [...expectedLines, ""]);
    assert.equal(sha256sums, `${expectedLines.join("\n")}\n`);
  });

  test("rejects missing, unexpected, and wrong-version release inputs", (t) => {
    const invalidVersion = temporaryDirectory(t);
    stagePrebuiltInputs(invalidVersion, "1.2.3");
    assert.throws(() => prebuiltReleaseManifest(invalidVersion, "1.2.3-rc.1"), /x\.y\.z/);
    assert.throws(() => prebuiltReleaseManifest(invalidVersion, "1.2.3\n"), /x\.y\.z/);

    const missing = temporaryDirectory(t);
    stagePrebuiltInputs(missing, "1.2.3");
    rmSync(join(missing, "install.sh"));
    assert.throws(() => prebuiltReleaseManifest(missing, "1.2.3"), /install\.sh/);

    const unexpected = temporaryDirectory(t);
    stagePrebuiltInputs(unexpected, "1.2.3");
    writeFileSync(join(unexpected, "unexpected.txt"), "not a release asset\n");
    assert.throws(
      () => prebuiltReleaseManifest(unexpected, "1.2.3"),
      /unexpected release asset: unexpected\.txt/,
    );

    const wrongVersion = temporaryDirectory(t);
    stagePrebuiltInputs(wrongVersion, "1.2.3");
    writeFileSync(join(wrongVersion, "aiand-cli-9.9.9.tgz"), "ambiguous tarball\n");
    assert.throws(
      () => prebuiltReleaseManifest(wrongVersion, "1.2.3"),
      /unexpected release asset: aiand-cli-9\.9\.9\.tgz/,
    );
  });

  test("rejects a non-file asset and ignores only SHA256SUMS on retry", (t) => {
    const directoryInput = temporaryDirectory(t);
    stagePrebuiltInputs(directoryInput, "1.2.3");
    rmSync(join(directoryInput, "aiand-linux-x64"));
    mkdirSync(join(directoryInput, "aiand-linux-x64"));
    assert.throws(
      () => prebuiltReleaseManifest(directoryInput, "1.2.3"),
      /aiand-linux-x64.*not a regular file/,
    );

    const retry = temporaryDirectory(t);
    stagePrebuiltInputs(retry, "1.2.3");
    const expected = prebuiltReleaseManifest(retry, "1.2.3");
    writeFileSync(join(retry, "SHA256SUMS"), "stale contents are ignored\n");
    assert.deepEqual(prebuiltReleaseManifest(retry, "1.2.3"), expected);
    assert.equal(readFileSync(join(retry, "SHA256SUMS"), "utf8"), "stale contents are ignored\n");
  });

  test("rejects a symbolic link in place of a release asset", (t) => {
    const directory = temporaryDirectory(t);
    stagePrebuiltInputs(directory, "1.2.3");
    rmSync(join(directory, "install.ps1"));
    if (!symlinkOrSkip(t, "install.sh", join(directory, "install.ps1"), "file")) return;
    assert.throws(
      () => prebuiltReleaseManifest(directory, "1.2.3"),
      /install\.ps1.*not a regular file/,
    );
  });

  test("rejects a staging path reached through a symbolic link", (t) => {
    const directory = temporaryDirectory(t);
    const parent = join(directory, "parent");
    mkdirSync(parent);
    const nested = join(parent, "assets");
    mkdirSync(nested);
    stagePrebuiltInputs(nested, "1.2.3");
    if (!symlinkOrSkip(t, parent, join(directory, "alias"), "dir")) return;
    assert.throws(
      () => prebuiltReleaseManifest(join(directory, "alias", "assets"), "1.2.3"),
      /symbolic links/,
    );
  });

  test("rejects an input with a second hard link", (t) => {
    const directory = temporaryDirectory(t);
    stagePrebuiltInputs(directory, "1.2.3");
    const outside = temporaryDirectory(t);
    linkSync(join(directory, "aiand-linux-arm64"), join(outside, "other-name"));
    assert.throws(
      () => prebuiltReleaseManifest(directory, "1.2.3"),
      /aiand-linux-arm64 has 2 hard links; stage a copy with exactly one/,
    );
  });

  test("requires every platform's prebuilt, win32-arm64 included", (t) => {
    for (const [, name] of PREBUILT_PLATFORMS) {
      const directory = temporaryDirectory(t);
      stagePrebuiltInputs(directory, "1.2.3");
      rmSync(join(directory, name));
      assert.throws(
        () => prebuiltReleaseManifest(directory, "1.2.3"),
        (error) => error.message.includes(name),
        `${name} must be required`,
      );
    }
  });

  test("accepts inputs that were chmodded or moved after their last write", (t) => {
    const directory = temporaryDirectory(t);
    const staging = temporaryDirectory(t);
    stagePrebuiltInputs(directory, "1.2.3");
    const expected = prebuiltReleaseManifest(directory, "1.2.3");
    chmodSync(join(directory, "aiand-darwin-arm64"), 0o755);
    chmodSync(join(directory, "install.sh"), 0o755);
    renameSync(join(directory, "aiand-linux-x64"), join(staging, "aiand-linux-x64"));
    renameSync(join(staging, "aiand-linux-x64"), join(directory, "aiand-linux-x64"));
    assert.deepEqual(prebuiltReleaseManifest(directory, "1.2.3"), expected);
  });

  test("the prebuilt-sums command prints the manifest and reports invalid staging", (t) => {
    const directory = temporaryDirectory(t);
    const script = fileURLToPath(new URL("../scripts/release.mjs", import.meta.url));
    const { version } = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    stagePrebuiltInputs(directory, version);
    const { sha256sums } = prebuiltReleaseManifest(directory, version);
    const run = () =>
      spawnSync(process.execPath, [script, "prebuilt-sums", directory], { encoding: "utf8" });

    const success = run();
    assert.equal(success.status, 0, success.stderr);
    assert.equal(success.stdout, sha256sums);
    assert.equal(success.stderr, "");
    assert.equal(existsSync(join(directory, "SHA256SUMS")), false);

    // Explicit version argument overrides package.json (used when staging a release).
    const explicitDir = temporaryDirectory(t);
    stagePrebuiltInputs(explicitDir, "9.8.7");
    const explicitRun = spawnSync(
      process.execPath,
      [script, "prebuilt-sums", explicitDir, "9.8.7"],
      {
        encoding: "utf8",
      },
    );
    assert.equal(explicitRun.status, 0, explicitRun.stderr);
    assert.equal(explicitRun.stdout, prebuiltReleaseManifest(explicitDir, "9.8.7").sha256sums);

    writeFileSync(join(directory, "unexpected.txt"), "invalid staging\n");
    const invalid = run();
    assert.notEqual(invalid.status, 0);
    assert.equal(invalid.stdout, "");
    assert.match(invalid.stderr, /^release: unexpected release asset: unexpected\.txt/);
    assert.equal(existsSync(join(directory, "SHA256SUMS")), false);

    rmSync(join(directory, "unexpected.txt"));
    writeFileSync(join(directory, "##[error]masked"), "invalid staging\n");
    const escaped = run();
    assert.notEqual(escaped.status, 0);
    assert.equal(escaped.stdout, "");
    assert.equal(escaped.stderr.includes("##["), false);
    assert.match(escaped.stderr, /\\u0023\\u0023\\u005berror\]masked/);
    assert.equal(existsSync(join(directory, "SHA256SUMS")), false);

    // Reject extra arguments to prebuilt-sums and prebuilt-platforms.
    const extraSumsArg = spawnSync(
      process.execPath,
      [script, "prebuilt-sums", explicitDir, "9.8.7", "extra"],
      { encoding: "utf8" },
    );
    assert.notEqual(extraSumsArg.status, 0);
    const extraPlatformsArg = spawnSync(process.execPath, [script, "prebuilt-platforms", "extra"], {
      encoding: "utf8",
    });
    assert.notEqual(extraPlatformsArg.status, 0);
  });

  test("rejects a FIFO in place of a release asset without blocking", (t) => {
    if (process.platform === "win32") {
      t.skip("mkfifo is POSIX-only");
      return;
    }
    const directory = temporaryDirectory(t);
    stagePrebuiltInputs(directory, "1.2.3");
    const fifo = join(directory, "aiand-win32-arm64.exe");
    rmSync(fifo);
    const made = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
    if (made.error || made.status !== 0) {
      t.skip("mkfifo unavailable");
      return;
    }
    assert.throws(
      () => prebuiltReleaseManifest(directory, "1.2.3"),
      /aiand-win32-arm64\.exe is not a regular file/,
    );
  });

  // #248
  test("readReleaseAsset rejects path traversal, unsafe names, symlinked roots, and oversized files", (t) => {
    const parent = temporaryDirectory(t);
    const root = join(parent, "stage");
    mkdirSync(root);
    writeFileSync(join(parent, "secret.txt"), "outside\n");
    mkdirSync(join(root, "nested"));
    writeFileSync(join(root, "nested", "inner.txt"), "nested\n");
    writeFileSync(join(root, "install.sh"), "ok\n");

    // Path traversal, subdirectories, dot segments, ADS/colon, NUL, and non-strings.
    for (const bad of [
      "../secret.txt",
      "..\\secret.txt",
      "/etc/passwd",
      "nested/inner.txt",
      ".",
      "..",
      "",
      "install.sh\0.txt",
      "install.sh:stream",
      null,
      undefined,
      123,
    ]) {
      assert.throws(
        () => readReleaseAsset(root, bad),
        /invalid release asset name:/,
        `expected rejection for ${String(bad)}`,
      );
    }

    // Error messages escape GitHub Actions workflow commands and control chars.
    assert.throws(
      () => readReleaseAsset(root, "::error::injected\x1b[31m"),
      (error) =>
        error.message.includes("\\u003a\\u003aerror\\u003a\\u003ainjected\\u001b[31m") &&
        !error.message.includes("::") &&
        !error.message.includes("\x1b"),
    );

    // Non-directory root is refused.
    assert.throws(
      () => readReleaseAsset(join(root, "install.sh"), "install.sh"),
      /must be a directory/,
    );

    // Symlinked root (direct and via parent) is refused even when called directly.
    const linkedRoot = join(parent, "linked-stage");
    if (symlinkOrSkip(t, root, linkedRoot, "dir")) {
      assert.throws(() => readReleaseAsset(linkedRoot, "install.sh"), /symbolic links/);
    }

    // Size cap rejects files exceeding maxBytes (and accepts exact boundary).
    writeFileSync(join(root, "sized.bin"), Buffer.alloc(128, 0x41));
    assert.equal(readReleaseAsset(root, "sized.bin", true, { maxBytes: 128 }).length, 128);
    assert.throws(
      () => readReleaseAsset(root, "sized.bin", true, { maxBytes: 127 }),
      /release asset sized\.bin exceeds maximum size of 127 bytes/,
    );
    assert.throws(
      () => readReleaseAsset(root, "sized.bin", true, { maxBytes: -1 }),
      /invalid release asset size limit/,
    );

    // Default SHA256SUMS cap (1 MiB) rejects oversized SHA256SUMS.
    writeFileSync(join(root, "SHA256SUMS"), Buffer.alloc(1024 * 1024 + 1, 0x61));
    assert.throws(
      () => readReleaseAsset(root, "SHA256SUMS", true),
      /release asset SHA256SUMS exceeds maximum size/,
    );

    // Streaming mode hashes assets without buffering every file in memory.
    const releaseDir = temporaryDirectory(t);
    stagePrebuiltInputs(releaseDir, "1.2.3");
    const streamed = readVerifiedRelease(releaseDir, "1.2.3", { includeFiles: false });
    const buffered = readVerifiedRelease(releaseDir, "1.2.3");
    assert.equal(streamed.sha256sums, buffered.sha256sums);
    assert.deepEqual(streamed.assets, buffered.assets);
    assert.equal(streamed.files.size, 0);
    assert.equal(buffered.files.size, buffered.assets.length - 1);
  });
});

describe("nextVersion", () => {
  test("bumps each part and resets the lower ones", () => {
    assert.equal(nextVersion("1.2.3", "patch"), "1.2.4");
    assert.equal(nextVersion("1.2.3", "minor"), "1.3.0");
    assert.equal(nextVersion("1.2.3", "major"), "2.0.0");
  });
  test("takes an explicit x.y.z", () => {
    assert.equal(nextVersion("1.2.3", "1.4.0"), "1.4.0");
  });
  test("rejects anything else", () => {
    assert.throws(() => nextVersion("1.2.3", "next"), /expected major\|minor\|patch or x\.y\.z/);
    assert.throws(() => nextVersion("1.2.3-rc.1", "patch"), /is not x\.y\.z/);
  });
});

describe("nextChannelVersion", () => {
  // 2026-11-28T09:05:03Z
  const AT = Date.UTC(2026, 10, 28, 9, 5, 3) / 1000;
  const SHA = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";

  test("is the next patch, the commit's UTC time, and the short sha", () => {
    assert.equal(nextChannelVersion("0.8.0", AT, SHA), "0.8.1-next.20261128090503.g1a2b3c4");
  });
  test("sorts above the current release and below every next one", () => {
    const next = nextChannelVersion("0.8.0", AT, SHA);
    assert.ok(compareVersions(next, "0.8.0") > 0);
    assert.ok(compareVersions(next, "0.8.1") < 0);
    assert.ok(compareVersions(next, "0.9.0") < 0);
  });
  test("a later commit sorts above an earlier one", () => {
    const earlier = nextChannelVersion("0.8.0", AT, SHA);
    const later = nextChannelVersion("0.8.0", AT + 1, "f".repeat(40));
    assert.ok(compareVersions(later, earlier) > 0);
  });
  test("is the same for the same commit, so a re-run asks for the same version", () => {
    assert.equal(nextChannelVersion("0.8.0", AT, SHA), nextChannelVersion("0.8.0", AT, SHA));
  });
  test("is valid semver when the short sha is all digits with a leading zero", () => {
    const version = nextChannelVersion("0.8.0", AT, "0123456789".repeat(4));
    assert.equal(version, "0.8.1-next.20261128090503.g0123456");
    // No numeric prerelease identifier may start with 0.
    for (const id of version.split("-")[1].split(".")) assert.doesNotMatch(id, /^0\d+$/);
  });
  test("rejects a bad commit time or sha, and a version that is not x.y.z", () => {
    assert.throws(() => nextChannelVersion("0.8.0", 0, SHA), /commit time/);
    assert.throws(() => nextChannelVersion("0.8.0", AT, "not-a-sha"), /git sha/);
    assert.throws(() => nextChannelVersion("0.8.1-next.1.gabc1234", AT, SHA), /is not x\.y\.z/);
  });
  test("refuses a commit dated more than an hour ahead of now", () => {
    const now = AT * 1000;
    assert.equal(
      nextChannelVersion("0.8.0", AT + 3600, SHA, now),
      "0.8.1-next.20261128100503.g1a2b3c4",
    );
    assert.throws(() => nextChannelVersion("0.8.0", AT + 3601, SHA, now), /in the future/);
    const farOff = Date.UTC(9999, 11, 31, 23, 59, 59) / 1000;
    assert.throws(() => nextChannelVersion("0.8.0", farOff, SHA), /in the future/);
  });
  test("the CLI prints a next version for this checkout", () => {
    const run = spawnSync(process.execPath, ["scripts/release.mjs", "next-version"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout.trim(), /^\d+\.\d+\.\d+-next\.\d{14}\.g[0-9a-f]{7}$/);
  });
});

describe("compareVersions", () => {
  test("follows semver precedence", () => {
    const ordered = [
      "0.8.0",
      "0.8.1-next.20261128090503.g1a2b3c4",
      "0.8.1-next.20261128090504.g0000000",
      "0.8.1",
      "0.10.0",
      "1.0.0-rc.1",
      "1.0.0",
    ];
    for (let i = 0; i < ordered.length - 1; i++) {
      assert.ok(
        compareVersions(ordered[i], ordered[i + 1]) < 0,
        `${ordered[i]} < ${ordered[i + 1]}`,
      );
      assert.ok(
        compareVersions(ordered[i + 1], ordered[i]) > 0,
        `${ordered[i + 1]} > ${ordered[i]}`,
      );
    }
    assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
  });
  test("the CLI's is-newer exits 0 only when the first sorts above the second", () => {
    const isNewer = (a, b) =>
      spawnSync(process.execPath, ["scripts/release.mjs", "is-newer", a, b], { cwd: ROOT }).status;
    assert.equal(isNewer("0.8.1-next.2.gabcdef0", "0.8.1-next.1.gabcdef0"), 0);
    assert.equal(isNewer("0.8.1-next.1.gabcdef0", "0.8.1-next.1.gabcdef0"), 1);
    assert.equal(isNewer("0.8.0", "0.8.1-next.1.gabcdef0"), 1);
  });
});

describe("stableDistTag", () => {
  test("is latest unless npm's latest is a newer major, or when none is published yet", () => {
    assert.equal(stableDistTag("0.8.1", "0.8.0"), "latest");
    assert.equal(stableDistTag("0.8.1", "0.8.1"), "latest");
    assert.equal(stableDistTag("1.2.5", "1.3.0"), "latest");
    assert.equal(stableDistTag("10.0.0", "2.0.0"), "latest");
    assert.equal(stableDistTag("0.8.1", ""), "latest");
    assert.equal(stableDistTag("0.8.1", undefined), "latest");
  });
  test("is latest-<major> only when npm's latest is a newer major, so latest never moves back", () => {
    assert.equal(stableDistTag("1.2.5", "2.0.0"), "latest-1");
    assert.equal(stableDistTag("1.4.2", "2.0.0"), "latest-1");
    assert.equal(stableDistTag("2.0.0", "10.0.0"), "latest-2");
  });
  test("refuses a non-x.y.z release version or an unparseable npm latest", () => {
    assert.throws(() => stableDistTag("0.8.1-next.1.gabcdef0", "0.8.0"), /x\.y\.z/);
    assert.throws(() => stableDistTag("1.2.5", "not-a-version"), /is not a version/);
  });
});

describe("releaseBranchAllows", () => {
  test("main releases any version", () => {
    assert.ok(releaseBranchAllows("main", "0.8.1"));
    assert.ok(releaseBranchAllows("main", "2.0.0"));
  });
  test("release/<major>.x releases only its own major", () => {
    assert.ok(releaseBranchAllows("release/1.x", "1.0.0"));
    assert.ok(releaseBranchAllows("release/1.x", "1.4.2"));
    assert.ok(!releaseBranchAllows("release/1.x", "2.0.0"));
    assert.ok(!releaseBranchAllows("release/1.x", "0.8.1"));
  });
  test("no other branch releases", () => {
    assert.ok(!releaseBranchAllows("release/v1.0.1", "1.0.1"));
    assert.ok(!releaseBranchAllows("feature/x", "1.0.1"));
  });
});

describe("readChangeNotes", () => {
  test("groups entries by category and keeps filename order within categories", (t) => {
    const directory = temporaryDirectory(t);
    writeFileSync(
      join(directory, "20-second.md"),
      `### Fixed

- Second fix.

### Added

- Second addition.

### Removed

- Second removal.

### Changed

- Second change.
`,
    );
    writeFileSync(
      join(directory, "10-first.md"),
      `### Removed

- First removal.

### Changed

- First change.

### Added

- First addition.

### Fixed

- First fix.
`,
    );

    assert.deepEqual(readChangeNotes(directory), {
      files: [join(directory, "10-first.md"), join(directory, "20-second.md")],
      body: `### Added

- First addition.
- Second addition.

### Changed

- First change.
- Second change.

### Fixed

- First fix.
- Second fix.

### Removed

- First removal.
- Second removal.`,
    });
  });

  test("returns an empty collection when there are no Markdown notes", (t) => {
    const directory = temporaryDirectory(t);
    writeFileSync(join(directory, "notes.txt"), "### Added\n\n- Not Markdown.\n");

    assert.deepEqual(readChangeNotes(directory), { files: [], body: "" });
    assert.deepEqual(readChangeNotes(join(directory, "missing")), { files: [], body: "" });
  });

  test("rejects unknown headings and notes without entries", (t) => {
    const directory = temporaryDirectory(t);
    const note = join(directory, "invalid.md");
    writeFileSync(note, "### Deprecated\n\n- An entry.\n");
    assert.throws(() => readChangeNotes(directory), /unknown heading/i);

    writeFileSync(note, "### Added\n\nNo release-note entries here.\n");
    assert.throws(() => readChangeNotes(directory), /no release-note entries/i);
  });

  test("reports the exact Markdown files to consume", (t) => {
    const directory = temporaryDirectory(t);
    writeFileSync(join(directory, "b-second.md"), "### Fixed\n\n- Second.\n");
    writeFileSync(join(directory, "a-first.md"), "### Added\n\n- First.\n");
    writeFileSync(join(directory, "ignored.txt"), "### Added\n\n- Ignored.\n");
    mkdirSync(join(directory, "directory.md"));

    const notes = readChangeNotes(directory);
    assert.deepEqual(notes.files, [join(directory, "a-first.md"), join(directory, "b-second.md")]);
    assert.equal(notes.body, "### Added\n\n- First.\n\n### Fixed\n\n- Second.");
  });
});

describe("cutRelease", () => {
  test("dates the Unreleased entries and leaves an empty Unreleased above", () => {
    const cut = cutRelease(CHANGELOG, "", "0.2.1", "2026-10-01");
    assert.match(
      cut,
      /## \[Unreleased\]\n\n## \[0\.2\.1\] - 2026-10-01\n\n### Fixed\n\n- A fix\.\n\n## \[0\.2\.0\]/,
    );
    assert.equal(releaseNotes(cut, "0.2.1"), "### Fixed\n\n- A fix.");
    assert.equal(releaseNotes(cut, "Unreleased"), "");
  });
  test("renders pending notes when legacy Unreleased is empty", () => {
    const changelog = `# Changelog

## [Unreleased]

## [0.2.0] - 2026-09-24

- Older.
`;
    const pending = "### Added\n\n- A pending addition.";
    const cut = cutRelease(changelog, pending, "0.2.1", "2026-10-01");

    assert.equal(releaseNotes(cut, "Unreleased"), "");
    assert.equal(releaseNotes(cut, "0.2.1"), pending);
  });
  test("combines legacy Unreleased entries with pending notes without changing released sections", () => {
    const cut = cutRelease(
      CHANGELOG,
      "\n### Added\n\n- A pending addition.\n",
      "0.2.1",
      "2026-10-01",
    );

    assert.equal(
      releaseNotes(cut, "0.2.1"),
      "### Fixed\n\n- A fix.\n\n### Added\n\n- A pending addition.",
    );
    const released = CHANGELOG.slice(CHANGELOG.indexOf("## [0.2.0]"));
    assert.ok(cut.endsWith(released));
  });
  test("refuses when neither legacy nor pending notes have entries", () => {
    const cut = cutRelease(CHANGELOG, "", "0.2.1", "2026-10-01");
    assert.throws(() => cutRelease(cut, "", "0.2.2", "2026-10-02"), /has no entries to release/);
  });
  test("refuses a version that already has a section", () => {
    assert.throws(
      () => cutRelease(CHANGELOG, "", "0.2.0", "2026-10-01"),
      /already has a \[0\.2\.0\] section/,
    );
  });
  test("refuses a changelog without Unreleased", () => {
    assert.throws(
      () => cutRelease("# Changelog\n", "", "0.2.1", "2026-10-01"),
      /no ## \[Unreleased\] section/,
    );
  });
});

describe("releaseNotes", () => {
  test("returns null for a missing version", () => {
    assert.equal(releaseNotes(CHANGELOG, "9.9.9"), null);
  });
  test("the real CHANGELOG has notes for the package.json version", () => {
    const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
    const { version } = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    assert.ok(releaseNotes(changelog, version), `CHANGELOG.md needs a [${version}] section`);
    assert.notEqual(
      releaseNotes(changelog, "Unreleased"),
      null,
      "CHANGELOG.md needs an [Unreleased] section",
    );
  });
});
