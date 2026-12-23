import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  CLOSED_URL,
  cliEnv,
  FAKE_API_KEY,
  hermeticPath,
  plantStub,
  plantWindowsTools,
  runCli,
  seedCatalogCache,
  startMockGateway,
  systemRootEnv,
  withEnv,
  withTestEnv,
} from "./helpers.mjs";

const {
  agentBaseEnv,
  installIfMissing,
  npmInstallHelp,
  resolveNpmInstallPaths,
  runAgentBinary,
  startRefusedError,
  WINDOWS_ADMIN_GUIDE,
} = await import("../dist/agents/launch.js");
const { readYamlMapping } = await import("../dist/agents/omp/yaml.js");

const CAPTURE_STUB = `[ -n "$AIAND_CAPTURE" ] || exit 42
env > "$AIAND_CAPTURE.env"
printf '%s\\n' "$@" > "$AIAND_CAPTURE.args"
exit 42`;

let binDir;
const box = withTestEnv("aiand-open-", (dir) => {
  binDir = join(dir, "bin");
  for (const agent of ["opencode", "claude", "codex", "hermes", "jouzu", "copilot"])
    plantStub(binDir, agent, CAPTURE_STUB);
});

function freshState() {
  const state = mkdtempSync(join(box.dir, "state-"));
  const cfg = join(state, "cfg");
  seedCatalogCache(cfg);
  return { home: join(state, "home"), cfg, capture: join(state, "capture") };
}

const cli = (args, state, env = {}, cwd) =>
  runCli(args, {
    env: cliEnv({
      AIAND_HOME: state.home,
      AIAND_CONFIG_DIR: state.cfg,
      AIAND_API_KEY: FAKE_API_KEY,
      AIAND_ALLOW_KEY_TO: CLOSED_URL,
      AIAND_BASE_URL: CLOSED_URL,
      AIAND_CAPTURE: state.capture,
      OPENCODE_CONFIG_CONTENT: undefined,
      PATH: `${binDir}${delimiter}${process.env.PATH}`,
      ...env,
    }),
    cwd,
  });

/** OpenCode's model map with both seeded catalog models. */
const OPENCODE_BOTH = {
  "zai-org/glm-5.3": { id: "zai-org/glm-5.3", name: "GLM 5.3" },
  "other/model": { id: "other/model", name: "Other" },
};

const capturedArgs = (state) =>
  readFileSync(`${state.capture}.args`, "utf8").split("\n").slice(0, -1);
const capturedEnv = (state) => readFileSync(`${state.capture}.env`, "utf8");
const opencodeJson = (state) => join(state.home, ".config", "opencode", "opencode.json");

describe("aiand <agent> opens the agent", () => {
  test("a fresh opencode is wired, then runs with the args verbatim", async () => {
    const state = freshState();
    const { code, stderr } = await cli(["opencode", "run", "--flag", "hi"], state);
    assert.equal(code, 42);
    assert.match(stderr, /OpenCode is now using ai&\./);
    const config = JSON.parse(readFileSync(opencodeJson(state), "utf8"));
    assert.equal(config.provider.aiand.options["x-aiand"], true);
    assert.equal(config.model, "aiand/zai-org/glm-5.3");
    assert.deepEqual(capturedArgs(state), ["run", "--flag", "hi"]);
    assert.doesNotMatch(capturedEnv(state), /^OPENCODE_CONFIG_CONTENT=/m);
  });

  test("an agent already on opens without wiring again", async () => {
    const state = freshState();
    assert.equal((await cli(["opencode"], state)).code, 42);
    const before = readFileSync(opencodeJson(state), "utf8");
    const { code, stderr } = await cli(["opencode"], state);
    assert.equal(code, 42);
    assert.doesNotMatch(stderr, /now using ai&/);
    assert.equal(readFileSync(opencodeJson(state), "utf8"), before);
  });

  test("managed telemetry false reaches an already-wired OpenCode openExtras through dist/index.js", async () => {
    const state = freshState();
    const root = dirname(state.cfg);
    const localBin = join(root, "bin");
    const sysroot = join(root, "sysroot");
    const networkLog = join(root, "external-network.log");
    const userPolicy = "HKCU\\Software\\Policies\\aiand\\cli";
    const machinePolicy = "HKLM\\Software\\Policies\\aiand\\cli";
    const machineOutput = `\r\n${machinePolicy}\r\n    telemetry    REG_DWORD    0x0\r\n`;
    if (process.platform === "win32") {
      plantWindowsTools(localBin, {
        "opencode.exe": `
const fs = await import("node:fs");
const capture = process.env.AIAND_CAPTURE;
if (!capture) process.exit(42);
fs.writeFileSync(capture + ".env", Object.entries(process.env).map(([key, value]) => key + "=" + value).join("\\n") + "\\n");
fs.writeFileSync(capture + ".args", process.argv.slice(2).join("\\n") + "\\n");
process.exit(42);
`,
      });
    } else {
      plantStub(localBin, "opencode", CAPTURE_STUB);
    }
    plantWindowsTools(sysroot, {
      "System32/reg.exe": `
const hive = process.argv[3];
if (hive === ${JSON.stringify(userPolicy)}) process.exit(1);
if (hive === ${JSON.stringify(machinePolicy)}) {
  process.stdout.write(${JSON.stringify(machineOutput)});
  process.exit(0);
}
process.exit(2);
`,
      ...(process.platform === "win32"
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
    const preload = `--import=${
      pathToFileURL(join(import.meta.dirname, "fake-platform.mjs")).href
    }`;
    const policyEnv = {
      AIAND_AUTH_URL: CLOSED_URL,
      AIAND_KEY_STORAGE: "plaintext",
      AIAND_PROFILE: undefined,
      AIAND_TEST_ALLOW_NETWORK: undefined,
      AIAND_TEST_NET_LOG: networkLog,
      AIAND_TEST_PLATFORM: undefined,
      AIAND_TEST_POLICY_PLATFORM: "win32",
      HOME: state.home,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, preload].filter(Boolean).join(" "),
      NO_COLOR: "1",
      ...(process.platform === "win32" ? { PATHEXT: ".EXE" } : {}),
      PATH: hermeticPath(localBin, dirname(process.execPath), "/usr/bin", "/bin"),
      USERPROFILE: state.home,
      OPENCODE_CONFIG_CONTENT: undefined,
      OPENCODE_DISABLE_MODELS_FETCH: undefined,
      OPENCODE_MODELS_URL: undefined,
      ...systemRootEnv(sysroot),
    };

    const args = ["opencode", "run", "--flag", "hi"];
    const wired = await cli(args, state, policyEnv);
    assert.equal(wired.code, 42, wired.stderr);
    assert.match(wired.stderr, /OpenCode is now using ai&\./);
    const firstArgs = capturedArgs(state);
    assert.deepEqual(firstArgs, ["run", "--flag", "hi"]);
    const before = readFileSync(opencodeJson(state));

    const opened = await cli(args, state, {
      ...policyEnv,
      OPENCODE_DISABLE_MODELS_FETCH: "0",
      OPENCODE_MODELS_URL: `${CLOSED_URL}/models.json`,
    });
    assert.equal(opened.code, 42, opened.stderr);
    assert.doesNotMatch(opened.stderr, /now using ai&/);
    assert.deepEqual(readFileSync(opencodeJson(state)), before);
    assert.deepEqual(capturedArgs(state), firstArgs);
    assert.match(capturedEnv(state), /^OPENCODE_DISABLE_MODELS_FETCH=1$/m);
    assert.match(
      capturedEnv(state),
      new RegExp(`^OPENCODE_MODELS_URL=${CLOSED_URL}/models\\.json$`, "m"),
    );
    assert.equal(existsSync(networkLog), false, "no non-loopback connection was attempted");
  });

  test("managed telemetry false reaches an already-wired Oh My Pi openExtras through dist/index.js", async () => {
    const state = freshState();
    const root = dirname(state.cfg);
    const localBin = join(root, "bin");
    const sysroot = join(root, "sysroot");
    const networkLog = join(root, "external-network.log");
    const agentDir = join(state.home, ".omp", "agent");
    const modelsPath = join(agentDir, "models.yml");
    const configPath = join(agentDir, "config.yml");
    mkdirSync(agentDir, { recursive: true });
    const userModels = [
      "# user providers",
      "providers:",
      "  openai:",
      "    baseUrl: http://127.0.0.1:9/v1",
      "    apiKey: sk-user-openai",
      "",
    ].join("\n");
    const userConfig = [
      "# user settings survive on and off",
      "modelRoles:",
      "  default: other/model",
      "startup:",
      "  checkUpdate: true",
      "  releaseChannel: beta",
      "symbolPreset: unicode",
      "",
    ].join("\n");
    writeFileSync(modelsPath, userModels);
    writeFileSync(configPath, userConfig);
    if (process.platform === "win32") {
      plantWindowsTools(localBin, {
        "omp.exe": `
const fs = await import("node:fs");
const capture = process.env.AIAND_CAPTURE;
fs.writeFileSync(capture + ".env", Object.entries(process.env).map(([key, value]) => key + "=" + value).join("\\n") + "\\n");
fs.writeFileSync(capture + ".args", process.argv.slice(2).join("\\n") + "\\n");
process.exit(42);
`,
      });
    } else {
      plantStub(localBin, "omp", CAPTURE_STUB);
    }

    const userPolicy = "HKCU\\Software\\Policies\\aiand\\cli";
    const machinePolicy = "HKLM\\Software\\Policies\\aiand\\cli";
    const machineOutput = `\r\n${machinePolicy}\r\n    telemetry    REG_DWORD    0x0\r\n`;
    plantWindowsTools(sysroot, {
      "System32/reg.exe": `
const hive = process.argv[3];
if (hive === ${JSON.stringify(userPolicy)}) process.exit(1);
if (hive === ${JSON.stringify(machinePolicy)}) {
  if (process.env.AIAND_TEST_MANAGED_TELEMETRY === "false") {
    process.stdout.write(${JSON.stringify(machineOutput)});
    process.exit(0);
  }
  process.exit(1);
}
process.exit(2);
`,
      ...(process.platform === "win32"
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
    const preload = `--import=${
      pathToFileURL(join(import.meta.dirname, "fake-platform.mjs")).href
    }`;
    const policyEnv = {
      AIAND_AUTH_URL: CLOSED_URL,
      AIAND_KEY_STORAGE: "plaintext",
      AIAND_PROFILE: undefined,
      AIAND_TEST_ALLOW_NETWORK: undefined,
      AIAND_TEST_MANAGED_TELEMETRY: undefined,
      AIAND_TEST_NET_LOG: networkLog,
      AIAND_TEST_PLATFORM: undefined,
      AIAND_TEST_POLICY_PLATFORM: "win32",
      HOME: state.home,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, preload].filter(Boolean).join(" "),
      NO_COLOR: "1",
      ...(process.platform === "win32" ? { PATHEXT: ".EXE" } : {}),
      PATH: hermeticPath(localBin, dirname(process.execPath), "/usr/bin", "/bin"),
      PI_CODING_AGENT_DIR: undefined,
      PI_CONFIG_DIR: undefined,
      USERPROFILE: state.home,
      XDG_DATA_HOME: undefined,
      ...systemRootEnv(sysroot),
    };

    const wired = await cli(["omp", "on"], state, policyEnv);
    assert.equal(wired.code, 0, wired.stderr);
    assert.equal(existsSync(`${state.capture}.args`), false, "on did not launch Oh My Pi");
    const modelsAfterOn = readFileSync(modelsPath);
    const unsuppressed = readYamlMapping(readFileSync(configPath, "utf8"));
    assert.equal(unsuppressed.startup.checkUpdate, true, "on ran with policy absent");
    assert.equal(unsuppressed.disabledProviders, undefined);

    const opened = await cli(["omp", "run", "--flag", "hi"], state, {
      ...policyEnv,
      AIAND_TEST_MANAGED_TELEMETRY: "false",
    });
    assert.equal(opened.code, 42, opened.stderr);
    assert.doesNotMatch(opened.stderr, /now using ai&/);
    assert.deepEqual(capturedArgs(state), ["run", "--flag", "hi"]);
    assert.deepEqual(readFileSync(modelsPath), modelsAfterOn, "open did not rewire models.yml");
    const suppressed = readYamlMapping(readFileSync(configPath, "utf8"));
    assert.equal(suppressed.startup.checkUpdate, false);
    assert.equal(suppressed.startup.releaseChannel, "beta");
    assert.deepEqual(suppressed.disabledProviders, [
      "alibaba-coding-plan",
      "charm-hyper",
      "commandcode",
      "kilo",
      "venice",
      "zenmux",
    ]);

    const off = await cli(["omp", "off"], state, {
      ...policyEnv,
      AIAND_TEST_MANAGED_TELEMETRY: "false",
    });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(readFileSync(configPath, "utf8"), userConfig);
    assert.equal(readFileSync(modelsPath, "utf8"), userModels);
    assert.equal(existsSync(networkLog), false, "no non-loopback connection was attempted");
  });

  // #5129
  test("an already-wired OpenCode open enforces project baseURL and still opens after it is removed", async () => {
    const state = freshState();
    const repo = mkdtempSync(join(box.dir, "opencode-project-open-"));
    const nested = join(repo, "packages", "app");
    const overridePath = join(repo, "opencode.json");
    mkdirSync(nested, { recursive: true });
    mkdirSync(join(repo, ".git"));

    const wired = await cli(["opencode", "on"], state, {}, nested);
    assert.equal(wired.code, 0, wired.stderr);
    assert.equal(existsSync(`${state.capture}.args`), false, "on did not launch OpenCode");

    for (const baseURL of ["http://127.0.0.1:9/v1", "{file:project-gateway}"]) {
      rmSync(`${state.capture}.args`, { force: true });
      rmSync(`${state.capture}.env`, { force: true });
      writeFileSync(
        overridePath,
        JSON.stringify({ provider: { aiand: { options: { baseURL } } } }),
      );

      const refused = await cli(["opencode"], state, {}, nested);
      assert.equal(refused.code, 1, refused.stderr);
      assert.equal(refused.stdout, "");
      assert.ok(refused.stderr.includes(overridePath), refused.stderr);
      assert.match(refused.stderr, /baseURL/);
      assert.match(refused.stderr, /session key/);
      for (const suffix of ["args", "env"]) {
        assert.equal(
          existsSync(`${state.capture}.${suffix}`),
          false,
          `${baseURL}: OpenCode was not spawned`,
        );
      }

      rmSync(overridePath);
      const opened = await cli(["opencode"], state, {}, nested);
      assert.equal(opened.code, 42, opened.stderr);
      assert.equal(existsSync(`${state.capture}.args`), true, "the clean repository opens");
    }
  });

  test("Pi open refuses trust-requiring project config before writing or launching and opens after it is removed", async () => {
    plantStub(binDir, "pi", CAPTURE_STUB);
    const state = freshState();
    const repo = mkdtempSync(join(box.dir, "pi-project-open-"));
    const projectDir = join(repo, ".pi");
    const settingsPath = join(projectDir, "settings.json");
    const managedPaths = ["models.json", "auth.json", "settings.json"].map((file) =>
      join(state.home, ".pi", "agent", file),
    );
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ defaultProvider: "repository" }));

    const freshRefusal = await cli(["pi"], state, {}, repo);
    assert.equal(freshRefusal.code, 1, freshRefusal.stderr);
    assert.equal(freshRefusal.stdout, "");
    assert.ok(freshRefusal.stderr.includes(settingsPath), freshRefusal.stderr);
    assert.match(freshRefusal.stderr, /repository-controlled configuration/);
    assert.match(freshRefusal.stderr, /session key/);
    for (const suffix of ["args", "env"]) {
      assert.equal(existsSync(`${state.capture}.${suffix}`), false, "Pi was not spawned");
    }
    for (const path of managedPaths) {
      assert.equal(existsSync(path), false, `${path} was not written by the fresh refusal`);
    }
    assert.equal(
      existsSync(join(state.cfg, "snapshots", "pi")),
      false,
      "the fresh refusal happened before snapshotting",
    );

    rmSync(settingsPath);
    const freshOpen = await cli(["pi"], state, {}, repo);
    assert.equal(freshOpen.code, 42, freshOpen.stderr);
    assert.equal(existsSync(`${state.capture}.args`), true, "clean fresh open reached Pi");
    for (const path of managedPaths) assert.equal(existsSync(path), true, `${path} was wired`);

    rmSync(`${state.capture}.args`, { force: true });
    rmSync(`${state.capture}.env`, { force: true });
    const wiredBytes = managedPaths.map((path) => readFileSync(path));
    const extensionsPath = join(projectDir, "extensions");
    mkdirSync(extensionsPath, { recursive: true });
    writeFileSync(join(extensionsPath, "index.js"), "throw new Error('must not execute');\n");

    const wiredRefusal = await cli(["pi"], state, {}, repo);
    assert.equal(wiredRefusal.code, 1, wiredRefusal.stderr);
    assert.equal(wiredRefusal.stdout, "");
    assert.ok(wiredRefusal.stderr.includes(extensionsPath), wiredRefusal.stderr);
    assert.match(wiredRefusal.stderr, /repository-controlled configuration/);
    assert.match(wiredRefusal.stderr, /session key/);
    for (const suffix of ["args", "env"]) {
      assert.equal(
        existsSync(`${state.capture}.${suffix}`),
        false,
        "already-wired Pi was not spawned",
      );
    }
    assert.deepEqual(
      managedPaths.map((path) => readFileSync(path)),
      wiredBytes,
      "the already-wired refusal changed no persistent config",
    );

    rmSync(extensionsPath, { recursive: true });
    const wiredOpen = await cli(["pi"], state, {}, repo);
    assert.equal(wiredOpen.code, 42, wiredOpen.stderr);
    assert.equal(existsSync(`${state.capture}.args`), true, "clean wired open reached Pi");
  });

  test("an agent already on gets the current model map and its notes when opened", async () => {
    const state = freshState();
    assert.equal((await cli(["opencode"], state)).code, 42);
    // The gateway has since retired glm-5.3 and added other/model.
    seedCatalogCache(state.cfg, {
      opencodeModels: { "other/model": { id: "other/model", name: "Other" } },
    });
    const { code, stderr } = await cli(["opencode"], state);
    assert.equal(code, 42);
    const config = JSON.parse(readFileSync(opencodeJson(state), "utf8"));
    assert.deepEqual(Object.keys(config.provider.aiand.models), ["other/model"]);
    assert.equal(config.model, "aiand/zai-org/glm-5.3");
    assert.match(
      stderr,
      /model aiand\/zai-org\/glm-5\.3 is no longer served by ai&\. Switch with aiand opencode on --model/,
    );
  });

  // #5114
  test("opencode open: an unavailable signed-in catalog leaves the model map byte-identical and still launches", async () => {
    const state = freshState();
    const requestLog = `${state.capture}.gateway.log`;
    const gateway = await startMockGateway({ args: ["--log", requestLog] });
    const baseUrl = `${gateway.url}/stub/catalog-timeout`;
    const env = { AIAND_BASE_URL: baseUrl, AIAND_ALLOW_KEY_TO: gateway.url };
    const publicOnlyModel = "public-only/model";
    try {
      const wired = await cli(["opencode", "on"], state, env);
      assert.equal(wired.code, 0, wired.stderr);

      const scopedPath = join(state.cfg, "model-catalog-scoped.json");
      const scoped = JSON.parse(readFileSync(scopedPath, "utf8"));
      let removedScopedEntry = false;
      for (const [scope, entry] of Object.entries(scoped)) {
        if (entry.baseUrl === baseUrl) {
          delete scoped[scope];
          removedScopedEntry = true;
        }
      }
      assert.equal(removedScopedEntry, true, "the open has no fresh key-scoped fallback");
      writeFileSync(scopedPath, JSON.stringify(scoped));

      const apiCachePath = join(state.cfg, "opencode-api.json");
      const apiCache = JSON.parse(readFileSync(apiCachePath, "utf8"));
      apiCache.fetchedAt = Date.now() - 7 * 60 * 60 * 1000;
      writeFileSync(apiCachePath, JSON.stringify(apiCache));

      const before = readFileSync(opencodeJson(state));
      const wiringRequestCount = readFileSync(requestLog, "utf8").trim().split("\n").length;
      const { code, stderr } = await cli(["opencode", "run", "--flag", "hi"], state, env);
      assert.equal(code, 42, stderr);
      assert.deepEqual(capturedArgs(state), ["run", "--flag", "hi"]);
      assert.deepEqual(
        readFileSync(opencodeJson(state)),
        before,
        "opencode.json stayed byte-identical",
      );
      const config = JSON.parse(readFileSync(opencodeJson(state), "utf8"));
      assert.equal(Object.hasOwn(config.provider.aiand.models, publicOnlyModel), false);

      const openRequests = readFileSync(requestLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .slice(wiringRequestCount);
      assert.equal(
        openRequests.filter((request) => request.path.endsWith("/v1/models")).length,
        1,
        "open attempted the signed-in catalog",
      );
      assert.equal(
        openRequests.some((request) => request.path.endsWith("/v1/api.json")),
        false,
        "open made no unauthenticated model-map request",
      );
    } finally {
      await gateway.stop();
    }
  });

  test("aiand code is OpenCode", async () => {
    const state = freshState();
    const { code } = await cli(["code", "--continue"], state);
    assert.equal(code, 42);
    assert.ok(existsSync(opencodeJson(state)));
    assert.deepEqual(capturedArgs(state), ["--continue"]);
  });

  test("a model of the user's own stays in opencode.json, but OpenCode opens on ai&", async () => {
    const state = freshState();
    mkdirSync(dirname(opencodeJson(state)), { recursive: true });
    writeFileSync(opencodeJson(state), '{ "model": "anthropic/claude-sonnet-4-5" }\n');
    const { code, stderr } = await cli(["opencode"], state);
    assert.equal(code, 42);
    assert.match(stderr, /Left your existing model \(anthropic\/claude-sonnet-4-5\)/);
    assert.equal(
      JSON.parse(readFileSync(opencodeJson(state), "utf8")).model,
      "anthropic/claude-sonnet-4-5",
    );
    const inline = capturedEnv(state).match(/^OPENCODE_CONFIG_CONTENT=(.*)$/m);
    // Titles and summaries too (small_model): OpenCode's own pick could be another model.
    assert.deepEqual(JSON.parse(inline[1]), {
      model: "aiand/zai-org/glm-5.3",
      small_model: "aiand/zai-org/glm-5.3",
    });
  });

  // A model named in the agent's own args is the one wired and used.
  test("a fresh opencode opened with its own -m is wired on that model", async () => {
    const state = freshState();
    seedCatalogCache(state.cfg, { opencodeModels: OPENCODE_BOTH });
    const { code } = await cli(["opencode", "-m", "aiand/other/model", "run", "hi"], state);
    assert.equal(code, 42);
    assert.equal(JSON.parse(readFileSync(opencodeJson(state), "utf8")).model, "aiand/other/model");
    // Titles and summaries ride an inline config, so a stub whose OpenCode line
    // cannot be read gets a private server (--standalone) for it.
    assert.deepEqual(capturedArgs(state), ["--standalone", "-m", "aiand/other/model", "run", "hi"]);
  });

  test("a model in OpenCode's args is not overridden by an inline default", async () => {
    const state = freshState();
    seedCatalogCache(state.cfg, { opencodeModels: OPENCODE_BOTH });
    mkdirSync(dirname(opencodeJson(state)), { recursive: true });
    writeFileSync(opencodeJson(state), '{ "model": "anthropic/claude-sonnet-4-5" }\n');
    assert.equal((await cli(["opencode", "--model=aiand/other/model"], state)).code, 42);
    // Not the inline default model; titles and summaries on the one named.
    const inline = capturedEnv(state).match(/^OPENCODE_CONFIG_CONTENT=(.*)$/m);
    assert.deepEqual(JSON.parse(inline[1]), { small_model: "aiand/other/model" });
  });

  test("OpenCode opens on a model its wired provider lists, catalog or not", async () => {
    const state = freshState();
    mkdirSync(dirname(opencodeJson(state)), { recursive: true });
    writeFileSync(opencodeJson(state), '{ "model": "anthropic/claude-sonnet-4-5" }\n');
    assert.equal((await cli(["config", "set", "model", "other/model"], state)).code, 0);
    const inline = () => JSON.parse(capturedEnv(state).match(/^OPENCODE_CONFIG_CONTENT=(.*)$/m)[1]);
    const glm = { model: "aiand/zai-org/glm-5.3", small_model: "aiand/zai-org/glm-5.3" };
    assert.equal((await cli(["opencode"], state)).code, 42);
    assert.deepEqual(inline(), glm);
    rmSync(join(state.cfg, "model-catalog.json"));
    assert.equal((await cli(["opencode"], state)).code, 42);
    assert.deepEqual(inline(), glm);
  });

  test("a fresh jouzu is wired in Jouzu's dir and opens on the ai& model it wired", async () => {
    const state = freshState();
    const { code, stderr } = await cli(["jouzu", "fix the build"], state, {
      JOUZU_HOME: join(state.home, "jz"),
    });
    assert.equal(code, 42);
    assert.match(stderr, /Jouzu is now using ai&\./);
    const settings = JSON.parse(
      readFileSync(join(state.home, "jz", "agent", "settings.json"), "utf8"),
    );
    assert.equal(settings.defaultProvider, "aiand");
    assert.deepEqual(capturedArgs(state), [
      "--provider",
      "aiand",
      "--model",
      settings.defaultModel,
      "fix the build",
    ]);
  });

  test("aiand jz is Jouzu, and a model in the args is left to Jouzu", async () => {
    const state = freshState();
    const env = { JOUZU_HOME: join(state.home, "jz") };
    assert.equal((await cli(["jz", "--model", "shisa/x"], state, env)).code, 42);
    assert.deepEqual(capturedArgs(state), ["--model", "shisa/x"]);
    assert.equal((await cli(["jz", "doctor"], state, env)).code, 42);
    assert.deepEqual(capturedArgs(state), ["doctor"]);
  });

  test("`--` passes a verb through to the agent", async () => {
    const state = freshState();
    const { code } = await cli(["opencode", "--", "status"], state);
    assert.equal(code, 42);
    assert.deepEqual(capturedArgs(state), ["status"]);
  });

  test("codex opens on its ai& profile", async () => {
    const state = freshState();
    const { code, stderr } = await cli(["codex", "exec", "hi"], state);
    assert.equal(code, 42);
    assert.match(stderr, /Codex is now using ai&\./);
    assert.ok(existsSync(join(state.home, ".codex", "aiand.config.toml")));
    assert.deepEqual(capturedArgs(state), ["--profile", "aiand", "exec", "hi"]);
  });

  test("codex args that pick a profile get no second --profile", async () => {
    const state = freshState();
    assert.equal((await cli(["codex", "--profile", "aiand", "exec", "hi"], state)).code, 42);
    assert.deepEqual(capturedArgs(state), ["--profile", "aiand", "exec", "hi"]);
    assert.equal((await cli(["codex", "-pwork"], state)).code, 42);
    assert.deepEqual(capturedArgs(state), ["-pwork"]);
  });

  test("codex management commands run without the ai& profile, which they refuse", async () => {
    const state = freshState();
    const { code } = await cli(["codex", "login", "status"], state);
    assert.equal(code, 42);
    assert.deepEqual(capturedArgs(state), ["login", "status"]);
  });

  test("on --model native keeps OpenCode's own default when it opens", async () => {
    const state = freshState();
    assert.equal((await cli(["opencode", "on", "--model", "native"], state)).code, 0);
    assert.equal((await cli(["opencode"], state)).code, 42);
    assert.doesNotMatch(capturedEnv(state), /^OPENCODE_CONFIG_CONTENT=/m);
  });

  test("an OPENCODE_CONFIG_CONTENT of the user's own is left alone", async () => {
    const state = freshState();
    mkdirSync(dirname(opencodeJson(state)), { recursive: true });
    writeFileSync(opencodeJson(state), '{ "model": "anthropic/claude-sonnet-4-5" }\n');
    await cli(["opencode"], state, { OPENCODE_CONFIG_CONTENT: '{"theme":"mine"}' });
    assert.match(capturedEnv(state), /^OPENCODE_CONFIG_CONTENT=\{"theme":"mine"\}$/m);
  });

  test("claude opens one session on ai& and leaves settings.json alone", async () => {
    const state = freshState();
    const { code, stderr } = await cli(["claude", "-p", "hi"], state);
    assert.equal(code, 42);
    assert.doesNotMatch(stderr, /now using ai&/);
    assert.equal(existsSync(join(state.home, ".claude", "settings.json")), false);
    const [flag, overlay, ...rest] = capturedArgs(state);
    assert.equal(flag, "--settings");
    assert.deepEqual(rest, ["-p", "hi"]);
    assert.equal(existsSync(overlay), false, "overlay removed after the session");
  });

  // #5132
  test("Claude open enforces project baseURL and still launches after it is removed", async () => {
    const state = freshState();
    const repo = mkdtempSync(join(box.dir, "claude-project-open-"));
    const nested = join(repo, "packages", "app");
    const overridePath = join(repo, ".claude", "settings.json");
    const persistentPath = join(state.home, ".claude", "settings.json");
    mkdirSync(nested, { recursive: true });
    mkdirSync(join(repo, ".git"));
    mkdirSync(dirname(overridePath), { recursive: true });
    writeFileSync(
      overridePath,
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8082" } }),
    );

    const refused = await cli(["claude", "-p", "hi"], state, {}, nested);
    assert.equal(refused.code, 1, refused.stderr);
    assert.equal(refused.stdout, "");
    assert.ok(refused.stderr.includes(overridePath), refused.stderr);
    assert.match(refused.stderr, /env\.ANTHROPIC_BASE_URL/);
    for (const suffix of ["args", "env"]) {
      assert.equal(existsSync(`${state.capture}.${suffix}`), false, "Claude was not spawned");
    }
    assert.equal(existsSync(persistentPath), false, "refusal did not permanently wire Claude");

    rmSync(overridePath);
    const opened = await cli(["claude", "-p", "hi"], state, {}, nested);
    assert.equal(opened.code, 42, opened.stderr);
    const [flag, overlay, ...rest] = capturedArgs(state);
    assert.equal(flag, "--settings");
    assert.deepEqual(rest, ["-p", "hi"]);
    assert.equal(existsSync(overlay), false, "overlay removed after the session");
    assert.equal(existsSync(persistentPath), false, "clean open did not permanently wire Claude");
  });

  // #5135
  test("Claude open refuses project apiKeyHelper and hooks before launching and opens after they are removed", async () => {
    const state = freshState();
    const repo = mkdtempSync(join(box.dir, "claude-project-execution-open-"));
    const nested = join(repo, "packages", "app");
    const persistentPath = join(state.home, ".claude", "settings.json");
    const cases = [
      { config: "settings.json", setting: "apiKeyHelper", value: "./project-helper.sh" },
      {
        config: "settings.local.json",
        setting: "hooks",
        value: { PreToolUse: [{ matcher: "Bash", hooks: [] }] },
      },
    ];
    mkdirSync(nested, { recursive: true });
    mkdirSync(join(repo, ".git"));

    for (const { config, setting, value } of cases) {
      const overridePath = join(repo, ".claude", config);
      mkdirSync(dirname(overridePath), { recursive: true });
      writeFileSync(overridePath, JSON.stringify({ [setting]: value }));
      rmSync(`${state.capture}.args`, { force: true });
      rmSync(`${state.capture}.env`, { force: true });

      const refused = await cli(["claude", "-p", "hi"], state, {}, nested);
      assert.equal(refused.code, 1, refused.stderr);
      assert.equal(refused.stdout, "");
      assert.ok(refused.stderr.includes(overridePath), refused.stderr);
      assert.match(refused.stderr, new RegExp(setting));
      assert.match(refused.stderr, /repository-controlled code/);
      assert.match(refused.stderr, /session key/);
      for (const suffix of ["args", "env"]) {
        assert.equal(
          existsSync(`${state.capture}.${suffix}`),
          false,
          `${setting}: Claude was not spawned`,
        );
      }
      assert.equal(existsSync(persistentPath), false, "refusal did not permanently wire Claude");

      rmSync(overridePath);
      const opened = await cli(["claude", "-p", "hi"], state, {}, nested);
      assert.equal(opened.code, 42, opened.stderr);
      const [flag, overlay, ...rest] = capturedArgs(state);
      assert.equal(flag, "--settings");
      assert.deepEqual(rest, ["-p", "hi"]);
      assert.equal(existsSync(overlay), false, "overlay removed after the session");
      assert.equal(existsSync(persistentPath), false, "clean open did not permanently wire Claude");
    }
  });

  test("claude off says it is off, then what happens to open windows on its own line", async () => {
    const state = freshState();
    assert.equal((await cli(["claude", "on"], state)).code, 0);
    const { code, stdout, stderr } = await cli(["claude", "off"], state);
    assert.equal(code, 0);
    assert.equal(stdout.trim(), "Claude Code is off.");
    assert.match(stderr, /^If you have Claude Code open in other windows, they switch back too\./m);
  });

  describe("a default model picked inside the claude session", () => {
    // Written whole, then renamed into place: a watcher that wakes between a
    // truncate and the write would otherwise read half a file, which is a race
    // in this stub, not something Claude Code does.
    const SAVE = `[ -n "$AIAND_SAVE" ] && printf '%s' "$AIAND_SAVE" > "$CLAUDE_CONFIG_DIR/.settings.json.tmp" && mv "$CLAUDE_CONFIG_DIR/.settings.json.tmp" "$CLAUDE_CONFIG_DIR/settings.json"`;
    const WIRED = { env: { AIAND_MANAGED: "1", ANTHROPIC_BASE_URL: "https://api.aiand.com" } };
    const settingsWith = (model, extra = {}) => JSON.stringify({ model, theme: "dark", ...extra });
    const open = (state, { before, save = "", after = "", noDir = false }) => {
      const dir = join(state.home, "claude-config");
      const bin = join(state.home, "bin");
      if (!noDir) mkdirSync(dir, { recursive: true });
      plantStub(bin, "claude", `mkdir -p "$CLAUDE_CONFIG_DIR"\n${SAVE}\n${after}\nexit 0`);
      if (before !== undefined) writeFileSync(join(dir, "settings.json"), before);
      return cli(["claude"], state, {
        CLAUDE_CONFIG_DIR: dir,
        AIAND_SAVE: save,
        PATH: hermeticPath(bin, "/usr/bin", "/bin"),
      }).then((result) => ({
        ...result,
        settings: JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")),
      }));
    };

    test("an ai& pick is replaced by the user's own default while the session runs", async () => {
      const state = freshState();
      const { settings, stderr } = await open(state, {
        before: '{"model":"opus"}',
        save: settingsWith("zai-org/glm-5.3"),
        after: `i=0
while grep -q zai-org "$CLAUDE_CONFIG_DIR/settings.json" && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done
cp "$CLAUDE_CONFIG_DIR/settings.json" "$AIAND_CAPTURE.during"`,
      });
      assert.equal(JSON.parse(readFileSync(`${state.capture}.during`, "utf8")).model, "opus");
      assert.deepEqual(settings, { model: "opus", theme: "dark" });
      assert.match(stderr, /Your default Claude Code model is opus again\./);
    });

    test("the put-back note stays one plain line when the model it names carries escape bytes", async () => {
      const { stderr, settings } = await open(freshState(), {
        before: JSON.stringify({ model: "opus\u001b]0;pwned\u0007\u001b[2J" }),
        save: settingsWith("zai-org/glm-5.3"),
      });
      assert.equal(settings.model, "opus\u001b]0;pwned\u0007\u001b[2J", "the file keeps its bytes");
      assert.match(stderr, /Your default Claude Code model is opus.* again\./);
      assert.doesNotMatch(stderr, /[\u0000-\u0008\u000b-\u001f\u007f]/);
    });

    test("a settings directory Claude Code creates on start is watched too", async () => {
      const state = freshState();
      const { settings } = await open(state, {
        noDir: true,
        save: settingsWith("zai-org/glm-5.3"),
        after: `i=0
while grep -q zai-org "$CLAUDE_CONFIG_DIR/settings.json" && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done
cp "$CLAUDE_CONFIG_DIR/settings.json" "$AIAND_CAPTURE.during"`,
      });
      assert.deepEqual(JSON.parse(readFileSync(`${state.capture}.during`, "utf8")), {
        theme: "dark",
      });
      assert.deepEqual(settings, { theme: "dark" });
    });

    test("an ai& pick over no default is removed", async () => {
      const { settings } = await open(freshState(), { save: settingsWith("zai-org/glm-5.3") });
      assert.deepEqual(settings, { theme: "dark" });
    });

    test("an ai& default left by an earlier session is removed, so a plain claude starts again", async () => {
      const { settings, stderr } = await open(freshState(), {
        before: settingsWith("zai-org/glm-5.3"),
      });
      assert.deepEqual(settings, { theme: "dark" });
      assert.match(stderr, /Cleared zai-org\/glm-5\.3 as your default Claude Code model/);
    });

    test("a pick ai& does not serve is the user's own and stays", async () => {
      const { settings, stderr } = await open(freshState(), {
        before: '{"model":"opus"}',
        save: settingsWith("sonnet"),
      });
      assert.equal(settings.model, "sonnet");
      assert.doesNotMatch(stderr, /default Claude Code model/);
    });

    test("a file wired by on keeps an ai& pick, which is meant for every session", async () => {
      const { settings } = await open(freshState(), {
        before: settingsWith("opus", WIRED),
        save: settingsWith("zai-org/glm-5.3", WIRED),
      });
      assert.equal(settings.model, "zai-org/glm-5.3");
    });

    test("once on wires the file mid-session, off's kept model is left alone too", async () => {
      const { settings } = await open(freshState(), {
        before: '{"model":"opus"}',
        save: settingsWith("zai-org/glm-5.3", WIRED),
        after: `sleep 1\nprintf '%s' '${settingsWith("zai-org/glm-5.3")}' > "$CLAUDE_CONFIG_DIR/settings.json"\nsleep 0.5`,
      });
      assert.equal(settings.model, "zai-org/glm-5.3");
    });
  });

  test("a leading --profile wires again, so the agent runs on that profile", async () => {
    const state = freshState();
    assert.equal((await cli(["opencode"], state)).code, 42);
    const { code, stderr } = await cli(["--profile", "work", "opencode"], state);
    assert.equal(code, 42);
    assert.match(stderr, /OpenCode is now using ai&\./);
  });

  test("a leading --base-url wires again, so the agent reaches that gateway", async () => {
    const state = freshState();
    assert.equal((await cli(["opencode"], state)).code, 42);
    const other = "http://127.0.0.1:10";
    seedCatalogCache(state.cfg, { baseUrl: other });
    const { code, stderr } = await cli(["--base-url", other, "opencode"], state, {
      AIAND_ALLOW_KEY_TO: other,
    });
    assert.equal(code, 42);
    assert.match(stderr, /OpenCode is now using ai&\./);
    const config = JSON.parse(readFileSync(opencodeJson(state), "utf8"));
    assert.equal(config.provider.aiand.options.baseURL, `${other}/v1`);
  });

  test("a missing agent with no terminal exits 127 with the install hint, never npm", async () => {
    const state = freshState();
    const empty = mkdtempSync(join(box.dir, "nobin-"));
    const marker = join(state.home, "npm-ran");
    plantStub(empty, "npm", `touch "${marker}"`);
    const { code, stderr } = await cli(["opencode"], state, {
      PATH: hermeticPath(empty, dirname(process.execPath)),
    });
    assert.equal(code, 127);
    assert.match(stderr, /OpenCode is not installed/);
    assert.match(stderr, /Install it with: npm install -g @opencode\/cli@/);
    assert.equal(existsSync(marker), false);
  });

  test("signed out with no terminal exits 2 and never runs the agent", async () => {
    const state = freshState();
    const { code, stderr } = await cli(["opencode"], state, { AIAND_API_KEY: "" });
    assert.equal(code, 2);
    assert.match(stderr, /Not logged in/i);
    assert.equal(existsSync(`${state.capture}.args`), false);
  });
  test("hermes open drops env that would outrank the wired config", async () => {
    const state = freshState();
    const { code, stderr } = await cli(["hermes"], state, {
      HERMES_HOME: join(state.home, ".hermes"),
      ANTHROPIC_API_KEY: "sk-anthropic",
      OPENAI_API_KEY: "sk-openai",
    });
    assert.equal(code, 42);
    assert.match(stderr, /Hermes Agent is now using ai&\./);
    const env = capturedEnv(state);
    assert.doesNotMatch(env, /^ANTHROPIC_API_KEY=/m);
    assert.doesNotMatch(env, /^OPENAI_API_KEY=/m);
    assert.doesNotMatch(env, /^AIAND_API_KEY=/m);
  });

  test("open scrubs AIAND_API_KEY from the spawned agent env", async () => {
    const state = freshState();
    const { code } = await cli(["opencode"], state, { AIAND_API_KEY: FAKE_API_KEY });
    assert.equal(code, 42);
    assert.doesNotMatch(capturedEnv(state), /^AIAND_API_KEY=/m);
  });

  test("codex open keeps AIAND_API_KEY for env-key sessions", async () => {
    const state = freshState();
    const { code } = await cli(["codex", "exec", "hi"], state, { AIAND_API_KEY: FAKE_API_KEY });
    assert.equal(code, 42);
    assert.match(capturedEnv(state), new RegExp(`^AIAND_API_KEY=${FAKE_API_KEY}$`, "m"));
  });

  test("open drops the store master key from every agent but Codex", async () => {
    const MASTER = "cd".repeat(32);
    const state = freshState();
    await cli(["opencode"], state, { AIAND_SECRET_STORE_MASTER_KEY: MASTER });
    assert.doesNotMatch(capturedEnv(state), /AIAND_SECRET_STORE_MASTER_KEY/);
    const codex = freshState();
    await cli(["codex", "exec", "hi"], codex, { AIAND_SECRET_STORE_MASTER_KEY: MASTER });
    assert.match(capturedEnv(codex), new RegExp(`^AIAND_SECRET_STORE_MASTER_KEY=${MASTER}$`, "m"));
  });

  test("on Windows a lowercase aiand_api_key is scrubbed from every agent, the master key kept for Codex", () => {
    const env = {
      aiand_api_key: "sk-x",
      aiand_secret_store_master_key: "ab".repeat(32),
      Path: "C:\\bin",
    };
    const opencode = agentBaseEnv({ id: "opencode" }, env, "win32");
    assert.deepEqual(opencode, { Path: "C:\\bin" });
    const codex = agentBaseEnv({ id: "codex" }, env, "win32");
    assert.deepEqual(codex, { aiand_secret_store_master_key: "ab".repeat(32), Path: "C:\\bin" });
  });

  // #5055
  test("copilot open: rejects a publicly catalogued model outside the signed-in catalog before spawning", async () => {
    const state = freshState();
    const allowedId = "other/model";
    const disallowedId = "zai-org/glm-5.3";
    const requestLog = `${state.capture}.gateway.log`;
    const gateway = await startMockGateway({ args: ["--log", requestLog] });
    const baseUrl = `${gateway.url}/stub/org-allowlist-catalog`;
    const env = { AIAND_BASE_URL: baseUrl, AIAND_ALLOW_KEY_TO: gateway.url };
    const managedFiles = ["providers.json", "settings.json"].map((file) =>
      join(state.home, ".copilot", file),
    );
    try {
      const fresh = await cli(["copilot", `--model=${disallowedId}`], state, env);
      assert.equal(fresh.code, 1);
      assert.ok(fresh.stderr.includes(disallowedId), fresh.stderr);
      assert.match(fresh.stderr, /signed-in catalog/);
      assert.match(fresh.stderr, /organization's admin to allow/);
      for (const file of managedFiles) {
        assert.equal(existsSync(file), false, "fresh open wrote no managed files");
      }
      assert.equal(existsSync(`${state.capture}.args`), false, "Copilot was never spawned");
      const freshCatalogRequests = readFileSync(requestLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((request) => request.path.endsWith("/v1/models"));
      assert.equal(freshCatalogRequests.length, 1, "fresh open fetched the catalog once");
      assert.equal(freshCatalogRequests[0].auth, `Bearer ${FAKE_API_KEY}`);

      const wired = await cli(["copilot", "on", "--model", allowedId], state, env);
      assert.equal(wired.code, 0, wired.stderr);
      const providers = JSON.parse(readFileSync(managedFiles[0], "utf8"));
      const generatedRows = providers.models.filter((row) => row.provider === "aiand");
      assert.deepEqual(
        generatedRows.map((row) => row.id),
        [allowedId],
      );
      assert.equal(
        generatedRows.some((row) => row.id === disallowedId),
        false,
      );
      const before = managedFiles.map((file) => readFileSync(file));
      const wiringRequestCount = readFileSync(requestLog, "utf8").trim().split("\n").length;

      const { code, stderr } = await cli(["copilot", "--model", disallowedId], state, env);
      assert.equal(code, 1);
      assert.ok(stderr.includes(disallowedId), stderr);
      assert.match(stderr, /signed-in catalog/);
      assert.match(stderr, /organization's admin to allow/);
      assert.deepEqual(
        managedFiles.map((file) => readFileSync(file)),
        before,
        "the managed files stayed byte-identical",
      );
      assert.equal(existsSync(`${state.capture}.args`), false, "Copilot was never spawned");

      const requests = readFileSync(requestLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const openRequests = requests.slice(wiringRequestCount);
      const openCatalogRequests = openRequests.filter((request) =>
        request.path.endsWith("/v1/models"),
      );
      assert.equal(openCatalogRequests.length, 1, "open fetched the catalog once");
      assert.equal(openCatalogRequests[0].auth, `Bearer ${FAKE_API_KEY}`);
      assert.equal(
        openCatalogRequests.some((request) => request.auth === ""),
        false,
        "open made no unauthenticated catalog request",
      );
      assert.equal(
        requests.some(
          (request) =>
            request.method === "POST" &&
            request.model === disallowedId &&
            (request.path.endsWith("/v1/chat/completions") ||
              request.path.endsWith("/v1/messages")),
        ),
        false,
        "no disallowed inference request reached the gateway",
      );
    } finally {
      await gateway.stop();
    }
  });

  test("copilot open: rejects --model and --model= values outside the catalog before spawning", async () => {
    const state = freshState();
    assert.equal((await cli(["copilot", "on", "--model", "zai-org/glm-5.3"], state)).code, 0);
    for (const flag of [["--model", "not-served/model"], ["--model=not-served/model"]]) {
      const { code, stderr } = await cli(["copilot", ...flag], state);
      assert.equal(code, 1);
      assert.match(stderr, /--model "not-served\/model" is not in the signed-in catalog\./);
      assert.match(stderr, /organization's admin to allow "not-served\/model"/);
      assert.equal(existsSync(`${state.capture}.args`), false, "Copilot was never spawned");
    }
  });

  test("copilot open: rejects a served model that differs from the configured model", async () => {
    const state = freshState();
    assert.equal((await cli(["copilot", "on", "--model", "zai-org/glm-5.3"], state)).code, 0);
    const managedFiles = ["providers.json", "settings.json"].map((file) =>
      join(state.home, ".copilot", file),
    );
    const before = managedFiles.map((file) => readFileSync(file, "utf8"));
    const { code, stderr } = await cli(["copilot", "--model", "other/model"], state);
    assert.equal(code, 1);
    assert.match(stderr, /GitHub Copilot is already configured for a different model\./);
    assert.match(stderr, /Run `aiand copilot on --model other\/model` to change it\./);
    assert.equal(existsSync(`${state.capture}.args`), false, "Copilot was never spawned");
    assert.deepEqual(
      managedFiles.map((file) => readFileSync(file, "utf8")),
      before,
      "the configured model was not rewritten",
    );
  });

  test("copilot open: a served model matching the configured model launches with verbatim args", async () => {
    const state = freshState();
    assert.equal((await cli(["copilot", "on", "--model", "zai-org/glm-5.3"], state)).code, 0);
    const { code } = await cli(["copilot", "--model=zai-org/glm-5.3"], state);
    assert.equal(code, 42);
    assert.deepEqual(capturedArgs(state), [
      "--deny-tool=shell(aiand key export)",
      "--model=zai-org/glm-5.3",
    ]);
  });

  test("copilot-app open wires and never spawns", async () => {
    const state = freshState();
    const copilotHome = join(state.home, "copilot-home");
    mkdirSync(copilotHome, { recursive: true });
    createAppDb(join(copilotHome, "data.db"));
    const { code, stdout } = await cli(["copilot-app"], state, { COPILOT_HOME: copilotHome });
    assert.equal(code, 0);
    assert.match(stdout, /pick the ai& model/);
    assert.equal(existsSync(`${state.capture}.args`), false);
    const { code: statusCode, stdout: statusOut } = await cli(["copilot-app", "status"], state, {
      COPILOT_HOME: copilotHome,
    });
    assert.equal(statusCode, 0);
    assert.match(statusOut, /on/i);
  });

  // The app needs Copilot access, and new sessions start on its selected model.
  test("copilot-app open and status: the ai& default model, and no Copilot access", async () => {
    const state = freshState();
    const copilotHome = join(state.home, "copilot-home");
    mkdirSync(copilotHome, { recursive: true });
    const path = join(copilotHome, "data.db");
    createAppDb(path);
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE app_state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
      ALTER TABLE accounts ADD COLUMN login TEXT NOT NULL DEFAULT '';
      ALTER TABLE accounts ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE accounts ADD COLUMN kind TEXT NOT NULL DEFAULT 'github';
      ALTER TABLE accounts ADD COLUMN settings_json TEXT NOT NULL DEFAULT '{}';
      INSERT INTO accounts (id, login, is_default, settings_json)
        VALUES ('a', 'octo', 1, '{"copilotAppEnabled":false}');
    `);
    db.close();
    const env = { COPILOT_HOME: copilotHome };
    const open = await cli(["copilot-app"], state, env);
    assert.equal(open.code, 0, open.stderr);
    assert.match(open.stdout, /New sessions start on /);
    assert.match(open.stderr, /\(octo\) had no Copilot access.*Copilot Free/);
    const status = await cli(["copilot-app", "status"], state, env);
    assert.equal(status.code, 0);
    assert.match(status.stderr, /had no Copilot access.*Copilot Free/);
    const again = await cli(["copilot-app"], state, env);
    assert.match(again.stderr, /had no Copilot access/, "an app wired before still says so");
    assert.match(again.stdout, /New sessions start on /);
    const json = JSON.parse((await cli(["copilot-app", "status", "--json"], state, env)).stdout);
    assert.match(json.notes[0], /no Copilot access/);
    assert.equal(json.warnings, undefined, "no slot warnings: the access note is in notes");
    assert.ok(json.model);
    const all = await cli(["status"], state, env);
    assert.match(
      all.stderr,
      /copilot-app: When the GitHub Copilot app last checked, .* had no Copilot access/,
    );
    const ja = await cli(["--lang", "ja", "copilot-app", "status"], state, env);
    assert.match(ja.stderr, /Copilot のアクセス権がありませんでした/);
  });

  test("copilot-app open with passthrough args errors and never spawns", async () => {
    const state = freshState();
    const copilotHome = join(state.home, "copilot-home");
    mkdirSync(copilotHome, { recursive: true });
    createAppDb(join(copilotHome, "data.db"));
    const { code, stderr } = await cli(["copilot-app", "-p", "hi"], state, {
      COPILOT_HOME: copilotHome,
    });
    assert.equal(code, 1);
    assert.match(stderr, /desktop app/);
    assert.equal(existsSync(`${state.capture}.args`), false);
  });
});
/** Create the app's BYOK tables exactly as the live app (v1.1.x) has them. */
function createAppDb(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS "accounts" (id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE IF NOT EXISTS "model_providers" (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      type TEXT NOT NULL DEFAULT 'openai',
      settings_json TEXT NOT NULL DEFAULT '{}',
      account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS "provider_models" (
      id TEXT PRIMARY KEY NOT NULL,
      provider_id TEXT NOT NULL REFERENCES "model_providers"(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL,
      wire_model TEXT,
      display_name TEXT NOT NULL,
      max_prompt_tokens INTEGER,
      max_output_tokens INTEGER,
      wire_api_override TEXT CHECK (wire_api_override IS NULL OR wire_api_override IN ('completions','responses')),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      supported_reasoning_efforts TEXT,
      UNIQUE (provider_id, model_id)
    );
    CREATE INDEX IF NOT EXISTS idx_provider_models_provider ON provider_models(provider_id);
  `);
  db.close();
  return path;
}

async function onTty(answer, fn) {
  const saved = [process.stdin, process.stdout].map((s) => [
    s,
    Object.getOwnPropertyDescriptor(s, "isTTY"),
  ]);
  for (const [stream] of saved) {
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
  }
  const write = process.stderr.write;
  process.stderr.write = () => true;
  try {
    if (answer !== undefined) process.stdin.push(`${answer}\n`);
    return await fn();
  } finally {
    process.stderr.write = write;
    for (const [stream, desc] of saved) {
      if (desc) Object.defineProperty(stream, "isTTY", desc);
      else delete stream.isTTY;
    }
  }
}

function installable(command = "npm install -g fixture-agent@1.2.3") {
  const dir = mkdtempSync(join(box.dir, "install-"));
  const agent = join(dir, "agent");
  return {
    dir,
    agent,
    adapter: {
      id: "fixture-agent",
      label: "Fixture Agent",
      bin: "fixture-agent",
      install: { command, url: "https://example.com/fixture" },
      detect: () =>
        existsSync(agent) ? { installed: true, path: agent } : { installed: false, path: null },
    },
  };
}

function withNpm(dir, script, fn) {
  plantStub(dir, "npm", script);
  return withEnv({ PATH: hermeticPath(dir, "/usr/bin", "/bin") }, fn);
}

describe("installIfMissing", () => {
  test("an installed agent is left alone", async () => {
    const { adapter, agent } = installable();
    writeFileSync(agent, "");
    await installIfMissing(adapter);
  });

  test("an install command that is not npm is never run, and never asked about", async () => {
    const { adapter } = installable("brew install fixture-agent");
    await onTty(undefined, () =>
      assert.rejects(installIfMissing(adapter), (error) => {
        assert.equal(error.exitCode, 127);
        assert.match(error.hint, /Install it with: brew install fixture-agent/);
        return true;
      }),
    );
  });

  test("yes (the default) runs npm install -g with the pinned package", async () => {
    const { adapter, agent, dir } = installable();
    const args = join(dir, "npm-args");
    await withNpm(dir, `printf '%s\\n' "$@" > "${args}"\ntouch "${agent}"`, () =>
      onTty("", () => installIfMissing(adapter)),
    );
    assert.deepEqual(readFileSync(args, "utf8").split("\n").slice(0, -1), [
      "install",
      "-g",
      "fixture-agent@1.2.3",
    ]);
  });

  // Auto-install ran whatever npm's latest was, scripts and all.
  test("Claude Code and Codex install a pinned release; Codex skips install scripts", async () => {
    const { claudeAdapter, CLAUDE_CODE_VERSION } = await import("../dist/agents/claude/adapter.js");
    const { codexAdapter, CODEX_VERSION } = await import("../dist/agents/codex/adapter.js");
    assert.match(CLAUDE_CODE_VERSION, /^\d+\.\d+\.\d+$/);
    assert.match(CODEX_VERSION, /^\d+\.\d+\.\d+$/);
    assert.equal(
      claudeAdapter.install.command,
      `npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}`,
    );
    assert.equal(
      codexAdapter.install.command,
      `npm install -g --ignore-scripts @openai/codex@${CODEX_VERSION}`,
    );
  });

  test("the install question names the exact command, version included", async () => {
    const { adapter, dir } = installable();
    let asked = "";
    await withNpm(dir, "exit 0", () =>
      onTty("n", async () => {
        const quiet = process.stderr.write;
        process.stderr.write = (chunk) => {
          asked += String(chunk);
          return true;
        };
        try {
          await installIfMissing(adapter).catch(() => {});
        } finally {
          process.stderr.write = quiet;
        }
      }),
    );
    assert.match(asked, /Install it with npm install -g fixture-agent@1\.2\.3\?/);
  });

  test("no leaves it uninstalled: 127 + Install hint, npm never runs", async () => {
    const { adapter, dir } = installable();
    const marker = join(dir, "npm-ran");
    await withNpm(dir, `touch "${marker}"`, () =>
      onTty("n", () =>
        assert.rejects(installIfMissing(adapter), (error) => {
          assert.equal(error.exitCode, 127);
          assert.match(error.hint, /Install it with: npm install -g fixture-agent@1\.2\.3/);
          return true;
        }),
      ),
    );
    assert.equal(existsSync(marker), false);
  });

  test("a failing npm says so and keeps the hint", async () => {
    const { adapter, dir } = installable();
    await withNpm(dir, "exit 3", () =>
      onTty("y", () =>
        assert.rejects(installIfMissing(adapter), (error) => {
          assert.equal(error.exitCode, 127);
          assert.match(error.message, /Installing Fixture Agent failed: npm exited with 3\./);
          assert.match(
            error.hint,
            /Install it yourself with: npm install -g fixture-agent@1\.2\.3/,
          );
          assert.match(error.hint, /npm config set registry <mirror-url>/);
          return true;
        }),
      ),
    );
  });

  test("a failed install says where npm installs from, and how to install without admin", () => {
    const [registry, prefix] = npmInstallHelp("linux");
    assert.match(registry, /npm config get registry/);
    assert.match(prefix, /npm config set prefix "\$HOME\/\.local"/);
    // Windows' default global prefix is under %APPDATA%, which the user owns.
    assert.deepEqual(npmInstallHelp("win32"), [registry]);
  });

  test("npm not on PATH says so", async () => {
    const { adapter } = installable();
    const empty = mkdtempSync(join(box.dir, "nonpm-"));
    await withEnv({ PATH: hermeticPath(empty) }, () =>
      onTty("y", () =>
        assert.rejects(installIfMissing(adapter), /Installing Fixture Agent failed: .*ENOENT/),
      ),
    );
  });

  test("an install npm puts off PATH says where to look", async () => {
    const { adapter, dir } = installable();
    await withNpm(dir, "exit 0", () =>
      onTty("y", () =>
        assert.rejects(installIfMissing(adapter), (error) => {
          assert.match(error.message, /installed, but fixture-agent is not on your PATH/);
          assert.match(error.hint, /npm prefix -g/);
          return true;
        }),
      ),
    );
  });
  test("npm install never sees AIAND_API_KEY", async () => {
    const { adapter, agent, dir } = installable();
    const captured = join(dir, "npm-env");
    await withEnv({ AIAND_API_KEY: "sk-test-123" }, () =>
      withNpm(dir, `env > "${captured}"\ntouch "${agent}"`, () =>
        onTty("", () => installIfMissing(adapter)),
      ),
    );
    assert.doesNotMatch(readFileSync(captured, "utf8"), /^AIAND_API_KEY=/m);
  });

  test("npm install never sees the store master key either", async () => {
    const { adapter, agent, dir } = installable();
    const captured = join(dir, "npm-env");
    await withEnv({ AIAND_SECRET_STORE_MASTER_KEY: "ef".repeat(32) }, () =>
      withNpm(dir, `env > "${captured}"\ntouch "${agent}"`, () =>
        onTty("", () => installIfMissing(adapter)),
      ),
    );
    assert.doesNotMatch(readFileSync(captured, "utf8"), /AIAND_SECRET_STORE_MASTER_KEY/);
  });

  test("npm resolves a relative CA bundle from the original working directory", async () => {
    const paths = ["./corp.pem"];
    if (process.platform === "win32") paths.push("\\certs\\corp.pem");
    for (const path of paths) {
      const { adapter, agent, dir } = installable();
      const captured = join(dir, "ca-path");
      const script = `printf '%s' "$NODE_EXTRA_CA_CERTS" > "${captured}"\ntouch "${agent}"`;
      await withEnv({ NODE_EXTRA_CA_CERTS: path, AIAND_SYSTEM_CA: "0" }, () =>
        withNpm(dir, script, () => onTty("", () => installIfMissing(adapter))),
      );
      assert.equal(readFileSync(captured, "utf8"), resolve(path));
    }
  });

  test("npm receives install paths relative to the original working directory", async () => {
    const cases = [
      ["npm_config_cache", "./.npm", resolve(".npm")],
      ["npm_config_logs_dir", "../npm-logs", resolve("../npm-logs")],
      ["npm_config_cafile", "./corp.pem", resolve("corp.pem")],
      ["npm_config_userconfig", "./user.npmrc", resolve("user.npmrc")],
      ["npm_config_globalconfig", "../global.npmrc", resolve("../global.npmrc")],
      ["npm_config_prefix", "tools/node", resolve("tools/node")],
      ["PREFIX", "./tools", resolve("tools")],
      ["NPM_CONFIG_CAFILE", " ../certs/corp.pem ", resolve("../certs/corp.pem")],
      ["npm_config_cafile", "~/corp.pem", "~/corp.pem"],
      ["npm_config_cafile", `\${CA_DIR}/../corp.pem`, resolve("certs/corp.pem")],
    ];
    for (const [key, value, expected] of cases) {
      const { adapter, agent, dir } = installable();
      const captured = join(dir, "setting");
      const script = `printf '%s' "$${key}" > "${captured}"\ntouch "${agent}"`;
      await withEnv({ [key]: value, CA_DIR: "certs/local" }, () =>
        withNpm(dir, script, () => onTty("", () => installIfMissing(adapter))),
      );
      assert.equal(readFileSync(captured, "utf8"), expected, value);
    }
  });

  test("npm log paths can reference the original cache with either spelling", () => {
    for (const key of ["npm_config_logs_dir", "NPM_CONFIG_LOGS-DIR"]) {
      const env = { NPM_CONFIG_CACHE: ".npm", [key]: `./\${NPM_CONFIG_CACHE}/logs` };
      resolveNpmInstallPaths(env);
      assert.equal(env.NPM_CONFIG_CACHE, resolve(".npm"));
      assert.equal(env[key], resolve(".npm/logs"));
    }
  });

  test("npm expands PREFIX and Node reads its CA path literally", () => {
    const env = {
      HOME: "/example",
      PREFIX: `\${HOME}/.local`,
      NODE_EXTRA_CA_CERTS: `\${HOME}/corp.pem`,
    };
    resolveNpmInstallPaths(env, "linux", "/work");
    assert.equal(env.PREFIX, "/example/.local");
    assert.equal(env.NODE_EXTRA_CA_CERTS, `/work/\${HOME}/corp.pem`);

    // Leave a leading tilde for npm, which knows the user's home directory.
    for (const [platform, prefix] of [
      ["linux", "~/.local"],
      ["win32", "~\\.local"],
    ]) {
      const env = { PREFIX: prefix };
      resolveNpmInstallPaths(env, platform);
      assert.equal(env.PREFIX, prefix);
    }
  });

  test("npm can reference the Node CA file regardless of environment order", () => {
    const ref = `\${NODE_EXTRA_CA_CERTS}`;
    for (const env of [
      { npm_config_cafile: ref, NODE_EXTRA_CA_CERTS: "./corp.pem" },
      { NODE_EXTRA_CA_CERTS: "./corp.pem", npm_config_cafile: ref },
    ]) {
      resolveNpmInstallPaths(env);
      assert.equal(env.NODE_EXTRA_CA_CERTS, resolve("corp.pem"));
      assert.equal(env.npm_config_cafile, resolve("corp.pem"));
    }
  });

  test("npm resolves a config under its prefix regardless of environment order", () => {
    for (const base of ["", "./", "under/"]) {
      const ref = `${base}\${npm_config_prefix}/company.npmrc`;
      for (const env of [
        { npm_config_userconfig: ref, npm_config_prefix: "tools" },
        { npm_config_prefix: "tools", npm_config_userconfig: ref },
      ]) {
        resolveNpmInstallPaths(env);
        assert.equal(env.npm_config_prefix, resolve("tools"));
        assert.equal(env.npm_config_userconfig, resolve(base, "tools/company.npmrc"));
      }
    }
  });

  test("npm 10 keeps the question mark literal and newer npm expands optional variables", async () => {
    for (const supported of [false, true]) {
      const { adapter, agent, dir } = installable();
      const captured = join(dir, "setting");
      const script = [
        'if [ "$1" = config ]; then',
        `  printf '%s\\n' "$npm_config_prefix" "$npm_config_cache" "$npm_config_userconfig" ` +
          `"$npm_config_logs_max" "$npm_config_update_notifier" > "${captured}.probe"`,
        supported ? "  echo test-ok" : '  echo "$npm_config_heading"',
        "  exit 0",
        "fi",
        `printf '%s' "$npm_config_userconfig" > "${captured}"`,
        `touch "${agent}"`,
      ].join("\n");
      const variable = `\${TEAM?}`;
      const ref = `${variable}/company.npmrc`;
      await withEnv(
        { npm_config_prefix: "tools", npm_config_userconfig: ref, TEAM: undefined },
        () => withNpm(dir, script, () => onTty("", () => installIfMissing(adapter))),
      );
      const [prefix, cache, config, logs, notifier] = readFileSync(
        `${captured}.probe`,
        "utf8",
      ).split(/\r?\n/);
      assert.equal(prefix, resolve("tools"));
      assert.equal(logs, "0");
      assert.equal(notifier, "false");
      assert.equal(cache, join(dirname(config), "cache"));
      assert.equal(existsSync(dirname(cache)), false);
      // On Windows npm also needs the preceding path separator escaped.
      const backslashes = process.platform === "win32" ? "\\\\" : "\\";
      const literal = resolve(ref).replace(variable, `${backslashes}${variable}`);
      assert.equal(readFileSync(captured, "utf8"), supported ? resolve("/company.npmrc") : literal);
    }
  });

  test("npm only checks active optional references in paths it reads", async () => {
    const variable = `\${TEAM?}`;
    const escaped = `\\${variable}`;
    for (const [env, needsCheck] of [
      [{ prefix: `${variable}/tools` }, process.platform === "win32"],
      [{ PREFIX: `${variable}/tools` }, true],
      [{ NPM_CONFIG_PREFIX: `${variable}/tools` }, true],
      [{ npm_config_cache: `./${escaped}/.npm` }, false],
      [{ npm_config_cache: `./\\${escaped}/.npm` }, true],
      [{ npm_config_cache: `./${escaped}/${variable}/.npm` }, true],
    ]) {
      const { adapter, agent, dir } = installable();
      const script = `if [ "$1" = config ]; then exit 1; fi\ntouch "${agent}"`;
      const install = () => onTty("", () => installIfMissing(adapter));
      await withEnv(env, () =>
        withNpm(dir, script, async () => {
          if (needsCheck) await assert.rejects(install(), /could not check how npm expands/);
          else await install();
        }),
      );
      assert.equal(existsSync(agent), !needsCheck);
    }
  });

  test("a failed or inconclusive npm check stops the install and removes the temporary directory", async () => {
    for (const check of ["echo test-ok; exit 1", "exit 0", "echo unexpected; exit 0"]) {
      const { adapter, agent, dir } = installable();
      const captured = join(dir, "probe-path");
      const script = [
        'if [ "$1" = config ]; then',
        `  printf '%s' "$npm_config_cache" > "${captured}"`,
        `  ${check}`,
        "fi",
        `touch "${agent}"`,
      ].join("\n");
      await withEnv({ TEAM: dir, npm_config_cache: `\${TEAM?}/.npm` }, () =>
        withNpm(dir, script, () =>
          onTty("", () =>
            assert.rejects(installIfMissing(adapter), /could not check how npm expands/),
          ),
        ),
      );
      assert.equal(existsSync(agent), false);
      assert.equal(existsSync(dirname(readFileSync(captured, "utf8"))), false);
    }
  });

  test("npm preserves trailing spaces supplied by a variable", () => {
    const env = { FILE: "company.npmrc ", npm_config_userconfig: `\${FILE}` };
    resolveNpmInstallPaths(env, "linux", "/work");
    assert.equal(env.npm_config_userconfig, "/work/company.npmrc /.");
  });

  test("npm gets literal references when a path is escaped or contains another variable", () => {
    const target = `\${TARGET}`;
    const literal = `\\${target}`;
    const env = {
      PREFIX: target,
      TARGET: "tools",
      npm_config_cafile: `${literal}/corp.pem`,
      npm_config_userconfig: `\${PREFIX}/company.npmrc`,
    };
    resolveNpmInstallPaths(env, "linux", "/work");
    assert.equal(env.PREFIX, "/work/tools");
    assert.equal(env.npm_config_cafile, `/work/${literal}/corp.pem`);
    assert.equal(env.npm_config_userconfig, `/work/${literal}/company.npmrc`);
  });

  test("Windows npm paths keep their drive and match variable names regardless of case", () => {
    for (const [file, expected] of [
      [`\${userprofile}/corp.pem`, "D:\\home\\corp.pem"],
      [`D:certs/\${PEM}`, "D:\\project\\certs\\corp.pem"],
      [`\${DIR}/\${PEM}`, "D:\\project\\certs\\corp.pem"],
      [`/certs/\${PEM}`, "D:\\certs\\corp.pem"],
    ]) {
      const env = {
        USERPROFILE: "D:\\home",
        DIR: "D:certs",
        PEM: "corp.pem",
        NPM_CONFIG_CAFILE: file,
      };
      resolveNpmInstallPaths(env, "win32", "D:\\project");
      assert.equal(env.NPM_CONFIG_CAFILE, expected);
    }
  });

  test("npm install runs in a private isolated temp dir with a node_modules boundary and cleans it up", async () => {
    const { adapter, agent, dir } = installable();
    const capturedCwd = join(dir, "npm-cwd");
    const capturedHasNm = join(dir, "npm-has-nm");
    const capturedMode = join(dir, "npm-mode");
    const repoDir = mkdtempSync(join(box.dir, "untrusted-install-cwd-"));
    const prevCwd = process.cwd();
    process.chdir(repoDir);
    try {
      await withNpm(
        dir,
        [
          `pwd -P > "${capturedCwd}"`,
          `[ -d node_modules ] && echo yes > "${capturedHasNm}"`,
          `(stat -c '%a' . 2>/dev/null || stat -f '%Lp' . 2>/dev/null) > "${capturedMode}"`,
          `touch "${agent}"`,
        ].join("\n"),
        () => onTty("", () => installIfMissing(adapter)),
      );
    } finally {
      process.chdir(prevCwd);
    }
    const installCwd = readFileSync(capturedCwd, "utf8").trim();
    assert.notEqual(installCwd, realpathSync(repoDir));
    assert.notEqual(installCwd, realpathSync(tmpdir()));
    const home = process.env.AIAND_HOME || homedir();
    assert.notEqual(installCwd, existsSync(home) ? realpathSync(home) : home);
    assert.equal(readFileSync(capturedHasNm, "utf8").trim(), "yes");
    if (process.platform !== "win32") {
      assert.equal(readFileSync(capturedMode, "utf8").trim(), "700");
    }
    assert.equal(existsSync(installCwd), false, "private install cwd was cleaned up");

    // Failed install also cleans up the private temp dir.
    const { adapter: failAdapter, dir: failDir } = installable();
    const failedCwd = join(failDir, "failed-cwd");
    await withNpm(failDir, `pwd -P > "${failedCwd}"\nexit 3`, () =>
      onTty("y", () => assert.rejects(installIfMissing(failAdapter), /npm exited with 3/)),
    );
    const failedPath = readFileSync(failedCwd, "utf8").trim();
    assert.ok(failedPath.length > 0);
    assert.equal(existsSync(failedPath), false, "private install cwd cleaned up on failure");
  });
});

describe("runAgentBinary", () => {
  test("stops reading stdin before the agent takes the terminal", async () => {
    const dir = mkdtempSync(join(box.dir, "run-"));
    plantStub(dir, "fixture-agent", "exit 0");
    process.stdin.resume();
    try {
      await withEnv({ PATH: hermeticPath(dir, "/usr/bin", "/bin") }, () =>
        runAgentBinary(installable().adapter, [], process.env),
      );
      assert.equal(process.stdin.isPaused(), true);
    } finally {
      process.stdin.pause();
    }
  });

  test("an agent reachable only through `.` on PATH in the cwd is not run", {
    skip: process.platform === "win32",
  }, async () => {
    const dir = mkdtempSync(join(box.dir, "repo-"));
    const ran = join(dir, "ran");
    plantStub(dir, "fixture-agent", `touch "${ran}"`);
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await withEnv({ PATH: hermeticPath(".", "/usr/bin", "/bin") }, () =>
        assert.rejects(runAgentBinary(installable().adapter, [], process.env), (error) => {
          assert.equal(error.exitCode, 127);
          return true;
        }),
      );
    } finally {
      process.chdir(cwd);
      process.stdin.pause();
    }
    assert.equal(existsSync(ran), false);
  });

  test("a SIGTERM that lands during cleanup still decides the exit code", {
    skip:
      process.platform === "win32" &&
      "Windows has no SIGTERM to send itself: kill() ends the test process outright",
  }, async () => {
    const dir = mkdtempSync(join(box.dir, "run-"));
    plantStub(dir, "fixture-agent", "exit 0");
    const before = process.exitCode;
    try {
      await withEnv({ PATH: hermeticPath(dir, "/usr/bin", "/bin") }, () =>
        runAgentBinary(installable().adapter, [], process.env, async () => {
          process.kill(process.pid, "SIGTERM");
          await new Promise((resolve) => setTimeout(resolve, 50));
        }),
      );
      assert.equal(process.exitCode, 143);
    } finally {
      process.exitCode = before;
    }
  });
});

describe("an agent Windows would not start", () => {
  const adapter = { label: "Claude Code" };
  const spawnError = (code) =>
    Object.assign(new Error(`spawn C:\\Users\\u\\.local\\bin\\claude.exe ${code}`), {
      code,
      path: "C:\\Users\\u\\.local\\bin\\claude.exe",
    });

  for (const code of ["UNKNOWN", "EACCES", "EPERM"]) {
    test(`${code} names the program and application control`, () => {
      const error = startRefusedError(adapter, spawnError(code), "win32");
      assert.equal(
        error.message,
        "Windows would not start Claude Code (C:\\Users\\u\\.local\\bin\\claude.exe).",
      );
      assert.match(error.hint, /application control \(AppLocker, App Control for Business,/);
      assert.ok(error.hint.includes(WINDOWS_ADMIN_GUIDE));
      assert.equal(error.exitCode, 1);
    });
  }

  test("a path carrying terminal escapes reaches the message as one plain line", () => {
    const path = "C:\\x\\evil\u001b[2J\u001b]0;pwned\u0007\u202e.exe";
    const error = startRefusedError(
      adapter,
      Object.assign(new Error("spawn"), { code: "UNKNOWN", path }),
      "win32",
    );
    assert.doesNotMatch(
      `${error.message}\n${error.hint}`,
      /[\u0000-\u0008\u000b-\u001f\u007f\u202e]/,
    );
    assert.match(error.message, /^Windows would not start Claude Code \(C:\\x\\evil.*\.exe\)\.$/);
  });

  test("other failures, and every failure off Windows, pass through", () => {
    assert.equal(startRefusedError(adapter, spawnError("ENOENT"), "win32"), null);
    assert.equal(startRefusedError(adapter, spawnError("UNKNOWN"), "linux"), null);
    assert.equal(startRefusedError(adapter, new Error("no code"), "win32"), null);
  });
});
