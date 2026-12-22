import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test, { describe } from "node:test";
import { pathToFileURL } from "node:url";
import {
  cliEnv,
  FAKE_API_KEY,
  hermeticPath,
  plantStub,
  plantWindowsTools,
  runCli,
  startMockGateway,
  systemRootEnv,
  withTestEnv,
} from "./helpers.mjs";

const box = withTestEnv("aiand-login-policy-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "config");
  process.env.AIAND_KEY_STORAGE = "plaintext";
  process.env.CI = "1";
  process.env.NO_COLOR = "1";
  delete process.env.AIAND_API_KEY;
  delete process.env.AIAND_ALLOW_KEY_TO;
  delete process.env.AIAND_AUTH_URL;
  delete process.env.AIAND_BASE_URL;
  delete process.env.AIAND_PROFILE;
});

const WINDOWS_USER_POLICY_KEY = "HKCU\\Software\\Policies\\aiand\\cli";
const WINDOWS_MACHINE_POLICY_KEY = "HKLM\\Software\\Policies\\aiand\\cli";
const FAKE_PLATFORM_PRELOAD = `--import=${
  pathToFileURL(join(import.meta.dirname, "fake-platform.mjs")).href
}`;
const FAKE_TTY_PRELOAD = `--import=${
  pathToFileURL(join(import.meta.dirname, "fake-tty.mjs")).href
}`;

function sandbox(prefix) {
  return mkdtempSync(join(box.dir, prefix));
}

function windowsLoginCli({
  root = sandbox("cli-"),
  managedBaseUrl,
  allowedAgents,
  allowedModels,
  machineFailure = false,
  malformedMachine = false,
  credential,
} = {}) {
  const home = join(root, "home");
  const cfg = join(root, "config");
  const sysroot = join(root, "sysroot");
  const machineHasPolicy =
    managedBaseUrl !== undefined || allowedAgents !== undefined || allowedModels !== undefined;
  const machineOutput = malformedMachine
    ? `\r\n${WINDOWS_MACHINE_POLICY_KEY}\r\n  malformed registry output\r\n`
    : [
        "",
        WINDOWS_MACHINE_POLICY_KEY,
        ...(managedBaseUrl === undefined ? [] : [`    baseUrl    REG_SZ    ${managedBaseUrl}`]),
        ...(allowedAgents === undefined
          ? []
          : [`    allowedAgents    REG_MULTI_SZ    ${allowedAgents.join("\\0")}`]),
        ...(allowedModels === undefined
          ? []
          : [`    allowedModels    REG_MULTI_SZ    ${allowedModels.join("\\0")}`]),
        "",
      ].join("\r\n");
  plantWindowsTools(sysroot, {
    "System32/reg.exe": `
const hive = process.argv[3];
if (hive === ${JSON.stringify(WINDOWS_USER_POLICY_KEY)}) process.exit(1);
if (hive === ${JSON.stringify(WINDOWS_MACHINE_POLICY_KEY)}) {
  if (${JSON.stringify(machineFailure)}) process.exit(2);
  if (${JSON.stringify(!machineHasPolicy)}) process.exit(1);
  process.stdout.write(${JSON.stringify(machineOutput)});
  process.exit(0);
}
process.exit(2);
`,
  });

  const env = cliEnv({
    AIAND_HOME: home,
    AIAND_CONFIG_DIR: cfg,
    AIAND_KEY_STORAGE: "plaintext",
    AIAND_API_KEY: undefined,
    AIAND_ALLOW_KEY_TO: undefined,
    AIAND_AUTH_URL: undefined,
    AIAND_BASE_URL: undefined,
    AIAND_PROFILE: undefined,
    AIAND_TEST_ALLOW_NETWORK: undefined,
    AIAND_TEST_NET_LOG: undefined,
    AIAND_TEST_PLATFORM: "win32",
    AIAND_PROXY_RELAUNCHED: undefined,
    ALL_PROXY: undefined,
    CI: "1",
    HOME: home,
    HTTP_PROXY: undefined,
    HTTPS_PROXY: undefined,
    NO_COLOR: "1",
    NO_PROXY: undefined,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, FAKE_PLATFORM_PRELOAD].filter(Boolean).join(" "),
    NODE_USE_ENV_PROXY: undefined,
    all_proxy: undefined,
    http_proxy: undefined,
    https_proxy: undefined,
    no_proxy: undefined,
    PATH: hermeticPath(dirname(process.execPath)),
    USERPROFILE: home,
    ...systemRootEnv(sysroot),
  });
  const cli = { root, home, cfg, sysroot, env };
  if (credential) seedDefaultCredential(cli, credential.url, credential);
  return cli;
}

const AGENT_CAPTURE_STUB = `[ -n "$AIAND_CAPTURE" ] || exit 42
env > "$AIAND_CAPTURE.env"
printf '%s\\n' "$@" > "$AIAND_CAPTURE.args"
if [ "$1" = "--settings" ] && [ -f "$2" ]; then cp "$2" "$AIAND_CAPTURE.overlay"; fi
exit 0`;

/** Agent commands need the Windows registry fixture, but their binaries must
 * still be launched by the host OS. The preload scopes the platform lie to
 * readManagedPolicy; everything else sees the real test host. */
function windowsAgentCli(options = {}) {
  const cli = windowsLoginCli(options);
  const bin = join(cli.root, "bin");
  if (process.platform === "win32") {
    // A real .exe avoids sending these fixtures through the fake SystemRoot's
    // (deliberately absent) cmd.exe when the policy registry is also faked.
    const captureExe = `
const fs = await import("node:fs");
const capture = process.env.AIAND_CAPTURE;
if (!capture) process.exit(42);
fs.writeFileSync(capture + ".env", Object.entries(process.env).map(([key, value]) => key + "=" + value).join("\\n") + "\\n");
fs.writeFileSync(capture + ".args", process.argv.slice(2).join("\\n") + "\\n");
if (process.argv[2] === "--settings" && fs.existsSync(process.argv[3])) fs.copyFileSync(process.argv[3], capture + ".overlay");
`;
    plantWindowsTools(
      bin,
      Object.fromEntries(
        ["opencode", "claude", "copilot"].map((agent) => [`${agent}.exe`, captureExe]),
      ),
    );
    plantWindowsTools(cli.sysroot, {
      "System32/whoami.exe": `
process.stdout.write('"host\\\\me","S-1-5-21-111-222-333-1001"\\r\\n');
`,
      "System32/icacls.exe": `
const [target, ...args] = process.argv.slice(2);
if (args.length === 0) {
  process.stdout.write(target + " S-1-5-21-111-222-333-1001:(OI)(CI)(F)\\r\\n\\r\\n");
}
`,
    });
  } else {
    for (const agent of ["opencode", "claude", "copilot"]) {
      plantStub(bin, agent, AGENT_CAPTURE_STUB);
    }
  }
  const capture = join(cli.root, "agent");
  const hostEnv = { ...cli.env };
  delete hostEnv.AIAND_TEST_PLATFORM;
  return {
    ...cli,
    bin,
    capture,
    env: {
      ...hostEnv,
      AIAND_CAPTURE: capture,
      AIAND_TEST_POLICY_PLATFORM: "win32",
      ...(process.platform === "win32" ? { PATHEXT: ".EXE" } : {}),
      PATH: hermeticPath(bin, "/usr/bin", "/bin"),
    },
  };
}

const opencodeConfigPath = (cli) => join(cli.home, ".config", "opencode", "opencode.json");
const capturedAgentEnv = (cli) => readFileSync(`${cli.capture}.env`, "utf8");
const capturedAgentArgs = (cli) =>
  readFileSync(`${cli.capture}.args`, "utf8").split(/\r?\n/).slice(0, -1);

function capturedOpencodeConfig(cli) {
  const match = capturedAgentEnv(cli).match(/^OPENCODE_CONFIG_CONTENT=(.*)$/m);
  assert.ok(match, "OPENCODE_CONFIG_CONTENT reached the fake OpenCode child");
  return JSON.parse(match[1]);
}

function assertNoAgentInvocation(cli) {
  assert.equal(existsSync(`${cli.capture}.env`), false, "the agent was not spawned");
  assert.equal(existsSync(`${cli.capture}.args`), false, "the agent received no arguments");
}

function assertNoOpencodeSetup(cli) {
  assert.equal(existsSync(opencodeConfigPath(cli)), false, "no permanent OpenCode wiring");
  assert.equal(existsSync(join(cli.cfg, "snapshots", "opencode")), false, "no snapshot");
  assert.equal(existsSync(join(cli.cfg, "wired.json")), false, "no wired record");
}

async function withGatewayPair(root, fn) {
  const managedLog = join(root, "managed-gateway.log");
  const competingLog = join(root, "competing-gateway.log");
  const managed = await startMockGateway({ args: ["--log", managedLog] });
  const competing = await startMockGateway({ args: ["--log", competingLog] });
  try {
    await fn({ managed, competing, managedLog, competingLog });
  } finally {
    await competing.stop();
    await managed.stop();
  }
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function seedStoredProfile(cli, url) {
  writeJson(join(cli.cfg, "config.json"), {
    profile: "default",
    profiles: { default: { apiUrl: url, authUrl: url } },
  });
}

function seedDefaultCredential(cli, url, { refreshToken } = {}) {
  seedStoredProfile(cli, url);
  writeJson(join(cli.cfg, "credentials.json"), {
    default: {
      origin: refreshToken === undefined ? "paste" : "device",
      storage: "plaintext",
      bound_to: { api_url: url, auth_url: url },
      ...(refreshToken === undefined ? {} : { expires_at: 1 }),
      user: { id: "u-default", email: "default@example.com" },
    },
  });
  writeJson(join(cli.cfg, "credentials-plaintext.json"), {
    default: JSON.stringify({
      access_token: FAKE_API_KEY,
      ...(refreshToken === undefined ? {} : { refresh_token: refreshToken }),
    }),
  });
}

function seedExistingFixtures(cli, url) {
  seedStoredProfile(cli, url);
  writeJson(join(cli.cfg, "credentials.json"), {
    existing: {
      origin: "paste",
      storage: "plaintext",
      bound_to: { api_url: url, auth_url: url },
      user: { id: "u-existing", email: "existing@example.com" },
    },
  });
  writeJson(join(cli.cfg, "credentials-plaintext.json"), {
    existing: JSON.stringify({ access_token: FAKE_API_KEY }),
  });
}

function fixtureSnapshot(cli) {
  return {
    entries: readdirSync(cli.cfg).sort(),
    files: ["config.json", "credentials.json", "credentials-plaintext.json"].map((name) =>
      readFileSync(join(cli.cfg, name)),
    ),
  };
}

function directorySnapshot(root) {
  const files = {};
  const walk = (directory, prefix = "") => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(path, name);
      else files[name] = readFileSync(path);
    }
  };
  walk(root);
  return files;
}

function requests(log) {
  if (!existsSync(log)) return [];
  const text = readFileSync(log, "utf8").trim();
  return text === "" ? [] : text.split("\n").map((line) => JSON.parse(line));
}

function assertSuccessfulSignIn(cli, result, url, managedLog, competingLog) {
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(
    requests(managedLog)
      .map((request) => request.path)
      .sort(),
    ["/api/orgs", "/api/user"],
  );
  if (competingLog !== undefined) assert.deepEqual(requests(competingLog), []);

  const config = JSON.parse(readFileSync(join(cli.cfg, "config.json"), "utf8"));
  assert.equal(config.profile, "default");
  assert.equal(config.profiles.default.apiUrl, url);
  assert.equal(config.profiles.default.authUrl, url);
  const credentials = JSON.parse(readFileSync(join(cli.cfg, "credentials.json"), "utf8"));
  assert.deepEqual(credentials.default.bound_to, { api_url: url, auth_url: url });
  const plaintext = JSON.parse(readFileSync(join(cli.cfg, "credentials-plaintext.json"), "utf8"));
  assert.equal(JSON.parse(plaintext.default).access_token, FAKE_API_KEY);
}

describe("managed login baseUrl", { concurrency: 1 }, () => {
  test("aiand login --with-token applies managed baseUrl over stored config, environment, and --base-url through dist/index.js", async () => {
    for (const kind of ["stored-config-only", "environment-only", "flag-only"]) {
      const root = sandbox("managed-login-");
      const managedLog = join(root, "managed-gateway.log");
      const competingLog = join(root, "competing-gateway.log");
      const managed = await startMockGateway({ args: ["--log", managedLog] });
      const competing = await startMockGateway({ args: ["--log", competingLog] });
      try {
        const cli = windowsLoginCli({ root, managedBaseUrl: `${managed.url}/` });
        if (kind === "stored-config-only") seedStoredProfile(cli, competing.url);
        const overrides =
          kind === "environment-only"
            ? { AIAND_BASE_URL: competing.url, AIAND_AUTH_URL: competing.url }
            : {};
        const args = ["login", "--with-token"];
        if (kind === "flag-only") args.push("--base-url", competing.url);

        const result = await runCli(args, {
          env: { ...cli.env, ...overrides },
          input: `${FAKE_API_KEY}\n`,
        });

        assertSuccessfulSignIn(cli, result, managed.url, managedLog, competingLog);
      } finally {
        await competing.stop();
        await managed.stop();
      }
    }
  });

  test("aiand login --with-token keeps --base-url behavior when baseUrl policy is absent through dist/index.js", async () => {
    const root = sandbox("unmanaged-login-");
    const gatewayLog = join(root, "gateway.log");
    const gateway = await startMockGateway({ args: ["--log", gatewayLog] });
    try {
      const cli = windowsLoginCli({ root });
      const result = await runCli(["login", "--with-token", "--base-url", gateway.url], {
        env: cli.env,
        input: `${FAKE_API_KEY}\n`,
      });

      assertSuccessfulSignIn(cli, result, gateway.url, gatewayLog);
    } finally {
      await gateway.stop();
    }
  });

  test("aiand login --with-token rejects an invalid managed baseUrl before validation or storage through dist/index.js", async () => {
    const root = sandbox("invalid-managed-login-");
    const gatewayLog = join(root, "gateway.log");
    const gateway = await startMockGateway({ args: ["--log", gatewayLog] });
    try {
      const cli = windowsLoginCli({ root, managedBaseUrl: `${gateway.url}/v1` });
      seedExistingFixtures(cli, gateway.url);
      const before = fixtureSnapshot(cli);

      const result = await runCli(["login", "--with-token"], {
        env: cli.env,
        input: `${FAKE_API_KEY}\n`,
      });

      assert.equal(result.code, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.ok(
        result.stderr.includes(
          `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" has an invalid "baseUrl" setting.`,
        ),
        result.stderr,
      );
      assert.ok(
        result.stderr.includes(
          "Pass the origin instead — ai& appends /v1 where the agent needs it.",
        ),
        result.stderr,
      );
      assert.deepEqual(requests(gatewayLog), []);
      assert.deepEqual(fixtureSnapshot(cli), before);
    } finally {
      await gateway.stop();
    }
  });

  test("aiand login --with-token reports managed-policy read failures before validation or storage through dist/index.js", async () => {
    const root = sandbox("unreadable-managed-login-");
    const gatewayLog = join(root, "gateway.log");
    const gateway = await startMockGateway({ args: ["--log", gatewayLog] });
    try {
      const cli = windowsLoginCli({ root, machineFailure: true });
      seedExistingFixtures(cli, gateway.url);
      const before = fixtureSnapshot(cli);

      const result = await runCli(["login", "--with-token"], {
        env: cli.env,
        input: `${FAKE_API_KEY}\n`,
      });

      assert.equal(result.code, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.ok(
        result.stderr.includes(
          `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" could not be read with reg.exe.`,
        ),
        result.stderr,
      );
      assert.deepEqual(requests(gatewayLog), []);
      assert.deepEqual(fixtureSnapshot(cli), before);
    } finally {
      await gateway.stop();
    }
  });
});

// #5108
describe("managed nested login profile resolution", { concurrency: 1 }, () => {
  test("aiand key export re-resolves the managed profile after nested device login through dist/index.js", async () => {
    const root = sandbox("managed-key-export-nested-login-");
    await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
      const cli = windowsLoginCli({ root, managedBaseUrl: `${managed.url}/` });
      seedStoredProfile(cli, competing.url);
      const env = {
        ...cli.env,
        AIAND_TEST_FAKE_TTY_STDIN: "1",
        NODE_OPTIONS: [cli.env.NODE_OPTIONS, FAKE_TTY_PRELOAD].filter(Boolean).join(" "),
        SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 2",
      };

      const result = await runCli(["key", "export"], { env, input: "y\n" });

      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /Signed in\./);
      assert.equal(result.stdout.trimEnd().split(/\r?\n/).at(-1), "sk-new-mock-token");
      assert.match(result.stderr, /Not signed in\. Run aiand login now\?/);
      assert.match(result.stderr, /SSH session detected — signing in with a device code\./);
      assert.deepEqual(
        requests(managedLog)
          .map((request) => request.path)
          .sort(),
        ["/api/orgs", "/api/user", "/auth/device/code", "/auth/device/token"].sort(),
      );
      assert.deepEqual(requests(competingLog), []);

      const config = JSON.parse(readFileSync(join(cli.cfg, "config.json"), "utf8"));
      assert.equal(config.profile, "default");
      assert.equal(config.profiles.default.apiUrl, managed.url);
      assert.equal(config.profiles.default.authUrl, managed.url);
      const credentials = JSON.parse(readFileSync(join(cli.cfg, "credentials.json"), "utf8"));
      assert.deepEqual(credentials.default.bound_to, {
        api_url: managed.url,
        auth_url: managed.url,
      });
      const plaintext = JSON.parse(
        readFileSync(join(cli.cfg, "credentials-plaintext.json"), "utf8"),
      );
      const secret = JSON.parse(plaintext.default);
      assert.equal(secret.access_token, "sk-new-mock-token");
      assert.equal(secret.refresh_token, "rt-new-mock-token");
    });
  });
});

function assertPublicModels(result) {
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(
    JSON.parse(result.stdout).models.map((model) => model.id),
    ["deepseek-ai/deepseek-v4-flash", "meta/muse-spark-open", "openai/gpt-5", "zai-org/glm-5.3"],
  );
}

function assertOnlyCatalogRequest(log, auth) {
  assert.deepEqual(
    requests(log).map(({ method, path, auth: seenAuth }) => ({
      method,
      path,
      auth: seenAuth,
    })),
    [{ method: "GET", path: "/v1/models", auth }],
  );
}

function assertOpencodeOnRequests(log, auth, offset = 0) {
  assert.deepEqual(
    requests(log)
      .slice(offset)
      .map(({ method, path, auth: seenAuth }) => ({ method, path, auth: seenAuth })),
    [
      { method: "GET", path: "/v1/models", auth },
      { method: "GET", path: "/v1/api.json", auth: "" },
    ],
  );
}

// #5065
describe("managed catalog and config baseUrl", { concurrency: 1 }, () => {
  test("managed baseUrl wins for aiand models and config --json over stored, environment, and --base-url values through dist/index.js", async () => {
    for (const kind of ["stored-only", "environment-only", "flag-only"]) {
      const root = sandbox(`managed-catalog-${kind}-`);
      const managedLog = join(root, "managed-gateway.log");
      const competingLog = join(root, "competing-gateway.log");
      const managed = await startMockGateway({ args: ["--log", managedLog] });
      const competing = await startMockGateway({ args: ["--log", competingLog] });
      try {
        const cli = windowsLoginCli({
          root,
          managedBaseUrl: `${managed.url}/`,
          credential: { url: managed.url },
        });
        if (kind === "stored-only") seedStoredProfile(cli, competing.url);
        const env =
          kind === "environment-only"
            ? { ...cli.env, AIAND_BASE_URL: competing.url, AIAND_AUTH_URL: competing.url }
            : cli.env;
        const endpointArgs = kind === "flag-only" ? ["--base-url", competing.url] : [];
        const before = fixtureSnapshot(cli);

        const models = await runCli(["models", "--json", ...endpointArgs], { env });
        assert.equal(models.code, 0, models.stderr);
        assert.ok(
          JSON.parse(models.stdout).models.some((model) => model.id === "meta/muse-spark-open"),
          "the managed signed-in catalog was returned",
        );

        const config = await runCli(["config", "--json", ...endpointArgs], { env });
        assert.equal(config.code, 0, config.stderr);
        assert.deepEqual(JSON.parse(config.stdout), {
          version: 1,
          name: "default",
          apiUrl: managed.url,
          authUrl: managed.url,
          model: null,
          signed_in: true,
          config_path: join(cli.cfg, "config.json"),
        });
        assertOnlyCatalogRequest(managedLog, `Bearer ${FAKE_API_KEY}`);
        assert.deepEqual(requests(competingLog), []);
        assert.deepEqual(fixtureSnapshot(cli), before);
      } finally {
        await competing.stop();
        await managed.stop();
      }
    }
  });

  test("signed-out and differently bound aiand models reads use only the managed public catalog without an Authorization header through dist/index.js", async () => {
    for (const kind of ["signed-out", "differently-bound"]) {
      const root = sandbox(`managed-public-${kind}-`);
      const managedLog = join(root, "managed-gateway.log");
      const competingLog = join(root, "competing-gateway.log");
      const managed = await startMockGateway({ args: ["--log", managedLog] });
      const competing = await startMockGateway({ args: ["--log", competingLog] });
      try {
        const cli = windowsLoginCli({
          root,
          managedBaseUrl: managed.url,
          ...(kind === "differently-bound"
            ? { credential: { url: competing.url, refreshToken: "rt-competing" } }
            : {}),
        });
        if (kind === "signed-out") seedStoredProfile(cli, competing.url);
        const before = kind === "differently-bound" ? fixtureSnapshot(cli) : null;

        const models = await runCli(["models", "--json"], { env: cli.env });

        assertPublicModels(models);
        assertOnlyCatalogRequest(managedLog, "");
        assert.deepEqual(requests(competingLog), []);
        if (before) assert.deepEqual(fixtureSnapshot(cli), before);
      } finally {
        await competing.stop();
        await managed.stop();
      }
    }
  });

  test("AIAND_ALLOW_KEY_TO stays binding when aiand models resolves a different managed origin through dist/index.js", async () => {
    const root = sandbox("managed-env-key-binding-");
    const managedLog = join(root, "managed-gateway.log");
    const competingLog = join(root, "competing-gateway.log");
    const managed = await startMockGateway({ args: ["--log", managedLog] });
    const competing = await startMockGateway({ args: ["--log", competingLog] });
    try {
      const cli = windowsLoginCli({ root, managedBaseUrl: managed.url });
      seedStoredProfile(cli, competing.url);
      const env = {
        ...cli.env,
        AIAND_API_KEY: FAKE_API_KEY,
        AIAND_ALLOW_KEY_TO: competing.url,
      };

      const models = await runCli(["models", "--json"], { env });

      assertPublicModels(models);
      assertOnlyCatalogRequest(managedLog, "");
      assert.deepEqual(requests(competingLog), []);
    } finally {
      await competing.stop();
      await managed.stop();
    }
  });

  test("invalid, malformed, and unreadable managed policy fails closed before catalog requests and config writes through dist/index.js", async () => {
    for (const kind of ["invalid", "malformed", "unreadable"]) {
      const root = sandbox(`managed-catalog-policy-${kind}-`);
      const gatewayLog = join(root, "gateway.log");
      const gateway = await startMockGateway({ args: ["--log", gatewayLog] });
      try {
        const policy =
          kind === "invalid"
            ? { managedBaseUrl: `${gateway.url}/v1` }
            : kind === "malformed"
              ? { managedBaseUrl: gateway.url, malformedMachine: true }
              : { machineFailure: true };
        const cli = windowsLoginCli({
          root,
          ...policy,
          credential: { url: gateway.url },
        });
        const before = fixtureSnapshot(cli);
        const expected =
          kind === "invalid"
            ? `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" has an invalid "baseUrl" setting.`
            : kind === "malformed"
              ? `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" has invalid reg.exe query output.`
              : `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" could not be read with reg.exe.`;

        for (const args of [
          ["models", "--json"],
          ["config", "set", "model", "changed-model"],
          ["run", "--no-stream", "-m", "zai-org/glm-5.3", "hi"],
          ["status", "--json"],
        ]) {
          const result = await runCli(args, {
            env: cli.env,
            stdin: args[0] === "run" ? "ignore" : "pipe",
          });
          assert.equal(result.code, 1, result.stderr);
          assert.equal(result.stdout, "");
          assert.ok(result.stderr.includes(expected), result.stderr);
          assert.deepEqual(requests(gatewayLog), []);
          assert.deepEqual(fixtureSnapshot(cli), before);
        }
      } finally {
        await gateway.stop();
      }
    }
  });

  test("absent baseUrl policy preserves stored, environment, and --base-url precedence for aiand models and config --json through dist/index.js", async () => {
    for (const kind of ["stored-only", "environment-over-stored", "flag-over-environment"]) {
      const root = sandbox(`unmanaged-catalog-${kind}-`);
      const selectedLog = join(root, "selected-gateway.log");
      const competingLog = join(root, "competing-gateway.log");
      const selected = await startMockGateway({ args: ["--log", selectedLog] });
      const competing = await startMockGateway({ args: ["--log", competingLog] });
      try {
        const cli = windowsLoginCli({ root });
        seedStoredProfile(cli, kind === "stored-only" ? selected.url : competing.url);
        const overridden =
          kind === "environment-over-stored"
            ? selected.url
            : kind === "flag-over-environment"
              ? competing.url
              : undefined;
        const env = overridden
          ? {
              ...cli.env,
              AIAND_BASE_URL: overridden,
              ...(kind === "environment-over-stored" ? { AIAND_AUTH_URL: overridden } : {}),
            }
          : cli.env;
        const endpointArgs = kind === "flag-over-environment" ? ["--base-url", selected.url] : [];
        const before = readFileSync(join(cli.cfg, "config.json"));

        const models = await runCli(["models", "--json", ...endpointArgs], { env });
        assertPublicModels(models);

        const config = await runCli(["config", "--json", ...endpointArgs], { env });
        assert.equal(config.code, 0, config.stderr);
        assert.deepEqual(JSON.parse(config.stdout), {
          version: 1,
          name: "default",
          apiUrl: selected.url,
          authUrl: selected.url,
          model: null,
          signed_in: false,
          config_path: join(cli.cfg, "config.json"),
        });
        assert.deepEqual(readFileSync(join(cli.cfg, "config.json")), before);
        assertOnlyCatalogRequest(selectedLog, "");
        assert.deepEqual(requests(competingLog), []);
      } finally {
        await competing.stop();
        await selected.stop();
      }
    }
  });
});

// #5138
describe("managed org and identity baseUrl", { concurrency: 1 }, () => {
  test("managed baseUrl wins for aiand orgs and whoami over stored, environment, and --base-url values through dist/index.js", async () => {
    for (const kind of ["stored-only", "environment-only", "flag-only"]) {
      const root = sandbox(`managed-org-identity-${kind}-`);
      await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
        const cli = windowsLoginCli({
          root,
          managedBaseUrl: `${managed.url}/`,
          credential: { url: managed.url },
        });
        if (kind === "stored-only") seedStoredProfile(cli, competing.url);
        const env =
          kind === "environment-only"
            ? { ...cli.env, AIAND_BASE_URL: competing.url, AIAND_AUTH_URL: competing.url }
            : cli.env;
        const endpointArgs = kind === "flag-only" ? ["--base-url", competing.url] : [];
        const before = fixtureSnapshot(cli);

        const orgs = await runCli(["orgs", "--json", ...endpointArgs], { env });
        assert.equal(orgs.code, 0, orgs.stderr);
        const orgList = JSON.parse(orgs.stdout);
        assert.ok(Array.isArray(orgList));
        assert.deepEqual(
          orgList.map(({ id }) => id),
          ["org_1"],
        );
        assert.deepEqual(
          requests(managedLog).map(({ method, path, auth }) => ({ method, path, auth })),
          [{ method: "GET", path: "/api/orgs", auth: `Bearer ${FAKE_API_KEY}` }],
        );

        const whoami = await runCli(["whoami", "--json", ...endpointArgs], { env });
        assert.equal(whoami.code, 0, whoami.stderr);
        const identity = JSON.parse(whoami.stdout);
        assert.equal(identity.version, 1);
        assert.equal(identity.user.email, "happy@example.com");
        assert.equal(identity.api_url, managed.url);
        assert.equal(identity.auth_url, managed.url);
        assert.deepEqual(
          requests(managedLog)
            .slice(1)
            .map(({ method, path, auth }) => ({ method, path, auth }))
            .sort((a, b) => a.path.localeCompare(b.path)),
          [
            { method: "GET", path: "/api/orgs", auth: `Bearer ${FAKE_API_KEY}` },
            { method: "GET", path: "/api/user", auth: `Bearer ${FAKE_API_KEY}` },
          ],
        );
        assert.deepEqual(requests(competingLog), []);
        assert.deepEqual(fixtureSnapshot(cli), before);
      });
    }
  });

  test("aiand orgs and whoami preserve credential issuer binding under managed baseUrl through dist/index.js", async () => {
    const root = sandbox("managed-org-identity-binding-");
    await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
      const cli = windowsLoginCli({
        root,
        managedBaseUrl: managed.url,
        credential: { url: competing.url },
      });
      const before = fixtureSnapshot(cli);
      const expectedReason = `The key stored for profile "default" was issued for ${competing.url}; refusing to send it to ${managed.url}.`;

      for (const args of [
        ["orgs", "--json"],
        ["whoami", "--json"],
      ]) {
        const result = await runCli(args, { env: cli.env });
        assert.equal(result.code, 2, result.stderr);
        assert.equal(result.stdout, "");
        assert.ok(result.stderr.includes(expectedReason), result.stderr);
        assert.deepEqual(requests(managedLog), []);
        assert.deepEqual(requests(competingLog), []);
        assert.deepEqual(fixtureSnapshot(cli), before);
      }
    });
  });

  test("absent baseUrl policy preserves explicit --base-url behavior for aiand orgs and whoami through dist/index.js", async () => {
    const root = sandbox("unmanaged-org-identity-flag-");
    await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
      const cli = windowsLoginCli({ root, credential: { url: managed.url } });
      seedStoredProfile(cli, competing.url);
      const env = {
        ...cli.env,
        AIAND_BASE_URL: competing.url,
        AIAND_AUTH_URL: undefined,
      };
      const endpointArgs = ["--base-url", managed.url];
      const before = fixtureSnapshot(cli);

      const orgs = await runCli(["orgs", "--json", ...endpointArgs], { env });
      assert.equal(orgs.code, 0, orgs.stderr);
      assert.ok(Array.isArray(JSON.parse(orgs.stdout)));
      assert.deepEqual(
        requests(managedLog).map(({ method, path, auth }) => ({ method, path, auth })),
        [{ method: "GET", path: "/api/orgs", auth: `Bearer ${FAKE_API_KEY}` }],
      );

      const whoami = await runCli(["whoami", "--json", ...endpointArgs], { env });
      assert.equal(whoami.code, 0, whoami.stderr);
      const identity = JSON.parse(whoami.stdout);
      assert.equal(identity.api_url, managed.url);
      assert.equal(identity.auth_url, managed.url);
      assert.deepEqual(
        requests(managedLog)
          .slice(1)
          .map(({ method, path, auth }) => ({ method, path, auth }))
          .sort((a, b) => a.path.localeCompare(b.path)),
        [
          { method: "GET", path: "/api/orgs", auth: `Bearer ${FAKE_API_KEY}` },
          { method: "GET", path: "/api/user", auth: `Bearer ${FAKE_API_KEY}` },
        ],
      );
      assert.deepEqual(requests(competingLog), []);
      assert.deepEqual(fixtureSnapshot(cli), before);
    });
  });
});

// #5139
describe("managed reporting baseUrl", { concurrency: 1 }, () => {
  test("managed baseUrl wins for aiand logs, usage, and analytics over stored, environment, and --base-url values through dist/index.js", async () => {
    for (const kind of ["stored-only", "environment-only", "flag-only"]) {
      const root = sandbox(`managed-reporting-${kind}-`);
      await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
        const cli = windowsLoginCli({
          root,
          managedBaseUrl: `${managed.url}/`,
          credential: { url: managed.url },
        });
        if (kind === "stored-only") seedStoredProfile(cli, competing.url);
        const env =
          kind === "environment-only"
            ? { ...cli.env, AIAND_BASE_URL: competing.url, AIAND_AUTH_URL: competing.url }
            : cli.env;
        const endpointArgs = kind === "flag-only" ? ["--base-url", competing.url] : [];
        const before = fixtureSnapshot(cli);

        for (const { args, document } of [
          { args: ["logs", "--json"], document: { version: 1, logs: [] } },
          {
            args: ["usage", "--metrics", "--json"],
            document: { version: 1, metrics: [] },
          },
          {
            args: ["analytics", "--metrics", "--json"],
            document: { version: 1, metrics: [] },
          },
        ]) {
          const result = await runCli([...args, ...endpointArgs], { env });
          assert.equal(result.code, 0, `${kind}: ${result.stderr}`);
          assert.deepEqual(JSON.parse(result.stdout), document, kind);
          assert.equal(result.stderr, "", kind);
        }

        assert.deepEqual(
          requests(managedLog).map(({ method, path, auth }) => ({ method, path, auth })),
          [
            { method: "GET", path: "/logs", auth: `Bearer ${FAKE_API_KEY}` },
            { method: "GET", path: "/analytics/metrics", auth: `Bearer ${FAKE_API_KEY}` },
            { method: "GET", path: "/analytics/metrics", auth: `Bearer ${FAKE_API_KEY}` },
          ],
          kind,
        );
        assert.deepEqual(requests(competingLog), [], kind);
        assert.deepEqual(fixtureSnapshot(cli), before, kind);
      });
    }
  });

  test("aiand logs and usage preserve credential and AIAND_ALLOW_KEY_TO issuer binding under managed baseUrl through dist/index.js", async () => {
    for (const kind of ["stored-credential", "environment-key"]) {
      const root = sandbox(`managed-reporting-binding-${kind}-`);
      await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
        const cli = windowsLoginCli({
          root,
          managedBaseUrl: managed.url,
          credential: {
            url: kind === "stored-credential" ? competing.url : managed.url,
            ...(kind === "stored-credential" ? { refreshToken: "rt-competing" } : {}),
          },
        });
        seedStoredProfile(cli, competing.url);
        const env =
          kind === "environment-key"
            ? {
                ...cli.env,
                AIAND_API_KEY: FAKE_API_KEY,
                AIAND_ALLOW_KEY_TO: competing.url,
              }
            : cli.env;
        const before = fixtureSnapshot(cli);
        const expectedReason =
          kind === "stored-credential"
            ? `The key stored for profile "default" was issued for ${competing.url}; refusing to send it to ${managed.url}.`
            : `Refusing to send AIAND_API_KEY to ${managed.url}: the environment key is bound to its allowed origin.`;

        for (const args of [
          ["logs", "--json"],
          ["usage", "--metrics", "--json"],
        ]) {
          const result = await runCli(args, { env });
          assert.equal(result.code, 2, `${kind}: ${result.stderr}`);
          assert.equal(result.stdout, "", kind);
          assert.ok(result.stderr.includes(expectedReason), `${kind}: ${result.stderr}`);
          assert.equal(result.stderr.includes(FAKE_API_KEY), false, kind);
          assert.equal(result.stdout.includes(FAKE_API_KEY), false, kind);
          assert.equal(result.stderr.includes("rt-competing"), false, kind);
          assert.equal(result.stdout.includes("rt-competing"), false, kind);
          assert.deepEqual(requests(managedLog), [], kind);
          assert.deepEqual(requests(competingLog), [], kind);
          assert.deepEqual(fixtureSnapshot(cli), before, kind);
        }
      });
    }
  });

  test("absent baseUrl policy preserves explicit --base-url behavior for aiand logs and usage through dist/index.js", async () => {
    const root = sandbox("unmanaged-reporting-flag-");
    await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
      const cli = windowsLoginCli({ root, credential: { url: managed.url } });
      seedStoredProfile(cli, competing.url);
      const env = {
        ...cli.env,
        AIAND_BASE_URL: competing.url,
        AIAND_AUTH_URL: undefined,
      };
      const endpointArgs = ["--base-url", managed.url];
      const before = fixtureSnapshot(cli);

      const logs = await runCli(["logs", "--json", ...endpointArgs], { env });
      assert.equal(logs.code, 0, logs.stderr);
      assert.deepEqual(JSON.parse(logs.stdout), { version: 1, logs: [] });
      assert.equal(logs.stderr, "");

      const usage = await runCli(["usage", "--metrics", "--json", ...endpointArgs], { env });
      assert.equal(usage.code, 0, usage.stderr);
      assert.deepEqual(JSON.parse(usage.stdout), { version: 1, metrics: [] });
      assert.equal(usage.stderr, "");

      assert.deepEqual(
        requests(managedLog).map(({ method, path, auth }) => ({ method, path, auth })),
        [
          { method: "GET", path: "/logs", auth: `Bearer ${FAKE_API_KEY}` },
          { method: "GET", path: "/analytics/metrics", auth: `Bearer ${FAKE_API_KEY}` },
        ],
      );
      assert.deepEqual(requests(competingLog), []);
      assert.deepEqual(fixtureSnapshot(cli), before);
    });
  });
});

function assertInferenceAndIdentityRequests(log, auth = `Bearer ${FAKE_API_KEY}`) {
  assert.deepEqual(
    requests(log)
      .map(({ method, path, auth: seenAuth }) => ({ method, path, auth: seenAuth }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    [
      { method: "GET", path: "/api/orgs", auth },
      { method: "GET", path: "/api/user", auth },
      { method: "POST", path: "/v1/chat/completions", auth },
    ],
  );
  const [completion] = requests(log).filter((request) => pathEndsWithCompletion(request.path));
  assert.equal(completion.model, "zai-org/glm-5.3");
  assert.equal(completion.prompt, "hi");
}

function pathEndsWithCompletion(path) {
  return path.endsWith("/v1/chat/completions");
}

// #5071
describe("managed inference and status baseUrl", { concurrency: 1 }, () => {
  test("managed baseUrl wins for aiand run and status over stored, environment, and --base-url values through dist/index.js", async () => {
    for (const kind of ["stored-only", "environment-only", "flag-only"]) {
      const root = sandbox(`managed-inference-status-${kind}-`);
      const managedLog = join(root, "managed-gateway.log");
      const competingLog = join(root, "competing-gateway.log");
      const managed = await startMockGateway({ args: ["--log", managedLog] });
      const competing = await startMockGateway({ args: ["--log", competingLog] });
      try {
        const cli = windowsLoginCli({
          root,
          managedBaseUrl: `${managed.url}/`,
          credential: { url: managed.url },
        });
        if (kind === "stored-only") seedStoredProfile(cli, competing.url);
        const env =
          kind === "environment-only"
            ? { ...cli.env, AIAND_BASE_URL: competing.url, AIAND_AUTH_URL: competing.url }
            : cli.env;
        const endpointArgs = kind === "flag-only" ? ["--base-url", competing.url] : [];
        const before = fixtureSnapshot(cli);

        const inference = await runCli(
          ["run", "--no-stream", "-m", "zai-org/glm-5.3", ...endpointArgs, "hi"],
          { env, stdin: "ignore" },
        );
        assert.equal(inference.code, 0, inference.stderr);
        assert.equal(inference.stdout, "echo:zai-org/glm-5.3\n");

        const status = await runCli(["status", "--json", ...endpointArgs], { env });
        assert.equal(status.code, 0, status.stderr);
        const report = JSON.parse(status.stdout);
        assert.equal(report.auth.signed_in, true);
        assert.equal(report.auth.reachable, true);
        assert.equal(report.auth.email, "happy@example.com");
        assert.equal(report.auth.source, "pasted-key");

        assertInferenceAndIdentityRequests(managedLog);
        assert.deepEqual(requests(competingLog), []);
        assert.deepEqual(fixtureSnapshot(cli), before);
      } finally {
        await competing.stop();
        await managed.stop();
      }
    }
  });

  test("aiand run and status preserve credential and AIAND_ALLOW_KEY_TO issuer binding under managed baseUrl through dist/index.js", async () => {
    for (const kind of ["stored-credential", "environment-key"]) {
      const root = sandbox(`managed-inference-status-binding-${kind}-`);
      const managedLog = join(root, "managed-gateway.log");
      const competingLog = join(root, "competing-gateway.log");
      const managed = await startMockGateway({ args: ["--log", managedLog] });
      const competing = await startMockGateway({ args: ["--log", competingLog] });
      try {
        const cli = windowsLoginCli({
          root,
          managedBaseUrl: managed.url,
          credential: {
            url: kind === "stored-credential" ? competing.url : managed.url,
            ...(kind === "stored-credential" ? { refreshToken: "rt-competing" } : {}),
          },
        });
        seedStoredProfile(cli, competing.url);
        const env =
          kind === "environment-key"
            ? {
                ...cli.env,
                AIAND_API_KEY: FAKE_API_KEY,
                AIAND_ALLOW_KEY_TO: competing.url,
              }
            : cli.env;
        const before = fixtureSnapshot(cli);
        const expectedReason =
          kind === "stored-credential"
            ? `The key stored for profile "default" was issued for ${competing.url}; refusing to send it to ${managed.url}.`
            : `Refusing to send AIAND_API_KEY to ${managed.url}: the environment key is bound to its allowed origin.`;

        const inference = await runCli(["run", "--no-stream", "-m", "zai-org/glm-5.3", "hi"], {
          env,
          stdin: "ignore",
        });
        assert.equal(inference.code, 2, inference.stderr);
        assert.equal(inference.stdout, "");
        assert.ok(inference.stderr.includes(expectedReason), inference.stderr);

        const status = await runCli(["status", "--json"], { env });
        assert.equal(status.code, 1, status.stderr);
        const report = JSON.parse(status.stdout);
        assert.equal(report.auth.signed_in, false);
        assert.equal(report.auth.reachable, true);
        assert.equal(report.auth.reason, expectedReason);
        assert.equal(report.auth.key, null);

        assert.deepEqual(requests(managedLog), []);
        assert.deepEqual(requests(competingLog), []);
        assert.deepEqual(fixtureSnapshot(cli), before);
      } finally {
        await competing.stop();
        await managed.stop();
      }
    }
  });

  test("absent baseUrl policy preserves stored, environment, and --base-url precedence for aiand run and status through dist/index.js", async () => {
    for (const kind of ["stored-only", "environment-over-stored", "flag-over-environment"]) {
      const root = sandbox(`unmanaged-inference-status-${kind}-`);
      const selectedLog = join(root, "selected-gateway.log");
      const competingLog = join(root, "competing-gateway.log");
      const selected = await startMockGateway({ args: ["--log", selectedLog] });
      const competing = await startMockGateway({ args: ["--log", competingLog] });
      try {
        const cli = windowsLoginCli({ root });
        seedStoredProfile(cli, kind === "stored-only" ? selected.url : competing.url);
        const overridden =
          kind === "environment-over-stored"
            ? selected.url
            : kind === "flag-over-environment"
              ? competing.url
              : undefined;
        const env = {
          ...cli.env,
          AIAND_API_KEY: FAKE_API_KEY,
          AIAND_ALLOW_KEY_TO: selected.url,
          ...(overridden
            ? {
                AIAND_BASE_URL: overridden,
                ...(kind === "environment-over-stored" ? { AIAND_AUTH_URL: overridden } : {}),
              }
            : {}),
        };
        const endpointArgs = kind === "flag-over-environment" ? ["--base-url", selected.url] : [];
        const before = readFileSync(join(cli.cfg, "config.json"));

        const inference = await runCli(
          ["run", "--no-stream", "-m", "zai-org/glm-5.3", ...endpointArgs, "hi"],
          { env, stdin: "ignore" },
        );
        assert.equal(inference.code, 0, inference.stderr);
        assert.equal(inference.stdout, "echo:zai-org/glm-5.3\n");

        const status = await runCli(["status", "--json", ...endpointArgs], { env });
        assert.equal(status.code, 0, status.stderr);
        const report = JSON.parse(status.stdout);
        assert.equal(report.auth.signed_in, true);
        assert.equal(report.auth.source, "AIAND_API_KEY");

        assertInferenceAndIdentityRequests(selectedLog);
        assert.deepEqual(requests(competingLog), []);
        assert.deepEqual(readFileSync(join(cli.cfg, "config.json")), before);
      } finally {
        await competing.stop();
        await selected.stop();
      }
    }
  });
});

const CHAT_GATEWAY_PATH = "/stub/run-metrics-none";

function assertSuccessfulInteractiveChat(result, log) {
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /ai& chat -- model zai-org\/glm-5\.3\./);
  assert.ok(result.stdout.includes("Metrics answer"), `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(
    requests(log).map(({ method, path, model, prompt, auth }) => ({
      method,
      path,
      model,
      prompt,
      auth,
    })),
    [
      {
        method: "POST",
        path: `${CHAT_GATEWAY_PATH}/v1/chat/completions`,
        model: "zai-org/glm-5.3",
        prompt: "hi",
        auth: `Bearer ${FAKE_API_KEY}`,
      },
    ],
  );
}

// #5136
describe("managed interactive chat baseUrl", { concurrency: 1 }, () => {
  test("managed baseUrl wins for aiand chat over stored, environment, and --base-url values through dist/index.js", async () => {
    for (const kind of ["stored-only", "environment-only", "flag-only"]) {
      const root = sandbox(`managed-chat-${kind}-`);
      await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
        const cli = windowsLoginCli({
          root,
          managedBaseUrl: `${managed.url}${CHAT_GATEWAY_PATH}/`,
          credential: { url: `${managed.url}${CHAT_GATEWAY_PATH}` },
        });
        if (kind === "stored-only") {
          seedStoredProfile(cli, `${competing.url}${CHAT_GATEWAY_PATH}`);
        }
        const env = {
          ...cli.env,
          AIAND_TEST_FAKE_TTY_STDIN: "1",
          NODE_OPTIONS: [cli.env.NODE_OPTIONS, FAKE_TTY_PRELOAD].filter(Boolean).join(" "),
          ...(kind === "environment-only"
            ? {
                AIAND_BASE_URL: `${competing.url}${CHAT_GATEWAY_PATH}`,
                AIAND_AUTH_URL: `${competing.url}${CHAT_GATEWAY_PATH}`,
              }
            : {}),
        };
        const endpointArgs =
          kind === "flag-only" ? ["--base-url", `${competing.url}${CHAT_GATEWAY_PATH}`] : [];
        const before = fixtureSnapshot(cli);

        const result = await runCli(["chat", "-m", "zai-org/glm-5.3", ...endpointArgs], {
          env,
          input: "hi\n/exit\n",
        });

        assertSuccessfulInteractiveChat(result, managedLog);
        assert.deepEqual(requests(competingLog), []);
        assert.deepEqual(fixtureSnapshot(cli), before);
      });
    }
  });

  test("absent baseUrl policy preserves aiand chat --base-url behavior through dist/index.js", async () => {
    const root = sandbox("unmanaged-chat-flag-over-environment-");
    const selectedLog = join(root, "selected-gateway.log");
    const competingLog = join(root, "competing-gateway.log");
    const selected = await startMockGateway({ args: ["--log", selectedLog] });
    const competing = await startMockGateway({ args: ["--log", competingLog] });
    try {
      const cli = windowsLoginCli({
        root,
        credential: { url: `${selected.url}${CHAT_GATEWAY_PATH}` },
      });
      seedStoredProfile(cli, `${competing.url}${CHAT_GATEWAY_PATH}`);
      const env = {
        ...cli.env,
        AIAND_BASE_URL: `${competing.url}${CHAT_GATEWAY_PATH}`,
        AIAND_TEST_FAKE_TTY_STDIN: "1",
        NODE_OPTIONS: [cli.env.NODE_OPTIONS, FAKE_TTY_PRELOAD].filter(Boolean).join(" "),
      };
      const before = fixtureSnapshot(cli);

      const result = await runCli(
        ["chat", "-m", "zai-org/glm-5.3", "--base-url", `${selected.url}${CHAT_GATEWAY_PATH}`],
        { env, input: "hi\n/exit\n" },
      );

      assertSuccessfulInteractiveChat(result, selectedLog);
      assert.deepEqual(requests(competingLog), []);
      assert.deepEqual(fixtureSnapshot(cli), before);
    } finally {
      await competing.stop();
      await selected.stop();
    }
  });
});

// #5074
describe("managed agent and Launcher baseUrl", { concurrency: 1 }, () => {
  test("managed baseUrl wins for aiand opencode on and run-agent over stored, environment, and --base-url values through dist/index.js", async () => {
    for (const kind of ["stored-only", "environment-only", "flag-only"]) {
      const root = sandbox(`managed-agent-${kind}-`);
      await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
        const cli = windowsAgentCli({
          root,
          managedBaseUrl: `${managed.url}/`,
          credential: { url: managed.url },
        });
        if (kind === "stored-only") seedStoredProfile(cli, competing.url);
        const env =
          kind === "environment-only"
            ? { ...cli.env, AIAND_BASE_URL: competing.url, AIAND_AUTH_URL: competing.url }
            : cli.env;
        const endpointArgs = kind === "flag-only" ? ["--base-url", competing.url] : [];

        const launched = await runCli(["run-agent", "opencode", ...endpointArgs], { env });
        assert.equal(launched.code, 0, launched.stderr);
        const injected = capturedOpencodeConfig(cli);
        assert.equal(injected.provider.aiand.options.baseURL, `${managed.url}/v1`);
        const keyFile = injected.provider.aiand.options.apiKey.slice("{file:".length, -1);
        assert.equal(existsSync(keyFile), false, "the live key overlay was removed");
        assertNoOpencodeSetup(cli);
        assertOnlyCatalogRequest(managedLog, `Bearer ${FAKE_API_KEY}`);

        const beforeOn = requests(managedLog).length;
        const enabled = await runCli(["opencode", "on", "--json", ...endpointArgs], { env });
        assert.equal(enabled.code, 0, enabled.stderr);
        const wired = JSON.parse(readFileSync(opencodeConfigPath(cli), "utf8"));
        assert.equal(wired.provider.aiand.options.baseURL, `${managed.url}/v1`);
        assert.equal(wired.provider.aiand.options.apiKey, FAKE_API_KEY);
        assertOpencodeOnRequests(managedLog, `Bearer ${FAKE_API_KEY}`, beforeOn);
        assert.deepEqual(requests(competingLog), []);
      });
    }
  });

  const flagCases = {
    "aiand claude on": {
      args: (url) => ["claude", "on", "--base-url", url],
      check: (cli, managed) => {
        const settings = JSON.parse(
          readFileSync(join(cli.home, ".claude", "settings.json"), "utf8"),
        );
        assert.equal(settings.env.ANTHROPIC_BASE_URL, managed.url);
        assertNoAgentInvocation(cli);
      },
    },
    "aiand init opencode": {
      args: (url) => ["init", "opencode", "--base-url", url],
      check: (cli, managed) => {
        const wired = JSON.parse(readFileSync(opencodeConfigPath(cli), "utf8"));
        assert.equal(wired.provider.aiand.options.baseURL, `${managed.url}/v1`);
        assertNoAgentInvocation(cli);
      },
    },
    "aiand run-agent claude": {
      args: (url) => ["run-agent", "claude", "--base-url", url],
      check: (cli, managed) => {
        const overlay = JSON.parse(readFileSync(`${cli.capture}.overlay`, "utf8"));
        assert.equal(overlay.env.ANTHROPIC_BASE_URL, managed.url);
        assert.equal(existsSync(join(cli.cfg, "wired.json")), false);
      },
    },
    "a bare aiand claude open": {
      args: (url) => ["--base-url", url, "claude"],
      check: (cli, managed) => {
        const overlay = JSON.parse(readFileSync(`${cli.capture}.overlay`, "utf8"));
        assert.equal(overlay.env.ANTHROPIC_BASE_URL, managed.url);
      },
    },
    "a bare aiand opencode open": {
      args: (url) => ["--base-url", url, "opencode"],
      check: (cli, managed) => {
        const wired = JSON.parse(readFileSync(opencodeConfigPath(cli), "utf8"));
        assert.equal(wired.provider.aiand.options.baseURL, `${managed.url}/v1`);
      },
    },
    "a bare aiand copilot open with --model": {
      args: (url) => ["--base-url", url, "copilot", "--model", "zai-org/glm-5.3"],
      check: (cli, managed) => {
        const provider = JSON.parse(
          readFileSync(join(cli.home, ".copilot", "providers.json"), "utf8"),
        );
        assert.equal(provider.providers[0].baseUrl, `${managed.url}/v1`);
        assert.equal(provider.providers[0].apiKey, FAKE_API_KEY);
      },
    },
  };
  for (const [name, { args, check }] of Object.entries(flagCases)) {
    test(`managed baseUrl wins over --base-url for ${name} through dist/index.js`, async () => {
      const root = sandbox("managed-agent-flag-");
      await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
        const cli = windowsAgentCli({
          root,
          managedBaseUrl: managed.url,
          credential: { url: managed.url },
        });

        const result = await runCli(args(competing.url), { env: cli.env });

        assert.equal(result.code, 0, `${name}: ${result.stderr}`);
        check(cli, managed);
        assert.ok(requests(managedLog).length > 0, `${name}: the managed gateway was used`);
        assert.deepEqual(requests(competingLog), [], `${name}: --base-url was not contacted`);
      });
    });
  }

  test("bare agent opens and Copilot signed-in catalog validation use only the managed baseUrl through dist/index.js", async () => {
    {
      const root = sandbox("managed-agent-bare-opencode-");
      await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
        const cli = windowsAgentCli({
          root,
          managedBaseUrl: managed.url,
          credential: { url: managed.url },
        });
        seedStoredProfile(cli, competing.url);
        writeJson(opencodeConfigPath(cli), { theme: "dark" });

        const opened = await runCli(["opencode"], { env: cli.env });

        assert.equal(opened.code, 0, opened.stderr);
        const wired = JSON.parse(readFileSync(opencodeConfigPath(cli), "utf8"));
        assert.equal(wired.provider.aiand.options.baseURL, `${managed.url}/v1`);
        assert.equal(wired.theme, "dark");
        assert.doesNotMatch(capturedAgentEnv(cli), /^OPENCODE_CONFIG_CONTENT=/m);
        assertOpencodeOnRequests(managedLog, `Bearer ${FAKE_API_KEY}`);
        assert.deepEqual(requests(competingLog), []);
      });
    }

    {
      const root = sandbox("managed-agent-bare-claude-");
      await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
        const cli = windowsAgentCli({
          root,
          managedBaseUrl: managed.url,
          credential: { url: managed.url },
        });
        seedStoredProfile(cli, competing.url);
        const userSettings = join(cli.home, ".claude", "settings.json");
        writeJson(userSettings, { model: "opus", theme: "dark" });
        const before = readFileSync(userSettings);

        const opened = await runCli(["claude"], { env: cli.env });

        assert.equal(opened.code, 0, opened.stderr);
        const args = capturedAgentArgs(cli);
        assert.equal(args[0], "--settings");
        assert.equal(existsSync(args[1]), false, "the Claude overlay was removed");
        const overlay = JSON.parse(readFileSync(`${cli.capture}.overlay`, "utf8"));
        assert.equal(overlay.env.ANTHROPIC_BASE_URL, managed.url);
        assert.equal(overlay.env.ANTHROPIC_AUTH_TOKEN, FAKE_API_KEY);
        assert.deepEqual(readFileSync(userSettings), before);
        assert.equal(existsSync(join(cli.cfg, "snapshots", "claude")), false);
        assert.equal(existsSync(join(cli.cfg, "wired.json")), false);
        assertOnlyCatalogRequest(managedLog, `Bearer ${FAKE_API_KEY}`);
        assert.deepEqual(requests(competingLog), []);
      });
    }

    {
      const root = sandbox("managed-agent-active-copilot-");
      await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
        const cli = windowsAgentCli({
          root,
          managedBaseUrl: managed.url,
          credential: { url: managed.url },
        });
        const enabled = await runCli(["copilot", "on", "--model", "zai-org/glm-5.3"], {
          env: cli.env,
        });
        assert.equal(enabled.code, 0, enabled.stderr);
        const managedFiles = ["providers.json", "settings.json"].map((name) =>
          join(cli.home, ".copilot", name),
        );
        const provider = JSON.parse(readFileSync(managedFiles[0], "utf8"));
        assert.equal(provider.providers[0].baseUrl, `${managed.url}/v1`);
        assert.equal(provider.providers[0].apiKey, FAKE_API_KEY);
        const before = managedFiles.map((file) => readFileSync(file));

        // The active files and their ownership records are already managed;
        // only the stored profile now names the wrong endpoint.
        seedStoredProfile(cli, competing.url);
        writeFileSync(managedLog, "");
        writeFileSync(competingLog, "");
        const opened = await runCli(["copilot", "--model", "zai-org/glm-5.3"], {
          env: cli.env,
        });

        assert.equal(opened.code, 0, opened.stderr);
        assertOnlyCatalogRequest(managedLog, `Bearer ${FAKE_API_KEY}`);
        assert.deepEqual(requests(competingLog), []);
        assert.deepEqual(
          managedFiles.map((file) => readFileSync(file)),
          before,
          "active Copilot files stayed byte-identical",
        );
        assert.deepEqual(capturedAgentArgs(cli), [
          "--deny-tool=shell(aiand key export)",
          "--model",
          "zai-org/glm-5.3",
        ]);
      });
    }
  });

  test("aiand opencode on and run-agent preserve credential and AIAND_ALLOW_KEY_TO issuer binding under managed baseUrl through dist/index.js", async () => {
    for (const kind of ["stored-credential", "environment-key"]) {
      for (const command of ["on", "run-agent"]) {
        const root = sandbox(`managed-agent-binding-${kind}-${command}-`);
        await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
          const cli = windowsAgentCli({
            root,
            managedBaseUrl: managed.url,
            credential: {
              url: kind === "stored-credential" ? competing.url : managed.url,
              ...(kind === "stored-credential" ? { refreshToken: "rt-competing" } : {}),
            },
          });
          seedStoredProfile(cli, competing.url);
          const env =
            kind === "environment-key"
              ? {
                  ...cli.env,
                  AIAND_API_KEY: FAKE_API_KEY,
                  AIAND_ALLOW_KEY_TO: competing.url,
                }
              : cli.env;
          writeJson(opencodeConfigPath(cli), { theme: "user-owned" });
          const fixturesBefore = fixtureSnapshot(cli);
          const managedBefore = readFileSync(opencodeConfigPath(cli));
          const args = command === "on" ? ["opencode", "on", "--json"] : ["run-agent", "opencode"];

          const result = await runCli(args, { env });

          assert.equal(result.code, 2, result.stderr);
          assert.equal(result.stdout, "");
          const expectedReason =
            kind === "stored-credential"
              ? `The key stored for profile "default" was issued for ${competing.url}; refusing to send it to ${managed.url}.`
              : `Refusing to send AIAND_API_KEY to ${managed.url}: the environment key is bound to its allowed origin.`;
          assert.ok(result.stderr.includes(expectedReason), result.stderr);
          assert.deepEqual(requests(managedLog), []);
          assert.deepEqual(requests(competingLog), []);
          assert.deepEqual(fixtureSnapshot(cli), fixturesBefore);
          assert.deepEqual(readFileSync(opencodeConfigPath(cli)), managedBefore);
          assert.equal(existsSync(join(cli.cfg, "snapshots")), false);
          assert.equal(existsSync(join(cli.cfg, "wired.json")), false);
          assertNoAgentInvocation(cli);
        });
      }
    }
  });

  test("nested agent login re-resolves the managed profile before reopening the session through dist/index.js", async () => {
    for (const command of ["on", "run-agent"]) {
      const root = sandbox(`managed-agent-nested-login-${command}-`);
      await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
        const cli = windowsAgentCli({ root, managedBaseUrl: managed.url });
        seedStoredProfile(cli, competing.url);
        const env = {
          ...cli.env,
          AIAND_TEST_FAKE_TTY_STDIN: "1",
          NODE_OPTIONS: [cli.env.NODE_OPTIONS, FAKE_TTY_PRELOAD].filter(Boolean).join(" "),
          SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 2",
        };
        const args = command === "on" ? ["opencode", "on"] : ["run-agent", "opencode"];

        const result = await runCli(args, { env, input: "y\n" });

        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stderr, /Not signed in\. Run aiand login now\?/);
        assert.match(result.stderr, /SSH session detected — signing in with a device code\./);
        const config = JSON.parse(readFileSync(join(cli.cfg, "config.json"), "utf8"));
        assert.equal(config.profiles.default.apiUrl, managed.url);
        assert.equal(config.profiles.default.authUrl, managed.url);
        const credentials = JSON.parse(readFileSync(join(cli.cfg, "credentials.json"), "utf8"));
        assert.deepEqual(credentials.default.bound_to, {
          api_url: managed.url,
          auth_url: managed.url,
        });
        assert.equal(credentials.default.origin, "device");
        const plaintext = JSON.parse(
          readFileSync(join(cli.cfg, "credentials-plaintext.json"), "utf8"),
        );
        const secret = JSON.parse(plaintext.default);
        assert.equal(secret.access_token, "sk-new-mock-token");
        assert.equal(secret.refresh_token, "rt-new-mock-token");

        if (command === "on") {
          const wired = JSON.parse(readFileSync(opencodeConfigPath(cli), "utf8"));
          assert.equal(wired.provider.aiand.options.baseURL, `${managed.url}/v1`);
          assert.equal(wired.provider.aiand.options.apiKey, "sk-new-mock-token");
        } else {
          const injected = capturedOpencodeConfig(cli);
          assert.equal(injected.provider.aiand.options.baseURL, `${managed.url}/v1`);
          assertNoOpencodeSetup(cli);
        }
        assert.deepEqual(
          requests(managedLog)
            .map((request) => request.path)
            .sort(),
          [
            "/api/orgs",
            "/api/user",
            "/auth/device/code",
            "/auth/device/token",
            "/v1/models",
            ...(command === "on" ? ["/v1/api.json"] : []),
          ].sort(),
        );
        const catalog = requests(managedLog).find((request) => request.path === "/v1/models");
        assert.equal(catalog.auth, "Bearer sk-new-mock-token");
        assert.deepEqual(requests(competingLog), []);
      });
    }
  });

  test("invalid, malformed, and unreadable managed policy fails closed before agent requests, writes, or Launcher spawn through dist/index.js", async () => {
    for (const kind of ["invalid", "malformed", "unreadable"]) {
      const root = sandbox(`managed-agent-policy-${kind}-`);
      await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
        const policy =
          kind === "invalid"
            ? { managedBaseUrl: `${managed.url}/v1` }
            : kind === "malformed"
              ? { managedBaseUrl: managed.url, malformedMachine: true }
              : { machineFailure: true };
        const cli = windowsAgentCli({ root, ...policy, credential: { url: competing.url } });
        writeJson(opencodeConfigPath(cli), { theme: "user-owned" });
        const fixturesBefore = fixtureSnapshot(cli);
        const managedBefore = readFileSync(opencodeConfigPath(cli));
        const expected =
          kind === "invalid"
            ? `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" has an invalid "baseUrl" setting.`
            : kind === "malformed"
              ? `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" has invalid reg.exe query output.`
              : `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" could not be read with reg.exe.`;

        for (const args of [
          ["opencode", "on", "--json"],
          ["run-agent", "opencode"],
        ]) {
          const result = await runCli(args, { env: cli.env });

          assert.equal(result.code, 1, result.stderr);
          assert.equal(result.stdout, "");
          assert.ok(result.stderr.includes(expected), result.stderr);
          assert.deepEqual(requests(managedLog), []);
          assert.deepEqual(requests(competingLog), []);
          assert.deepEqual(fixtureSnapshot(cli), fixturesBefore);
          assert.deepEqual(readFileSync(opencodeConfigPath(cli)), managedBefore);
          assert.equal(existsSync(join(cli.cfg, "snapshots")), false);
          assert.equal(existsSync(join(cli.cfg, "wired.json")), false);
          assertNoAgentInvocation(cli);
        }
      });
    }
  });

  test("absent baseUrl policy preserves stored, environment, and --base-url precedence for aiand opencode on and run-agent through dist/index.js", async () => {
    for (const kind of ["stored-only", "environment-over-stored", "flag-over-environment"]) {
      const root = sandbox(`unmanaged-agent-${kind}-`);
      const selectedLog = join(root, "selected-gateway.log");
      const competingLog = join(root, "competing-gateway.log");
      const selected = await startMockGateway({ args: ["--log", selectedLog] });
      const competing = await startMockGateway({ args: ["--log", competingLog] });
      try {
        const cli = windowsAgentCli({ root });
        seedStoredProfile(cli, kind === "stored-only" ? selected.url : competing.url);
        const overridden =
          kind === "environment-over-stored"
            ? selected.url
            : kind === "flag-over-environment"
              ? competing.url
              : undefined;
        const env = {
          ...cli.env,
          AIAND_API_KEY: FAKE_API_KEY,
          AIAND_ALLOW_KEY_TO: selected.url,
          ...(overridden
            ? {
                AIAND_BASE_URL: overridden,
                ...(kind === "environment-over-stored" ? { AIAND_AUTH_URL: overridden } : {}),
              }
            : {}),
        };
        const endpointArgs = kind === "flag-over-environment" ? ["--base-url", selected.url] : [];

        const launched = await runCli(["run-agent", "opencode", ...endpointArgs], { env });
        assert.equal(launched.code, 0, launched.stderr);
        const injected = capturedOpencodeConfig(cli);
        assert.equal(injected.provider.aiand.options.baseURL, `${selected.url}/v1`);
        assertNoOpencodeSetup(cli);
        assertOnlyCatalogRequest(selectedLog, `Bearer ${FAKE_API_KEY}`);

        const beforeOn = requests(selectedLog).length;
        const enabled = await runCli(["opencode", "on", "--json", ...endpointArgs], { env });
        assert.equal(enabled.code, 0, enabled.stderr);
        const wired = JSON.parse(readFileSync(opencodeConfigPath(cli), "utf8"));
        assert.equal(wired.provider.aiand.options.baseURL, `${selected.url}/v1`);
        assertOpencodeOnRequests(selectedLog, `Bearer ${FAKE_API_KEY}`, beforeOn);
        assert.deepEqual(requests(competingLog), []);
      } finally {
        await competing.stop();
        await selected.stop();
      }
    }
  });
});

// #5109
describe("managed already-routed bare agent baseUrl", { concurrency: 1 }, () => {
  test("managed baseUrl wins for an already-routed bare aiand opencode open over stored, environment, and --base-url values through dist/index.js", async () => {
    for (const kind of ["stored-only", "environment-only", "flag-only"]) {
      const root = sandbox(`managed-routed-open-${kind}-`);
      await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
        const cli = windowsAgentCli({
          root,
          managedBaseUrl: managed.url,
          credential: { url: managed.url },
        });
        if (kind === "stored-only") seedStoredProfile(cli, competing.url);
        const env =
          kind === "environment-only"
            ? { ...cli.env, AIAND_BASE_URL: competing.url, AIAND_AUTH_URL: competing.url }
            : cli.env;
        const endpointArgs = kind === "flag-only" ? ["--base-url", competing.url] : [];

        const enabled = await runCli(["opencode", "on", "--json", ...endpointArgs], { env });
        assert.equal(enabled.code, 0, `${kind}: ${enabled.stderr}`);
        const configPath = opencodeConfigPath(cli);
        assert.equal(
          JSON.parse(readFileSync(configPath, "utf8")).provider.aiand.options.baseURL,
          `${managed.url}/v1`,
        );

        writeFileSync(managedLog, "");
        writeFileSync(competingLog, "");
        const before = {
          config: readFileSync(configPath),
          cfg: directorySnapshot(cli.cfg),
        };
        const opened = await runCli([...endpointArgs, "opencode"], { env });

        assert.equal(opened.code, 0, `${kind}: ${opened.stderr}`);
        const wired = JSON.parse(readFileSync(configPath, "utf8"));
        assert.equal(wired.provider.aiand.options.baseURL, `${managed.url}/v1`);
        assert.doesNotMatch(capturedAgentEnv(cli), /^OPENCODE_CONFIG_CONTENT=/m);
        assert.equal(existsSync(`${cli.capture}.args`), true, "the bare OpenCode open spawned");
        assert.deepEqual(requests(competingLog), [], `${kind}: the competing gateway was not used`);
        if (kind === "flag-only") {
          assertOpencodeOnRequests(managedLog, `Bearer ${FAKE_API_KEY}`);
        } else {
          assert.doesNotMatch(opened.stderr, /now using ai&/, `${kind}: no setup message`);
          assert.deepEqual(readFileSync(configPath), before.config, `${kind}: no config rewrite`);
          assert.deepEqual(directorySnapshot(cli.cfg), before.cfg, `${kind}: no wiring rewrite`);
          // Pre-launch compliance verifies /v1/models against the managed gateway;
          // the fresh /v1/api.json model map is still reused (no /v1/api.json fetch).
          assertOnlyCatalogRequest(managedLog, `Bearer ${FAKE_API_KEY}`);
        }
      });
    }
  });

  test("a managed bare aiand opencode open restores routing changed to another endpoint before refresh or spawn through dist/index.js", async () => {
    const root = sandbox("managed-routed-open-restore-");
    await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
      const cli = windowsAgentCli({
        root,
        managedBaseUrl: managed.url,
        credential: { url: managed.url },
      });
      const configPath = opencodeConfigPath(cli);
      writeJson(configPath, { theme: "dark", userSetting: { keep: true } });
      const enabled = await runCli(["opencode", "on", "--json"], { env: cli.env });
      assert.equal(enabled.code, 0, enabled.stderr);

      const before = readFileSync(configPath, "utf8");
      const managedUrl = JSON.stringify(`${managed.url}/v1`);
      assert.ok(before.includes(managedUrl));
      const changed = before.replace(managedUrl, JSON.stringify(`${competing.url}/v1`));
      assert.notEqual(changed, before);
      writeFileSync(configPath, changed);

      const snapshotDir = join(cli.cfg, "snapshots", "opencode");
      const snapshotBefore = directorySnapshot(snapshotDir);
      const wiredBefore = readFileSync(join(cli.cfg, "wired.json"));
      writeFileSync(managedLog, "");
      writeFileSync(competingLog, "");
      const opened = await runCli(["opencode"], { env: cli.env });

      assert.equal(opened.code, 0, opened.stderr);
      assert.match(opened.stderr, /OpenCode is now using ai&\./);
      assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), JSON.parse(before));
      assert.deepEqual(directorySnapshot(snapshotDir), snapshotBefore);
      assert.deepEqual(readFileSync(join(cli.cfg, "wired.json")), wiredBefore);
      assertOpencodeOnRequests(managedLog, `Bearer ${FAKE_API_KEY}`);
      assert.deepEqual(requests(competingLog), []);
      assert.equal(existsSync(`${cli.capture}.args`), true, "the restored OpenCode open spawned");
    });
  });

  test("an already-routed bare agent open preserves credential and AIAND_ALLOW_KEY_TO issuer binding under managed baseUrl through dist/index.js", async () => {
    for (const kind of ["stored-credential", "environment-key"]) {
      const root = sandbox(`managed-routed-open-binding-${kind}-`);
      await withGatewayPair(root, async ({ managed, competing, managedLog, competingLog }) => {
        const cli = windowsAgentCli({
          root,
          managedBaseUrl: managed.url,
          credential: { url: managed.url },
        });
        const enabled = await runCli(["opencode", "on", "--json"], { env: cli.env });
        assert.equal(enabled.code, 0, enabled.stderr);

        if (kind === "stored-credential") {
          seedDefaultCredential(cli, competing.url, { refreshToken: "rt-competing" });
        } else {
          seedStoredProfile(cli, competing.url);
        }
        const env =
          kind === "environment-key"
            ? {
                ...cli.env,
                AIAND_API_KEY: FAKE_API_KEY,
                AIAND_ALLOW_KEY_TO: competing.url,
              }
            : cli.env;
        const before = {
          config: readFileSync(opencodeConfigPath(cli)),
          cfg: directorySnapshot(cli.cfg),
        };
        writeFileSync(managedLog, "");
        writeFileSync(competingLog, "");

        const opened = await runCli(["opencode"], { env });

        assert.equal(opened.code, 2, opened.stderr);
        assert.equal(opened.stdout, "");
        const expectedReason =
          kind === "stored-credential"
            ? `The key stored for profile "default" was issued for ${competing.url}; refusing to send it to ${managed.url}.`
            : `Refusing to send AIAND_API_KEY to ${managed.url}: the environment key is bound to its allowed origin.`;
        assert.ok(opened.stderr.includes(expectedReason), opened.stderr);
        assert.equal(opened.stderr.includes(FAKE_API_KEY), false);
        assert.equal(opened.stdout.includes(FAKE_API_KEY), false);
        assert.equal(opened.stderr.includes("rt-competing"), false);
        assert.equal(opened.stdout.includes("rt-competing"), false);
        assert.deepEqual(requests(managedLog), []);
        assert.deepEqual(requests(competingLog), []);
        assert.deepEqual(readFileSync(opencodeConfigPath(cli)), before.config);
        assert.deepEqual(directorySnapshot(cli.cfg), before.cfg);
        assertNoAgentInvocation(cli);
      });
    }
  });

  test("invalid, malformed, and unreadable managed policy fails closed before an already-routed bare agent open through dist/index.js", async () => {
    for (const kind of ["invalid", "malformed", "unreadable"]) {
      const root = sandbox(`managed-routed-open-policy-${kind}-`);
      await withGatewayPair(root, async ({ managed, managedLog, competingLog }) => {
        let cli = windowsAgentCli({
          root,
          managedBaseUrl: managed.url,
          credential: { url: managed.url },
        });
        const enabled = await runCli(["opencode", "on", "--json"], { env: cli.env });
        assert.equal(enabled.code, 0, enabled.stderr);

        const policy =
          kind === "invalid"
            ? { managedBaseUrl: `${managed.url}/v1` }
            : kind === "malformed"
              ? { managedBaseUrl: managed.url, malformedMachine: true }
              : { machineFailure: true };
        cli = windowsAgentCli({ root, ...policy });
        const expected =
          kind === "invalid"
            ? `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" has an invalid "baseUrl" setting.`
            : kind === "malformed"
              ? `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" has invalid reg.exe query output.`
              : `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" could not be read with reg.exe.`;
        const before = {
          config: readFileSync(opencodeConfigPath(cli)),
          cfg: directorySnapshot(cli.cfg),
        };
        writeFileSync(managedLog, "");
        writeFileSync(competingLog, "");

        const opened = await runCli(["opencode"], { env: cli.env });
        assert.equal(opened.code, 1, opened.stderr);
        assert.equal(opened.stdout, "");
        assert.ok(opened.stderr.includes(expected), opened.stderr);
        assert.deepEqual(requests(managedLog), []);
        assert.deepEqual(requests(competingLog), []);
        assert.deepEqual(readFileSync(opencodeConfigPath(cli)), before.config);
        assert.deepEqual(directorySnapshot(cli.cfg), before.cfg);
        assertNoAgentInvocation(cli);
      });
    }
  });
});

// #5140
describe("managed login rebake policy", { concurrency: 1 }, () => {
  const REBAKE_KEY = "sk-new-rebake";

  async function enableOpencode(root, managed) {
    const cli = windowsAgentCli({
      root,
      managedBaseUrl: managed.url,
      credential: { url: managed.url },
    });
    const enabled = await runCli(["opencode", "on", "--json"], { env: cli.env });
    assert.equal(enabled.code, 0, enabled.stderr);
    return cli;
  }

  async function loginWithTightenedPolicy(root, policy, managedLog, competingLog) {
    const cli = windowsAgentCli({ root, ...policy });
    const before = readFileSync(opencodeConfigPath(cli));
    writeFileSync(managedLog, "");
    writeFileSync(competingLog, "");

    const result = await runCli(["login", "--with-token", "--force"], {
      env: cli.env,
      input: `${REBAKE_KEY}\n`,
    });

    const plaintext = JSON.parse(readFileSync(join(cli.cfg, "credentials-plaintext.json"), "utf8"));
    assert.equal(JSON.parse(plaintext.default).access_token, REBAKE_KEY);
    assert.deepEqual(requests(competingLog), []);
    for (const key of [FAKE_API_KEY, REBAKE_KEY]) {
      assert.equal(result.stdout.includes(key), false, "stdout did not print a raw key");
      assert.equal(result.stderr.includes(key), false, "stderr did not print a raw key");
    }
    return { cli, result, before };
  }

  test("aiand login --with-token does not rebake agents or models excluded by managed policy through dist/index.js", async () => {
    for (const kind of ["allowedAgents", "allowedModels"]) {
      const root = sandbox(`managed-login-rebake-${kind}-`);
      await withGatewayPair(root, async ({ managed, managedLog, competingLog }) => {
        const wiredCli = await enableOpencode(root, managed);
        const configured = JSON.parse(readFileSync(opencodeConfigPath(wiredCli), "utf8"));
        assert.equal(configured.provider.aiand.options.apiKey, FAKE_API_KEY);
        assert.equal(configured.model, "aiand/meta/muse-spark-open");

        const { cli, result, before } = await loginWithTightenedPolicy(
          root,
          {
            managedBaseUrl: managed.url,
            allowedAgents: kind === "allowedAgents" ? ["codex"] : ["opencode"],
            ...(kind === "allowedModels" ? { allowedModels: ["zai-org/glm-5.3"] } : {}),
          },
          managedLog,
          competingLog,
        );

        assert.equal(result.code, 0, `${kind}: ${result.stderr}`);
        assert.match(result.stderr, /\[opencode\]/, kind);
        assert.match(result.stderr, /Managed policy/, kind);
        assert.match(result.stderr, /aiand sync/, kind);
        assert.doesNotMatch(result.stderr, /\[opencode\] Key refreshed\./, kind);
        assert.deepEqual(readFileSync(opencodeConfigPath(cli)), before, kind);
        const after = JSON.parse(readFileSync(opencodeConfigPath(cli), "utf8"));
        assert.equal(after.provider.aiand.options.apiKey, FAKE_API_KEY, kind);
      });
    }
  });

  test("aiand login --with-token rebakes a compliant OpenCode key through dist/index.js", async () => {
    const root = sandbox("managed-login-rebake-compliant-");
    await withGatewayPair(root, async ({ managed, managedLog, competingLog }) => {
      const wiredCli = await enableOpencode(root, managed);
      const configPath = opencodeConfigPath(wiredCli);
      const configured = JSON.parse(readFileSync(configPath, "utf8"));
      const slots = [configured.model, configured.small_model]
        .filter((value) => typeof value === "string" && value.startsWith("aiand/"))
        .map((value) => value.slice("aiand/".length));
      const picker = Object.keys(configured.provider.aiand.models);
      const allowedModels = [...new Set([...slots, ...picker])];
      assert.ok(slots.every((model) => allowedModels.includes(model)));
      assert.ok(picker.every((model) => allowedModels.includes(model)));

      const { result, before } = await loginWithTightenedPolicy(
        root,
        {
          managedBaseUrl: managed.url,
          allowedAgents: ["opencode"],
          allowedModels,
        },
        managedLog,
        competingLog,
      );

      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /\[opencode\] Key refreshed\./);
      const afterText = readFileSync(configPath, "utf8");
      assert.equal(
        afterText,
        before.toString("utf8").replace(JSON.stringify(FAKE_API_KEY), JSON.stringify(REBAKE_KEY)),
        "only the key literal changed",
      );
      const after = JSON.parse(afterText);
      assert.equal(after.provider.aiand.options.apiKey, REBAKE_KEY);
      assert.deepEqual(after.model, configured.model);
      assert.deepEqual(after.small_model, configured.small_model);
      assert.deepEqual(after.provider.aiand.models, configured.provider.aiand.models);
      assert.deepEqual(
        requests(managedLog)
          .map(({ method, path, auth }) => ({ method, path, auth }))
          .sort((a, b) => a.path.localeCompare(b.path)),
        [
          { method: "GET", path: "/api/orgs", auth: `Bearer ${REBAKE_KEY}` },
          { method: "GET", path: "/api/user", auth: `Bearer ${REBAKE_KEY}` },
          { method: "GET", path: "/v1/models", auth: `Bearer ${REBAKE_KEY}` },
        ],
        "compliance used only the fresh key's signed-in catalog on the managed gateway",
      );
      assert.equal(
        requests(managedLog).some(({ path }) => path === "/v1/api.json"),
        false,
      );
      assert.deepEqual(requests(competingLog), []);
    });
  });
});

describe("managed already-routed agent allowlists", { concurrency: 1 }, () => {
  test("an already-routed aiand opencode open enforces allowedAgents before refresh or spawn through dist/index.js", async () => {
    const root = sandbox("managed-routed-open-allowed-agent-");
    await withGatewayPair(root, async ({ managed, managedLog, competingLog }) => {
      let cli = windowsAgentCli({
        root,
        managedBaseUrl: managed.url,
        allowedAgents: ["opencode"],
        credential: { url: managed.url },
      });
      const enabled = await runCli(["opencode", "on", "--json"], { env: cli.env });
      assert.equal(enabled.code, 0, enabled.stderr);

      cli = windowsAgentCli({
        root,
        managedBaseUrl: managed.url,
        allowedAgents: ["codex"],
      });
      const configPath = opencodeConfigPath(cli);
      const before = {
        config: readFileSync(configPath),
        cfg: directorySnapshot(cli.cfg),
      };
      writeFileSync(managedLog, "");
      writeFileSync(competingLog, "");

      const opened = await runCli(["opencode", "--", "--version"], { env: cli.env });

      assert.equal(opened.code, 1, opened.stderr);
      assert.equal(opened.stdout, "");
      assert.ok(
        opened.stderr.includes(
          `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" does not allow agent "opencode" to be set up.`,
        ),
        opened.stderr,
      );
      assert.deepEqual(requests(managedLog), []);
      assert.deepEqual(requests(competingLog), []);
      assert.deepEqual(readFileSync(configPath), before.config);
      assert.deepEqual(directorySnapshot(cli.cfg), before.cfg);
      assertNoAgentInvocation(cli);
    });
  });

  test("an already-routed aiand opencode open rejects disallowed passthrough models before refresh or spawn through dist/index.js", async () => {
    const root = sandbox("managed-routed-open-disallowed-model-");
    await withGatewayPair(root, async ({ managed, managedLog, competingLog }) => {
      let cli = windowsAgentCli({
        root,
        managedBaseUrl: managed.url,
        allowedAgents: ["opencode"],
        allowedModels: ["zai-org/glm-5.3"],
        credential: { url: managed.url },
      });
      const enabled = await runCli(["opencode", "on", "--json"], { env: cli.env });
      assert.equal(enabled.code, 0, enabled.stderr);

      cli = windowsAgentCli({
        root,
        managedBaseUrl: managed.url,
        allowedAgents: ["opencode"],
        allowedModels: ["zai-org/glm-5.3", "native"],
      });
      const configPath = opencodeConfigPath(cli);
      const before = {
        config: readFileSync(configPath),
        cfg: directorySnapshot(cli.cfg),
      };
      writeFileSync(managedLog, "");
      writeFileSync(competingLog, "");

      for (const { args, model } of [
        { args: ["--model", "other/model"], model: "other/model" },
        { args: ["--model=other/model"], model: "other/model" },
        { args: ["-m", "other/model"], model: "other/model" },
        { args: ["--model", "aiand/other/model"], model: "other/model" },
        { args: ["--model", "native"], model: "native" },
      ]) {
        const opened = await runCli(["opencode", "--", ...args], { env: cli.env });

        assert.equal(opened.code, 1, `${args.join(" ")}: ${opened.stderr}`);
        assert.equal(opened.stdout, "");
        assert.ok(
          opened.stderr.includes(
            `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" does not allow model "${model}" to be written.`,
          ),
          `${args.join(" ")}: ${opened.stderr}`,
        );
        assert.deepEqual(requests(managedLog), [], args.join(" "));
        assert.deepEqual(requests(competingLog), [], args.join(" "));
        assert.deepEqual(readFileSync(configPath), before.config, args.join(" "));
        assert.deepEqual(directorySnapshot(cli.cfg), before.cfg, args.join(" "));
        assertNoAgentInvocation(cli);
      }
    });
  });

  test("an already-routed aiand opencode open preserves allowed and unmanaged passthrough models through dist/index.js", async () => {
    for (const { kind, allowedModels, model } of [
      {
        kind: "allowed",
        allowedModels: ["zai-org/glm-5.3"],
        model: "aiand/zai-org/glm-5.3",
      },
      { kind: "unmanaged", allowedModels: undefined, model: "native" },
    ]) {
      const root = sandbox(`managed-routed-open-${kind}-model-`);
      await withGatewayPair(root, async ({ managed }) => {
        let cli = windowsAgentCli({
          root,
          managedBaseUrl: managed.url,
          allowedAgents: ["opencode"],
          allowedModels,
          credential: { url: managed.url },
        });
        const enabled = await runCli(["opencode", "on", "--json"], { env: cli.env });
        assert.equal(enabled.code, 0, `${kind}: ${enabled.stderr}`);

        cli = windowsAgentCli({
          root,
          managedBaseUrl: managed.url,
          allowedAgents: ["opencode"],
          allowedModels,
        });
        const configPath = opencodeConfigPath(cli);
        const before = {
          config: readFileSync(configPath),
          cfg: directorySnapshot(cli.cfg),
        };

        const opened = await runCli(["opencode", "--", "--model", model], { env: cli.env });

        assert.equal(opened.code, 0, `${kind}: ${opened.stderr}`);
        const expectedArgs = model.startsWith("aiand/")
          ? ["--standalone", "--model", model]
          : ["--model", model];
        assert.deepEqual(capturedAgentArgs(cli), expectedArgs, kind);
        assert.deepEqual(readFileSync(configPath), before.config, kind);
        assert.deepEqual(directorySnapshot(cli.cfg), before.cfg, kind);
      });
    }
  });
});
