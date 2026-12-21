import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  OMP_VERSION,
  ompInstallCommand,
  ompPinnedAssetSha256,
  ompReleaseAsset,
} from "../dist/agents/omp/install.js";
import { resolveOmpRelease } from "../scripts/omp-release-channels.mjs";
import { harnessEnv, hermeticPath } from "./helpers.mjs";

const COMMAND = fileURLToPath(new URL("../scripts/omp-release-channels.mjs", import.meta.url));
const API = "http://127.0.0.1:9/repos/can1357/oh-my-pi";
const DOWNLOADS = "http://127.0.0.1:9/releases/download";

function release(version, { tag = `v${version}`, assets, ...overrides } = {}) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: "2026-04-01T12:00:00Z",
    assets: assets ?? releaseAssets(version),
    ...overrides,
  };
}

function releaseAssets(version, asset = "omp-linux-x64") {
  return [
    {
      name: asset,
      browser_download_url: `${DOWNLOADS}/v${version}/${asset}`,
    },
    {
      name: "SHA256SUMS.txt",
      browser_download_url: `${DOWNLOADS}/v${version}/SHA256SUMS.txt`,
    },
  ];
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fixtureFetch(body, requests, status = 200) {
  return async (url) => {
    requests.push(String(url));
    return jsonResponse(body, status);
  };
}

function endpoint(url) {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

function runCommand(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [COMMAND, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

test("stable resolves OMP_VERSION and its pinned asset digest without fetching", async () => {
  const requests = [];
  const descriptor = await resolveOmpRelease("stable", {
    platform: "linux",
    arch: "arm64",
    fetchImpl: fixtureFetch(release(OMP_VERSION), requests),
  });
  const hint = ompInstallCommand("linux", "arm64");
  const digest = hint.match(/echo "([0-9a-f]{64}) {2}\$t"/)?.[1];
  const asset = ompReleaseAsset("linux", "arm64");
  const base = `https://github.com/can1357/oh-my-pi/releases/download/v${OMP_VERSION}`;

  assert.ok(digest, "the pinned install command embeds the asset digest");
  assert.equal(asset, "omp-linux-arm64");
  assert.equal(ompPinnedAssetSha256("linux", "arm64"), digest);
  assert.deepEqual(descriptor, {
    channel: "stable",
    version: OMP_VERSION,
    tag: `v${OMP_VERSION}`,
    asset,
    assetUrl: `${base}/${asset}`,
    checksumUrl: `${base}/SHA256SUMS.txt`,
    pinnedSha256: digest,
  });
  assert.deepEqual(requests, []);
});

test("stable accepts an isolated download base without changing its pin", async () => {
  const requests = [];
  const fetchImpl = fixtureFetch(release(OMP_VERSION), requests);
  const pinnedSha256 = ompPinnedAssetSha256("linux", "x64");
  const stable = await resolveOmpRelease("stable", {
    platform: "linux",
    arch: "x64",
    fetchImpl,
  });
  const isolated = await resolveOmpRelease("stable", {
    platform: "linux",
    arch: "x64",
    downloadBaseUrl: "http://127.0.0.1:9/isolated/releases/download/",
    fetchImpl,
  });
  const githubBase = `https://github.com/can1357/oh-my-pi/releases/download/v${OMP_VERSION}`;
  const isolatedBase = `http://127.0.0.1:9/isolated/releases/download/v${OMP_VERSION}`;

  assert.equal(stable.version, OMP_VERSION);
  assert.equal(stable.assetUrl, `${githubBase}/${stable.asset}`);
  assert.equal(stable.checksumUrl, `${githubBase}/SHA256SUMS.txt`);
  assert.deepEqual(isolated, {
    ...stable,
    assetUrl: `${isolatedBase}/${stable.asset}`,
    checksumUrl: `${isolatedBase}/SHA256SUMS.txt`,
  });
  assert.equal(isolated.version, OMP_VERSION);
  assert.equal(isolated.pinnedSha256, pinnedSha256);
  assert.deepEqual(requests, []);

  for (const channel of ["latest", "next"]) {
    const version = channel === "latest" ? "19.2.3" : "20.0.0-next.1";
    const metadata = release(version, { prerelease: channel === "next" });
    const descriptor = await resolveOmpRelease(channel, {
      platform: "linux",
      arch: "x64",
      apiBaseUrl: API,
      downloadBaseUrl: "http://127.0.0.1:9/must-not-be-used",
      fetchImpl: fixtureFetch(channel === "latest" ? metadata : [metadata], []),
    });
    assert.equal(descriptor.assetUrl, `${DOWNLOADS}/v${version}/${descriptor.asset}`);
    assert.equal(descriptor.checksumUrl, `${DOWNLOADS}/v${version}/SHA256SUMS.txt`);
  }
});

test("latest resolves the published binary and checksum assets", async () => {
  const requests = [];
  const metadata = release("19.2.3");
  const descriptor = await resolveOmpRelease("latest", {
    platform: "linux",
    arch: "x64",
    apiBaseUrl: `${API}/`,
    fetchImpl: fixtureFetch(metadata, requests),
  });

  assert.deepEqual(descriptor, {
    channel: "latest",
    version: "19.2.3",
    tag: "v19.2.3",
    asset: "omp-linux-x64",
    assetUrl: `${DOWNLOADS}/v19.2.3/omp-linux-x64`,
    checksumUrl: `${DOWNLOADS}/v19.2.3/SHA256SUMS.txt`,
    pinnedSha256: null,
  });
  assert.deepEqual(requests.map(endpoint), ["/repos/can1357/oh-my-pi/releases/latest"]);
});

test("next chooses the newest published prerelease and ignores drafts", async () => {
  const requests = [];
  const newest = release("20.0.0-next.2", {
    prerelease: true,
    published_at: "2026-04-02T12:00:00Z",
  });
  const metadata = [
    release("99.0.0-next.9", {
      draft: true,
      prerelease: true,
      published_at: "2026-06-01T12:00:00Z",
    }),
    release("98.0.0", { published_at: "2026-05-01T12:00:00Z" }),
    release("20.0.0-next.1", {
      prerelease: true,
      published_at: "2026-04-01T12:00:00Z",
    }),
    newest,
    release("97.0.0-next.1", { prerelease: true, published_at: "not-a-date" }),
  ];
  const descriptor = await resolveOmpRelease("next", {
    platform: "linux",
    arch: "x64",
    apiBaseUrl: API,
    fetchImpl: fixtureFetch(metadata, requests),
  });

  assert.deepEqual(descriptor, {
    channel: "next",
    version: "20.0.0-next.2",
    tag: "v20.0.0-next.2",
    asset: "omp-linux-x64",
    assetUrl: `${DOWNLOADS}/v20.0.0-next.2/omp-linux-x64`,
    checksumUrl: `${DOWNLOADS}/v20.0.0-next.2/SHA256SUMS.txt`,
    pinnedSha256: null,
  });
  assert.deepEqual(requests.map(endpoint), ["/repos/can1357/oh-my-pi/releases?per_page=100"]);
});

test("next returns null when no published prerelease exists", async () => {
  const descriptor = await resolveOmpRelease("next", {
    fetchImpl: fixtureFetch(
      [
        release("99.0.0-next.9", { draft: true, prerelease: true }),
        release("19.2.3"),
        release("20.0.0-next.1", { prerelease: true, published_at: null }),
      ],
      [],
    ),
  });

  assert.equal(descriptor, null);
});

test("release resolution rejects HTTP errors, malformed tags, and missing or duplicate assets without falling back to stable", async () => {
  for (const channel of ["latest", "next"]) {
    const body =
      channel === "latest" ? release("19.2.3") : [release("20.0.0-next.1", { prerelease: true })];
    await assert.rejects(
      resolveOmpRelease(channel, { fetchImpl: fixtureFetch(body, [], 503) }),
      /503/,
    );
    await assert.rejects(
      resolveOmpRelease(channel, {
        fetchImpl: async () => {
          throw new Error("transport unavailable");
        },
      }),
      /transport unavailable/,
    );
    await assert.rejects(
      resolveOmpRelease(channel, {
        fetchImpl: fixtureFetch(channel === "latest" ? null : {}, []),
      }),
      channel === "latest" ? /latest.*unavailable/i : /array/i,
    );

    for (const tag of ["20.0.0-next.1", "v20.0", "v20.0.0-next.1 21.0.0-next.1"]) {
      const malformed = release("20.0.0-next.1", { tag, prerelease: true });
      await assert.rejects(
        resolveOmpRelease(channel, {
          fetchImpl: fixtureFetch(channel === "latest" ? malformed : [malformed], []),
        }),
        /exact semantic version/i,
      );
    }

    const assets = releaseAssets("20.0.0-next.1");
    const invalidAssets = [
      assets.slice(1),
      assets.slice(0, 1),
      [assets[0], assets[0], assets[1]],
      [assets[0], assets[1], assets[1]],
    ];
    for (const invalid of invalidAssets) {
      const malformed = release("20.0.0-next.1", { prerelease: true, assets: invalid });
      await assert.rejects(
        resolveOmpRelease(channel, {
          fetchImpl: fixtureFetch(channel === "latest" ? malformed : [malformed], []),
        }),
        /exactly one/i,
      );
    }
  }

  const requests = [];
  await assert.rejects(
    resolveOmpRelease("beta", { fetchImpl: fixtureFetch(null, requests) }),
    /unknown channel/i,
  );
  assert.deepEqual(requests, []);
});

test("the command reports selected release JSON and handles absent next against loopback fixtures", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "aiand-omp-release-channels-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const aiandHome = join(root, "aiand-home");
  const config = join(root, "config");
  for (const directory of [home, aiandHome, config]) mkdirSync(directory, { recursive: true });

  const version = "21.3.0";
  const asset = ompReleaseAsset();
  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    requests.push({
      path: `${url.pathname}${url.search}`,
      authorization: request.headers.authorization,
    });
    response.setHeader("content-type", "application/json");
    if (url.pathname === "/releases/latest" && url.search === "") {
      const origin = `http://127.0.0.1:${server.address().port}`;
      response.end(
        JSON.stringify(
          release(version, {
            assets: [
              {
                name: asset,
                browser_download_url: `${origin}/download/v${version}/${asset}`,
              },
              {
                name: "SHA256SUMS.txt",
                browser_download_url: `${origin}/download/v${version}/SHA256SUMS.txt`,
              },
            ],
          }),
        ),
      );
      return;
    }
    if (url.pathname === "/releases" && url.search === "?per_page=100") {
      response.end(JSON.stringify([release("99.0.0-next.1", { draft: true, prerelease: true })]));
      return;
    }
    response.statusCode = 500;
    response.end(JSON.stringify({ message: `unexpected fixture path: ${request.url}` }));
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
  const apiBaseUrl = `http://127.0.0.1:${server.address().port}`;
  // An allow-listed harness environment carries no host API keys or sign-in
  // state into the command. All three home/config roots are fresh and empty.
  const env = {
    ...harnessEnv(),
    HOME: home,
    USERPROFILE: home,
    AIAND_HOME: aiandHome,
    AIAND_CONFIG_DIR: config,
    PATH: hermeticPath(dirname(process.execPath)),
  };
  assert.equal(env.AIAND_API_KEY, undefined);
  assert.equal(env.AIAND_PROFILE, undefined);
  if (process.platform === "win32") {
    assert.ok(env.SystemRoot);
    assert.equal(env.SystemRoot, process.env.SystemRoot);
  }

  const latest = await runCommand(["latest", apiBaseUrl], env);
  const assetBase = `${apiBaseUrl}/download/v${version}`;
  assert.equal(latest.status, 0, latest.stderr);
  assert.equal(latest.stderr, "");
  assert.equal(
    latest.stdout,
    `${JSON.stringify({
      channel: "latest",
      version,
      tag: `v${version}`,
      asset,
      assetUrl: `${assetBase}/${asset}`,
      checksumUrl: `${assetBase}/SHA256SUMS.txt`,
      pinnedSha256: null,
    })}\n`,
  );

  const next = await runCommand(["next", apiBaseUrl], env);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(next.stderr, "");
  assert.equal(next.stdout, "null\n");
  assert.deepEqual(requests, [
    { path: "/releases/latest", authorization: undefined },
    { path: "/releases?per_page=100", authorization: undefined },
  ]);

  const failure = await runCommand(["latest", "http://127.0.0.1:9"], env);
  assert.notEqual(failure.status, 0);
  assert.equal(failure.stdout, "");
  assert.match(failure.stderr, /omp-release-channels:/);
});
