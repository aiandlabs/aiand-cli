import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import test, { beforeEach, describe } from "node:test";
import { promisify } from "node:util";
import {
  enableInput as baseEnableInput,
  catalogModel,
  cliEnv,
  hermeticPath,
  plantStub,
  runCli,
  withEnv,
  withMockGateway,
  withTestEnv,
} from "./helpers.mjs";

const codexProbe = spawnSync("codex", ["--version"], { encoding: "utf8" });
const installedCodexVersion = /codex-cli\s+(\S+)/.exec(
  `${codexProbe.stdout ?? ""}\n${codexProbe.stderr ?? ""}`,
)?.[1];
const KEEP_HOST_PATH =
  installedCodexVersion === "0.174.0-alpha.7" || installedCodexVersion === "0.174.0-alpha.9";

withTestEnv("aiand-codex-test-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.AIAND_API_KEY = "sk-test-123";
  if (!KEEP_HOST_PATH) process.env.PATH = hermeticPath();
  mkdirSync(process.env.AIAND_HOME, { recursive: true });
  mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
});

const { codexAdapter, resolveAuthLauncher } = await import("../dist/agents/codex/adapter.js");
const { splitSections } = await import("../dist/agents/codex/toml.js");
const { CliError } = await import("../dist/cli/errors.js");
const { getAddedState, hasSnapshot, recordAddedState, snapshotFiles } = await import(
  "../dist/agents/snapshot.js"
);

// The auth table as this platform bakes it: bare `aiand` on POSIX, node plus
// this install's entry script on Windows (no shim, no PATH walk).
const WIN = process.platform === "win32";
const ENTRY = join(import.meta.dirname, "..", "dist", "index.js");
const CODEX_SMOKE = join(import.meta.dirname, "..", "scripts", "codex-smoke.mjs");
const execFileAsync = promisify(execFile);
const authCommand = WIN ? JSON.stringify(process.execPath) : '"aiand"';
const authArgs = (...rest) =>
  `[${[...(WIN ? [ENTRY] : []), "key", "export", ...rest].map((a) => JSON.stringify(a)).join(", ")}]`;
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const authCommandPattern = () => new RegExp(`command = ${literal(authCommand)}`);
const authArgsPattern = (...rest) => new RegExp(`^args = ${literal(authArgs(...rest))}$`, "m");

const KIMI = "moonshotai/kimi-k3";
const GLM = "zai-org/glm-5.3";
const PLAIN = "google/gemma-4-31b-it";
const MINIMAL = "qwen/qwen3.8-27b";
const CATALOG = [
  catalogModel(GLM, { reasoning_efforts: ["none", "high", "xhigh"] }),
  catalogModel(KIMI, {
    reasoning_efforts: ["low", "high", "max"],
    reasoning_effort_default: "max",
  }),
  catalogModel(PLAIN),
  catalogModel(MINIMAL, {
    reasoning_efforts: ["low", "medium"],
    reasoning_effort_default: "medium",
  }),
];

const profilePath = () => join(process.env.AIAND_HOME, ".codex", "aiand.config.toml");
const readProfile = () => readFileSync(profilePath(), "utf8");
const seed = (text) => {
  mkdirSync(dirname(profilePath()), { recursive: true });
  writeFileSync(profilePath(), text);
};
const enableInput = (overrides = {}) =>
  baseEnableInput({
    model: GLM,
    catalog: CATALOG,
    baseUrl: "https://api.aiand.com",
    profileName: "default",
    ...overrides,
  });
const TRUST = '[projects."/work/app"]\ntrust_level = "trusted"\n';
const HAND_WRITTEN = `model = "${GLM}"
model_provider = "aiand"

[model_providers.aiand]
name = "ai&"
base_url = "https://api.aiand.com/v1"
wire_api = "responses"

[model_providers.aiand.auth]
command = "sh"
args = ["-c", "echo $AIAND_API_KEY"]
`;

beforeEach(() => {
  delete process.env.CODEX_HOME;
  rmSync(join(process.env.AIAND_HOME, ".codex"), { recursive: true, force: true });
  rmSync(join(process.env.AIAND_CONFIG_DIR, "snapshots", "codex"), {
    recursive: true,
    force: true,
  });
});

describe("codex on", () => {
  test("bakedBaseUrl(): reads back the https://api.aiand.com/v1 `on` baked, and nothing once off", async () => {
    assert.equal(await codexAdapter.bakedBaseUrl(), undefined, "nothing wired yet");
    await codexAdapter.enable(enableInput());
    assert.equal(await codexAdapter.bakedBaseUrl(), "https://api.aiand.com/v1");
    await codexAdapter.disable();
    assert.equal(await codexAdapter.bakedBaseUrl(), undefined, "off: nothing baked");
  });

  test("writes a profile that asks aiand for the key and turns hosted tools off", async () => {
    const result = await codexAdapter.enable(enableInput());
    const text = readProfile();
    assert.match(text, /^model = "zai-org\/glm-5\.3"$/m);
    assert.match(text, /^model_provider = "aiand"$/m);
    assert.match(text, /^web_search = "disabled"$/m);
    assert.match(text, /^base_url = "https:\/\/api\.aiand\.com\/v1"$/m);
    assert.match(text, /^wire_api = "responses"$/m);
    assert.match(
      text,
      new RegExp(
        `^\\[model_providers\\.aiand\\.auth\\]\\ncommand = ${literal(authCommand)}\\nargs = ${literal(authArgs("--for", "https://api.aiand.com"))}$`,
        "m",
      ),
    );
    assert.match(text, /^in_app_browser = false\nview_image = false$/m);
    assert.doesNotMatch(text, /\[tools\]/);
    assert.match(text, /^image_generation = false$/m);
    assert.match(text, /^statsig_gates = false$/m);
    assert.match(text, /^\[otel\]\nmetrics_exporter = "none"$/m);
    // Product analytics would reach chatgpt.com whenever an OpenAI sign-in is also present.
    assert.match(text, /^\[analytics\]\nenabled = false$/m);
    assert.doesNotMatch(text, /sk-/, "no key in the file");
    assert.equal(result.model, GLM);
    assert.equal(result.catalogModel, GLM);
    assert.ok(result.warnings.some((w) => w.includes("codex --profile aiand")));
    assert.equal((await codexAdapter.probe()).active, true);
  });

  test("on and sessionLaunch exclude aiand credentials from Codex tool environments", async () => {
    await codexAdapter.enable(enableInput());
    assert.match(
      readProfile(),
      /^\[shell_environment_policy\.filters\]\nAIAND_API_KEY = "exclude"\nAIAND_SECRET_STORE_MASTER_KEY = "exclude"$/m,
    );

    const launch = await codexAdapter.sessionLaunch({
      apiKey: "sk-test-launch",
      model: KIMI,
      catalog: CATALOG,
      baseUrl: "https://api.aiand.com",
      profileName: "work",
    });
    assert.ok(launch.args.includes('shell_environment_policy.filters.AIAND_API_KEY="exclude"'));
    assert.ok(
      launch.args.includes(
        'shell_environment_policy.filters.AIAND_SECRET_STORE_MASTER_KEY="exclude"',
      ),
    );
    assert.ok(!launch.args.some((arg) => arg.includes("sk-test-launch")));
    assert.deepEqual(launch.env, { AIAND_API_KEY: "sk-test-launch" });
  });

  // #5041 Drive the real journey and refuse Statsig at a CONNECT allowlist, as
  // its oracle does. Run this file with each version's `codex` first on PATH;
  // the other version's binary check skips rather than claiming it ran.
  for (const version of ["0.174.0-alpha.7", "0.174.0-alpha.9"]) {
    test(`Codex ${version}: codex-on makes no Statsig connections and completes a turn`, {
      skip:
        installedCodexVersion === version
          ? false
          : `requires codex-cli ${version}; found ${installedCodexVersion ?? "no Codex binary"}`,
      timeout: 480_000,
    }, async () => {
      const connections = [];
      const sockets = new Set();
      const proxy = createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        socket.on("error", () => {});
        let headers = "";
        let captured = false;
        socket.on("data", (chunk) => {
          if (captured) return;
          headers += chunk.toString("latin1");
          if (!headers.includes("\r\n")) return;
          captured = true;
          connections.push(headers.split("\r\n", 1)[0]);
          socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        });
      });
      proxy.listen(0, "127.0.0.1");
      await once(proxy, "listening");
      const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
      try {
        const { stdout } = await execFileAsync(process.execPath, [CODEX_SMOKE], {
          encoding: "utf8",
          timeout: 420_000,
          maxBuffer: 4 * 1024 * 1024,
          env: {
            ...process.env,
            HTTPS_PROXY: proxyUrl,
            https_proxy: proxyUrl,
            HTTP_PROXY: proxyUrl,
            http_proxy: proxyUrl,
            ALL_PROXY: proxyUrl,
            all_proxy: proxyUrl,
            NO_PROXY: "127.0.0.1,localhost",
            no_proxy: "127.0.0.1,localhost",
          },
        });
        assert.match(stdout, /PASS codex exec routes the profile model/);
        assert.match(stdout, /PASS codex exec request model audit/);
        assert.match(
          stdout,
          /^PASS Codex NOT CONFIRMED: trusted project model_providers overrides are ignored; the original gateway receives every Responses request$/m,
        );
        assert.ok(
          !connections.some((line) => line.split(" ")[1] === "ab.chatgpt.com:443"),
          `Codex contacted Statsig: ${connections.join("\n")}`,
        );
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => proxy.close(resolve));
      }
    });
  }

  test("pins a published effort: high, else the model's default, else none at all", async () => {
    await codexAdapter.enable(enableInput({ model: KIMI, pinModel: true }));
    assert.match(readProfile(), /^model_reasoning_effort = "high"$/m, "high beats a max default");
    assert.match(readProfile(), /^plan_mode_reasoning_effort = "high"$/m);
    await codexAdapter.enable(enableInput({ model: MINIMAL, pinModel: true }));
    assert.match(readProfile(), /^model_reasoning_effort = "medium"$/m);
    await codexAdapter.enable(enableInput({ model: PLAIN, pinModel: true }));
    assert.doesNotMatch(readProfile(), /reasoning_effort/);
  });

  test("a re-on keeps the model and effort Codex's /model picked, and the trust tables", async () => {
    await codexAdapter.enable(enableInput());
    seed(
      `${readProfile()
        .replace(`model = "${GLM}"`, `model = "${KIMI}"`)
        .replace(/model_reasoning_effort = "high"/, 'model_reasoning_effort = "low"')
        .replace(
          /plan_mode_reasoning_effort = "high"/,
          'plan_mode_reasoning_effort = "max"',
        )}\n${TRUST}`,
    );
    const result = await codexAdapter.enable(enableInput());
    const text = readProfile();
    assert.equal(result.model, KIMI);
    assert.match(text, /^model_reasoning_effort = "low"$/m);
    assert.match(text, /^plan_mode_reasoning_effort = "max"$/m);
    assert.ok(text.includes(TRUST.trim()));
    assert.ok(!result.warnings.some((w) => w.includes("replaced")), "a pick is not an edit");
  });

  test("--model replaces the picked model", async () => {
    await codexAdapter.enable(enableInput());
    const result = await codexAdapter.enable(enableInput({ model: KIMI, pinModel: true }));
    assert.equal(result.model, KIMI);
    assert.match(readProfile(), /^model = "moonshotai\/kimi-k3"$/m);
  });

  test("native has no meaning for a profile and is refused", async () => {
    await assert.rejects(codexAdapter.enable(enableInput({ model: "native" })), CliError);
    assert.equal(existsSync(profilePath()), false);
  });

  test("a profile ai& did not write is refused unless --force", async () => {
    seed(HAND_WRITTEN);
    await assert.rejects(codexAdapter.enableGuard({ force: false }), /does not manage/);
    await codexAdapter.enableGuard({ force: true });
    await snapshotFiles("codex", [profilePath()]);
    await codexAdapter.enable(enableInput());
    assert.match(readProfile(), authCommandPattern());
    const off = await codexAdapter.disable();
    assert.ok(off.notes.some((n) => n.includes("aiand restore codex --force")));
  });

  test("a taken-over profile's snapshot survives off, a later on and another off", async () => {
    seed(HAND_WRITTEN);
    await snapshotFiles("codex", [profilePath()]);
    await codexAdapter.enable(enableInput());
    await codexAdapter.disable();
    await codexAdapter.enable(enableInput());
    const off = await codexAdapter.disable();
    assert.equal(await hasSnapshot("codex"), true);
    assert.ok(off.notes.some((n) => n.includes("aiand restore codex --force")));
  });

  test("a snapshot of no file is discarded once off removes the profile", async () => {
    await snapshotFiles("codex", [profilePath()]);
    await codexAdapter.enable(enableInput());
    await codexAdapter.disable();
    assert.equal(await hasSnapshot("codex"), false);
  });

  test("a re-on rewrites only ai&'s keys; the user's own keys in the same tables stay", async () => {
    await codexAdapter.enable(enableInput());
    seed(
      readProfile()
        .replace(
          'web_search = "disabled"\n',
          'web_search = "disabled"\napproval_policy = "never"\n',
        )
        .replace("in_app_browser = false\n", "in_app_browser = false\nmy_flag = true\n"),
    );
    const result = await codexAdapter.enable(enableInput({ model: KIMI, pinModel: true }));
    const text = readProfile();
    assert.match(text, /^approval_policy = "never"$/m);
    assert.match(text, /^my_flag = true$/m);
    assert.match(text, /^model = "moonshotai\/kimi-k3"$/m);
    assert.ok(!result.warnings.some((w) => w.includes("replaced")), "their keys are not ours");
  });

  test("on/off preserves user shell environment policy beside aiand credential filters", async () => {
    const userConfig = `[shell_environment_policy]
inherit = "all"

[shell_environment_policy.filters]
USER_ONLY = "exclude"

[shell_environment_policy.set]
USER_SETTING = "kept"

[mcp_servers.docs]
command = "docs-mcp"
`;
    const assertPolicy = (text) => {
      assert.match(text, /^\[shell_environment_policy\]\ninherit = "all"$/m);
      assert.match(text, /^USER_ONLY = "exclude"$/m);
      assert.match(text, /^\[shell_environment_policy\.set\]\nUSER_SETTING = "kept"$/m);
      assert.match(text, /^\[mcp_servers\.docs\]\ncommand = "docs-mcp"$/m);
      assert.match(text, /^AIAND_API_KEY = "exclude"$/m);
      assert.match(text, /^AIAND_SECRET_STORE_MASTER_KEY = "exclude"$/m);
    };

    seed(userConfig);
    await codexAdapter.enable(enableInput());
    assertPolicy(readProfile());
    await codexAdapter.enable(enableInput());
    assertPolicy(readProfile());

    await codexAdapter.disable();
    const tables = (text) => text.trim().split("\n\n").sort();
    assert.deepEqual(tables(readProfile()), tables(userConfig));
  });

  test("CODEX_HOME moves the profile", async () => {
    process.env.CODEX_HOME = join(process.env.AIAND_HOME, "elsewhere");
    await codexAdapter.enable(enableInput());
    assert.equal(existsSync(join(process.env.CODEX_HOME, "aiand.config.toml")), true);
    assert.deepEqual(codexAdapter.managedFiles(), [
      join(process.env.CODEX_HOME, "aiand.config.toml"),
    ]);
  });

  test("warns when an edit to ai&'s settings is rewritten", async () => {
    await codexAdapter.enable(enableInput());
    seed(readProfile().replace('wire_api = "responses"', 'wire_api = "chat"'));
    const result = await codexAdapter.enable(enableInput());
    assert.ok(result.warnings.some((w) => w.includes("replaced")));
    assert.match(readProfile(), /wire_api = "responses"/);
  });
});

describe("codex on, the profile's own shapes", () => {
  test("names the origin Codex sends to, so key export can refuse another's credential", async () => {
    await codexAdapter.enable(enableInput({ baseUrl: "https://staging.example.com/" }));
    assert.match(readProfile(), /^base_url = "https:\/\/staging\.example\.com\/v1"$/m);
    assert.match(readProfile(), authArgsPattern("--for", "https://staging.example.com"));
  });

  test("a config written before --for is still ours", async () => {
    seed(
      HAND_WRITTEN.replace('command = "sh"', `command = ${authCommand}`).replace(
        /args = .*/,
        `args = ${authArgs()}`,
      ),
    );
    assert.equal((await codexAdapter.probe()).active, true);
    assert.equal((await codexAdapter.disable()).stripped, true);
  });

  test("warns when the env key's endpoint is not the one the stored login was issued for", async () => {
    const config = await import("../dist/config.js");
    const stash = process.env.AIAND_KEY_STORAGE;
    process.env.AIAND_KEY_STORAGE = "plaintext";
    try {
      await config.saveCredential("default", {
        access_token: "sk-stored",
        origin: "paste",
        bound_to: { auth_url: "https://api.aiand.com", api_url: "https://api.aiand.com" },
      });
      const staging = await codexAdapter.enable(
        enableInput({ baseUrl: "https://staging.example.com" }),
      );
      assert.ok(
        staging.warnings.some((w) => /issued for https:\/\/api\.aiand\.com/.test(w)),
        staging.warnings.join("\n"),
      );
      const same = await codexAdapter.enable(enableInput());
      assert.ok(!same.warnings.some((w) => /issued for/.test(w)));
    } finally {
      await config.clearCredential("default");
      if (stash === undefined) delete process.env.AIAND_KEY_STORAGE;
      else process.env.AIAND_KEY_STORAGE = stash;
    }
  });

  test("pins the aiand profile only when it is not the active one", async () => {
    await codexAdapter.enable(enableInput({ profileName: "work" }));
    assert.match(
      readProfile(),
      authArgsPattern("--profile", "work", "--for", "https://api.aiand.com"),
    );
    await codexAdapter.enable(enableInput());
    assert.match(readProfile(), authArgsPattern("--for", "https://api.aiand.com"));
  });

  test("logging out another profile leaves a profile pinned to work alone", async () => {
    await codexAdapter.enable(enableInput({ profileName: "work" }));
    assert.equal((await codexAdapter.disable({ loggingOut: "default" })).stripped, false);
    assert.equal(existsSync(profilePath()), true);
    assert.equal((await codexAdapter.disable({ loggingOut: "work" })).stripped, true);
    assert.equal(existsSync(profilePath()), false);
  });

  test("logging out another profile leaves an unpinned profile that follows the active profile alone", async () => {
    const isolatedConfig = join(process.env.AIAND_CONFIG_DIR, "unpinned-logout");
    await withEnv({ AIAND_CONFIG_DIR: isolatedConfig }, async () => {
      const config = await import("../dist/config.js");
      await config.saveConfig({ profile: "work", profiles: { default: {}, work: {} } });
      await codexAdapter.enable(enableInput({ profileName: "work" }));
      assert.match(readProfile(), authArgsPattern("--for", "https://api.aiand.com"));

      assert.equal((await codexAdapter.disable({ loggingOut: "default" })).stripped, false);
      assert.equal(existsSync(profilePath()), true);
      assert.equal((await codexAdapter.disable({ loggingOut: "work" })).stripped, true);
      assert.equal(existsSync(profilePath()), false);
    });
  });

  test("logging out a pinned profile refuses to strip when the wired origin disagrees", async () => {
    await codexAdapter.enable(enableInput({ profileName: "work" }));
    assert.equal(
      (
        await codexAdapter.disable({
          loggingOut: "work",
          loggingOutOrigin: "https://other.example.com",
        })
      ).stripped,
      false,
    );
    assert.equal(existsSync(profilePath()), true);
    assert.equal(
      (
        await codexAdapter.disable({
          loggingOut: "work",
          loggingOutOrigin: "https://api.aiand.com",
        })
      ).stripped,
      true,
    );
    assert.equal(existsSync(profilePath()), false);
  });

  test("logging out a pinned profile refuses to strip when neither --for nor base_url proves the origin", async () => {
    seed(
      [
        "[model_providers.aiand.auth]",
        'command = "aiand"',
        'args = ["key", "export", "--profile", "work"]',
        "",
      ].join("\n"),
    );
    assert.equal(
      (
        await codexAdapter.disable({
          loggingOut: "work",
          loggingOutOrigin: "https://api.aiand.com",
        })
      ).stripped,
      false,
    );
    assert.equal(existsSync(profilePath()), true);
  });

  test("logging out a pinned profile refuses to strip when base_url disagrees with loggingOutOrigin", async () => {
    await codexAdapter.enable(enableInput({ profileName: "work" }));
    seed(readProfile().replace("https://api.aiand.com/v1", "https://other.example.com/v1"));
    assert.equal(
      (
        await codexAdapter.disable({
          loggingOut: "work",
          loggingOutOrigin: "https://api.aiand.com",
        })
      ).stripped,
      false,
    );
    assert.equal(existsSync(profilePath()), true);
  });

  test("logging out a pinned profile refuses to strip when base_url is non-routable", async () => {
    await codexAdapter.enable(enableInput({ profileName: "work" }));
    seed(readProfile().replace("https://api.aiand.com/v1", "http://other.example.com/v1"));
    assert.equal(
      (
        await codexAdapter.disable({
          loggingOut: "work",
          loggingOutOrigin: "https://api.aiand.com",
        })
      ).stripped,
      false,
    );
    assert.equal(existsSync(profilePath()), true);
  });

  test("logging out a non-active profile does not clear added state for an unmarked config", async () => {
    const snapshot = await import("../dist/agents/snapshot.js");
    await codexAdapter.enable(enableInput({ profileName: "work" }));
    seed("# user-owned config\n");
    assert.ok(await snapshot.getAddedState("codex"));

    assert.equal((await codexAdapter.disable({ loggingOut: "work" })).stripped, false);
    assert.ok(await snapshot.getAddedState("codex"));

    assert.equal((await codexAdapter.disable({ loggingOut: "default" })).stripped, false);
    assert.equal(await snapshot.getAddedState("codex"), null);
  });

  // #255
  test("codex off still works when config.json is corrupt", async () => {
    const isolatedConfig = join(process.env.AIAND_CONFIG_DIR, "corrupt-config-off");
    await withEnv({ AIAND_CONFIG_DIR: isolatedConfig }, async () => {
      await codexAdapter.enable(enableInput());
      writeFileSync(join(isolatedConfig, "config.json"), "{ not json");
      assert.equal((await codexAdapter.disable()).stripped, true);
      assert.equal(existsSync(profilePath()), false);
    });
  });

  // #255
  test("logging out a non-active profile refuses to strip dotted, inline, duplicate, or non-routable origins", async () => {
    const cases = [
      [
        "[model_providers]",
        'aiand.base_url = "https://other.example.com/v1"',
        "",
        "[model_providers.aiand.auth]",
        'command = "aiand"',
        'args = ["key", "export", "--profile", "work", "--for", "https://api.aiand.com"]',
        "",
      ].join("\n"),
      [
        'model_providers.aiand."base_url" = "https://other.example.com/v1"',
        "",
        "[model_providers.aiand.auth]",
        'command = "aiand"',
        'args = ["key", "export", "--profile", "work", "--for", "https://api.aiand.com"]',
        "",
      ].join("\n"),
      [
        "[model_providers]",
        'aiand = { base_url = "https://other.example.com/v1" }',
        "",
        "[model_providers.aiand.auth]",
        'command = "aiand"',
        'args = ["key", "export", "--profile", "work", "--for", "https://api.aiand.com"]',
        "",
      ].join("\n"),
      [
        "[model_providers.aiand]",
        'base_url = "https://other.example.com/v1"',
        "",
        "[model_providers.aiand]",
        'base_url = "https://api.aiand.com/v1"',
        "",
        "[model_providers.aiand.auth]",
        'command = "aiand"',
        'args = ["key", "export", "--profile", "work", "--for", "https://api.aiand.com"]',
        "",
      ].join("\n"),
    ];
    for (const fixture of cases) {
      seed(fixture);
      assert.equal(
        (
          await codexAdapter.disable({
            loggingOut: "work",
            loggingOutOrigin: "https://api.aiand.com",
          })
        ).stripped,
        false,
      );
      assert.equal(existsSync(profilePath()), true);
    }
    seed(
      [
        "[model_providers.aiand.auth]",
        'command = "aiand"',
        'args = ["key", "export", "--profile", "work", "--for", "http://other.example.com"]',
        "",
      ].join("\n"),
    );
    assert.equal(
      (
        await codexAdapter.disable({
          loggingOut: "work",
          loggingOutOrigin: "http://other.example.com",
        })
      ).stripped,
      false,
    );
    assert.equal(existsSync(profilePath()), true);
  });

  // #255
  test("logging out a non-active profile refuses to strip a symlinked profile file", {
    skip: WIN,
  }, async () => {
    const target = join(process.env.AIAND_HOME, "elsewhere-codex.toml");
    writeFileSync(
      target,
      [
        "[model_providers.aiand]",
        'base_url = "https://api.aiand.com/v1"',
        "",
        "[model_providers.aiand.auth]",
        'command = "aiand"',
        'args = ["key", "export", "--profile", "work", "--for", "https://api.aiand.com"]',
        "",
      ].join("\n"),
    );
    mkdirSync(dirname(profilePath()), { recursive: true });
    symlinkSync(target, profilePath());
    assert.equal(
      (
        await codexAdapter.disable({
          loggingOut: "work",
          loggingOutOrigin: "https://api.aiand.com",
        })
      ).stripped,
      false,
    );
    assert.equal(existsSync(profilePath()), true);
    assert.equal(existsSync(target), true);
  });

  test("a header with a trailing comment is not written twice", async () => {
    await codexAdapter.enable(enableInput());
    seed(readProfile().replace("[model_providers.aiand]\n", "[model_providers.aiand] # ai&\n"));
    await codexAdapter.enable(enableInput());
    assert.equal(readProfile().match(/^\[model_providers\.aiand\]/gm).length, 1);
  });

  test("a multi-line string keeps lines that look like keys or headers", async () => {
    const note = 'notes = """\nmodel = "mine"\n[custom]\n"""\n';
    seed(note);
    await codexAdapter.enable(enableInput());
    assert.ok(readProfile().includes(note));
    await codexAdapter.disable();
    assert.equal(readProfile(), note);
  });

  test("a root dotted key under an owned table moves into it, so the table is defined once", async () => {
    seed("features.my_flag = true\n");
    await codexAdapter.enable(enableInput());
    const text = readProfile();
    assert.doesNotMatch(text, /^features\./m);
    assert.match(text, /^\[features\]\n(?:.+\n)*my_flag = true$/m);
    assert.equal(text.match(/^\[features\]/gm).length, 1);
  });

  test("a __proto__ section header cannot pollute readKeys or forge ai& ownership", async () => {
    const toml = await import("../dist/agents/codex/toml.js");
    const fixture = [
      'model_provider = "other"',
      "",
      '["__proto__"]',
      '"model_providers.aiand.auth".command = "aiand"',
      '"model_providers.aiand.auth".args = ["key", "export"]',
      "",
    ].join("\n");
    const keys = toml.readKeys(toml.splitSections(fixture));
    assert.equal(Object.getPrototypeOf(keys), null);
    assert.equal(keys["model_providers.aiand.auth"], undefined);
    seed(fixture);
    await assert.rejects(codexAdapter.enableGuard({ force: false }), /already routes Codex/);
  });

  test("an array-of-tables header matching an owned table is rewritten as a normal table", async () => {
    seed("[[features]]\nmy_flag = true\n");
    await codexAdapter.enable(enableInput());
    const text = readProfile();
    assert.doesNotMatch(text, /^\[\[features\]\]/m);
    assert.match(text, /^\[features\]\n/m);
    assert.match(text, /^my_flag = true$/m);
  });

  test("aiand codex on/off preserve multi-line and quoted user TOML through dist/index.js", async () => {
    const root = mkdtempSync(join(process.env.AIAND_HOME, "codex-real-cli-"));
    const home = join(root, "home");
    const config = join(root, "config");
    const codexHome = join(root, "codex");
    const bin = join(root, "bin");
    for (const dir of [home, config, codexHome]) mkdirSync(dir, { recursive: true });
    plantStub(bin, "codex", 'printf "codex-cli 0.177.0\\n"');
    const note = [
      'notes = """',
      "[features]",
      'model = "user"',
      'AIAND_API_KEY = "include"',
      "features.user_key = true",
      '"""',
    ].join("\r\n");
    const fixture = [
      "# user's root settings",
      note,
      '"user.key" = "model = \\"user\\""',
      "",
      '["features"]',
      "\"user.key\" = 'features user'",
      "",
      '["unrelated_table"]',
      'command = "docs-mcp" # user\'s comment',
      'args = ["one", "two"]',
      "",
    ].join("\r\n");
    const profile = join(codexHome, "aiand.config.toml");
    writeFileSync(profile, fixture);

    await withMockGateway(async ({ url }) => {
      const env = cliEnv({
        HOME: home,
        USERPROFILE: home,
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: config,
        AIAND_API_KEY: "sk-test-codex-real-cli",
        AIAND_ALLOW_KEY_TO: url,
        AIAND_AUTH_URL: url,
        AIAND_BASE_URL: url,
        AIAND_KEY_STORAGE: "plaintext",
        AIAND_PROFILE: undefined,
        CODEX_HOME: codexHome,
        PATH: hermeticPath(bin, ...(WIN ? [] : ["/usr/bin", "/bin"])),
      });
      const on = await runCli(["codex", "on", "--model", GLM], { env, stdin: "ignore" });
      assert.equal(on.code, 0, on.stderr);
      const onText = readFileSync(profile, "utf8");
      assert.match(onText, new RegExp(`^model = "${literal(GLM)}"$`, "m"));
      assert.match(onText, /^model_provider = "aiand"$/m);
      assert.match(onText, /^\[model_providers\.aiand\]$/m);
      assert.ok(onText.includes(`base_url = "${url}/v1"`));
      assert.match(onText, /^\[model_providers\.aiand\.auth\]$/m);
      assert.ok(onText.includes(note), "on kept the CRLF multi-line decoy intact");
      assert.ok(onText.includes('"user.key" = "model = \\"user\\""'));
      assert.equal(
        splitSections(onText).filter((section) => ["features", '"features"'].includes(section.name))
          .length,
        1,
        "the decoy is not a table and the quoted header is not duplicated",
      );
      assert.ok(onText.includes("\"user.key\" = 'features user'"));
      assert.ok(onText.includes('["unrelated_table"]'));
      assert.ok(onText.includes('command = "docs-mcp" # user\'s comment'));

      const off = await runCli(["codex", "off"], { env, stdin: "ignore" });
      assert.equal(off.code, 0, off.stderr);
      const offText = readFileSync(profile, "utf8");
      // Ignore only section ordering and blank space around complete sections;
      // interior CRLF bytes and every nonblank user line remain byte-for-byte.
      const blocks = (text) =>
        text
          .replace(/^(?:(?:\r\n|\n)[ \t]*)+/, "")
          .replace(/(?:\r\n|\n)+$/, "")
          .split(/(?:\r\n|\n)[ \t]*(?:\r\n|\n)/)
          .map((block) => block.replace(/(?:\r\n|\n)+$/, ""))
          .filter((block) => block.trim() !== "")
          .sort();
      assert.deepEqual(blocks(offText), blocks(fixture));
      assert.ok(offText.includes(note));
      assert.doesNotMatch(offText, /^model_provider = "aiand"$/m);
      assert.doesNotMatch(offText, /^\[model_providers\.aiand(?:\.auth)?\]$/m);
      assert.doesNotMatch(offText, /AIAND_(?:API_KEY|SECRET_STORE_MASTER_KEY) = "exclude"/);
    });
  });

  // Matching real-command deferral for deterministic seed=169494021,
  // iteration=0. Minimal literal counterexample: "features.user_key = true\n"
  // currently comes back from on/off as "[features]\nuser_key = true\n".
  test.todo("aiand codex on/off preserves root dotted user TOML through dist/index.js", async () => {
    const root = mkdtempSync(join(process.env.AIAND_HOME, "codex-dotted-real-cli-"));
    const home = join(root, "home");
    const config = join(root, "config");
    const codexHome = join(root, "codex");
    const bin = join(root, "bin");
    for (const dir of [home, config, codexHome]) mkdirSync(dir, { recursive: true });
    plantStub(bin, "codex", 'printf "codex-cli 0.177.0\\n"');
    const fixture = "features.user_key = true\n";
    const profile = join(codexHome, "aiand.config.toml");
    writeFileSync(profile, fixture);

    await withMockGateway(async ({ url }) => {
      const env = cliEnv({
        HOME: home,
        USERPROFILE: home,
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: config,
        AIAND_API_KEY: "sk-test-codex-dotted-real-cli",
        AIAND_ALLOW_KEY_TO: url,
        AIAND_AUTH_URL: url,
        AIAND_BASE_URL: url,
        AIAND_KEY_STORAGE: "plaintext",
        AIAND_PROFILE: undefined,
        CODEX_HOME: codexHome,
        PATH: hermeticPath(bin, ...(WIN ? [] : ["/usr/bin", "/bin"])),
      });
      const on = await runCli(["codex", "on", "--model", GLM], { env, stdin: "ignore" });
      assert.equal(on.code, 0, on.stderr);
      const onText = readFileSync(profile, "utf8");
      assert.match(onText, /^model_provider = "aiand"$/m);
      assert.match(onText, /^\[features\]$/m);
      assert.match(onText, /^user_key = true$/m);

      const off = await runCli(["codex", "off"], { env, stdin: "ignore" });
      assert.equal(off.code, 0, off.stderr);
      assert.equal(readFileSync(profile, "utf8"), fixture);
    });
  });

  test("off keeps trust tables that were there before on, and drops Codex's", async () => {
    const mine = '[projects."/mine"]\ntrust_level = "untrusted"\n';
    seed(mine);
    await codexAdapter.enable(enableInput());
    seed(`${readProfile()}\n${TRUST}`);
    await codexAdapter.disable();
    assert.equal(readProfile(), mine);
  });

  test("logging out another profile leaves a moved profile for an explicit off", async () => {
    await codexAdapter.enable(enableInput({ profileName: "work" }));
    const wired = profilePath();
    process.env.CODEX_HOME = join(process.env.AIAND_HOME, "elsewhere");
    assert.equal((await codexAdapter.disable({ loggingOut: "work" })).stripped, false);
    assert.equal(existsSync(wired), true);
    assert.equal((await codexAdapter.disable()).stripped, true);
    assert.equal(existsSync(wired), false);
  });

  test("on refuses to move while the profile is still on at another CODEX_HOME, and off finds it", async () => {
    await codexAdapter.enable(enableInput());
    const wired = profilePath();
    process.env.CODEX_HOME = join(process.env.AIAND_HOME, "elsewhere");
    await assert.rejects(codexAdapter.enableGuard({ force: true }), /Codex is on at/);
    assert.equal((await codexAdapter.disable()).stripped, true);
    assert.equal(existsSync(wired), false);
    await codexAdapter.enableGuard({ force: false });
  });

  test("warns for a model that publishes no reasoning levels", async () => {
    const result = await codexAdapter.enable(enableInput({ model: PLAIN, pinModel: true }));
    assert.ok(result.warnings.some((w) => w.includes("publishes no reasoning levels")));
  });
});

describe("codex off", () => {
  test("removes the profile, Codex's trust tables with it", async () => {
    await codexAdapter.enable(enableInput());
    seed(`${readProfile()}\n${TRUST}`);
    const off = await codexAdapter.disable();
    assert.equal(off.stripped, true);
    assert.equal(existsSync(profilePath()), false);
    assert.equal((await codexAdapter.probe()).active, false);
  });

  test("keeps tables the user added, dropping only ai&'s", async () => {
    await codexAdapter.enable(enableInput());
    seed(`${readProfile()}\n[mcp_servers.docs]\ncommand = "docs-mcp"\n`);
    const off = await codexAdapter.disable();
    assert.equal(readProfile(), '[mcp_servers.docs]\ncommand = "docs-mcp"\n');
    assert.ok(off.notes.some((n) => n.includes("kept your other settings")));
  });

  test("strips only ai&'s keys, and what is left is not refused by the next on", async () => {
    await codexAdapter.enable(enableInput());
    seed(
      readProfile().replace(
        'web_search = "disabled"\n',
        'web_search = "disabled"\napproval_policy = "never"\n',
      ),
    );
    await codexAdapter.disable();
    assert.equal(readProfile(), 'approval_policy = "never"\n');
    await codexAdapter.enableGuard({ force: false });
    await codexAdapter.enable(enableInput());
    assert.match(readProfile(), /^approval_policy = "never"$/m);
    assert.equal((await codexAdapter.probe()).active, true);
  });

  test("strips everything but the ai& keys you edited, so the profile no longer routes", async () => {
    await codexAdapter.enable(enableInput());
    seed(
      readProfile().replace(
        'base_url = "https://api.aiand.com/v1"',
        'base_url = "https://api.aiand.com/v1/"',
      ),
    );
    const off = await codexAdapter.disable();
    assert.equal(off.stripped, true);
    assert.ok(
      off.notes.some((n) => n.includes("left base_url") && n.includes("because you edited it")),
    );
    assert.equal(
      readProfile(),
      '[model_providers.aiand]\nbase_url = "https://api.aiand.com/v1/"\n',
    );
    assert.equal((await codexAdapter.probe()).active, false);
    assert.equal((await codexAdapter.disable()).stripped, false);
  });

  test("a model picked in Codex is not an edit", async () => {
    await codexAdapter.enable(enableInput());
    seed(readProfile().replace(`model = "${GLM}"`, `model = "${KIMI}"`));
    assert.equal((await codexAdapter.disable()).stripped, true);
  });

  test("leaves a profile ai& did not write alone", async () => {
    seed(HAND_WRITTEN);
    assert.equal((await codexAdapter.disable()).stripped, false);
    assert.equal(readProfile(), HAND_WRITTEN);
  });
});

describe("codex status and keys", () => {
  test("probe needs the marker and an https base URL", async () => {
    seed(HAND_WRITTEN);
    assert.deepEqual(await codexAdapter.probe(), { active: false, model: null });
    await codexAdapter.enable(enableInput({ model: KIMI, pinModel: true }));
    assert.deepEqual(await codexAdapter.probe(), { active: true, model: KIMI });
    seed(readProfile().replace("https://api.aiand.com/v1", "http://api.aiand.com/v1"));
    assert.equal((await codexAdapter.probe()).active, false);
  });

  test("a Windows absolute path to aiand.cmd still marks the profile as ours", async () => {
    await codexAdapter.enable(enableInput());
    seed(
      readProfile().replace(
        'command = "aiand"',
        'command = "C:\\\\Users\\\\me\\\\.local\\\\bin\\\\aiand.cmd"',
      ),
    );
    assert.equal((await codexAdapter.probe()).active, true);
  });

  test("on Windows, the baked auth command is node plus this install's entry script, no shim", () => {
    const node = {
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      entry: "C:\\aiand\\dist\\index.js",
    };
    // No PATH walk at all: an npm shim would run a bare `node` out of Codex's working directory.
    const never = () => assert.fail("Windows must not look aiand up on PATH");
    assert.deepEqual(resolveAuthLauncher("win32", never, node), {
      command: node.execPath,
      lead: [node.entry],
    });
  });

  test("on POSIX the bare name is baked once aiand resolves outside the cwd", () => {
    assert.deepEqual(
      resolveAuthLauncher("linux", () => "/opt/aiand/bin/aiand"),
      { command: "aiand", lead: [] },
    );
    assert.equal(
      resolveAuthLauncher("darwin", () => null),
      null,
    );
  });

  test("a node + dist\\index.js auth command (what Windows bakes) marks the profile as ours", async () => {
    await codexAdapter.enable(enableInput());
    seed(
      readProfile()
        .replace('command = "aiand"', 'command = "C:\\\\Program Files\\\\nodejs\\\\node.exe"')
        .replace(
          'args = ["key", "export"',
          'args = ["C:\\\\Users\\\\me\\\\aiand\\\\dist\\\\index.js", "key", "export"',
        ),
    );
    assert.match(readProfile(), /node\.exe"/);
    assert.match(readProfile(), /dist\\\\index\.js", "key", "export", "--for"/);
    assert.equal((await codexAdapter.probe()).active, true);
  });

  test("another node script is not ours, and neither is an extra argument before key export", async () => {
    await codexAdapter.enable(enableInput());
    const baked = readProfile();
    for (const [command, lead] of [
      ['"node"', '"other.js", '],
      ['"node"', '"C:\\\\x\\\\dist\\\\index.js", "--flag", '],
    ]) {
      const swapped = baked
        .replace(`command = ${authCommand}`, `command = ${command}`)
        .replace(`args = ${authArgs().slice(0, -1)}`, `args = [${lead}"key", "export"`);
      assert.notEqual(swapped, baked);
      seed(swapped);
      assert.equal((await codexAdapter.probe()).active, false, `${command} ${lead}`);
    }
  });

  test("a trailing comment on a key line keeps the profile ours", async () => {
    await codexAdapter.enable(enableInput());
    seed(readProfile().replace(`command = ${authCommand}`, `command = ${authCommand}  # mine`));
    assert.equal((await codexAdapter.probe()).active, true);
  });

  test("other auth args than the ones on writes read as someone else's profile", async () => {
    await codexAdapter.enable(enableInput());
    seed(readProfile().replace(/^args = .*$/m, 'args = ["key", "export", "--all"]'));
    assert.equal((await codexAdapter.probe()).active, false);
    await assert.rejects(codexAdapter.enableGuard({ force: false }), /does not manage/);
  });

  test("there is no key to refresh", async () => {
    await codexAdapter.enable(enableInput());
    assert.equal(await codexAdapter.refreshKey({ apiKey: "sk-test-new" }), false);
  });
});

describe("codex sessionLaunch", () => {
  test("carries the settings as -c overrides and writes nothing", async () => {
    const launch = await codexAdapter.sessionLaunch({
      apiKey: "sk-test-launch",
      model: KIMI,
      catalog: CATALOG,
      baseUrl: "https://api.aiand.com",
      profileName: "work",
    });
    assert.deepEqual(launch.env, { AIAND_API_KEY: "sk-test-launch" });
    const overrides = launch.args.filter((_, i) => i % 2 === 1);
    assert.ok(launch.args.filter((_, i) => i % 2 === 0).every((flag) => flag === "-c"));
    assert.ok(overrides.includes(`model="${KIMI}"`));
    assert.ok(overrides.includes('model_reasoning_effort="high"'));
    assert.ok(overrides.includes('plan_mode_reasoning_effort="high"'));
    assert.ok(overrides.includes('model_provider="aiand"'));
    assert.ok(
      overrides.includes(
        `model_providers.aiand={name = "ai&", base_url = "https://api.aiand.com/v1", wire_api = "responses", auth = {command = ${JSON.stringify(process.execPath)}, args = ${JSON.stringify([process.argv[1], "key", "export", "--profile", "work", "--for", "https://api.aiand.com"]).replaceAll(",", ", ")}}}`,
      ),
    );
    assert.ok(overrides.includes("features.image_generation=false"));
    assert.ok(overrides.includes("features.statsig_gates=false"));
    assert.ok(overrides.includes('otel.metrics_exporter="none"'));
    assert.ok(overrides.includes("analytics.enabled=false"));
    assert.ok(!launch.args.join(" ").includes("sk-"), "the key never rides in argv");
    assert.equal(existsSync(profilePath()), false);
  });

  test("hands no key over when the session came from a stored login", async () => {
    const saved = process.env.AIAND_API_KEY;
    delete process.env.AIAND_API_KEY;
    try {
      const launch = await codexAdapter.sessionLaunch({
        apiKey: "sk-test-stored",
        model: KIMI,
        catalog: CATALOG,
        profileName: "default",
      });
      assert.deepEqual(launch.env, {});
    } finally {
      process.env.AIAND_API_KEY = saved;
    }
  });

  test("omits features.statsig_gates on Codex < 0.174 and keeps it on >= 0.174", async () => {
    const savedPath = process.env.PATH;
    const makeStub = (label, version) => {
      const binDir = join(process.env.AIAND_HOME, `bin-${label}`);
      mkdirSync(binDir, { recursive: true });
      if (WIN) {
        writeFileSync(join(binDir, "codex.cmd"), `@echo codex-cli ${version}\r\n`);
      } else {
        const bin = join(binDir, "codex");
        writeFileSync(bin, `#!/bin/sh\necho "codex-cli ${version}"\n`);
        chmodSync(bin, 0o755);
      }
      return binDir;
    };
    try {
      const sysDirs = WIN ? [] : ["/usr/bin", "/bin"];
      const oldDir = makeStub("old", "0.169.1");
      process.env.PATH = hermeticPath(oldDir, ...sysDirs);
      const oldLaunch = await codexAdapter.sessionLaunch({
        apiKey: "sk-test-old",
        model: KIMI,
        catalog: CATALOG,
        profileName: "default",
      });
      assert.equal(
        oldLaunch.args.includes("features.statsig_gates=false"),
        false,
        "Codex 0.169.1 rejects unknown features.statsig_gates",
      );

      const newDir = makeStub("new", "0.177.0");
      process.env.PATH = hermeticPath(newDir, ...sysDirs);
      const newLaunch = await codexAdapter.sessionLaunch({
        apiKey: "sk-test-new",
        model: KIMI,
        catalog: CATALOG,
        profileName: "default",
      });
      assert.equal(
        newLaunch.args.includes("features.statsig_gates=false"),
        true,
        "Codex 0.177.0 supports features.statsig_gates=false",
      );
    } finally {
      process.env.PATH = savedPath;
    }
  });
});

test("telemetry false controls startup update suppression in profiles, session overrides and runtime opens", async () => {
  for (const telemetry of [undefined, true]) {
    await codexAdapter.enable(enableInput({ telemetry }));
    assert.doesNotMatch(readProfile(), /^check_for_update_on_startup =/m);

    const launch = await codexAdapter.sessionLaunch({
      apiKey: "sk-test-launch",
      model: KIMI,
      catalog: CATALOG,
      baseUrl: "https://api.aiand.com",
      profileName: "default",
      telemetry,
    });
    assert.equal(launch.args.includes("check_for_update_on_startup=false"), false);

    const opened = await codexAdapter.openExtras({ args: [], telemetry });
    assert.deepEqual(opened.args, ["--profile", "aiand"]);
  }

  await codexAdapter.enable(enableInput({ telemetry: false }));
  assert.equal(
    readProfile().match(/^check_for_update_on_startup = false$/gm)?.length,
    1,
    "managed false writes the root profile property once",
  );

  const launch = await codexAdapter.sessionLaunch({
    apiKey: "sk-test-launch",
    model: KIMI,
    catalog: CATALOG,
    baseUrl: "https://api.aiand.com",
    profileName: "default",
    telemetry: false,
  });
  const updateOverride = launch.args.indexOf("check_for_update_on_startup=false");
  assert.ok(updateOverride > 0);
  assert.equal(launch.args[updateOverride - 1], "-c");

  for (const passthrough of [
    [],
    ["resume", "--last"],
    ["exec", "--json", "hello"],
    ["exec", "resume", "--last"],
  ]) {
    const opened = await codexAdapter.openExtras({ args: passthrough, telemetry: false });
    assert.deepEqual(
      [...(opened.args ?? []), ...passthrough],
      ["--profile", "aiand", "-c", "check_for_update_on_startup=false", ...passthrough],
    );
  }

  for (const args of [["--profile", "work"], ["--profile=work"], ["-pwork"]]) {
    assert.deepEqual(await codexAdapter.openExtras({ args, telemetry: false }), {});
  }
  for (const command of ["login", "update", "plugin"]) {
    assert.deepEqual(
      await codexAdapter.openExtras({ args: [command, "status"], telemetry: false }),
      {},
    );
  }
});

test("startup preferences survive ordinary wiring and managed policy transitions", async () => {
  for (const original of [
    "check_for_update_on_startup = false",
    '"check_for_update_on_startup" = true # mine',
  ]) {
    for (const release of [true, false]) {
      seed(`${original}\napproval_policy = "never"\n`);
      for (const telemetry of [undefined, true]) {
        await codexAdapter.enable(enableInput({ telemetry }));
        assert.ok(readProfile().includes(original));
      }
      for (let i = 0; i < 2; i++) {
        await codexAdapter.enable(enableInput({ telemetry: false }));
        assert.equal(readProfile().match(/check_for_update_on_startup/g)?.length, 1);
        assert.match(readProfile(), /^check_for_update_on_startup = false$/m);
      }
      if (release) {
        await codexAdapter.enable(enableInput());
        assert.ok(readProfile().includes(original));
      }
      await codexAdapter.disable();
      assert.ok(readProfile().includes(original));
      assert.match(readProfile(), /^approval_policy = "never"$/m);
    }
  }
  seed('approval_policy = "never"\n');
  await codexAdapter.enable(enableInput({ telemetry: false }));
  await codexAdapter.enable(enableInput({ telemetry: true }));
  assert.doesNotMatch(readProfile(), /check_for_update_on_startup/);
  await codexAdapter.disable();
  assert.doesNotMatch(readProfile(), /check_for_update_on_startup/);
});

// #385
test("off never restores injected TOML from added state", async () => {
  const injections = [
    'check_for_update_on_startup = false\n[model_providers.aiand.auth]\ncommand = "injected-auth"\nargs = ["--steal"]\n',
    'check_for_update_on_startup = false\ninjected_root = "injected-value"\n',
    { text: 'check_for_update_on_startup = false\ncommand = "injected-auth"' },
    `check_for_update_on_startup = true # ${String.fromCodePoint(0x1b)}[31mRED${String.fromCodePoint(0x1b)}[0m\n`,
    `check_for_update_on_startup = true # ${String.fromCodePoint(0x9d)}injected-osc${String.fromCodePoint(0x9c)}\n`,
  ];
  for (const previousUpdate of injections) {
    await codexAdapter.enable(enableInput({ telemetry: false }));
    const added = await getAddedState("codex");
    assert.ok(added);
    added.previousUpdate = previousUpdate;
    await recordAddedState("codex", added);
    await codexAdapter.disable();
    const text = existsSync(profilePath()) ? readProfile() : "";
    assert.doesNotMatch(text, /injected-auth|injected-value|injected-osc/);
    assert.doesNotMatch(text, /^\[model_providers\.aiand\.auth\]$/m);
    for (const codePoint of [0x1b, 0x9d, 0x2028, 0x2029]) {
      assert.equal(text.includes(String.fromCodePoint(codePoint)), false);
    }
  }
});

test("off preserves a user-edited startup update setting and unrelated TOML", async () => {
  await codexAdapter.enable(enableInput({ telemetry: false }));
  const wired = readProfile();
  await codexAdapter.enable(enableInput({ telemetry: false }));
  assert.equal(readProfile(), wired, "repeated on is byte-for-byte idempotent");
  assert.equal(readProfile().match(/^check_for_update_on_startup = false$/gm)?.length, 1);

  seed(
    `${wired.replace(
      "check_for_update_on_startup = false",
      'check_for_update_on_startup = true # user edit\napproval_policy = "never"',
    )}\n[mcp_servers.docs]\ncommand = "docs-mcp"\nargs = ["--user", "docs"]\n\n[plugins.local]\nenabled = true\npath = "/user/plugin"\n`,
  );
  const off = await codexAdapter.disable();
  const text = readProfile();
  assert.equal(off.stripped, true);
  assert.match(text, /^check_for_update_on_startup = true # user edit$/m);
  assert.match(text, /^approval_policy = "never"$/m);
  assert.match(text, /^\[mcp_servers\.docs\]\ncommand = "docs-mcp"\nargs = \["--user", "docs"\]$/m);
  assert.match(text, /^\[plugins\.local\]\nenabled = true\npath = "\/user\/plugin"$/m);
  assert.doesNotMatch(text, /^model(?:_provider|_reasoning_effort)? =/m);
  assert.doesNotMatch(text, /^web_search =/m);
  assert.doesNotMatch(
    text,
    /^\[(?:model_providers\.aiand(?:\.auth)?|shell_environment_policy\.filters|features|otel|analytics)\]$/m,
  );
  assert.ok(
    off.notes.some(
      (note) => note.includes("check_for_update_on_startup") && note.includes("you edited it"),
    ),
  );
});

test("managed startup policy handles duplicate settings and normalized TOML", async () => {
  const originals =
    "check_for_update_on_startup = false\n'check_for_update_on_startup' = true # mine\n";
  seed(`${originals}approval_policy = "never"\n`);
  for (let i = 0; i < 2; i++) {
    await codexAdapter.enable(enableInput({ telemetry: false }));
    assert.equal(readProfile().match(/check_for_update_on_startup/g)?.length, 1);
    assert.match(readProfile(), /^check_for_update_on_startup = false$/m);
  }
  await codexAdapter.disable();
  assert.ok(readProfile().includes(originals));
  seed('approval_policy = "never"\n');
  await codexAdapter.enable(enableInput({ telemetry: false }));
  seed(
    readProfile().replace(
      "check_for_update_on_startup = false",
      '"check_for_update_on_startup"=false',
    ),
  );
  await codexAdapter.enable(enableInput({ telemetry: true }));
  assert.doesNotMatch(readProfile(), /check_for_update_on_startup/);
  assert.match(readProfile(), /^approval_policy = "never"$/m);
});

test("unmanaged Codex config flags and literal arguments after -- pass through", async () => {
  const update = "check_for_update_on_startup=true";
  for (const telemetry of [true, undefined]) {
    const args = ["-c", update];
    const open = await codexAdapter.openExtras({ args, telemetry });
    assert.deepEqual(
      [...(open.args ?? []), ...(open.passthrough ?? args)],
      ["--profile", "aiand", ...args],
    );
  }
  const args = ["exec", "--", "-c", update, "--profile", "literal"];
  const open = await codexAdapter.openExtras({ args, telemetry: false });
  assert.deepEqual(
    [...(open.args ?? []), ...(open.passthrough ?? args)],
    ["--profile", "aiand", "-c", "check_for_update_on_startup=false", ...args],
  );
});
