import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { describe } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  BIN,
  cliEnv,
  hermeticPath,
  plantWindowsTools,
  runCli,
  systemRootEnv,
  withEnv,
  withFetch,
  withTestEnv,
} from "./helpers.mjs";

const { compareVersions, checkForUpdate } = await import("../dist/housekeeping/update.js");
const { VERSION } = await import("../dist/api/client.js");
const { updateInstallHint } = await import("../dist/index.js");

// Build a version string safely above the local one (same part count).
function newerVersion(version) {
  const [major, minor, patch] = version.split(".").map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

// Env box: the cache file lives under the temp AIAND_CONFIG_DIR, kill-switch
// vars are cleared so the gates can be exercised per-test.
const env = withTestEnv("aiand-update-", (dir) => {
  process.env.AIAND_CONFIG_DIR = dir;
  delete process.env.CI;
  delete process.env.AIAND_UPDATE_CHECK;
  delete process.env.NO_UPDATE_CHECK;
});

const cfg = (name) => join(env.dir, name);
const cachePath = () => cfg("update-check.json");
const writeCache = (payload) => writeFileSync(cachePath(), `${JSON.stringify(payload)}\n`);
const readCache = () => JSON.parse(readFileSync(cachePath(), "utf8"));
const hour = 60 * 60 * 1000;

describe("compareVersions (dotted-integer, same-length padded)", () => {
  test("newer > older", () => {
    assert.ok(compareVersions("1.2.3", "1.2.2") > 0);
  });
  test("older < newer", () => {
    assert.ok(compareVersions("1.2.2", "1.2.3") < 0);
  });
  test("equal", () => {
    assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
  });
  test("shorter padded by zeros", () => {
    assert.ok(compareVersions("1.2.10", "1.2.9") > 0);
    assert.ok(compareVersions("1.2", "1.1.9") > 0);
    assert.equal(compareVersions("1.2", "1.2.0"), 0);
  });
  test("a prerelease is older than the matching release", () => {
    assert.ok(compareVersions("1.0.0-rc.1", "1.0.0") < 0);
    assert.ok(compareVersions("1.0.0", "1.0.0-rc.1") > 0);
  });
});

/** A fetch stub that counts calls and answers with `respond()`. */
function countingFetch(respond) {
  const stub = async () => {
    stub.calls += 1;
    return respond();
  };
  stub.calls = 0;
  return stub;
}

const registryReply = (body) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

// Direct update tests must never inspect this host's real managed-policy paths.
const inertPolicyReader = async () => ({ settings: {}, sources: {} });

describe("checkForUpdate", () => {
  test("returns update info when cached latest is strictly newer", async () => {
    writeCache({ checkedAt: Date.now(), ok: true, latest: newerVersion(VERSION) });
    const info = await checkForUpdate(inertPolicyReader);
    assert.deepEqual(info, { current: VERSION, latest: newerVersion(VERSION) });
  });

  test("ignores a prerelease on the latest dist-tag when the install is stable", async () => {
    writeCache({ checkedAt: Date.now(), ok: true, latest: "99.0.0-rc.1" });
    const info = await checkForUpdate(inertPolicyReader);
    assert.equal(info, null);
  });

  test("returns null when cached latest equals local version", async () => {
    writeCache({ checkedAt: Date.now(), ok: true, latest: VERSION });
    const info = await checkForUpdate(inertPolicyReader);
    assert.equal(info, null);
  });

  test("fetches when cache is stale (>24h) and returns newer info", async () => {
    writeCache({ checkedAt: Date.now() - 25 * hour, ok: true, latest: VERSION });
    const fetch = countingFetch(() => registryReply({ version: newerVersion(VERSION) }));
    await withFetch(fetch, async () => {
      const info = await checkForUpdate(inertPolicyReader);
      assert.equal(fetch.calls, 1);
      assert.deepEqual(info, { current: VERSION, latest: newerVersion(VERSION) });
      assert.equal(readCache().ok, true);
      assert.equal(readCache().latest, newerVersion(VERSION));
    });
  });

  test("a latest that is not version-shaped is never offered, cached or fetched", async () => {
    const hostile = "99.0.0\x1b]52;c;Y3VybA==\x07";
    writeCache({ checkedAt: Date.now(), ok: true, latest: hostile });
    assert.equal(await checkForUpdate(inertPolicyReader), null);

    writeCache({ checkedAt: Date.now() - 25 * hour, ok: true, latest: VERSION });
    const fetch = countingFetch(() => registryReply({ version: hostile }));
    await withFetch(fetch, async () => {
      assert.equal(await checkForUpdate(inertPolicyReader), null);
      assert.equal(fetch.calls, 1);
      assert.equal(readCache().ok, false);
      assert.equal(readCache().latest, undefined);
    });
  });

  test("fetch failure writes the failed cache and returns null", async () => {
    writeCache({ checkedAt: Date.now() - 25 * hour, ok: true, latest: VERSION });
    const fetch = countingFetch(() => {
      throw new Error("network down");
    });
    await withFetch(fetch, async () => {
      const info = await checkForUpdate(inertPolicyReader);
      assert.equal(fetch.calls, 1);
      assert.equal(info, null);
      assert.equal(readCache().ok, false);
      assert.ok(Date.now() - readCache().checkedAt < 1000);
    });
  });

  test("no refetch during failure retry window (1h)", async () => {
    writeCache({ checkedAt: Date.now(), ok: false });
    const fetch = countingFetch(() => {
      throw new Error("must not fetch inside the retry window");
    });
    await withFetch(fetch, async () => {
      const info = await checkForUpdate(inertPolicyReader);
      assert.equal(fetch.calls, 0);
      assert.equal(info, null);
    });
  });

  test("refetches after the failure retry window", async () => {
    writeCache({ checkedAt: Date.now() - 2 * hour, ok: false });
    const fetch = countingFetch(() => {
      throw new Error("still down");
    });
    await withFetch(fetch, async () => {
      const info = await checkForUpdate(inertPolicyReader);
      assert.equal(fetch.calls, 1);
      assert.equal(info, null); // fetch failed again -> failed cache, null
      assert.equal(readCache().ok, false);
    });
  });

  // Each kill-switch starts from a stale cache, so a regressed gate would
  // read policy and fetch; the counting stubs prove it never does either.
  for (const [name, vars] of [
    ["AIAND_UPDATE_CHECK=0", { AIAND_UPDATE_CHECK: "0" }],
    ["NO_UPDATE_CHECK=1", { NO_UPDATE_CHECK: "1" }],
    ["CI", { CI: "1" }],
  ]) {
    test(`respects the ${name} kill-switch (no IO)`, async () => {
      writeCache({ checkedAt: Date.now() - 25 * hour, ok: true, latest: newerVersion(VERSION) });
      const before = readFileSync(cachePath(), "utf8");
      const fetch = countingFetch(() => registryReply({ version: newerVersion(VERSION) }));
      let policyReads = 0;
      const readPolicy = async () => {
        policyReads += 1;
        return inertPolicyReader();
      };
      await withEnv(vars, () =>
        withFetch(fetch, async () => {
          assert.equal(await checkForUpdate(readPolicy), null);
        }),
      );
      assert.equal(policyReads, 0);
      assert.equal(fetch.calls, 0);
      assert.equal(readFileSync(cachePath(), "utf8"), before); // untouched
    });
  }

  test("never throws (malformed registry payload)", async () => {
    // registry resolves to a body without a version field -> treated as failure
    writeCache({ checkedAt: Date.now() - 25 * hour, ok: true, latest: VERSION });
    const fetch = countingFetch(() => registryReply({}));
    await withFetch(fetch, async () => {
      const info = await checkForUpdate(inertPolicyReader);
      assert.equal(info, null);
      assert.equal(readCache().ok, false);
    });
  });

  test("checkForUpdate suppresses fresh and stale updates when managed selfUpdate is false", async () => {
    let policyReads = 0;
    const readPolicy = async () => {
      policyReads += 1;
      return { settings: { selfUpdate: false }, sources: { selfUpdate: "test policy" } };
    };
    const fetch = countingFetch(() => registryReply({ version: newerVersion(VERSION) }));

    await withFetch(fetch, async () => {
      writeCache({ checkedAt: Date.now(), ok: true, latest: newerVersion(VERSION) });
      const freshBefore = readFileSync(cachePath());
      assert.equal(await checkForUpdate(readPolicy), null);
      assert.deepEqual(readFileSync(cachePath()), freshBefore);

      writeCache({
        checkedAt: Date.now() - 25 * hour,
        ok: true,
        latest: newerVersion(VERSION),
      });
      const staleBefore = readFileSync(cachePath());
      assert.equal(await checkForUpdate(readPolicy), null);
      assert.deepEqual(readFileSync(cachePath()), staleBefore);
    });

    assert.equal(policyReads, 2);
    assert.equal(fetch.calls, 0);
  });

  test("checkForUpdate keeps cached updates when managed selfUpdate is absent or true", async () => {
    for (const selfUpdate of [undefined, true]) {
      let policyReads = 0;
      const readPolicy = async () => {
        policyReads += 1;
        return {
          settings: selfUpdate === undefined ? {} : { selfUpdate },
          sources: {},
        };
      };
      writeCache({ checkedAt: Date.now(), ok: true, latest: newerVersion(VERSION) });

      assert.deepEqual(await checkForUpdate(readPolicy), {
        current: VERSION,
        latest: newerVersion(VERSION),
      });
      assert.equal(policyReads, 1);
    }
  });

  test("checkForUpdate propagates managed-policy failures before update work", async () => {
    writeCache({ checkedAt: Date.now(), ok: true, latest: newerVersion(VERSION) });
    const before = readFileSync(cachePath());
    const failure = new Error("managed policy is unreadable");
    const fetch = countingFetch(() => registryReply({ version: newerVersion(VERSION) }));
    let policyReads = 0;

    await withFetch(fetch, async () => {
      await assert.rejects(
        checkForUpdate(async () => {
          policyReads += 1;
          throw failure;
        }),
        (error) => {
          assert.equal(error, failure);
          return true;
        },
      );
    });

    assert.equal(policyReads, 1);
    assert.equal(fetch.calls, 0);
    assert.deepEqual(readFileSync(cachePath()), before);
  });
});

const WINDOWS_USER_POLICY_KEY = "HKCU\\Software\\Policies\\aiand\\cli";
const WINDOWS_MACHINE_POLICY_KEY = "HKLM\\Software\\Policies\\aiand\\cli";
const FAKE_PLATFORM_PRELOAD = `--import=${
  pathToFileURL(join(import.meta.dirname, "fake-platform.mjs")).href
}`;
const FAKE_TTY_PRELOAD = `--import=${new URL("./fake-tty.mjs", import.meta.url).href}`;

async function runManagedUpdateCli({
  selfUpdate = "0x0",
  stale = false,
  machineFailure = false,
} = {}) {
  const root = mkdtempSync(join(env.dir, "managed-update-"));
  const home = join(root, "home");
  const cfg = join(root, "config");
  const sysroot = join(root, "sysroot");
  const cache = join(cfg, "update-check.json");
  const networkLog = join(root, "network.log");
  mkdirSync(home, { recursive: true });
  mkdirSync(cfg, { recursive: true });
  writeFileSync(networkLog, "");
  writeFileSync(
    cache,
    `${JSON.stringify({
      checkedAt: Date.now() - (stale ? 25 * hour : 0),
      ok: true,
      latest: newerVersion(VERSION),
    })}\n`,
  );
  const before = readFileSync(cache);

  const machineOutput = `\r\n${WINDOWS_MACHINE_POLICY_KEY}\r\n    selfUpdate    REG_DWORD    ${selfUpdate}\r\n`;
  plantWindowsTools(sysroot, {
    "System32/reg.exe": `
const hive = process.argv[3];
if (hive === ${JSON.stringify(WINDOWS_USER_POLICY_KEY)}) process.exit(1);
if (hive === ${JSON.stringify(WINDOWS_MACHINE_POLICY_KEY)}) {
  if (${JSON.stringify(machineFailure)}) process.exit(2);
  process.stdout.write(${JSON.stringify(machineOutput)});
  process.exit(0);
}
process.exit(2);
`,
  });

  const result = await runCli(["config", "path"], {
    env: cliEnv({
      AIAND_HOME: home,
      AIAND_CONFIG_DIR: cfg,
      AIAND_API_KEY: undefined,
      AIAND_TEST_ALLOW_NETWORK: undefined,
      AIAND_TEST_NET_LOG: networkLog,
      AIAND_TEST_PLATFORM: "win32",
      AIAND_UPDATE_CHECK: undefined,
      CI: undefined,
      HOME: home,
      NO_COLOR: "1",
      NO_UPDATE_CHECK: undefined,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, FAKE_PLATFORM_PRELOAD, FAKE_TTY_PRELOAD]
        .filter(Boolean)
        .join(" "),
      PATH: hermeticPath(dirname(process.execPath)),
      USERPROFILE: home,
      ...systemRootEnv(sysroot),
    }),
  });

  return {
    after: readFileSync(cache),
    before,
    cfg,
    networkLog: readFileSync(networkLog, "utf8"),
    result,
  };
}

describe("managed self-update policy through the real CLI entry point", () => {
  test("aiand config path suppresses a cached update notice when managed selfUpdate is false through dist/index.js", async () => {
    const run = await runManagedUpdateCli();

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.ok(run.result.stdout.includes(join(run.cfg, "config.json")), run.result.stdout);
    assert.ok(run.result.stdout.includes(join(run.cfg, "credentials.json")), run.result.stdout);
    assert.doesNotMatch(run.result.stderr, /Update available/);
    assert.deepEqual(run.after, run.before);
  });

  test("aiand config path performs no registry check for a stale cache when managed selfUpdate is false through dist/index.js", async () => {
    const run = await runManagedUpdateCli({ stale: true });

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.doesNotMatch(run.result.stderr, /Update available/);
    assert.deepEqual(run.after, run.before);
    assert.doesNotMatch(run.networkLog, /registry\.npmjs\.org/);
  });

  test("aiand config path still prints a cached update notice when managed selfUpdate is true through dist/index.js", async () => {
    const run = await runManagedUpdateCli({ selfUpdate: "0x1" });

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.ok(
      run.result.stderr.includes(`Update available: v${VERSION} → v${newerVersion(VERSION)}`),
      run.result.stderr,
    );
    assert.equal(run.networkLog, "");
  });

  test("aiand config path reports an unreadable managed policy through dist/index.js", async () => {
    const run = await runManagedUpdateCli({ machineFailure: true });

    assert.equal(run.result.code, 1, run.result.stderr);
    assert.ok(
      run.result.stderr.includes(
        'Managed policy "HKLM\\Software\\Policies\\aiand\\cli" could not be read with reg.exe.',
      ),
      run.result.stderr,
    );
    assert.doesNotMatch(run.result.stderr, /Unexpected error|Update available/);
    assert.equal(run.networkLog, "");
    assert.deepEqual(run.after, run.before);
  });
});

describe("updateInstallHint", () => {
  test("the default install updates through its own install.sh update", () => {
    assert.equal(
      updateInstallHint({
        platform: "linux",
        launched: "/srv/u/.aiand/cli/dist/index.js",
        home: "/srv/u",
      }),
      "bash ~/.aiand/cli/install.sh update",
    );
  });

  // A bare re-run of the installed install.sh rebuilt the same version.
  test("never prints a bare re-run of the installer", () => {
    for (const hint of [
      updateInstallHint({
        platform: "linux",
        launched: "/srv/u/.aiand/cli/dist/index.js",
        home: "/srv/u",
      }),
      updateInstallHint({
        platform: "win32",
        launched: "C:\\Users\\u\\.aiand\\cli\\dist\\index.js",
      }),
    ]) {
      assert.match(hint, / update$/);
    }
  });

  test("an install outside HOME names its own install.sh, quoted", () => {
    assert.equal(
      updateInstallHint({
        platform: "linux",
        launched: "/tmp/fixture/.aiand/cli/dist/index.js",
        home: "/srv/u",
      }),
      "bash /tmp/fixture/.aiand/cli/install.sh update",
    );
    assert.equal(
      updateInstallHint({
        platform: "linux",
        launched: "/tmp/it's here/.aiand/cli/dist/index.js",
        home: "/srv/u",
      }),
      "bash '/tmp/it'\\''s here/.aiand/cli/install.sh' update",
    );
  });

  test("win32 runs install.ps1 under a process-scoped Bypass policy", () => {
    assert.equal(
      updateInstallHint({
        platform: "win32",
        launched: "C:\\Users\\u\\.aiand\\cli\\dist\\index.js",
      }),
      'powershell -NoProfile -ExecutionPolicy Bypass -File "C:\\Users\\u\\.aiand\\cli\\install.ps1" update',
    );
  });

  test("npm-global launch returns npm install of the latest", () => {
    assert.equal(
      updateInstallHint({
        launched: "/usr/local/lib/node_modules/@aiand/cli/dist/index.js",
        aiandDir: "",
      }),
      "npm install -g @aiand/cli@latest",
    );
  });

  test("an AIAND_DIR install updates that directory's install.sh", () => {
    assert.equal(
      updateInstallHint({
        platform: "linux",
        launched: "/opt/aiand/dist/index.js",
        aiandDir: "/opt/aiand/",
        home: "/srv/u",
      }),
      "bash /opt/aiand/install.sh update",
    );
  });

  // A prebuilt install is the installer's only with its ownership marker and
  // update script beside the binary.
  const seaInstall = (root, script) => {
    mkdirSync(root, { recursive: true, mode: 0o755 });
    writeFileSync(join(root, ".aiand-installer-owned"), "aiand-cli installer ownership marker\n");
    writeFileSync(join(root, script), "");
    if (process.platform !== "win32") {
      chmodSync(dirname(root), 0o755);
      chmodSync(root, 0o755);
      chmodSync(join(root, ".aiand-installer-owned"), 0o644);
      chmodSync(join(root, script), 0o644);
    }
    return root;
  };

  test("SEA prebuilt installs recommend install.sh update or install.ps1 update", () => {
    const home = mkdtempSync(join(env.dir, "sea-home-"));
    const cli = seaInstall(join(home, ".aiand", "cli"), "install.sh");
    assert.equal(
      updateInstallHint({ platform: "linux", execPath: join(cli, "aiand"), sea: true, home }),
      "bash ~/.aiand/cli/install.sh update",
    );
    // AIAND_DIR does not vouch for a prebuilt binary: the environment can
    // name any directory those files were copied into.
    const opt = seaInstall(join(home, "opt", "aiand"), "install.sh");
    assert.equal(
      updateInstallHint({
        platform: "darwin",
        execPath: join(opt, "aiand"),
        aiandDir: `${opt}/`,
        sea: true,
        home: "/srv/u",
      }),
      "npm install -g @aiand/cli@latest",
    );
    const winHome = mkdtempSync(join(env.dir, "sea-win-home-"));
    const winCli = seaInstall(join(winHome, ".aiand", "cli"), "install.ps1");
    assert.equal(
      updateInstallHint({
        platform: "win32",
        execPath: join(winCli, "aiand.exe"),
        sea: true,
        home: winHome,
      }),
      `powershell -NoProfile -ExecutionPolicy Bypass -File "${winCli}\\install.ps1" update`,
    );
    assert.equal(
      updateInstallHint({
        platform: "win32",
        execPath: join(opt, "aiand.exe"),
        aiandDir: opt.toUpperCase(),
        sea: true,
      }),
      "npm install -g @aiand/cli@latest",
      "install.ps1 is missing beside it",
    );
  });

  test("a SEA binary without the installer's files beside it gets the npm hint", () => {
    const home = mkdtempSync(join(env.dir, "sea-bare-home-"));
    const cli = join(home, ".aiand", "cli");
    mkdirSync(cli, { recursive: true });
    for (const execPath of [join(cli, "aiand"), "/tmp/aiand-linux-x64", "/tmp/.aiand/cli/aiand"]) {
      assert.equal(
        updateInstallHint({ platform: "linux", execPath, aiandDir: "", sea: true, home }),
        "npm install -g @aiand/cli@latest",
        execPath,
      );
    }
    // The script alone is not enough; nor is the marker alone.
    writeFileSync(join(cli, "install.sh"), "");
    assert.equal(
      updateInstallHint({ platform: "linux", execPath: join(cli, "aiand"), sea: true, home }),
      "npm install -g @aiand/cli@latest",
    );
    rmSync(join(cli, "install.sh"));
    writeFileSync(join(cli, ".aiand-installer-owned"), "");
    assert.equal(
      updateInstallHint({ platform: "linux", execPath: join(cli, "aiand"), sea: true, home }),
      "npm install -g @aiand/cli@latest",
    );
  });
});

describe("updateInstallHint default launched path", () => {
  // No explicit `launched`: the hint reads process.argv[1], so run it in a
  // child whose argv[1] is an npm-global install path.
  test("an npm-global argv[1] prints npm install", async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { updateInstallHint } from ${JSON.stringify(pathToFileURL(BIN).href)}; console.log("HINT:" + updateInstallHint());`,
        "/usr/local/lib/node_modules/@aiand/cli/dist/index.js",
      ],
      { env: { ...process.env, AIAND_DIR: "" } },
    );
    assert.match(stdout, /HINT:npm install -g @aiand\/cli@latest/);
  });
});
