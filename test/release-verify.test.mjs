import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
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

function run(directory, command, ...extra) {
  const home = mkdtempSync(join(box.dir, "home-"));
  const aiandHome = mkdtempSync(join(box.dir, "aiand-home-"));
  const configDir = mkdtempSync(join(box.dir, "config-"));
  const env = cliEnv({
    HOME: home,
    USERPROFILE: home,
    AIAND_HOME: aiandHome,
    AIAND_CONFIG_DIR: configDir,
    AIAND_API_KEY: undefined,
    AIAND_TEST_LIVE_API_KEY: undefined,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
    AIAND_PROFILE: undefined,
    AIAND_BASE_URL: undefined,
    AIAND_AUTH_URL: undefined,
    OPENAI_BASE_URL: undefined,
    ANTHROPIC_BASE_URL: undefined,
  });
  const args = command === undefined ? [script] : [script, command, ...extra];
  return spawnSync(process.execPath, args, { cwd: directory, env, encoding: "utf8" });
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

test("reports invalid usage and malformed JSON as one clear line", () => {
  const valid = fixture("package.json", validManifest());
  for (const [command, extra] of [
    ["unknown", []],
    ["manifest", ["extra"]],
    [undefined, []],
  ]) {
    assertFailure(run(valid, command, ...extra), "usage:");
  }

  const malformed = fixture("package.json", '{\n  "files": ["dist",\n  "unterminated"\n');
  assertFailure(run(malformed, "manifest"), "package.json");
});
