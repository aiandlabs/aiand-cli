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

function sandbox(prefix) {
  return mkdtempSync(join(box.dir, prefix));
}

function windowsLoginCli({
  root = sandbox("cli-"),
  managedBaseUrl,
  machineFailure = false,
  malformedMachine = false,
  credential,
} = {}) {
  const home = join(root, "home");
  const cfg = join(root, "config");
  const sysroot = join(root, "sysroot");
  const machineOutput = malformedMachine
    ? `\r\n${WINDOWS_MACHINE_POLICY_KEY}\r\n  malformed registry output\r\n`
    : `\r\n${WINDOWS_MACHINE_POLICY_KEY}\r\n    baseUrl    REG_SZ    ${managedBaseUrl}\r\n`;
  plantWindowsTools(sysroot, {
    "System32/reg.exe": `
const hive = process.argv[3];
if (hive === ${JSON.stringify(WINDOWS_USER_POLICY_KEY)}) process.exit(1);
if (hive === ${JSON.stringify(WINDOWS_MACHINE_POLICY_KEY)}) {
  if (${JSON.stringify(machineFailure)}) process.exit(2);
  if (${JSON.stringify(managedBaseUrl === undefined)}) process.exit(1);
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

function assertPublicModels(result) {
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(
    JSON.parse(result.stdout).models.map((model) => model.id),
    ["deepseek-ai/deepseek-v4-flash", "openai/gpt-5", "zai-org/glm-5.3"],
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
