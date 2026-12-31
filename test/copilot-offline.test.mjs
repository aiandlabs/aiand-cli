import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  cliEnv,
  FAKE_API_KEY,
  hermeticPath,
  plantStub,
  plantWindowsTools,
  runCli,
  startMockGateway,
  withTestEnv,
} from "./helpers.mjs";

const DIRECT_HOST = "copilot-offline-direct.invalid";
const DENY_ARG = "--deny-tool=shell(aiand key export)";

const COPILOT_FIXTURE = String.raw`
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import tls from "node:tls";

const providerFile =
  process.env.COPILOT_PROVIDERS_CONFIG ?? join(process.env.COPILOT_HOME, "providers.json");
if (!providerFile) throw new Error("COPILOT_PROVIDERS_CONFIG is missing");
const wiring = JSON.parse(readFileSync(providerFile, "utf8"));
const provider = wiring.providers.find((row) => row.name === "aiand");
if (!provider) throw new Error("the aiand provider is missing");
const model = wiring.models.find((row) => row.provider === "aiand")?.wireModel;
if (!model) throw new Error("the aiand model is missing");

function directTlsAttempt() {
  return new Promise((resolve) => {
    let secureConnect = false;
    let receivedBytes = 0;
    let settled = false;
    const socket = tls.connect({
      host: DIRECT_HOST,
      port: 443,
      servername: DIRECT_HOST,
      rejectUnauthorized: true,
    });
    const finish = (errorCode) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        host: DIRECT_HOST,
        port: 443,
        rejectUnauthorized: true,
        errorCode,
        secureConnect,
        receivedBytes,
      });
    };
    socket.setTimeout(5000, () => finish("ETIMEDOUT"));
    socket.once("secureConnect", () => {
      secureConnect = true;
    });
    socket.on("data", (chunk) => {
      receivedBytes += chunk.length;
    });
    socket.once("error", (error) => finish(error.code ?? "ERROR"));
    socket.once("close", () => finish("SOCKET_CLOSED"));
  });
}

const direct = await directTlsAttempt();
const request = {
  model,
  messages: [{ role: "user", content: "hi" }],
  stream: false,
};
const response = await fetch(provider.baseUrl + "/chat/completions", {
  method: "POST",
  headers: {
    Authorization: "Bearer " + provider.apiKey,
    "Content-Type": "application/json",
  },
  body: JSON.stringify(request),
  signal: AbortSignal.timeout(5000),
});
const completion = await response.json();
const capture = {
  env: { ...process.env },
  args: process.argv.slice(2),
  providerFile,
  direct,
  gateway: {
    url: provider.baseUrl + "/chat/completions",
    status: response.status,
    request,
    completion,
  },
};
writeFileSync(process.env.AIAND_TEST_COPILOT_CAPTURE, JSON.stringify(capture, null, 2) + "\n");
process.stdout.write("copilot-gateway-response:" + completion.choices[0].message.content + "\n");
`.replaceAll("DIRECT_HOST", JSON.stringify(DIRECT_HOST));

const box = withTestEnv("aiand-copilot-offline-", () => {});

async function prepareCase(name, inheritedOffline) {
  const root = mkdtempSync(join(box.dir, `${name}-`));
  const home = join(root, "aiand-home");
  const userHome = join(root, "user-home");
  const cfg = join(root, "config");
  const bin = join(root, "bin");
  const copilotHome = join(root, "persistent-copilot-home");
  const fixture = join(root, "copilot-fixture.mjs");
  mkdirSync(home, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  mkdirSync(cfg, { recursive: true });
  if (process.platform === "win32") {
    // Keep Windows argv out of a .cmd/POSIX-sh double: the deny argument has
    // shell metacharacters, and the native launcher passes it straight to Node.
    plantWindowsTools(bin, { "copilot.exe": COPILOT_FIXTURE });
  } else {
    writeFileSync(fixture, COPILOT_FIXTURE);
    plantStub(bin, "copilot", `exec "${process.execPath}" "${fixture}" "$@"`);
  }

  const state = {
    root,
    home,
    cfg,
    copilotHome,
    capture: join(root, "capture.json"),
    netLog: join(root, "direct-network.log"),
    gatewayLog: join(root, "gateway.jsonl"),
    inheritedOffline,
    gateway: await startMockGateway({ args: ["--log", join(root, "gateway.jsonl")] }),
  };
  state.cli = (args) =>
    runCli(args, {
      env: cliEnv({
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: cfg,
        AIAND_API_KEY: FAKE_API_KEY,
        AIAND_ALLOW_KEY_TO: state.gateway.url,
        AIAND_BASE_URL: state.gateway.url,
        AIAND_KEY_STORAGE: "plaintext",
        AIAND_TEST_ALLOW_NETWORK: undefined,
        AIAND_TEST_COPILOT_CAPTURE: state.capture,
        AIAND_TEST_NET_LOG: state.netLog,
        COPILOT_HOME: copilotHome,
        COPILOT_PROVIDERS_CONFIG: undefined,
        COPILOT_MODEL: undefined,
        COPILOT_OFFLINE: inheritedOffline,
        HOME: userHome,
        NODE_TLS_REJECT_UNAUTHORIZED: undefined,
        ...(process.platform === "win32" ? { PATHEXT: ".EXE" } : {}),
        PATH: hermeticPath(bin, dirname(process.execPath), "/usr/bin", "/bin"),
        // Windows inherits this as Path; do not leave two aliases disagreeing.
        Path: undefined,
        USERPROFILE: userHome,
      }),
      cwd: root,
      timeoutMs: 30_000,
    });
  return state;
}

function gatewayRequests(state) {
  const text = readFileSync(state.gatewayLog, "utf8").trim();
  return text ? text.split("\n").map((line) => JSON.parse(line)) : [];
}

function assertLaunch(state, result, expectedArgs) {
  assert.equal(result.code, 0, result.stderr);
  const capture = JSON.parse(readFileSync(state.capture, "utf8"));
  assert.equal(capture.env.COPILOT_OFFLINE, "true");
  assert.notEqual(capture.env.COPILOT_OFFLINE, state.inheritedOffline);
  assert.equal(Object.hasOwn(capture.env, "AIAND_API_KEY"), false);
  assert.equal(JSON.stringify(capture.env).includes(FAKE_API_KEY), false);
  assert.deepEqual(capture.args, expectedArgs);

  assert.deepEqual(capture.direct, {
    host: DIRECT_HOST,
    port: 443,
    rejectUnauthorized: true,
    errorCode: "ECONNREFUSED",
    secureConnect: false,
    receivedBytes: 0,
  });
  assert.deepEqual(readFileSync(state.netLog, "utf8").trim().split("\n"), [`tls://${DIRECT_HOST}`]);

  assert.equal(capture.gateway.status, 200);
  const content = capture.gateway.completion.choices[0].message.content;
  assert.equal(content, `echo:${capture.gateway.request.model}`);
  assert.match(result.stdout, new RegExp(`copilot-gateway-response:${content}`));
  const completions = gatewayRequests(state).filter(
    (request) => request.method === "POST" && request.path === "/v1/chat/completions",
  );
  assert.equal(completions.length, 1);
  assert.equal(completions[0].auth, `Bearer ${FAKE_API_KEY}`);
  assert.deepEqual(JSON.parse(completions[0].body), capture.gateway.request);
  return capture;
}

test("aiand copilot and run-agent copilot enforce offline mode without blocking gateway inference", async () => {
  const fresh = await prepareCase("fresh", "false");
  try {
    const result = await fresh.cli(["copilot", "-p", "hi"]);
    assert.match(result.stderr, /GitHub Copilot is now using ai&\./);
    assertLaunch(fresh, result, [DENY_ARG, "-p", "hi"]);
    const providers = JSON.parse(readFileSync(join(fresh.copilotHome, "providers.json"), "utf8"));
    const provider = providers.providers.find((row) => row.name === "aiand");
    assert.equal(provider.baseUrl, `${fresh.gateway.url}/v1`);
    assert.equal(provider.apiKey, FAKE_API_KEY);
    assert.equal(existsSync(join(fresh.copilotHome, "settings.json")), true);
  } finally {
    await fresh.gateway.stop();
  }

  const wired = await prepareCase("already-wired", "offline-disabled-by-parent");
  try {
    const on = await wired.cli(["copilot", "on"]);
    assert.equal(on.code, 0, on.stderr);
    const managedFiles = ["providers.json", "settings.json"].map((file) =>
      join(wired.copilotHome, file),
    );
    const before = managedFiles.map((file) => readFileSync(file));
    const result = await wired.cli(["copilot", "-p", "hi"]);
    assert.doesNotMatch(result.stderr, /now using ai&/);
    assertLaunch(wired, result, [DENY_ARG, "-p", "hi"]);
    assert.deepEqual(
      managedFiles.map((file) => readFileSync(file)),
      before,
      "the already-wired reopen left the managed files byte-identical",
    );
  } finally {
    await wired.gateway.stop();
  }

  const launcher = await prepareCase("launcher", "");
  try {
    const result = await launcher.cli(["run-agent", "copilot", "--", "-p", "hi"]);
    const capture = assertLaunch(launcher, result, ["--no-auto-update", DENY_ARG, "-p", "hi"]);
    assert.equal(existsSync(capture.env.COPILOT_HOME), false, "the session overlay was removed");
    assert.equal(existsSync(capture.providerFile), false, "the overlay key file was removed");
    assert.equal(
      existsSync(launcher.copilotHome),
      false,
      "the launcher left no persistent Copilot home wiring",
    );
  } finally {
    await launcher.gateway.stop();
  }
});
