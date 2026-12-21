import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  HERMES_COMMIT,
  HERMES_INSTALL_SHA256,
  hermesInstallCommand,
} from "../dist/agents/hermes/install.js";
import { resolveHermesRelease } from "../scripts/hermes-release-channels.mjs";
import { harnessEnv, hermeticPath } from "./helpers.mjs";

const COMMAND = fileURLToPath(new URL("../scripts/hermes-release-channels.mjs", import.meta.url));
const API = "http://127.0.0.1:9/repos/NousResearch/hermes-agent";
const RAW_INSTALLERS = "https://raw.githubusercontent.com/NousResearch/hermes-agent";
const MAIN_COMMIT = "0123456789abcdef0123456789abcdef01234567";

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

async function assertLatestFailure(fetchImpl, expected = /latest/i) {
  await assert.rejects(resolveHermesRelease("latest", { fetchImpl }), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /latest/i);
    assert.match(error.message, expected);
    return true;
  });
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

test("stable resolves HERMES_COMMIT and its installer digest without fetching", async () => {
  const requests = [];
  const descriptor = await resolveHermesRelease("stable", {
    fetchImpl: async (url) => {
      requests.push(String(url));
      throw new Error("stable must not fetch");
    },
  });

  assert.ok(hermesInstallCommand("linux").includes(`/${HERMES_COMMIT}/scripts/install.sh`));
  assert.ok(hermesInstallCommand("linux").includes(HERMES_INSTALL_SHA256));
  assert.deepEqual(descriptor, {
    channel: "stable",
    commit: HERMES_COMMIT,
    installerUrl: `${RAW_INSTALLERS}/${HERMES_COMMIT}/scripts/install.sh`,
    installerSha256: HERMES_INSTALL_SHA256,
  });
  assert.deepEqual(requests, []);
});

test("latest resolves the main head and its commit-pinned installer", async () => {
  const requests = [];
  const descriptor = await resolveHermesRelease("latest", {
    apiBaseUrl: `${API}/`,
    fetchImpl: fixtureFetch({ sha: MAIN_COMMIT }, requests),
  });

  assert.match(descriptor.commit, /^[0-9a-f]{40}$/);
  assert.deepEqual(descriptor, {
    channel: "latest",
    commit: MAIN_COMMIT,
    installerUrl: `${RAW_INSTALLERS}/${MAIN_COMMIT}/scripts/install.sh`,
    installerSha256: null,
  });
  assert.notEqual(descriptor.installerSha256, HERMES_INSTALL_SHA256);
  assert.deepEqual(requests.map(endpoint), ["/repos/NousResearch/hermes-agent/commits/main"]);
});

test("latest falls back to git info/refs over HTTPS when the GitHub API rate-limits (403/429)", async () => {
  const refsUrl = "http://127.0.0.1:9/hermes-agent.git/info/refs?service=git-upload-pack";
  const pkt = (line) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
  const pktLine = `${pkt("# service=git-upload-pack\n")}0000${pkt(`${MAIN_COMMIT} refs/heads/main\n`)}0000`;
  for (const status of [403, 429]) {
    const requested = [];
    const descriptor = await resolveHermesRelease("latest", {
      apiBaseUrl: `${API}/`,
      gitRefsUrl: refsUrl,
      fetchImpl: async (url) => {
        requested.push(String(url));
        if (String(url) === refsUrl) {
          return new Response(pktLine, { status: 200 });
        }
        return jsonResponse({ message: "API rate limit exceeded" }, status);
      },
    });
    assert.deepEqual(requested, [`${API}/commits/main`, refsUrl]);
    assert.equal(descriptor.commit, MAIN_COMMIT);
    assert.equal(descriptor.installerUrl, `${RAW_INSTALLERS}/${MAIN_COMMIT}/scripts/install.sh`);
    assert.equal(descriptor.installerSha256, null);
  }

  await assert.rejects(
    resolveHermesRelease("latest", {
      apiBaseUrl: `${API}/`,
      gitRefsUrl: refsUrl,
      fetchImpl: async (url) =>
        String(url) === refsUrl
          ? new Response("0000not-a-valid-ref", { status: 200 })
          : jsonResponse({ message: "rate limited" }, 403),
    }),
    /40-character sha/i,
  );
});

test("release resolution rejects unavailable heads and malformed commits without stable fallback", async () => {
  await assertLatestFailure(fixtureFetch({ sha: MAIN_COMMIT }, [], 503), /503/);
  await assertLatestFailure(async () => {
    throw new Error("transport unavailable");
  }, /transport unavailable/);
  await assertLatestFailure(async () => new Response("{not-json", { status: 200 }));
  await assertLatestFailure(async () => new Response(null, { status: 200 }));

  for (const metadata of [null, [], "metadata", 42, true]) {
    await assertLatestFailure(async () => jsonResponse(metadata), /not an object/i);
  }

  const invalidShas = [
    undefined,
    null,
    42,
    "",
    MAIN_COMMIT.slice(1),
    MAIN_COMMIT.toUpperCase(),
    `${MAIN_COMMIT}\n`,
    `${MAIN_COMMIT}\n${MAIN_COMMIT}`,
    `${MAIN_COMMIT}0`,
    `${MAIN_COMMIT.slice(0, -1)}g`,
  ];
  for (const sha of invalidShas) {
    await assertLatestFailure(async () => jsonResponse({ sha }), /sha/i);
  }
  await assertLatestFailure(async () => jsonResponse({}), /sha/i);
});

test("release selection rejects unknown channels before fetching", async () => {
  for (const channel of ["next", "beta"]) {
    const requests = [];
    await assert.rejects(
      resolveHermesRelease(channel, {
        fetchImpl: async (url) => {
          requests.push(String(url));
          throw new Error("unknown channels must not fetch");
        },
      }),
      new RegExp(`unknown channel: ${channel}`, "i"),
    );
    assert.deepEqual(requests, []);
  }
});

test("the command reports both channel descriptors through its entry point against loopback fixtures", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "aiand-hermes-release-channels-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const userProfile = join(root, "user-profile");
  const aiandHome = join(root, "aiand-home");
  const config = join(root, "config");
  for (const directory of [home, userProfile, aiandHome, config]) {
    mkdirSync(directory, { recursive: true });
  }

  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    requests.push({
      path: `${url.pathname}${url.search}`,
      authorization: request.headers.authorization,
    });
    response.setHeader("content-type", "application/json");
    if (url.pathname === "/latest/commits/main" && url.search === "") {
      response.end(JSON.stringify({ sha: MAIN_COMMIT }));
      return;
    }
    if (url.pathname === "/failure/commits/main" && url.search === "") {
      response.statusCode = 503;
      response.end(JSON.stringify({ message: "main is unavailable" }));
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
  const origin = `http://127.0.0.1:${server.address().port}`;
  // An allow-listed harness environment carries no host API keys or sign-in
  // state into the command. Every home/config root is fresh and empty.
  const env = {
    ...harnessEnv(),
    HOME: home,
    USERPROFILE: userProfile,
    AIAND_HOME: aiandHome,
    AIAND_CONFIG_DIR: config,
    PATH: hermeticPath(dirname(process.execPath)),
  };
  assert.equal(env.AIAND_API_KEY, undefined);
  assert.equal(env.AIAND_PROFILE, undefined);
  if (process.platform === "win32") {
    env.SystemRoot = process.env.SystemRoot;
    assert.ok(env.SystemRoot);
    assert.equal(env.SystemRoot, process.env.SystemRoot);
  }

  const stable = await runCommand(["stable"], env);
  assert.equal(stable.status, 0, stable.stderr);
  assert.equal(stable.stderr, "");
  assert.equal(
    stable.stdout,
    `${JSON.stringify({
      channel: "stable",
      commit: HERMES_COMMIT,
      installerUrl: `${RAW_INSTALLERS}/${HERMES_COMMIT}/scripts/install.sh`,
      installerSha256: HERMES_INSTALL_SHA256,
    })}\n`,
  );

  const latest = await runCommand(["latest", `${origin}/latest`], env);
  assert.equal(latest.status, 0, latest.stderr);
  assert.equal(latest.stderr, "");
  assert.equal(
    latest.stdout,
    `${JSON.stringify({
      channel: "latest",
      commit: MAIN_COMMIT,
      installerUrl: `${RAW_INSTALLERS}/${MAIN_COMMIT}/scripts/install.sh`,
      installerSha256: null,
    })}\n`,
  );

  const failure = await runCommand(["latest", `${origin}/failure`], env);
  assert.notEqual(failure.status, 0);
  assert.equal(failure.stdout, "");
  assert.match(failure.stderr, /hermes-release-channels:.*latest.*503/);
  assert.deepEqual(requests, [
    { path: "/latest/commits/main", authorization: undefined },
    { path: "/failure/commits/main", authorization: undefined },
  ]);
  for (const directory of [home, userProfile, aiandHome, config]) {
    assert.deepEqual(readdirSync(directory), []);
  }
});
