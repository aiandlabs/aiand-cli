import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, parse, sep, win32 } from "node:path";
import test from "node:test";
import { resumeHint, sakanaAdapter } from "../dist/agents/sakana/adapter.js";
import { manifestPath, sessionConfig } from "../dist/agents/sakana/config.js";
import { run } from "../dist/commands/run-agent.js";
import { saveConfig, saveCredential } from "../dist/config.js";
import {
  assertMode,
  CLOSED_URL,
  catalogModel,
  cliEnv,
  FAKE_API_KEY,
  hermeticPath,
  plantKeychainStub,
  plantStub,
  runCli,
  seedCatalogCache,
  withEnv,
  withFetch,
  withMockGateway,
  withTestEnv,
} from "./helpers.mjs";

const box = withTestEnv("aiand-sakana-test-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "config");
  const stub = join(dir, "probe.mjs");
  writeFileSync(
    stub,
    `
import {readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
const env = process.env;
const home = env.SAKANA_HOME;
const config = readFileSync(join(home, "providers.json"), "utf8");
writeFileSync(env.AIAND_CAPTURE, JSON.stringify({
  args: process.argv.slice(2), home, config, path: env.PATH,
  model: env.SAKANA_MODEL, base: env.SAKANA_BASE_URL,
  keyMatches: env.SAKANA_API_KEY === "${FAKE_API_KEY}",
  leaks: Boolean(env.AIAND_API_KEY || env.AIAND_SECRET_STORE_MASTER_KEY ||
    env.OTHER_API_TOKEN || env.ANOTHER_API_TOKEN || env.OSC7577_TOKEN),
  update: env.SAKANA_DISABLE_AUTOUPDATE,
  session: env.AIAND_AGENT_SESSION,
}));
process.exitCode = Number(env.STUB_EXIT || 0);`,
  );
  plantStub(join(dir, "bin"), "sakana", 'exec node "$STUB_PATH" "$@"');
});

function fixture(baseUrl = CLOSED_URL) {
  const dir = mkdtempSync(join(box.dir, "case-"));
  const capture = join(dir, "capture");
  return {
    capture,
    read: () => JSON.parse(readFileSync(capture, "utf8")),
    env: {
      PATH: hermeticPath(join(box.dir, "bin"), dirname(process.execPath), "/usr/bin", "/bin"),
      STUB_PATH: join(box.dir, "probe.mjs"),
      AIAND_CAPTURE: capture,
      AIAND_CONFIG_DIR: join(dir, "config"),
      AIAND_API_KEY: FAKE_API_KEY,
      AIAND_BASE_URL: baseUrl,
      AIAND_ALLOW_KEY_TO: baseUrl,
      OSC7577_TOKEN: "terminal-token",
      OTHER_API_TOKEN: "private",
      ANOTHER_API_TOKEN: "private",
      SAKANA_MODEL: "wrong/model",
      SAKANA_API_KEY: "wrong-key",
      SAKANA_BASE_URL: "https://wrong.invalid",
      SAKANA_HOME: join(dir, "real"),
    },
  };
}

test("bare open uses the signed-in catalog, isolates routing and cleans up on failure", async () => {
  await withMockGateway(async ({ url }) => {
    const base = `${url}/stub/org-allowlist-catalog`;
    const { env, read } = fixture(base);
    mkdirSync(env.SAKANA_HOME);
    const original = join(env.SAKANA_HOME, "providers.json");
    const providers = JSON.stringify({
      providers: [
        { env_keys: { api_key: "OTHER_API_TOKEN" } },
        { env_keys: { api_key: "ANOTHER_API_TOKEN" } },
      ],
    });
    writeFileSync(original, providers);
    const { code, stderr, stdout } = await runCli(["sakana"], {
      env: cliEnv({ ...env, STUB_EXIT: "42" }),
    });
    assert.equal(code, 42, stderr);
    const result = read();
    assert.equal(result.base, `${base}/v1`);
    assert.equal(result.model, "other/model");
    assert.equal(result.keyMatches, true);
    assert.equal(result.leaks, false);
    assert.equal(result.session, "1");
    assert.equal(result.update, "1");
    assert.deepEqual(result.args, ["--no-web-search"]);
    assert.ok(![result.config, stdout, stderr].some((value) => value.includes(FAKE_API_KEY)));
    const [provider] = JSON.parse(result.config).providers;
    assert.equal(provider.base_url, result.base);
    assert.deepEqual(Object.keys(provider.model_override), ["other/model"]);
    assert.equal(existsSync(result.home), false);
    assert.equal(readFileSync(original, "utf8"), providers);
    assert.equal(existsSync(join(env.AIAND_CONFIG_DIR, "wired.json")), false);
  });
});

test("only headless sessions can run with a device model allowlist", async () => {
  const { env, read } = fixture();
  seedCatalogCache(env.AIAND_CONFIG_DIR, {
    models: [
      catalogModel("other/blocked"),
      catalogModel("other/audio", { capabilities: ["audio"] }),
      catalogModel("other/model", {
        reasoning_efforts: ["low", "high", "max"],
        reasoning_effort_default: "high",
      }),
      catalogModel("another/model"),
    ],
  });
  await withEnv(env, async () => {
    const policy = async () => ({
      settings: { allowedModels: ["other/model", "another/model"] },
      sources: { allowedModels: "policy" },
    });
    await assert.rejects(
      run(["sakana", "--", "--model=other/blocked"], policy),
      /does not allow model/,
    );
    for (const args of [[], ["resume", "--last"], ["-C", "exec"], ["--engine", "exec"]]) {
      await assert.rejects(run(["sakana", "--", ...args], policy), /cannot enforce/);
    }
    assert.equal(existsSync(env.AIAND_CAPTURE), false);
    await run(["sakana", "--", "-p", "install"], policy);
    assert.deepEqual(read().args, ["--no-web-search", "-p", "install"]);
    await run(
      ["sakana", "--", "exec", "--model=aiand/other/model", "--no-web-search", "install"],
      policy,
    );
  });
  const result = read();
  assert.equal(result.model, "other/model");
  assert.deepEqual(result.args, ["exec", "--no-web-search", "install"]);
  assert.deepEqual(JSON.parse(result.config).providers[0].model_override, {
    "other/model": { is_representative: true, reasoning_efforts: ["high", "low", "max"] },
    "another/model": { is_representative: true, reasoning_efforts: [] },
    "other/blocked": { disabled: true },
    "other/audio": { disabled: true },
  });
  assert.equal(existsSync(result.home), false);
});

test("profile default and skills survive a session without importing credentials or saved picks", {
  skip: process.platform === "win32",
}, async () => {
  const { env } = fixture();
  const home = env.SAKANA_HOME;
  mkdirSync(join(home, "skills"), { recursive: true });
  writeFileSync(join(home, "config.toml"), "[runtime.context]\n");
  writeFileSync(join(home, "credentials.json"), "private");
  writeFileSync(join(home, "state.json"), "user pick");
  await withEnv(env, async () => {
    const session = await sakanaAdapter.sessionLaunch({
      catalog: [catalogModel("one"), catalogModel("two")],
      profileModel: "two",
      apiKey: FAKE_API_KEY,
    });
    const dir = session.env.SAKANA_HOME;
    try {
      assert.equal(session.env.SAKANA_MODEL, "two");
      assertMode(dir, 0o700);
      assertMode(join(dir, "providers.json"), 0o600);
      assert.equal(existsSync(join(dir, "credentials.json")), false);
      assert.equal(session.env.SAKANA_API_KEY, FAKE_API_KEY);
      writeFileSync(join(dir, "sessions.db"), "first session");
      writeFileSync(join(dir, "trusted_repos.json"), '["project-signature"]');
      assert.equal(existsSync(join(dir, "state.json")), false);
      assert.equal(existsSync(join(dir, "skills")), true);
      assert.equal(readFileSync(join(dir, "config.toml"), "utf8"), "[runtime.context]\n");
    } finally {
      await session.cleanup();
    }
    assert.equal(existsSync(dir), false);
    assert.equal(readFileSync(join(home, "state.json"), "utf8"), "user pick");
    assert.equal(readFileSync(join(home, "credentials.json"), "utf8"), "private");
    assert.equal(readFileSync(join(home, "sessions.db"), "utf8"), "first session");
    const resume = await sakanaAdapter.sessionLaunch({
      catalog: [catalogModel("one")],
      apiKey: FAKE_API_KEY,
      args: ["resume", "--last"],
    });
    try {
      assert.deepEqual(
        JSON.parse(readFileSync(join(resume.env.SAKANA_HOME, "trusted_repos.json"), "utf8")),
        ["project-signature"],
      );
      assert.equal(
        readFileSync(join(resume.env.SAKANA_HOME, "sessions.db"), "utf8"),
        "first session",
      );
    } finally {
      await resume.cleanup();
    }
  });
});

test("Sakana opens and runs scripts with the saved login without asking for the key again", async () => {
  await withMockGateway(async ({ url }) => {
    const { env, read } = fixture(url);
    const signedIn = cliEnv({
      ...env,
      AIAND_API_KEY: undefined,
      AIAND_AUTH_URL: url,
      AIAND_KEY_STORAGE: "file",
      AIAND_SECRET_STORE_MASTER_KEY: "ab".repeat(32),
      OTHER_API_TOKEN: undefined,
      ANOTHER_API_TOKEN: undefined,
    });
    const login = await runCli(["login", "--with-token"], {
      env: signedIn,
      input: `${FAKE_API_KEY}\n`,
    });
    assert.equal(login.code, 0, login.stderr);

    const tty = new URL("./fake-tty.mjs", import.meta.url).href;
    const interactive = {
      ...signedIn,
      AIAND_TEST_FAKE_TTY_STDIN: "1",
      NODE_OPTIONS: `${signedIn.NODE_OPTIONS ?? ""} --import=${tty}`,
    };
    for (const args of [[], ["exec", "Say hi"]]) {
      const { code, stdout, stderr } = await runCli(["sakana", ...args], {
        env: args.length ? signedIn : interactive,
      });
      assert.equal(code, 0, stderr);
      assert.doesNotMatch(stdout + stderr, /\[y\/N\]/i);
      const result = read();
      assert.equal(result.keyMatches, true);
      assert.equal(result.leaks, false);
      assert.deepEqual(result.args, ["--no-web-search", ...args]);
      assert.ok(![result.config, stdout, stderr].some((value) => value.includes(FAKE_API_KEY)));
      assert.equal(existsSync(result.home), false);
    }
  });
});

test("switching profiles during key refresh keeps the original catalog and endpoint", async () => {
  const { env, read } = fixture();
  const profiles = {
    work: { apiUrl: CLOSED_URL, authUrl: CLOSED_URL },
    other: { apiUrl: "https://other.invalid" },
  };
  delete env.AIAND_API_KEY;
  delete env.AIAND_BASE_URL;
  await withEnv({ ...env, AIAND_KEY_STORAGE: "file" }, async () => {
    await saveConfig({ profile: "work", profiles });
    await saveCredential("work", {
      origin: "device",
      access_token: "sk-before-refresh",
      refresh_token: "rt-before-refresh",
      expires_at: 1,
    });
    const requests = [];
    await withFetch(
      async (url) => {
        requests.push(String(url));
        if (String(url).endsWith("/auth/device/token")) {
          await saveConfig({ profile: "other", profiles });
          return Response.json({
            access_token: FAKE_API_KEY,
            refresh_token: "rt-after-refresh",
            expires_in: 864000,
            token_type: "Bearer",
          });
        }
        return Response.json({ data: [catalogModel("one")] });
      },
      () => run(["sakana"]),
    );
    assert.deepEqual(requests, [`${CLOSED_URL}/auth/device/token`, `${CLOSED_URL}/v1/models`]);
    assert.equal(read().base, `${CLOSED_URL}/v1`);
    assert.equal(read().keyMatches, true);
  });
});

test("Sakana and its startup helpers skip project executables on PATH", {
  skip: process.platform === "win32",
}, async () => {
  const { env, read } = fixture();
  seedCatalogCache(env.AIAND_CONFIG_DIR);
  const cwd = mkdtempSync(join(box.dir, "cwd-"));
  const project = mkdtempSync(join(box.dir, "workspace-"));
  const bin = join(project, "node_modules", ".bin");
  plantStub(bin, "sakana", "exit 37");
  plantStub(bin, "which", 'echo called > "$AIAND_CAPTURE.which"\nexit 1');
  const alias = join(box.dir, "linked-bin");
  symlinkSync(bin, alias);
  const path = [cwd, bin, alias, env.PATH].join(delimiter);
  for (const args of [["-C", project], [`--cwd=${project}`], ["--cd", project], [`-C${project}`]]) {
    const result = await runCli(["sakana", ...args], { cwd, env: cliEnv({ ...env, PATH: path }) });
    assert.equal(existsSync(`${env.AIAND_CAPTURE}.which`), false);
    assert.equal(result.code, 0, result.stderr);
    const entries = read().path.split(delimiter);
    for (const dir of [cwd, bin, alias]) assert.ok(!entries.includes(dir), dir);
  }
});

test("Sakana reads a saved login only through the system keychain helper", {
  skip: process.platform === "win32",
}, async () => {
  await withMockGateway(async ({ url }) => {
    const { env, read, capture } = fixture(url);
    const trusted = join(dirname(capture), "trusted");
    plantKeychainStub(trusted);
    const signedIn = cliEnv({
      ...env,
      AIAND_API_KEY: undefined,
      AIAND_AUTH_URL: url,
      AIAND_KEY_STORAGE: "keychain",
      AIAND_TEST_KEYCHAIN_DIR: join(dirname(capture), "keychain"),
      PATH: [trusted, env.PATH].join(delimiter),
    });
    const login = await runCli(["login", "--with-token"], {
      env: signedIn,
      input: `${FAKE_API_KEY}\n`,
    });
    assert.equal(login.code, 0, login.stderr);
    const cwd = join(dirname(capture), "project");
    const bin = join(cwd, "bin");
    const helper = process.platform === "darwin" ? "security" : "secret-tool";
    plantStub(bin, helper, 'echo called > "$AIAND_CAPTURE.called"\nexit 1');
    const result = await runCli(["run-agent", "sakana", "--", "exec", "test"], {
      cwd,
      env: { ...signedIn, PATH: [bin, signedIn.PATH].join(delimiter) },
    });
    assert.equal(existsSync(`${capture}.called`), false);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(read().keyMatches, true);
  });
});

test("resume guidance preserves the account without printing the key", async () => {
  await withEnv({ AIAND_API_KEY: undefined }, async () => {
    assert.match(resumeHint("work"), /profile \(work\).*directory and permission flags/);
  });
  await withEnv({ AIAND_API_KEY: FAKE_API_KEY }, async () => {
    const hint = resumeHint("work");
    assert.match(hint, /AIAND_API_KEY, endpoint, directory and permission flags/);
    assert.ok(!hint.includes(FAKE_API_KEY));
  });
});

test("a scoped agent home also protects the native provider's key", async () => {
  const { env, read } = fixture();
  seedCatalogCache(env.AIAND_CONFIG_DIR);
  const home = join(env.SAKANA_HOME, "native");
  const scoped = join(env.SAKANA_HOME, "scoped");
  delete env.SAKANA_HOME;
  for (const [root, name] of [
    [home, "OTHER_API_TOKEN"],
    [scoped, "ANOTHER_API_TOKEN"],
  ]) {
    mkdirSync(join(root, ".sakana"), { recursive: true });
    writeFileSync(
      join(root, ".sakana", "providers.json"),
      JSON.stringify({
        providers: [{ env_keys: { api_key: name } }],
      }),
    );
  }
  const { code, stderr } = await runCli(["sakana"], {
    env: cliEnv({ ...env, HOME: home, USERPROFILE: home, AIAND_HOME: scoped }),
  });
  assert.equal(code, 0, stderr);
  assert.equal(read().leaks, false);
});

test("tool and middleware paths keep resolving from the original Sakana home", async () => {
  const { env } = fixture();
  const home = env.SAKANA_HOME;
  mkdirSync(home);
  const config = join(home, "config.toml");
  const text = `[runtime.middleware]
manifests = ["../middleware/manifest.toml"]
[runtime.wasm_tools]
manifests = [
  './tools/weather/manifest.toml', # local
  "/opt/calendar/manifest.toml",
]
`;
  writeFileSync(config, text);
  await withEnv(env, async () => {
    const input = { apiKey: FAKE_API_KEY, catalog: [catalogModel("one")] };
    const launch = await sakanaAdapter.sessionLaunch(input);
    try {
      const result = readFileSync(join(launch.env.SAKANA_HOME, "config.toml"), "utf8");
      assert.ok(result.includes(JSON.stringify(home + sep + "./tools/weather/manifest.toml")));
      assert.ok(result.includes(JSON.stringify(home + sep + "../middleware/manifest.toml")));
      assert.ok(result.includes(JSON.stringify(parse(home).root + "opt/calendar/manifest.toml")));
      assert.equal(readFileSync(config, "utf8"), text);
    } finally {
      await launch.cleanup();
    }
    writeFileSync(config, "[runtime.wasm_tools]\nmanifests = [unquoted]");
    await assert.rejects(sakanaAdapter.sessionLaunch(input), /quoted paths/);
  });
});

test("a rooted Windows path keeps the original drive or network share", () => {
  const path = "/tools/manifest.toml";
  assert.equal(manifestPath("D:\\Sakana", path, win32), "D:\\tools/manifest.toml");
  assert.equal(
    manifestPath("\\\\host\\share\\Sakana", path, win32),
    "\\\\host\\share\\tools/manifest.toml",
  );
  assert.equal(
    manifestPath("D:\\Sakana", "E:/tools/manifest.toml", win32),
    "E:/tools/manifest.toml",
  );
});

test("inline tables and quoted manifest keys cannot load tools from the temp directory", async () => {
  const home = mkdtempSync(join(box.dir, "inline-"));
  const config = join(home, "config.toml");
  const example = 'label = \'manifests = ["example"]\' # manifests = ["comment"]';
  for (const key of [
    "manifests",
    '"manifests"',
    "'manifests'",
    '"\\u006danifests"',
    '"\\U0000006Danifests"',
  ]) {
    const entry = `wasm_tools = { ${key} = ["../tools/manifest.toml"] }`;
    const source = `[runtime]\n${example}\n${entry}\n`;
    writeFileSync(config, source);
    const expected = JSON.stringify(home + sep + "../tools/manifest.toml");
    assert.equal(await sessionConfig(home), source.replace('"../tools/manifest.toml"', expected));
  }
  writeFileSync(config, '[runtime.wasm_tools]\nmanifests = ["""../tools/manifest.toml"""]');
  await assert.rejects(sessionConfig(home), /quoted paths/);
});

test("TOML Unicode escapes in tool switches and paths keep their meaning", async () => {
  const home = mkdtempSync(join(box.dir, "unicode-"));
  const extra = '[runtime.tool_services."demo-registry"]\n"\\U0000006Danifests" = false\n';
  const config =
    '[runtime.wasm_tools]\nmanifests = ["\\U0001F30A/manifest.toml", "dir\\\\U00000061"]\n';
  writeFileSync(join(home, "config.toml"), extra + config);
  const result = await sessionConfig(home);
  assert.ok(result.startsWith(extra));
  assert.ok(result.includes(JSON.stringify(home + sep + "🌊/manifest.toml")));
  assert.ok(result.includes(JSON.stringify(home + sep + "dir\\U00000061")));
});

test("multiline component strings cannot hide the next table's tool manifests", async () => {
  const home = mkdtempSync(join(box.dir, "component-"));
  const config = join(home, "config.toml");
  for (const quote of ["'", '"']) {
    for (const count of [1, 2]) {
      const value =
        quote.repeat(3) + "Say\n" + quote.repeat(count) + "yes" + quote.repeat(3 + count);
      const before = `[runtime.component_parameters.components]\n"demo-prompt" = { text = ${value} }\n`;
      const after = '[runtime.wasm_tools]\nmanifests = ["../tools/manifest.toml"]\n';
      writeFileSync(config, before + after);
      const expected = JSON.stringify(home + sep + "../tools/manifest.toml");
      assert.equal(
        await sessionConfig(home),
        before + after.replace('"../tools/manifest.toml"', expected),
      );
    }
  }
});

test("manifest lookup preserves symlinks and unrelated tool switches", {
  skip: process.platform === "win32",
}, async () => {
  const root = mkdtempSync(join(box.dir, "links-"));
  const home = join(root, "current");
  mkdirSync(join(root, "real", "home"), { recursive: true });
  symlinkSync(join(root, "real", "home"), home);
  for (const dir of [root, join(root, "real")]) {
    mkdirSync(join(dir, "tools"));
    writeFileSync(join(dir, "tools", "manifest.toml"), dir);
  }
  const extra = '[runtime.tool_services."demo-registry"]\n"manifests" = false\n';
  const config = 'runtime.wasm_tools = { manifests = ["../tools/manifest.toml"] }\n' + extra;
  writeFileSync(join(home, "config.toml"), config);
  const result = await sessionConfig(home);
  assert.ok(result.endsWith(extra));
  const path = JSON.parse(result.match(/manifests = (\[[^\]]+\])/)[1])[0];
  assert.equal(readFileSync(path, "utf8"), join(root, "real"));
});

test("invalid provider settings stop launch before other providers' keys could leak", async () => {
  const { env, capture } = fixture();
  seedCatalogCache(env.AIAND_CONFIG_DIR);
  mkdirSync(env.SAKANA_HOME);
  writeFileSync(join(env.SAKANA_HOME, "providers.json"), "{broken");
  const { code, stderr } = await runCli(["sakana"], { env: cliEnv(env) });
  assert.notEqual(code, 0);
  assert.match(stderr, /providers.json/);
  assert.equal(existsSync(capture), false);
});

test("missing binary gives the official install hint before sign-in", async () => {
  const { code, stderr } = await runCli(["sakana"], { env: cliEnv({ PATH: hermeticPath() }) });
  assert.equal(code, 127);
  assert.match(stderr, /https:\/\/dl\.code\.sakana\.ai\/cli\/install\.sh/);
});

test("session-only help, status and init do not offer permanent setup", async () => {
  const { env, capture } = fixture();
  // CI installs other agents beside Node. Only the Sakana stub should be
  // detected here, or init --all will try to configure those agents too.
  env.PATH = hermeticPath(join(box.dir, "bin"), "/usr/bin");
  env.COPILOT_HOME = join(env.AIAND_CONFIG_DIR, "copilot");
  const cli = (...args) => runCli(args, { env: cliEnv(env) });
  for (const lang of ["en", "ja"]) {
    const { code, stdout } = await cli("--lang", lang, "sakana", "--help");
    assert.equal(code, 0);
    assert.match(stdout, /\/model/);
    assert.doesNotMatch(stdout, /sakana on/);
  }
  const status = await cli("sakana", "status", "--json");
  assert.equal(JSON.parse(status.stdout).installed, true);
  const on = await cli("sakana", "on");
  assert.notEqual(on.code, 0);
  assert.match(on.stderr, /per session only/);
  const init = await cli("init", "--all", "--json");
  assert.equal(init.code, 0, init.stderr || init.stdout);
  assert.equal(JSON.parse(init.stdout).agents.find((a) => a.agent === "sakana").state, "off");
  assert.equal(existsSync(capture), false);
});

test("unknown models, offline without a scoped cache, and account or install commands never start Sakana", async () => {
  const { env, capture } = fixture();
  const cli = (...args) => runCli(["sakana", ...args], { env: cliEnv(env) });
  seedCatalogCache(env.AIAND_CONFIG_DIR, { skipScoped: true });
  assert.match((await cli()).stderr, /Could not reach the gateway/);
  seedCatalogCache(env.AIAND_CONFIG_DIR);
  assert.notEqual((await cli("--model", "missing")).code, 0);
  for (const command of ["install", "update", "login", "logout", "module"]) {
    const { code, stderr } = await cli("-C", "path", command);
    assert.notEqual(code, 0);
    assert.match(stderr, /directly/);
  }
  assert.equal(existsSync(capture), false);
});
