import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { cliEnv, withTestEnv } from "./helpers.mjs";

const script = fileURLToPath(new URL("../scripts/release-verify.mjs", import.meta.url));
const box = withTestEnv("aiand-release-verify-", () => {});

const ALLOWED_FILES = [
  "dist",
  "install.sh",
  "install.ps1",
  "README.md",
  "README.ja.md",
  "CHANGELOG.md",
  "LICENSE",
];
const INTEGRITY = "sha512-local-fixture-integrity";

function fixture(filename, contents) {
  const directory = mkdtempSync(join(box.dir, "fixture-"));
  const text = typeof contents === "string" ? contents : `${JSON.stringify(contents, null, 2)}\n`;
  writeFileSync(join(directory, filename), text);
  return directory;
}

function childEnvironment() {
  const home = mkdtempSync(join(box.dir, "home-"));
  const aiandHome = mkdtempSync(join(box.dir, "aiand-home-"));
  const configDir = mkdtempSync(join(box.dir, "config-"));
  const cache = mkdtempSync(join(box.dir, "npm-cache-"));
  const userNpmConfig = join(configDir, "user.npmrc");
  const globalNpmConfig = join(configDir, "global.npmrc");
  writeFileSync(userNpmConfig, "");
  writeFileSync(globalNpmConfig, "");

  const env = cliEnv({
    HOME: home,
    USERPROFILE: home,
    AIAND_HOME: aiandHome,
    AIAND_CONFIG_DIR: configDir,
    AIAND_API_KEY: undefined,
    AIAND_TEST_LIVE_API_KEY: undefined,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
    NODE_AUTH_TOKEN: undefined,
    NPM_TOKEN: undefined,
    AIAND_PROFILE: undefined,
    AIAND_BASE_URL: undefined,
    AIAND_AUTH_URL: undefined,
    OPENAI_BASE_URL: undefined,
    ANTHROPIC_BASE_URL: undefined,
  });
  for (const name of Object.keys(env)) {
    if (name.toLowerCase().startsWith("npm_config_")) delete env[name];
  }
  return Object.assign(env, {
    NPM_CONFIG_CACHE: cache,
    NPM_CONFIG_USERCONFIG: userNpmConfig,
    NPM_CONFIG_GLOBALCONFIG: globalNpmConfig,
    NPM_CONFIG_REGISTRY: "http://127.0.0.1:9/",
    NPM_CONFIG_OFFLINE: "true",
    NPM_CONFIG_AUDIT: "false",
    NPM_CONFIG_FUND: "false",
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
    GIT_CONFIG_GLOBAL: join(configDir, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
  });
}

function fixtureCommand(directory, command, ...args) {
  const result = spawnSync(command, args, {
    cwd: directory,
    env: childEnvironment(),
    encoding: "utf8",
    shell: process.platform === "win32" && command === "npm",
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed:\n${result.stderr}\n${result.stdout}`,
  );
  return result;
}

function run(directory, command, ...extra) {
  const args = command === undefined ? [script] : [script, command, ...extra];
  return spawnSync(process.execPath, args, {
    cwd: directory,
    env: childEnvironment(),
    encoding: "utf8",
  });
}

function assertSuccess(result) {
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
}

function assertFailure(result, ...violations) {
  assert.equal(result.error, undefined);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  const lines = result.stderr.replaceAll("\r\n", "\n").split("\n");
  assert.equal(lines.length, 2, `expected exactly one stderr line, got: ${result.stderr}`);
  assert.equal(lines[1], "");
  assert.ok(lines[0].startsWith("release-verify: "), result.stderr);
  const message = lines[0].slice("release-verify: ".length);
  assert.ok(message.trim().length > 0, result.stderr);
  for (const violation of violations) {
    assert.ok(message.includes(violation), `${message} does not name ${violation}`);
  }
}

function validManifest() {
  return {
    name: "release-verify-fixture",
    version: "1.0.0",
    files: [...ALLOWED_FILES],
    scripts: {
      build: "tsc",
      prepack: "npm run build",
      postbuild: "node scripts/build-prebuilt.mjs",
    },
    devDependencies: { typescript: "7.0.2" },
  };
}

function lockWithArtifact(packagePath, resolved, integrity) {
  const artifact = { version: "1.0.0", resolved };
  if (integrity !== undefined) artifact.integrity = integrity;
  return { lockfileVersion: 3, packages: { "": {}, [packagePath]: artifact } };
}

const PREPACK_FIXTURE = `import { existsSync, mkdirSync, writeFileSync } from "node:fs";
if (existsSync("node_modules/stale.txt")) {
  throw new Error("npm ci did not clean the checkout");
}
mkdirSync("dist", { recursive: true });
writeFileSync("dist/built.txt", "built during prepack\\n");
`;

function plantStaleNodeModules(directory) {
  mkdirSync(join(directory, "node_modules"), { recursive: true });
  writeFileSync(join(directory, "node_modules", "stale.txt"), "npm ci must remove this\n");
}

function packageFixture() {
  const directory = mkdtempSync(join(box.dir, "package-"));
  const manifest = {
    name: "release-rebuild-fixture",
    version: "1.0.0",
    private: true,
    files: ["dist", "payload.txt", "extra.txt"],
    scripts: { prepack: "node prepack.mjs" },
  };
  const lock = {
    name: manifest.name,
    version: manifest.version,
    lockfileVersion: 3,
    requires: true,
    packages: { "": { name: manifest.name, version: manifest.version } },
  };
  writeFileSync(join(directory, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(directory, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
  writeFileSync(join(directory, "prepack.mjs"), PREPACK_FIXTURE);
  writeFileSync(join(directory, "payload.txt"), "original payload\n");
  plantStaleNodeModules(directory);
  return directory;
}

function packFixture(directory) {
  fixtureCommand(directory, "npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund");
  const packDirectory = mkdtempSync(join(box.dir, "pack-"));
  fixtureCommand(directory, "npm", "pack", "--pack-destination", packDirectory);
  const tarballs = readdirSync(packDirectory).filter((name) => name.endsWith(".tgz"));
  assert.deepEqual(tarballs.length, 1);
  rmSync(join(directory, "node_modules"), { recursive: true, force: true });
  rmSync(join(directory, "dist"), { recursive: true, force: true });
  plantStaleNodeModules(directory);
  return join(packDirectory, tarballs[0]);
}

function tagFixture(directory) {
  const manifestFile = join(directory, "package.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  manifest.repository = {
    type: "git",
    url: `git+${pathToFileURL(directory).href}`,
  };
  writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);

  fixtureCommand(directory, "git", "init", "--quiet");
  fixtureCommand(directory, "git", "config", "user.name", "Release Verify Fixture");
  fixtureCommand(directory, "git", "config", "user.email", "release-verify@example.invalid");
  fixtureCommand(
    directory,
    "git",
    "add",
    "package.json",
    "package-lock.json",
    "prepack.mjs",
    "payload.txt",
  );
  fixtureCommand(directory, "git", "commit", "--quiet", "-m", "Tagged release fixture");
  fixtureCommand(directory, "git", "tag", `v${manifest.version}`);
}

function validTaggedPackageFixture() {
  const directory = packageFixture();
  const manifestFile = join(directory, "package.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  manifest.files = ["dist"];
  writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  tagFixture(directory);
  return directory;
}

function rewriteTarMtimes(filename, mtime) {
  const archive = gunzipSync(readFileSync(filename));
  for (let offset = 0; offset + 512 <= archive.length; ) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const sizeText = header.toString("utf8", 124, 136).replaceAll("\0", "").trim();
    const size = Number.parseInt(sizeText || "0", 8);
    const field = `${mtime.toString(8).padStart(11, "0")}\0`;
    header.write(field, 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  writeFileSync(filename, gzipSync(archive));
}

describe("release-verify manifest", () => {
  test("accepts build-only lifecycle hooks and allowlisted files", () => {
    const directory = fixture("package.json", validManifest());
    assertSuccess(run(directory, "manifest"));
  });

  test("rejects runtime dependencies", () => {
    const manifest = validManifest();
    manifest.dependencies = { "left-pad": "1.0.0" };
    const directory = fixture("package.json", manifest);
    assertFailure(run(directory, "manifest"), "dependencies", "left-pad");
  });

  test("rejects install-time lifecycle hooks", () => {
    for (const hook of ["preinstall", "install", "postinstall", "prepare"]) {
      const manifest = validManifest();
      manifest.scripts[hook] = "node planted-hook.mjs";
      const directory = fixture("package.json", manifest);
      assertFailure(run(directory, "manifest"), `scripts.${hook}`);
    }
  });

  test("rejects files outside the publish allowlist", () => {
    const manifest = validManifest();
    manifest.files.push("scripts/release.mjs");
    const directory = fixture("package.json", manifest);
    assertFailure(run(directory, "manifest"), "files", "scripts/release.mjs");
  });
});

describe("release-verify lockfile", () => {
  test("accepts registry artifacts with integrity", () => {
    const directory = fixture(
      "package-lock.json",
      lockWithArtifact(
        "node_modules/registry-package",
        "https://registry.npmjs.org/registry-package/-/registry-package-1.0.0.tgz",
        INTEGRITY,
      ),
    );
    assertSuccess(run(directory, "lockfile"));
  });

  test("rejects a git dependency", () => {
    const packagePath = "node_modules/git-package";
    const directory = fixture(
      "package-lock.json",
      lockWithArtifact(packagePath, "git+ssh://git@example.com/git-package.git", INTEGRITY),
    );
    assertFailure(run(directory, "lockfile"), `packages/${packagePath}`, "resolved");
  });

  test("rejects non-registry sources and missing integrity", () => {
    const cases = [
      ["file-package", "file:../file-package", INTEGRITY, "resolved"],
      [
        "http-package",
        "http://registry.npmjs.org/http-package/-/http-package-1.0.0.tgz",
        INTEGRITY,
        "resolved",
      ],
      [
        "other-registry-package",
        "https://registry.example.com/other-registry-package-1.0.0.tgz",
        INTEGRITY,
        "resolved",
      ],
      [
        "lookalike-package",
        "https://registry.npmjs.org.example.com/lookalike-package-1.0.0.tgz",
        INTEGRITY,
        "resolved",
      ],
      [
        "missing-integrity-package",
        "https://registry.npmjs.org/missing-integrity-package/-/missing-integrity-package-1.0.0.tgz",
        undefined,
        "integrity",
      ],
      [
        "empty-integrity-package",
        "https://registry.npmjs.org/empty-integrity-package/-/empty-integrity-package-1.0.0.tgz",
        "",
        "integrity",
      ],
    ];
    for (const [name, resolved, integrity, violation] of cases) {
      const packagePath = `node_modules/${name}`;
      const directory = fixture(
        "package-lock.json",
        lockWithArtifact(packagePath, resolved, integrity),
      );
      assertFailure(run(directory, "lockfile"), `packages/${packagePath}`, violation);
    }
  });
});

describe("release-verify rebuild", () => {
  test("accepts a matching clean rebuild with --here", () => {
    const directory = packageFixture();
    const tarball = packFixture(directory);
    assertSuccess(run(directory, "rebuild", "--here", tarball));
  });

  test("clones the version tag when --here is absent", () => {
    const directory = packageFixture();
    tagFixture(directory);
    const tarball = packFixture(directory);
    writeFileSync(join(directory, "payload.txt"), "uncommitted working-tree change\n");

    assertSuccess(run(directory, "rebuild", tarball));
  });

  test("ignores tar entry mtimes", () => {
    const directory = packageFixture();
    const original = packFixture(directory);
    const changedMtimes = join(box.dir, "changed-mtimes.tgz");
    copyFileSync(original, changedMtimes);
    rewriteTarMtimes(changedMtimes, 1_700_000_000);
    assert.notDeepEqual(readFileSync(original), readFileSync(changedMtimes));

    assertSuccess(run(directory, "rebuild", "--here", original));
    assertSuccess(run(directory, "rebuild", "--here", changedMtimes));
  });

  test("rejects a tarball with one extra file", () => {
    const directory = packageFixture();
    writeFileSync(join(directory, "extra.txt"), "extra file\n");
    const tarball = packFixture(directory);
    rmSync(join(directory, "extra.txt"));

    const result = run(directory, "rebuild", "--here", tarball);
    assertFailure(result, "package/extra.txt");
    assert.equal(result.stderr, "release-verify: rebuild differs at package/extra.txt\n");
  });

  test("rejects a tarball with one changed byte", () => {
    const directory = packageFixture();
    const tarball = packFixture(directory);
    writeFileSync(join(directory, "payload.txt"), "original payloae\n");

    const result = run(directory, "rebuild", "--here", tarball);
    assertFailure(result, "package/payload.txt");
    assert.equal(result.stderr, "release-verify: rebuild differs at package/payload.txt\n");
  });
});

describe("release-verify all", () => {
  test("runs manifest, lockfile, and a clean tagged rebuild", () => {
    const directory = validTaggedPackageFixture();
    const tarball = packFixture(directory);

    assertSuccess(run(directory, "all", tarball));
  });

  test("fails on a planted postinstall before rebuilding", () => {
    const manifest = validManifest();
    manifest.scripts.postinstall = "node planted-hook.mjs";
    const directory = fixture("package.json", manifest);
    writeFileSync(
      join(directory, "package-lock.json"),
      `${JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2)}\n`,
    );

    const result = run(directory, "all", "unused.tgz");
    assertFailure(result, "scripts.postinstall", "install-time lifecycle hooks are not allowed");
    assert.equal(
      result.stderr,
      "release-verify: scripts.postinstall: install-time lifecycle hooks are not allowed\n",
    );
  });

  test("fails on a git lockfile source before rebuilding", () => {
    const packagePath = "node_modules/git-package";
    const directory = fixture("package.json", validManifest());
    writeFileSync(
      join(directory, "package-lock.json"),
      `${JSON.stringify(
        lockWithArtifact(packagePath, "git+ssh://git@example.com/git-package.git", INTEGRITY),
        null,
        2,
      )}\n`,
    );

    const result = run(directory, "all", "unused.tgz");
    assertFailure(result, `packages/${packagePath}`, "resolved");
    assert.equal(
      result.stderr,
      `release-verify: packages/${packagePath}.resolved: expected an https://registry.npmjs.org/ artifact URL\n`,
    );
  });

  test("reaches the supplied tarball after the earlier checks pass", () => {
    const directory = validTaggedPackageFixture();
    const missingTarball = join(directory, "missing.tgz");

    const result = run(directory, "all", missingTarball);
    assertFailure(result, missingTarball, "malformed tarball");
  });
});

test("reports invalid usage and malformed JSON as one clear line", () => {
  const valid = fixture("package.json", validManifest());
  for (const [command, extra] of [
    ["unknown", []],
    ["manifest", ["extra"]],
    ["all", []],
    ["all", ["one.tgz", "extra"]],
    ["rebuild", []],
    ["rebuild", ["--here"]],
    ["rebuild", ["one.tgz", "extra"]],
    ["rebuild", ["--here", "one.tgz", "extra"]],
    [undefined, []],
  ]) {
    assertFailure(run(valid, command, ...extra), "usage:");
  }

  const malformed = fixture("package.json", '{\n  "files": ["dist",\n  "unterminated"\n');
  assertFailure(run(malformed, "manifest"), "package.json");
});
