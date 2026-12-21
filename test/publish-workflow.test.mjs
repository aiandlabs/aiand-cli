// publish.yml's stage step: a first run publishes the build job's tarball, and
// a resumed run the bytes the first run uploaded, not whatever a fresh build
// produces today. The step's own shell runs here against a stub `gh` (a
// directory standing in for the draft release) and a stand-in build artifact,
// so nothing reaches a network. The release step gets the same treatment: it
// must not publish a draft that holds anything it did not attach. The artifact
// check and the job layout (build apart from publish, `next` apart from
// `latest`) are tested at the end.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { describe } from "node:test";
import { buildOfflineBundles } from "../scripts/offline-bundle.mjs";
import { PREBUILT_PLATFORMS } from "../scripts/release.mjs";
import { harnessEnv, plantStub } from "./helpers.mjs";

const root = join(import.meta.dirname, "..");
const workflow = readFileSync(join(root, ".github", "workflows", "publish.yml"), "utf8");

function workflowEnv(overrides = {}) {
  return { ...harnessEnv(), ...overrides };
}

test("workflow environments carry the test harness without host AIAND credentials", () => {
  const env = workflowEnv({ FIXTURE_ONLY: "yes" });
  assert.equal(env.FIXTURE_ONLY, "yes");
  for (const name of ["NODE_OPTIONS", "AIAND_TEST_TMPDIR", "TMPDIR", "TMP", "TEMP"]) {
    assert.equal(env[name], process.env[name], name);
  }
  assert.equal(env.AIAND_API_KEY, undefined);
  assert.equal(env.AIAND_PROFILE, undefined);
  if (process.platform === "win32") {
    assert.ok(env.SystemRoot);
    assert.equal(env.SystemRoot, process.env.SystemRoot);
  }
});

const STEP = /- name: Stage the release tarball and SHA256SUMS\n {8}run: \|\n([\s\S]*?)\n {8}env:/
  .exec(workflow)?.[1]
  .replace(/^ {10}/gm, "");

const TGZ = "aiand-cli-1.2.3.tgz";
const SHA = "1111111111111111111111111111111111111111";
const BUILT = "built-by-the-build-job";

function publishEnv(dir, overrides = {}) {
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const userProfile = join(dir, "user-profile");
  const aiandHome = join(dir, "aiand-home");
  const config = join(dir, "aiand-config");
  mkdirSync(bin, { recursive: true });
  for (const directory of [home, userProfile, aiandHome, config]) mkdirSync(directory);
  const env = {
    ...harnessEnv(),
    HOME: home,
    USERPROFILE: userProfile,
    AIAND_HOME: aiandHome,
    AIAND_CONFIG_DIR: config,
    PATH: [bin, process.env.PATH].filter(Boolean).join(delimiter),
    ...overrides,
  };
  assert.equal(env.AIAND_API_KEY, undefined);
  assert.equal(env.AIAND_PROFILE, undefined);
  if (process.platform === "win32") {
    // Native Windows Node and cmd.exe need the host's real SystemRoot to start.
    env.SystemRoot = process.env.SystemRoot;
    assert.ok(env.SystemRoot);
    assert.equal(env.SystemRoot, process.env.SystemRoot);
  }
  return env;
}

function plantSha256sum(bin) {
  const fixture = join(bin, "sha256sum.mjs");
  writeFileSync(
    fixture,
    `import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

for (const filename of process.argv.slice(2)) {
  const digest = createHash("sha256").update(readFileSync(filename)).digest("hex");
  process.stdout.write(digest + "  " + filename + "\\n");
}
`,
  );
  return plantStub(bin, "sha256sum", `exec "${process.execPath}" "${fixture}" "$@"`);
}

/**
 * Run the stage step. `draft` is the release a previous run left:
 * { asset, packedFrom } or null. `built` is false for an artifact without the tarball.
 */
function packStep({ draft = null, resume = false, built = true } = {}) {
  assert.ok(STEP, "found the stage step in publish.yml");
  const dir = mkdtempSync(join(tmpdir(), "aiand-publish-"));
  try {
    const bin = join(dir, "bin");
    const release = join(dir, "release-state");
    const out = join(dir, "tmp", "release");
    const log = join(dir, "calls.log");
    mkdirSync(bin);
    mkdirSync(release);
    mkdirSync(join(dir, "tmp", "build"), { recursive: true });
    if (built) writeFileSync(join(dir, "tmp", "build", TGZ), BUILT);
    if (draft) {
      writeFileSync(join(release, "exists"), "");
      writeFileSync(
        join(release, "body"),
        draft.packedFrom ? `packed-from: ${draft.packedFrom}` : "",
      );
      if (draft.asset !== undefined) writeFileSync(join(release, TGZ), draft.asset);
    }
    const script = (name, body) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    script(
      "gh",
      [
        `echo "gh $*" >> "${log}"`,
        `R="${release}"`,
        'case "$1 $2" in',
        '  "release view")',
        '    [ -e "$R/exists" ] || exit 1',
        '    case "$*" in',
        `      *assets*) [ -e "$R/${TGZ}" ] && echo true || echo false ;;`,
        '      *body*) cat "$R/body" ;;',
        "    esac ;;",
        '  "release download") cp "$R/$5" "$7/$5" ;;',
        `  "release upload") cp "$4" "$R/"; touch "$R/exists" ;;`,
        '  "release edit") printf "%s" "$5" > "$R/body" ;;',
        `  "release delete-asset") rm -f "$R/$4" ;;`,
        '  "release create")',
        '    touch "$R/exists"',
        "    while [ $# -gt 0 ]; do",
        '      case "$1" in --notes) printf "%s" "$2" > "$R/body"; shift ;; *.tgz) cp "$1" "$R/" ;; esac',
        "      shift",
        "    done ;;",
        "esac",
      ].join("\n"),
    );
    script("npm", `echo "npm $*" >> "${log}"; exit 1`);
    plantSha256sum(bin);
    const run = spawnSync("bash", ["-c", STEP], {
      cwd: root,
      encoding: "utf8",
      env: publishEnv(dir, {
        GITHUB_REF_NAME: "v1.2.3",
        GITHUB_SHA: SHA,
        RUNNER_TEMP: join(dir, "tmp"),
        ...(resume ? { RESUME: "1" } : {}),
      }),
    });
    const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null);
    return {
      status: run.status,
      stderr: run.stderr,
      stdout: run.stdout,
      calls: (read(log) ?? "").trim().split("\n").filter(Boolean),
      tarball: read(join(out, TGZ)),
      draftAsset: read(join(release, TGZ)),
      draftBody: read(join(release, "body")),
      sums: read(join(out, "SHA256SUMS")),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a first run takes the build job's tarball, and uploads it to a draft release before anything publishes", () => {
  const r = packStep();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.tarball, BUILT);
  assert.equal(r.draftAsset, BUILT);
  assert.equal(r.draftBody, `packed-from: ${SHA}`);
  assert.ok(r.calls.some((c) => c.startsWith("gh release create v1.2.3 --verify-tag --draft")));
  assert.match(r.sums ?? "", new RegExp(`${TGZ}\\n`));
});

test("a resumed run publishes the bytes the first run uploaded, not this run's build", () => {
  const r = packStep({ draft: { asset: "packed-by-first-run", packedFrom: SHA }, resume: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.tarball, "packed-by-first-run");
});

test("a first run takes the build and accepts a leftover asset only when it is the same bytes", () => {
  const r = packStep({ draft: { asset: BUILT, packedFrom: SHA } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.tarball, BUILT);
  assert.ok(!r.calls.some((c) => c.startsWith("gh release upload")));
  assert.ok(!r.calls.some((c) => c.startsWith("gh release delete-asset")));
});

for (const [label, packedFrom] of [
  ["whose release notes name this commit", SHA],
  ["packed from another commit", "2".repeat(40)],
  ["with no packed-from line", ""],
]) {
  test(`a first run stops on a leftover asset that differs from its own pack, ${label}`, () => {
    const r = packStep({ draft: { asset: "bytes-someone-else-attached", packedFrom } });
    assert.notEqual(r.status, 0);
    assert.match(
      r.stderr + r.stdout,
      /already holds aiand-cli-1\.2\.3\.tgz .* differs from what the build job packed/,
    );
    assert.equal(r.draftAsset, "bytes-someone-else-attached", "the asset is left alone");
    assert.ok(
      !r.calls.some((c) => /^gh release (upload|delete-asset|edit)/.test(c)),
      r.calls.join(" | "),
    );
    assert.equal(r.sums, null, "no SHA256SUMS is written for bytes that were not checked");
  });
}

test("a tag moved after the publish stops the run instead of repacking", () => {
  const r = packStep({
    draft: { asset: "packed-from-old-commit", packedFrom: "2".repeat(40) },
    resume: true,
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /tag moved after the publish/);
  assert.equal(r.tarball, null);
});

test("a resume with nothing to reuse takes this run's build and uploads nothing", () => {
  const r = packStep({ resume: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.tarball, BUILT);
  assert.ok(!r.calls.some((c) => /^gh release (create|upload|edit)/.test(c)), r.calls.join(" | "));
});

const RELEASE_STEP = /- name: Create the GitHub release\n {8}run: \|\n([\s\S]*?)\n {8}env:/
  .exec(workflow)?.[1]
  .replace(/^ {10}/gm, "");

const PACKAGES = ["aiand-1.2.3-win32-x64.msi", "aiand-1.2.3-darwin.pkg"];
const PREBUILTS = [
  "aiand-darwin-arm64",
  "aiand-darwin-x64",
  "aiand-linux-x64",
  "aiand-linux-arm64",
  "aiand-win32-x64.exe",
  "aiand-win32-arm64.exe",
];
const BUNDLES = [
  "aiand-offline-1.2.3-linux-x64.tar.gz",
  "aiand-offline-1.2.3-win32-arm64.zip",
  "SHA256SUMS.offline",
];
const OWN_ASSETS = [
  TGZ,
  "SHA256SUMS",
  "install.sh",
  "install.ps1",
  ...PACKAGES,
  ...PREBUILTS,
  ...BUNDLES,
];

/**
 * Run the release step against a stub `gh`. `draft` is the assets already on a
 * draft release (the pack step uploaded the tarball), or null for no release.
 */
function releaseStep({ draft, packages = PACKAGES, prebuilts = PREBUILTS, bundles = BUNDLES }) {
  assert.ok(RELEASE_STEP, "found the release step in publish.yml");
  const dir = mkdtempSync(join(tmpdir(), "aiand-release-"));
  try {
    const bin = join(dir, "bin");
    const assets = join(dir, "assets");
    const out = join(dir, "tmp", "release");
    const log = join(dir, "calls.log");
    mkdirSync(bin);
    mkdirSync(assets);
    mkdirSync(out, { recursive: true });
    for (const name of ["SHA256SUMS", "install.sh", "install.ps1", ...PACKAGES, ...PREBUILTS])
      writeFileSync(join(out, name), `fresh ${name}`);
    writeFileSync(join(dir, "tmp", "packages.list"), packages.map((name) => `${name}\n`).join(""));
    writeFileSync(
      join(dir, "tmp", "prebuilts.list"),
      prebuilts.map((name) => `${name}\n`).join(""),
    );
    mkdirSync(join(dir, "tmp", "offline"));
    for (const name of bundles.filter((entry) => !entry.includes("/"))) {
      writeFileSync(join(dir, "tmp", "offline", name), `fresh ${name}`);
    }
    // A file this run did not build, left in the directory: never attached.
    if (bundles.length > 0) writeFileSync(join(dir, "tmp", "offline", "stale.txt"), "stale");
    if (bundles.includes("SHA256SUMS.offline")) {
      writeFileSync(
        join(dir, "tmp", "offline", "SHA256SUMS.offline"),
        bundles
          .filter((name) => name !== "SHA256SUMS.offline")
          .map((name) => `${"0".repeat(64)}  ${name}\n`)
          .join(""),
      );
    }
    if (draft) {
      writeFileSync(join(dir, "exists"), "");
      for (const name of draft) writeFileSync(join(assets, name), `attached ${name}`);
    }
    const script = (name, body) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    script(
      "gh",
      [
        `echo "gh $*" >> "${log}"`,
        `A="${assets}"`,
        'case "$1 $2" in',
        '  "release view")',
        `    [ -e "${dir}/exists" ] || exit 1`,
        '    case "$*" in *assets*) ls "$A" ;; esac ;;',
        '  "release upload") shift 3; for f in "$@"; do case "$f" in --*) ;; *) cp "$f" "$A/" ;; esac; done ;;',
        `  "release create") touch "${dir}/exists"; for f in "$@"; do case "$f" in */*) cp "$f" "$A/" ;; esac; done ;;`,
        `  "release edit") touch "${dir}/published" ;;`,
        "esac",
      ].join("\n"),
    );
    script("node", "echo release notes");
    const run = spawnSync("bash", ["-c", RELEASE_STEP], {
      cwd: root,
      encoding: "utf8",
      env: publishEnv(dir, {
        GITHUB_REF_NAME: "v1.2.3",
        RUNNER_TEMP: join(dir, "tmp"),
      }),
    });
    return {
      status: run.status,
      output: run.stderr + run.stdout,
      calls: (existsSync(log) ? readFileSync(log, "utf8") : "").trim().split("\n").filter(Boolean),
      published: existsSync(join(dir, "published")),
      assets: existsSync(assets) ? readdirSync(assets).sort() : [],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a draft that holds exactly the release's assets is published", () => {
  const r = releaseStep({ draft: [TGZ] });
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.assets, [...OWN_ASSETS].sort());
  assert.ok(r.published);
  assert.ok(r.calls.some((c) => /^gh release edit v1\.2\.3 .*--draft=false --latest/.test(c)));
});

test("a draft is published only with every package the packages job built", () => {
  const r = releaseStep({ draft: [TGZ, PACKAGES[0]] });
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.assets, [...OWN_ASSETS].sort(), "the release step attaches the packages");
  assert.ok(r.published);

  const stale = releaseStep({ draft: [TGZ, "aiand-1.2.2-darwin.pkg"] });
  assert.notEqual(stale.status, 0, "a package from another version is not this release's");
  assert.match(stale.output, /aiand-1\.2\.2-darwin\.pkg/);
  assert.ok(!stale.published);
});

const PACKAGES_STEP =
  /- name: Add the packages to the release files\n {8}run: \|\n([\s\S]*?)\n {6}#/
    .exec(workflow)?.[1]
    .replace(/^ {10}/gm, "");

function packagesStep(built) {
  assert.ok(PACKAGES_STEP, "found the packages step in publish.yml");
  const dir = mkdtempSync(join(tmpdir(), "aiand-packages-"));
  try {
    const out = join(dir, "release");
    const packages = join(dir, "packages");
    mkdirSync(out);
    mkdirSync(packages);
    writeFileSync(join(out, "SHA256SUMS"), `${"a".repeat(64)}  ${TGZ}\n`);
    for (const name of built) writeFileSync(join(packages, name), `bytes of ${name}`);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    plantSha256sum(bin);
    const run = spawnSync("bash", ["-c", PACKAGES_STEP], {
      encoding: "utf8",
      env: publishEnv(dir, { GITHUB_REF_NAME: "v1.2.3", RUNNER_TEMP: dir }),
    });
    const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
    return {
      status: run.status,
      output: run.stderr + run.stdout,
      sums: read(join(out, "SHA256SUMS")),
      list: read(join(dir, "packages.list")).split("\n").filter(Boolean),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ALL_PACKAGES = [
  "aiand-1.2.3-win32-x64.msi",
  "aiand-1.2.3-win32-arm64.msi",
  "aiand-1.2.3-win32-x64.msix",
  "aiand-1.2.3-win32-arm64.msix",
  "aiand-1.2.3-darwin.pkg",
  "aiand-policy-templates-1.2.3.zip",
  "aiand-winget-1.2.3.zip",
];

test("every package goes into SHA256SUMS and the release's list, after the tarball", () => {
  const r = packagesStep(ALL_PACKAGES);
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.list, ALL_PACKAGES);
  const packageLines = ALL_PACKAGES.map(
    (name) => `${createHash("sha256").update(`bytes of ${name}`).digest("hex")}  ${name}`,
  );
  assert.equal(r.sums, `${[`${"a".repeat(64)}  ${TGZ}`, ...packageLines].join("\n")}\n`);
});

test("a missing package stops the release before anything is published", () => {
  const r = packagesStep(ALL_PACKAGES.filter((name) => !name.endsWith(".pkg")));
  assert.notEqual(r.status, 0);
  assert.match(r.output, /did not produce aiand-1\.2\.3-darwin\.pkg/);
  assert.ok(
    workflow.indexOf("- name: Add the packages") < workflow.indexOf("- name: Publish to npm"),
    "the packages are checked before npm publish",
  );
});

test("a SHA256SUMS.offline naming a path outside the offline directory is refused", () => {
  for (const name of [
    "aiand-offline-../../evil.tar.gz",
    "aiand-offline-1.2.3-linux-x64/../../evil.tar.gz",
    "aiand-offline-1.2.3..-linux-x64.tar.gz",
    "aiand-offline-1.2.3-plan9-x64.tar.gz",
  ]) {
    const r = releaseStep({ draft: [TGZ], bundles: ["SHA256SUMS.offline", name] });
    assert.notEqual(r.status, 0, name);
    assert.match(r.output, /which is not an offline bundle/, name);
    assert.ok(!r.published, name);
  }
});

test("a release without offline bundles is not published", () => {
  const r = releaseStep({ draft: [TGZ], bundles: [] });
  assert.notEqual(r.status, 0);
  assert.match(r.output, /no offline bundles were built/);
  assert.ok(!r.published);
});

test("a release without staged prebuilts is not published", () => {
  const r = releaseStep({ draft: [TGZ], prebuilts: [] });
  assert.notEqual(r.status, 0);
  assert.match(r.output, /no prebuilt executables were staged/);
  assert.ok(!r.published);
});

const PREBUILTS_STEP =
  /- name: Add the prebuilt executables to the release files\n {8}run: \|\n([\s\S]*?)\n {6}#/
    .exec(workflow)?.[1]
    .replace(/^ {10}/gm, "");

const PREBUILT_ENTRIES = [
  ["darwin-arm64", "aiand-darwin-arm64"],
  ["darwin-x64", "aiand-darwin-x64"],
  ["linux-x64", "aiand-linux-x64"],
  ["linux-arm64", "aiand-linux-arm64"],
  ["win32-x64", "aiand-win32-x64.exe"],
  ["win32-arm64", "aiand-win32-arm64.exe"],
];

function prebuiltsStep(entries = PREBUILT_ENTRIES) {
  assert.ok(PREBUILTS_STEP, "found the prebuilts step in publish.yml");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aiand-prebuilts-")));
  try {
    const out = join(dir, "release");
    const prebuilts = join(dir, "prebuilts");
    mkdirSync(out);
    mkdirSync(prebuilts);
    writeFileSync(join(out, TGZ), "tarball-bytes");
    writeFileSync(join(out, "install.sh"), "#!/bin/sh\n");
    writeFileSync(join(out, "install.ps1"), "# ps1\n");
    for (const [platform, name] of entries) {
      const subdir = join(prebuilts, `prebuilt-${platform}`);
      mkdirSync(subdir, { recursive: true });
      writeFileSync(join(subdir, name), `bytes of ${name}`);
    }
    const run = spawnSync("bash", ["-c", PREBUILTS_STEP], {
      cwd: root,
      encoding: "utf8",
      env: publishEnv(dir, { GITHUB_REF_NAME: "v1.2.3", RUNNER_TEMP: dir }),
    });
    const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
    return {
      status: run.status,
      output: run.stderr + run.stdout,
      sums: read(join(out, "SHA256SUMS")),
      list: read(join(dir, "prebuilts.list")).split("\n").filter(Boolean),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("all 6 prebuilt executables go into SHA256SUMS and prebuilts.list before npm publish", () => {
  const r = prebuiltsStep();
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(
    r.list,
    PREBUILT_ENTRIES.map(([, name]) => name),
  );
  const lines = r.sums.trim().split("\n");
  assert.ok(lines[0].endsWith(`  ${TGZ}`), "the tarball line stays first");
  for (const [, name] of PREBUILT_ENTRIES) {
    assert.ok(
      lines.some((line) => line.endsWith(`  ${name}`)),
      `SHA256SUMS lists ${name}`,
    );
  }
  assert.ok(
    workflow.indexOf("- name: Add the prebuilt executables") <
      workflow.indexOf("- name: Publish to npm"),
    "the prebuilts are staged and checked before npm publish",
  );
});

test("a missing prebuilt stops the release before anything is published", () => {
  const r = prebuiltsStep(PREBUILT_ENTRIES.filter(([platform]) => platform !== "win32-arm64"));
  assert.notEqual(r.status, 0);
  assert.match(r.output, /did not produce aiand-win32-arm64\.exe/);
});

test("offline bundles build from a release directory that includes packages and all 6 prebuilts", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aiand-release-offline-")));
  try {
    const out = join(dir, "release");
    const packages = join(dir, "packages");
    const prebuilts = join(dir, "prebuilts");
    const offline = join(dir, "offline");
    mkdirSync(out);
    mkdirSync(packages);
    mkdirSync(prebuilts);
    const core = [
      [TGZ, "tarball-bytes"],
      ["install.sh", "#!/bin/sh\n"],
      ["install.ps1", "# ps1\n"],
    ];
    for (const [name, body] of core) writeFileSync(join(out, name), body);
    writeFileSync(
      join(out, "SHA256SUMS"),
      core
        .map(([name, body]) => `${createHash("sha256").update(body).digest("hex")}  ${name}\n`)
        .join(""),
    );
    for (const name of ALL_PACKAGES) writeFileSync(join(packages, name), `bytes of ${name}`);
    for (const [platform, name] of PREBUILT_ENTRIES) {
      const subdir = join(prebuilts, `prebuilt-${platform}`);
      mkdirSync(subdir, { recursive: true });
      writeFileSync(join(subdir, name), `bytes of ${name}`);
    }
    const bin = join(dir, "bin");
    mkdirSync(bin);
    plantSha256sum(bin);
    const env = publishEnv(dir, { GITHUB_REF_NAME: "v1.2.3", RUNNER_TEMP: dir });
    const pkgRun = spawnSync("bash", ["-c", PACKAGES_STEP], {
      cwd: root,
      encoding: "utf8",
      env,
    });
    assert.equal(pkgRun.status, 0, pkgRun.stderr + pkgRun.stdout);
    const prebuiltRun = spawnSync("bash", ["-c", PREBUILTS_STEP], {
      cwd: root,
      encoding: "utf8",
      env,
    });
    assert.equal(prebuiltRun.status, 0, prebuiltRun.stderr + prebuiltRun.stdout);
    const releaseFiles = [
      ...core,
      ...PREBUILT_ENTRIES.map(([, name]) => [name, `bytes of ${name}`]),
      ...ALL_PACKAGES.map((name) => [name, `bytes of ${name}`]),
    ];
    const expectedSums = releaseFiles
      .map(([name, body]) => `${createHash("sha256").update(body).digest("hex")}  ${name}\n`)
      .join("");
    assert.equal(readFileSync(join(out, "SHA256SUMS"), "utf8"), expectedSums);
    const written = buildOfflineBundles(out, offline);
    assert.equal(written.length, 6);
    assert.ok(written.some(({ name }) => name === "aiand-offline-1.2.3-win32-arm64.zip"));
    assert.ok(existsSync(join(offline, "SHA256SUMS.offline")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the offline bundles are built from the packed release before it is created", () => {
  const build = workflow.indexOf("- name: Build the offline bundles");
  const packages = workflow.indexOf("- name: Add the packages to the release files");
  const stage = workflow.indexOf("- name: Stage the release tarball and SHA256SUMS");
  assert.ok(stage >= 0 && packages > stage && build > packages);
  assert.ok(build < workflow.indexOf("- name: Create the GitHub release"));
  assert.match(
    workflow,
    /node scripts\/offline-bundle\.mjs "\$RUNNER_TEMP\/release" "\$RUNNER_TEMP\/offline"/,
  );
});

test("a release without the tarball on it is not published", () => {
  const r = releaseStep({ draft: null });
  // The pack step uploads the tarball before this one; with no release at all
  // it is missing, and the run must not publish a release without it.
  assert.notEqual(r.status, 0);
  assert.match(r.output, /missing/);
  assert.ok(!r.published);
});

test("a draft with an asset someone else attached is not published, and the message says what to remove", () => {
  const r = releaseStep({ draft: [TGZ, "backdoor.sh"] });
  assert.notEqual(r.status, 0);
  assert.ok(!r.published, r.calls.join(" | "));
  assert.ok(!r.calls.some((c) => c.startsWith("gh release edit")), r.calls.join(" | "));
  assert.match(r.output, /backdoor\.sh/);
  assert.match(r.output, /gh release delete-asset v1\.2\.3 /);
  assert.match(r.output, /Nothing was published/);
  assert.ok(r.assets.includes("backdoor.sh"), "the asset is left for a person to look at");
});

test("every unexpected asset is named, and a name with workflow-command characters is quoted", () => {
  const r = releaseStep({ draft: [TGZ, "a.zip", "::set-output name=x::y.txt"] });
  assert.notEqual(r.status, 0);
  assert.ok(!r.published);
  assert.match(r.output, /a\.zip/);
  assert.doesNotMatch(r.output, /^::set-output/m);
  assert.match(r.output, /set-output\\ name=x::y\.txt/);
});

test("the release is published only after the asset set is checked", () => {
  const publish = RELEASE_STEP.indexOf("--draft=false");
  assert.ok(publish > 0);
  const check = RELEASE_STEP.indexOf("delete-asset");
  assert.ok(check >= 0 && check < publish, "the asset check comes before the draft is published");
});

test("the publishing job runs in a protected environment", () => {
  const job = workflow.slice(workflow.indexOf("\n  publish:\n"));
  assert.match(job, /\n {4}environment: release\n/);
  assert.ok(job.indexOf("environment: release") < job.indexOf("steps:"));
});

test("publish.yml pins an exact Node, and the tarball is uploaded before the publish step", () => {
  assert.match(workflow, /node-version: 22\.\d+\.\d+\n/);
  assert.ok(
    workflow.indexOf("Stage the release tarball") < workflow.indexOf("- name: Publish to npm\n"),
  );
  const step = workflow.slice(
    workflow.indexOf("Stage the release tarball"),
    workflow.indexOf("- name: Publish to npm\n"),
  );
  assert.ok(step.includes("gh release create"), "uploads inside the stage step");
  assert.ok(step.indexOf('cp "$BUILT/$TGZ"') < step.indexOf("gh release create"));
});

test("a stage step with no tarball in the build artifact stops before touching the release", () => {
  const r = packStep({ built: false });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /artifact holds no aiand-cli-1\.2\.3\.tgz/);
  assert.deepEqual(r.calls, []);
});

// The jobs under `jobs:`, by name: each is the text up to the next job.
function jobsOf(text) {
  const body = text.slice(text.indexOf("\njobs:\n") + "\njobs:\n".length);
  const parts = body.split(/^ {2}(?=[a-z][a-z0-9-]*:\n)/m).filter((part) => /^[a-z]/.test(part));
  return Object.fromEntries(parts.map((part) => [part.slice(0, part.indexOf(":")), part]));
}
const JOBS = jobsOf(workflow);

describe("job layout", () => {
  test("a v* tag publishes latest, a push to main publishes next, and workflow_dispatch only runs build", () => {
    assert.match(
      workflow,
      /\non:\n {2}push:\n {4}tags: \["v\*"\]\n {4}branches: \[main\]\n(?: {2}#[^\n]*\n)* {2}workflow_dispatch:\n/,
    );
    assert.deepEqual(Object.keys(JOBS).sort(), [
      "build",
      "packages",
      "publish",
      "publish-next",
      "publish-next-manifest",
    ]);
    assert.match(
      JOBS.packages,
      /\n {4}if: github\.event_name == 'push' && github\.ref_type == 'tag'\n/,
    );
    assert.match(JOBS.packages, /\n {4}uses: \.\/\.github\/workflows\/packages\.yml\n/);
    assert.match(JOBS.packages, /\n {4}permissions:\n {6}contents: read\n/);
    assert.doesNotMatch(JOBS.packages, /id-token|: write|environment:/);
    assert.match(
      JOBS.publish,
      /\n {4}if: github\.event_name == 'push' && github\.ref_type == 'tag'\n/,
    );
    assert.match(
      JOBS["publish-next"],
      /\n {4}if: github\.event_name == 'push' && github\.ref_type == 'branch' && vars\.PUBLISH_NEXT == 'true'\n/,
    );
    assert.match(
      JOBS["publish-next-manifest"],
      /\n {4}if: github\.event_name == 'push' && github\.ref_type == 'branch' && needs\.publish-next\.outputs\.skipped != '1'\n/,
    );
    assert.match(JOBS.publish, /npm publish "\$TARBALL" --tag "\$DIST_TAG"/);
    assert.match(JOBS["publish-next"], /npm_publish "\$TARBALL" --tag next --provenance/);
  });

  // Until npm has a trusted publisher for `next`, every push to main failed
  // with ENEEDAUTH. PUBLISH_NEXT keeps main from trying; tags are untouched.
  test("a push to main builds and publishes next only once PUBLISH_NEXT is true", () => {
    assert.match(
      JOBS.build,
      /\n {4}if: github\.event_name == 'workflow_dispatch' \|\| \(github\.event_name == 'push' && \(github\.ref_type == 'tag' \|\| vars\.PUBLISH_NEXT == 'true'\)\)\n/,
    );
    assert.match(JOBS["publish-next-manifest"], /\n {4}needs: \[build, publish-next\]\n/);
    assert.doesNotMatch(JOBS["publish-next-manifest"], /always\(\)/);
    assert.doesNotMatch(JOBS.publish, /PUBLISH_NEXT/);
    assert.doesNotMatch(JOBS.packages, /PUBLISH_NEXT/);
  });

  test("the build job generates SBOMs with no publish credential and publish only verifies and attaches them", () => {
    assert.match(JOBS.build, /- name: Generate the bills of materials\n/);
    assert.match(JOBS.build, /node scripts\/sbom\.mjs "\$OUT"/);
    assert.match(JOBS.build, /name: npm-sbom\n/);
    assert.match(JOBS.build, /runtime-sbom: \$\{\{ steps\.sbom\.outputs\.runtime \}\}/);
    assert.match(JOBS.build, /toolchain-sbom: \$\{\{ steps\.sbom\.outputs\.toolchain \}\}/);
    assert.doesNotMatch(JOBS.publish, /scripts\/sbom\.mjs|npm sbom/);
    assert.match(JOBS.publish, /name: npm-sbom\n/);
    assert.match(
      JOBS.publish,
      /RUNTIME_SHA256: \$\{\{ needs\.build\.outputs\.runtime-sbom-sha256 \}\}/,
    );
    assert.match(
      JOBS.publish,
      /TOOLCHAIN_SHA256: \$\{\{ needs\.build\.outputs\.toolchain-sbom-sha256 \}\}/,
    );
  });

  test("the build job packs with no publish credential and no write access", () => {
    assert.match(workflow, /\npermissions: \{\}\n/);
    const build = JOBS.build;
    assert.match(
      build,
      /\n {4}permissions:\n {6}contents: read\n {6}actions: read[^\n]*\n {4}outputs:/,
    );
    assert.doesNotMatch(build, /id-token|: write|environment:/);
    assert.match(build, /npm pack --ignore-scripts/);
    assert.match(build, /actions\/upload-artifact@[0-9a-f]{40} /);
  });

  test("a next build waits for CI on its commit and never commits its version", () => {
    const build = JOBS.build;
    const wait = build.indexOf("- name: Wait for CI on this commit");
    const version = build.indexOf("- name: Set the next version");
    assert.ok(wait > 0 && version > wait && build.indexOf("npm pack") > version);
    const waitStep = build.slice(wait, version);
    const ghRunList = waitStep.match(/gh run list[^\n]*/)?.[0] ?? "";
    assert.ok(ghRunList, "Wait for CI runs gh run list");
    assert.match(ghRunList, /--workflow CI\b/);
    assert.match(ghRunList, /--commit "\$GITHUB_SHA"/);
    assert.match(ghRunList, /--event push\b/);
    assert.match(build, /npm version "\$VERSION" --no-git-tag-version/);
    assert.doesNotMatch(build, /git (commit|push|tag)/);
  });

  for (const [name, environment, needs] of [
    ["publish", "release", /needs: \[build, packages\]/],
    ["publish-next", "next", /needs: build/],
  ]) {
    test(`${name} uploads only the build job's checked artifact, from the ${environment} environment`, () => {
      const job = JOBS[name];
      assert.match(job, new RegExp(`\\n {4}${needs.source}\\n`));
      assert.match(job, new RegExp(`\\n {4}environment: ${environment}\\n`));
      assert.match(job, /\n {6}id-token: write/);
      assert.doesNotMatch(job, /npm pack|npm ci|npm run build/);
      const download = job.indexOf("actions/download-artifact@");
      const check = job.indexOf(".github/scripts/check-artifact.sh");
      const publish = job.indexOf("npm publish");
      assert.ok(
        download > 0 && check > download && publish > check,
        "download, check, then publish",
      );
      assert.match(job.slice(check), /SHA256: \$\{\{ needs\.build\.outputs\.sha256 \}\}/);
      assert.match(job.slice(check), /SHA512: \$\{\{ needs\.build\.outputs\.sha512 \}\}/);
      if (name === "publish") {
        assert.match(job, /pattern: packages-\*/);
        assert.match(job, /pattern: prebuilt-\*/);
        assert.match(job, /node scripts\/release\.mjs prebuilt-platforms/);
        for (const [platform] of PREBUILT_PLATFORMS) {
          const variable = `SHA256_${platform.toUpperCase().replaceAll("-", "_")}`;
          assert.match(
            job,
            new RegExp(
              `${variable}: \\$\\{\\{ needs\\.packages\\.outputs\\.sha256-${platform} \\}\\}`,
            ),
          );
        }
      } else {
        assert.doesNotMatch(job, /packages-\*/);
        assert.doesNotMatch(job, /prebuilt-\*/);
        assert.match(job, /\n {6}contents: read\n/);
        assert.doesNotMatch(job, /\n {6}contents: write\b/);
        assert.match(job, /npm install -g --ignore-scripts npm@/);
        assert.doesNotMatch(job, /gh release\b/);
      }
    });
  }

  test("packages.yml builds all 6 standalone prebuilts and exports their SHA-256 digests", () => {
    const packagesYml = readFileSync(join(root, ".github", "workflows", "packages.yml"), "utf8");
    const packageJobs = jobsOf(packagesYml);
    assert.ok(packageJobs["linux-binary"], "packages.yml defines linux-binary");
    assert.match(packageJobs["linux-binary"], /runner: ubuntu-latest/);
    assert.match(packageJobs["linux-binary"], /runner: ubuntu-24\.04-arm/);
    assert.match(packageJobs["linux-binary"], /name: prebuilt-linux-\$\{\{ matrix\.arch \}\}/);
    assert.match(packageJobs.windows, /name: prebuilt-win32-\$\{\{ matrix\.arch \}\}/);
    assert.match(
      packageJobs.windows,
      /path: \.scratch\/prebuilt\/aiand-win32-\$\{\{ matrix\.arch \}\}\.exe/,
    );
    assert.ok(packageJobs["prebuilt-digests"], "packages.yml defines prebuilt-digests");
    assert.match(packageJobs["prebuilt-digests"], /needs: \[windows, macos-binary, linux-binary\]/);
    assert.match(packageJobs["prebuilt-digests"], /node scripts\/release\.mjs prebuilt-platforms/);
    for (const [platform] of PREBUILT_PLATFORMS) {
      assert.match(
        packagesYml,
        new RegExp(
          `sha256-${platform}:[\\s\\S]*?jobs\\.prebuilt-digests\\.outputs\\.sha256-${platform}`,
        ),
      );
    }
  });

  test("publish-next-manifest updates only the next prerelease without npm install or OIDC", () => {
    const job = JOBS["publish-next-manifest"];
    assert.match(job, /\n {4}needs: \[build, publish-next\]\n/);
    assert.match(job, /\n {4}environment: next\n/);
    assert.match(job, /\n {6}contents: write\b/);
    assert.doesNotMatch(job, /id-token/);
    assert.doesNotMatch(job, /npm install|npm pack|npm publish/);
    assert.match(job, /\.github\/scripts\/check-artifact\.sh/);
    assert.match(job, /gh release upload next\b/);
    assert.match(job, /gh release create next\b/);
  });

  test("every action is pinned by a full commit sha", () => {
    for (const file of ["publish.yml", "packages.yml", "backport.yml"]) {
      const text = readFileSync(join(root, ".github", "workflows", file), "utf8");
      for (const [, ref] of text.matchAll(/uses: [^@\s]+@(\S+)/g)) {
        assert.match(ref, /^[0-9a-f]{40}$/, `${file}: ${ref}`);
      }
    }
  });
});

describe("backport.yml", () => {
  const backport = readFileSync(join(root, ".github", "workflows", "backport.yml"), "utf8");
  test("runs on merged pull requests into main, with no pull request code", () => {
    assert.match(
      backport,
      /pull_request_target:\n {4}types: \[closed, labeled\]\n {4}branches: \[main\]/,
    );
    assert.match(backport, /github\.event\.pull_request\.merged == true/);
    assert.doesNotMatch(backport, /pull_request\.head|head_ref|head\.sha/);
    assert.match(backport, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
    assert.match(backport, /\npermissions: \{\}\n/);
  });
  test("passes pull request text through the environment, never into the script", () => {
    const run = backport.slice(backport.indexOf("run: "));
    assert.doesNotMatch(run, /\$\{\{/);
    assert.match(backport, /PR_TITLE: \$\{\{ github\.event\.pull_request\.title \}\}/);
  });
});

describe("publish-next step", () => {
  const PUBLISH_NEXT_STEP =
    /- name: Publish to npm under next\n {8}id: publish\n {8}run: \|\n([\s\S]*?)\n {8}env:/
      .exec(workflow)?.[1]
      .replace(/^ {10}/gm, "");

  /**
   * Run the `Publish to npm under next` step against a stub `npm`, while using
   * the real `node scripts/release.mjs is-newer`.
   */
  function publishNextStep({
    version,
    currentNext = "",
    currentNextFails = false,
    alreadyOnNpm = false,
    repoPrivate = false,
    publishError = "",
  }) {
    assert.ok(PUBLISH_NEXT_STEP, "found the publish-next step in publish.yml");
    const dir = mkdtempSync(join(tmpdir(), "aiand-publish-next-"));
    try {
      const bin = join(dir, "bin");
      const build = join(dir, "tmp", "build");
      const log = join(dir, "calls.log");
      const output = join(dir, "github-output");
      const tgz = `aiand-cli-${version}.tgz`;
      mkdirSync(bin);
      mkdirSync(build, { recursive: true });
      writeFileSync(join(build, tgz), BUILT);
      writeFileSync(output, "");
      const npmStub = [
        "#!/bin/sh",
        `echo "npm $*" >> "${log}"`,
        'if [ "$1" = "view" ] && [ "$2" = "@aiand/cli" ] && [ "$3" = "dist-tags.next" ]; then',
        currentNextFails ? "  exit 1" : `  printf '%s\\n' "${currentNext}"`,
        "  exit 0",
        "fi",
        `if [ "$1" = "view" ] && [ "$2" = "@aiand/cli@${version}" ] && [ "$3" = "version" ]; then`,
        alreadyOnNpm ? `  printf '%s\\n' "${version}"` : "  exit 1",
        "  exit 0",
        "fi",
        'if [ "$1" = "publish" ]; then',
        publishError ? `  printf '%s\\n' "${publishError}" >&2; exit 1` : "  exit 0",
        "fi",
        "exit 1",
      ].join("\n");
      writeFileSync(join(bin, "npm"), `${npmStub}\n`);
      chmodSync(join(bin, "npm"), 0o755);
      const run = spawnSync("bash", ["-c", PUBLISH_NEXT_STEP], {
        cwd: root,
        encoding: "utf8",
        env: publishEnv(dir, {
          RUNNER_TEMP: join(dir, "tmp"),
          GITHUB_OUTPUT: output,
          VERSION: version,
          TGZ: tgz,
          REPO_PRIVATE: repoPrivate ? "true" : "false",
          GITHUB_REPOSITORY: "aiandlabs/aiand-cli",
        }),
      });
      return {
        status: run.status,
        output: run.stderr + run.stdout,
        calls: (existsSync(log) ? readFileSync(log, "utf8") : "")
          .trim()
          .split("\n")
          .filter(Boolean),
        githubOutput: readFileSync(output, "utf8"),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const OLDER = "0.8.1-next.20261128090502.g1a2b3c4";
  const CURRENT = "0.8.1-next.20261128090503.g0000000";
  const NEWER = "0.8.1-next.20261128090504.g1a2b3c4";

  test("publishes a build newer than npm's current next", () => {
    const r = publishNextStep({ version: NEWER, currentNext: CURRENT });
    assert.equal(r.status, 0, r.output);
    assert.ok(
      r.calls.some((c) => c.includes(`npm publish`) && c.includes("--tag next --provenance")),
      r.calls.join(" | "),
    );
    assert.equal(r.githubOutput, "");
  });

  test("skips a build older than npm's current next without publishing", () => {
    const r = publishNextStep({ version: OLDER, currentNext: CURRENT });
    assert.equal(r.status, 0, r.output);
    assert.ok(!r.calls.some((c) => c.startsWith("npm publish")), r.calls.join(" | "));
    assert.match(r.githubOutput, /^skip=1$/m);
    assert.match(r.output, /newer than .* nothing to publish/);
  });

  test("stops without publishing when looking up npm's current next fails", () => {
    const r = publishNextStep({ version: OLDER, currentNextFails: true });
    assert.notEqual(r.status, 0);
    assert.ok(!r.calls.some((c) => c.startsWith("npm publish")), r.calls.join(" | "));
    assert.match(r.output, /could not read npm's next version/);
  });

  test("publishes when the package has no next tag yet", () => {
    const r = publishNextStep({ version: NEWER, currentNext: "" });
    assert.equal(r.status, 0, r.output);
    assert.ok(
      r.calls.some((c) => c.startsWith("npm publish")),
      r.calls.join(" | "),
    );
    assert.equal(r.githubOutput, "");
  });

  // npm 11 falls back to no credential when OIDC exchange fails and reports
  // only ENEEDAUTH; verbose mode exposes the `npm verbose oidc` reason.
  test("names the expected trusted publisher and OIDC diagnostics when npm publish fails with ENEEDAUTH", () => {
    const r = publishNextStep({
      version: NEWER,
      currentNext: CURRENT,
      publishError:
        "npm verbose oidc Failed token exchange request with body message: not configured\nnpm error code ENEEDAUTH",
    });
    assert.notEqual(r.status, 0);
    assert.ok(
      r.calls.some((c) => c.startsWith("npm publish --loglevel verbose")),
      r.calls.join(" | "),
    );
    assert.match(r.output, /npm verbose oidc Failed token exchange/);
    assert.match(r.output, /npm error code ENEEDAUTH/);
    assert.match(
      r.output,
      /::error::npm minted no publish credential.*verify that @aiand\/cli has a trusted publisher for repository aiandlabs\/aiand-cli, workflow publish\.yml, environment next/,
    );
  });

  test("fails on any other npm publish error without blaming trusted publishing", () => {
    const r = publishNextStep({
      version: NEWER,
      currentNext: CURRENT,
      publishError: "npm error code E403",
    });
    assert.notEqual(r.status, 0);
    assert.match(r.output, /npm error code E403/);
    assert.doesNotMatch(r.output, /trusted publisher/);
  });

  test("does not re-publish a version already on npm and lets downstream checks run", () => {
    const r = publishNextStep({ version: CURRENT, currentNext: CURRENT, alreadyOnNpm: true });
    assert.equal(r.status, 0, r.output);
    assert.ok(!r.calls.some((c) => c.startsWith("npm publish")), r.calls.join(" | "));
    assert.equal(r.githubOutput, "");
  });
});

describe("check-artifact.sh", () => {
  const SCRIPT = join(root, ".github", "scripts", "check-artifact.sh");
  const digests = (bytes) => ({
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sha512: createHash("sha512").update(bytes).digest("base64"),
  });
  function check(files, { name = TGZ, of = "honest bytes", sha256, sha512 } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "aiand-artifact-"));
    try {
      const artifact = join(dir, "artifact");
      mkdirSync(artifact);
      for (const [file, bytes] of Object.entries(files)) {
        writeFileSync(join(artifact, file), bytes);
      }
      const expected = digests(of);
      return spawnSync(
        "bash",
        [SCRIPT, artifact, name, sha256 ?? expected.sha256, sha512 ?? expected.sha512],
        {
          encoding: "utf8",
          env: publishEnv(dir),
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  test("passes the build job's own file", () => {
    const r = check({ [TGZ]: "honest bytes" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
  test("stops on other bytes under the same name", () => {
    const r = check({ [TGZ]: "other bytes" });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /is not the file the build job packed/);
  });
  test("stops when sha256 alone disagrees", () => {
    const r = check({ [TGZ]: "honest bytes" }, { sha256: digests("other bytes").sha256 });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /is not the file the build job packed/);
  });
  test("stops when sha512 alone disagrees", () => {
    const r = check({ [TGZ]: "honest bytes" }, { sha512: digests("other bytes").sha512 });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /is not the file the build job packed/);
  });
  test("stops on an extra file beside it", () => {
    const r = check({ [TGZ]: "honest bytes", "extra.sh": "x" });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /must hold only aiand-cli-1\.2\.3\.tgz/);
  });
  test("stops when the file is missing", () => {
    const r = check({});
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /must hold only/);
  });
  test("stops on a name that is not an aiand-cli tarball or a prebuilt", () => {
    for (const name of [
      "x.tgz",
      "../aiand-cli-1.2.3.tgz",
      "aiand-win32-x64",
      "aiand-linux-x64.exe",
    ]) {
      const r = check({ "x.tgz": "honest bytes" }, { name });
      assert.notEqual(r.status, 0, name);
      assert.match(
        r.stdout,
        /path, not a file name|neither an aiand-cli-<version>\.tgz nor a prebuilt/,
      );
    }
  });
});

describe("check-artifact.sh with a prebuilt", () => {
  const SCRIPT = join(root, ".github", "scripts", "check-artifact.sh");
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  function check(
    files,
    { name = "aiand-win32-arm64.exe", of = "honest binary", sha256, args } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "aiand-prebuilt-artifact-"));
    try {
      for (const [file, bytes] of Object.entries(files)) writeFileSync(join(dir, file), bytes);
      return spawnSync("bash", [SCRIPT, ...(args ?? [dir, name, sha256 ?? digest(of)])], {
        encoding: "utf8",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  test("passes every PREBUILT_PLATFORMS name matching its packages job sha256", () => {
    for (const [, name] of PREBUILT_PLATFORMS) {
      const r = check({ [name]: "honest binary" }, { name });
      assert.equal(r.status, 0, r.stdout + r.stderr);
    }
  });
  test("stops on other bytes under the same name", () => {
    const r = check({ "aiand-win32-arm64.exe": "tampered binary" });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /is not the file the packages job built/);
  });
  test("stops on an extra file beside the prebuilt", () => {
    const r = check({ "aiand-win32-arm64.exe": "honest binary", "extra.exe": "x" });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /must hold only aiand-win32-arm64\.exe/);
  });
  test("stops on a missing file, an unknown name, a bad sha256, or a sha512 it does not take", () => {
    const missing = check({});
    assert.notEqual(missing.status, 0);
    assert.match(missing.stdout, /must hold only/);
    const unknown = check({ "aiand-plan9.x64": "honest binary" }, { name: "aiand-plan9.x64" });
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stdout, /neither an aiand-cli-<version>\.tgz nor a prebuilt/);
    const badHash = check({ "aiand-win32-arm64.exe": "honest binary" }, { sha256: "not-hex" });
    assert.notEqual(badHash.status, 0);
    assert.match(badHash.stdout, /expected a 64-character lowercase hex sha256/);
    const dir = mkdtempSync(join(tmpdir(), "aiand-prebuilt-artifact-"));
    try {
      writeFileSync(join(dir, "aiand-linux-x64"), "honest binary");
      const extra = check({}, { args: [dir, "aiand-linux-x64", digest("honest binary"), "x"] });
      assert.notEqual(extra.status, 0);
      assert.match(extra.stdout, /a prebuilt takes only a sha256/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("--print-sha256 prints the digest of the one file, and refuses anything else", () => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-prebuilt-artifact-"));
    try {
      writeFileSync(join(dir, "aiand-darwin-arm64"), "honest binary");
      const ok = spawnSync("bash", [SCRIPT, "--print-sha256", dir, "aiand-darwin-arm64"], {
        encoding: "utf8",
      });
      assert.equal(ok.status, 0, ok.stdout + ok.stderr);
      assert.equal(ok.stdout, `${digest("honest binary")}\n`);
      writeFileSync(join(dir, "extra"), "x");
      const extra = spawnSync("bash", [SCRIPT, "--print-sha256", dir, "aiand-darwin-arm64"], {
        encoding: "utf8",
      });
      assert.notEqual(extra.status, 0);
      assert.equal(extra.stdout, "");
      assert.match(extra.stderr, /::error::the artifact must hold only aiand-darwin-arm64/);
      const tarball = spawnSync("bash", [SCRIPT, "--print-sha256", dir, TGZ], { encoding: "utf8" });
      assert.notEqual(tarball.status, 0);
      assert.match(tarball.stderr, /usage: check-artifact\.sh --print-sha256/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** The `run: |` body of the step named `name` in a workflow file. */
function stepScript(file, name) {
  const text = readFileSync(join(root, ".github", "workflows", file), "utf8");
  const at = text.indexOf(`- name: ${name}\n`);
  assert.ok(at >= 0, `${file} has the step ${name}`);
  const body = /\n {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(text.slice(at))?.[1];
  assert.ok(body, `${file} step ${name} has a run block`);
  return body.replace(/^ {10}/gm, "");
}

describe("the prebuilt workflow steps, run for real", () => {
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  /** RUNNER_TEMP with one prebuilt-<platform>/<name> artifact per platform. */
  function prebuiltArtifacts(dir, { skip = null, extra = null } = {}) {
    const temp = join(dir, "tmp");
    for (const [platform, name] of PREBUILT_PLATFORMS) {
      if (platform === skip) continue;
      mkdirSync(join(temp, "prebuilts", `prebuilt-${platform}`), { recursive: true });
      writeFileSync(join(temp, "prebuilts", `prebuilt-${platform}`, name), `binary ${name}`);
    }
    if (extra) mkdirSync(join(temp, "prebuilts", extra), { recursive: true });
    return temp;
  }
  function runStep(script, env) {
    return spawnSync("bash", ["-c", script], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...env },
    });
  }
  const digestEnv = (override = {}) =>
    Object.fromEntries(
      PREBUILT_PLATFORMS.map(([platform, name]) => [
        `SHA256_${platform.toUpperCase().replaceAll("-", "_")}`,
        override[platform] ?? digest(`binary ${name}`),
      ]),
    );

  test("packages.yml prebuilt-digests prints one output per platform", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-prebuilt-steps-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const script = stepScript("packages.yml", "Compute prebuilt SHA-256 digests");
    const output = join(dir, "output");
    writeFileSync(output, "");
    const run = runStep(script, { RUNNER_TEMP: prebuiltArtifacts(dir), GITHUB_OUTPUT: output });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(
      readFileSync(output, "utf8"),
      PREBUILT_PLATFORMS.map(([p, n]) => `sha256-${p}=${digest(`binary ${n}`)}\n`).join(""),
    );
    const missing = join(dir, "missing");
    mkdirSync(missing);
    const short = runStep(script, {
      RUNNER_TEMP: prebuiltArtifacts(missing, { skip: "win32-arm64" }),
      GITHUB_OUTPUT: join(missing, "output"),
    });
    assert.notEqual(short.status, 0);
    assert.match(
      short.stderr,
      /::error::the artifact directory for aiand-win32-arm64\.exe is missing/,
    );
    assert.doesNotMatch(readFileSync(join(missing, "output"), "utf8"), /error/);
  });

  test("publish.yml checks every prebuilt against the packages job's digest", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-prebuilt-steps-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const script = stepScript("publish.yml", "Check the prebuilt artifacts match the packages job");
    const temp = prebuiltArtifacts(dir);
    const ok = runStep(script, { RUNNER_TEMP: temp, ...digestEnv() });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(ok.stdout.match(/matches the sha256/g)?.length, PREBUILT_PLATFORMS.length);

    const wrong = runStep(script, {
      RUNNER_TEMP: temp,
      ...digestEnv({ "linux-arm64": digest("other") }),
    });
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.stdout, /aiand-linux-arm64 is not the file the packages job built/);

    const unset = runStep(script, { RUNNER_TEMP: temp, ...digestEnv({ "darwin-x64": "" }) });
    assert.notEqual(unset.status, 0);
    assert.match(unset.stdout, /64-character lowercase hex sha256 for aiand-darwin-x64/);

    const extraDir = join(dir, "extra");
    mkdirSync(extraDir);
    const extra = runStep(script, {
      RUNNER_TEMP: prebuiltArtifacts(extraDir, { extra: "prebuilt-plan9-x64" }),
      ...digestEnv(),
    });
    assert.notEqual(extra.status, 0);
    assert.match(extra.stdout, /unexpected prebuilt artifacts: prebuilt-plan9-x64/);
  });

  test("publish.yml stages every prebuilt and writes SHA256SUMS listing them", (t) => {
    // release.mjs refuses a staging path through a symlink (macOS's /var).
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "aiand-prebuilt-steps-")));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const script = stepScript("publish.yml", "Add the prebuilt executables to the release files");
    const temp = prebuiltArtifacts(dir);
    const out = join(temp, "release");
    mkdirSync(out);
    for (const name of [TGZ, "install.sh", "install.ps1"]) writeFileSync(join(out, name), name);
    const run = runStep(script, { RUNNER_TEMP: temp, GITHUB_REF_NAME: "v1.2.3" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const sums = readFileSync(join(out, "SHA256SUMS"), "utf8");
    const lines = sums.split("\n");
    for (const [, name] of PREBUILT_PLATFORMS) {
      assert.ok(lines.includes(`${digest(`binary ${name}`)}  ${name}`), `SHA256SUMS lists ${name}`);
    }
    assert.equal(
      readFileSync(join(temp, "prebuilts.list"), "utf8"),
      PREBUILT_PLATFORMS.map(([, n]) => `${n}\n`).join(""),
    );
  });
});

describe("sbom publish step", () => {
  const SBOM_STEP =
    /- name: Add the bills of materials to the release files\n {8}run: \|\n([\s\S]*?)\n {8}env:/
      .exec(workflow)?.[1]
      .replace(/^ {10}/gm, "");
  const RUNTIME = "aiand-cli-1.2.3.sbom.cdx.json";
  const TOOLCHAIN = "aiand-cli-1.2.3.toolchain.sbom.cdx.json";
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

  function runSbomStep({
    files = { [RUNTIME]: "runtime-sbom", [TOOLCHAIN]: "toolchain-sbom" },
    runtimeName = RUNTIME,
    toolchainName = TOOLCHAIN,
    runtimeDigest = sha256("runtime-sbom"),
    toolchainDigest = sha256("toolchain-sbom"),
  } = {}) {
    assert.ok(SBOM_STEP, "found the SBOM step in publish.yml");
    const dir = mkdtempSync(join(tmpdir(), "aiand-publish-sbom-"));
    try {
      const bin = join(dir, "bin");
      const out = join(dir, "release");
      const sbomDir = join(dir, "sbom");
      mkdirSync(bin);
      mkdirSync(out);
      mkdirSync(sbomDir);
      writeFileSync(join(out, "SHA256SUMS"), "");
      writeFileSync(join(dir, "packages.list"), "");
      for (const [name, content] of Object.entries(files)) {
        writeFileSync(join(sbomDir, name), content);
      }
      plantSha256sum(bin);
      const run = spawnSync("bash", ["-c", SBOM_STEP], {
        encoding: "utf8",
        env: publishEnv(dir, {
          GITHUB_REF_NAME: "v1.2.3",
          RUNNER_TEMP: dir,
          RUNTIME_SBOM: runtimeName,
          RUNTIME_SHA256: runtimeDigest,
          TOOLCHAIN_SBOM: toolchainName,
          TOOLCHAIN_SHA256: toolchainDigest,
        }),
      });
      return {
        status: run.status,
        output: run.stderr + run.stdout,
        sums: readFileSync(join(out, "SHA256SUMS"), "utf8"),
        list: readFileSync(join(dir, "packages.list"), "utf8").split("\n").filter(Boolean),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("attaches both SBOMs when their names and sha256 digests match the build outputs", () => {
    const r = runSbomStep();
    assert.equal(r.status, 0, r.output);
    assert.deepEqual(r.list, [RUNTIME, TOOLCHAIN]);
    // Git Bash's sha256sum emits " *" (binary mode) on Windows when it shadows
    // the stub in PATH; Linux GNU coreutils emits "  ".
    assert.equal(
      r.sums.replace(/^([0-9a-f]{64}) \*/gm, "$1  "),
      `${sha256("runtime-sbom")}  ${RUNTIME}\n${sha256("toolchain-sbom")}  ${TOOLCHAIN}\n`,
    );
  });

  test("stops when an SBOM digest disagrees with the build job output", () => {
    const r = runSbomStep({
      files: { [RUNTIME]: "tampered", [TOOLCHAIN]: "toolchain-sbom" },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.output, /is not the file the build job generated/);
    assert.deepEqual(r.list, []);
  });

  test("stops on an extra file in the npm-sbom artifact", () => {
    const r = runSbomStep({
      files: { [RUNTIME]: "runtime-sbom", [TOOLCHAIN]: "toolchain-sbom", "extra.json": "{}" },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.output, /must hold only .* it holds 3 entries/);
    assert.deepEqual(r.list, []);
  });

  test("stops when the build job names unexpected SBOM files", () => {
    const r = runSbomStep({ runtimeName: "aiand-cli-9.9.9.sbom.cdx.json" });
    assert.notEqual(r.status, 0);
    assert.match(r.output, /unexpected SBOM files/);
    assert.deepEqual(r.list, []);
  });
});
