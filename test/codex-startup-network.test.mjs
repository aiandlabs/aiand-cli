import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { startSmokeDouble } from "../scripts/smoke-double.mjs";
import {
  catalogModel,
  FAKE_API_KEY,
  harnessEnv,
  hermeticPath,
  plantWindowsTools,
  runCli,
  seedCatalogCache,
  systemRootEnv,
} from "./helpers.mjs";

const MODEL = "zai-org/glm-5.3";
const UPDATE_OVERRIDE = "check_for_update_on_startup=false";
const WIN = process.platform === "win32";
const USER_CONFIG = `# user-owned plugin and MCP configuration
[mcp_servers.docs]
command = "docs-mcp"
args = ["--from-user"]

[plugins.local]
enabled = true
path = "/user/plugin"
`;

// A local Codex double, not a live Codex install. Its update request must be
// rejected by test/net-guard.mjs; completing it is a test failure. Only exec
// makes a successful request, to the loopback Responses double.
const CODEX_DOUBLE = `import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--version") {
  process.stdout.write("codex-cli 0.177.0\\n");
  process.exit(0);
}
appendFileSync(process.env.CODEX_TEST_ARGV_LOG, JSON.stringify(args) + "\\n");

let profile = null;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--profile" || arg === "-p") {
    profile = args[index + 1] ?? null;
    index += 1;
  } else if (arg.startsWith("--profile=")) {
    profile = arg.slice("--profile=".length);
  } else if (arg.startsWith("-p") && arg.length > 2) {
    profile = arg.slice(2);
  }
}
const configPath = join(
  process.env.CODEX_HOME,
  profile === null ? "config.toml" : profile + ".config.toml",
);
let config = "";
try {
  config = readFileSync(configPath, "utf8");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
let updatesDisabled = /^check_for_update_on_startup\\s*=\\s*false(?:\\s*#.*)?$/m.test(config);
let baseUrl = /^base_url\\s*=\\s*"([^"]+)"$/m.exec(config)?.[1];
let model = /^model\\s*=\\s*"([^"]+)"$/m.exec(config)?.[1];
const passthrough = [];
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "-c") {
    const pair = args[index + 1] ?? "";
    index += 1;
    if (pair.startsWith("check_for_update_on_startup=")) {
      updatesDisabled = pair === "check_for_update_on_startup=false";
    }
    if (pair.startsWith("model_providers.aiand=")) {
      baseUrl = /base_url\\s*=\\s*"([^"]+)"/.exec(pair)?.[1] ?? baseUrl;
    }
    if (pair.startsWith("model=")) model = JSON.parse(pair.slice("model=".length));
    continue;
  }
  if (arg === "--profile" || arg === "-p") {
    index += 1;
    continue;
  }
  if (arg.startsWith("--profile=") || (arg.startsWith("-p") && arg.length > 2)) continue;
  passthrough.push(arg);
}

if ((passthrough.length === 0 || passthrough[0] === "resume") && !updatesDisabled) {
  const label = passthrough[0] ?? "open";
  const updateUrl = "https://codex-" + label + "-startup-update.invalid/release.json";
  let caught = false;
  try {
    await fetch(updateUrl);
  } catch (error) {
    if (
      !(error instanceof TypeError) ||
      error.cause?.code !== "ECONNREFUSED" ||
      !String(error.cause?.message).includes("blocked by test/net-guard.mjs")
    ) {
      throw error;
    }
    appendFileSync(process.env.CODEX_TEST_UPDATE_CAUGHT_LOG, updateUrl + "\\n");
    caught = true;
  }
  if (!caught) throw new Error("the non-loopback update request unexpectedly completed");
}

if (passthrough[0] !== "exec") process.exit(0);
if (!baseUrl || !model) throw new Error("exec did not receive the configured provider and model");
const response = await fetch(baseUrl.replace(/\\/$/, "") + "/responses", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model,
    input: [{ role: "user", content: [{ type: "input_text", text: "fixture" }] }],
    reasoning: { effort: "high" },
  }),
});
if (!response.ok) throw new Error("Responses double returned " + response.status);
const events = await response.text();
if (!events.includes("response.completed")) throw new Error("Responses stream did not complete");
process.stdout.write("Responses inference completed for " + model + "\\n");
`;

function readLines(path) {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

const readJsonLines = (path) => readLines(path).map((line) => JSON.parse(line));

function plantCodex(root) {
  plantWindowsTools(root.bin, { [WIN ? "codex.exe" : "codex"]: CODEX_DOUBLE });
  const userPolicy = "HKCU\\Software\\Policies\\aiand\\cli";
  const machinePolicy = "HKLM\\Software\\Policies\\aiand\\cli";
  plantWindowsTools(root.sysroot, {
    "System32/reg.exe": `
const hive = process.argv[3];
if (hive === ${JSON.stringify(userPolicy)}) process.exit(1);
if (hive === ${JSON.stringify(machinePolicy)}) {
  const telemetry = process.env.AIAND_TEST_MANAGED_TELEMETRY;
  if (telemetry === "false" || telemetry === "true") {
    const value = telemetry === "false" ? "0x0" : "0x1";
    process.stdout.write("\\r\\n" + hive + "\\r\\n    telemetry    REG_DWORD    " + value + "\\r\\n");
    process.exit(0);
  }
  process.exit(1);
}
process.exit(2);
`,
    ...(WIN
      ? {
          "System32/whoami.exe": `
process.stdout.write('"host\\\\me","S-1-5-21-111-222-333-1001"\\r\\n');
`,
          "System32/icacls.exe": `
const [target, ...args] = process.argv.slice(2);
if (args.length === 0) {
  process.stdout.write(target + " S-1-5-21-111-222-333-1001:(OI)(CI)(F)\\r\\n\\r\\n");
}
`,
        }
      : {}),
  });
}

function makeFixture(t, label) {
  const dir = mkdtempSync(join(tmpdir(), `aiand-codex-startup-${label}-`));
  const root = {
    dir,
    home: join(dir, "home"),
    aiandHome: join(dir, "aiand-home"),
    config: join(dir, "config"),
    codexHome: join(dir, "codex-home"),
    bin: join(dir, "bin"),
    sysroot: join(dir, "sysroot"),
    argvLog: join(dir, "codex-argv.jsonl"),
    requestsLog: join(dir, "responses-requests.jsonl"),
    blockedLog: join(dir, "blocked-update-attempts.log"),
    caughtLog: join(dir, "caught-blocked-updates.log"),
  };
  for (const path of [root.home, root.aiandHome, root.config, root.codexHome]) {
    mkdirSync(path, { recursive: true });
  }
  writeFileSync(join(root.codexHome, "config.toml"), USER_CONFIG);
  plantCodex(root);
  t.after(async () => {
    // Windows cannot reliably remove a live child's fixture tree.
    try {
      const child = root.double;
      if (child?.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill();
        await closed;
      }
    } finally {
      rmSync(root.dir, { recursive: true, force: true });
    }
  });
  return root;
}

function fixtureEnv(root, baseUrl, telemetry, logs = {}) {
  const preload = `--import=${pathToFileURL(join(import.meta.dirname, "fake-platform.mjs")).href}`;
  const raw = {
    ...harnessEnv(),
    AIAND_HOME: root.aiandHome,
    AIAND_CONFIG_DIR: root.config,
    AIAND_API_KEY: FAKE_API_KEY,
    AIAND_ALLOW_KEY_TO: baseUrl,
    AIAND_AUTH_URL: baseUrl,
    AIAND_BASE_URL: baseUrl,
    AIAND_KEY_STORAGE: "plaintext",
    AIAND_PROFILE: undefined,
    AIAND_SYSTEM_PROXY: "0",
    AIAND_TEST_ALLOW_NETWORK: undefined,
    AIAND_TEST_MANAGED_TELEMETRY: telemetry === undefined ? undefined : String(telemetry),
    AIAND_TEST_NET_LOG: logs.blockedLog ?? root.blockedLog,
    AIAND_TEST_PLATFORM: undefined,
    AIAND_TEST_POLICY_PLATFORM: "win32",
    CI: "1",
    CODEX_API_KEY: undefined,
    CODEX_HOME: root.codexHome,
    CODEX_TEST_ARGV_LOG: root.argvLog,
    CODEX_TEST_UPDATE_CAUGHT_LOG: logs.caughtLog ?? root.caughtLog,
    HOME: root.home,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, preload].filter(Boolean).join(" "),
    NO_COLOR: "1",
    OPENAI_API_KEY: undefined,
    PATH: hermeticPath(root.bin, dirname(process.execPath), ...(WIN ? [] : ["/usr/bin", "/bin"])),
    ...(WIN ? { PATHEXT: ".EXE" } : {}),
    USERPROFILE: root.home,
    ...systemRootEnv(root.sysroot),
  };
  return Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined));
}

async function startDouble(root) {
  const { child, baseUrl } = await startSmokeDouble(root.dir, { logPath: root.requestsLog });
  root.double = child;
  seedCatalogCache(root.config, {
    baseUrl,
    apiKey: FAKE_API_KEY,
    models: [
      catalogModel(MODEL, {
        capabilities: ["text", "vision", "tool_calling"],
        reasoning_efforts: ["low", "high", "max"],
        reasoning_effort_default: "max",
      }),
    ],
  });
  return baseUrl;
}

async function cli(root, env, args) {
  const result = await runCli(args, { env, cwd: root.dir });
  assert.equal(result.code, 0, `${args.join(" ")}\n${result.stderr}`);
  return result;
}

function assertLauncherArgs(args, passthrough, updatesSuppressed) {
  const injected = args.slice(0, args.length - passthrough.length);
  assert.deepEqual(args.slice(args.length - passthrough.length), passthrough);
  assert.ok(injected.every((arg, index) => index % 2 === 1 || arg === "-c"));
  assert.equal(injected.filter((arg) => arg === UPDATE_OVERRIDE).length, updatesSuppressed ? 1 : 0);
  if (updatesSuppressed) assert.equal(injected[injected.indexOf(UPDATE_OVERRIDE) - 1], "-c");
}

test("managed telemetry false suppresses Codex open startup updates through dist/index.js", async (t) => {
  const root = makeFixture(t, "open");
  const baseUrl = await startDouble(root);
  const env = fixtureEnv(root, baseUrl, false);
  const profile = join(root.codexHome, "aiand.config.toml");
  writeFileSync(profile, USER_CONFIG);

  await cli(root, env, ["codex", "on", "--model", MODEL]);
  const profileAfterOn = readFileSync(profile);
  assert.equal(
    profileAfterOn.toString("utf8").match(/^check_for_update_on_startup = false$/gm)?.length,
    1,
  );
  const baseConfigAfterOn = readFileSync(join(root.codexHome, "config.toml"));

  await cli(root, env, ["codex"]);
  assert.deepEqual(
    readFileSync(profile),
    profileAfterOn,
    "runtime open did not rewrite the profile",
  );
  assert.deepEqual(readFileSync(join(root.codexHome, "config.toml")), baseConfigAfterOn);

  await cli(root, env, ["codex", "exec", "fixture prompt"]);
  assert.deepEqual(readFileSync(profile), profileAfterOn);
  assert.deepEqual(readFileSync(join(root.codexHome, "config.toml")), baseConfigAfterOn);

  const calls = readJsonLines(root.argvLog);
  assert.deepEqual(calls, [
    ["--profile", "aiand", "-c", UPDATE_OVERRIDE],
    ["--profile", "aiand", "-c", UPDATE_OVERRIDE, "exec", "fixture prompt"],
  ]);
  assert.deepEqual(readJsonLines(root.requestsLog), [
    { method: "POST", path: "/v1/responses", model: MODEL },
  ]);
  assert.deepEqual(readLines(root.blockedLog), [], "managed false attempted no startup update");
  assert.deepEqual(readLines(root.caughtLog), []);
});

test("managed telemetry false suppresses Codex Launcher startup and resume updates without blocking Responses inference through dist/index.js", async (t) => {
  const root = makeFixture(t, "launcher");
  const baseUrl = await startDouble(root);
  const env = fixtureEnv(root, baseUrl, false);
  const baseConfig = readFileSync(join(root.codexHome, "config.toml"));
  const journeys = [[], ["resume", "--last"], ["exec", "fixture prompt"]];

  for (const passthrough of journeys) {
    await cli(root, env, ["run-agent", "codex", "--", ...passthrough]);
  }
  assert.deepEqual(readFileSync(join(root.codexHome, "config.toml")), baseConfig);
  const calls = readJsonLines(root.argvLog);
  assert.equal(calls.length, journeys.length);
  for (const [index, passthrough] of journeys.entries()) {
    assertLauncherArgs(calls[index], passthrough, true);
  }
  assert.deepEqual(readJsonLines(root.requestsLog), [
    { method: "POST", path: "/v1/responses", model: MODEL },
  ]);
  assert.deepEqual(readLines(root.blockedLog), [], "managed false attempted no startup update");
  assert.deepEqual(readLines(root.caughtLog), []);

  // Absent and true policies remain controls: the same real entry point reaches
  // the guarded update request, which the stub catches before exec is attempted.
  for (const [label, telemetry] of [
    ["absent", undefined],
    ["true", true],
  ]) {
    const blockedLog = join(root.dir, `control-${label}-blocked.log`);
    const caughtLog = join(root.dir, `control-${label}-caught.log`);
    const controlEnv = fixtureEnv(root, baseUrl, telemetry, { blockedLog, caughtLog });
    await cli(root, controlEnv, ["run-agent", "codex", "--"]);
    const controlCall = readJsonLines(root.argvLog).at(-1);
    assertLauncherArgs(controlCall, [], false);
    assert.deepEqual(readLines(blockedLog), [
      "https://codex-open-startup-update.invalid/release.json",
    ]);
    assert.deepEqual(readLines(caughtLog), readLines(blockedLog));
  }
  assert.deepEqual(
    readLines(root.blockedLog),
    [],
    "control attempts stayed out of the managed log",
  );
  assert.deepEqual(readJsonLines(root.requestsLog), [
    { method: "POST", path: "/v1/responses", model: MODEL },
  ]);
});

test("managed Codex launches keep one update policy and preserve unrelated options", async (t) => {
  const root = makeFixture(t, "config-args");
  const baseUrl = await startDouble(root);
  const env = fixtureEnv(root, baseUrl, false);
  await cli(root, env, ["codex", "on", "--model", MODEL]);
  const other = 'approval_policy="never"';
  const update = "check_for_update_on_startup=true";
  for (const start of [
    ["codex", "--"],
    ["run-agent", "codex", "--"],
  ]) {
    for (const attempt of [
      ["-c", update],
      ["--config", update],
      [`--config=${update}`],
      [`-c=${update}`],
      [`-c${update}`],
      ["-c", '"check_for_update_on_startup" = true'],
    ]) {
      await cli(root, env, [
        ...start,
        ...attempt,
        "-c",
        other,
        "--config",
        update,
        "resume",
        "--last",
      ]);
      const args = readJsonLines(root.argvLog).at(-1);
      assert.equal(args.filter((a) => a === UPDATE_OVERRIDE).length, 1);
      assert.deepEqual(
        args.filter((a) => a.includes("check_for_update_on_startup")),
        [UPDATE_OVERRIDE],
      );
      assert.deepEqual(args.slice(-4), ["-c", other, "resume", "--last"]);
    }
  }
  assert.deepEqual(readLines(root.blockedLog), []);
  assert.deepEqual(readLines(root.caughtLog), []);
});
