import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import test from "node:test";

const ENABLED =
  process.platform === "win32" && process.env.AIAND_TEST_WINDOWS_POLICY_ROLLOUT === "1";
const USER_KEY = "HKCU\\Software\\Policies\\aiand\\cli";
const MACHINE_KEY = "HKLM\\Software\\Policies\\aiand\\cli";
const SIGN_IN_FILES = new Set([
  "credentials.json",
  "credentials-plaintext.json",
  "secret-store.json",
  "secret-store.key",
  "secret-store.dpapi.json",
]);

function nativeReg(args) {
  assert.ok(process.env.SystemRoot, "the real %SystemRoot% must be available");
  const result = spawnSync(join(process.env.SystemRoot, "System32", "reg.exe"), args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
  assert.ifError(result.error);
  return result;
}

function registryKeyExists(key) {
  const result = nativeReg(["query", key]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  assert.fail(`reg.exe query ${key} failed (${result.status}): ${result.stderr || result.stdout}`);
}

function registryAdd(key, name, type, data) {
  const result = nativeReg(["add", key, "/v", name, "/t", type, "/d", data, "/f"]);
  assert.equal(
    result.status,
    0,
    `reg.exe add ${key} ${name} failed: ${result.stderr || result.stdout}`,
  );
}

function registryDelete(key) {
  if (!registryKeyExists(key)) return;
  const result = nativeReg(["delete", key, "/f"]);
  assert.equal(result.status, 0, `reg.exe delete ${key} failed: ${result.stderr || result.stdout}`);
}

function registryKeyIsEmpty(key) {
  const result = nativeReg(["query", key, "/s"]);
  assert.equal(
    result.status,
    0,
    `reg.exe query /s ${key} failed: ${result.stderr || result.stdout}`,
  );
  const full = `${{ HKCU: "HKEY_CURRENT_USER", HKLM: "HKEY_LOCAL_MACHINE" }[key.slice(0, 4)]}${key.slice(4)}`;
  const headers = new Set([key.toLowerCase(), full.toLowerCase()]);
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .every((line) => headers.has(line.toLowerCase()));
}

function addPolicySetting(key, name, value) {
  if (name === "baseUrl") {
    assert.equal(typeof value, "string");
    registryAdd(key, name, "REG_SZ", value);
  } else if (name === "allowedModels" || name === "allowedAgents") {
    assert.ok(Array.isArray(value));
    registryAdd(key, name, "REG_MULTI_SZ", value.join("\\0"));
  } else if (name === "telemetry" || name === "selfUpdate" || name === "requireClaudeSandbox") {
    assert.equal(typeof value, "boolean");
    registryAdd(key, name, "REG_DWORD", value ? "0x1" : "0x0");
  } else {
    assert.fail(`unknown registry policy fixture setting: ${name}`);
  }
}

async function withRegistryPolicy({ user, machine }, fn) {
  for (const key of [USER_KEY, MACHINE_KEY]) {
    assert.equal(registryKeyExists(key), false, `refusing to replace existing policy key ${key}`);
  }

  const created = [];
  try {
    for (const [key, settings] of [
      [USER_KEY, user],
      [MACHINE_KEY, machine],
    ]) {
      const entries = Object.entries(settings);
      if (entries.length === 0) continue;
      const aiandParent = win32.dirname(key);
      const parents = [aiandParent, win32.dirname(aiandParent)].map((path) => ({
        path,
        existed: registryKeyExists(path),
      }));
      // Record partial ownership before the first add: a failed HKLM write must
      // still remove an already-written HKCU fixture and any now-empty parents.
      created.push({ key, parents });
      for (const [name, value] of entries) addPolicySetting(key, name, value);
    }
    return await fn();
  } finally {
    for (const { key, parents } of created.reverse()) {
      registryDelete(key);
      for (const { path, existed } of parents) {
        // Never recursively delete a parent that predated the fixture or has
        // gained unrelated values/subkeys while the journey was running.
        if (!existed && registryKeyExists(path) && registryKeyIsEmpty(path)) registryDelete(path);
      }
    }
  }
}

function childEnv(overrides) {
  const env = { ...process.env, ...overrides };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key];
  }
  return env;
}

function runInstalled(args, options = {}) {
  const { env: overrides = {}, ...spawnOptions } = options;
  assert.equal(
    typeof overrides.USERPROFILE,
    "string",
    "runInstalled needs an isolated USERPROFILE",
  );
  const env = childEnv(overrides);
  const launcher = join(env.USERPROFILE, ".local", "bin", "aiand.cmd");
  const result = spawnSync(launcher, args, {
    ...spawnOptions,
    env,
    encoding: "utf8",
    shell: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  assert.ifError(result.error);
  return result;
}

function assertNoCredentialFiles(root) {
  const found = [];
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (SIGN_IN_FILES.has(entry.name)) found.push(path);
    }
  }
  assert.deepEqual(found, [], "the rollout must not create any credential files");
}

function mixedPolicy(double) {
  return {
    user: {
      baseUrl: `${double.base}/user-policy`,
      allowedModels: ["user/model"],
      allowedAgents: ["opencode", "claude"],
      telemetry: true,
      selfUpdate: false,
    },
    machine: {
      baseUrl: `${double.base}/machine-policy`,
      allowedModels: ["machine/model-a", "machine/model-b"],
      telemetry: false,
    },
  };
}

function readSignedOutStatus(rollout) {
  const requestOffset = rollout.double.requests.length;
  const result = runInstalled(["status", "--json", "--local"], { env: rollout.env });
  assert.equal(
    result.status,
    1,
    `signed-out status is a normal JSON result, not a command failure:\n${result.stderr}`,
  );
  const report = JSON.parse(result.stdout);
  assert.equal(report.auth.signed_in, false);
  assert.equal(report.auth.reachable, true);
  assert.deepEqual(
    rollout.double.requests.slice(requestOffset),
    [],
    "local status must not call the release, gateway, or sign-in endpoints",
  );
  return report;
}

async function withInstalledRollout(fn) {
  // Importing fixture modules is opt-in too: a normal npm test neither probes
  // the registry nor builds, downloads, or installs a native artifact.
  const [{ buildPrebuilt }, fixtures] = await Promise.all([
    import("../scripts/build-prebuilt.mjs"),
    import("./installer-fixtures.mjs"),
  ]);
  const {
    caseDir,
    controlledNodePath,
    leftovers,
    newReleaseDouble,
    publishToDouble,
    ROOT,
    runInstaller,
  } = fixtures;
  assert.ok(fixtures.PWSH, "the opted-in Windows rollout needs the real PowerShell");
  const fixture = caseDir();
  let double;
  try {
    double = await newReleaseDouble();
    const version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
    const home = join(fixture.dir, "home");
    const configDir = join(fixture.dir, "config");
    const temporary = join(fixture.dir, "tmp");
    mkdirSync(temporary, { recursive: true });
    const node = controlledNodePath(fixture.dir);
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      AIAND_HOME: home,
      AIAND_CONFIG_DIR: configDir,
      AIAND_API_KEY: undefined,
      AIAND_BASE_URL: `${double.base}/gateway`,
      AIAND_AUTH_URL: `${double.base}/sign-in`,
      AIAND_ALLOW_KEY_TO: `${double.base}/gateway`,
      AIAND_INSTALL_RELEASES_URL: `${double.base}/rel`,
      AIAND_INSTALL_NPM_REGISTRY: `${double.base}/npm`,
      AIAND_TEST_TMPDIR: temporary,
      AIAND_VERSION: version,
      CI: undefined,
      XDG_CONFIG_HOME: undefined,
      TMPDIR: temporary,
      TMP: temporary,
      TEMP: temporary,
      NO_COLOR: "1",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
      ...node.env,
    };
    // Clear host spellings too on Windows' case-insensitive environment. No
    // ambient proxy may carry a loopback fixture request off the machine.
    for (const name of Object.keys(process.env)) {
      if (
        ["CI", "AIAND_API_KEY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].includes(
          name.toUpperCase(),
        )
      ) {
        env[name] = undefined;
      }
    }
    const artifact = await buildPrebuilt(join(fixture.dir, "prebuilt"));
    const prebuilt = readFileSync(artifact);
    publishToDouble(double, version, { prebuilt });
    const install = await runInstaller("ps1", fixture.dir, {
      env,
      path: node.path,
      timeoutMs: 240_000,
    });
    await fn({
      caseDir,
      configDir,
      double,
      env: { ...env, PATH: node.path },
      fixture,
      home,
      install,
      leftovers,
      prebuilt,
      version,
    });
  } finally {
    double?.close();
    fixture.cleanup();
  }
}

// One parent owns the expensive native installation and awaits every child, so
// real-machine registry fixtures can never race one another.
test("Windows native policy rollout", {
  skip: ENABLED ? false : "requires opted-in Windows rollout e2e",
  concurrency: false,
  timeout: 600_000,
}, async (t) => {
  await withInstalledRollout(async (rollout) => {
    await t.test(
      "install.ps1 release/prebuilt rollout is noninteractive and launches the installed native CLI",
      () => {
        const { double, env, fixture, home, install, leftovers, prebuilt, version } = rollout;
        assert.equal(install.status, 0, install.stderr || install.stdout);
        assert.ok(install.stderr.includes("Done. Run 'aiand login' to sign in."));
        for (const stream of [install.stdout, install.stderr]) {
          assert.ok(!stream.includes("Log in to ai& now?"));
        }
        const installDir = join(home, ".aiand", "cli");
        const native = join(installDir, "aiand.exe");
        assert.ok(existsSync(native));
        assert.ok(readFileSync(native).equals(prebuilt), "the installed bytes are the built SEA");
        assert.equal(existsSync(join(installDir, "dist", "index.js")), false);
        assert.deepEqual(leftovers(home), []);
        assertNoCredentialFiles(fixture.dir);
        assert.equal(
          double.requests.some((path) => path.startsWith("/npm/")),
          false,
        );
        assert.ok(
          double.requests.every((path) => path.startsWith("/rel/")),
          `unexpected gateway or sign-in requests: ${JSON.stringify(double.requests)}`,
        );
        assert.ok(double.requests.some((path) => path.endsWith("/aiand-win32-x64.exe")));

        const launched = runInstalled(["--version"], { env });
        assert.equal(launched.status, 0, launched.stderr);
        assert.equal(launched.stdout.trim(), version);
        assertNoCredentialFiles(fixture.dir);
      },
    );

    await t.test(
      "aiand status reports real HKCU/HKLM lock sources with per-setting machine precedence",
      async () => {
        await withRegistryPolicy({ user: {}, machine: {} }, async () => {
          assert.deepEqual(readSignedOutStatus(rollout).locks, {});
        });
        await withRegistryPolicy(mixedPolicy(rollout.double), async () => {
          assert.deepEqual(readSignedOutStatus(rollout).locks, {
            baseUrl: MACHINE_KEY,
            allowedModels: MACHINE_KEY,
            allowedAgents: USER_KEY,
            telemetry: MACHINE_KEY,
            selfUpdate: USER_KEY,
          });
        });
      },
    );

    await t.test("removing real registry policy restores unmanaged status", async () => {
      const baseline = readSignedOutStatus(rollout);
      assert.deepEqual(baseline.locks, {});
      await withRegistryPolicy(mixedPolicy(rollout.double), async () => {
        assert.equal(Object.keys(readSignedOutStatus(rollout).locks).length, 5);
      });
      const restored = readSignedOutStatus(rollout);
      assert.deepEqual(restored.locks, {});
      assert.deepEqual(restored, baseline);
    });

    await t.test("aiand status fails closed on malformed real registry policy", async () => {
      const baseline = readSignedOutStatus(rollout);
      await withRegistryPolicy({ user: {}, machine: { telemetry: false } }, async () => {
        // Replace the valid DWORD with the same native tool: no planted
        // reg.exe, reader injection, or unit-level LoadedPolicy involved.
        registryAdd(MACHINE_KEY, "telemetry", "REG_SZ", "false");
        const requestOffset = rollout.double.requests.length;
        const result = runInstalled(["status", "--json", "--local"], { env: rollout.env });
        assert.notEqual(result.status, 0);
        assert.equal(result.stdout.trim(), "", "malformed policy must not emit fallback JSON");
        assert.ok(
          result.stderr.includes(
            `Managed policy "${MACHINE_KEY}" has an invalid "telemetry" setting.`,
          ),
          result.stderr,
        );
        assert.deepEqual(rollout.double.requests.slice(requestOffset), []);
      });
      const restored = readSignedOutStatus(rollout);
      assert.deepEqual(restored.locks, {});
      assert.deepEqual(restored, baseline);
    });

    await t.test("Windows rollout fixtures clean up after a forced journey failure", async () => {
      const temporary = rollout.caseDir();
      const temporaryHome = join(temporary.dir, "home");
      const forced = new Error("forced Windows rollout journey failure");
      try {
        mkdirSync(temporaryHome, { recursive: true });
        writeFileSync(join(temporaryHome, "sentinel.txt"), "isolated\n");
        await assert.rejects(
          withRegistryPolicy(mixedPolicy(rollout.double), async () => {
            assert.equal(registryKeyExists(USER_KEY), true);
            assert.equal(registryKeyExists(MACHINE_KEY), true);
            throw forced;
          }),
          (error) => error === forced,
        );
      } finally {
        temporary.cleanup();
      }
      assert.equal(registryKeyExists(USER_KEY), false);
      assert.equal(registryKeyExists(MACHINE_KEY), false);
      assert.equal(existsSync(temporaryHome), false);
    });
  });
});
