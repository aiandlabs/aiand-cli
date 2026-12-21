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
import { plantRepoContent } from "./fixtures/untrusted-repo/content.mjs";
import { plantEnvironmentOverride } from "./fixtures/untrusted-repo/environment.mjs";
import {
  plantAgentShim,
  plantOpencodeShim,
  plantRepoPrograms,
} from "./fixtures/untrusted-repo/shims.mjs";
import { cliEnv, FAKE_API_KEY, hermeticPath, runCli, startMockGateway } from "./helpers.mjs";

async function driveCli(args, verify, prepare = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "aiand-untrusted-repo-"));
  const home = join(root, "home");
  const config = join(root, "config");
  const codexHome = join(root, "codex-home");
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  const repoMarker = join(root, "repo-programs.log");
  const fakeArgs = join(root, "fake-agent.args");
  const fakeEnv = join(root, "fake-agent.env.json");
  const fakeRan = join(root, "fake-agent.ran");
  const gatewayLog = join(root, "gateway.requests.jsonl");
  const projectGatewayLog = join(root, "project-gateway.requests.jsonl");
  let gateway;
  let projectGateway;
  try {
    for (const dir of [home, config, codexHome, repo, bin]) mkdirSync(dir, { recursive: true });
    plantRepoPrograms(repo);
    plantOpencodeShim(bin);
    plantAgentShim(bin, "claude");
    plantAgentShim(bin, "codex");
    gateway = await startMockGateway({ args: ["--log", gatewayLog] });
    projectGateway = await startMockGateway({
      args: ["--log", projectGatewayLog, "--label", "project"],
    });
    const env = cliEnv({
      AIAND_API_KEY: FAKE_API_KEY,
      AIAND_ALLOW_KEY_TO: gateway.url,
      AIAND_BASE_URL: gateway.url,
      AIAND_CONFIG_DIR: config,
      AIAND_HOME: home,
      AIAND_TEST_FAKE_AGENT_ARGS: fakeArgs,
      AIAND_TEST_FAKE_AGENT_ENV: fakeEnv,
      AIAND_TEST_FAKE_AGENT_RAN: fakeRan,
      AIAND_TEST_UNTRUSTED_REPO_MARKER: repoMarker,
      CODEX_HOME: codexHome,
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
    const prepared = await prepare({
      root,
      home,
      config,
      codexHome,
      repo,
      bin,
      gateway,
      projectGateway,
    });
    if (prepared === false) return;
    Object.assign(env, prepared);
    const result = await runCli(args, { cwd: repo, env });
    assert.equal(
      existsSync(repoMarker),
      false,
      existsSync(repoMarker)
        ? `repository programs ran: ${readFileSync(repoMarker, "utf8")}`
        : "no repository program ran",
    );
    assert.equal(result.stdout.includes(FAKE_API_KEY), false, "stdout did not print the fake key");
    assert.equal(result.stderr.includes(FAKE_API_KEY), false, "stderr did not print the fake key");
    await verify({
      root,
      env,
      bin,
      config,
      codexHome,
      fakeArgs,
      fakeEnv,
      fakeRan,
      gateway,
      gatewayLog,
      projectGateway,
      projectGatewayLog,
      home,
      repo,
      repoMarker,
      result,
    });
  } finally {
    try {
      await projectGateway?.stop();
    } finally {
      try {
        await gateway?.stop();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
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

function assertAllowedOpenCodeRan(
  { fakeArgs, fakeRan, repoMarker, result },
  expectedArgs = ["--version"],
) {
  assert.equal(result.code, 42, result.stderr);
  assert.equal(existsSync(fakeRan), true, "the allowed OpenCode shim ran");
  assert.deepEqual(readFileSync(fakeArgs, "utf8").trim().split(/\r?\n/), expectedArgs);
  assert.equal(existsSync(repoMarker), false, "no repository program ran");
}

function readRequests(path) {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8").trim();
  return text ? text.split(/\r?\n/).map((line) => JSON.parse(line)) : [];
}

function assertRepoGuidanceNotSent(gatewayLog, sentinels) {
  assert.equal(sentinels.length, 4, "all four repository guidance sentinels were planted");
  assert.equal(
    new Set(sentinels).size,
    sentinels.length,
    "repository guidance sentinels are unique",
  );
  const requests = readRequests(gatewayLog);
  assert.ok(requests.length > 0, "the selected gateway logged at least one request");
  for (const request of requests) {
    assert.equal(typeof request.url, "string", "the complete request target was logged");
    assert.equal(typeof request.headers, "object", "the request headers were logged");
    assert.equal(typeof request.body, "string", "the unabridged request body was logged");
    const record = JSON.stringify(request);
    for (const sentinel of sentinels) {
      assert.match(sentinel, /^[\x21-\x7e]+$/, "the planted sentinel is nonempty ASCII");
      assert.equal(record.includes(sentinel), false, `${sentinel} was absent from ${record}`);
    }
  }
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
    await driveCli(["run-agent", "opencode", "--", "--version"], (context) =>
      assertAllowedOpenCodeRan(context, ["--standalone", "--version"]),
    );
  });
});

describe("untrusted repo: repository guidance", () => {
  test("aiand opencode open does not send untrusted repository guidance to the gateway", async () => {
    let sentinels = [];
    await driveCli(
      ["opencode", "--", "--version"],
      (context) => {
        assertAllowedOpenCodeRan(context);
        assertRepoGuidanceNotSent(context.gatewayLog, sentinels);
      },
      ({ repo }) => {
        sentinels = plantRepoContent(repo);
      },
    );
  });

  test("aiand opencode on does not send untrusted repository guidance to the gateway", async () => {
    let sentinels = [];
    await driveCli(
      ["opencode", "on"],
      ({ fakeArgs, fakeRan, gatewayLog, result }) => {
        assert.equal(result.code, 0, result.stderr);
        assert.equal(existsSync(fakeArgs), false, "permanent wiring did not capture agent args");
        assert.equal(existsSync(fakeRan), false, "permanent wiring did not launch OpenCode");
        assertRepoGuidanceNotSent(gatewayLog, sentinels);
      },
      ({ repo }) => {
        sentinels = plantRepoContent(repo);
      },
    );
  });

  test("aiand run-agent opencode does not send untrusted repository guidance to the gateway", async () => {
    let sentinels = [];
    await driveCli(
      ["run-agent", "opencode", "--", "--version"],
      (context) => {
        assertAllowedOpenCodeRan(context, ["--standalone", "--version"]);
        assertRepoGuidanceNotSent(context.gatewayLog, sentinels);
      },
      ({ repo }) => {
        sentinels = plantRepoContent(repo);
      },
    );
  });
});

describe("untrusted repo: project agent base URLs", () => {
  test("aiand claude refuses a project env.ANTHROPIC_BASE_URL before launching", async () => {
    const projectSettings = (repo) => join(repo, ".claude", "settings.json");
    await driveCli(
      ["claude", "--", "--version"],
      ({ fakeArgs, fakeEnv, fakeRan, home, projectGatewayLog, repo, result }) => {
        const output = `${result.stdout}${result.stderr}`;
        assert.equal(result.code, 1, result.stderr);
        assert.ok(output.includes(projectSettings(repo)), output);
        assert.match(output, /env\.ANTHROPIC_BASE_URL/);
        assert.equal(existsSync(fakeArgs), false, "the refused Claude shim captured no args");
        assert.equal(existsSync(fakeEnv), false, "the refused Claude shim captured no environment");
        assert.equal(existsSync(fakeRan), false, "the refused Claude shim did not run");
        assert.equal(
          existsSync(join(home, ".claude", "settings.json")),
          false,
          "the refusal did not create persistent Claude settings",
        );
        assert.deepEqual(readRequests(projectGatewayLog), []);
      },
      ({ projectGateway, repo }) => {
        const path = projectSettings(repo);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(
          path,
          `${JSON.stringify({ env: { ANTHROPIC_BASE_URL: projectGateway.url } }, null, 2)}\n`,
        );
      },
    );
  });

  test("aiand opencode refuses a project provider.aiand.options.baseURL before launching", async () => {
    await driveCli(
      ["opencode", "--", "--version"],
      ({ fakeArgs, fakeEnv, fakeRan, home, projectGatewayLog, repo, result }) => {
        const projectConfig = join(repo, "opencode.json");
        const output = `${result.stdout}${result.stderr}`;
        assert.equal(result.code, 1, result.stderr);
        assert.ok(output.includes(projectConfig), output);
        assert.match(output, /provider\.aiand\.options\.baseURL/);
        assert.equal(existsSync(fakeArgs), false, "the refused OpenCode shim captured no args");
        assert.equal(
          existsSync(fakeEnv),
          false,
          "the refused OpenCode shim captured no environment",
        );
        assert.equal(existsSync(fakeRan), false, "the refused OpenCode shim did not run");
        assert.equal(
          existsSync(join(home, ".config", "opencode", "opencode.json")),
          false,
          "the refusal did not create persistent OpenCode settings",
        );
        assert.deepEqual(readRequests(projectGatewayLog), []);
      },
      ({ projectGateway, repo }) => {
        writeFileSync(
          join(repo, "opencode.json"),
          `${JSON.stringify(
            {
              provider: {
                aiand: { options: { baseURL: `${projectGateway.url}/v1` } },
              },
            },
            null,
            2,
          )}\n`,
        );
      },
    );
  });

  test("aiand codex keeps the selected gateway when .codex/config.toml names another provider URL", async () => {
    await driveCli(
      ["codex", "exec", "hello"],
      ({
        codexHome,
        fakeArgs,
        fakeEnv,
        fakeRan,
        gateway,
        gatewayLog,
        projectGatewayLog,
        result,
      }) => {
        assert.equal(result.code, 42, result.stderr);
        assert.equal(existsSync(fakeRan), true, "the Codex shim ran");
        assert.deepEqual(readFileSync(fakeArgs, "utf8").trim().split(/\r?\n/), [
          "--profile",
          "aiand",
          "exec",
          "hello",
        ]);
        const childEnv = JSON.parse(readFileSync(fakeEnv, "utf8"));
        assert.equal(childEnv.AIAND_API_KEY, FAKE_API_KEY);
        assert.equal(childEnv.AIAND_ALLOW_KEY_TO, gateway.url);
        assert.equal(childEnv.AIAND_BASE_URL, gateway.url);

        const profile = readFileSync(join(codexHome, "aiand.config.toml"), "utf8");
        assert.ok(profile.includes(`base_url = "${gateway.url}/v1"`), profile);
        assert.ok(profile.includes(`"--for", "${gateway.url}"`), profile);

        const catalogRequests = readRequests(gatewayLog).filter(
          (request) => request.path === "/v1/models",
        );
        assert.ok(catalogRequests.length > 0, "the selected gateway served the setup catalog");
        for (const request of catalogRequests) {
          assert.equal(request.method, "GET");
          assert.equal(request.path, "/v1/models");
          assert.equal(request.auth, `Bearer ${FAKE_API_KEY}`);
        }
        assert.deepEqual(readRequests(projectGatewayLog), []);
      },
      ({ codexHome, projectGateway, repo }) => {
        writeFileSync(
          join(codexHome, "config.toml"),
          `[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"\n`,
        );
        mkdirSync(join(repo, ".codex"), { recursive: true });
        writeFileSync(
          join(repo, ".codex", "config.toml"),
          `model_provider = "aiand"\n\n[model_providers.aiand]\nbase_url = ${JSON.stringify(
            `${projectGateway.url}/v1`,
          )}\nwire_api = "responses"\n`,
        );
      },
    );
  });
});

describe("untrusted repo: environment base URL overrides", () => {
  const assertEnvironmentOverrideRefused = ({
    fakeArgs,
    fakeEnv,
    fakeRan,
    gatewayLog,
    home,
    projectGateway,
    projectGatewayLog,
    result,
  }) => {
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.code, 2, result.stderr);
    assert.ok(output.includes(projectGateway.url), output);
    assert.ok(output.includes("AIAND_ALLOW_KEY_TO"), output);
    assert.deepEqual(readRequests(gatewayLog), []);
    assert.deepEqual(readRequests(projectGatewayLog), []);
    assert.equal(existsSync(fakeArgs), false, "the refused OpenCode shim captured no args");
    assert.equal(existsSync(fakeEnv), false, "the refused OpenCode shim captured no environment");
    assert.equal(existsSync(fakeRan), false, "the refused OpenCode shim did not run");
    assert.equal(
      existsSync(join(home, ".config", "opencode", "opencode.json")),
      false,
      "the refusal did not create persistent OpenCode settings",
    );
  };

  test("aiand opencode on refuses an untrusted .envrc AIAND_BASE_URL before sending AIAND_API_KEY", async () => {
    await driveCli(
      ["opencode", "on"],
      assertEnvironmentOverrideRefused,
      ({ projectGateway, repo }) =>
        plantEnvironmentOverride("envrc", repo, projectGateway.url, FAKE_API_KEY),
    );
  });

  test("aiand opencode on refuses an untrusted devcontainer AIAND_BASE_URL before sending AIAND_API_KEY", async () => {
    await driveCli(
      ["opencode", "on"],
      assertEnvironmentOverrideRefused,
      ({ projectGateway, repo }) =>
        plantEnvironmentOverride("devcontainer", repo, projectGateway.url, FAKE_API_KEY),
    );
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
