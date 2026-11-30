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

function windowsLoginCli({ root = sandbox("cli-"), managedBaseUrl, machineFailure = false } = {}) {
  const home = join(root, "home");
  const cfg = join(root, "config");
  const sysroot = join(root, "sysroot");
  const machineOutput = `\r\n${WINDOWS_MACHINE_POLICY_KEY}\r\n    baseUrl    REG_SZ    ${managedBaseUrl}\r\n`;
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
    AIAND_AUTH_URL: undefined,
    AIAND_BASE_URL: undefined,
    AIAND_PROFILE: undefined,
    AIAND_TEST_ALLOW_NETWORK: undefined,
    AIAND_TEST_PLATFORM: "win32",
    CI: "1",
    HOME: home,
    NO_COLOR: "1",
    NODE_OPTIONS: [process.env.NODE_OPTIONS, FAKE_PLATFORM_PRELOAD].filter(Boolean).join(" "),
    PATH: hermeticPath(dirname(process.execPath)),
    USERPROFILE: home,
    ...systemRootEnv(sysroot),
  });
  return { root, home, cfg, sysroot, env };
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
