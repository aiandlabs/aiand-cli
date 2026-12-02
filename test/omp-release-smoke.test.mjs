import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { OMP_VERSION, ompReleaseAsset } from "../dist/agents/omp/install.js";
import { harnessEnv, hermeticPath, lf } from "./helpers.mjs";

const COMMAND = fileURLToPath(new URL("../scripts/omp-release-smoke.mjs", import.meta.url));
const CHOSEN_MODEL = "zai-org/glm-5.3";
const REQUEST_CLASSES = ["main", "background/title", "subagent"];
const VERSIONS = { stable: OMP_VERSION, latest: "19.2.3", next: "20.0.0-next.2" };
const posixOnly = { skip: process.platform === "win32" && "POSIX executable fixture assets" };

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function fixtureAsset(channel, modelOverrides = {}) {
  const models = {
    main: CHOSEN_MODEL,
    "background/title": CHOSEN_MODEL,
    subagent: CHOSEN_MODEL,
    ...modelOverrides,
  };
  return Buffer.from(`#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const channel = ${JSON.stringify(channel)};
const models = ${JSON.stringify(models)};
const classes = ${JSON.stringify(REQUEST_CLASSES)};
(async () => {
  if (process.env.OMP_FIXTURE_SENTINEL) {
    appendFileSync(process.env.OMP_FIXTURE_SENTINEL, "asset:" + channel + "\\n");
  }
  for (const requestClass of classes) {
    const model = models[requestClass];
    if (process.env.OMP_FIXTURE_CLASSES) {
      appendFileSync(
        process.env.OMP_FIXTURE_CLASSES,
        JSON.stringify({ channel, requestClass, model }) + "\\n",
      );
    }
    const response = await fetch(process.env.AIAND_BASE_URL + "/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer " + process.env.AIAND_API_KEY,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: requestClass }],
      }),
    });
    await response.text();
    if (!response.ok) throw new Error(requestClass + " returned HTTP " + response.status);
    console.log("fixture-request:" + channel + ":" + requestClass + ":" + String(model));
  }
  console.log("fixture-asset:" + channel);
  console.log("echo:${CHOSEN_MODEL}:effort=high");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`);
}

function smokeSentinelPreload() {
  const source = `import { appendFileSync } from "node:fs";
if (
  process.argv[1]?.replaceAll("\\\\", "/").endsWith("/dist/index.js") &&
  process.env.OMP_FIXTURE_SENTINEL
) {
  appendFileSync(
    process.env.OMP_FIXTURE_SENTINEL,
    "smoke:" + process.argv.slice(2).join(" ") + "\\n",
  );
}`;
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

// A local executable cannot reproduce the upstream release's SHA-256 without
// shipping that release itself. Replace only the imported pin in this runner
// process for successful stable fixtures; the production version stays real,
// and the real-pin rejection case below runs without this loader.
function stableFixturePinPreload() {
  const replacement = `data:text/javascript,${encodeURIComponent(`
export const OMP_VERSION = ${JSON.stringify(OMP_VERSION)};
export function ompReleaseAsset() { return process.env.OMP_FIXTURE_STABLE_ASSET; }
export function ompPinnedAssetSha256() { return process.env.OMP_FIXTURE_STABLE_SHA256; }
`)}`;
  const source = `import { registerHooks } from "node:module";
if (process.argv[1]?.replaceAll("\\\\", "/").endsWith("/scripts/omp-release-smoke.mjs")) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith("/dist/agents/omp/install.js")) {
        return { url: ${JSON.stringify(replacement)}, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
}`;
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

async function startReleaseFixture(t, { bytes, checksumText = {}, absentNext = false }) {
  const asset = ompReleaseAsset();
  const requests = [];
  const metadataRequests = [];
  const assetRequests = [];
  let origin;
  const metadata = (channel) => {
    const version = VERSIONS[channel];
    return {
      tag_name: `v${version}`,
      draft: false,
      prerelease: channel === "next",
      published_at: channel === "next" ? "2026-04-02T12:00:00Z" : "2026-04-01T12:00:00Z",
      assets: [
        {
          name: asset,
          browser_download_url: `${origin}/metadata/${channel}/v${version}/${asset}`,
        },
        {
          name: "SHA256SUMS.txt",
          browser_download_url: `${origin}/metadata/${channel}/v${version}/SHA256SUMS.txt`,
        },
      ],
    };
  };
  const assetPath = (channel) =>
    channel === "stable"
      ? `/isolated/v${OMP_VERSION}/${asset}`
      : `/metadata/${channel}/v${VERSIONS[channel]}/${asset}`;
  const checksumPath = (channel) =>
    channel === "stable"
      ? `/isolated/v${OMP_VERSION}/SHA256SUMS.txt`
      : `/metadata/${channel}/v${VERSIONS[channel]}/SHA256SUMS.txt`;

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    requests.push(`${url.pathname}${url.search}`);
    if (url.pathname === "/repos/can1357/oh-my-pi/releases/latest" && url.search === "") {
      metadataRequests.push("latest");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(metadata("latest")));
      return;
    }
    if (url.pathname === "/repos/can1357/oh-my-pi/releases" && url.search === "?per_page=100") {
      metadataRequests.push("next");
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify(absentNext ? [metadata("latest")] : [metadata("latest"), metadata("next")]),
      );
      return;
    }
    for (const channel of ["stable", "latest", "next"]) {
      if (url.pathname === checksumPath(channel)) {
        response.setHeader("content-type", "text/plain");
        response.end(
          Object.hasOwn(checksumText, channel)
            ? checksumText[channel]
            : `${sha256(bytes[channel])}  ${asset}\n`,
        );
        return;
      }
      if (url.pathname === assetPath(channel)) {
        assetRequests.push(channel);
        response.setHeader("content-type", "application/octet-stream");
        response.end(bytes[channel]);
        return;
      }
    }
    response.statusCode = 500;
    response.end(`unexpected fixture path: ${request.url}`);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  );
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    apiBaseUrl: `${origin}/repos/can1357/oh-my-pi`,
    downloadBaseUrl: `${origin}/isolated`,
    requests,
    metadataRequests,
    assetRequests,
  };
}

async function runRelease(fixture, channel, root, { stableFixturePin } = {}) {
  const invocation = mkdtempSync(join(root, `${channel}-`));
  const home = join(invocation, "home");
  const aiandHome = join(invocation, "aiand-home");
  const config = join(invocation, "config");
  const pathBin = join(invocation, "path-bin");
  for (const directory of [home, aiandHome, config, pathBin])
    mkdirSync(directory, { recursive: true });
  const sentinel = join(invocation, "execution.log");
  const classesPath = join(invocation, "classes.jsonl");
  writeFileSync(
    join(pathBin, "omp"),
    '#!/bin/sh\nprintf "path-omp\\n" >> "$OMP_FIXTURE_SENTINEL"\nexit 97\n',
    { mode: 0o755 },
  );

  const preloads = [smokeSentinelPreload()];
  if (stableFixturePin) preloads.push(stableFixturePinPreload());
  const env = {
    ...harnessEnv(),
    HOME: home,
    USERPROFILE: home,
    AIAND_HOME: aiandHome,
    AIAND_CONFIG_DIR: config,
    PATH: hermeticPath(pathBin, dirname(process.execPath), "/usr/bin"),
    NO_COLOR: "1",
    OMP_FIXTURE_SENTINEL: sentinel,
    OMP_FIXTURE_CLASSES: classesPath,
    ...(stableFixturePin
      ? {
          OMP_FIXTURE_STABLE_ASSET: ompReleaseAsset(),
          OMP_FIXTURE_STABLE_SHA256: stableFixturePin,
        }
      : {}),
  };
  env.NODE_OPTIONS = [env.NODE_OPTIONS, ...preloads.map((url) => `--import=${url}`)]
    .filter(Boolean)
    .join(" ");

  const result = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [COMMAND, channel, fixture.apiBaseUrl, fixture.downloadBaseUrl],
      { env, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout: lf(stdout), stderr: lf(stderr) }));
  });
  const readLog = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  return {
    ...result,
    output: `${result.stdout}${result.stderr}`,
    execution: readLog(sentinel),
    classes: readLog(classesPath)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  };
}

function testRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "aiand-omp-release-smoke-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test(
  "stable, latest, and next run their own verified asset and preserve the smoke contract",
  posixOnly,
  async (t) => {
    const root = testRoot(t);
    const bytes = {
      stable: fixtureAsset("stable"),
      latest: fixtureAsset("latest"),
      next: fixtureAsset("next"),
    };
    const fixture = await startReleaseFixture(t, { bytes });
    const asset = ompReleaseAsset();

    for (const channel of ["stable", "latest", "next"]) {
      const digest = sha256(bytes[channel]);
      const result = await runRelease(fixture, channel, root, {
        stableFixturePin: channel === "stable" ? digest : undefined,
      });
      assert.equal(result.status, 0, `${channel}: ${result.output}`);
      assert.equal(result.stderr, "", channel);
      for (const expected of [
        `channel=${channel}`,
        `version=${VERSIONS[channel]}`,
        `asset=${asset}`,
        `sha256=${digest}`,
      ]) {
        assert.ok(result.stdout.includes(expected), `${channel} report omitted ${expected}`);
      }
      assert.equal(
        result.execution,
        `smoke:omp on --json\nasset:${channel}\nsmoke:omp off --json\n`,
        `${channel} executed another leg's bytes`,
      );
      assert.deepEqual(
        result.classes,
        REQUEST_CLASSES.map((requestClass) => ({ channel, requestClass, model: CHOSEN_MODEL })),
      );
      assert.ok(result.stdout.includes("PASS omp -p request model audit\n"));
      assert.ok(
        result.stdout.includes("PASS aiand omp off restores the seeded files byte-identical\n"),
      );
      assert.ok(!result.execution.includes("path-omp"), `${channel} fell through to PATH`);
    }
  },
);

test("checksum and stable-pin mismatches fail before an asset executes", posixOnly, async (t) => {
  const root = testRoot(t);
  const bytes = {
    stable: fixtureAsset("stable"),
    latest: fixtureAsset("latest"),
    next: fixtureAsset("next"),
  };
  const asset = ompReleaseAsset();
  const latestDigest = sha256(bytes.latest);
  const cases = [
    {
      name: "latest asset digest mismatch",
      channel: "latest",
      checksumText: { latest: `${sha256(Buffer.from("different bytes"))}  ${asset}\n` },
    },
    {
      name: "missing selected checksum row",
      channel: "latest",
      checksumText: { latest: `${latestDigest}  another-asset\n` },
    },
    {
      name: "duplicate selected checksum rows",
      channel: "latest",
      checksumText: { latest: `${latestDigest}  ${asset}\n${latestDigest}  ${asset}\n` },
    },
    {
      name: "malformed selected checksum row",
      channel: "latest",
      checksumText: { latest: `${latestDigest} ${asset}\n` },
    },
    {
      name: "stable checksum agrees with bytes but overrides the pin",
      channel: "stable",
      checksumText: {},
    },
  ];

  for (const fixtureCase of cases) {
    const fixture = await startReleaseFixture(t, {
      bytes,
      checksumText: fixtureCase.checksumText,
    });
    const result = await runRelease(fixture, fixtureCase.channel, root);
    assert.notEqual(result.status, 0, `${fixtureCase.name}: ${result.output}`);
    assert.match(result.stderr, /SHA256SUMS|checksum|SHA-256|pinned/i, fixtureCase.name);
    assert.equal(result.execution, "", `${fixtureCase.name} ran the asset or smoke journey`);
    assert.equal(result.classes.length, 0, fixtureCase.name);
  }
});

test("absent next skips without downloading or falling back", posixOnly, async (t) => {
  const root = testRoot(t);
  const fixture = await startReleaseFixture(t, {
    absentNext: true,
    bytes: {
      stable: fixtureAsset("stable"),
      latest: fixtureAsset("latest"),
      next: fixtureAsset("next"),
    },
  });

  const result = await runRelease(fixture, "next", root);
  assert.equal(result.status, 0, result.output);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /SKIP Oh My Pi next: no published prerelease/);
  assert.doesNotMatch(result.stdout, /stable|latest/i);
  assert.deepEqual(fixture.metadataRequests, ["next"]);
  assert.deepEqual(fixture.assetRequests, []);
  assert.equal(result.execution, "");
  assert.equal(result.classes.length, 0);
});

test(
  "the smoke audit rejects a wrong or missing model in every request class",
  posixOnly,
  async (t) => {
    const root = testRoot(t);
    for (const requestClass of REQUEST_CLASSES) {
      for (const wrongModel of ["other/model", null]) {
        const bytes = {
          stable: fixtureAsset("stable"),
          latest: fixtureAsset("latest", { [requestClass]: wrongModel }),
          next: fixtureAsset("next"),
        };
        const fixture = await startReleaseFixture(t, { bytes });
        const result = await runRelease(fixture, "latest", root);
        const label = `${requestClass} model=${JSON.stringify(wrongModel)}`;
        assert.notEqual(result.status, 0, `${label}: ${result.output}`);
        assert.ok(
          result.stderr.includes("FAIL omp -p request model audit"),
          `${label}: ${result.output}`,
        );
        assert.ok(!result.stdout.includes("PASS omp -p request model audit"), label);
        assert.ok(result.stdout.includes("PASS omp -p routes through the gateway\n"), label);
        assert.ok(
          result.stdout.includes("PASS aiand omp off restores the seeded files byte-identical\n"),
          label,
        );
        assert.ok(result.execution.includes("asset:latest\n"), label);
        assert.ok(result.execution.includes("smoke:omp off --json\n"), label);
        assert.deepEqual(
          result.classes,
          REQUEST_CLASSES.map((kind) => ({
            channel: "latest",
            requestClass: kind,
            model: kind === requestClass ? wrongModel : CHOSEN_MODEL,
          })),
          label,
        );
      }
    }
  },
);
