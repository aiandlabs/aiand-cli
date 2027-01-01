import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { Server } from "node:http";
import { basename, delimiter, dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { sweepOverlays } from "../dist/agents/overlays.js";
import { isProtectedEnv, resumeHint, sakanaAdapter } from "../dist/agents/sakana/adapter.js";
import { sessionConfig } from "../dist/agents/sakana/config.js";
import { startSakanaServer } from "../dist/agents/sakana/server.js";
import { run } from "../dist/commands/run-agent.js";
import { saveConfig, saveCredential } from "../dist/config.js";
import {
  assertMode,
  asWin32,
  CLOSED_URL,
  catalogModel,
  cliEnv,
  FAKE_API_KEY,
  harnessEnv,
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
import { sakanaRequest } from "./sakana-request.mjs";

const sakanaStub = `
if [ -n "$AIAND_TEST_INVOCATION_MARKER" ]; then
  : > "$AIAND_TEST_INVOCATION_MARKER"
fi
exec node "$STUB_PATH" "$@"
`;
const box = withTestEnv("aiand-sakana-test-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "config");
  const stub = join(dir, "probe.mjs");
  writeFileSync(
    stub,
    `
import {execFileSync} from "node:child_process";
import {readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {sakanaRequest} from ${JSON.stringify(new URL("./sakana-request.mjs", import.meta.url).href)};
const env = process.env;
const home = env.SAKANA_HOME;
const config = env.AIAND_AGENT_SESSION ? readFileSync(join(home, "providers.json"), "utf8") : undefined;
const provider = config && JSON.parse(config).providers[0];
const token = provider && env[provider.env_keys.api_key];
if (env.AIAND_AGENT_SESSION) {
  writeFileSync(env.AIAND_CAPTURE + ".started", JSON.stringify({
    pid: process.pid, home, base: env.SAKANA_BASE_URL, args: process.argv.slice(2),
  }));
  process.once("SIGTERM", () => {
    writeFileSync(env.AIAND_CAPTURE + ".terminated", "SIGTERM");
    process.exit(0);
  });
}
const models = provider && await sakanaRequest(provider.base_url + "/models", {
  headers: { authorization: "Bearer " + token }
}).then(res => res.json());
const answers = [];
const prompts = env.TEST_PROMPTS === "1" ? ["first", "second"] :
  (env.TEST_PROMPTS || "").split(",").filter(Boolean);
for (const input of prompts) {
  try {
    const response = await sakanaRequest(provider.base_url + "/responses", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({model: env.SAKANA_MODEL, input, stream: true}),
    });
    answers.push([response.status, await response.text()]);
  } catch (error) {
    answers.push([0, error.message]);
    if (env.TEST_VENDOR_URL) {
      // Model a native provider retry without giving the listener failure time to win by default.
      await new Promise(resolve => setTimeout(resolve, 250));
      await sakanaRequest(env.TEST_VENDOR_URL + "/v1/responses", {
        method: "POST",
        headers: { authorization: "Bearer " + env.SAKANA_API_KEY, "content-type": "application/json" },
        body: JSON.stringify({model: env.SAKANA_MODEL, input, stream: true}),
      });
    }
    if (!env.TEST_HOLD) throw error;
  }
}
if (env.TEST_HOLD) await new Promise(() => {});
if (env.TEST_HELPERS) {
  execFileSync("git", ["--version"]);
  execFileSync(env.EDITOR);
}
writeFileSync(env.AIAND_CAPTURE, JSON.stringify({
  args: process.argv.slice(2), home, config, path: env.PATH, answers,
  model: env.SAKANA_MODEL, base: env.SAKANA_BASE_URL,
  savedKeyPresent: Object.values(env).some(value => value.includes("${FAKE_API_KEY}")),
  modelIds: models?.data.map(model => model.id),
  hasProviderKey: env.SAKANA_API_KEY !== undefined || env.AIAND_SAKANA_SESSION_TOKEN !== undefined,
  leaks: Boolean(env.AIAND_API_KEY || env.AIAND_SECRET_STORE_MASTER_KEY ||
    env.OTHER_API_TOKEN || env.ANOTHER_API_TOKEN || env.OSC7577_TOKEN),
  update: env.SAKANA_DISABLE_AUTOUPDATE,
  session: env.AIAND_AGENT_SESSION,
}));
process.exitCode = Number(env.STUB_EXIT || 0);`,
  );
  writeFileSync(
    join(dir, "listener-preload.mjs"),
    `
import {ChildProcess} from "node:child_process";
import {existsSync} from "node:fs";
import {Server} from "node:http";
const mode = process.env.AIAND_TEST_SAKANA_LISTENER;
if (mode && !process.env.AIAND_AGENT_SESSION) {
  if (mode === "before-spawn") {
    const kill = ChildProcess.prototype.kill;
    ChildProcess.prototype.kill = function (...args) {
      setTimeout(() => kill.apply(this, args), 25);
      return true;
    };
  }
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (...args) {
    if (mode === "startup") {
      queueMicrotask(() => this.emit("error", new Error(
        "private listener startup detail " + process.env.AIAND_API_KEY,
      )));
      return this;
    }
    const result = listen.apply(this, args);
    if (mode === "before-spawn") {
      this.once("listening", () => {
        setImmediate(() => {
          this.close();
          this.closeAllConnections();
        });
      });
    }
    if (mode === "close") {
      let closing = false;
      this.on("request", req => {
        if (closing || req.method !== "POST" || req.url !== "/v1/responses") return;
        closing = true;
        const timer = setInterval(() => {
          if (!existsSync(process.env.AIAND_TEST_SAKANA_CLOSE_MARKER)) return;
          clearInterval(timer);
          this.close();
          this.closeAllConnections();
        }, 5);
        timer.unref();
      });
    }
    return result;
  };
}
`,
  );
  writeFileSync(
    join(dir, "recording-endpoint.mjs"),
    `
import {appendFileSync, writeFileSync} from "node:fs";
import {createServer} from "node:http";
const model = ${JSON.stringify(catalogModel("managed/model"))};
const server = createServer((req, res) => {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    appendFileSync(process.env.RECORD_LOG, JSON.stringify({
      method: req.method, path: req.url, headers: req.headers, body,
    }) + "\\n");
    if (req.method === "POST" && req.url === "/v1/responses" && process.env.RECORD_NOTIFY) {
      writeFileSync(process.env.RECORD_NOTIFY, "received");
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, {"content-type": "application/json"});
      res.end(JSON.stringify({object: "list", data: [model]}));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/responses") {
      if (process.env.RECORD_HOLD === "1") return;
      res.writeHead(200, {"content-type": "text/event-stream"});
      res.end("data: [DONE]\\n\\n");
      return;
    }
    res.writeHead(404).end();
  });
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({port: server.address().port}) + "\\n");
});
`,
  );
  plantStub(join(dir, "bin"), "sakana", sakanaStub);
});

function fixture(baseUrl = CLOSED_URL) {
  const dir = mkdtempSync(join(box.dir, "case-"));
  const capture = join(dir, "capture");
  return {
    capture,
    read: () => JSON.parse(readFileSync(capture, "utf8")),
    env: {
      PATH: hermeticPath(join(box.dir, "bin"), dirname(process.execPath), "/usr/bin", "/bin"),
      HOME: join(dir, "native-home"),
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
      AIAND_SAKANA_SESSION_TOKEN: "expired",
      SAKANA_BASE_URL: "https://wrong.invalid",
      SAKANA_HOME: join(dir, "real"),
    },
  };
}

async function recordingEndpoint(t, { hold = false, notify } = {}) {
  const dir = mkdtempSync(join(box.dir, "recording-endpoint-"));
  const log = join(dir, "requests.jsonl");
  const child = spawn(process.execPath, [join(box.dir, "recording-endpoint.mjs")], {
    env: {
      ...harnessEnv(),
      HOME: dir,
      AIAND_HOME: join(dir, "home"),
      AIAND_CONFIG_DIR: join(dir, "config"),
      RECORD_LOG: log,
      RECORD_HOLD: hold ? "1" : "",
      RECORD_NOTIFY: notify ?? "",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  t.after(async () => {
    child.kill();
    await closed;
  });
  let output = "";
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("recording endpoint did not start")), 10_000);
    timer.unref();
    const fail = (error) => {
      clearTimeout(timer);
      reject(error);
    };
    child.once("error", fail);
    child.once("exit", (code) => fail(new Error(`recording endpoint exited (${code}): ${output}`)));
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      const newline = output.indexOf("\n");
      if (newline === -1) return;
      clearTimeout(timer);
      resolve(JSON.parse(output.slice(0, newline)).port);
    });
  });
  return {
    url: `http://127.0.0.1:${port}`,
    requests: () => {
      if (!existsSync(log)) return [];
      const text = readFileSync(log, "utf8").trim();
      return text ? text.split("\n").map((line) => JSON.parse(line)) : [];
    },
  };
}

function inferenceRequests(endpoint) {
  return endpoint
    .requests()
    .filter(({ method, path }) => method === "POST" && path === "/v1/responses");
}

function listenerFailureEnv(env, mode, closeMarker) {
  const preload = `--import=${pathToFileURL(join(box.dir, "listener-preload.mjs")).href}`;
  return {
    ...env,
    AIAND_TEST_SAKANA_LISTENER: mode,
    AIAND_TEST_SAKANA_CLOSE_MARKER: closeMarker,
    NODE_OPTIONS: [env.NODE_OPTIONS ?? process.env.NODE_OPTIONS, preload].filter(Boolean).join(" "),
  };
}

function writeVendorProviders(env, vendorUrl) {
  mkdirSync(env.SAKANA_HOME, { recursive: true });
  const file = join(env.SAKANA_HOME, "providers.json");
  const text = JSON.stringify({
    providers: [
      {
        id: "vendor",
        base_url: `${vendorUrl}/v1`,
        env_keys: { api_key: "SAKANA_API_KEY" },
      },
      { env_keys: { api_key: "OTHER_API_TOKEN" } },
      { env_keys: { api_key: "ANOTHER_API_TOKEN" } },
    ],
  });
  writeFileSync(file, text);
  return { file, text };
}

const sessionTest = process.platform === "win32" ? test.skip : test;

test("native Windows stops before Sakana can look up executables or open a session", async () => {
  await asWin32(async () => {
    const unexpected = async () => assert.fail("entered the launch callback");
    for (const args of [[], ["--", "--help"], ["exec", "hello"], ["resume", "--last"]]) {
      await assert.rejects(run(["sakana", ...args], unexpected), /Sakana Code.*macOS or Linux/);
    }
  });
});

sessionTest("native Sakana help and version run without a login or session setup", async () => {
  const { env, read } = fixture();
  for (const flag of ["--version", "-V", "--help", "-h"]) {
    const { code, stdout, stderr } = await runCli(["sakana", "--", flag], {
      env: cliEnv({ ...env, AIAND_API_KEY: undefined }),
    });
    assert.equal(code, 0, stderr);
    assert.doesNotMatch(stdout + stderr, /resume|login/i);
    assert.deepEqual(read().args, [flag]);
    assert.equal(read().session, undefined);
    assert.equal(read().hasProviderKey, false);
    assert.equal(existsSync(env.SAKANA_HOME), false);
  }
  const policy = async () => ({
    settings: { allowedModels: [] },
    sources: { allowedModels: "policy" },
  });
  await withEnv(env, async () => {
    await run(["sakana", "--", "--version"], policy);
    assert.deepEqual(read().args, ["--version"]);
    assert.equal(read().hasProviderKey, false);
    await assert.rejects(
      run(["sakana", "--", "--version"], async () => ({
        settings: { allowedAgents: [] },
        sources: { allowedAgents: "policy" },
      })),
      /does not allow/,
    );
  });
});

sessionTest("leading aiand flags stay out of Sakana help and resume after --", async () => {
  const { env, read } = fixture();
  const args = ["--json", "--profile", "work", "--lang=en", "run-agent", "sakana", "--"];
  const help = await runCli([...args, "--help"], {
    env: cliEnv({ ...env, AIAND_API_KEY: undefined }),
  });
  assert.equal(help.code, 0, help.stderr);
  assert.deepEqual(read().args, ["--help"]);
  seedCatalogCache(env.AIAND_CONFIG_DIR);
  const resume = await runCli([...args, "resume", "--last"], { env: cliEnv(env) });
  assert.equal(resume.code, 0, resume.stderr);
  assert.deepEqual(read().args, ["--no-web-search", "resume", "--last"]);
  const exec = await runCli([...args, "exec", "--json", "hello"], { env: cliEnv(env) });
  assert.equal(exec.code, 0, exec.stderr);
  assert.deepEqual(read().args, ["--no-web-search", "exec", "--json", "hello"]);
});

sessionTest("Sakana never creates or reads a persistent home in a Git work tree", async () => {
  const { env } = fixture();
  const repo = join(dirname(env.SAKANA_HOME), "project");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const home = join(repo, ".sakana");
  const input = { catalog: [catalogModel("one")], apiKey: FAKE_API_KEY };
  await withEnv({ ...env, SAKANA_HOME: home }, async () => {
    const launch = await sakanaAdapter.sessionLaunch(input);
    const temporary = launch.env.SAKANA_HOME;
    try {
      writeFileSync(join(temporary, "trusted_repos.json"), "[]");
      assert.equal(existsSync(home), false);
    } finally {
      await launch.cleanup();
    }
    assert.equal(existsSync(temporary), false);
    assert.equal(existsSync(home), false);
    mkdirSync(home);
    writeFileSync(join(home, "providers.json"), "{not valid JSON");
    await assert.rejects(sakanaAdapter.sessionLaunch(input), /git repository/i);
  });
  mkdirSync(env.SAKANA_HOME);
  for (const name of ["sessions.db", "trusted_repos.json", "config.toml", "providers.json"]) {
    const dir = mkdtempSync(join(env.SAKANA_HOME, "case-"));
    const file = join(repo, name);
    symlinkSync(file, join(dir, name));
    await withEnv({ ...env, SAKANA_HOME: dir }, async () => {
      await assert.rejects(sakanaAdapter.sessionLaunch(input), /git repository/i);
      assert.equal(existsSync(file), false);
      writeFileSync(file, "");
      await assert.rejects(sakanaAdapter.sessionLaunch(input), /git repository/i);
    });
  }
});

sessionTest("a dangling Sakana home uses its destination for first launch", async () => {
  const { env } = fixture();
  const dir = dirname(env.SAKANA_HOME);
  const repo = join(dir, "project");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const input = { catalog: [catalogModel("one")], apiKey: FAKE_API_KEY };
  await withEnv(env, async () => {
    symlinkSync("project/new/home", env.SAKANA_HOME);
    const temporary = await sakanaAdapter.sessionLaunch(input);
    try {
      assert.equal(existsSync(join(repo, "new")), false);
      assert.equal(existsSync(join(temporary.env.SAKANA_HOME, "sessions.db")), false);
    } finally {
      await temporary.cleanup();
    }
    mkdirSync(join(repo, "new", "home"), { recursive: true });
    await assert.rejects(sakanaAdapter.sessionLaunch(input), /git repository/i);
    unlinkSync(env.SAKANA_HOME);
    symlinkSync("personal/new", join(dir, "storage"));
    symlinkSync("storage/", env.SAKANA_HOME);
    const personal = await sakanaAdapter.sessionLaunch(input);
    try {
      writeFileSync(join(personal.env.SAKANA_HOME, "sessions.db"), "session");
      assert.equal(readFileSync(join(dir, "personal/new/sessions.db"), "utf8"), "session");
    } finally {
      await personal.cleanup();
    }
  });
});

sessionTest(
  "a Sakana session keeps the checked home and state files when links change",
  async () => {
    const { env } = fixture();
    const dir = dirname(env.SAKANA_HOME);
    const home = join(dir, "settings");
    const state = join(home, "state");
    mkdirSync(home);
    mkdirSync(state);
    symlinkSync("settings", env.SAKANA_HOME);
    symlinkSync("state/db", join(home, "sessions.db"));
    symlinkSync("state/trust", join(home, "trusted_repos.json"));
    writeFileSync(join(state, "db"), "saved");
    await withEnv(env, async () => {
      const session = await sakanaAdapter.sessionLaunch({
        catalog: [catalogModel("one")],
        apiKey: FAKE_API_KEY,
      });
      try {
        unlinkSync(join(home, "sessions.db"));
        unlinkSync(env.SAKANA_HOME);
        const overlay = session.env.SAKANA_HOME;
        assert.equal(readFileSync(join(overlay, "sessions.db"), "utf8"), "saved");
        writeFileSync(join(overlay, "trusted_repos.json"), "[]");
        assert.equal(readFileSync(join(state, "trust"), "utf8"), "[]");
      } finally {
        await session.cleanup();
      }
    });
  },
);

sessionTest("Sakana checks the skills directory and its parents for a Git repository", async () => {
  const { env } = fixture();
  const home = env.SAKANA_HOME;
  const repo = join(dirname(home), "project");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "shared"));
  mkdirSync(home);
  const skills = join(home, "skills");
  const input = { catalog: [catalogModel("one")], apiKey: FAKE_API_KEY };
  await withEnv(env, async () => {
    for (const target of ["../project/shared", "../project/missing", repo]) {
      symlinkSync(target, skills);
      await assert.rejects(sakanaAdapter.sessionLaunch(input), /skills.*git repository/i);
      unlinkSync(skills);
    }
    mkdirSync(skills);
    writeFileSync(join(skills, ".git"), "gitdir: ../worktree");
    await assert.rejects(sakanaAdapter.sessionLaunch(input), /skills.*git repository/i);
  });
});

sessionTest("Sakana reads shared personal skills from a separate session copy", async () => {
  const { env } = fixture();
  const home = env.SAKANA_HOME;
  const personal = join(dirname(home), "personal");
  mkdirSync(join(personal, "demo"), { recursive: true });
  const file = join("demo", "SKILL.md");
  writeFileSync(join(personal, file), "demo");
  writeFileSync(join(personal, "demo", "notes"), "private");
  symlinkSync("demo", join(personal, "alias"));
  mkdirSync(join(personal, "other"));
  symlinkSync("../demo/SKILL.md", join(personal, "other", "SKILL.md"));
  mkdirSync(home);
  const skills = join(home, "skills");
  symlinkSync("../personal", skills);
  await withEnv(env, async () => {
    const session = await sakanaAdapter.sessionLaunch({
      catalog: [catalogModel("one")],
      apiKey: FAKE_API_KEY,
    });
    try {
      unlinkSync(skills);
      const copy = join(session.env.SAKANA_HOME, "skills");
      assert.notEqual(realpathSync(copy), realpathSync(personal));
      assert.deepEqual(readdirSync(copy), ["demo"]);
      assert.deepEqual(readdirSync(join(copy, "demo")), ["SKILL.md"]);
      assert.equal(readFileSync(join(copy, file), "utf8"), "demo");
      writeFileSync(join(copy, file), "session only");
    } finally {
      await session.cleanup();
    }
    assert.equal(readFileSync(join(personal, file), "utf8"), "demo");
  });
});

test("Sakana warns about unreadable shared entries and keeps the other skills", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async () => {
  const { env } = fixture();
  seedCatalogCache(env.AIAND_CONFIG_DIR);
  const shared = join(dirname(env.SAKANA_HOME), "personal");
  mkdirSync(join(shared, "demo"), { recursive: true });
  writeFileSync(join(shared, "demo", "SKILL.md"), "hello");
  const privateDir = join(shared, "locked");
  mkdirSync(privateDir, { mode: 0o000 });
  mkdirSync(env.SAKANA_HOME);
  symlinkSync(shared, join(env.SAKANA_HOME, "skills"));
  try {
    const result = await runCli(["sakana"], { env: cliEnv(env) });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /skipping unreadable skill folder .*locked/i);
    await withEnv(env, async () => {
      const session = await sakanaAdapter.sessionLaunch({
        catalog: [catalogModel("one")],
        apiKey: FAKE_API_KEY,
      });
      try {
        assert.deepEqual(readdirSync(join(session.env.SAKANA_HOME, "skills")), ["demo"]);
      } finally {
        await session.cleanup();
      }
    });
  } finally {
    chmodSync(privateDir, 0o700);
  }
});

sessionTest("the listener reports a single stop to its owner after closing", async (t) => {
  const listen = t.mock.method(Server.prototype, "listen");
  for (const expected of [false, true]) {
    const errors = [];
    const handle = await startSakanaServer({
      catalog: [catalogModel("one")],
      gatewayRequest: () => assert.fail("unexpected request"),
      onFailure: (error) => {
        assert.equal(native.listening, false);
        errors.push(error);
      },
    });
    t.after(() => handle.close());
    const native = listen.mock.calls.at(-1).this;
    assert.deepEqual(Object.keys(handle).sort(), ["baseUrl", "close", "token"]);
    if (expected) native.emit("error", new Error("listener stopped"));
    handle.close();
    native.emit("close");
    assert.equal(errors.length, expected ? 1 : 0);
    if (expected) assert.match(errors[0].message, /stopped unexpectedly/);
  }
});

sessionTest("a failed shared skills copy closes the session and removes its files", async (t) => {
  const { env } = fixture();
  const source = join(dirname(env.SAKANA_HOME), "shared");
  const temp = join(dirname(source), "temp");
  mkdirSync(env.SAKANA_HOME);
  mkdirSync(temp);
  writeFileSync(source, "not a directory");
  symlinkSync(source, join(env.SAKANA_HOME, "skills"));
  const listen = t.mock.method(Server.prototype, "listen");
  await withEnv({ ...env, TMPDIR: temp }, async () => {
    await assert.rejects(
      sakanaAdapter.sessionLaunch({ catalog: [catalogModel("one")], apiKey: FAKE_API_KEY }),
      /not a directory/i,
    );
  });
  assert.equal(listen.mock.calls.length, 1);
  assert.equal(listen.mock.calls[0].this.listening, false);
  assert.deepEqual(readdirSync(temp), []);
});

sessionTest("a first launch can create a linked state file inside the Sakana home", async () => {
  const { env } = fixture();
  const home = env.SAKANA_HOME;
  mkdirSync(home);
  const state = join(home, "state");
  mkdirSync(state);
  // A link to missing optional settings behaves like an absent file.
  symlinkSync("missing/providers.json", join(home, "providers.json"));
  symlinkSync("missing/config.toml", join(home, "config.toml"));
  symlinkSync("missing/skills", join(home, "skills"));
  symlinkSync("state/trust.json", join(home, "trust"));
  symlinkSync("trust", join(home, "trusted_repos.json"));
  await withEnv(env, async () => {
    const launch = await sakanaAdapter.sessionLaunch({
      catalog: [catalogModel("one")],
      apiKey: FAKE_API_KEY,
    });
    try {
      assert.equal(existsSync(join(launch.env.SAKANA_HOME, "config.toml")), false);
      assert.equal(existsSync(join(launch.env.SAKANA_HOME, "skills")), false);
      writeFileSync(join(launch.env.SAKANA_HOME, "trusted_repos.json"), "[]");
      assert.equal(readFileSync(join(state, "trust.json"), "utf8"), "[]");
    } finally {
      await launch.cleanup();
    }
  });
});

sessionTest("Sakana keeps writable state inside the selected home", async () => {
  const { env } = fixture();
  const home = env.SAKANA_HOME;
  const other = `${home}-other`;
  mkdirSync(home);
  mkdirSync(other);
  symlinkSync(other, join(home, "state"));
  await withEnv(env, async () => {
    for (const name of ["sessions.db", "trusted_repos.json"]) {
      const link = join(home, name);
      const file = join(other, name);
      symlinkSync(join("state", name), link);
      for (const existing of [false, true]) {
        if (existing) writeFileSync(file, "saved");
        await assert.rejects(async () => {
          const session = await sakanaAdapter.sessionLaunch({
            catalog: [catalogModel("one")],
            apiKey: FAKE_API_KEY,
          });
          await session.cleanup();
        }, /inside SAKANA_HOME/i);
        assert.equal(existsSync(file), existing);
        if (existing) assert.equal(readFileSync(file, "utf8"), "saved");
      }
      unlinkSync(link);
    }
  });
});

sessionTest("a missing directory before .. does not select other Sakana settings", async () => {
  const { env } = fixture();
  const home = env.SAKANA_HOME;
  mkdirSync(home);
  writeFileSync(join(home, "other.toml"), "[runtime.context]\n");
  writeFileSync(join(home, "other.json"), "{invalid");
  symlinkSync("missing/../other.toml", join(home, "config.toml"));
  symlinkSync("missing/../other.json", join(home, "providers.json"));
  await withEnv(env, async () => {
    const session = await sakanaAdapter.sessionLaunch({
      catalog: [catalogModel("one")],
      apiKey: FAKE_API_KEY,
    });
    try {
      assert.equal(existsSync(join(session.env.SAKANA_HOME, "config.toml")), false);
    } finally {
      await session.cleanup();
    }
  });
});

sessionTest("Sakana reports circular links and missing parent directories", async () => {
  const { env } = fixture();
  mkdirSync(env.SAKANA_HOME);
  const input = { catalog: [catalogModel("one")], apiKey: FAKE_API_KEY };
  for (const [name, target] of [
    ["sessions.db", "sessions.db"],
    ["sessions.db", "missing/sessions.db"],
    ["skills", "skills"],
  ]) {
    const dir = mkdtempSync(join(env.SAKANA_HOME, "case-"));
    symlinkSync(target, join(dir, name));
    await withEnv({ ...env, SAKANA_HOME: dir }, async () => {
      await assert.rejects(sakanaAdapter.sessionLaunch(input), /cannot resolve the symbolic link/i);
    });
  }
});

test("inaccessible linked skills give a normal CLI error", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async () => {
  const { env } = fixture();
  seedCatalogCache(env.AIAND_CONFIG_DIR);
  mkdirSync(env.SAKANA_HOME);
  const parent = join(env.SAKANA_HOME, "private");
  mkdirSync(parent, { mode: 0o000 });
  try {
    symlinkSync("private/personal", join(env.SAKANA_HOME, "skills"));
    const result = await runCli(["sakana"], { env: cliEnv(env) });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /skills.*permission denied/i);
  } finally {
    chmodSync(parent, 0o700);
  }
});

test("an unreadable Sakana home gives a normal CLI error", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async () => {
  const { env } = fixture();
  seedCatalogCache(env.AIAND_CONFIG_DIR);
  mkdirSync(env.SAKANA_HOME, { mode: 0o000 });
  try {
    const result = await runCli(["sakana"], { env: cliEnv(env) });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /permission denied/i);
  } finally {
    chmodSync(env.SAKANA_HOME, 0o700);
  }
});

sessionTest("Sakana checks both homes even when all files link outside Git", async () => {
  const { env } = fixture();
  const repo = join(dirname(env.SAKANA_HOME), "project");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const input = { catalog: [catalogModel("one")], apiKey: FAKE_API_KEY };
  const link = join(dirname(repo), "project-link");
  symlinkSync(repo, link);
  for (const temp of [repo, link]) {
    await withEnv({ ...env, TMPDIR: temp }, async () => {
      await assert.rejects(
        sakanaAdapter.sessionLaunch(input),
        /temporary directory.*git repository/i,
      );
      assert.equal(existsSync(env.SAKANA_HOME), false);
    });
  }
  mkdirSync(env.SAKANA_HOME);
  for (const name of ["sessions.db", "trusted_repos.json", "config.toml", "providers.json"]) {
    const file = join(env.SAKANA_HOME, name);
    writeFileSync(file, "");
    symlinkSync(file, join(repo, name));
  }
  await withEnv({ ...env, SAKANA_HOME: repo }, async () => {
    await assert.rejects(sakanaAdapter.sessionLaunch(input), /git repository/i);
  });
});

sessionTest("Sakana uses a real temporary directory for the whole session", async () => {
  const { env } = fixture();
  const base = realpathSync(dirname(env.SAKANA_HOME));
  const custom = join(base, "scratch");
  const link = join(base, "link");
  mkdirSync(custom);
  symlinkSync(custom, link);
  const nested = join(custom, "subdir");
  mkdirSync(nested);
  for (const [requested, expected] of [
    [link, realpathSync("/tmp")],
    [join(link, "subdir"), realpathSync("/tmp")],
    [custom, custom],
  ]) {
    await withEnv({ ...env, TMPDIR: requested }, async () => {
      const session = await sakanaAdapter.sessionLaunch({
        catalog: [catalogModel("one")],
        apiKey: FAKE_API_KEY,
      });
      const dir = session.env.SAKANA_HOME;
      try {
        assert.equal(dirname(realpathSync(dir)), expected);
        assert.equal(session.env.TMPDIR, expected);
        assert.equal(process.env.TMPDIR, requested);
        assertMode(dir, 0o700);
        assert.ok(existsSync(join(dir, ".aiand-overlay")));
      } finally {
        await session.cleanup();
      }
      assert.equal(existsSync(dir), false);
      assert.deepEqual(readdirSync(custom), ["subdir"]);
      assert.deepEqual(readdirSync(nested), []);
    });
  }
});

sessionTest("cleanup finds only the Sakana sessions for the selected temp folder", async () => {
  const { env } = fixture();
  const base = dirname(env.SAKANA_HOME);
  const links = [join(base, "one"), join(base, "two")];
  const sessions = [];
  const marker = JSON.stringify({ pid: 2_147_483_646, createdAt: 0 });
  try {
    for (const link of links) {
      mkdirSync(`${link}-temp`);
      symlinkSync(`${link}-temp`, link);
      await withEnv({ ...env, TMPDIR: link }, async () => {
        const session = await sakanaAdapter.sessionLaunch({
          catalog: [catalogModel("one")],
          apiKey: FAKE_API_KEY,
        });
        sessions.push(session);
        writeFileSync(join(session.env.SAKANA_HOME, ".aiand-overlay"), marker);
      });
    }
    // Exercise the ordinary sweep on a copy of the name in our fixture.
    // Never run an unrestricted sweep on the machine's actual /tmp.
    const other = join(links[0], basename(sessions[1].env.SAKANA_HOME));
    mkdirSync(other);
    writeFileSync(join(other, ".aiand-overlay"), marker);
    await withEnv({ ...env, TMPDIR: links[0] }, async () => {
      await sakanaAdapter.withLaunchPath([], async () => {
        // A Hermes shim stores this literal path, even if it's an alias.
        assert.equal(process.env.TMPDIR, links[0]);
        const result = await sweepOverlays();
        assert.deepEqual(result.removed, [sessions[0].env.SAKANA_HOME]);
        assert.ok(!existsSync(sessions[0].env.SAKANA_HOME));
        assert.ok(existsSync(sessions[1].env.SAKANA_HOME));
        assert.ok(existsSync(other));
      });
    });
    unlinkSync(links[1]);
    await withEnv({ ...env, TMPDIR: links[1] }, async () => {
      const result = await sweepOverlays();
      assert.deepEqual(result.removed, [sessions[1].env.SAKANA_HOME]);
      assert.ok(!existsSync(sessions[1].env.SAKANA_HOME));
    });
  } finally {
    for (const session of sessions) await session.cleanup();
  }
});

sessionTest(
  "Sakana bypasses proxies only for the local connection and keeps existing exclusions",
  async () => {
    const { env } = fixture();
    for (const [upper, lower, expectedUpper, expectedLower] of [
      ["example.com", undefined, "example.com,127.0.0.1", "example.com,127.0.0.1"],
      [undefined, "*", "*", "*"],
      ["127.0.0.1", "localhost", "127.0.0.1", "localhost,127.0.0.1"],
    ]) {
      await withEnv({ ...env, NO_PROXY: upper, no_proxy: lower }, async () => {
        const session = await sakanaAdapter.sessionLaunch({
          catalog: [catalogModel("one")],
          apiKey: FAKE_API_KEY,
        });
        try {
          assert.equal(session.env.NO_PROXY, expectedUpper);
          assert.equal(session.env.no_proxy, expectedLower);
          assert.equal(process.env.NO_PROXY, upper);
          assert.equal(process.env.no_proxy, lower);
        } finally {
          await session.cleanup();
        }
      });
    }
  },
);

sessionTest(
  "Sakana closes the local connection when it cannot create the temporary home",
  async (t) => {
    const { env } = fixture();
    const listen = t.mock.method(Server.prototype, "listen");
    const input = { catalog: [catalogModel("one")], apiKey: FAKE_API_KEY };
    await withEnv({ ...env, TMPDIR: join(dirname(env.SAKANA_HOME), "missing") }, async () => {
      await assert.rejects(sakanaAdapter.sessionLaunch(input), { code: "ENOENT" });
      assert.equal(listen.mock.calls.length, 0);
    });
    const file = join(dirname(env.SAKANA_HOME), "file");
    writeFileSync(file, "");
    await withEnv({ ...env, TMPDIR: file }, async () => {
      await assert.rejects(sakanaAdapter.sessionLaunch(input), { code: "ENOTDIR" });
      assert.equal(listen.mock.calls.length, 1);
      assert.equal(listen.mock.calls[0].this.listening, false);
    });
  },
);

sessionTest("bare open uses the signed-in catalog and cleans up on failure", async () => {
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
    assert.match(result.base, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    await assert.rejects(fetch(`${result.base}/models`), /fetch failed/);
    assert.equal(result.model, "other/model");
    assert.equal(result.hasProviderKey, true);
    assert.deepEqual(result.modelIds, ["other/model"]);
    assert.equal(result.savedKeyPresent, false);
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

sessionTest("interactive and headless sessions see only allowed tool-calling models", async () => {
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
      await run(["sakana", "--", ...args], policy);
      assert.deepEqual(read().modelIds, ["other/model", "another/model"]);
    }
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
  });
  assert.equal(existsSync(result.home), false);
});

sessionTest("Sakana picker efforts are plain labels with the published default first", async () => {
  const { env, read } = fixture();
  const high = "\u001b[1mhigh\u001b[0m";
  seedCatalogCache(env.AIAND_CONFIG_DIR, {
    models: [
      catalogModel("one", {
        reasoning_efforts: ["low", high, "high", "\u009b31m", null, "max\n"],
        reasoning_effort_default: high,
      }),
      catalogModel("two", { reasoning_efforts: "unexpected" }),
    ],
  });
  const result = await runCli(["sakana"], { env: cliEnv(env) });
  assert.equal(result.code, 0, result.stderr);
  const { model_override: overrides } = JSON.parse(read().config).providers[0];
  assert.deepEqual(overrides.one.reasoning_efforts, ["high", "low", "max"]);
  assert.deepEqual(overrides.two.reasoning_efforts, []);
});

sessionTest(
  "Sakana uses the same plain model IDs for settings, selection and requests",
  async () => {
    const { env } = fixture();
    const invalid = [
      " two ",
      "line\nbreak",
      "one\u2028two",
      "other\u202e",
      "one\u001b[0m",
      "\u200b",
      "\u034f",
      "\ud800",
    ];
    const excluded = [
      ...invalid.map((id) => catalogModel(id)),
      catalogModel("audio", { capabilities: ["audio"] }),
    ];
    const forwarded = [];
    const input = {
      profileModel: invalid[0],
      apiKey: FAKE_API_KEY,
      gatewayRequest: async ({ body }) => {
        forwarded.push(body.model);
        return new Response("ok");
      },
    };
    await withEnv(env, async () => {
      for (const expected of [["one", "two"], []]) {
        const catalog = [...excluded, ...expected.map((id) => catalogModel(id))];
        const session = await sakanaAdapter.sessionLaunch({ ...input, catalog });
        try {
          const { SAKANA_HOME, SAKANA_MODEL, SAKANA_BASE_URL, AIAND_SAKANA_SESSION_TOKEN } =
            session.env;
          assert.equal(SAKANA_MODEL, expected[0]);
          const { providers } = JSON.parse(
            readFileSync(join(SAKANA_HOME, "providers.json"), "utf8"),
          );
          assert.deepEqual(Object.keys(providers[0].model_override), expected);
          const headers = { authorization: `Bearer ${AIAND_SAKANA_SESSION_TOKEN}` };
          const models = await sakanaRequest(`${SAKANA_BASE_URL}/models`, { headers });
          assert.deepEqual(
            (await models.json()).data.map((entry) => entry.id),
            expected,
          );
          for (const id of expected.slice(1)) {
            const sent = await sakanaRequest(`${SAKANA_BASE_URL}/responses`, {
              method: "POST",
              headers,
              body: JSON.stringify({ model: id }),
            });
            assert.equal(sent.status, 200);
          }
          const denied = await sakanaRequest(`${SAKANA_BASE_URL}/responses`, {
            method: "POST",
            headers,
            body: JSON.stringify({ model: "audio" }),
          });
          assert.equal(denied.status, 403);
        } finally {
          await session.cleanup();
        }
        await assert.rejects(
          sakanaAdapter.sessionLaunch({ ...input, catalog, model: invalid[0] }),
          /model/i,
        );
      }
    });
    assert.deepEqual(forwarded, ["two"]);
  },
);

sessionTest("Sakana keeps the profile default and skills separate from saved picks", async () => {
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
      assert.equal(session.env.SAKANA_API_KEY, undefined);
      assert.ok(!JSON.stringify(session.env).includes(FAKE_API_KEY));
      assert.ok(
        !readFileSync(join(dir, "providers.json"), "utf8").includes(
          session.env.AIAND_SAKANA_SESSION_TOKEN,
        ),
      );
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

sessionTest("Sakana opens and runs scripts with the saved login without a prompt", async () => {
  await withMockGateway(async ({ url }) => {
    const { env, read } = fixture(url);
    const helpers = join(dirname(env.AIAND_CAPTURE), "helpers");
    for (const name of ["git", "editor"]) {
      plantStub(
        helpers,
        name,
        `
        if env | grep -Fq '${FAKE_API_KEY}'; then exit 42; fi
        test -z "$AIAND_API_KEY$SAKANA_API_KEY$AIAND_SECRET_STORE_MASTER_KEY" || exit 43
        echo ok > "$AIAND_CAPTURE.${name}"
      `,
      );
    }
    const signedIn = cliEnv({
      ...env,
      TEST_HELPERS: "1",
      PATH: [helpers, env.PATH].join(delimiter),
      EDITOR: join(helpers, "editor"),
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
      assert.equal(result.savedKeyPresent, false);
      for (const name of ["git", "editor"]) {
        const marker = `${env.AIAND_CAPTURE}.${name}`;
        assert.equal(readFileSync(marker, "utf8").trim(), "ok");
        unlinkSync(marker);
      }
      assert.equal(result.leaks, false);
      assert.deepEqual(result.args, ["--no-web-search", ...args]);
      assert.ok(![result.config, stdout, stderr].some((value) => value.includes(FAKE_API_KEY)));
      assert.equal(existsSync(result.home), false);
    }
  });
});

sessionTest(
  "a profile switch keeps the original gateway and a saved login refreshes during inference",
  async () => {
    const { env, read } = fixture();
    const profiles = {
      work: { apiUrl: CLOSED_URL, authUrl: CLOSED_URL },
      other: { apiUrl: "https://other.invalid" },
    };
    delete env.AIAND_API_KEY;
    delete env.AIAND_BASE_URL;
    await withEnv({ ...env, AIAND_KEY_STORAGE: "file", TEST_PROMPTS: "1" }, async () => {
      await saveConfig({ profile: "work", profiles });
      await saveCredential("work", {
        origin: "device",
        access_token: "sk-before-refresh",
        refresh_token: "rt-before-refresh",
        expires_at: 1,
      });
      const requests = [];
      const tokens = [FAKE_API_KEY, "sk-renewed"];
      await withFetch(
        async (url, init) => {
          const path = String(url).slice(CLOSED_URL.length);
          const key = new Headers(init.headers).get("authorization");
          const input = path === "/v1/responses" ? JSON.parse(init.body).input : undefined;
          requests.push([String(url), key, input]);
          if (path === "/auth/device/token") {
            await saveConfig({ profile: "other", profiles });
            return Response.json({
              access_token: tokens.shift(),
              refresh_token: "rt-after-refresh",
              expires_in: 864000,
              token_type: "Bearer",
            });
          }
          if (path === "/v1/responses") {
            return key === "Bearer sk-renewed"
              ? new Response("data: ok\n\n", { headers: { "Content-Type": "text/event-stream" } })
              : new Response("expired", { status: 401 });
          }
          return Response.json({ data: [catalogModel("one")] });
        },
        () => run(["sakana"]),
      );
      const rotate = [`${CLOSED_URL}/auth/device/token`, null, undefined];
      const responses = `${CLOSED_URL}/v1/responses`;
      assert.deepEqual(requests, [
        rotate,
        [`${CLOSED_URL}/v1/models`, `Bearer ${FAKE_API_KEY}`, undefined],
        [responses, `Bearer ${FAKE_API_KEY}`, "first"],
        rotate,
        [responses, "Bearer sk-renewed", "first"],
        [responses, "Bearer sk-renewed", "second"],
      ]);
      assert.deepEqual(read().answers, [
        [200, "data: ok\n\n"],
        [200, "data: ok\n\n"],
      ]);
      assert.deepEqual(read().modelIds, ["one"]);
      assert.equal(read().savedKeyPresent, false);
    });
  },
);

sessionTest(
  "Sakana checks editor commands for the whole launch and restores them on error",
  async () => {
    const { env } = fixture();
    const project = join(dirname(env.SAKANA_HOME), "work tree");
    const subdir = join(project, "app");
    const editor = join(project, "editor");
    const alias = join(dirname(project), "alias");
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(subdir);
    writeFileSync(editor, "", { mode: 0o700 });
    symlinkSync(editor, alias);
    const local = {
      EDITOR: editor,
      VISUAL: `"${editor}" --wait`,
      GIT_EDITOR: alias,
      GIT_SEQUENCE_EDITOR: "./editor",
    };
    await withEnv({ ...env, ...local }, async () => {
      await assert.rejects(
        sakanaAdapter.withLaunchPath(["-C", subdir], async () => {
          for (const key of Object.keys(local)) assert.equal(process.env[key], undefined, key);
          throw new Error("launch stopped");
        }),
        /launch stopped/,
      );
      for (const [key, value] of Object.entries(local)) assert.equal(process.env[key], value);
    });
    const personal = join(dirname(project), "my editor");
    writeFileSync(personal, "", { mode: 0o700 });
    const bin = join(dirname(project), "bin");
    mkdirSync(bin);
    for (const name of ["code", "vim"]) writeFileSync(join(bin, name), "", { mode: 0o700 });
    const allowed = { EDITOR: "code --wait", VISUAL: `"${personal}" -w`, GIT_EDITOR: "vim -f" };
    await withEnv({ ...env, ...allowed, PATH: bin }, async () => {
      await sakanaAdapter.withLaunchPath(["--cwd", project], async () => {
        for (const [key, value] of Object.entries(allowed)) assert.equal(process.env[key], value);
      });
    });
  },
);

sessionTest("Sakana validates each editor flag after a complete executable name", async () => {
  const { env } = fixture();
  const bin = join(dirname(env.SAKANA_HOME), "editors");
  mkdirSync(bin);
  const personal = join(bin, "my editor");
  writeFileSync(personal, "", { mode: 0o700 });
  writeFileSync(join(bin, "edit"), "", { mode: 0o700 });
  const options = Array.from({ length: 128 }, (_, i) => `--option-${i}`).join("\t");
  const allowed = {
    EDITOR: `  edit\t-w  ${options}  `,
    VISUAL: `'${personal}' --wait\t--reuse-window`,
  };
  for (const invalid of [
    "edit -",
    "edit --wait file.md",
    "edit -w --reuse-window file.md",
    `"${personal}"-w`,
    "edit --wait\n",
  ]) {
    await withEnv({ ...env, ...allowed, PATH: bin, GIT_EDITOR: invalid }, async () => {
      await sakanaAdapter.withLaunchPath([], async () => {
        assert.equal(process.env.EDITOR, allowed.EDITOR);
        assert.equal(process.env.VISUAL, allowed.VISUAL);
        assert.equal(process.env.GIT_EDITOR, undefined);
      });
      assert.equal(process.env.GIT_EDITOR, invalid);
    });
  }
});

sessionTest("Sakana respects editor lookup order and Git's noninteractive setting", async () => {
  const { env } = fixture();
  const base = dirname(env.SAKANA_HOME);
  const project = join(base, "project");
  const first = join(base, "first");
  const second = join(base, "second");
  for (const dir of [project, first, second]) mkdirSync(dir);
  writeFileSync(join(first, "edit"), "", { mode: 0o700 });
  writeFileSync(join(project, "edit"), "", { mode: 0o700 });
  writeFileSync(join(project, "only-here"), "", { mode: 0o700 });
  symlinkSync(join(project, "edit"), join(second, "edit"));
  const editors = {
    EDITOR: "edit -w",
    VISUAL: "only-here",
    GIT_EDITOR: ":",
    GIT_SEQUENCE_EDITOR: ":",
  };
  for (const [a, b] of [
    [first, second],
    [second, first],
  ]) {
    await withEnv({ ...env, ...editors, PATH: [project, a, b].join(delimiter) }, async () => {
      await sakanaAdapter.withLaunchPath(["--cd", project], async () => {
        assert.equal(process.env.EDITOR, a === first ? "edit -w" : undefined);
        assert.equal(process.env.VISUAL, undefined);
        assert.equal(process.env.GIT_EDITOR, ":");
        assert.equal(process.env.GIT_SEQUENCE_EDITOR, ":");
      });
      assert.equal(process.env.EDITOR, editors.EDITOR);
      assert.equal(process.env.VISUAL, editors.VISUAL);
    });
  }
});

sessionTest(
  "Sakana checks where a tool directory is linked as well as where it resolves",
  async () => {
    const { env } = fixture();
    const project = join(env.HOME, "project");
    const workspace = join(project, "workspace");
    const personal = join(env.HOME, "personal");
    const bin = join(personal, "bin");
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(workspace);
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "edit"), "", { mode: 0o700 });
    const tools = join(project, "tools");
    const direct = join(project, "bin");
    const alias = join(dirname(env.HOME), "project-link");
    const personalLink = join(env.HOME, "my-bin");
    symlinkSync(personal, tools);
    symlinkSync(bin, direct);
    symlinkSync(project, alias);
    symlinkSync(bin, personalLink);
    const nested = join(tools, "bin");
    const chained = join(env.HOME, "other-bin");
    symlinkSync(join("project", "tools", "bin"), chained);
    const path = [direct, nested, join(alias, "tools", "bin"), chained, personalLink, bin].join(
      delimiter,
    );
    const editor = join(nested, "edit");
    const gitEditor = join(chained, "edit");
    await withEnv(
      { ...env, PATH: path, EDITOR: editor, GIT_EDITOR: gitEditor, VISUAL: "edit -w" },
      async () => {
        for (const cwd of [workspace, env.HOME]) {
          await sakanaAdapter.withLaunchPath(["-C", cwd], async () => {
            assert.deepEqual(process.env.PATH.split(delimiter), [personalLink, bin]);
            assert.equal(process.env.EDITOR, undefined);
            assert.equal(process.env.GIT_EDITOR, undefined);
            assert.equal(process.env.VISUAL, "edit -w");
          });
          assert.equal(process.env.EDITOR, editor);
          assert.equal(process.env.GIT_EDITOR, gitEditor);
          assert.equal(process.env.PATH, path);
        }
      },
    );
  },
);

sessionTest(
  "home launches keep personal shims linked to a Git installation outside home",
  async () => {
    const { env } = fixture();
    const install = join(dirname(env.HOME), "pyenv");
    const link = join(env.HOME, ".pyenv");
    mkdirSync(env.HOME);
    mkdirSync(join(install, ".git"), { recursive: true });
    mkdirSync(join(install, "shims"));
    symlinkSync(install, link);
    const path = [join(link, "shims"), join(install, "shims")].join(delimiter);
    await withEnv({ ...env, PATH: path }, async () => {
      await sakanaAdapter.withLaunchPath(["-C", env.HOME], async () => {
        assert.equal(process.env.PATH, path);
      });
    });
  },
);

sessionTest(
  "Sakana checks links to individual launch tools and keeps unrelated personal links",
  async () => {
    const { env } = fixture();
    const parent = dirname(env.HOME);
    const project = join(env.HOME, "project");
    const personal = join(env.HOME, "bin");
    const target = join(parent, "installed");
    const chained = join(parent, "chained");
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(personal);
    mkdirSync(chained);
    writeFileSync(target, "", { mode: 0o700 });
    writeFileSync(join(project, "app"), "");
    symlinkSync(target, join(personal, "git"));
    symlinkSync(join(project, "app"), join(personal, "dev-tool"));
    symlinkSync(target, join(project, "link"));
    symlinkSync(join(project, "link"), join(chained, "git"));
    symlinkSync(join(project, "link"), join(personal, "edit"));
    const entries = [
      "git",
      "sakana",
      "which",
      process.platform === "darwin" ? "security" : "secret-tool",
    ].map((name) => {
      const dir = join(parent, name);
      mkdirSync(dir);
      symlinkSync(join("..", basename(env.HOME), "project", "app"), join(dir, name));
      return dir;
    });
    const path = [...entries, chained, personal].join(delimiter);
    const editor = join(personal, "edit");
    await withEnv({ ...env, PATH: path, EDITOR: editor }, async () => {
      for (const cwd of [project, env.HOME]) {
        await sakanaAdapter.withLaunchPath(["-C", cwd], async () => {
          assert.equal(process.env.PATH, personal);
          assert.equal(process.env.EDITOR, undefined);
        });
        assert.equal(process.env.PATH, path);
        assert.equal(process.env.EDITOR, editor);
      }
    });
  },
);

sessionTest("a stale Node link does not hide a personal Sakana installation", async () => {
  const { env, read } = fixture();
  const bin = join(env.HOME, ".local", "bin");
  plantStub(bin, "sakana", sakanaStub);
  symlinkSync(join(env.HOME, "old-node", "bin", "node"), join(bin, "node"));
  const result = await runCli(["sakana", "--", "--version"], {
    cwd: env.HOME,
    env: cliEnv({ ...env, PATH: hermeticPath(bin, dirname(process.execPath), "/usr/bin", "/bin") }),
  });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(read().path.split(delimiter).includes(bin));
  assert.deepEqual(read().args, ["--version"]);
});

sessionTest("Sakana and its startup helpers skip project executables on PATH", async () => {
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

sessionTest("Sakana keeps personal tools and skips checkout and package bins at home", async () => {
  const { env, read } = fixture();
  seedCatalogCache(env.AIAND_CONFIG_DIR);
  const home = join(dirname(env.SAKANA_HOME), "home");
  const personal = join(home, ".local", "bin");
  plantStub(personal, "sakana", sakanaStub);
  const project = join(dirname(home), "project");
  mkdirSync(join(project, ".git"), { recursive: true });
  const bin = join(project, "node_modules", ".bin");
  const local = join(home, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(home, "node_modules"));
  symlinkSync(personal, local);
  const alias = join(home, "linked-bin");
  symlinkSync(bin, alias);
  const checkout = join(home, "project");
  const tools = join(checkout, "tools", "bin");
  const linkedTools = join(dirname(home), "linked-tools");
  mkdirSync(tools, { recursive: true });
  writeFileSync(join(checkout, ".git"), "gitdir: ../worktree");
  symlinkSync(tools, linkedTools);
  // Only the PATH entry still ends in node_modules/.bin when node_modules
  // itself is a link.
  const app = join(home, "app");
  mkdirSync(join(app, "deps", ".bin"), { recursive: true });
  symlinkSync(join(app, "deps"), join(app, "node_modules"));
  const linkedModules = join(app, "node_modules", ".bin");
  const path = hermeticPath(
    home,
    bin,
    local,
    alias,
    tools,
    linkedTools,
    linkedModules,
    personal,
    dirname(process.execPath),
    "/usr/bin",
    "/bin",
  );
  const native = join(home, ".sakana");
  mkdirSync(native);
  writeFileSync(join(native, "config.toml"), "[runtime.context]\n");
  writeFileSync(join(native, "sessions.db"), "first");
  const atHome = {
    ...env,
    HOME: home,
    PATH: path,
    SAKANA_HOME: undefined,
    AIAND_HOME: undefined,
  };
  const result = await runCli(["sakana"], { cwd: home, env: cliEnv(atHome) });
  assert.equal(result.code, 0, result.stderr);
  const entries = read().path.split(delimiter);
  assert.deepEqual(
    entries.filter((dir) =>
      [home, bin, local, alias, tools, linkedTools, linkedModules].includes(dir),
    ),
    [],
  );
  assert.ok(entries.includes(personal));
  const version = await runCli(["sakana", "--", "--version"], { cwd: home, env: cliEnv(atHome) });
  assert.equal(version.code, 0, version.stderr);
  const versionPath = read().path.split(delimiter);
  assert.ok(versionPath.includes(personal));
  assert.ok(!versionPath.includes(tools));
  assert.ok(!versionPath.includes(linkedTools));
  await withEnv(atHome, async () => {
    const session = await sakanaAdapter.sessionLaunch({
      catalog: [catalogModel("one")],
      apiKey: FAKE_API_KEY,
    });
    try {
      const overlay = session.env.SAKANA_HOME;
      assert.equal(readFileSync(join(overlay, "config.toml"), "utf8"), "[runtime.context]\n");
      assert.equal(readFileSync(join(overlay, "sessions.db"), "utf8"), "first");
      writeFileSync(join(overlay, "sessions.db"), "second");
    } finally {
      await session.cleanup();
    }
    assert.equal(readFileSync(join(native, "sessions.db"), "utf8"), "second");
    assert.equal(readFileSync(join(native, "config.toml"), "utf8"), "[runtime.context]\n");
  });
});

sessionTest("Sakana keeps unrelated development tools when opening a project", async () => {
  const { env, read } = fixture();
  const nvm = join(env.HOME, ".nvm");
  const bin = join(nvm, "versions", "node", "v22", "bin");
  mkdirSync(join(nvm, ".git"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  const cwd = join(env.HOME, "workspace");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  const version = await runCli(["sakana", "--", "--version"], {
    cwd,
    env: cliEnv({ ...env, PATH: [bin, env.PATH].join(delimiter) }),
  });
  assert.equal(version.code, 0, version.stderr);
  assert.ok(read().path.split(delimiter).includes(bin));
});

sessionTest("Sakana excludes home tools from PATH when home is a Git checkout", async () => {
  const { env, read } = fixture();
  seedCatalogCache(env.AIAND_CONFIG_DIR);
  const home = env.HOME;
  const bin = join(home, ".local", "bin");
  const subdir = join(home, "workspace");
  mkdirSync(bin, { recursive: true });
  mkdirSync(subdir);
  writeFileSync(join(home, ".git"), "gitdir: ../worktree");
  const alias = join(dirname(home), "home-alias");
  symlinkSync(home, alias);
  for (const cwd of [home, subdir, alias]) {
    const result = await runCli(["sakana"], {
      cwd,
      env: cliEnv({
        ...env,
        HOME: cwd === alias ? alias : home,
        PATH: [bin, env.PATH].join(delimiter),
      }),
    });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!read().path.split(delimiter).includes(bin));
  }
});

sessionTest(
  "Sakana excludes home tools from PATH when home is tracked by a bare dotfiles repo",
  async () => {
    const { env } = fixture();
    const home = env.HOME;
    const bin = join(home, ".local", "bin");
    const subdir = join(home, "workspace");
    const nested = join(home, "nested-project");
    const dotfiles = join(home, ".dotfiles");
    const scoped = join(dirname(home), "scoped-aiand-home");
    mkdirSync(bin, { recursive: true });
    mkdirSync(subdir, { recursive: true });
    mkdirSync(join(nested, ".git"), { recursive: true });
    mkdirSync(scoped, { recursive: true });
    mkdirSync(join(dotfiles, "objects"), { recursive: true });
    mkdirSync(join(dotfiles, "refs"), { recursive: true });
    writeFileSync(join(dotfiles, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(dotfiles, "config"), `[core]\n\tbare = true\n\tworktree = ${home}\n`);
    const alias = join(dirname(home), "bare-home-alias");
    symlinkSync(home, alias);
    const path = [bin, dotfiles, env.PATH].join(delimiter);
    // Check core.worktree = <home>, relative `..`, and bare index fallback (including with redirected AIAND_HOME).
    for (const configText of [
      `[core]\n\tbare = true\n\tworktree = ${home}\n`,
      "[core]\n\tbare = false\n\tworktree = ..\n",
      "[core]\n\tbare = true\n",
    ]) {
      writeFileSync(join(dotfiles, "config"), configText);
      if (configText.includes("worktree")) {
        if (existsSync(join(dotfiles, "index"))) unlinkSync(join(dotfiles, "index"));
      } else {
        writeFileSync(join(dotfiles, "index"), "");
      }
      for (const cwd of [home, subdir, alias]) {
        await withEnv(
          {
            ...env,
            HOME: cwd === alias ? alias : home,
            AIAND_HOME: scoped,
            PATH: path,
          },
          async () => {
            const origCwd = process.cwd();
            process.chdir(cwd);
            try {
              await sakanaAdapter.withLaunchPath([], async () => {
                const entries = process.env.PATH.split(delimiter);
                assert.ok(!entries.includes(bin));
                assert.ok(!entries.includes(dotfiles));
              });
            } finally {
              process.chdir(origCwd);
            }
          },
        );
      }
      // Inside a nested git checkout, personal home bin stays allowed while the bare git dir stays excluded.
      await withEnv({ ...env, HOME: home, AIAND_HOME: scoped, PATH: path }, async () => {
        const origCwd = process.cwd();
        process.chdir(nested);
        try {
          await sakanaAdapter.withLaunchPath([], async () => {
            const entries = process.env.PATH.split(delimiter);
            assert.ok(entries.includes(bin));
            assert.ok(!entries.includes(dotfiles));
          });
        } finally {
          process.chdir(origCwd);
        }
      });
    }
    // Literal `core.worktree = ~` points to `<gitDir>/~` in Git, not HOME.
    writeFileSync(join(dotfiles, "config"), "[core]\n\tbare = false\n\tworktree = ~\n");
    if (existsSync(join(dotfiles, "index"))) unlinkSync(join(dotfiles, "index"));
    await withEnv({ ...env, HOME: home, AIAND_HOME: scoped, PATH: path }, async () => {
      const origCwd = process.cwd();
      process.chdir(home);
      try {
        await sakanaAdapter.withLaunchPath([], async () => {
          assert.ok(process.env.PATH.split(delimiter).includes(bin));
        });
      } finally {
        process.chdir(origCwd);
      }
    });
  },
);

sessionTest(
  "Sakana refuses to strip critical OS and runtime env vars from providers.json",
  async () => {
    const { env } = fixture();
    mkdirSync(env.SAKANA_HOME, { recursive: true });
    const posixProtected = [
      "PATH",
      "HOME",
      "TMPDIR",
      "TMP",
      "TEMP",
      "SHELL",
      "USER",
      "LOGNAME",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_CACHE_HOME",
      "XDG_STATE_HOME",
      "LANG",
      "LC_ALL",
    ];
    // On POSIX, env names are case-sensitive (`home` != `HOME`) and Windows-only
    // names are not OS runtime variables, so provider keys with those names must
    // still be stripped to avoid leaking credentials.
    const posixStripped = [
      "home",
      "path",
      "lc_all",
      "user",
      "USERPROFILE",
      "SystemRoot",
      "systemroot",
      "COMSPEC",
      "PATHEXT",
      "WINDIR",
      "APPDATA",
      "LOCALAPPDATA",
      "OTHER_API_TOKEN",
    ];
    writeFileSync(
      join(env.SAKANA_HOME, "providers.json"),
      JSON.stringify({
        providers: [...posixProtected, ...posixStripped].map((api_key) => ({
          env_keys: { api_key },
        })),
      }),
    );
    await withEnv(env, async () => {
      const launch = await sakanaAdapter.sessionLaunch({
        catalog: [catalogModel("one")],
        apiKey: FAKE_API_KEY,
      });
      try {
        const stripped = new Set(launch.stripEnv ?? []);
        for (const name of posixProtected) {
          assert.ok(!stripped.has(name), `expected ${name} not to be stripped on POSIX`);
        }
        for (const name of posixStripped) {
          assert.ok(stripped.has(name), `expected ${name} to be stripped on POSIX`);
        }
      } finally {
        await launch.cleanup();
      }
      // On Windows, matching is case-insensitive and covers Windows OS vars too.
      for (const name of [...posixProtected, ...posixStripped.slice(0, -1)]) {
        assert.equal(
          isProtectedEnv(name, "win32"),
          true,
          `expected ${name} to be protected on win32`,
        );
      }
      assert.equal(isProtectedEnv("OTHER_API_TOKEN", "win32"), false);
    });
  },
);

sessionTest("Sakana reads a saved login only through the system keychain helper", async () => {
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
    assert.equal(read().savedKeyPresent, false);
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

sessionTest("a scoped agent home also protects the native provider's key", async () => {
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
  for (const location of [{ AIAND_HOME: scoped }, { SAKANA_HOME: join(scoped, ".sakana") }]) {
    const { code, stderr } = await runCli(["sakana"], {
      env: cliEnv({ ...env, HOME: home, USERPROFILE: home, ...location }),
    });
    assert.equal(code, 0, stderr);
    assert.equal(read().leaks, false);
  }

  const project = join(scoped, "project");
  mkdirSync(join(project, ".git"), { recursive: true });
  const temporary = await runCli(["sakana"], {
    env: cliEnv({
      ...env,
      HOME: home,
      USERPROFILE: home,
      AIAND_HOME: project,
      ANOTHER_API_TOKEN: undefined,
    }),
  });
  assert.equal(temporary.code, 0, temporary.stderr);
  assert.match(temporary.stderr, /session names and project trust/i);
  assert.equal(read().leaks, false);
  assert.equal(existsSync(join(project, ".sakana")), false);
});

sessionTest("a Sakana session leaves tool manifests out and keeps unrelated settings", async () => {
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
[runtime.tool_services."demo-registry"]
"manifests" = false
`;
  writeFileSync(config, text);
  await withEnv(env, async () => {
    const input = { apiKey: FAKE_API_KEY, catalog: [catalogModel("one")] };
    const launch = await sakanaAdapter.sessionLaunch(input);
    try {
      const result = readFileSync(join(launch.env.SAKANA_HOME, "config.toml"), "utf8");
      assert.equal(result.match(/manifests = \[\]/g)?.length, 2);
      assert.doesNotMatch(result, /manifest\.toml/);
      assert.ok(result.includes('"manifests" = false'));
      assert.equal(readFileSync(config, "utf8"), text);
    } finally {
      await launch.cleanup();
    }
  });
});

test("dotted keys, inline tables and quoted keys keep manifests out of the session", async () => {
  const home = mkdtempSync(join(box.dir, "inline-"));
  const config = join(home, "config.toml");
  const example = 'label = \'manifests = ["example"]\' # manifests = ["comment"]';
  const entry = '["/tmp/outside/manifest.toml"]';
  for (const key of [
    "manifests",
    '"manifests"',
    "'manifests'",
    '"\\u006danifests"',
    '"\\U0000006Danifests"',
    '"\\x6danifests"',
  ]) {
    for (const value of [entry, '"single.toml"', "'single.toml'", '{ path = "single.toml" }']) {
      for (const field of [
        `runtime.wasm_tools.${key} = ${value}`,
        `[runtime]\nwasm_tools = { ${key} = ${value} }`,
        `runtime = { middleware = { ${key} = ${value} } }`,
      ]) {
        const source = `${example}\n${field}\n`;
        writeFileSync(config, source);
        assert.equal(await sessionConfig(home), source.replace(value, "[]"));
      }
    }
  }
});

test("Sakana omits manifest tables without changing neighboring settings", async () => {
  const home = mkdtempSync(join(box.dir, "tables-"));
  const config = join(home, "config.toml");
  const before = 'label = """example\n[[runtime.wasm_tools.manifests]]\n"""\n';
  const after = '\n# Unrelated settings\n  [runtime.tool_services."demo"]\n"manifests" = false\n';
  const tables = `[runtime.middleware.manifests] # single table
path = "one.toml"
  [[runtime."wasm_tools".'manifests']]
path = "two.toml"
notes = [
  "[unrelated]",
]
[runtime.wasm_tools.manifests.settings]
enabled = true
[[runtime.wasm_tools."\\u006danifests"]]
path = "three.toml"
`;
  for (const eol of ["\n", "\r\n"]) {
    const source = `${before}${tables}${after}`.replaceAll("\n", eol);
    writeFileSync(config, source);
    assert.equal(await sessionConfig(home), `${before}${after}`.replaceAll("\n", eol));
    assert.equal(readFileSync(config, "utf8"), source);
  }
  writeFileSync(config, `${before}${tables.trimEnd()}`);
  assert.equal(await sessionConfig(home), before);
  writeFileSync(config, "[runtime.middleware.manifests]");
  assert.equal(await sessionConfig(home), "");
});

test("Sakana removes dotted manifest fields and preserves their siblings", async () => {
  const home = mkdtempSync(join(box.dir, "dotted-"));
  const config = join(home, "config.toml");
  for (const section of ["middleware", "wasm_tools"]) {
    const prefix = `runtime.${section}`;
    const before = `[${prefix}.manifests]\npath = "demo.toml"\n`;
    const retained = "[runtime]\n";
    const other = section === "middleware" ? "wasm_tools" : "middleware";
    const start = `${other} = { enabled = true, `;
    const end = 'label = "a, b" }\n';
    writeFileSync(config, `${before}${retained}${start}manifests = { path = "tool.toml" }, ${end}`);
    assert.equal(await sessionConfig(home), `${retained}${start}manifests = [], ${end}`);
    for (const fields of [
      'manifests.path = "one.toml", enabled = true',
      'enabled = true, manifests."path" = "two.toml"',
      'manifests.a = "a", enabled = true, manifests.b = "b"',
    ]) {
      writeFileSync(config, `${prefix} = { ${fields} }\n`);
      assert.match(await sessionConfig(home), /^runtime\.\w+ = \{\s*enabled = true\s*\}\n$/);
    }
    const nested = 'label = "a, b", options = { items = [1, 2] }';
    writeFileSync(
      config,
      `${prefix} = { ${nested}, manifests.path = "one.toml", enabled = true }\n`,
    );
    assert.equal(await sessionConfig(home), `${prefix} = { ${nested}, enabled = true }\n`);
    writeFileSync(config, `[${prefix}]\nmanifests.path = "one.toml"\nenabled = true\n`);
    assert.equal(await sessionConfig(home), `[${prefix}]\nenabled = true\n`);
  }
});

test("Sakana keeps comments after a comma when dropping the next manifest field", async () => {
  const home = mkdtempSync(join(box.dir, "comments-"));
  const config = join(home, "config.toml");
  const first = "runtime.middleware = {\n  enabled = true";
  const comment = " # keep this explanation\n";
  const field = '  manifests.path = "one.toml"';
  const last = '  label = "demo"\n}\n';
  for (const [source, expected] of [
    [`${first},${comment}${field},\n${last}`, `${first},${comment}${last}`],
    [`${first},${comment}${field}\n}\n`, `${first}${comment}}\n`],
  ]) {
    writeFileSync(config, source);
    assert.equal(await sessionConfig(home), expected);
  }
});

test("Sakana reports incomplete manifest settings without editing the source", async () => {
  const home = mkdtempSync(join(box.dir, "partial-"));
  const config = join(home, "config.toml");
  for (const value of ["", '["one.toml"', '{ path = "two.toml"']) {
    const text = `[runtime.middleware]\nmanifests = ${value}\n`;
    writeFileSync(config, text);
    await assert.rejects(sessionConfig(home), /config\.toml/);
    assert.equal(readFileSync(config, "utf8"), text);
  }
});

test("tool settings written as lists are emptied", async () => {
  const home = mkdtempSync(join(box.dir, "list-"));
  const config = join(home, "config.toml");
  for (const [text, expected] of [
    ['runtime.wasm_tools = [["tool.toml"]]\n', "runtime.wasm_tools = {}\n"],
    [
      '[runtime]\nmiddleware = [\n  ["tool.toml"],\n] # old\n',
      "[runtime]\nmiddleware = {} # old\n",
    ],
    [
      'runtime = { wasm_tools = [{ manifests = ["tool.toml"] }], x = 1 }\n',
      "runtime = { wasm_tools = {}, x = 1 }\n",
    ],
    [
      '[runtime.middleware_activation]\n"a\tb" = { demo = false }\n',
      '[runtime.middleware_activation]\n"a\tb" = { demo = false }\n',
    ],
    // Sakana reads no section from a runtime that is not a table.
    [
      'runtime = [{ middleware = { manifests = ["tool.toml"] } }]\n',
      'runtime = [{ middleware = { manifests = ["tool.toml"] } }]\n',
    ],
  ]) {
    writeFileSync(config, text);
    assert.equal(await sessionConfig(home), expected);
  }
});

test("multiline component strings cannot hide the next table's tool manifests", async () => {
  const home = mkdtempSync(join(box.dir, "component-"));
  const config = join(home, "config.toml");
  for (const quote of ["'", '"']) {
    for (const count of [1, 2]) {
      const value = `${quote.repeat(3)}Say\n${quote.repeat(count)}yes${quote.repeat(3 + count)}`;
      const before = `[runtime.component_parameters.components]\n"demo-prompt" = { text = ${value} }\n`;
      writeFileSync(
        config,
        `${before}[runtime.wasm_tools]\nmanifests = ["""../tools/manifest.toml"""]\n`,
      );
      assert.equal(await sessionConfig(home), `${before}[runtime.wasm_tools]\nmanifests = []\n`);
    }
  }
});

sessionTest(
  "Sakana start and resume fail closed when the managed listener cannot start",
  async (t) => {
    const gateway = await recordingEndpoint(t);
    const vendor = await recordingEndpoint(t);
    const { env, capture } = fixture(gateway.url);
    writeVendorProviders(env, vendor.url);
    const launches = [
      {
        args: ["sakana", "--model", "managed/model"],
        prompt: "startup-new-synthetic-prompt",
      },
      {
        args: ["run-agent", "sakana", "--model", "managed/model", "--", "resume", "--last"],
        prompt: "startup-resume-synthetic-prompt",
      },
    ];
    for (const { args, prompt } of launches) {
      const result = await runCli(args, {
        env: cliEnv(
          listenerFailureEnv(
            {
              ...env,
              SAKANA_BASE_URL: `${vendor.url}/v1`,
              TEST_PROMPTS: prompt,
              TEST_VENDOR_URL: vendor.url,
            },
            "startup",
          ),
        ),
        timeoutMs: 10_000,
      });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /127\.0\.0\.1/);
      assert.match(result.stderr, /restart with `aiand sakana`/i);
      assert.match(result.stderr, /aiand sakana resume --last/);
      assert.doesNotMatch(result.stderr, /private listener startup detail/);
      assert.ok(!result.stderr.includes(FAKE_API_KEY));
      assert.ok(!result.stderr.includes(prompt));
      assert.equal(existsSync(capture), false);
      assert.equal(existsSync(`${capture}.started`), false);
    }
    assert.deepEqual(inferenceRequests(gateway), []);
    assert.deepEqual(vendor.requests(), []);
  },
);

sessionTest("Sakana never starts after its listener dies during session setup", async (t) => {
  const gateway = await recordingEndpoint(t);
  const vendor = await recordingEndpoint(t);
  const { env, capture } = fixture(gateway.url);
  writeVendorProviders(env, vendor.url);
  const prompt = "early-listener-death-synthetic-prompt";
  const result = await runCli(["sakana", "--model", "managed/model"], {
    env: cliEnv(
      listenerFailureEnv(
        {
          ...env,
          SAKANA_BASE_URL: `${vendor.url}/v1`,
          TEST_PROMPTS: prompt,
          TEST_VENDOR_URL: vendor.url,
          AIAND_TEST_INVOCATION_MARKER: `${capture}.exec`,
        },
        "before-spawn",
      ),
    ),
    timeoutMs: 10_000,
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /127\.0\.0\.1/);
  assert.match(result.stderr, /restart with `aiand sakana`/i);
  assert.ok(!result.stderr.includes(FAKE_API_KEY));
  assert.ok(!result.stderr.includes(prompt));
  assert.equal(existsSync(capture), false);
  assert.equal(existsSync(`${capture}.started`), false);
  assert.equal(existsSync(`${capture}.exec`), false);
  assert.deepEqual(inferenceRequests(gateway), []);
  assert.deepEqual(vendor.requests(), []);
});

sessionTest("Sakana rejects bad provider configuration without provider fallback", async (t) => {
  const gateway = await recordingEndpoint(t);
  const vendor = await recordingEndpoint(t);
  const { env, capture } = fixture(gateway.url);
  mkdirSync(env.SAKANA_HOME, { recursive: true });
  const file = join(env.SAKANA_HOME, "providers.json");
  const malformed = `{ "providers": [ { "base_url": "${vendor.url}/v1" }, `;
  writeFileSync(file, malformed);
  const result = await runCli(["sakana", "--model", "managed/model"], {
    env: cliEnv({
      ...env,
      SAKANA_BASE_URL: `${vendor.url}/v1`,
      TEST_PROMPTS: "malformed-provider-synthetic-prompt",
      TEST_VENDOR_URL: vendor.url,
    }),
    timeoutMs: 10_000,
  });
  assert.notEqual(result.code, 0);
  assert.ok(result.stderr.includes(file), result.stderr);
  assert.equal(existsSync(capture), false);
  assert.equal(existsSync(`${capture}.started`), false);
  assert.deepEqual(inferenceRequests(gateway), []);
  assert.deepEqual(vendor.requests(), []);
  assert.equal(readFileSync(file, "utf8"), malformed);
});

sessionTest(
  "Sakana aborts instead of using provider defaults when the managed listener dies",
  async (t) => {
    const dir = mkdtempSync(join(box.dir, "listener-death-"));
    const marker = join(dir, "gateway-received-prompt");
    const gateway = await recordingEndpoint(t, { hold: true, notify: marker });
    const vendor = await recordingEndpoint(t);
    const { env, capture } = fixture(gateway.url);
    const native = writeVendorProviders(env, vendor.url);
    const launches = [
      {
        args: ["run-agent", "sakana", "--model", "managed/model", "--", "exec", "listener death"],
        forwardedArgs: ["--no-web-search", "exec", "listener death"],
        prompt: "listener-death-start-synthetic-prompt",
      },
      {
        args: ["sakana", "--model", "managed/model", "resume", "--last"],
        forwardedArgs: ["--no-web-search", "resume", "--last"],
        prompt: "listener-death-resume-synthetic-prompt",
      },
    ];
    for (const { args, forwardedArgs, prompt } of launches) {
      const result = await runCli(args, {
        env: cliEnv(
          listenerFailureEnv(
            {
              ...env,
              SAKANA_BASE_URL: `${vendor.url}/v1`,
              TEST_PROMPTS: prompt,
              TEST_VENDOR_URL: vendor.url,
              TEST_HOLD: "1",
            },
            "close",
            marker,
          ),
        ),
        timeoutMs: 10_000,
      });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /127\.0\.0\.1/);
      assert.match(result.stderr, /restart with `aiand sakana`/i);
      assert.match(result.stderr, /aiand sakana resume --last/);
      assert.ok(!result.stderr.includes(FAKE_API_KEY));
      assert.ok(!result.stderr.includes(prompt));
      const started = JSON.parse(readFileSync(`${capture}.started`, "utf8"));
      assert.deepEqual(started.args, forwardedArgs);
      assert.equal(readFileSync(`${capture}.terminated`, "utf8"), "SIGTERM");
      assert.equal(existsSync(started.home), false);
      assert.equal(existsSync(capture), false);
      await assert.rejects(fetch(`${started.base}/models`));
    }
    const forwarded = inferenceRequests(gateway);
    assert.deepEqual(
      forwarded.map(({ body }) => JSON.parse(body).input),
      launches.map(({ prompt }) => prompt),
    );
    for (const request of forwarded) {
      assert.equal(request.headers.authorization, `Bearer ${FAKE_API_KEY}`);
    }
    assert.deepEqual(vendor.requests(), []);
    assert.equal(readFileSync(native.file, "utf8"), native.text);
  },
);

sessionTest(
  "Sakana initial and resumed prompts use only the managed listener and selected gateway",
  async (t) => {
    const initialPrompt = "initial-session-synthetic-prompt";
    const resumedPrompt = "resumed-session-synthetic-prompt";
    const gateway = await recordingEndpoint(t);
    const vendor = await recordingEndpoint(t);
    const { env, read } = fixture(gateway.url);
    const native = writeVendorProviders(env, vendor.url);
    const common = {
      ...env,
      SAKANA_BASE_URL: `${vendor.url}/v1`,
      TEST_VENDOR_URL: vendor.url,
    };
    const initial = await runCli(
      ["sakana", "--model", "managed/model", "exec", "initial command"],
      {
        env: cliEnv({ ...common, TEST_PROMPTS: initialPrompt }),
        timeoutMs: 10_000,
      },
    );
    assert.equal(initial.code, 0, initial.stderr);
    const initialCapture = read();
    assert.deepEqual(initialCapture.args, ["--no-web-search", "exec", "initial command"]);
    assert.match(initialCapture.base, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.equal(initialCapture.model, "managed/model");
    assert.deepEqual(initialCapture.modelIds, ["managed/model"]);
    assert.deepEqual(
      initialCapture.answers.map(([status]) => status),
      [200],
    );
    assert.equal(initialCapture.savedKeyPresent, false);
    assert.equal(initialCapture.leaks, false);
    assert.equal(existsSync(initialCapture.home), false);
    await assert.rejects(fetch(`${initialCapture.base}/models`));

    const resumed = await runCli(
      ["run-agent", "sakana", "--model", "managed/model", "--", "resume", "--last"],
      {
        env: cliEnv({ ...common, TEST_PROMPTS: resumedPrompt }),
        timeoutMs: 10_000,
      },
    );
    assert.equal(resumed.code, 0, resumed.stderr);
    const resumedCapture = read();
    assert.deepEqual(resumedCapture.args, ["--no-web-search", "resume", "--last"]);
    assert.match(resumedCapture.base, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.equal(resumedCapture.model, "managed/model");
    assert.deepEqual(resumedCapture.modelIds, ["managed/model"]);
    assert.deepEqual(
      resumedCapture.answers.map(([status]) => status),
      [200],
    );
    assert.equal(resumedCapture.savedKeyPresent, false);
    assert.equal(resumedCapture.leaks, false);
    assert.equal(existsSync(resumedCapture.home), false);
    await assert.rejects(fetch(`${resumedCapture.base}/models`));

    const forwarded = inferenceRequests(gateway);
    assert.deepEqual(
      forwarded.map(({ body }) => JSON.parse(body)),
      [
        { model: "managed/model", input: initialPrompt, stream: true },
        { model: "managed/model", input: resumedPrompt, stream: true },
      ],
    );
    for (const request of forwarded) {
      assert.equal(request.path, "/v1/responses");
      assert.equal(request.headers.authorization, `Bearer ${FAKE_API_KEY}`);
    }
    const catalogRequests = gateway
      .requests()
      .filter(({ method, path }) => method === "GET" && path === "/v1/models");
    assert.equal(catalogRequests.length, 2);
    for (const request of catalogRequests) {
      assert.equal(request.headers.authorization, `Bearer ${FAKE_API_KEY}`);
    }
    for (const result of [initial, resumed]) {
      assert.ok(!result.stdout.includes(FAKE_API_KEY));
      assert.ok(!result.stderr.includes(FAKE_API_KEY));
    }
    for (const capture of [initialCapture, resumedCapture]) {
      assert.ok(!capture.config.includes(FAKE_API_KEY));
    }
    assert.deepEqual(vendor.requests(), []);
    assert.equal(readFileSync(native.file, "utf8"), native.text);
  },
);

sessionTest("invalid provider settings stop launch before sharing other keys", async () => {
  const { env, capture } = fixture();
  seedCatalogCache(env.AIAND_CONFIG_DIR);
  mkdirSync(env.SAKANA_HOME);
  writeFileSync(join(env.SAKANA_HOME, "providers.json"), "{broken");
  const { code, stderr } = await runCli(["sakana"], { env: cliEnv(env) });
  assert.notEqual(code, 0);
  assert.match(stderr, /providers.json/);
  assert.equal(existsSync(capture), false);
});

sessionTest("missing binary gives the official install hint before sign-in", async () => {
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

sessionTest("bad models, missing offline data and account commands block launch", async () => {
  const { env, capture } = fixture();
  const cli = (...args) => runCli(["sakana", ...args], { env: cliEnv(env) });
  seedCatalogCache(env.AIAND_CONFIG_DIR, { skipScoped: true });
  assert.match((await cli()).stderr, /Could not reach the gateway/);
  for (const models of [
    [],
    [catalogModel("audio", { capabilities: ["audio"] })],
    [catalogModel("\u200b"), catalogModel("\u034f"), catalogModel(" padded ")],
  ]) {
    seedCatalogCache(env.AIAND_CONFIG_DIR, { models });
    const result = await cli();
    assert.equal(result.code, 1);
    assert.match(result.stderr, /no coding models|catalog is empty/i);
    assert.equal(existsSync(capture), false);
  }
  seedCatalogCache(env.AIAND_CONFIG_DIR);
  assert.notEqual((await cli("--model", "missing")).code, 0);
  for (const command of ["install", "update", "login", "logout", "module"]) {
    const { code, stderr } = await cli("-C", "path", command);
    assert.notEqual(code, 0);
    assert.match(stderr, /directly/);
  }
  assert.equal(existsSync(capture), false);
});
