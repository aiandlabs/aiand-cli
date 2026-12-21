// Installs on a network that reaches neither GitHub nor registry.npmjs.org:
// through company mirrors (the npm config's registry, and --mirror), and from
// an offline bundle (--from) with no network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { readLinuxPolicy } from "../dist/policy.js";
import { buildOfflineBundles } from "../scripts/offline-bundle.mjs";
import { PREBUILT_PLATFORMS } from "../scripts/release.mjs";
import { CLOSED_URL } from "./helpers.mjs";
import {
  caseDir,
  controlledNodePath,
  HAS_BASH,
  hostPrebuiltAssetName,
  INSTALLER_DIR,
  leftovers,
  newReleaseDouble,
  PWSH,
  prebuiltFixtureBytes,
  publishToDouble,
  runInstaller,
  seedInstall,
  sha256,
  stubTarball,
} from "./installer-fixtures.mjs";

// Constrained Language Mode support for the rest of install.ps1 (its stderr
// writer, temp folder and file writes) is the managed-Windows change; until
// that is in this checkout, only this file's own code could be held to it.
const PS1_CLM_READY = readFileSync(join(INSTALLER_DIR, "install.ps1"), "utf8").includes(
  "$script:FullLanguage",
);
const HOSTS = [
  ["install.sh", "sh", HAS_BASH ? false : "no bash on PATH"],
  ["install.ps1", "ps1", PWSH ? false : "no pwsh on PATH"],
  // How AppLocker and App Control for Business run a script they have not approved.
  [
    "install.ps1 (Constrained Language Mode)",
    "ps1-clm",
    !PWSH
      ? "no pwsh on PATH"
      : PS1_CLM_READY
        ? false
        : "install.ps1 here predates its Constrained Language Mode support",
  ],
];

let double;
before(async () => {
  double = await newReleaseDouble();
});
after(() => double.close());

let counter = 0;
const nextVersion = () => `20.${++counter}.0`;
const installDir = (home) => join(home, ".aiand", "cli");
const installedVersion = (home) =>
  JSON.parse(readFileSync(join(installDir(home), "package.json"), "utf8")).version;
const HOST_PLATFORM = `${process.platform}-${process.arch}`;

// Any request an offline install makes would land on the double and be counted.
const watchedEnv = () => ({
  AIAND_INSTALL_RELEASES_URL: `${double.base}/rel`,
  AIAND_INSTALL_NPM_REGISTRY: `${double.base}/npm`,
});

test("installers contain no AIAND_INSTALL_POLICY_PATH references", () => {
  for (const name of ["install.sh", "install.ps1"]) {
    const source = readFileSync(join(INSTALLER_DIR, name), "utf8");
    assert.equal(
      source.includes("AIAND_INSTALL_POLICY_PATH"),
      false,
      `${name} must not reference AIAND_INSTALL_POLICY_PATH`,
    );
  }
});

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

const replaceOnce = (source, before, replacement) => {
  assert.equal(source.split(before).length, 2, `expected one fixture replacement: ${before}`);
  return source.replace(before, replacement);
};

/**
 * A real installer copy with only its managed-file fixture relocated. The copy
 * always takes the JSON-file branch, and the file's actual test-user uid takes
 * root's place in the otherwise unchanged ownership check.
 */
function relocatedPolicyFixture(kind, dir, settings = {}) {
  const sh = kind === "sh";
  const name = sh ? "install.sh" : "install.ps1";
  const installerPath = join(dir, `relocated-${name}`);
  const policy = join(dir, "managed-policy.json");
  writeFileSync(policy, JSON.stringify(settings));
  const owner = String(statSync(policy).uid);
  let source = readFileSync(join(INSTALLER_DIR, name), "utf8");
  if (sh) {
    const quote = `'${policy.replaceAll("'", "'\\''")}'`;
    const fixedCase = /case "\$\(uname -s\)" in(\s+)Linux\) file='\/etc\/aiand\/policy\.json' ;;/;
    assert.ok(fixedCase.test(source), "found install.sh's fixed managed JSON policy location");
    source = source.replace(
      fixedCase,
      (_match, indentation) => `case 'Linux' in${indentation}Linux) file=${quote} ;;`,
    );
    source = replaceOnce(
      source,
      `if [[ "\${owner}" != 0 ]]; then`,
      `if [[ "\${owner}" != ${owner} ]]; then`,
    );
  } else {
    source = replaceOnce(
      source,
      "$file = ''\n    if ($env:OS -eq 'Windows_NT') {",
      "$file = ''\n    if ($false) {",
    );
    source = replaceOnce(
      source,
      "} elseif (Test-Path -LiteralPath '/Library/Managed Preferences' -PathType Container) {",
      "} elseif ($false) {",
    );
    const quotedPolicy = `'${policy.replaceAll("'", "''")}'`;
    source = replaceOnce(source, "$file = '/etc/aiand/policy.json'", `$file = ${quotedPolicy}`);
    source = replaceOnce(
      source,
      "if ([string]$owner -ne '0')",
      `if ([string]$owner -ne '${owner}')`,
    );
  }
  writeFileSync(installerPath, source);
  return { installerPath, policy };
}

/** A release directory as publish.yml stages it, with all 6 platform prebuilts. */
function stageRelease(dir, version, { omitPrebuilt = null } = {}) {
  const release = join(dir, `release-${version}`);
  mkdirSync(release, { recursive: true });
  const files = {
    [`aiand-cli-${version}.tgz`]: stubTarball(version),
    "install.sh": readFileSync(join(INSTALLER_DIR, "install.sh")),
    "install.ps1": readFileSync(join(INSTALLER_DIR, "install.ps1")),
  };
  const hostAsset = hostPrebuiltAssetName();
  for (const [, name] of PREBUILT_PLATFORMS) {
    if (name === omitPrebuilt) continue;
    files[name] =
      name === hostAsset
        ? prebuiltFixtureBytes(version)
        : Buffer.from(`prebuilt stub ${version}: ${name}\n`);
  }
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(release, name), bytes);
  writeFileSync(
    join(release, "SHA256SUMS"),
    Object.entries(files)
      .map(([name, bytes]) => `${sha256(bytes)}  ${name}\n`)
      .join(""),
  );
  return release;
}

/** Unpack a bundle the way an administrator would: unzip for a .zip, tar otherwise. */
function extract(archive, destination) {
  const zip = archive.endsWith(".zip");
  const hasUnzip = zip && !spawnSync("unzip", ["-v"], { encoding: "utf8" }).error;
  const [command, args] = hasUnzip
    ? ["unzip", ["-q", archive, "-d", destination]]
    : ["tar", ["-xf", archive, "-C", destination]];
  const result = spawnSync(command, args, { encoding: "utf8" });
  assert.equal(result.status, 0, `${archive}: ${result.stderr}`);
}

/** Build every bundle for `version`; returns the host's archive and its unpacked copy. */
function hostBundle(dir, version, options) {
  const out = join(dir, `bundles-${version}`);
  const built = buildOfflineBundles(stageRelease(dir, version, options), out);
  const archive = built.find(({ name }) => name.includes(HOST_PLATFORM));
  assert.ok(archive, `a bundle for ${HOST_PLATFORM}`);
  const unpacked = join(dir, `unpacked-${version}`);
  mkdirSync(unpacked, { recursive: true });
  extract(join(out, archive.name), unpacked);
  const top = archive.name.replace(/\.(tar\.gz|zip)$/, "");
  return { archive: join(out, archive.name), directory: join(unpacked, top) };
}

for (const [file, kind, skip] of HOSTS) {
  test(`${file} --from installs an offline bundle with Node and makes no request`, {
    skip,
  }, async () => {
    const c = caseDir();
    try {
      const version = nextVersion();
      const bundle = hostBundle(c.dir, version);
      const before = double.requests.length;
      const run = await runInstaller(kind, c.dir, {
        args: ["--from", bundle.archive],
        env: watchedEnv(),
      });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(installedVersion(run.home), version);
      assert.match(run.stderr, /against the offline bundle's SHA256SUMS/);
      assert.deepEqual(double.requests.slice(before), [], "an offline install makes no request");
      assert.deepEqual(leftovers(run.home), []);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} --from without Node installs the bundle's prebuilt and makes no request`, {
    skip,
  }, async () => {
    const c = caseDir();
    try {
      const version = nextVersion();
      const bundle = hostBundle(c.dir, version);
      const fixture = controlledNodePath(c.dir);
      const before = double.requests.length;
      const run = await runInstaller(kind, c.dir, {
        args: ["--from", bundle.archive],
        env: { ...watchedEnv(), ...fixture.env },
        path: fixture.path,
      });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(installedVersion(run.home), version);
      assert.match(run.stderr, /prebuilt @aiand\/cli .* against the offline bundle's SHA256SUMS/);
      assert.deepEqual(double.requests.slice(before), []);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} --from a bundle with no prebuilt says what this machine needs`, {
    skip,
  }, async () => {
    const c = caseDir();
    try {
      const version = nextVersion();
      // An older or custom offline directory whose SHA256SUMS omits the host prebuilt.
      const missingFromSums = stageRelease(c.dir, version, {
        omitPrebuilt: hostPrebuiltAssetName(),
      });
      const fixture = controlledNodePath(c.dir);
      const run = await runInstaller(kind, c.dir, {
        args: ["--from", missingFromSums],
        env: { ...watchedEnv(), ...fixture.env },
        path: fixture.path,
      });
      assert.notEqual(run.status, 0);
      assert.match(
        run.stderr,
        /has no aiand-.*the prebuilt this machine needs without Node 22\.21/,
      );

      // Another platform's bundle lists the host prebuilt in SHA256SUMS, but does not hold it.
      const out = join(c.dir, `bundles-other-${version}`);
      const built = buildOfflineBundles(stageRelease(join(c.dir, "full"), version), out);
      const other = built.find(({ name }) => !name.includes(HOST_PLATFORM));
      assert.ok(other, "found another platform's bundle");
      const wrongPlatform = await runInstaller(kind, c.dir, {
        args: ["--from", join(out, other.name)],
        env: { ...watchedEnv(), ...fixture.env },
        path: fixture.path,
      });
      assert.notEqual(wrongPlatform.status, 0);
      assert.match(wrongPlatform.stderr, /lists aiand-.* in its SHA256SUMS but does not hold it/);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} --from reads the Windows .zip bundle as well as a .tar.gz`, { skip }, async () => {
    const c = caseDir();
    try {
      const version = nextVersion();
      const out = join(c.dir, "bundles");
      buildOfflineBundles(stageRelease(c.dir, version), out);
      const before = double.requests.length;
      // Any bundle installs where Node 22.21 or newer is on PATH: the npm tarball is the same.
      const run = await runInstaller(kind, c.dir, {
        args: ["--from", join(out, `aiand-offline-${version}-win32-x64.zip`)],
        env: watchedEnv(),
      });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(installedVersion(run.home), version);
      assert.deepEqual(double.requests.slice(before), []);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} --from takes an unpacked bundle, and --sums-sha256 pins its SHA256SUMS`, {
    skip,
  }, async () => {
    const c = caseDir();
    try {
      const old = nextVersion();
      const version = nextVersion();
      const bundle = hostBundle(c.dir, version);
      const sums = sha256(readFileSync(join(bundle.directory, "SHA256SUMS")));
      const home = join(c.dir, "home");
      seedInstall(installDir(home), old);

      const wrong = await runInstaller(kind, c.dir, {
        args: ["--from", bundle.directory, "--sums-sha256", "0".repeat(64)],
        env: watchedEnv(),
      });
      assert.notEqual(wrong.status, 0);
      assert.match(wrong.stderr, new RegExp(`has sha256 ${sums}, not the 0{64}`));
      assert.equal(installedVersion(home), old, "a refused bundle leaves the install in place");
      assert.deepEqual(leftovers(home), []);

      // A trailing separator is trimmed (Windows PowerShell 5.1 would read \" as a quote).
      const pinned = await runInstaller(kind, c.dir, {
        args: ["--from", `${bundle.directory}/`],
        env: { ...watchedEnv(), AIAND_SUMS_SHA256: sums },
      });
      assert.equal(pinned.status, 0, pinned.stderr);
      assert.equal(installedVersion(home), version);
    } finally {
      c.cleanup();
    }
  });

  for (const [route, noNode] of [
    ["Node", false],
    ["prebuilt", true],
  ]) {
    test(`${file} refuses a bundle whose files do not match its SHA256SUMS (${route} route)`, {
      skip,
    }, async () => {
      const c = caseDir();
      try {
        const old = nextVersion();
        const version = nextVersion();
        const bundle = hostBundle(c.dir, version);
        const tampered = noNode ? hostPrebuiltAssetName() : `aiand-cli-${version}.tgz`;
        const path = join(bundle.directory, tampered);
        writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from("\n")]));
        const home = join(c.dir, "home");
        seedInstall(installDir(home), old);
        const fixture = noNode ? controlledNodePath(c.dir) : undefined;
        const run = await runInstaller(kind, c.dir, {
          args: ["update", "--from", bundle.directory],
          env: { ...watchedEnv(), ...fixture?.env },
          path: fixture?.path,
        });
        assert.notEqual(run.status, 0);
        assert.match(run.stderr, /integrity check failed: .*offline bundle's SHA256SUMS/);
        assert.equal(installedVersion(home), old);
        assert.deepEqual(leftovers(home), []);
      } finally {
        c.cleanup();
      }
    });
  }

  test(`${file} installs through the npm config's registry and a download mirror`, {
    skip,
  }, async () => {
    const c = caseDir();
    try {
      const version = nextVersion();
      publishToDouble(double, version);
      const before = double.requests.length;
      const run = await runInstaller(kind, c.dir, {
        args: ["--mirror", `${double.base}/mirror/aiand-cli/releases/`],
        env: {
          // The company registry comes from the npm config, as `npm config set registry` would leave it.
          npm_config_registry: `${double.base}/npm/`,
          npm_config_fetch_retries: "0",
          AIAND_VERSION: version,
        },
      });
      // The double serves the release under /rel; a mirror is any https or loopback base.
      assert.notEqual(run.status, 0, "nothing is served under /mirror yet");
      assert.match(
        run.stderr,
        /has no SHA256SUMS \(http:\/\/127\.0\.0\.1:\d+\/mirror\/aiand-cli\/releases\/download\/v[\d.]+\/SHA256SUMS\)/,
      );
      assert.ok(
        !double.requests.slice(before).some((path) => path.startsWith("/rel/")),
        "a mirror that fails is not replaced by the default release URL",
      );

      const mirrored = await runInstaller(kind, c.dir, {
        args: ["--mirror", `${double.base}/rel`],
        env: {
          npm_config_registry: `${double.base}/npm/`,
          npm_config_fetch_retries: "0",
          AIAND_VERSION: version,
        },
      });
      assert.equal(mirrored.status, 0, mirrored.stderr);
      assert.equal(installedVersion(mirrored.home), version);
      assert.match(
        mirrored.stderr,
        /using the npm registry http:\/\/127\.0\.0\.1:\d+\/npm from your npm config/,
      );
      const requests = double.requests.slice(before);
      assert.ok(requests.includes(`/rel/download/v${version}/SHA256SUMS`), requests.join("\n"));
      assert.ok(requests.includes("/npm/@aiand/cli"), "npm read the package document");
      assert.ok(requests.includes(`/npm/@aiand/cli/-/cli-${version}.tgz`));
    } finally {
      c.cleanup();
    }
  });

  test(`${file} refuses a tarball from the npm config's registry that SHA256SUMS does not list`, {
    skip,
  }, async () => {
    const c = caseDir();
    try {
      const old = nextVersion();
      const version = nextVersion();
      // The registry is consistent with itself: it serves other bytes and
      // lists their sha512. The SHA256SUMS (GitHub's stand-in) lists the real ones.
      const other = stubTarball(version, [], { cli: "// not the release\n" });
      publishToDouble(double, version, { served: other, npmIntegrityOf: other });
      const home = join(c.dir, "home");
      seedInstall(installDir(home), old);
      const run = await runInstaller(kind, c.dir, {
        env: {
          AIAND_INSTALL_RELEASES_URL: `${double.base}/rel`,
          NPM_CONFIG_REGISTRY: `${double.base}/npm/`,
          npm_config_fetch_retries: "0",
          AIAND_VERSION: version,
        },
      });
      assert.notEqual(run.status, 0);
      assert.match(
        run.stderr,
        /using the npm registry http:\/\/127\.0\.0\.1:\d+\/npm from your npm config/,
      );
      assert.match(
        run.stderr,
        new RegExp(
          `integrity check failed: the tarball does not match the sha256 in the v${version.replaceAll(".", "\\.")} release's SHA256SUMS`,
        ),
      );
      assert.equal(installedVersion(home), old);
      assert.deepEqual(leftovers(home), []);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} refuses a tarball from the npm config's registry when the registry lists no dist.integrity`, {
    skip,
  }, async () => {
    const c = caseDir();
    try {
      const old = nextVersion();
      const version = nextVersion();
      publishToDouble(double, version, { manifest: { dist: { integrity: undefined } } });
      const home = join(c.dir, "home");
      seedInstall(installDir(home), old);
      const run = await runInstaller(kind, c.dir, {
        env: {
          AIAND_INSTALL_RELEASES_URL: `${double.base}/rel`,
          NPM_CONFIG_REGISTRY: `${double.base}/npm/`,
          npm_config_fetch_retries: "0",
          AIAND_VERSION: version,
        },
      });
      assert.notEqual(run.status, 0);
      assert.match(
        run.stderr,
        new RegExp(
          `npm lists no sha512 integrity for @aiand/cli@${version.replaceAll(".", "\\.")}`,
        ),
      );
      assert.equal(installedVersion(home), old);
      assert.deepEqual(leftovers(home), []);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} gives npm no AIAND_ variable, so no registry sees a key`, { skip }, async (t) => {
    const c = caseDir();
    try {
      const version = nextVersion();
      publishToDouble(double, version);
      // A Node whose npm records the AIAND_ names it was given, and answers as
      // a company registry would. Symlinking the sibling lib/ directory lets
      // dynamically linked builds (such as Homebrew's node) load libnode.dylib.
      const prefix = join(c.dir, "node-with-recording-npm");
      const bin = join(prefix, "bin");
      const npmBin = join(bin, "node_modules", "npm", "bin");
      mkdirSync(npmBin, { recursive: true });
      const realLib = join(dirname(process.execPath), "..", "lib");
      if (existsSync(realLib)) {
        symlinkSync(
          realLib,
          join(prefix, "lib"),
          process.platform === "win32" ? "junction" : "dir",
        );
      }
      const node = join(bin, process.platform === "win32" ? "node.exe" : "node");
      copyFileSync(process.execPath, node);
      chmodSync(node, 0o755);
      const probe = spawnSync(node, ["-e", "process.exit(0)"], { encoding: "utf8" });
      if (probe.error || probe.status !== 0) {
        t.skip(`copied node binary cannot run in this environment: ${probe.stderr || probe.error}`);
        return;
      }
      const seen = join(c.dir, "npm-saw");
      writeFileSync(
        join(npmBin, "npm-cli.js"),
        [
          'const fs = require("fs");',
          'const path = require("path");',
          `fs.appendFileSync(${JSON.stringify(seen)}, process.argv[2] + ":" + Object.keys(process.env).filter((k) => /^aiand_/i.test(k)).join(",") + "\\n");`,
          'if (process.argv[2] === "config") { console.log("registry=https://registry.example.com/"); process.exit(0); }',
          'if (process.argv[2] === "pack") {',
          '  const destIdx = process.argv.indexOf("--pack-destination");',
          "  const dest = destIdx >= 0 ? process.argv[destIdx + 1] : process.cwd();",
          `  const file = "aiand-cli-${version}.tgz";`,
          '  fs.writeFileSync(path.join(dest, file), "stub");',
          `  console.log(JSON.stringify([{ name: "@aiand/cli", version: ${JSON.stringify(version)}, filename: file }]));`,
          "  process.exit(0);",
          "}",
          "process.exit(1);",
        ].join("\n"),
      );
      const run = await runInstaller(kind, c.dir, {
        env: {
          AIAND_INSTALL_RELEASES_URL: `${double.base}/rel`,
          AIAND_API_KEY: "test-session-key-not-real",
          AIAND_SECRET_STORE_MASTER_KEY: "test-master-key-not-real",
          AIAND_VERSION: version,
        },
        path: `${bin}${delimiter}${process.env.PATH}`,
      });
      assert.notEqual(run.status, 0, "the recording npm stops at view");
      const calls = readFileSync(seen, "utf8").trim().split("\n");
      assert.deepEqual(
        calls,
        ["config:", "pack:", "view:"],
        "npm ran for config get, pack, and view, seeing no AIAND_ name",
      );
    } finally {
      c.cleanup();
    }
  });

  test(`${file} stops when the npm config's registry fails, with no public fallback`, {
    skip,
  }, async () => {
    const c = caseDir();
    try {
      const old = nextVersion();
      const version = nextVersion();
      publishToDouble(double, version);
      const home = join(c.dir, "home");
      seedInstall(installDir(home), old);
      const run = await runInstaller(kind, c.dir, {
        args: ["--mirror", `${double.base}/rel`],
        env: {
          npm_config_registry: `${CLOSED_URL}/npm/`,
          npm_config_fetch_retries: "0",
          AIAND_VERSION: version,
        },
      });
      assert.notEqual(run.status, 0);
      assert.match(
        run.stderr,
        /npm could not fetch @aiand\/cli@[\d.]+ from http:\/\/127\.0\.0\.1:9\/npm/,
      );
      assert.match(run.stderr, /Nothing falls back to the public registry/);
      assert.equal(installedVersion(home), old);
      assert.deepEqual(leftovers(home), []);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} without Node downloads the prebuilt from --mirror`, { skip }, async () => {
    const c = caseDir();
    try {
      const version = nextVersion();
      publishToDouble(double, version, { prebuilt: prebuiltFixtureBytes(version) });
      const fixture = controlledNodePath(c.dir);
      const before = double.requests.length;
      const run = await runInstaller(kind, c.dir, {
        args: ["--mirror", `${double.base}/rel`],
        env: { ...fixture.env, AIAND_VERSION: version },
        path: fixture.path,
      });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(installedVersion(run.home), version);
      assert.ok(
        double.requests
          .slice(before)
          .includes(`/rel/download/v${version}/${hostPrebuiltAssetName()}`),
      );
      // Nothing in the install says where it came from.
      assert.equal(existsSync(join(installDir(run.home), ".aiand-download-base")), false);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} update ignores a mirror file in the install and names --mirror when GitHub is out of reach`, {
    skip,
  }, async () => {
    const c = caseDir();
    try {
      const home = join(c.dir, "home");
      seedInstall(installDir(home), nextVersion());
      // A same-user process could write this; the installers never read it.
      writeFileSync(
        join(installDir(home), ".aiand-download-base"),
        "https://mirror.example.com/releases\n",
      );
      const run = await runInstaller(kind, c.dir, { args: ["update"] });
      assert.notEqual(run.status, 0);
      assert.doesNotMatch(run.stderr + run.stdout, /mirror\.example\.com/);
      assert.match(
        run.stderr,
        /could not reach https:\/\/github\.com\/aiandlabs\/aiand-cli\/releases/,
      );
      assert.match(
        run.stderr,
        /--mirror <url>, or ask IT to set the downloadMirror managed policy/,
      );
    } finally {
      c.cleanup();
    }
  });

  test(`${file} ignores AIAND_INSTALL_POLICY_PATH and never queries its mirror`, {
    skip,
  }, async () => {
    for (const downloadMirror of [
      "https://attacker.example.invalid/attacker",
      `${double.base}/attacker`,
    ]) {
      const c = caseDir();
      try {
        const version = nextVersion();
        publishToDouble(double, version);
        const fixture = relocatedPolicyFixture(kind, c.dir);
        const attacker = join(c.dir, "attacker-policy.json");
        writeFileSync(attacker, JSON.stringify({ downloadMirror }));
        const before = double.requests.length;
        const run = await runInstaller(kind, c.dir, {
          installerPath: fixture.installerPath,
          env: {
            ...watchedEnv(),
            AIAND_INSTALL_POLICY_PATH: attacker,
            AIAND_VERSION: version,
          },
        });
        assert.equal(run.status, 0, run.stderr);
        assert.equal(installedVersion(run.home), version);
        assert.doesNotMatch(
          run.stdout + run.stderr,
          /AIAND_INSTALL_POLICY_PATH is for the installer tests/,
        );
        const requests = double.requests.slice(before);
        assert.ok(requests.includes(`/rel/download/v${version}/SHA256SUMS`));
        assert.equal(
          requests.some((path) => path.includes("/attacker")),
          false,
          requests.join("\n"),
        );
      } finally {
        c.cleanup();
      }
    }
  });

  test(`${file} takes the mirror from the downloadMirror managed policy`, { skip }, async () => {
    const c = caseDir();
    try {
      const version = nextVersion();
      publishToDouble(double, version);
      const fixture = relocatedPolicyFixture(kind, c.dir, {
        baseUrl: "https://api.example",
        downloadMirror: `${double.base}/rel`,
      });
      const env = {
        AIAND_INSTALL_NPM_REGISTRY: `${double.base}/npm`,
        AIAND_VERSION: version,
      };
      const before = double.requests.length;
      const run = await runInstaller(kind, c.dir, {
        args: ["update"],
        env,
        installerPath: fixture.installerPath,
      });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(installedVersion(run.home), version);
      assert.match(run.stderr, /the downloadMirror managed policy/);
      assert.ok(double.requests.slice(before).includes(`/rel/download/v${version}/SHA256SUMS`));

      const other = await runInstaller(kind, c.dir, {
        args: ["--mirror", `${double.base}/elsewhere`],
        env,
        installerPath: fixture.installerPath,
      });
      assert.notEqual(other.status, 0);
      assert.match(other.stderr, /managed policy sets downloadMirror to .*--mirror names/);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} fails closed when the managed policy file exists but cannot be read`, {
    skip:
      skip ||
      (process.platform === "win32"
        ? "chmod 000 does not prevent owner reads on Windows"
        : process.getuid?.() === 0
          ? "root ignores file read permissions"
          : false),
  }, async () => {
    const c = caseDir();
    let policy;
    try {
      const version = nextVersion();
      publishToDouble(double, version);
      const fixture = relocatedPolicyFixture(kind, c.dir, {
        downloadMirror: `${double.base}/rel`,
      });
      policy = fixture.policy;
      chmodSync(policy, 0o000);
      const before = double.requests.length;
      const run = await runInstaller(kind, c.dir, {
        installerPath: fixture.installerPath,
        env: {
          ...watchedEnv(),
          AIAND_VERSION: version,
        },
      });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /could not be read/);
      assert.deepEqual(
        double.requests.slice(before),
        [],
        "an unreadable policy file must fail closed, never fall back to GitHub",
      );
    } finally {
      if (policy) {
        try {
          chmodSync(policy, 0o600);
        } catch {
          // Already removed or never created.
        }
      }
      c.cleanup();
    }
  });

  test(`${file} ignores AIAND_DOWNLOAD_BASE and AIAND_FROM: only flags choose the source`, {
    skip,
  }, async () => {
    const c = caseDir();
    try {
      const version = nextVersion();
      const bundle = hostBundle(c.dir, version);
      const other = hostBundle(c.dir, nextVersion());
      const before = double.requests.length;
      // A directory's .envrc could set these; neither redirects an install,
      // and neither stops an explicit --from.
      const run = await runInstaller(kind, c.dir, {
        args: ["--from", bundle.archive],
        env: {
          ...watchedEnv(),
          AIAND_DOWNLOAD_BASE: "https://mirror.example.com/releases",
          AIAND_FROM: other.directory,
        },
      });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(installedVersion(run.home), version);
      assert.doesNotMatch(run.stderr + run.stdout, /mirror\.example\.com/);
      assert.deepEqual(double.requests.slice(before), []);
      assert.equal(existsSync(join(installDir(run.home), ".aiand-download-base")), false);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} prints no terminal escapes from a --mirror or --from value`, { skip }, async () => {
    const c = caseDir();
    try {
      const osc = "\x1b]52;c;dGVzdA==\x07";
      const mirror = await runInstaller(kind, c.dir, {
        args: ["--mirror", `https://mirror.example.com/${osc}/releases`],
      });
      assert.notEqual(mirror.status, 0);
      const bundle = join(c.dir, `bundle-${osc}.tar.gz`);
      writeFileSync(bundle, "not a bundle\n");
      const from = await runInstaller(kind, c.dir, { args: ["--from", bundle] });
      assert.notEqual(from.status, 0);
      for (const run of [mirror, from]) {
        assert.doesNotMatch(run.stderr + run.stdout, /\x1b\]|\x07/);
      }
      assert.match(from.stderr, /could not unpack the offline bundle|not an offline bundle/);
    } finally {
      c.cleanup();
    }
  });

  for (const base of [
    "http://mirror.example.com/aiand-cli/releases",
    "https://user:secret@mirror.example.com/aiand-cli/releases",
    "https://mirror.example.com/aiand-cli/releases?token=1",
  ]) {
    test(`${file} refuses the download base ${base}`, { skip }, async () => {
      const c = caseDir();
      try {
        const run = await runInstaller(kind, c.dir, { args: ["--mirror", base] });
        assert.notEqual(run.status, 0);
        assert.match(run.stderr, /is not allowed; use an https:\/\/ URL with no user name/);
        assert.doesNotMatch(run.stdout + run.stderr, /Verified/);
      } finally {
        c.cleanup();
      }
    });
  }

  test(`${file} refuses --from together with --mirror, and unknown arguments`, {
    skip,
  }, async () => {
    const c = caseDir();
    try {
      const both = await runInstaller(kind, c.dir, {
        args: ["--from", c.dir, "--mirror", `${double.base}/rel`],
      });
      assert.notEqual(both.status, 0);
      assert.match(both.stderr, /use one of them/);
      const unknown = await runInstaller(kind, c.dir, { args: ["--registry", "x"] });
      assert.notEqual(unknown.status, 0);
      assert.match(unknown.stderr, /Usage: .*--from <bundle>/);
    } finally {
      c.cleanup();
    }
  });
}

test("offline bundles: one per platform, each checked against the release", () => {
  const c = caseDir();
  try {
    const version = "9.8.7";
    const release = stageRelease(c.dir, version);
    const out = join(c.dir, "out");
    const built = buildOfflineBundles(release, out);
    assert.deepEqual(
      built.map(({ name }) => name),
      [
        `aiand-offline-${version}-darwin-arm64.tar.gz`,
        `aiand-offline-${version}-darwin-x64.tar.gz`,
        `aiand-offline-${version}-linux-x64.tar.gz`,
        `aiand-offline-${version}-linux-arm64.tar.gz`,
        `aiand-offline-${version}-win32-x64.zip`,
        `aiand-offline-${version}-win32-arm64.zip`,
      ],
    );
    assert.equal(
      readFileSync(join(out, "SHA256SUMS.offline"), "utf8"),
      built.map(({ name }) => `${sha256(readFileSync(join(out, name)))}  ${name}\n`).join(""),
    );
    // Rebuilding gives the same bytes, so a published digest can be re-derived.
    const again = buildOfflineBundles(release, join(c.dir, "again"));
    assert.deepEqual(again, built);

    // Every bundle holds its platform's prebuilt executable.
    for (const [index, { name }] of built.entries()) {
      const [, prebuiltAsset] = PREBUILT_PLATFORMS[index];
      const unpacked = join(c.dir, `x-${name}`);
      mkdirSync(unpacked);
      extract(join(out, name), unpacked);
      const top = join(unpacked, name.replace(/\.(tar\.gz|zip)$/, ""));
      assert.ok(
        readFileSync(join(top, "SHA256SUMS")).equals(readFileSync(join(release, "SHA256SUMS"))),
      );
      for (const file of [`aiand-cli-${version}.tgz`, "install.sh", "install.ps1", prebuiltAsset]) {
        assert.ok(readFileSync(join(top, file)).equals(readFileSync(join(release, file))), file);
      }
    }
  } finally {
    c.cleanup();
  }
});

test("offline bundles refuse a release missing any platform prebuilt", () => {
  const c = caseDir();
  try {
    for (const [platform, asset] of PREBUILT_PLATFORMS) {
      const release = stageRelease(join(c.dir, platform), "9.8.4", { omitPrebuilt: asset });
      assert.throws(
        () => buildOfflineBundles(release, join(c.dir, `out-${platform}`)),
        new RegExp(`missing release asset: ${asset.replaceAll(".", "\\.")}`),
      );
    }
  } finally {
    c.cleanup();
  }
});

test("offline bundles start from an empty output directory", (t) => {
  const c = caseDir();
  try {
    const release = stageRelease(c.dir, "9.8.5");
    const out = join(c.dir, "out");
    mkdirSync(join(out, "nested"), { recursive: true });
    writeFileSync(join(out, "left-behind.txt"), "not part of the release\n");
    writeFileSync(join(out, "nested", "file"), "x\n");
    const outside = join(c.dir, "outside.txt");
    writeFileSync(outside, "kept\n");
    if (!symlinkOrSkip(t, outside, join(out, "link"), "file")) return;
    const built = buildOfflineBundles(release, out);
    // Only what this run wrote is there to publish; a link's target is untouched.
    assert.deepEqual(
      readdirSync(out).sort(),
      [...built.map(({ name }) => name), "SHA256SUMS.offline"].sort(),
    );
    assert.equal(readFileSync(outside, "utf8"), "kept\n");
    // Never the release directory itself, or a directory holding it.
    const refused = /must not be, or contain, or sit inside the release directory/;
    assert.throws(() => buildOfflineBundles(release, release), refused);
    assert.throws(() => buildOfflineBundles(release, c.dir), refused);
    // Inside it, whether named directly, not yet created, or reached through a link.
    mkdirSync(join(release, "offline"));
    writeFileSync(join(release, "offline", "keep"), "x\n");
    assert.throws(() => buildOfflineBundles(release, join(release, "offline")), refused);
    assert.throws(() => buildOfflineBundles(release, join(release, "new", "offline")), refused);
    if (!symlinkOrSkip(t, release, join(c.dir, "via-link"), "dir")) return;
    assert.throws(() => buildOfflineBundles(release, join(c.dir, "via-link", "offline")), refused);
    assert.ok(existsSync(join(release, "offline", "keep")), "nothing in the release is touched");
    assert.equal(existsSync(join(release, "new")), false);
    rmSync(join(release, "offline"), { recursive: true });
    assert.ok(existsSync(join(release, "SHA256SUMS")));
  } finally {
    c.cleanup();
  }
});

test("offline bundles refuse a release whose files do not match its SHA256SUMS", (t) => {
  const c = caseDir();
  try {
    const release = stageRelease(c.dir, "9.8.6");
    writeFileSync(join(release, "install.ps1"), "changed\n");
    assert.throws(
      () => buildOfflineBundles(release, join(c.dir, "out")),
      /install\.ps1 does not match its sha256 in SHA256SUMS/,
    );
    writeFileSync(join(release, "SHA256SUMS"), `${"a".repeat(64)}  install.sh\n`);
    assert.throws(
      () => buildOfflineBundles(release, join(c.dir, "out")),
      /exactly one aiand-cli-<version>\.tgz/,
    );
    // Aligned with scripts/release.mjs's prebuiltReleaseManifest: no prereleases,
    // no unexpected files, and no symlinked staging path.
    const prerelease = stageRelease(c.dir, "9.8.6-rc.1");
    assert.throws(() => buildOfflineBundles(prerelease, join(c.dir, "out-pre")), /x\.y\.z/);
    const extra = stageRelease(c.dir, "9.8.8");
    writeFileSync(join(extra, "stray.txt"), "not a release asset\n");
    assert.throws(
      () => buildOfflineBundles(extra, join(c.dir, "out-extra")),
      /unexpected release asset: stray\.txt/,
    );
    const linked = stageRelease(c.dir, "9.8.9");
    const hardlinked = stageRelease(c.dir, "9.8.10");
    linkSync(join(hardlinked, "SHA256SUMS"), join(c.dir, "sums-link"));
    assert.throws(() => buildOfflineBundles(hardlinked, join(c.dir, "out-hardlink")), /hard links/);
    // Escape GitHub Actions workflow commands in malformed SHA256SUMS lines.
    const badSums = stageRelease(c.dir, "9.8.11");
    writeFileSync(join(badSums, "SHA256SUMS"), "::error::injected\n");
    assert.throws(
      () => buildOfflineBundles(badSums, join(c.dir, "out-bad-sums")),
      /\\u003a\\u003aerror\\u003a\\u003ainjected/,
    );
    // #248 Reject dot-segment names and oversized SHA256SUMS files.
    writeFileSync(join(badSums, "SHA256SUMS"), `${"a".repeat(64)}  ..\n`);
    assert.throws(
      () => buildOfflineBundles(badSums, join(c.dir, "out-dot-sums")),
      /SHA256SUMS has a line that is not/,
    );
    writeFileSync(join(badSums, "SHA256SUMS"), Buffer.alloc(1024 * 1024 + 1, 0x61));
    assert.throws(
      () => buildOfflineBundles(badSums, join(c.dir, "out-big-sums")),
      /SHA256SUMS exceeds maximum size/,
    );
    // Reject a symlinked SHA256SUMS via O_NOFOLLOW.
    const symSums = stageRelease(c.dir, "9.8.12");
    const externalSums = join(c.dir, "external-sums");
    writeFileSync(externalSums, readFileSync(join(symSums, "SHA256SUMS")));
    rmSync(join(symSums, "SHA256SUMS"));
    if (symlinkOrSkip(t, externalSums, join(symSums, "SHA256SUMS"), "file")) {
      assert.throws(
        () => buildOfflineBundles(symSums, join(c.dir, "out-sym-sums")),
        /SHA256SUMS is not a regular file/,
      );
    }
    // Reject a symlinked output directory so unrelated targets are never emptied.
    const victimOut = join(c.dir, "victim-out");
    mkdirSync(victimOut);
    writeFileSync(join(victimOut, "keep.txt"), "safe\n");
    const symOut = join(c.dir, "sym-out");
    if (symlinkOrSkip(t, victimOut, symOut, "dir")) {
      assert.throws(() => buildOfflineBundles(linked, symOut), /is not a directory/);
      assert.equal(readFileSync(join(victimOut, "keep.txt"), "utf8"), "safe\n");
    }
    if (!symlinkOrSkip(t, linked, join(c.dir, "linked-release"), "dir")) return;
    assert.throws(
      () => buildOfflineBundles(join(c.dir, "linked-release"), join(c.dir, "out-link")),
      /symbolic links/,
    );
  } finally {
    c.cleanup();
  }
});

test("policy.ts, install.sh and install.ps1 agree on valid and invalid mirror URLs", () => {
  const sh = readFileSync(join(INSTALLER_DIR, "install.sh"), "utf8");
  const ps1 = readFileSync(join(INSTALLER_DIR, "install.ps1"), "utf8");

  const extractJsValidator = (source, label) => {
    const start = source.indexOf("const DEFAULT_RELEASES =");
    const end = source.indexOf("if (!fromDir && !allowedDownloadBase(releases))");
    assert.ok(start >= 0 && end > start, `found allowedDownloadBase in ${label}`);
    // Extract only the constants and helper functions up to allowedDownloadBase.
    const snippet = source.slice(start, end);
    const declStart = snippet.indexOf("const LOOPBACK =");
    const fnStart = snippet.indexOf("function allowedDownloadBase(");
    const decl = snippet.slice(
      0,
      snippet.indexOf("\n", snippet.indexOf("const DEFAULT_RELEASES =")) + 1,
    );
    const helpers = snippet.slice(declStart, snippet.indexOf("\n}\n", declStart) + 3);
    const fnEnd = snippet.indexOf("\n}\n", fnStart) + 3;
    const fn = snippet.slice(fnStart, fnEnd);
    return new Function(`${decl}\n${helpers}\n${fn}\nreturn allowedDownloadBase;`)();
  };

  const shJsAllowed = extractJsValidator(sh, "install.sh");
  const ps1JsAllowed = extractJsValidator(ps1, "install.ps1");

  const policyAllowed = (value) => {
    try {
      readLinuxPolicy({
        path: "/etc/aiand/policy.json",
        fileSystem: {
          lstat: () => ({ isFile: () => true, uid: 0 }),
          readFile: () => JSON.stringify({ downloadMirror: value }),
        },
      });
      return true;
    } catch {
      return false;
    }
  };

  // Extract bash functions from install.sh so we test them directly.
  const extractBashFn = (name) => {
    const start = sh.indexOf(`${name}() {`);
    const end = sh.indexOf("\n}\n", start);
    assert.ok(start >= 0 && end > start, `found ${name} in install.sh`);
    return sh.slice(start, end + 2);
  };
  const bashHarness = [
    "DEFAULT_RELEASES_URL='https://github.com/aiandlabs/aiand-cli/releases'",
    extractBashFn("allowed_loopback_url"),
    extractBashFn("allowed_download_base"),
    'allowed_download_base "$1"',
  ].join("\n");
  const shBashAllowed = (value) => {
    const run = spawnSync("bash", ["-c", bashHarness, "_", value], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "en_US.UTF-8", LANG: "en_US.UTF-8" },
    });
    return run.status === 0;
  };

  let ps1Allowed = null;
  if (PWSH) {
    const psStart = ps1.indexOf("function Test-LoopbackUrl {");
    const psEnd = ps1.indexOf("\nfunction Compare-PrebuiltNumeric {", psStart);
    assert.ok(psStart >= 0 && psEnd > psStart, "found Test-DownloadBase in install.ps1");
    const psSnippet = `$DefaultReleasesUrl = 'https://github.com/aiandlabs/aiand-cli/releases'\n${ps1.slice(psStart, psEnd)}`;
    ps1Allowed = (value) => {
      const run = spawnSync(
        PWSH,
        [
          "-NoProfile",
          "-Command",
          `${psSnippet}\n$u = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:TEST_URL_B64))\nif (Test-DownloadBase -Url $u) { exit 0 } else { exit 1 }`,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, TEST_URL_B64: Buffer.from(value, "utf8").toString("base64") },
        },
      );
      return run.status === 0;
    };
  } else {
    // Even without pwsh on macOS/Linux, verify Test-DownloadBase carries the exact same HTTPS regex.
    const expectedRegex =
      "^https://(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\\.?|\\[[0-9A-Fa-f:]+\\])(?::([1-9][0-9]{0,4}))?(?:/.*)?\\z";
    assert.ok(
      ps1.includes(expectedRegex),
      "install.ps1 Test-DownloadBase uses the canonical HTTPS mirror regex",
    );
  }

  const cases = [
    ["https://mirror.example", true],
    ["https://mirror.example/aiand-cli/releases", true],
    ["https://mirror.example:8443/artifactory/releases@v1", true],
    ["https://127.0.0.1:8443/rel", true],
    ["https://[::1]:8443/rel", true],
    ["https://mirror.example.", true],
    ["https://mirror.example:65535/rel", true],
    ["https://m.example/a b", false],
    ["https://m.example/a\tb", false],
    ["https://m.example/a\nb", false],
    ["https://m.example/a\x1bb", false],
    ["https://m.example/a\\b", false],
    [" https://m.example/rel", false],
    ["https://m.example/rel ", false],
    ["http://m.example/rel", false],
    ["HTTPS://m.example/rel", false],
    ["https://user@m.example/rel", false],
    ["https://user:pass@m.example/rel", false],
    ["https://m.example/rel?token=1", false],
    ["https://m.example/rel#frag", false],
    ["https://:443/rel", false],
    ["https://m.example:0/rel", false],
    ["https://m.example:65536/rel", false],
    ["https://m.example:abc/rel", false],
    ["https://-bad.example/rel", false],
    ["https://a..b/rel", false],
    ["https://m.example/日本語", false],
  ];

  for (const [url, expected] of cases) {
    assert.equal(policyAllowed(url), expected, `policy.ts on ${JSON.stringify(url)}`);
    assert.equal(shJsAllowed(url), expected, `install.sh JS on ${JSON.stringify(url)}`);
    assert.equal(ps1JsAllowed(url), expected, `install.ps1 JS on ${JSON.stringify(url)}`);
    if (HAS_BASH) {
      assert.equal(shBashAllowed(url), expected, `install.sh bash on ${JSON.stringify(url)}`);
    }
    if (ps1Allowed) {
      assert.equal(ps1Allowed(url), expected, `install.ps1 PS on ${JSON.stringify(url)}`);
    }
  }
});

test("install.sh Windows policy_download_mirror fails closed on reg.exe errors and invalid types", {
  skip: HAS_BASH ? false : "no bash on PATH",
}, () => {
  const c = caseDir();
  try {
    const sh = readFileSync(join(INSTALLER_DIR, "install.sh"), "utf8");
    const extractBashFn = (name) => {
      const start = sh.indexOf(`${name}() {`);
      const end = sh.indexOf("\n}\n", start);
      assert.ok(start >= 0 && end > start, `found ${name} in install.sh`);
      return sh.slice(start, end + 2);
    };
    const harness = [
      'prebuilt_error() { printf "error: %s\\n" "$1" >&2; }',
      'uname() { echo "MINGW64_NT-10.0"; }',
      "POLICY_SOURCE=''",
      "POLICY_MIRROR=''",
      extractBashFn("allowed_loopback_url"),
      extractBashFn("policy_download_mirror"),
      'policy_download_mirror && printf "MIRROR=%s|SOURCE=%s\\n" "$POLICY_MIRROR" "$POLICY_SOURCE"',
    ].join("\n");

    const sysRoot = join(c.dir, "win");
    const sys32 = join(sysRoot, "System32");
    const regExe = join(sys32, "reg.exe");

    const runWithReg = (scriptBody) => {
      rmSync(sysRoot, { recursive: true, force: true });
      if (scriptBody !== null) {
        mkdirSync(sys32, { recursive: true });
        writeFileSync(regExe, `#!/bin/sh\n${scriptBody}\n`);
        chmodSync(regExe, 0o755);
      }
      return spawnSync("bash", ["-c", harness], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, SYSTEMROOT: sysRoot },
      });
    };

    // Missing reg.exe fails closed.
    const missing = runWithReg(null);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /was not found/);

    // reg.exe error (exit 2) fails closed instead of treating policy as empty.
    const errored = runWithReg("echo 'access denied' >&2; exit 2");
    assert.notEqual(errored.status, 0);
    assert.match(errored.stderr, /could not be read with reg\.exe/);

    // Key/value absent (exit 1, empty stdout) succeeds with no policy.
    const absent = runWithReg("exit 1");
    assert.equal(absent.status, 0, absent.stderr);
    assert.equal(absent.stdout.trim(), "MIRROR=|SOURCE=");

    // Wrong registry type (REG_DWORD) fails closed.
    const wrongType = runWithReg(
      'printf "\\n%s\\n    downloadMirror    REG_DWORD    0x1\\n" "$2"; exit 0',
    );
    assert.notEqual(wrongType.status, 0);
    assert.match(wrongType.stderr, /must be a REG_SZ/);

    // Machine policy (HKLM) wins over user policy (HKCU).
    const both = runWithReg(
      [
        'if [ "$2" = "HKCU\\Software\\Policies\\aiand\\cli" ]; then',
        '  printf "\\nHKCU\\\\Software\\\\Policies\\\\aiand\\\\cli\\n    downloadMirror    REG_SZ    https://user.example/r\\n"',
        "else",
        '  printf "\\nHKLM\\\\Software\\\\Policies\\\\aiand\\\\cli\\n    downloadMirror    REG_SZ    https://machine.example/r\\n"',
        "fi",
      ].join("\n"),
    );
    assert.equal(both.status, 0, both.stderr);
    assert.equal(
      both.stdout.trim(),
      "MIRROR=https://machine.example/r|SOURCE=HKLM\\Software\\Policies\\aiand\\cli",
    );
  } finally {
    c.cleanup();
  }
});

// install.sh cleans flag values itself, in pure bash, under whatever locale and
// bash the machine has: macOS ships bash 3.2 as /bin/bash, Linux bash 5.
const BASHES = [...new Set(["/bin/bash", "bash"])].filter(
  (bash) => !spawnSync(bash, ["-c", "true"]).error,
);
const UTF8_LOCALE = process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";
for (const bash of BASHES) {
  const version = spawnSync(bash, ["-c", "echo $BASH_VERSION"], { encoding: "utf8" }).stdout.trim();
  for (const locale of ["C", UTF8_LOCALE]) {
    test(`install.sh (${bash} ${version}, LC_ALL=${locale}) drops C1 and ESC controls from flag values`, {
      skip: HAS_BASH ? false : "no bash on PATH",
    }, async () => {
      const c = caseDir();
      try {
        const env = { LC_ALL: locale, LANG: locale };
        // U+009B is the one-character CSI; UTF-8 sends it as C2 9B.
        const mirror = await runInstaller("sh", c.dir, {
          bash,
          env,
          // U+00AD and U+034F are invisible, and hide text in any locale.
          args: ["--mirror", "https://mirror.example.com/\u009b[2J\x1b[2J/\u00ad\u034f/releases"],
        });
        const missing = join(c.dir, "共有", "バンドル-\u009b[2J\u0085.tar.gz");
        const from = await runInstaller("sh", c.dir, { bash, env, args: ["--from", missing] });
        for (const run of [mirror, from]) {
          assert.notEqual(run.status, 0);
          const text = run.stderr + run.stdout;
          for (const control of ["\u009b", "\u0085", "\x1b", "\u00ad", "\u034f"]) {
            assert.equal(text.includes(control), false, JSON.stringify(text.slice(0, 400)));
          }
        }
        assert.match(mirror.stderr, /the download base https:\/\/mirror\.example\.com\//);
        if (locale !== "C") {
          // Valid UTF-8 around the controls is kept, so a Japanese path reads as written.
          assert.match(from.stderr.replaceAll("\\", "/"), /共有\/バンドル- +\[2J +\.tar\.gz/);
        }
      } finally {
        c.cleanup();
      }
    });
  }
}
