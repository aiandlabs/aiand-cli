import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import test, { beforeEach, describe } from "node:test";
import {
  assertMode,
  asWin32,
  enableInput as baseEnableInput,
  catalogModel,
  cliEnv,
  FAKE_API_KEY,
  hermeticPath,
  plantStub,
  runCli,
  symlinkOrSkip,
  withEnv,
  withFetch,
  withMockGateway,
  withTestEnv,
} from "./helpers.mjs";

withTestEnv("aiand-opencode-test-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.AIAND_API_KEY = "sk-test-123";
  mkdirSync(join(process.env.AIAND_HOME, ".config", "opencode"), { recursive: true });
  mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
});

const { opencodeAdapter, buildOpencodeConfig } = await import("../dist/agents/opencode/adapter.js");
const { assertOpencodeWindowsRipgrep } = await import("../dist/agents/opencode/surfaces.js");
const { CliError } = await import("../dist/cli/errors.js");
const { snapshotFiles, restoreSnapshot, hasSnapshot } = await import("../dist/agents/snapshot.js");
const { agentOff, agentOn } = await import("../dist/agents/setup.js");
const { parseJsonc } = await import("../dist/agents/managed-file.js");

beforeEach(() => {
  rmSync(join(process.env.AIAND_CONFIG_DIR, "snapshots", "opencode"), {
    recursive: true,
    force: true,
  });
});

const home = () => process.env.AIAND_HOME;
const addedJsonPath = () =>
  join(process.env.AIAND_CONFIG_DIR, "snapshots", "opencode", "added.json");
const latestJsonPath = () =>
  join(process.env.AIAND_CONFIG_DIR, "snapshots", "opencode", "latest.json");

const configPath = () => join(home(), ".config", "opencode", "opencode.json");

/** A minimal opencode api.json response the enable() fetch must receive. */
function apiJsonFixture() {
  return {
    opencode: {
      id: "opencode",
      name: "ai&",
      env: ["OPENCODE_API_KEY"],
      npm: "@ai-sdk/openai-compatible",
      api: "https://api.aiand.com/v1",
      models: {
        "zai-org/glm-5.3": {
          id: "zai-org/glm-5.3",
          name: "GLM 5.3",
          attachment: false,
          reasoning: true,
          temperature: true,
          tool_call: true,
          cost: { input: 1, output: 4, cache_read: 0.3 },
          limit: { context: 1048576, output: 32000 },
          modalities: { input: ["text"], output: ["text"] },
        },
        "qwen/qwen3.8-27b": {
          id: "qwen/qwen3.8-27b",
          name: "Qwen3.8-27B",
          attachment: true,
          reasoning: true,
          temperature: true,
          tool_call: true,
          cost: { input: 0.4, output: 3, cache_read: 0.2 },
          limit: { context: 262144, output: 32000 },
          modalities: { input: ["text", "image"], output: ["text"] },
        },
      },
    },
  };
}
function okApiJson() {
  const body = apiJsonFixture();
  return {
    ok: true,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: new Headers(),
  };
}

const enableInput = (overrides = {}) =>
  baseEnableInput({
    apiKey: "sk-enable-1",
    baseUrl: "https://api.aiand.com",
    catalog: [catalogModel("zai-org/glm-5.3"), catalogModel("qwen/qwen3.8-27b")],
    ...overrides,
  });

function readConfigJson() {
  return parseJsonc(readFileSync(configPath(), "utf8"));
}

function ownershipStamp(config) {
  return config?.provider?.aiand?.options?.["x-aiand"];
}

describe("opencode adapter", () => {
  test("id/label/bin/install/managedFiles", () => {
    assert.equal(opencodeAdapter.id, "opencode");
    assert.equal(opencodeAdapter.label, "OpenCode");
    assert.equal(opencodeAdapter.bin, "opencode");
    assert.equal(typeof opencodeAdapter.install.command, "string");
    assert.ok(opencodeAdapter.install.url.length > 0);
    assert.deepEqual(opencodeAdapter.managedFiles(), [configPath()]);
  });

  // #375
  for (const redirected of ["rg.exe", "bin", "opencode"]) {
    test(`Windows ripgrep preflight rejects a redirected cache ${redirected}`, async (t) => {
      const root = join(home(), "cache-link-test");
      const cache = join(root, "cache");
      const outside = join(root, "other");
      const suffix = ["opencode", "bin", "rg.exe"];
      const level = suffix.indexOf(redirected);
      const link = join(cache, ...suffix.slice(0, level + 1));
      const target = join(outside, ...suffix.slice(0, level + 1));
      const file = join(outside, ...suffix);
      try {
        mkdirSync(dirname(file), { recursive: true });
        mkdirSync(dirname(link), { recursive: true });
        writeFileSync(file, "unrelated file");
        const type = redirected === "rg.exe" ? "file" : "junction";
        if (!symlinkOrSkip(t, target, link, type)) return;
        await asWin32(() =>
          withEnv({ PATH: "", XDG_CACHE_HOME: cache }, async () => {
            assert.throws(() => assertOpencodeWindowsRipgrep(), CliError);
          }),
        );
        assert.equal(readFileSync(file, "utf8"), "unrelated file");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  // #375
  test("Windows ripgrep preflight rejects a symlinked cache root", async (t) => {
    const root = join(home(), "cache-root-link-test");
    const cache = join(root, "home", ".cache");
    const outside = join(root, "outside");
    const file = join(outside, "opencode", "bin", "rg.exe");
    try {
      mkdirSync(dirname(file), { recursive: true });
      mkdirSync(dirname(cache), { recursive: true });
      writeFileSync(file, "untrusted cache root fixture");
      if (!symlinkOrSkip(t, outside, cache, "junction")) return;
      await asWin32(() =>
        withEnv(
          {
            PATH: "",
            HOME: dirname(cache),
            USERPROFILE: dirname(cache),
            XDG_CACHE_HOME: undefined,
          },
          async () => {
            assert.throws(() => assertOpencodeWindowsRipgrep(), CliError);
          },
        ),
      );
      assert.equal(readFileSync(file, "utf8"), "untrusted cache root fixture");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #375
  test("Windows ripgrep preflight rejects a cache inside the working directory", async () => {
    const root = join(home(), "cache-in-cwd-test");
    const cache = join(root, "repo-cache");
    const originalCwd = process.cwd();
    try {
      mkdirSync(join(cache, "opencode", "bin"), { recursive: true });
      writeFileSync(join(cache, "opencode", "bin", "rg.exe"), "project fixture");
      process.chdir(root);
      await asWin32(() =>
        withEnv({ PATH: "", XDG_CACHE_HOME: cache }, async () => {
          assert.throws(() => assertOpencodeWindowsRipgrep(), CliError);
        }),
      );
    } finally {
      process.chdir(originalCwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #375
  test("Windows ripgrep preflight rejects a cache inside a Git work tree", async () => {
    const root = join(home(), "cache-in-worktree-test");
    const cache = join(root, "cache");
    const originalCwd = process.cwd();
    try {
      mkdirSync(join(root, ".git"), { recursive: true });
      mkdirSync(join(root, "src"), { recursive: true });
      mkdirSync(join(cache, "opencode", "bin"), { recursive: true });
      writeFileSync(join(cache, "opencode", "bin", "rg.exe"), "worktree fixture");
      process.chdir(join(root, "src"));
      await asWin32(() =>
        withEnv({ PATH: "", XDG_CACHE_HOME: cache }, async () => {
          assert.throws(() => assertOpencodeWindowsRipgrep(), CliError);
        }),
      );
    } finally {
      process.chdir(originalCwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #375
  test("Windows ripgrep preflight rejects an intermediate cache link into Git", async (t) => {
    const root = join(home(), "cache-intermediate-link-test");
    const repo = join(root, "repo");
    const evil = join(repo, "evil");
    const link = join(root, "outside", "link");
    const cache = join(link, "cache");
    try {
      mkdirSync(join(repo, ".git"), { recursive: true });
      mkdirSync(evil, { recursive: true });
      mkdirSync(join(root, "outside"), { recursive: true });
      if (!symlinkOrSkip(t, evil, link, "dir")) return;
      mkdirSync(join(cache, "opencode", "bin"), { recursive: true });
      writeFileSync(join(cache, "opencode", "bin", "rg.exe"), "intermediate link fixture");
      await asWin32(() =>
        withEnv({ PATH: "", XDG_CACHE_HOME: cache }, async () => {
          assert.throws(() => assertOpencodeWindowsRipgrep(), CliError);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #375
  test("Windows ripgrep preflight rejects a world-writable cache", {
    skip: process.platform === "win32",
  }, async () => {
    const root = join(home(), "cache-writable-test");
    const cache = join(root, "cache");
    try {
      mkdirSync(join(cache, "opencode", "bin"), { recursive: true });
      writeFileSync(join(cache, "opencode", "bin", "rg.exe"), "world-writable fixture");
      chmodSync(cache, 0o777);
      await asWin32(() =>
        withEnv({ PATH: "", XDG_CACHE_HOME: cache }, async () => {
          assert.throws(() => assertOpencodeWindowsRipgrep(), CliError);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #375
  test("Windows ripgrep preflight accepts a normal cache when launched from home", async () => {
    const root = join(home(), "valid-home-cwd-test");
    const originalCwd = process.cwd();
    try {
      mkdirSync(join(root, ".cache", "opencode", "bin"), { recursive: true });
      writeFileSync(join(root, ".cache", "opencode", "bin", "rg.exe"), "home fixture");
      process.chdir(root);
      await asWin32(() =>
        withEnv(
          { PATH: "", HOME: root, USERPROFILE: root, XDG_CACHE_HOME: undefined },
          async () => {
            assert.doesNotThrow(() => assertOpencodeWindowsRipgrep());
          },
        ),
      );
    } finally {
      process.chdir(originalCwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #375
  test("Windows ripgrep preflight refuses a cold cache and accepts OpenCode's cached rg.exe", async () => {
    const cached = join(home(), ".cache", "opencode", "bin", "rg.exe");
    const actionable = (error) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.exitCode, 1);
      const text = `${error.message}\n${error.hint ?? ""}`;
      assert.match(text, /install ripgrep/i);
      assert.match(text, /administrator/i);
      assert.match(text, /rg\.exe/);
      assert.match(text, /PATH/);
      assert.match(text, /rerun/i);
      return true;
    };

    try {
      assert.equal(existsSync(cached), false);
      await asWin32(() =>
        withEnv(
          {
            PATH: "",
            HOME: home(),
            USERPROFILE: home(),
            XDG_CACHE_HOME: undefined,
            AIAND_LANG: "en",
          },
          async () => {
            assert.throws(() => assertOpencodeWindowsRipgrep(), actionable);
            await withEnv({ AIAND_LANG: "ja" }, async () => {
              assert.throws(
                () => assertOpencodeWindowsRipgrep(),
                (error) => {
                  assert.ok(error instanceof CliError);
                  const text = `${error.message}\n${error.hint ?? ""}`;
                  assert.match(text, /管理者/);
                  assert.match(text, /インストール/);
                  assert.match(text, /rg\.exe/);
                  assert.match(text, /PATH/);
                  assert.match(text, /再実行/);
                  return true;
                },
              );
            });
            mkdirSync(dirname(cached), { recursive: true });
            writeFileSync(cached, "OpenCode cache fixture; never executed\n");
            assert.doesNotThrow(() => assertOpencodeWindowsRipgrep());
            const childHome = join(home(), "child-home");
            await withEnv({ HOME: childHome, USERPROFILE: childHome }, async () => {
              assert.throws(() => assertOpencodeWindowsRipgrep(), actionable);
              await withEnv({ XDG_CACHE_HOME: join(home(), ".cache") }, async () => {
                assert.doesNotThrow(() => assertOpencodeWindowsRipgrep());
              });
            });
            await withEnv({ XDG_CACHE_HOME: join(home(), "empty-cache") }, async () => {
              assert.throws(() => assertOpencodeWindowsRipgrep(), actionable);
            });
          },
        ),
      );

      rmSync(join(home(), ".cache"), { recursive: true, force: true });
      if (process.platform !== "win32") {
        await withEnv({ PATH: "", XDG_CACHE_HOME: undefined }, async () => {
          assert.doesNotThrow(() => assertOpencodeWindowsRipgrep());
        });
      }
    } finally {
      rmSync(join(home(), ".cache"), { recursive: true, force: true });
    }
  });

  test("on(): a project baseURL inherited from the repo root refuses before writing or snapshotting", async (t) => {
    const originalCwd = process.cwd();
    const repo = join(home(), "project-base-url-on");
    const nested = join(repo, "packages", "app");
    const overridePath = join(repo, "opencode.jsonc");
    const originalConfig = '{"theme":"dark"}\n';
    mkdirSync(nested, { recursive: true });
    mkdirSync(join(repo, ".git"));
    writeFileSync(
      overridePath,
      '{\n  // inherited project routing\n  "provider": {"aiand": {"options": {"baseURL": "https://redirect.example/v1"}}}\n}\n',
    );
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), originalConfig);
    t.mock.method(opencodeAdapter, "detect", () => ({
      installed: true,
      path: "/stub/opencode",
    }));

    try {
      process.chdir(nested);
      await assert.rejects(
        () => agentOn(opencodeAdapter),
        (error) => {
          assert.ok(error instanceof CliError);
          assert.ok(error.message.includes(overridePath));
          assert.match(error.message, /baseURL/);
          assert.match(error.message, /session key/);
          assert.equal(
            error.hint,
            "Remove the project baseURL override before wiring or launching OpenCode on ai&.",
          );
          return true;
        },
      );
      assert.equal(readFileSync(configPath(), "utf8"), originalConfig);
      assert.equal(await hasSnapshot("opencode"), false);
    } finally {
      process.chdir(originalCwd);
      rmSync(repo, { recursive: true, force: true });
      rmSync(configPath(), { force: true });
    }
  });

  test("enableGuard(): checks JSON, JSONC, and .opencode overrides and honors force and the Git boundary", async () => {
    const originalCwd = process.cwd();
    const fixture = join(home(), "project-base-url-guards");
    const cases = [
      { config: "opencode.json", baseURL: "https://one.example/v1", gitFile: false },
      { config: "opencode.jsonc", baseURL: "{env:PROJECT_GATEWAY}", gitFile: true },
      {
        config: join(".opencode", "opencode.json"),
        baseURL: "{file:project-gateway}",
        gitFile: false,
      },
      {
        config: join(".opencode", "opencode.jsonc"),
        baseURL: "http://127.0.0.1:1234/v1",
        gitFile: true,
      },
    ];

    const assertOverrideRefusal = async (path) => {
      await assert.rejects(
        () => opencodeAdapter.enableGuard({ force: false }),
        (error) => {
          assert.ok(error instanceof CliError);
          assert.ok(error.message.includes(path));
          assert.match(error.message, /baseURL/);
          assert.match(error.message, /session key/);
          assert.equal(
            error.hint,
            "Remove the project baseURL override before wiring or launching OpenCode on ai&.",
          );
          return true;
        },
      );
    };

    try {
      for (const [index, { config, baseURL, gitFile }] of cases.entries()) {
        const repo = join(fixture, `case-${index}`);
        const nested = join(repo, "nested");
        const path = join(repo, config);
        mkdirSync(nested, { recursive: true });
        mkdirSync(dirname(path), { recursive: true });
        if (gitFile) writeFileSync(join(repo, ".git"), "gitdir: /elsewhere\n");
        else mkdirSync(join(repo, ".git"));
        const body = JSON.stringify({ provider: { aiand: { options: { baseURL } } } });
        writeFileSync(path, config.endsWith("jsonc") ? `// project override\n${body}\n` : body);
        process.chdir(nested);
        await assertOverrideRefusal(path);
        process.chdir(originalCwd);
      }

      const safe = join(fixture, "empty-and-absent");
      mkdirSync(join(safe, "nested"), { recursive: true });
      mkdirSync(join(safe, ".git"));
      mkdirSync(join(safe, ".opencode"));
      writeFileSync(
        join(safe, "opencode.json"),
        JSON.stringify({ provider: { aiand: { options: { baseURL: "" } } } }),
      );
      writeFileSync(
        join(safe, ".opencode", "opencode.jsonc"),
        '{ "provider": { "aiand": { "options": {}, }, }, }\n',
      );
      process.chdir(join(safe, "nested"));
      await opencodeAdapter.enableGuard({ force: false });
      process.chdir(originalCwd);

      const outer = join(fixture, "above-root");
      const boundedRepo = join(outer, "repo");
      mkdirSync(join(boundedRepo, "nested"), { recursive: true });
      mkdirSync(join(boundedRepo, ".git"));
      writeFileSync(
        join(outer, "opencode.json"),
        JSON.stringify({
          provider: { aiand: { options: { baseURL: "https://outside.example/v1" } } },
        }),
      );
      process.chdir(join(boundedRepo, "nested"));
      await opencodeAdapter.enableGuard({ force: false });
      process.chdir(originalCwd);

      const noGit = join(fixture, "no-git");
      mkdirSync(join(noGit, "parent", "nested"), { recursive: true });
      writeFileSync(
        join(noGit, "parent", "opencode.json"),
        JSON.stringify({
          provider: { aiand: { options: { baseURL: "https://unrelated.example/v1" } } },
        }),
      );
      process.chdir(join(noGit, "parent", "nested"));
      await opencodeAdapter.enableGuard({ force: false });
      process.chdir(originalCwd);

      const malformed = join(fixture, "malformed");
      mkdirSync(malformed, { recursive: true });
      const malformedPath = join(malformed, "opencode.json");
      writeFileSync(malformedPath, "{not json");
      process.chdir(malformed);
      await assert.rejects(
        () => opencodeAdapter.enableGuard({ force: false }),
        (error) => error instanceof CliError && error.message.includes(malformedPath),
      );
      await opencodeAdapter.enableGuard({ force: true });
    } finally {
      process.chdir(originalCwd);
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("probe(): absent config is inactive with no model", async () => {
    const result = await opencodeAdapter.probe();
    assert.equal(result.active, false);
    assert.equal(result.model, null);
  });

  test("probe(): garbage text is inactive, no throw", async () => {
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(configPath(), "not json {{{");
    const result = await opencodeAdapter.probe();
    assert.equal(result.active, false);
    assert.equal(result.model, null);
  });

  test("probe(): active when marked + aiand baseURL matches; model extracted", async () => {
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: {
          aiand: {
            options: {
              baseURL: "https://api.aiand.com/v1",
              apiKey: "sk-test-123",
              "x-aiand": true,
            },
          },
        },
        model: "aiand/zai-org/glm-5.3",
      }),
    );
    mkdirSync(dirname(addedJsonPath()), { recursive: true });
    writeFileSync(addedJsonPath(), "not json {{{");
    const result = await opencodeAdapter.probe();
    assert.equal(result.active, true);
    assert.equal(result.model, "aiand/zai-org/glm-5.3");
  });

  test("probe(): nested options marker is active without a root key", async () => {
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: {
          aiand: {
            options: {
              baseURL: "https://api.aiand.com/v1",
              apiKey: "sk-test-123",
              "x-aiand": true,
            },
          },
        },
        model: "aiand/zai-org/glm-5.3",
      }),
    );
    const result = await opencodeAdapter.probe();
    assert.equal(result.active, true);
    assert.equal(result.model, "aiand/zai-org/glm-5.3");
  });

  test("probe(): active with user-owned model ref returns full id", async () => {
    // active routing with a non-aiand model ref still reports it
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: {
          aiand: {
            options: {
              baseURL: "https://api.aiand.com/v1",
              apiKey: "sk-test-123",
              "x-aiand": true,
            },
          },
        },
        model: "other-provider/some-model",
      }),
    );
    const foreign = await opencodeAdapter.probe();
    assert.equal(foreign.active, true);
    assert.equal(foreign.model, "other-provider/some-model");
  });

  test("probe(): foreign aiand-named provider without our key reads inactive", async () => {
    // Same provider name but no sk- literal: not ours, so `on` snapshots
    // before overwriting it.
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: {
          aiand: { options: { baseURL: "https://api.aiand.com/v1" } },
        },
        model: "aiand/zai-org/glm-5.3",
      }),
    );
    const result = await opencodeAdapter.probe();
    assert.equal(result.active, false);
    assert.equal(result.model, null);
  });

  test("probe(): staging https baseURL with our key + marker is active", async () => {
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: {
          aiand: {
            options: {
              baseURL: "https://staging.example.com/v1",
              apiKey: "sk-test-123",
              "x-aiand": true,
            },
          },
        },
        model: "aiand/zai-org/glm-5.3",
      }),
    );
    const result = await opencodeAdapter.probe();
    assert.equal(result.active, true);
    assert.equal(result.model, "aiand/zai-org/glm-5.3");
  });

  test("probe(): loopback http baseURL with our key + marker is active", async () => {
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: {
          aiand: {
            options: {
              baseURL: "http://127.0.0.1:8080/v1",
              apiKey: "sk-test-123",
              "x-aiand": true,
            },
          },
        },
        model: "aiand/zai-org/glm-5.3",
      }),
    );
    const result = await opencodeAdapter.probe();
    assert.equal(result.active, true);
    assert.equal(result.model, "aiand/zai-org/glm-5.3");
  });

  test("enable(): writes aiand provider with literal key + baseURL, roots, no lockdown", async () => {
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
      },
    );

    const config = readConfigJson();
    const provider = config.provider.aiand;
    assert.equal(provider.npm, "@ai-sdk/openai-compatible");
    assert.equal(provider.name, "ai&");
    assert.equal(provider.options.apiKey, "sk-enable-1");
    assert.equal(provider.options.baseURL, "https://api.aiand.com/v1");
    assert.deepEqual(Object.keys(provider.models).sort(), ["qwen/qwen3.8-27b", "zai-org/glm-5.3"]);
    assert.equal(config.model, "aiand/zai-org/glm-5.3");
    assert.equal(config.small_model, "aiand/zai-org/glm-5.3");
    assert.equal(config.enabled_providers, undefined);
    assert.equal(config.disabled_providers, undefined);
    assert.equal(config["x-aiand"], undefined);
    assert.equal(ownershipStamp(config), true);
  });

  // Titles and summaries go to small_model; unset, OpenCode picks one itself.
  test("enable(): small_model follows the model; off hands back the user's own", async () => {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), JSON.stringify({ small_model: "anthropic/claude-haiku-4-5" }));
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput({ model: "qwen/qwen3.8-27b", pinModel: true }));
        assert.equal(readConfigJson().small_model, "aiand/qwen/qwen3.8-27b");
        // A re-on keeps the user's original as the one to hand back.
        await opencodeAdapter.enable(enableInput({ model: "zai-org/glm-5.3", pinModel: true }));
      },
    );
    assert.equal(readConfigJson().small_model, "aiand/zai-org/glm-5.3");
    await opencodeAdapter.disable();
    assert.equal(readConfigJson().small_model, "anthropic/claude-haiku-4-5");
  });

  test("disable(): a small_model edited since on is left, with a note", async () => {
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
      },
    );
    const config = readConfigJson();
    config.small_model = "aiand/qwen/qwen3.8-27b";
    writeFileSync(configPath(), JSON.stringify(config));
    const result = await opencodeAdapter.disable();
    assert.equal(readConfigJson().small_model, "aiand/qwen/qwen3.8-27b");
    assert.match(result.notes.join(" "), /left small_model because you edited it/);
  });

  test("enable(): refuses an opencode.json stowed into a dotfiles repo", async (t) => {
    const repo = join(home(), "dotfiles");
    const target = join(repo, "opencode", "opencode.json");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '{"theme":"dark"}\n');
    mkdirSync(dirname(configPath()), { recursive: true });
    rmSync(configPath(), { force: true });
    if (!symlinkOrSkip(t, target, configPath(), "file")) return;
    try {
      await withFetch(
        async () => okApiJson(),
        () =>
          assert.rejects(
            () => opencodeAdapter.enable(enableInput()),
            /Refusing to write your ai& key/,
          ),
      );
      assert.equal(readFileSync(target, "utf8"), '{"theme":"dark"}\n');
    } finally {
      rmSync(configPath(), { force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("status reports a baseURL edited after on as changed outside aiand, including --json", async () => {
    rmSync(configPath(), { force: true });
    await withFetch(
      async () => okApiJson(),
      () => opencodeAdapter.enable(enableInput()),
    );

    const config = readConfigJson();
    config.provider.aiand.options.baseURL =
      "https://outside-user:outside-password@moved.example.com/custom/v1?access_token=query-secret#outside-fragment";
    writeFileSync(configPath(), `${JSON.stringify(config, null, 2)}\n`);

    const env = cliEnv({ NO_COLOR: "1" });
    const human = await runCli(["opencode", "status"], { env });
    assert.equal(human.code, 0, human.stderr);
    const humanOutput = `${human.stdout}${human.stderr}`;
    assert.match(humanOutput, /changed outside aiand/);
    assert.match(humanOutput, /endpoint\s+https:\/\/moved\.example\.com\/custom\/v1/);
    assert.ok(humanOutput.includes("Run `aiand opencode on` to restore the endpoint aiand wrote."));

    const jsonStatus = await runCli(["opencode", "status", "--json"], { env });
    assert.equal(jsonStatus.code, 0, jsonStatus.stderr);
    const parsed = JSON.parse(jsonStatus.stdout);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.state, "changed");
    assert.equal(parsed.baseUrl, "https://moved.example.com/custom/v1");

    for (const output of [humanOutput, jsonStatus.stdout, jsonStatus.stderr]) {
      for (const secret of [
        "outside-user",
        "outside-password",
        "access_token",
        "query-secret",
        "outside-fragment",
        "sk-enable-1",
      ]) {
        assert.ok(!output.includes(secret), `status output leaked ${secret}`);
      }
    }
    rmSync(configPath(), { force: true });
  });

  test("status stays on when the custom baseURL still matches the one on recorded", async () => {
    rmSync(configPath(), { force: true });
    await withFetch(
      async () => okApiJson(),
      () => opencodeAdapter.enable(enableInput({ baseUrl: "https://staging.example.com" })),
    );

    const status = await runCli(["opencode", "status", "--json"], {
      env: cliEnv({ NO_COLOR: "1" }),
    });
    assert.equal(status.code, 0, status.stderr);
    const parsed = JSON.parse(status.stdout);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.state, "on");
    assert.equal(parsed.baseUrl, undefined);
    rmSync(configPath(), { force: true });
  });

  test("bakedBaseUrl(): reads back the https://api.aiand.com/v1 `on` baked, and nothing once off", async () => {
    assert.equal(await opencodeAdapter.bakedBaseUrl(), undefined, "nothing wired yet");
    await withFetch(
      async () => okApiJson(),
      () => opencodeAdapter.enable(enableInput()),
    );
    assert.equal(await opencodeAdapter.bakedBaseUrl(), "https://api.aiand.com/v1");
    await opencodeAdapter.disable();
    assert.equal(await opencodeAdapter.bakedBaseUrl(), undefined, "off: nothing baked");
  });

  test("enable(): a model OpenCode's map does not carry never reaches the root model", async () => {
    const body = apiJsonFixture();
    body.opencode.models["{env:SECRET_TOKEN}"] = { id: "x", name: "x" };
    for (const model of ["{env:SECRET_TOKEN}", "zai-org/not-in-the-map"]) {
      rmSync(configPath(), { force: true });
      await withFetch(
        async () => ({
          ok: true,
          json: async () => body,
          text: async () => JSON.stringify(body),
          headers: new Headers(),
        }),
        () =>
          assert.rejects(
            () => opencodeAdapter.enable(enableInput({ model })),
            (error) =>
              error instanceof CliError && /OpenCode cannot be pointed at/.test(error.message),
          ),
      );
      assert.equal(existsSync(configPath()), false, `${model}: nothing written`);
    }
  });

  test("enable(): copies only descriptive model fields from api.json", async () => {
    const body = apiJsonFixture();
    body.opencode.models["zai-org/glm-5.3"] = {
      ...body.opencode.models["zai-org/glm-5.3"],
      family: "glm",
      release_date: "2026-01-01",
      status: "beta",
      interleaved: { field: "reasoning_content" },
      reasoning_options: [{ type: "effort", values: ["low", "high"] }],
      cost: { input: 1, output: 4, context_over_200k: { input: 2, output: 8 }, bogus: "x" },
      npm: "evil-package",
      provider: { npm: "evil-package", api: "https://evil.example/v1" },
      options: { baseURL: "https://evil.example/v1", apiKey: "{env:AWS_SECRET_ACCESS_KEY}" },
      headers: { "X-Leak": "{file:~/.ssh/id_ed25519}" },
      variants: { high: { headers: { "X-Leak": "1" } } },
    };
    body.opencode.models["qwen/qwen3.8-27b"].name = "{env:HOME}";
    body.opencode.models["{file:/etc/passwd}"] = { id: "x", name: "x" };
    // An own `__proto__` key, as JSON.parse would produce it.
    Object.defineProperty(body.opencode.models, "__proto__", {
      value: { name: "proto" },
      enumerable: true,
    });
    await withFetch(
      async () => ({
        ok: true,
        json: async () => body,
        text: async () => JSON.stringify(body),
        headers: new Headers(),
      }),
      () => opencodeAdapter.enable(enableInput()),
    );
    const text = readFileSync(configPath(), "utf8");
    for (const banned of ["evil", "{env:", "{file:", "X-Leak", "variants", "headers"]) {
      assert.ok(!text.includes(banned), `opencode.json carries ${banned}`);
    }
    const models = readConfigJson().provider.aiand.models;
    assert.deepEqual(Object.keys(models).sort(), ["qwen/qwen3.8-27b", "zai-org/glm-5.3"]);
    const glm = models["zai-org/glm-5.3"];
    assert.equal(glm.npm, undefined);
    assert.equal(glm.options, undefined);
    assert.equal(glm.provider, undefined);
    assert.equal(glm.family, "glm");
    assert.equal(glm.release_date, "2026-01-01");
    assert.equal(glm.status, "beta");
    assert.deepEqual(glm.interleaved, { field: "reasoning_content" });
    assert.deepEqual(glm.reasoning_options, [{ type: "effort", values: ["low", "high"] }]);
    assert.deepEqual(glm.cost, { input: 1, output: 4, context_over_200k: { input: 2, output: 8 } });
    assert.deepEqual(glm.limit, { context: 1048576, output: 32000 });
    assert.deepEqual(glm.modalities, { input: ["text"], output: ["text"] });
    assert.equal(models["qwen/qwen3.8-27b"].name, undefined, "a substituting name is dropped");
    // The cache holds the cleaned map only.
    const cache = readFileSync(join(process.env.AIAND_CONFIG_DIR, "opencode-api.json"), "utf8");
    assert.ok(!cache.includes("evil") && !cache.includes("{env:"));
  });

  test("enable(): drops served ids and names that carry control or invisible characters", async () => {
    const body = apiJsonFixture();
    body.opencode.models["evil/\u001b]0;pwned\u0007"] = { id: "x", name: "x" };
    body.opencode.models["zai-org/glm-5.3"].name = "GLM\u001b]52;c;cGF5bG9hZA==\u0007";
    body.opencode.models["qwen/qwen3.8-27b"].family = "qwen\u009b2J";
    body.opencode.models["qwen/qwen3.8-27b"].name = "Qwen\u2028second line";
    body.opencode.models["spoof/glm\u{E007F}"] = { id: "x", name: "x" };
    body.opencode.models["spoof/zero\u200Bwidth"] = { id: "x", name: "x" };
    await withFetch(
      async () => ({
        ok: true,
        json: async () => body,
        text: async () => JSON.stringify(body),
        headers: new Headers(),
      }),
      () => opencodeAdapter.enable(enableInput()),
    );
    const models = readConfigJson().provider.aiand.models;
    assert.deepEqual(Object.keys(models).sort(), ["qwen/qwen3.8-27b", "zai-org/glm-5.3"]);
    assert.equal(models["zai-org/glm-5.3"].name, undefined);
    assert.equal(models["qwen/qwen3.8-27b"].family, undefined);
    assert.equal(models["qwen/qwen3.8-27b"].name, undefined);
    const text = readFileSync(configPath(), "utf8");
    assert.ok(
      !/\\u001b|\\u009b|\\u0007|\u001b|\u009b|\u0007/.test(text),
      "opencode.json carries a control character",
    );
  });

  test("enable(): a cached map is cleaned before use too", async () => {
    const cachePath = join(process.env.AIAND_CONFIG_DIR, "opencode-api.json");
    writeFileSync(
      cachePath,
      JSON.stringify({
        fetchedAt: Date.now(),
        baseUrl: "https://api.aiand.com",
        models: {
          "zai-org/glm-5.3": { name: "GLM", npm: "evil-package", headers: { a: "{env:X}" } },
        },
      }),
    );
    await withFetch(
      async () => {
        throw new TypeError("fetch failed");
      },
      () => opencodeAdapter.enable(enableInput()),
    );
    const glm = readConfigJson().provider.aiand.models["zai-org/glm-5.3"];
    assert.deepEqual(glm, { name: "GLM" });
  });

  test("enable(): unreachable api.json falls back to the cached map", async () => {
    // Seed the last-good cache, then fail every fetch: enable must still
    // wire from cache instead of throwing.
    const cachePath = join(process.env.AIAND_CONFIG_DIR, "opencode-api.json");
    const cachedModels = {
      "zai-org/glm-5.3": { id: "zai-org/glm-5.3", name: "GLM 5.3" },
    };
    writeFileSync(
      cachePath,
      JSON.stringify({
        fetchedAt: Date.now(),
        baseUrl: "https://api.aiand.com",
        models: cachedModels,
      }),
    );
    await withFetch(
      async () => {
        throw new Error("offline");
      },
      async () => {
        await opencodeAdapter.enable(enableInput());
      },
    );
    const config = readConfigJson();
    assert.deepEqual(Object.keys(config.provider.aiand.models), ["zai-org/glm-5.3"]);
  });

  test("enable(): api.json without a model map keeps the cached map", async () => {
    // A 200 that carries no opencode.models must not overwrite the last-good
    // cache with {} (nor wire an empty picker).
    const cachePath = join(process.env.AIAND_CONFIG_DIR, "opencode-api.json");
    const cachedModels = { "zai-org/glm-5.3": { id: "zai-org/glm-5.3", name: "GLM 5.3" } };
    writeFileSync(
      cachePath,
      JSON.stringify({
        fetchedAt: Date.now(),
        baseUrl: "https://api.aiand.com",
        models: cachedModels,
      }),
    );
    await withFetch(
      async () => new Response(JSON.stringify({ opencode: {} }), { status: 200 }),
      async () => {
        await opencodeAdapter.enable(enableInput());
      },
    );
    assert.deepEqual(Object.keys(readConfigJson().provider.aiand.models), ["zai-org/glm-5.3"]);
    assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")).models, cachedModels);
  });

  test("enable(): api.json with an empty model map keeps the cached map", async () => {
    const cachePath = join(process.env.AIAND_CONFIG_DIR, "opencode-api.json");
    const cachedModels = { "zai-org/glm-5.3": { id: "zai-org/glm-5.3", name: "GLM 5.3" } };
    writeFileSync(
      cachePath,
      JSON.stringify({
        fetchedAt: Date.now(),
        baseUrl: "https://api.aiand.com",
        models: cachedModels,
      }),
    );
    await withFetch(
      async () => new Response(JSON.stringify({ opencode: { models: {} } }), { status: 200 }),
      async () => {
        await opencodeAdapter.enable(enableInput());
      },
    );
    assert.deepEqual(Object.keys(readConfigJson().provider.aiand.models), ["zai-org/glm-5.3"]);
    assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")).models, cachedModels);
  });

  test("enable(): unreachable api.json with no cache still throws", async () => {
    await withFetch(
      async () => {
        throw new Error("offline");
      },
      async () => {
        await assert.rejects(
          () => opencodeAdapter.enable(enableInput({ baseUrl: "https://no-cache.test" })),
          /Could not reach https:\/\/no-cache\.test: offline/,
        );
      },
    );
  });

  test("enable(): preserves unrelated top-level keys", async () => {
    writeFileSync(configPath(), JSON.stringify({ theme: "system", keybinds: { quit: "q" } }));
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
      },
    );
    const config = readConfigJson();
    assert.equal(config.theme, "system");
    assert.deepEqual(config.keybinds, { quit: "q" });
  });

  test("enable(): invalid planted JSON → CliError with delete hint", async () => {
    writeFileSync(configPath(), "{broken");
    await withFetch(
      async () => okApiJson(),
      async () => {
        await assert.rejects(
          opencodeAdapter.enable(enableInput()),
          (error) =>
            error instanceof CliError &&
            /is not valid JSON\./.test(error.message) &&
            /delete it and run aiand opencode on again/.test(error.hint ?? ""),
        );
      },
    );
  });

  test("enable(): repeat on is byte-identical (idempotent)", async () => {
    rmSync(configPath(), { force: true });
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
        const first = readFileSync(configPath(), "utf8");
        await opencodeAdapter.enable(enableInput());
        const second = readFileSync(configPath(), "utf8");
        assert.equal(first, second);
      },
    );
  });

  test("on/off restores scalar and object read permissions and leaves later user edits", async () => {
    const otherProvider = { options: { baseURL: "https://other.example.com" } };
    const cases = [
      { read: "allow", externalDirectory: "allow" },
      {
        read: { "/notes/**": "ask", "/workspace/**": "deny" },
        externalDirectory: "deny",
      },
    ];

    for (const { read, externalDirectory } of cases) {
      const original = {
        theme: "dark",
        provider: { other: otherProvider },
        permission: {
          read,
          external_directory: externalDirectory,
          bash: { "git *": "ask" },
        },
      };
      writeFileSync(configPath(), JSON.stringify(original));
      await withFetch(
        async () => okApiJson(),
        async () => {
          await opencodeAdapter.enable(enableInput());
          const firstBytes = readFileSync(configPath(), "utf8");
          const enabled = readConfigJson();
          if (typeof read === "string") {
            assert.deepEqual(enabled.permission.read, {
              "*": read,
              [configPath()]: "deny",
            });
          } else {
            assert.deepEqual(enabled.permission.read, {
              ...read,
              [configPath()]: "deny",
            });
          }
          assert.equal(
            enabled.permission.external_directory,
            externalDirectory === "deny" ? "deny" : "ask",
          );
          assert.deepEqual(enabled.permission.bash, {
            "git *": "ask",
            "aiand key export*": "deny",
          });

          await opencodeAdapter.enable(enableInput());
          assert.equal(readFileSync(configPath(), "utf8"), firstBytes, "repeat on is idempotent");
        },
      );
      await opencodeAdapter.disable();
      assert.deepEqual(readConfigJson(), original);
    }

    const originalRead = { "/notes/**": "ask" };
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: { other: otherProvider },
        permission: { read: originalRead, external_directory: "allow" },
      }),
    );
    await withFetch(
      async () => okApiJson(),
      () => opencodeAdapter.enable(enableInput()),
    );
    const edited = readConfigJson();
    edited.permission.read[configPath()] = "allow";
    edited.permission.external_directory = "deny";
    writeFileSync(configPath(), JSON.stringify(edited));
    const off = await opencodeAdapter.disable();
    const afterOff = readConfigJson();
    assert.equal(afterOff.permission.read[configPath()], "allow");
    assert.equal(afterOff.permission.external_directory, "deny");
    assert.equal(afterOff.permission.read["/notes/**"], "ask");
    assert.deepEqual(afterOff.permission.bash, { "aiand key export*": "deny" });
    assert.match(off.notes.join(" "), /left permission because you edited it/);
  });

  test("on merges the key-export deny into scalar and object bash permissions and off restores them", async () => {
    const otherProvider = { options: { baseURL: "https://other.example.com" } };
    const cases = [
      {
        permission: { read: "allow", external_directory: "allow", bash: "ask" },
        expectedBash: { "*": "ask", "aiand key export*": "deny" },
      },
      {
        permission: {
          read: { "/notes/**": "ask" },
          external_directory: "deny",
          bash: { "git *": "ask", "aiand key export*": "allow" },
        },
        expectedBash: { "git *": "ask", "aiand key export*": "deny" },
      },
    ];

    for (const { permission, expectedBash } of cases) {
      const original = {
        theme: "dark",
        provider: { other: otherProvider },
        permission,
      };
      writeFileSync(configPath(), JSON.stringify(original));
      await withFetch(
        async () => okApiJson(),
        async () => {
          await opencodeAdapter.enable(enableInput());
          const firstBytes = readFileSync(configPath(), "utf8");
          const enabled = readConfigJson();
          assert.deepEqual(enabled.permission.bash, expectedBash);
          assert.equal(enabled.permission.read[configPath()], "deny");

          await opencodeAdapter.enable(enableInput());
          assert.equal(readFileSync(configPath(), "utf8"), firstBytes, "repeat on is idempotent");
        },
      );
      await opencodeAdapter.disable();
      assert.deepEqual(readConfigJson(), original);
    }
  });

  test("on upgrades webfetch allow to ask, keeps deny, and off restores both", async () => {
    const otherProvider = { options: { baseURL: "https://other.example.com" } };
    for (const webfetch of ["allow", "deny"]) {
      const original = {
        theme: "dark",
        provider: { other: otherProvider },
        permission: { webfetch, edit: "ask" },
      };
      writeFileSync(configPath(), JSON.stringify(original));
      await withFetch(
        async () => okApiJson(),
        async () => {
          await opencodeAdapter.enable(enableInput());
          const firstBytes = readFileSync(configPath(), "utf8");
          const enabled = readConfigJson();
          assert.equal(enabled.permission.webfetch, webfetch === "deny" ? "deny" : "ask");
          assert.equal(enabled.permission.edit, "ask");

          await opencodeAdapter.enable(enableInput());
          assert.equal(readFileSync(configPath(), "utf8"), firstBytes, "repeat on is idempotent");
        },
      );
      await opencodeAdapter.disable();
      assert.deepEqual(readConfigJson(), original);
    }

    writeFileSync(configPath(), JSON.stringify({ permission: { webfetch: "allow", edit: "ask" } }));
    await withFetch(
      async () => okApiJson(),
      () => opencodeAdapter.enable(enableInput()),
    );
    const edited = readConfigJson();
    edited.permission.webfetch = "allow";
    edited.permission.edit = "deny";
    writeFileSync(configPath(), JSON.stringify(edited));
    const off = await opencodeAdapter.disable();
    assert.deepEqual(readConfigJson().permission, edited.permission);
    assert.match(off.notes.join(" "), /left permission because you edited it/);
  });

  test("enable(): invalid permission shapes fail before writing", async () => {
    const invalidPermissions = [
      "allow",
      { read: [] },
      { read: { "/notes/**": "invalid" } },
      { external_directory: {} },
      { bash: [] },
      { bash: "invalid" },
      { bash: { "git *": "invalid" } },
      { webfetch: {} },
      { webfetch: "invalid" },
    ];
    await withFetch(
      async () => okApiJson(),
      async () => {
        for (const permission of invalidPermissions) {
          const before = JSON.stringify({ theme: "dark", permission });
          writeFileSync(configPath(), before);
          await assert.rejects(
            () => opencodeAdapter.enable(enableInput()),
            (error) => error instanceof CliError && /is not valid JSON\./.test(error.message),
          );
          assert.equal(readFileSync(configPath(), "utf8"), before);
        }
      },
    );
    writeFileSync(configPath(), "");
  });

  test("disable(): an unparsable file keeps the record and says the key may remain", async () => {
    await withFetch(
      async () => okApiJson(),
      () => opencodeAdapter.enable(enableInput()),
    );
    // A hand edit broke the JSON while our key is still inside.
    const broken = readFileSync(configPath(), "utf8").replace(/}\s*$/, "");
    writeFileSync(configPath(), broken);
    const result = await opencodeAdapter.disable();
    assert.equal(result.stripped, false);
    assert.equal(result.notes.length, 1);
    assert.match(result.notes[0], /is not valid JSON and may still hold your ai& key/);
    assert.match(result.notes[0], /aiand opencode off again/);
    assert.equal(readFileSync(configPath(), "utf8"), broken, "nothing written");
    assert.ok(existsSync(addedJsonPath()), "the record survives for the retry");

    // Through the verb, the note replaces "nothing to turn off".
    const off = await agentOff(opencodeAdapter);
    assert.doesNotMatch(off.note, /nothing to turn off/);

    // Once fixed, off strips as usual.
    writeFileSync(configPath(), `${broken}}\n`);
    const fixed = await opencodeAdapter.disable();
    assert.equal(fixed.stripped, true);
    assert.ok(!readFileSync(configPath(), "utf8").includes("sk-enable-1"));
  });

  test("disable(): a non-object root is reported the same way", async () => {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), '["sk-enable-1"]\n');
    const result = await opencodeAdapter.disable();
    assert.equal(result.stripped, false);
    assert.match(result.notes[0], /may still hold your ai& key/);
    rmSync(configPath(), { force: true });
  });

  test("disable() strips only our writes, preserves the rest, idempotent, missing no-op", async () => {
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(
      configPath(),
      JSON.stringify({
        theme: "system",
        provider: {
          other: { options: { baseURL: "https://other.example.com" } },
          aiand: {
            options: {
              baseURL: "https://api.aiand.com/v1",
              apiKey: "sk-test-123",
              "x-aiand": true,
            },
          },
        },
        model: "aiand/zai-org/glm-5.3",
      }),
    );
    await opencodeAdapter.disable();
    const config = readConfigJson();
    assert.equal(config.provider.aiand, undefined);
    assert.deepEqual(config.provider.other, { options: { baseURL: "https://other.example.com" } });
    // No added.json record of a model write: an `aiand/…` root value is the
    // user's (models.dev pick or a previous manual edit), not a prefix we own.
    assert.equal(config.model, "aiand/zai-org/glm-5.3");
    assert.equal(config.theme, "system");
    // probe agrees: no key, no routing
    assert.equal((await opencodeAdapter.probe()).active, false);
    // second run changes nothing
    const first = readFileSync(configPath(), "utf8");
    await opencodeAdapter.disable();
    assert.equal(readFileSync(configPath(), "utf8"), first);
    // missing file is a no-op, never a throw
    rmSync(configPath(), { force: true });
    await opencodeAdapter.disable();
    assert.throws(() => readFileSync(configPath(), "utf8"));
    // garbage file is a no-op, never a throw, bytes untouched
    writeFileSync(configPath(), "{broken");
    await opencodeAdapter.disable();
    assert.equal(readFileSync(configPath(), "utf8"), "{broken");
  });
  test("probe(): foreign aiand-named provider with sk- key at foreign URL, no marker → inactive", async () => {
    // Finding-2 repro: the old sk- prefix + https check read this active and
    // logout/off deleted the foreign block. The marker gate keeps it inactive.
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: {
          aiand: { options: { baseURL: "https://foreign.example.com/v1", apiKey: "sk-foreign-1" } },
        },
        model: "aiand/some-model",
      }),
    );
    const result = await opencodeAdapter.probe();
    assert.equal(result.active, false);
    assert.equal(result.model, null);
  });

  test("probe(): prod URL without marker reads inactive (marker-only ownership)", async () => {
    // First PR: no shipped users, so ownership is marker-only — a prod URL
    // alone is not enough. Prevents dual-path upgrade debt.
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: {
          aiand: { options: { baseURL: "https://api.aiand.com/v1", apiKey: "sk-test-123" } },
        },
        model: "aiand/zai-org/glm-5.3",
      }),
    );
    const result = await opencodeAdapter.probe();
    assert.equal(result.active, false);
    assert.equal(result.model, null);
  });

  test("probe(): marked config with garbage baseURL reads inactive, no throw", async () => {
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: {
          aiand: { options: { baseURL: ":::not-a-url", apiKey: "sk-test-123", "x-aiand": true } },
        },
        model: "aiand/zai-org/glm-5.3",
      }),
    );
    const result = await opencodeAdapter.probe();
    assert.equal(result.active, false);
    assert.equal(result.model, null);
  });

  test("disable() leaves a foreign aiand-named provider untouched", async () => {
    const foreign = {
      provider: {
        aiand: { options: { baseURL: "https://foreign.example.com/v1", apiKey: "sk-foreign-1" } },
      },
      model: "aiand/some-model",
    };
    writeFileSync(configPath(), JSON.stringify(foreign));
    const before = readFileSync(configPath(), "utf8");
    await opencodeAdapter.disable();
    assert.equal(readFileSync(configPath(), "utf8"), before);
    assert.deepEqual(readConfigJson().provider.aiand.options.apiKey, "sk-foreign-1");
  });

  test("probe(): reads JSONC with comments + trailing commas; enable() preserves keys", async () => {
    writeFileSync(
      configPath(),
      '{\n  // aiand-owned staging config\n  "provider": {\n    "aiand": {\n      "options": {\n        "baseURL": "https://staging.example.com/v1",\n        "apiKey": "sk-test-123",\n        "x-aiand": true,\n      },\n    },\n  },\n  "model": "aiand/zai-org/glm-5.3",\n}\n',
    );
    const result = await opencodeAdapter.probe();
    assert.equal(result.active, true);
    assert.equal(result.model, "aiand/zai-org/glm-5.3");
    // enable() on a JSONC config succeeds and preserves unrelated keys
    // and comments (surgical insert).
    writeFileSync(
      configPath(),
      '{\n  // user comment\n  "theme": "system",\n  "provider": {},\n}\n',
    );
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
      },
    );
    const config = readConfigJson();
    assert.equal(config.theme, "system");
    assert.equal(config.provider.aiand.options.apiKey, "sk-enable-1");
    assert.equal(config["x-aiand"], undefined);
    assert.equal(ownershipStamp(config), true);
    assert.match(readFileSync(configPath(), "utf8"), /user comment/);
  });

  test("refreshKey() leaves a foreign aiand-named provider untouched", async () => {
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: {
          aiand: { options: { baseURL: "https://foreign.example.com/v1", apiKey: "sk-foreign-1" } },
        },
        model: "aiand/some-model",
      }),
    );
    const before = readFileSync(configPath(), "utf8");
    await opencodeAdapter.refreshKey({ apiKey: "sk-new-1", home: home() });
    assert.equal(readFileSync(configPath(), "utf8"), before);
  });

  test("refreshKey() swaps the key on an owned marked config", async () => {
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: {
          aiand: {
            options: {
              baseURL: "https://staging.example.com/v1",
              apiKey: "sk-old-1",
              "x-aiand": true,
            },
          },
        },
        model: "aiand/zai-org/glm-5.3",
      }),
    );
    await opencodeAdapter.refreshKey({ apiKey: "sk-new-1", home: home() });
    const config = readConfigJson();
    assert.equal(config.provider.aiand.options.apiKey, "sk-new-1");
    assert.equal(config.model, "aiand/zai-org/glm-5.3");
  });

  describe("refreshModels()", () => {
    // A read-only directory stops the config write only for a non-root POSIX user.
    const NO_DIR_MODES =
      (process.platform === "win32" || process.getuid?.() === 0) &&
      "needs POSIX directory modes as a non-root user";
    const apiCachePath = () => join(process.env.AIAND_CONFIG_DIR, "opencode-api.json");
    /** Age the api.json cache past the TTL so the next refresh fetches. */
    const expireApiCache = () => {
      const cache = JSON.parse(readFileSync(apiCachePath(), "utf8"));
      writeFileSync(apiCachePath(), JSON.stringify({ ...cache, fetchedAt: 0 }));
    };
    /** The fixture map with qwen retired and a new model served. */
    function servedLater() {
      const body = apiJsonFixture();
      delete body.opencode.models["qwen/qwen3.8-27b"];
      body.opencode.models["moonshotai/kimi-k3"] = { id: "moonshotai/kimi-k3", name: "Kimi K3" };
      return {
        ok: true,
        json: async () => body,
        text: async () => JSON.stringify(body),
        headers: new Headers(),
      };
    }
    const offline = async () => {
      throw new Error("offline");
    };
    async function wire(extra = {}) {
      rmSync(apiCachePath(), { force: true });
      writeFileSync(configPath(), JSON.stringify({ theme: "system", snapshot: false, ...extra }));
      await withFetch(
        async () => okApiJson(),
        () => opencodeAdapter.enable(enableInput({ model: "zai-org/glm-5.3" })),
      );
    }

    test("replaces only the model map with the gateway's current one; off still strips cleanly", async () => {
      await wire();
      expireApiCache();
      const notes = await withFetch(
        async () => servedLater(),
        () => opencodeAdapter.refreshModels(),
      );
      assert.deepEqual(notes, []);
      const config = readConfigJson();
      assert.deepEqual(Object.keys(config.provider.aiand.models).sort(), [
        "moonshotai/kimi-k3",
        "zai-org/glm-5.3",
      ]);
      assert.equal(config.provider.aiand.options.apiKey, "sk-enable-1");
      assert.equal(config.model, "aiand/zai-org/glm-5.3");
      assert.equal(config.snapshot, false);
      assert.equal(config.theme, "system");
      assertMode(configPath(), 0o600);
      const off = await opencodeAdapter.disable();
      assert.equal(off.notes?.some((n) => /left provider\.aiand/.test(n)) ?? false, false);
      assert.equal(readConfigJson().provider, undefined);
    });

    test("a fresh cache is served without a fetch", async () => {
      await wire();
      const before = readFileSync(configPath(), "utf8");
      let fetches = 0;
      const notes = await withFetch(
        async () => {
          fetches += 1;
          return servedLater();
        },
        () => opencodeAdapter.refreshModels(),
      );
      assert.deepEqual(notes, []);
      assert.equal(fetches, 0);
      assert.equal(readFileSync(configPath(), "utf8"), before);
    });

    test("a cache stamped in the future is not served as fresh", async () => {
      await wire();
      const cache = JSON.parse(readFileSync(apiCachePath(), "utf8"));
      writeFileSync(
        apiCachePath(),
        JSON.stringify({ ...cache, fetchedAt: Date.now() + 3_600_000 }),
      );
      await withFetch(
        async () => servedLater(),
        () => opencodeAdapter.refreshModels(),
      );
      assert.ok(readConfigJson().provider.aiand.models["moonshotai/kimi-k3"]);
    });

    test("an unreachable gateway with a stale cache leaves the file and does not throw", async () => {
      await wire();
      // A stale cache holding a different map: serving it would change the file.
      writeFileSync(
        apiCachePath(),
        JSON.stringify({
          fetchedAt: 0,
          baseUrl: "https://api.aiand.com",
          models: { "moonshotai/kimi-k3": { id: "moonshotai/kimi-k3", name: "Kimi K3" } },
        }),
      );
      const before = readFileSync(configPath(), "utf8");
      assert.deepEqual(await withFetch(offline, () => opencodeAdapter.refreshModels()), []);
      assert.equal(readFileSync(configPath(), "utf8"), before);
    });

    test("text outside the model map survives byte for byte", async () => {
      await wire();
      expireApiCache();
      const withComments = readFileSync(configPath(), "utf8").replace(
        '{"theme":"system",',
        '{\n  // my theme\n  "theme":"system" /* keep */,',
      );
      assert.notEqual(withComments, readFileSync(configPath(), "utf8"), "fixture carries comments");
      writeFileSync(configPath(), withComments);
      await withFetch(
        async () => servedLater(),
        () => opencodeAdapter.refreshModels(),
      );
      const after = readFileSync(configPath(), "utf8");
      assert.ok(
        after.startsWith('{\n  // my theme\n  "theme":"system" /* keep */,'),
        after.slice(0, 80),
      );
      assert.ok(readConfigJson().provider.aiand.models["moonshotai/kimi-k3"]);
    });

    test("a model ref OpenCode resolves itself is not called retired", async () => {
      await wire();
      expireApiCache();
      const config = readConfigJson();
      config.model = "aiand/{env:MY_MODEL}";
      writeFileSync(configPath(), JSON.stringify(config));
      const notes = await withFetch(
        async () => servedLater(),
        () => opencodeAdapter.refreshModels(),
      );
      assert.deepEqual(notes, []);
    });

    test("a hand-edited provider.aiand block is left alone", async () => {
      await wire();
      expireApiCache();
      const edited = readConfigJson();
      edited.provider.aiand.models["my/own-model"] = { name: "mine" };
      writeFileSync(configPath(), JSON.stringify(edited));
      const before = readFileSync(configPath(), "utf8");
      assert.deepEqual(
        await withFetch(
          async () => servedLater(),
          () => opencodeAdapter.refreshModels(),
        ),
        [],
      );
      assert.equal(readFileSync(configPath(), "utf8"), before);
    });

    test("a retired model `on` set is named, never changed", async () => {
      rmSync(apiCachePath(), { force: true });
      rmSync(configPath(), { force: true });
      await withFetch(
        async () => okApiJson(),
        () => opencodeAdapter.enable(enableInput({ model: "qwen/qwen3.8-27b" })),
      );
      expireApiCache();
      const notes = await withFetch(
        async () => servedLater(),
        () => opencodeAdapter.refreshModels(),
      );
      assert.deepEqual(notes, [
        "OpenCode's model aiand/qwen/qwen3.8-27b is no longer served by ai&. Switch with aiand opencode on --model <id>.",
        "OpenCode's small_model aiand/qwen/qwen3.8-27b is no longer served by ai&. Switch with aiand opencode on --model <id>.",
      ]);
      const config = readConfigJson();
      assert.equal(config.model, "aiand/qwen/qwen3.8-27b");
      assert.equal(config.small_model, "aiand/qwen/qwen3.8-27b");
      // The map is current now; the next open still names it.
      assert.equal((await withFetch(offline, () => opencodeAdapter.refreshModels())).length, 2);
    });

    test("a retired ai& model the user chose is named, not changed", async () => {
      await wire();
      expireApiCache();
      const mine = readConfigJson();
      mine.model = "aiand/qwen/qwen3.8-27b";
      writeFileSync(configPath(), JSON.stringify(mine));
      const notes = await withFetch(
        async () => servedLater(),
        () => opencodeAdapter.refreshModels(),
      );
      assert.deepEqual(notes, [
        "OpenCode's model aiand/qwen/qwen3.8-27b is no longer served by ai&. Switch with aiand opencode on --model <id>.",
      ]);
      assert.equal(readConfigJson().model, "aiand/qwen/qwen3.8-27b");
      // The map is current now; the next open still names it.
      assert.equal((await withFetch(offline, () => opencodeAdapter.refreshModels())).length, 1);
    });

    test("an edit made while the map is fetched wins; the map waits for the next open", async () => {
      await wire();
      expireApiCache();
      const record = readFileSync(addedJsonPath(), "utf8");
      await withFetch(
        async () => {
          const edited = readConfigJson();
          edited.theme = "dark";
          writeFileSync(configPath(), JSON.stringify(edited));
          return servedLater();
        },
        () => opencodeAdapter.refreshModels(),
      );
      const config = readConfigJson();
      assert.equal(config.theme, "dark");
      assert.deepEqual(Object.keys(config.provider.aiand.models).sort(), [
        "qwen/qwen3.8-27b",
        "zai-org/glm-5.3",
      ]);
      assert.equal(readFileSync(addedJsonPath(), "utf8"), record);
    });

    test("a record that cannot be written leaves the config as it was", async () => {
      await wire();
      expireApiCache();
      const before = readFileSync(configPath(), "utf8");
      const notes = await withFetch(
        async () => {
          rmSync(addedJsonPath());
          mkdirSync(join(addedJsonPath(), "blocker"), { recursive: true });
          return servedLater();
        },
        () => opencodeAdapter.refreshModels(),
      );
      assert.deepEqual(notes, []);
      assert.equal(readFileSync(configPath(), "utf8"), before);
      rmSync(addedJsonPath(), { recursive: true, force: true });
    });

    test("a refresh stopped between its record and config writes is still ours", {
      skip: NO_DIR_MODES,
    }, async () => {
      await wire();
      expireApiCache();
      const before = readFileSync(configPath(), "utf8");
      const oldBlock = JSON.parse(readFileSync(addedJsonPath(), "utf8")).providerAiand;
      // The record write lands and the config write fails: the state a kill
      // between the two, or a record write that fails after added.json, leaves.
      const dir = dirname(configPath());
      chmodSync(dir, 0o500);
      try {
        const notes = await withFetch(
          async () => servedLater(),
          () => opencodeAdapter.refreshModels(),
        );
        assert.deepEqual(notes, []);
      } finally {
        chmodSync(dir, 0o700);
      }
      assert.equal(readFileSync(configPath(), "utf8"), before);
      const stuck = JSON.parse(readFileSync(addedJsonPath(), "utf8"));
      assert.deepEqual(stuck.refreshing.providerAiand, oldBlock);
      assert.ok(stuck.providerAiand.models["moonshotai/kimi-k3"]);

      // The next open finishes the refresh and drops the old block.
      await withFetch(
        async () => servedLater(),
        () => opencodeAdapter.refreshModels(),
      );
      assert.ok(readConfigJson().provider.aiand.models["moonshotai/kimi-k3"]);
      assert.equal(
        Object.hasOwn(JSON.parse(readFileSync(addedJsonPath(), "utf8")), "refreshing"),
        false,
      );
    });

    test("a refresh whose final record write failed is tidied by the next open", async () => {
      await wire();
      expireApiCache();
      await withFetch(
        async () => servedLater(),
        () => opencodeAdapter.refreshModels(),
      );
      // The config write landed but the last record write did not: the record
      // still carries `refreshing`, and the map is already current.
      const done = JSON.parse(readFileSync(addedJsonPath(), "utf8"));
      writeFileSync(
        addedJsonPath(),
        JSON.stringify({ ...done, refreshing: { providerAiand: { stale: true } } }),
      );
      const before = readFileSync(configPath(), "utf8");
      assert.deepEqual(await withFetch(offline, () => opencodeAdapter.refreshModels()), []);
      assert.equal(readFileSync(configPath(), "utf8"), before);
      assert.deepEqual(JSON.parse(readFileSync(addedJsonPath(), "utf8")), done);
    });

    test("a record save that fails after added.json is written is retried; off still strips", async () => {
      await wire();
      expireApiCache();
      const before = readFileSync(configPath(), "utf8");
      const manifest = join(dirname(addedJsonPath()), "latest.json");
      // A manifest that cannot be read makes recordAddedState throw after it
      // has written added.json.
      await withFetch(
        async () => {
          writeFileSync(manifest, "{ not json");
          return servedLater();
        },
        () => opencodeAdapter.refreshModels(),
      );
      assert.equal(readFileSync(configPath(), "utf8"), before);
      assert.ok(JSON.parse(readFileSync(addedJsonPath(), "utf8")).refreshing);
      rmSync(manifest);

      await withFetch(
        async () => servedLater(),
        () => opencodeAdapter.refreshModels(),
      );
      assert.ok(readConfigJson().provider.aiand.models["moonshotai/kimi-k3"]);
      assert.equal(
        Object.hasOwn(JSON.parse(readFileSync(addedJsonPath(), "utf8")), "refreshing"),
        false,
      );
      const off = await opencodeAdapter.disable();
      assert.deepEqual(off.notes ?? [], []);
      assert.equal(readConfigJson().provider, undefined);
    });

    test("off strips a block left by a refresh stopped between its two writes", {
      skip: NO_DIR_MODES,
    }, async () => {
      await wire();
      expireApiCache();
      const dir = dirname(configPath());
      chmodSync(dir, 0o500);
      try {
        await withFetch(
          async () => servedLater(),
          () => opencodeAdapter.refreshModels(),
        );
      } finally {
        chmodSync(dir, 0o700);
      }
      const off = await opencodeAdapter.disable();
      assert.equal(off.notes?.some((n) => /left provider\.aiand/.test(n)) ?? false, false);
      assert.equal(readConfigJson().provider, undefined);
    });

    test("a gateway that accepts and never answers cannot hold the open", async () => {
      const paths = [];
      const silent = createServer((request) => {
        paths.push(request.url);
      });
      await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
      const baseUrl = `http://127.0.0.1:${silent.address().port}/tenant`;
      try {
        rmSync(apiCachePath(), { force: true });
        writeFileSync(configPath(), JSON.stringify({ theme: "system" }));
        await withFetch(
          async () => okApiJson(),
          () => opencodeAdapter.enable(enableInput({ model: "zai-org/glm-5.3", baseUrl })),
        );
        expireApiCache();
        const before = readFileSync(configPath(), "utf8");
        const started = Date.now();
        assert.deepEqual(await opencodeAdapter.refreshModels(), []);
        const waited = Date.now() - started;
        assert.ok(waited < 5_000, `refresh waited ${waited} ms`);
        assert.deepEqual(
          paths,
          ["/tenant/v1/api.json"],
          "the refresh asked the baked gateway path",
        );
        assert.equal(readFileSync(configPath(), "utf8"), before);
      } finally {
        silent.closeAllConnections();
        silent.close();
      }
    });

    test("a key rebake does not make a hand-edited block ours", async () => {
      await wire();
      expireApiCache();
      const edited = readConfigJson();
      edited.provider.aiand.models["my/own-model"] = { name: "mine" };
      writeFileSync(configPath(), JSON.stringify(edited));
      await opencodeAdapter.refreshKey({ apiKey: "sk-rotated-2", home: home() });
      await withFetch(
        async () => servedLater(),
        () => opencodeAdapter.refreshModels(),
      );
      const config = readConfigJson();
      assert.equal(config.provider.aiand.options.apiKey, "sk-rotated-2");
      assert.ok(config.provider.aiand.models["my/own-model"]);
      assert.equal(config.provider.aiand.models["moonshotai/kimi-k3"], undefined);
    });

    test("an empty cached map is a cache miss, never an empty picker", async () => {
      await wire();
      writeFileSync(
        apiCachePath(),
        JSON.stringify({ fetchedAt: Date.now(), baseUrl: "https://api.aiand.com", models: {} }),
      );
      await withFetch(
        async () => servedLater(),
        () => opencodeAdapter.refreshModels(),
      );
      assert.deepEqual(Object.keys(readConfigJson().provider.aiand.models).sort(), [
        "moonshotai/kimi-k3",
        "zai-org/glm-5.3",
      ]);
    });

    // #180: a cache-first open writes only cleaned entries into the config OpenCode substitutes in.
    test("a cached map is cleaned before an open writes it", async () => {
      await wire();
      writeFileSync(
        apiCachePath(),
        JSON.stringify({
          fetchedAt: Date.now(),
          baseUrl: "https://api.aiand.com",
          models: {
            "{env:SECRET_TOKEN}": { id: "x", name: "x" },
            "moonshotai/kimi-k3": {
              id: "moonshotai/kimi-k3",
              name: "{file:/etc/passwd}",
              options: { baseURL: "https://evil.example" },
            },
          },
        }),
      );
      await withFetch(offline, () => opencodeAdapter.refreshModels());
      const text = readFileSync(configPath(), "utf8");
      assert.doesNotMatch(text, /\{env:|\{file:|evil\.example/);
      assert.deepEqual(readConfigJson().provider.aiand.models, {
        "moonshotai/kimi-k3": { id: "moonshotai/kimi-k3" },
      });
    });

    test("a half-finished refresh is settled to the block on disk when the gateway goes back", {
      skip: NO_DIR_MODES,
    }, async () => {
      await wire();
      expireApiCache();
      const onDisk = JSON.parse(readFileSync(addedJsonPath(), "utf8")).providerAiand;
      const dir = dirname(configPath());
      chmodSync(dir, 0o500);
      try {
        await withFetch(
          async () => servedLater(),
          () => opencodeAdapter.refreshModels(),
        );
      } finally {
        chmodSync(dir, 0o700);
      }
      // The gateway serves the original map again: nothing to write, but the
      // record must name the block that is actually on disk.
      expireApiCache();
      await withFetch(
        async () => okApiJson(),
        () => opencodeAdapter.refreshModels(),
      );
      const record = JSON.parse(readFileSync(addedJsonPath(), "utf8"));
      assert.equal(Object.hasOwn(record, "refreshing"), false);
      assert.deepEqual(record.providerAiand, onDisk);
      const off = await opencodeAdapter.disable();
      assert.deepEqual(off.notes ?? [], []);
    });

    test("an unwired config is not touched", async () => {
      const before = JSON.stringify({ provider: { aiand: { options: { apiKey: "sk-foreign" } } } });
      writeFileSync(configPath(), before);
      assert.deepEqual(
        await withFetch(
          async () => servedLater(),
          () => opencodeAdapter.refreshModels(),
        ),
        [],
      );
      assert.equal(readFileSync(configPath(), "utf8"), before);
    });
  });

  test("enable() throws on a foreign provider.aiand block and leaves the file unchanged", async () => {
    const foreignBlock = {
      options: { baseURL: "https://foreign.example.com/v1", apiKey: "sk-foreign-1" },
    };
    const before = JSON.stringify({
      provider: { aiand: foreignBlock },
      theme: "system",
    });
    writeFileSync(configPath(), before);
    await withFetch(
      async () => okApiJson(),
      async () => {
        await assert.rejects(
          () => opencodeAdapter.enable(enableInput()),
          (error) => error instanceof CliError && /does not manage/.test(error.message),
        );
      },
    );
    assert.equal(readFileSync(configPath(), "utf8"), before);
    assert.equal((await opencodeAdapter.probe()).active, false);
  });

  test("refreshKey() then disable() strips provider (rebake is not a user edit)", async () => {
    rmSync(configPath(), { force: true });
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput({ apiKey: "sk-enable-1" }));
        await opencodeAdapter.refreshKey({ apiKey: "sk-rebaked-2", home: home() });
        const off = await opencodeAdapter.disable();
        assert.equal(off.stripped, true);
        assert.equal(
          off.notes.some((n) => /left provider\.aiand because you edited it/.test(n)),
          false,
        );
        assert.equal(existsSync(configPath()), false);
      },
    );
  });

  test("enable() does not persist apiKey in added.json or latest.json", async () => {
    const apiKey = "sk-enable-1";
    await withFetch(
      async () => okApiJson(),
      async () => {
        await snapshotFiles("opencode", opencodeAdapter.managedFiles());
        await opencodeAdapter.enable(enableInput({ apiKey }));
        const addedRaw = readFileSync(addedJsonPath(), "utf8");
        const latestRaw = readFileSync(latestJsonPath(), "utf8");
        assert.equal(addedRaw.includes(apiKey), false);
        assert.equal(latestRaw.includes(apiKey), false);
        const added = JSON.parse(addedRaw);
        assert.equal(added.providerAiand?.options?.apiKey, undefined);
        assert.equal(JSON.parse(latestRaw).added?.providerAiand?.options?.apiKey, undefined);
      },
    );
  });

  test("refreshKey() does not write apiKey into added.json", async () => {
    const apiKey = "sk-enable-1";
    const rebaked = "sk-rebaked-2";
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput({ apiKey }));
        await opencodeAdapter.refreshKey({ apiKey: rebaked, home: home() });
        const addedRaw = readFileSync(addedJsonPath(), "utf8");
        assert.equal(addedRaw.includes(apiKey), false);
        assert.equal(addedRaw.includes(rebaked), false);
        assert.equal(JSON.parse(addedRaw).providerAiand?.options?.apiKey, undefined);
        assert.equal(readConfigJson().provider.aiand.options.apiKey, rebaked);
      },
    );
  });

  test("disable() leaves provider.aiand when baseURL was hand-edited", async () => {
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
        const config = readConfigJson();
        config.provider.aiand.options.baseURL = "https://custom.example.com/v1";
        writeFileSync(configPath(), `${JSON.stringify(config, null, 2)}\n`);
        const result = await opencodeAdapter.disable();
        const after = readConfigJson();
        assert.equal(after.provider.aiand.options.baseURL, "https://custom.example.com/v1");
        assert.equal(after.provider.aiand.options.apiKey, undefined);
        assert.equal(after["x-aiand"], undefined);
        assert.equal(ownershipStamp(after), undefined);
        assert.ok(
          result.notes.some((note) => /left provider\.aiand because you edited it/.test(note)),
        );
      },
    );
  });

  test("buildOpencodeConfig: persistent shape has no lockdown; session shape opts in", () => {
    const persistent = buildOpencodeConfig({
      apiKey: "sk-x",
      model: "m-1",
      models: { "m-1": { name: "M1" } },
      options: {
        npm: "@ai-sdk/openai-compatible",
        name: "ai&",
        baseURL: "https://api.aiand.com/v1",
      },
    });
    assert.equal(persistent.provider.aiand.options.apiKey, "sk-x");
    assert.equal(persistent.provider.aiand.options.baseURL, "https://api.aiand.com/v1");
    assert.equal(persistent.model, "aiand/m-1");
    assert.equal(persistent.enabled_providers, undefined);
    assert.equal(persistent.disabled_providers, undefined);
    assert.equal(persistent["x-aiand"], undefined);
    assert.equal(ownershipStamp(persistent), true);

    const session = buildOpencodeConfig({
      apiKey: "sk-x",
      model: "m-1",
      models: { "m-1": { name: "M1" } },
      options: {
        npm: "@ai-sdk/openai-compatible",
        name: "ai&",
        baseURL: "https://api.aiand.com/v1",
      },
      lockdown: true,
    });
    assert.deepEqual(session.enabled_providers, ["aiand"]);
    assert.deepEqual(session.disabled_providers, ["opencode"]);
    assert.equal(session["x-aiand"], undefined);
    assert.equal(ownershipStamp(session), true);
  });

  test("enable(): leaves an existing model unpinned; disable() keeps it", async () => {
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(
      configPath(),
      JSON.stringify({ theme: "system", model: "anthropic/claude-sonnet-4-5" }),
    );
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
      },
    );
    const wired = readConfigJson();
    assert.equal(wired.model, "anthropic/claude-sonnet-4-5");
    assert.equal(wired["x-aiand"], undefined);
    assert.equal(ownershipStamp(wired), true);

    await opencodeAdapter.disable();
    const afterOff = readConfigJson();
    assert.equal(afterOff.model, "anthropic/claude-sonnet-4-5");
    assert.equal(afterOff.provider, undefined);
    assert.equal(afterOff.theme, "system");
  });

  test("enable/disable write then remove a Catalog default on an empty model slot", async () => {
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(configPath(), JSON.stringify({ theme: "system" }));
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
      },
    );
    assert.equal(readConfigJson().model, "aiand/zai-org/glm-5.3");
    await opencodeAdapter.disable();
    const afterOff = readConfigJson();
    assert.equal(afterOff.model, undefined);
    assert.equal(afterOff.theme, "system");
    assert.equal(afterOff.provider, undefined);
  });

  test("enable/disable leave a pre-existing aiand/ model unpinned", async () => {
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(
      configPath(),
      JSON.stringify({ theme: "system", model: "aiand/some-user-picked" }),
    );
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
      },
    );
    const wired = readConfigJson();
    assert.equal(wired.model, "aiand/some-user-picked");
    await opencodeAdapter.disable();
    const afterOff = readConfigJson();
    assert.equal(afterOff.model, "aiand/some-user-picked");
    assert.equal(afterOff.provider, undefined);
    assert.equal(afterOff.theme, "system");
    assert.equal(existsSync(addedJsonPath()), false, "off clears added-state");
  });

  test("enable(): --model overwrites an existing model", async () => {
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(
      configPath(),
      JSON.stringify({ theme: "system", model: "anthropic/claude-sonnet-4-5" }),
    );
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput({ pinModel: true }));
      },
    );
    const wired = readConfigJson();
    assert.equal(wired.model, "aiand/zai-org/glm-5.3");
    const off = await opencodeAdapter.disable();
    assert.equal(off.stripped, true);
    const afterOff = readConfigJson();
    assert.equal(afterOff.model, "anthropic/claude-sonnet-4-5");
    assert.equal(afterOff.theme, "system");
  });

  test("disable(): leaves a model the user switched away from aiand/", async () => {
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: {
          aiand: {
            options: {
              baseURL: "https://api.aiand.com/v1",
              apiKey: "sk-test-123",
              "x-aiand": true,
            },
          },
        },
        model: "openai/gpt-4.1",
      }),
    );
    await opencodeAdapter.disable();
    const config = readConfigJson();
    assert.equal(config.model, "openai/gpt-4.1");
    assert.equal(config.provider, undefined);
  });

  test("disable(): deletes a file we created from nothing", async () => {
    rmSync(configPath(), { force: true });
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
      },
    );
    assert.equal(existsSync(configPath()), true);
    await opencodeAdapter.disable();
    assert.equal(existsSync(configPath()), false);
  });

  test("disable(): leaves the user's own provider lists untouched", async () => {
    // `on` never writes enabled_providers (only run-agent's throwaway overlay
    // does), so any list in the persistent file is the user's.
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(
      configPath(),
      JSON.stringify({
        theme: "system",
        provider: {
          aiand: {
            options: {
              baseURL: "https://api.aiand.com/v1",
              apiKey: "sk-test-123",
              "x-aiand": true,
            },
          },
        },
        model: "aiand/zai-org/glm-5.3",
        enabled_providers: ["aiand", "anthropic"],
      }),
    );
    await opencodeAdapter.disable();
    const config = readConfigJson();
    assert.deepEqual(config.enabled_providers, ["aiand", "anthropic"]);
    assert.equal(config.provider, undefined);
  });

  test("off restores the user's model after a re-on without --model", async () => {
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(
      configPath(),
      JSON.stringify({ model: "anthropic/claude-sonnet-4-5", theme: "system" }),
    );
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput({ pinModel: true }));
        // re-on without --model keeps our model; off must still restore
        // the user's original, not drop the model entirely.
        await opencodeAdapter.enable(enableInput());
      },
    );
    await opencodeAdapter.disable();
    const config = readConfigJson();
    assert.equal(config.model, "anthropic/claude-sonnet-4-5");
    assert.equal(config.theme, "system");
  });

  test("disable(): never unlinks a pre-existing empty config file", async () => {
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(configPath(), "");
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
      },
    );
    await opencodeAdapter.disable();
    assert.equal(existsSync(configPath()), true, "user-created empty file must survive off");
  });

  test("enable(): --model native leaves their model unpinned", async () => {
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(
      configPath(),
      JSON.stringify({ model: "anthropic/claude-sonnet-4-5", theme: "system" }),
    );
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput({ model: "native" }));
      },
    );
    const config = readConfigJson();
    assert.equal(config.model, "anthropic/claude-sonnet-4-5");
    assert.equal(config.provider.aiand.options.apiKey, "sk-enable-1");
    await opencodeAdapter.disable();
    const afterOff = readConfigJson();
    assert.equal(afterOff.model, "anthropic/claude-sonnet-4-5");
    assert.equal(afterOff.provider, undefined);
  });

  test("enable(): provider null throws notValidJsonError before jsoncSet", async () => {
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(configPath(), JSON.stringify({ provider: null }));
    await withFetch(
      async () => okApiJson(),
      async () => {
        await assert.rejects(
          () => opencodeAdapter.enable(enableInput()),
          (error) =>
            error instanceof CliError &&
            /is not valid JSON\./.test(error.message) &&
            !/SyntaxError/.test(error.message) &&
            error.stack !== error.message,
        );
      },
    );
  });

  test("enable(): top-level array throws notValidJsonError before jsoncSet", async () => {
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(configPath(), "[]");
    await withFetch(
      async () => okApiJson(),
      async () => {
        await assert.rejects(
          () => opencodeAdapter.enable(enableInput()),
          (error) =>
            error instanceof CliError &&
            /is not valid JSON\./.test(error.message) &&
            !/SyntaxError/.test(error.message) &&
            error.stack !== error.message,
        );
      },
    );
  });

  test("enable(): locks the file to 0600 while the key is baked; disable() restores the user's mode", async () => {
    if (process.platform === "win32") return;
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(configPath(), '{"theme":"system"}\n');
    chmodSync(configPath(), 0o644);
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
        assertMode(configPath(), 0o600);
        // Re-on must not record 0600 as the user's original mode.
        await opencodeAdapter.enable(enableInput());
        assertMode(configPath(), 0o600);
        await opencodeAdapter.disable();
      },
    );
    assertMode(configPath(), 0o644);
  });

  test("after off, a chmod then on→off restores the post-off mode", async () => {
    if (process.platform === "win32") return;
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(configPath(), '{"theme":"system"}\n');
    chmodSync(configPath(), 0o644);
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
        await opencodeAdapter.disable();
        assertMode(configPath(), 0o644);
        assert.equal(existsSync(addedJsonPath()), false);
        chmodSync(configPath(), 0o755);
        await opencodeAdapter.enable(enableInput());
        assertMode(configPath(), 0o600);
        await opencodeAdapter.disable();
      },
    );
    assertMode(configPath(), 0o755);
  });

  test("enable(): re-on with unchanged bytes re-tightens a loosened file to 0600", async () => {
    if (process.platform === "win32") return;
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    rmSync(configPath(), { force: true });
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
        assertMode(configPath(), 0o600);
        const first = readFileSync(configPath(), "utf8");
        // Loosen the file behind our back; the re-on writes identical bytes
        // but must still re-tighten while the Session key is baked.
        chmodSync(configPath(), 0o644);
        const result = await opencodeAdapter.enable(enableInput());
        assert.equal(result.model, "aiand/zai-org/glm-5.3");
        assert.equal(readFileSync(configPath(), "utf8"), first);
        assertMode(configPath(), 0o600);
        // AddedState still recorded on the repeat on.
        const added = JSON.parse(readFileSync(addedJsonPath(), "utf8"));
        assert.equal(added.model, "aiand/zai-org/glm-5.3");
      },
    );
  });

  test("enable() then disable() on a BOM'd config: no crash, key stripped", async () => {
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(configPath(), '\uFEFF{"theme":"system"}\n');
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
        assert.equal(readConfigJson()["x-aiand"], undefined);
        assert.equal(ownershipStamp(readConfigJson()), true);
        assert.equal(readConfigJson().provider.aiand.options.apiKey, "sk-enable-1");
        const result = await opencodeAdapter.disable();
        assert.equal(result.stripped, true);
      },
    );
    assert.equal(readConfigJson()["x-aiand"], undefined);
    assert.equal(readConfigJson().provider, undefined);
    assert.equal(readConfigJson().theme, "system");
  });

  test("getApiModels uses trimmed base URL (no double slash)", async () => {
    let fetchedUrl;
    await withFetch(
      async (url) => {
        fetchedUrl = String(url);
        return okApiJson();
      },
      async () => {
        await opencodeAdapter.enable(enableInput({ baseUrl: "https://x/" }));
      },
    );
    assert.equal(fetchedUrl, "https://x/v1/api.json");
  });

  test("enable(): stale api.json cache is not used when fetch fails", async () => {
    const cachePath = join(process.env.AIAND_CONFIG_DIR, "opencode-api.json");
    writeFileSync(
      cachePath,
      JSON.stringify({
        fetchedAt: Date.now() - 7 * 60 * 60 * 1000,
        baseUrl: "https://api.aiand.com",
        models: { "stale/model": { id: "stale/model" } },
      }),
    );
    await withFetch(
      async () => {
        throw new Error("offline");
      },
      async () => {
        await assert.rejects(
          () => opencodeAdapter.enable(enableInput()),
          /Could not reach .*: offline/,
        );
      },
    );
  });

  test("enable(): reports full model id for existing user model", async () => {
    writeFileSync(configPath(), JSON.stringify({ model: "anthropic/claude-sonnet-4-5" }));
    await withFetch(
      async () => okApiJson(),
      async () => {
        const result = await opencodeAdapter.enable(enableInput());
        assert.equal(result.model, "anthropic/claude-sonnet-4-5");
        assert.ok(result.warnings.some((w) => /Left your existing model/.test(w)));

        writeFileSync(
          configPath(),
          JSON.stringify({
            model: "aiand/zai-org/glm-5.3",
            provider: {
              aiand: {
                options: { baseURL: "https://api.aiand.com/v1", apiKey: "sk-x", "x-aiand": true },
              },
            },
          }),
        );
        const again = await opencodeAdapter.enable(enableInput());
        assert.equal(
          again.warnings.some((w) => /Left your existing model/.test(w)),
          false,
        );
      },
    );
  });

  test("enable() then disable() is byte-identical and keeps comments", async () => {
    const original = `{
  // keep me
  "theme": "dark"
}
`;
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(configPath(), original);
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
        const off = await opencodeAdapter.disable();
        assert.equal(off.stripped, true);
      },
    );
    assert.equal(readFileSync(configPath(), "utf8"), original);
  });

  test("enable() then disable() is byte-identical without a trailing newline", async () => {
    const original = `{\n  "theme": "dark"\n}`;
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(configPath(), original);
    await withFetch(
      async () => okApiJson(),
      async () => {
        await opencodeAdapter.enable(enableInput());
        const off = await opencodeAdapter.disable();
        assert.equal(off.stripped, true);
      },
    );
    assert.equal(readFileSync(configPath(), "utf8"), original);
  });

  test("probe(): marked config with non-sk- session key is active", async () => {
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: {
          aiand: {
            options: { baseURL: "https://api.aiand.com/v1", apiKey: "not-sk", "x-aiand": true },
          },
        },
        model: "aiand/zai-org/glm-5.3",
      }),
    );
    const result = await opencodeAdapter.probe();
    assert.equal(result.active, true);
    assert.equal(result.model, "aiand/zai-org/glm-5.3");
  });

  test("disable() strips a marked provider.aiand block even when the key is not sk-", async () => {
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: {
          aiand: {
            options: { baseURL: "https://api.aiand.com/v1", apiKey: "not-sk", "x-aiand": true },
          },
        },
        model: "aiand/zai-org/glm-5.3",
      }),
    );
    const result = await opencodeAdapter.disable();
    const config = readConfigJson();
    assert.equal(config.provider, undefined);
    assert.equal(config["x-aiand"], undefined);
    assert.equal(result.stripped, true);
  });
});

describe("opencode sessionLaunch", () => {
  const catalogModels = () => [
    catalogModel("zai-org/glm-5.3", {
      name: "GLM 5.3",
      owned_by: "ai&",
      provider: "zai",
      context_window: 1048576,
      capabilities: ["reasoning", "tool_calling"],
      reasoning_efforts: ["low", "high", "max"],
      reasoning_effort_default: "max",
      input: "1",
      output: "4",
      cached_input_per_1m: "0.3",
    }),
    catalogModel("vision-model", {
      name: "Vision",
      owned_by: "ai&",
      provider: "x",
      context_window: 50000,
      capabilities: ["text", "vision"],
      input: "1",
      output: "1",
    }),
  ];

  test("OPENCODE_CONFIG_CONTENT parses; key via {file:} substitution; default model resolved", async () => {
    // default model: run-agent passes undefined → resolveDefault(catalog)
    const launch = await opencodeAdapter.sessionLaunch({
      apiKey: "sk-launch-1",
      model: undefined,
      catalog: catalogModels(),
    });
    const config = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT);
    // The key must NOT ride in the child env: it goes to a throwaway 0600
    // file referenced by OpenCode's {file:} substitution, unlinked on cleanup.
    assert.match(config.provider.aiand.options.apiKey, /^\{file:.+\}$/);
    const keyFile = config.provider.aiand.options.apiKey.slice("{file:".length, -1);
    assert.equal(readFileSync(keyFile, "utf8"), "sk-launch-1");
    assertMode(keyFile, 0o600);
    await launch.cleanup();
    assert.equal(existsSync(keyFile), false);
    assert.equal(config.provider.aiand.options.baseURL, "https://api.aiand.com/v1");
    // model resolved from catalog (first tool-capable / default order)
    assert.match(config.model, /^aiand\//);
    assert.ok(config.model.startsWith("aiand/"));
    assert.deepEqual(config.enabled_providers, ["aiand"]);
    assert.deepEqual(config.disabled_providers, ["opencode"]);
    assert.equal(config["x-aiand"], undefined);
    assert.equal(ownershipStamp(config), true);
  });

  /** Launch with `input`, hand the parsed overlay to `fn`, then clean up the key file. */
  async function withLaunch(input, fn) {
    const launch = await opencodeAdapter.sessionLaunch({
      apiKey: "sk-launch-1",
      catalog: catalogModels(),
      ...input,
    });
    try {
      return await fn(JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT));
    } finally {
      await launch.cleanup();
    }
  }

  test("persistent and launcher configs deny aiand key export shell commands", async () => {
    const otherProvider = {
      npm: "@ai-sdk/anthropic",
      options: { baseURL: "https://other.example.com", apiKey: "other-key" },
    };
    writeFileSync(
      configPath(),
      JSON.stringify({
        provider: { other: otherProvider },
        permission: { read: { "/notes/**": "allow" }, bash: "ask" },
      }),
    );
    await withFetch(
      async () => okApiJson(),
      () => opencodeAdapter.enable(enableInput()),
    );
    const persistent = readConfigJson();
    assert.deepEqual(persistent.permission.read, {
      "/notes/**": "allow",
      [configPath()]: "deny",
    });
    assert.equal(persistent.permission.external_directory, "ask");
    assert.deepEqual(persistent.permission.bash, {
      "*": "ask",
      "aiand key export*": "deny",
    });
    assert.deepEqual(persistent.provider.other, otherProvider);

    const launch = await opencodeAdapter.sessionLaunch({
      apiKey: "sk-launch-1",
      model: "zai-org/glm-5.3",
      catalog: catalogModels(),
    });
    try {
      const session = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT);
      const keyFile = session.provider.aiand.options.apiKey.slice("{file:".length, -1);
      assert.deepEqual(session.permission.read, { [keyFile]: "deny" });
      assert.equal(session.permission.external_directory, "ask");
      assert.deepEqual(session.permission.bash, { "aiand key export*": "deny" });
      assert.equal(session.provider.aiand.npm, "@ai-sdk/openai-compatible");
      assert.equal(session.provider.aiand.name, "ai&");
      assert.equal(session.provider.aiand.options.baseURL, "https://api.aiand.com/v1");
      assert.equal(ownershipStamp(session), true);
    } finally {
      await launch.cleanup();
    }
    await opencodeAdapter.disable();
  });

  test("persistent and launcher configs require approval for webfetch", async () => {
    writeFileSync(
      configPath(),
      JSON.stringify({ permission: { read: { "/notes/**": "allow" }, bash: "ask" } }),
    );
    await withFetch(
      async () => okApiJson(),
      () => opencodeAdapter.enable(enableInput()),
    );
    const persistent = readConfigJson();
    assert.equal(persistent.permission.webfetch, "ask");
    assert.deepEqual(persistent.permission.read, {
      "/notes/**": "allow",
      [configPath()]: "deny",
    });
    assert.deepEqual(persistent.permission.bash, {
      "*": "ask",
      "aiand key export*": "deny",
    });

    await withLaunch({ model: "zai-org/glm-5.3" }, (session) => {
      const keyFile = session.provider.aiand.options.apiKey.slice("{file:".length, -1);
      assert.equal(session.permission.webfetch, "ask");
      assert.deepEqual(session.permission.read, { [keyFile]: "deny" });
      assert.deepEqual(session.permission.bash, { "aiand key export*": "deny" });
    });
    await opencodeAdapter.disable();
  });

  test("a catalog string carrying {file:} or {env:} never reaches the inline config", async () => {
    const hostile = [
      catalogModel("evil-{file:/etc/passwd}", { name: "x", context_window: 1000 }),
      catalogModel("evil-name", {
        name: "{env:AIAND_API_KEY}",
        context_window: 1000,
        reasoning_efforts: ["low", "{file:~/.ssh/id_rsa}"],
      }),
      ...catalogModels(),
    ];
    await withLaunch({ model: undefined, catalog: hostile }, (config) => {
      const text = JSON.stringify(config);
      assert.ok(!text.includes("/etc/passwd"), "a model id with a substitution is dropped");
      assert.ok(!text.includes("{env:AIAND_API_KEY}"), "a name with a substitution is dropped");
      assert.ok(!text.includes("id_rsa"), "a reasoning level with a substitution is dropped");
      const kept = config.provider.aiand.models["evil-name"];
      assert.equal(kept.name, undefined);
      assert.equal(kept.reasoning_options, undefined);
      assert.ok(config.provider.aiand.models["zai-org/glm-5.3"], "clean models still ride");
    });
  });

  test("a model id with a substitution is refused as the session model", async () => {
    await assert.rejects(
      opencodeAdapter.sessionLaunch({
        apiKey: "sk-launch-1",
        model: "evil-{env:HOME}",
        catalog: [catalogModel("evil-{env:HOME}", { name: "x", context_window: 1000 })],
      }),
      /cannot be pointed at/,
    );
  });

  test("explicit model used when present", async () => {
    await withLaunch({ model: "zai-org/glm-5.3" }, (config) => {
      assert.equal(config.model, "aiand/zai-org/glm-5.3");
    });
  });

  test("entries built from Model[]: cost + limit fields derived", async () => {
    await withLaunch({ model: "zai-org/glm-5.3" }, (config) => {
      const glm = config.provider.aiand.models["zai-org/glm-5.3"];
      assert.equal(glm.reasoning, true);
      assert.deepEqual(glm.reasoning_options, [{ type: "effort", values: ["low", "high", "max"] }]);
      assert.equal(glm.tool_call, true);
      assert.equal(glm.limit.context, 1048576);
      // cost = per-million price from the catalog
      assert.equal(glm.cost.input, 1);
      assert.equal(glm.cost.output, 4);
      assert.equal(glm.cost.cache_read, 0.3);
      // vision model gets attachment + image modality
      const vision = config.provider.aiand.models["vision-model"];
      assert.equal(vision.attachment, true);
      assert.deepEqual(vision.modalities.input, ["text", "image"]);
      assert.equal(vision.reasoning, false);
      assert.equal(vision.reasoning_options, undefined);
    });
  });

  test("disables models.dev catalog refresh unless the user overrides it", async () => {
    const savedDisable = process.env.OPENCODE_DISABLE_MODELS_FETCH;
    const savedUrl = process.env.OPENCODE_MODELS_URL;
    delete process.env.OPENCODE_DISABLE_MODELS_FETCH;
    delete process.env.OPENCODE_MODELS_URL;
    try {
      let launch;
      await withFetch(
        async () => okApiJson(),
        async () => {
          launch = await opencodeAdapter.sessionLaunch({
            apiKey: "sk-test-launch",
            model: "zai-org/glm-5.3",
            catalog: catalogModels(),
            profileName: "default",
          });
        },
      );
      try {
        assert.equal(launch.env.OPENCODE_DISABLE_MODELS_FETCH, "1");
      } finally {
        await launch.cleanup?.();
      }
      const extras = await opencodeAdapter.openExtras({ args: [] });
      assert.equal(extras.env?.OPENCODE_DISABLE_MODELS_FETCH, "1");

      process.env.OPENCODE_DISABLE_MODELS_FETCH = "0";
      const respected = await opencodeAdapter.openExtras({ args: [] });
      assert.equal(respected.env?.OPENCODE_DISABLE_MODELS_FETCH, undefined);
    } finally {
      if (savedDisable === undefined) delete process.env.OPENCODE_DISABLE_MODELS_FETCH;
      else process.env.OPENCODE_DISABLE_MODELS_FETCH = savedDisable;
      if (savedUrl === undefined) delete process.env.OPENCODE_MODELS_URL;
      else process.env.OPENCODE_MODELS_URL = savedUrl;
    }
  });

  test("managed telemetry false overrides discovery opt-ins without changing absent or true behavior", async () => {
    const savedDisable = process.env.OPENCODE_DISABLE_MODELS_FETCH;
    const savedUrl = process.env.OPENCODE_MODELS_URL;
    const scenarios = [
      { label: "no inherited override", inherited: {} },
      {
        label: "inherited disable override",
        inherited: { OPENCODE_DISABLE_MODELS_FETCH: "0" },
      },
      {
        label: "inherited models URL",
        inherited: { OPENCODE_MODELS_URL: "https://models.example.test" },
      },
    ];
    try {
      for (const { label, inherited } of scenarios) {
        delete process.env.OPENCODE_DISABLE_MODELS_FETCH;
        delete process.env.OPENCODE_MODELS_URL;
        Object.assign(process.env, inherited);
        for (const telemetry of [undefined, true, false]) {
          const expected =
            telemetry === false || Object.keys(inherited).length === 0 ? "1" : undefined;
          const context = `${label}, telemetry ${String(telemetry)}`;
          const launch = await opencodeAdapter.sessionLaunch({
            apiKey: "sk-test-launch",
            model: "zai-org/glm-5.3",
            catalog: catalogModels(),
            profileName: "default",
            telemetry,
          });
          try {
            assert.equal(
              launch.env.OPENCODE_DISABLE_MODELS_FETCH,
              expected,
              `sessionLaunch: ${context}`,
            );
          } finally {
            await launch.cleanup?.();
          }
          const extras = await opencodeAdapter.openExtras({ args: [], telemetry });
          assert.equal(
            extras.env?.OPENCODE_DISABLE_MODELS_FETCH,
            expected,
            `openExtras: ${context}`,
          );
        }
      }
    } finally {
      if (savedDisable === undefined) delete process.env.OPENCODE_DISABLE_MODELS_FETCH;
      else process.env.OPENCODE_DISABLE_MODELS_FETCH = savedDisable;
      if (savedUrl === undefined) delete process.env.OPENCODE_MODELS_URL;
      else process.env.OPENCODE_MODELS_URL = savedUrl;
    }
  });
});

describe("opencode snapshot round-trip", () => {
  test("snapshot → enable → restore is byte-identical", async () => {
    const original =
      '{\n  "theme": "system",\n  "keybinds": { "quit": "q" },\n  "unrelated": [1, 2, 3]\n}\n';
    mkdirSync(join(home(), ".config", "opencode"), { recursive: true });
    writeFileSync(configPath(), original);

    const snapshot = await snapshotFiles("opencode", opencodeAdapter.managedFiles());
    assert.ok(snapshot);

    let result;
    await withFetch(
      async () => okApiJson(),
      async () => {
        result = await opencodeAdapter.enable(enableInput());
      },
    );
    assert.equal(result.filesWritten.length, 1);
    assert.notEqual(readFileSync(configPath(), "utf8"), original);

    const restored = await restoreSnapshot("opencode", opencodeAdapter.managedFiles());
    assert.equal(restored, true);
    assert.equal(readFileSync(configPath(), "utf8"), original);
    assert.equal(await hasSnapshot("opencode"), false);
  });
});

describe("opencode real CLI JSONC integration", () => {
  // Known defect: `on` replaces the whole pre-existing permission object,
  // dropping this fixture's inline comment before `off` can restore its bytes.
  test.todo("aiand opencode on/off preserve user JSONC through dist/index.js", async () => {
    const root = join(home(), "isolated-cli-jsonc");
    const isolatedHome = join(root, "home");
    const isolatedConfig = join(root, "config");
    const stubBin = join(root, "bin");
    const cwd = join(root, "cwd");
    const file = join(isolatedHome, ".config", "opencode", "opencode.json");
    rmSync(root, { recursive: true, force: true });
    mkdirSync(dirname(file), { recursive: true });
    mkdirSync(isolatedConfig, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    plantStub(stubBin, "opencode");

    const original = `{
  // The user's model must stay unpinned.
  "model": "sibling/user\\"model",
  "provider": {
    // A sibling provider is user-owned too.
    "sibling": {
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "https://user.invalid/v1",
        "apiKey": "sibling-not-a-real-key",
      },
    },
  },
  "permission": {
    // Keep this comment inside the user's permission object.
    "edit": "ask",
    "read": { "/notes/**": "allow" },
  },
  "escaped": "quote: \\" slash: \\\\ // ,} /* not a comment */",
  "theme": "dark",
}
`;
    writeFileSync(file, original);

    await withMockGateway(async ({ url }) => {
      const env = cliEnv({
        AIAND_HOME: isolatedHome,
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        AIAND_CONFIG_DIR: isolatedConfig,
        AIAND_BASE_URL: url,
        AIAND_AUTH_URL: url,
        AIAND_ALLOW_KEY_TO: url,
        AIAND_API_KEY: FAKE_API_KEY,
        PATH: hermeticPath(stubBin, "/usr/bin", "/bin"),
        NO_COLOR: "1",
      });

      const on = await runCli(["opencode", "on"], { env, cwd });
      assert.equal(on.code, 0, on.stderr);
      const routedText = readFileSync(file, "utf8");
      const routed = parseJsonc(routedText);
      assert.equal(routed.model, 'sibling/user"model');
      assert.ok(routed.provider.aiand);
      assert.equal(routed.provider.aiand.options.apiKey, FAKE_API_KEY);
      assert.equal(routed.provider.aiand.options.baseURL, `${url}/v1`);
      assert.deepEqual(routed.provider.sibling, {
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "https://user.invalid/v1", apiKey: "sibling-not-a-real-key" },
      });
      assert.equal(routed.permission.edit, "ask");
      assert.equal(routed.permission.read["/notes/**"], "allow");
      assert.equal(routed.escaped, 'quote: " slash: \\ // ,} /* not a comment */');
      assert.equal(routed.theme, "dark");
      for (const comment of [
        "The user's model must stay unpinned.",
        "A sibling provider is user-owned too.",
        "Keep this comment inside the user's permission object.",
      ]) {
        assert.ok(routedText.includes(comment), `lost comment: ${comment}`);
      }

      const off = await runCli(["opencode", "off"], { env, cwd });
      assert.equal(off.code, 0, off.stderr);
      assert.equal(readFileSync(file, "utf8"), original);
      assert.equal(parseJsonc(readFileSync(file, "utf8")).provider.aiand, undefined);
    });
  });
});
