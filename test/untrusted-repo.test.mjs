import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, test } from "node:test";
import { plantOpencodeShim, plantRepoPrograms } from "./fixtures/untrusted-repo/shims.mjs";
import { cliEnv, FAKE_API_KEY, hermeticPath, runCli, startMockGateway } from "./helpers.mjs";

async function driveCli(args, verify, prepare = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "aiand-untrusted-repo-"));
  const home = join(root, "home");
  const config = join(root, "config");
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  const repoMarker = join(root, "repo-programs.log");
  const fakeArgs = join(root, "fake-agent.args");
  const fakeRan = join(root, "fake-agent.ran");
  let gateway;
  try {
    for (const dir of [home, config, repo, bin]) mkdirSync(dir, { recursive: true });
    plantRepoPrograms(repo);
    plantOpencodeShim(bin);
    gateway = await startMockGateway();
    const env = cliEnv({
      AIAND_API_KEY: FAKE_API_KEY,
      AIAND_ALLOW_KEY_TO: gateway.url,
      AIAND_BASE_URL: gateway.url,
      AIAND_CONFIG_DIR: config,
      AIAND_HOME: home,
      AIAND_TEST_FAKE_AGENT_ARGS: fakeArgs,
      AIAND_TEST_FAKE_AGENT_RAN: fakeRan,
      AIAND_TEST_UNTRUSTED_REPO_MARKER: repoMarker,
      HOME: home,
      // Keep the empty entry that hermeticPath's argument filtering would drop.
      PATH: hermeticPath(
        ".",
        "repo-bin",
        bin,
        dirname(process.execPath),
        "/usr/bin",
        "/bin",
      ).replace(`${delimiter}repo-bin${delimiter}`, `${delimiter}${delimiter}repo-bin${delimiter}`),
      USERPROFILE: home,
    });
    const prepared = await prepare({ root, home, config, repo, bin, gateway });
    if (prepared === false) return;
    const result = await runCli(args, { cwd: repo, env });
    await verify({
      root,
      env,
      bin,
      config,
      fakeArgs,
      fakeRan,
      gateway,
      home,
      repo,
      repoMarker,
      result,
    });
  } finally {
    try {
      await gateway?.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

function createSymlink(t, target, path, type) {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch (error) {
    if (process.platform === "win32" && (error.code === "EPERM" || error.code === "EACCES")) {
      t.skip("creating a symlink requires a privilege on Windows");
      return false;
    }
    throw error;
  }
}

function assertManagedLink(path) {
  const stat = lstatSync(path);
  assert.equal(stat.isSymbolicLink(), true, "the managed config symlink remains");
  assert.equal(stat.isFile(), false, "no replacement regular file was created at the link path");
}

function assertAllowedOpenCodeRan({ fakeArgs, fakeRan, repoMarker, result }) {
  assert.equal(result.code, 42, result.stderr);
  assert.equal(existsSync(fakeRan), true, "the allowed OpenCode shim ran");
  assert.deepEqual(readFileSync(fakeArgs, "utf8").trim().split(/\r?\n/), ["--version"]);
  assert.equal(existsSync(repoMarker), false, "no repository program ran");
}

// Regression coverage for the planted-program protections in 181c991.
describe("untrusted repo: planted programs", () => {
  test("aiand opencode open does not run programs planted in an untrusted repo", async () => {
    await driveCli(["opencode", "--", "--version"], assertAllowedOpenCodeRan);
  });

  test("aiand opencode on does not run programs planted in an untrusted repo", async () => {
    await driveCli(
      ["opencode", "on"],
      ({ fakeArgs, fakeRan, gateway, home, repoMarker, result }) => {
        assert.equal(result.code, 0, result.stderr);
        const config = JSON.parse(
          readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8"),
        );
        assert.equal(config.provider.aiand.options["x-aiand"], true);
        assert.equal(config.provider.aiand.options.apiKey, FAKE_API_KEY);
        assert.equal(config.provider.aiand.options.baseURL, `${gateway.url}/v1`);
        assert.equal(existsSync(fakeArgs), false, "permanent wiring did not capture agent args");
        assert.equal(existsSync(fakeRan), false, "permanent wiring did not launch OpenCode");
        assert.equal(existsSync(repoMarker), false, "no repository program ran");
      },
    );
  });

  test("aiand run-agent opencode does not run programs planted in an untrusted repo", async () => {
    await driveCli(["run-agent", "opencode", "--", "--version"], assertAllowedOpenCodeRan);
  });
});

describe("untrusted repo: symlinked agent configs", () => {
  test("aiand opencode on and off preserve a managed config symlink to an ordinary external file", async (t) => {
    const userConfig = { userSetting: { preserve: "ordinary-file-sentinel" } };
    let managed;
    let external;
    await driveCli(
      ["opencode", "on"],
      async ({ env, gateway, repo, repoMarker, result }) => {
        assert.equal(result.code, 0, result.stderr);
        assertManagedLink(managed);
        const wired = JSON.parse(readFileSync(external, "utf8"));
        assert.equal(wired.provider.aiand.options["x-aiand"], true);
        assert.equal(wired.provider.aiand.options.apiKey, FAKE_API_KEY);
        assert.equal(wired.provider.aiand.options.baseURL, `${gateway.url}/v1`);
        assert.match(wired.model, /^aiand\//);
        assert.equal(typeof wired.permission, "object");
        assert.deepEqual(wired.userSetting, userConfig.userSetting);
        assert.equal(existsSync(repoMarker), false, "no repository program ran during on");

        const off = await runCli(["opencode", "off"], { cwd: repo, env });
        assert.equal(off.code, 0, off.stderr);
        assertManagedLink(managed);
        const stripped = JSON.parse(readFileSync(external, "utf8"));
        assert.equal(stripped.provider?.aiand, undefined);
        assert.equal(stripped.model, undefined);
        assert.equal(stripped.small_model, undefined);
        assert.equal(stripped.permission, undefined);
        assert.deepEqual(stripped.userSetting, userConfig.userSetting);
        assert.deepEqual(stripped, userConfig);
        assert.equal(existsSync(repoMarker), false, "no repository program ran during off");
      },
      ({ home, root }) => {
        managed = join(home, ".config", "opencode", "opencode.json");
        external = join(root, "external", "opencode.json");
        mkdirSync(dirname(managed), { recursive: true });
        mkdirSync(dirname(external), { recursive: true });
        writeFileSync(external, `${JSON.stringify(userConfig, null, 2)}\n`);
        if (!createSymlink(t, external, managed, "file")) return false;
      },
    );
  });

  test("aiand opencode on and off refuse a managed config symlink into the credential store", async (t) => {
    const sentinel = "credential-user-value-do-not-print";
    const sentinelKey = FAKE_API_KEY;
    let managed;
    let credentials;
    let original;
    await driveCli(
      ["opencode", "on"],
      async ({ config, env, repo, repoMarker, result }) => {
        const assertRefusal = (commandResult, verb) => {
          const output = `${commandResult.stdout}${commandResult.stderr}`;
          assert.equal(commandResult.code, 1, `${verb}: ${commandResult.stderr}`);
          assert.ok(output.includes(managed), `${verb}: the refusal names ${managed}: ${output}`);
          assert.match(output, /link resolves into aiand's credential directory/);
          assert.ok(!output.includes(sentinel), `${verb}: the refusal printed the user value`);
          assert.ok(!output.includes(sentinelKey), `${verb}: the refusal printed a key`);
          assertManagedLink(managed);
          assert.equal(
            readFileSync(credentials, "utf8"),
            original,
            `${verb}: credentials.json is byte-for-byte unchanged`,
          );
          for (const directory of [config, dirname(managed)]) {
            assert.deepEqual(
              readdirSync(directory).filter((name) => name.endsWith(".tmp")),
              [],
              `${verb}: no temporary sibling was left in ${directory}`,
            );
          }
          assert.equal(existsSync(repoMarker), false, `no repository program ran during ${verb}`);
        };

        assertRefusal(result, "on");
        const off = await runCli(["opencode", "off"], { cwd: repo, env });
        assertRefusal(off, "off");
      },
      ({ config, gateway, home }) => {
        managed = join(home, ".config", "opencode", "opencode.json");
        credentials = join(config, "credentials.json");
        mkdirSync(dirname(managed), { recursive: true });
        original = `${JSON.stringify(
          {
            userSetting: sentinel,
            provider: {
              aiand: {
                npm: "@ai-sdk/openai-compatible",
                name: "ai&",
                options: {
                  apiKey: sentinelKey,
                  baseURL: `${gateway.url}/v1`,
                  "x-aiand": true,
                },
                models: {},
              },
            },
            model: "aiand/zai-org/glm-5.3",
            permission: { read: { [managed]: "deny" } },
          },
          null,
          2,
        )}\n`;
        writeFileSync(credentials, original);
        if (!createSymlink(t, credentials, managed, "file")) return false;
      },
    );
  });
});
