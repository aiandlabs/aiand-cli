// Open WebUI adapter: the built CLI against a loopback double of Open WebUI's
// admin API (backend/open_webui/routers/openai.py, v0.13.x): GET
// /openai/config and POST /openai/config/update, admin bearer auth,
// index-keyed per-connection settings, keys padded/truncated to the URL
// count, settings outside the URL range dropped.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
  CLOSED_URL,
  captureStdio,
  cliEnv,
  hermeticPath,
  runCli,
  seedCatalogCache,
  withEnv,
  withOpener,
  withTestEnv,
} from "./helpers.mjs";

const ADMIN = "sk-test-owui-admin";
const K1 = "sk-test-aiand-one";
const K2 = "sk-test-aiand-two";
// AIAND_BASE_URL is CLOSED_URL, so the connection `on` writes is its /v1.
const OURS_URL = `${CLOSED_URL}/v1`;

const box = withTestEnv("aiand-openwebui-test-", () => {});

const connections = await import("../dist/agents/openwebui/connections.js");
const { rebakeForBinding } = await import("../dist/agents/rebake.js");

/** The double's state; tests seed and inspect it directly. */
const owui = {
  config: null,
  requests: [],
  dropNextUpdateResponse: false,
  failNextUpdate: false,
  failNextUpdateStatus: null,
  discardNextUpdate: false,
};
let owuiUrl;
let server;

function seed({ enable = true, urls = [], keys = [], configs = {} } = {}) {
  owui.config = structuredClone({
    ENABLE_OPENAI_API: enable,
    OPENAI_API_BASE_URLS: urls,
    OPENAI_API_KEYS: keys,
    OPENAI_API_CONFIGS: configs,
  });
  owui.requests = [];
}

/** POST /openai/config/update, as Open WebUI applies it. */
function applyUpdate(form) {
  const urls = form.OPENAI_API_BASE_URLS;
  let keys = form.OPENAI_API_KEYS;
  if (keys.length > urls.length) keys = keys.slice(0, urls.length);
  while (keys.length < urls.length) keys.push("");
  const inRange = new Set(urls.map((_, index) => String(index)));
  const configs = Object.fromEntries(
    Object.entries(form.OPENAI_API_CONFIGS).filter(([index]) => inRange.has(index)),
  );
  owui.config = {
    ENABLE_OPENAI_API: form.ENABLE_OPENAI_API,
    OPENAI_API_BASE_URLS: urls,
    OPENAI_API_KEYS: keys,
    OPENAI_API_CONFIGS: configs,
  };
  return owui.config;
}

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      owui.requests.push({ method: req.method, url: req.url });
      const send = (status, payload) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.headers.authorization !== `Bearer ${ADMIN}`) {
        return send(401, { detail: "Not authenticated" });
      }
      if (req.method === "GET" && req.url === "/openai/config") return send(200, owui.config);
      if (req.method === "POST" && req.url === "/openai/config/update") {
        if (owui.failNextUpdateStatus !== null) {
          const status = owui.failNextUpdateStatus;
          owui.failNextUpdateStatus = null;
          return send(status, { detail: `status-${status}` });
        }
        if (owui.failNextUpdate) {
          owui.failNextUpdate = false;
          return send(500, { detail: "boom" });
        }
        if (owui.discardNextUpdate) {
          owui.discardNextUpdate = false;
          return send(200, owui.config);
        }
        const applied = applyUpdate(JSON.parse(body));
        if (owui.dropNextUpdateResponse) {
          // Applied, but the answer never arrives (a proxy timeout, a reset).
          owui.dropNextUpdateResponse = false;
          return req.socket.destroy();
        }
        return send(200, applied);
      }
      return send(404, { detail: "Not Found" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  owuiUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

function freshState() {
  const dir = mkdtempSync(join(box.dir, "state-"));
  const cfg = join(dir, "cfg");
  seedCatalogCache(cfg, { apiKey: K1 });
  seedCatalogCache(cfg, { apiKey: K2 });
  return { home: join(dir, "home"), cfg };
}

/** The env a CLI child runs under: the double, an admin key, the ai& env key. */
function envFor(state, overrides = {}) {
  return cliEnv({
    AIAND_HOME: state.home,
    AIAND_CONFIG_DIR: state.cfg,
    AIAND_API_KEY: K1,
    AIAND_BASE_URL: CLOSED_URL,
    AIAND_ALLOW_KEY_TO: CLOSED_URL,
    OPENWEBUI_URL: owuiUrl,
    OPENWEBUI_API_KEY: ADMIN,
    PATH: hermeticPath(dirname(process.execPath)),
    ...overrides,
  });
}

const cli = (args, state, overrides) => runCli(args, { env: envFor(state, overrides) });

const snapshotDir = (state) => join(state.cfg, "snapshots", "openwebui");
const addedPath = (state) => join(snapshotDir(state), "added.json");
const added = (state) => JSON.parse(readFileSync(addedPath(state), "utf8"));

const USER_A = "https://api.example-a.com/v1";
const USER_B = "http://localhost:11434/v1";
const CONFIG_A = { enable: true, tags: [{ name: "a" }], prefix_id: "a", model_ids: ["m1"] };
const CONFIG_B = { enable: false, tags: [], prefix_id: "", model_ids: [] };

function seedTwoUserConnections(enable = false) {
  seed({
    enable,
    urls: [USER_A, USER_B],
    keys: ["sk-user-a", ""],
    configs: { 0: CONFIG_A, 1: CONFIG_B },
  });
}

describe("openwebui connection list helpers", () => {
  test("removing a connection shifts later settings down one index", () => {
    const config = {
      ENABLE_OPENAI_API: true,
      OPENAI_API_BASE_URLS: ["a", "b", "c", "d"],
      OPENAI_API_KEYS: ["ka", "kb", "kc", "kd"],
      OPENAI_API_CONFIGS: { 0: { n: "a" }, 1: { n: "b" }, 3: { n: "d" } },
    };
    const next = connections.removeConnection(config, 1);
    assert.deepEqual(next.OPENAI_API_BASE_URLS, ["a", "c", "d"]);
    assert.deepEqual(next.OPENAI_API_KEYS, ["ka", "kc", "kd"]);
    assert.deepEqual(next.OPENAI_API_CONFIGS, { 0: { n: "a" }, 2: { n: "d" } });
    assert.deepEqual(config.OPENAI_API_BASE_URLS, ["a", "b", "c", "d"], "input untouched");
  });

  test("secret-bearing and unknown settings are withheld from snapshots and restored from live", () => {
    const settings = {
      enable: true,
      auth_type: "bearer",
      prefix_id: "corp",
      connection_type: "external",
      azure: true,
      api_version: "2024-06-01",
      model_ids: ["gpt-4o", "anthropic/claude-3.5-sonnet"],
      tags: [{ name: "prod" }, "team-a"],
      headers: { "X-Key": "h" },
      api_key: "x",
      header: { Authorization: "Bearer secret-tok" },
      nested: { label: "ok", client_secret: "nest-sec", deep: { token: "t1", flag: true } },
      endpoint_note: "https://user:pass@proxy.example/v1?api_key=leak",
      // Innocent-looking custom field carrying an opaque vendor key without a known prefix.
      vendor_blob: "9f86d081884c7d659a2feaa0c55ad015",
    };
    assert.deepEqual(connections.withoutSecrets(settings), {
      enable: true,
      auth_type: "bearer",
      prefix_id: "corp",
      connection_type: "external",
      azure: true,
      api_version: "2024-06-01",
      model_ids: ["gpt-4o", "anthropic/claude-3.5-sonnet"],
      tags: [{ name: "prod" }, "team-a"],
    });
    assert.deepEqual(connections.secretsOf(settings), {
      headers: { "X-Key": "h" },
      api_key: "x",
      header: { Authorization: "Bearer secret-tok" },
      nested: { label: "ok", client_secret: "nest-sec", deep: { token: "t1", flag: true } },
      endpoint_note: "https://user:pass@proxy.example/v1?api_key=leak",
      vendor_blob: "9f86d081884c7d659a2feaa0c55ad015",
    });
    assert.deepEqual(
      connections.mergeSecrets(connections.withoutSecrets(settings), settings),
      settings,
    );
  });
});

describe("aiand openwebui on", () => {
  test("adds the ai& connection after the user's, keeping their order, keys and settings", async () => {
    const state = freshState();
    seedTwoUserConnections(false);
    const { code, stdout, stderr } = await cli(["openwebui", "on", "--json"], state);
    assert.equal(code, 0, stderr);
    const result = JSON.parse(stdout);
    assert.equal(result.state, "on");
    assert.deepEqual(result.files, [`${owuiUrl} (OpenAI connections)`]);
    assert.ok(result.warnings.some((w) => /spends this org's ai& credit/.test(w)));

    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [USER_A, USER_B, OURS_URL]);
    assert.deepEqual(owui.config.OPENAI_API_KEYS, ["sk-user-a", "", K1]);
    assert.deepEqual(owui.config.OPENAI_API_CONFIGS["0"], CONFIG_A);
    assert.deepEqual(owui.config.OPENAI_API_CONFIGS["1"], CONFIG_B);
    assert.deepEqual(owui.config.OPENAI_API_CONFIGS["2"], {
      enable: true,
      tags: [],
      prefix_id: "",
      model_ids: [],
      connection_type: "external",
      auth_type: "bearer",
    });
    assert.equal(owui.config.ENABLE_OPENAI_API, true, "on turns the OpenAI API on");

    const record = added(state);
    assert.equal(record.instanceUrl, owuiUrl);
    assert.equal(record.baseUrl, OURS_URL);
    assert.equal(connections.matchesAnyKeyHash(K1, record.keyHashes), true);
    assert.equal(record.keyHashes.length, 1);
    assert.equal(record.enabledApi, true);
    const onDisk = readFileSync(addedPath(state), "utf8");
    assert.ok(!onDisk.includes(K1) && !onDisk.includes(ADMIN), "no key literal recorded");
    if (process.platform !== "win32") {
      assert.equal(statSync(addedPath(state)).mode & 0o777, 0o600);
    }
  });

  test("refuses a connection to ai& that aiand did not add", async () => {
    const state = freshState();
    seed({ urls: [USER_A, OURS_URL], keys: ["sk-user-a", "sk-user-own-aiand"] });
    const before = structuredClone(owui.config);
    const { code, stderr } = await cli(["openwebui", "on"], state);
    assert.equal(code, 1);
    assert.match(stderr, /already has a connection to/);
    assert.match(stderr, /already routes to ai&/);
    assert.match(stderr, /Admin › Settings › Connections/);
    assert.deepEqual(owui.config, before, "nothing written");
    assert.equal(existsSync(addedPath(state)), false);
    assert.equal(existsSync(snapshotDir(state)), false, "the fresh snapshot is discarded");
  });

  test("re-on is idempotent, and a new session key replaces ours in place", async () => {
    const state = freshState();
    seedTwoUserConnections(true);
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    // The user adds a connection after ours.
    owui.config.OPENAI_API_BASE_URLS.push("https://api.example-c.com/v1");
    owui.config.OPENAI_API_KEYS.push("sk-user-c");
    owui.config.OPENAI_API_CONFIGS["3"] = { enable: true, prefix_id: "c" };
    const capture = () =>
      JSON.parse(readFileSync(join(snapshotDir(state), "latest.json"), "utf8")).remote;
    const firstSnapshot = capture();

    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    assert.deepEqual(owui.config.OPENAI_API_KEYS, ["sk-user-a", "", K1, "sk-user-c"]);

    const { code, stderr } = await cli(["openwebui", "on"], state, { AIAND_API_KEY: K2 });
    assert.equal(code, 0, stderr);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [
      USER_A,
      USER_B,
      OURS_URL,
      "https://api.example-c.com/v1",
    ]);
    assert.deepEqual(owui.config.OPENAI_API_KEYS, ["sk-user-a", "", K2, "sk-user-c"]);
    assert.deepEqual(owui.config.OPENAI_API_CONFIGS["3"], { enable: true, prefix_id: "c" });
    assert.equal(connections.matchesAnyKeyHash(K2, added(state).keyHashes), true);
    assert.equal(added(state).keyHashes.length, 1);
    assert.equal(added(state).enabledApi, false, "the API was already on");
    assert.deepEqual(capture(), firstSnapshot, "the first capture stays authoritative");
  });

  test("a non-loopback http OPENWEBUI_URL is refused before any request", async () => {
    const state = freshState();
    seed();
    const { code, stderr } = await cli(["openwebui", "on"], state, {
      OPENWEBUI_URL: "http://chat.example.com",
    });
    assert.equal(code, 1);
    assert.match(stderr, /OPENWEBUI_URL must use https/);
    assert.equal(owui.requests.length, 0);
  });

  test("on without OPENWEBUI_API_KEY says how to get one", async () => {
    const state = freshState();
    seed();
    const { code, stderr } = await cli(["openwebui", "on"], state, {
      OPENWEBUI_API_KEY: undefined,
    });
    assert.equal(code, 1);
    assert.match(stderr, /Set OPENWEBUI_API_KEY to wire Open WebUI/);
    assert.match(stderr, /Settings › Account/);
    assert.equal(owui.requests.length, 0);
  });

  test("a rejected admin key gets the API-key hint and never leaks the key", async () => {
    const state = freshState();
    seed();
    const { code, stderr } = await cli(["openwebui", "on"], state, {
      OPENWEBUI_API_KEY: "sk-not-an-admin",
    });
    assert.equal(code, 1);
    assert.match(stderr, /refused OPENWEBUI_API_KEY \(HTTP 401\)/);
    assert.match(stderr, /belongs to an admin/);
    assert.match(stderr, /Admin › Settings › General/);
    assert.doesNotMatch(stderr, /sk-not-an-admin/);
  });

  test("an unreachable instance names its URL", async () => {
    const state = freshState();
    const { code, stderr } = await cli(["openwebui", "on"], state, { OPENWEBUI_URL: CLOSED_URL });
    assert.equal(code, 1);
    assert.match(stderr, new RegExp(`Could not reach Open WebUI at ${CLOSED_URL}`));
  });
});

describe("aiand openwebui status", () => {
  test("no record: off, with no request to the instance", async () => {
    const state = freshState();
    seed({ urls: [OURS_URL], keys: [K1] });
    const { code, stdout } = await cli(["openwebui", "status", "--json"], state);
    assert.equal(code, 0);
    assert.equal(JSON.parse(stdout).state, "off");
    const all = await cli(["status", "--json"], state);
    const row = JSON.parse(all.stdout).agents.find((a) => a.agent === "openwebui");
    assert.equal(row.state, "off");
    assert.equal(row.installed, true, "OPENWEBUI_URL names an instance");
    assert.equal(owui.requests.length, 0, "probe makes no network call without a record");
  });

  test("on, then off, read from the live instance", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    const on = JSON.parse((await cli(["openwebui", "status", "--json"], state)).stdout);
    assert.equal(on.state, "on");
    assert.equal(on.model, null);
    // Removed by hand on the instance: status reads the live list, not the record.
    owui.config.OPENAI_API_BASE_URLS.pop();
    owui.config.OPENAI_API_KEYS.pop();
    const gone = JSON.parse((await cli(["openwebui", "status", "--json"], state)).stdout);
    assert.equal(gone.state, "off");
  });

  test("a record but no OPENWEBUI_API_KEY: status says it cannot check", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    const noKey = { OPENWEBUI_API_KEY: undefined, OPENWEBUI_URL: undefined };
    const one = await cli(["openwebui", "status"], state, noKey);
    assert.equal(one.code, 1);
    assert.match(one.stderr, /Set OPENWEBUI_API_KEY to check Open WebUI at/);

    const all = await cli(["status", "--json"], state, noKey);
    assert.equal(all.code, 0, all.stderr);
    const row = JSON.parse(all.stdout).agents.find((a) => a.agent === "openwebui");
    assert.equal(row.state, "unknown");
    assert.equal(row.binary, owuiUrl, "the recorded instance counts as installed");
    assert.match(row.error, /OPENWEBUI_API_KEY/);
    const text = await cli(["status"], state, { ...noKey, NO_COLOR: "1" });
    assert.equal(text.code, 0);
    assert.match(text.stdout, /openwebui\s+unknown/);
    assert.match(text.stderr, /openwebui: Set OPENWEBUI_API_KEY/);
  });
});

describe("aiand openwebui off", () => {
  test("hands the API flag back when on turned it on and nothing was added", async () => {
    const state = freshState();
    seedTwoUserConnections(false);
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    assert.equal(owui.config.ENABLE_OPENAI_API, true);
    assert.deepEqual(added(state).previousUrls, [USER_A, USER_B], "URLs only, never keys");
    assert.doesNotMatch(readFileSync(addedPath(state), "utf8"), /sk-/);
    assert.equal((await cli(["openwebui", "off"], state)).code, 0);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [USER_A, USER_B]);
    assert.equal(owui.config.ENABLE_OPENAI_API, false, "on flipped it, so off hands it back");
  });

  test("removes only ours, re-indexes later settings, and keeps the API on for a connection added since", async () => {
    const state = freshState();
    seedTwoUserConnections(false);
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    owui.config.OPENAI_API_BASE_URLS.push("https://api.example-c.com/v1");
    owui.config.OPENAI_API_KEYS.push("sk-user-c");
    owui.config.OPENAI_API_CONFIGS["3"] = { enable: true, prefix_id: "c" };

    const { code, stdout } = await cli(["openwebui", "off"], state);
    assert.equal(code, 0);
    assert.match(
      stdout,
      /left the OpenAI API on because connections were added after aiand turned it on/,
    );
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [
      USER_A,
      USER_B,
      "https://api.example-c.com/v1",
    ]);
    assert.deepEqual(owui.config.OPENAI_API_KEYS, ["sk-user-a", "", "sk-user-c"]);
    assert.deepEqual(owui.config.OPENAI_API_CONFIGS, {
      0: CONFIG_A,
      1: CONFIG_B,
      2: { enable: true, prefix_id: "c" },
    });
    assert.equal(owui.config.ENABLE_OPENAI_API, true, "the connection added since stays live");
    assert.equal(existsSync(addedPath(state)), false);
  });

  test("leaves the API flag on when it was on before", async () => {
    const state = freshState();
    seedTwoUserConnections(true);
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    assert.equal((await cli(["openwebui", "off"], state)).code, 0);
    assert.equal(owui.config.ENABLE_OPENAI_API, true);
  });

  test("a connection whose key the user changed is theirs: off leaves it", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    owui.config.OPENAI_API_KEYS[2] = "sk-user-replaced";
    const { code, stdout } = await cli(["openwebui", "off"], state);
    assert.equal(code, 0);
    assert.match(stdout, /Left the ai& connection in Open WebUI because you edited it/);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [USER_A, USER_B, OURS_URL]);
    assert.equal(owui.config.OPENAI_API_KEYS[2], "sk-user-replaced");
    assert.equal(existsSync(addedPath(state)), false);
  });

  test("without OPENWEBUI_API_KEY, off fails and keeps the record", async () => {
    // A live key on a shared server must stop `off` (and so uninstall),
    // never pass as done.
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    owui.requests = [];
    const { code, stderr } = await cli(["openwebui", "off"], state, {
      OPENWEBUI_API_KEY: undefined,
    });
    assert.equal(code, 1);
    assert.match(stderr, /OPENWEBUI_API_KEY is not set, so aiand cannot remove the ai& key/);
    assert.match(stderr, /aiand openwebui off --force/);
    assert.equal(owui.requests.length, 0);
    assert.equal(
      connections.matchesAnyKeyHash(K1, added(state).keyHashes),
      true,
      "the record stays for a later off",
    );
    assert.equal(owui.config.OPENAI_API_KEYS[2], K1);

    // With the key, the recorded instance is reached even without OPENWEBUI_URL.
    const later = await cli(["openwebui", "off"], state, { OPENWEBUI_URL: undefined });
    assert.equal(later.code, 0);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [USER_A, USER_B]);
  });

  test("off --force without OPENWEBUI_API_KEY forgets the instance and says the key is still there", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    owui.requests = [];
    const { code, stdout } = await cli(["openwebui", "off", "--force"], state, {
      OPENWEBUI_API_KEY: undefined,
    });
    assert.equal(code, 0);
    assert.match(stdout, /the ai& key is still on Open WebUI/);
    assert.match(stdout, /revoke the key/);
    assert.equal(owui.requests.length, 0);
    assert.equal(existsSync(addedPath(state)), false);
    assert.equal(owui.config.OPENAI_API_KEYS[2], K1, "nothing reached the instance");
  });
});

describe("aiand restore openwebui --force", () => {
  test("puts back URLs, settings and the API flag with live keys; no key ever on disk", async () => {
    const state = freshState();
    const headers = { "X-Custom-Auth": "hdr-secret-value" };
    seed({
      enable: false,
      urls: [USER_A, USER_B, "https://gone.example.com/v1"],
      keys: ["sk-user-a", "", "sk-user-gone"],
      configs: { 0: { ...CONFIG_A, headers }, 1: CONFIG_B },
    });
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);

    const snapshotText = readdirSync(snapshotDir(state), { recursive: true })
      .map((name) => join(snapshotDir(state), name))
      .filter((path) => statSync(path).isFile())
      .map((path) => readFileSync(path, "utf8"))
      .join("\n");
    assert.doesNotMatch(snapshotText, /sk-/, "no key literal in the snapshot");
    assert.doesNotMatch(snapshotText, /hdr-secret-value/, "no secret header in the snapshot");
    assert.match(snapshotText, /api\.example-a\.com/);

    // Since `on`: the user rotated A's key, dropped one connection, reordered.
    owui.config = {
      ENABLE_OPENAI_API: true,
      OPENAI_API_BASE_URLS: [OURS_URL, USER_B, USER_A],
      OPENAI_API_KEYS: [K1, "", "sk-user-a-rotated"],
      OPENAI_API_CONFIGS: { 2: { enable: true, headers } },
    };
    added(state); // still recorded
    const { code, stdout, stderr } = await cli(["restore", "openwebui", "--force"], state);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /Open WebUI config restored from snapshot/);
    assert.match(stderr, /no longer holds a key for https:\/\/gone\.example\.com\/v1/);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [
      USER_A,
      USER_B,
      "https://gone.example.com/v1",
    ]);
    assert.deepEqual(owui.config.OPENAI_API_KEYS, ["sk-user-a-rotated", "", ""]);
    assert.deepEqual(owui.config.OPENAI_API_CONFIGS, { 0: { ...CONFIG_A, headers }, 1: CONFIG_B });
    assert.equal(owui.config.ENABLE_OPENAI_API, false);
    assert.equal(existsSync(snapshotDir(state)), false);

    const again = await cli(["restore", "openwebui", "--force"], state);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /No snapshot found for Open WebUI/);
  });

  test("on against another instance replaces the snapshot, so restore targets it", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    assert.equal((await cli(["openwebui", "off"], state)).code, 0);
    // The same double under another name is another instance to aiand.
    const other = owuiUrl.replace("127.0.0.1", "localhost");
    seed({ enable: true, urls: [USER_B], keys: [""], configs: { 0: CONFIG_B } });
    assert.equal((await cli(["openwebui", "on"], state, { OPENWEBUI_URL: other })).code, 0);
    const manifest = JSON.parse(readFileSync(join(snapshotDir(state), "latest.json"), "utf8"));
    assert.equal(manifest.remote.instanceUrl, other);
    assert.deepEqual(manifest.remote.urls, [USER_B]);
  });
});

const { rebakeAgentKeys } = await import("../dist/agents/rebake.js");
const config = await import("../dist/config.js");

describe("rebake and logout", () => {
  /** In-process env for a state dir (rebake and saveCredential run here). */
  const inState = (state, overrides, fn) =>
    withEnv(
      {
        AIAND_HOME: state.home,
        AIAND_CONFIG_DIR: state.cfg,
        AIAND_API_KEY: undefined,
        OPENWEBUI_URL: undefined,
        OPENWEBUI_API_KEY: ADMIN,
        ...overrides,
      },
      fn,
    );

  async function quietly(fn) {
    await new Promise((resolve) => setImmediate(resolve));
    const muted = captureStdio({ mute: true });
    try {
      return await fn();
    } finally {
      muted.restore();
    }
  }

  test("rebake swaps our key on the instance and updates the fingerprint", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    const notes = await inState(state, {}, () => quietly(() => rebakeAgentKeys(K2)));
    const note = notes.find((n) => n.agent === "openwebui");
    assert.equal(note?.state, "refreshed", JSON.stringify(notes));
    assert.deepEqual(owui.config.OPENAI_API_KEYS, ["sk-user-a", "", K2]);
    assert.equal(connections.matchesAnyKeyHash(K2, added(state).keyHashes), true);
    assert.equal(added(state).keyHashes.length, 1);

    // A rotation of some other key leaves ours alone, with no network call.
    owui.requests = [];
    const rotated = await inState(state, {}, () =>
      quietly(() => rebakeAgentKeys("sk-other-new", { previousKey: "sk-other-old" })),
    );
    assert.equal(
      rotated.find((n) => n.agent === "openwebui"),
      undefined,
    );
    assert.equal(owui.config.OPENAI_API_KEYS[2], K2);
  });

  test("rebake without OPENWEBUI_API_KEY tells the user to re-run on", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    const notes = await inState(state, { OPENWEBUI_API_KEY: undefined }, () =>
      quietly(() => rebakeAgentKeys(K2)),
    );
    const note = notes.find((n) => n.agent === "openwebui");
    assert.equal(note?.state, "failed");
    assert.match(note.note, /aiand openwebui on/);
    assert.equal(owui.config.OPENAI_API_KEYS[2], K1);
  });

  test("lost-response refreshKey keeps both hashes so off still removes the new key", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    owui.dropNextUpdateResponse = true;
    const notes = await inState(state, {}, () => quietly(() => rebakeAgentKeys(K2)));
    assert.equal(notes.find((n) => n.agent === "openwebui")?.state, "failed");
    assert.equal(owui.config.OPENAI_API_KEYS[2], K2);
    const off = await cli(["openwebui", "off"], state);
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [USER_A, USER_B]);
  });

  test("rebakeForBinding skips openwebui when record.baseUrl targets another origin", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    owui.requests = [];
    const notes = await inState(state, {}, () =>
      quietly(() => rebakeForBinding(K2, "default", { api_url: "https://other.example.com" })),
    );
    assert.equal(notes.find((n) => n.agent === "openwebui")?.state, "skipped");
    assert.equal(owui.config.OPENAI_API_KEYS[2], K1);
  });

  test("logout strips our connection from the instance", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    await inState(state, {}, () =>
      config.saveCredential("default", {
        access_token: K1,
        origin: "paste",
        storage: "plaintext",
      }),
    );
    const { code, stderr } = await cli(["logout"], state, {
      AIAND_API_KEY: undefined,
      OPENWEBUI_URL: undefined,
    });
    assert.equal(code, 0, stderr);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [USER_A, USER_B]);
    assert.equal(existsSync(addedPath(state)), false);
  });

  test("logout without OPENWEBUI_API_KEY says the key is still on the instance", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    await inState(state, {}, () =>
      config.saveCredential("default", {
        access_token: K1,
        origin: "paste",
        storage: "plaintext",
      }),
    );
    const { code, stderr } = await cli(["logout"], state, {
      AIAND_API_KEY: undefined,
      OPENWEBUI_API_KEY: undefined,
    });
    assert.equal(code, 0);
    assert.match(stderr, /\[openwebui\] Could not strip its key: OPENWEBUI_API_KEY is not set/);
    assert.match(stderr, /aiand openwebui off/);
    assert.equal(owui.config.OPENAI_API_KEYS[2], K1);
  });
});

describe("aiand openwebui (open)", () => {
  test("wires the instance, then prints its URL under AIAND_NO_BROWSER", async () => {
    const state = freshState();
    seedTwoUserConnections();
    const { code, stdout, stderr } = await cli(["openwebui"], state);
    assert.equal(code, 0, stderr);
    assert.match(stderr, /Open WebUI is now using ai&\./);
    assert.match(stdout, new RegExp(`Open Open WebUI at ${owuiUrl}`));
    assert.match(stderr, /choose an ai& model/);
    assert.doesNotMatch(stdout + stderr, /Copilot/);
    assert.deepEqual(owui.config.OPENAI_API_KEYS, ["sk-user-a", "", K1]);

    // Already wired: opens again without another write.
    owui.requests = [];
    const again = await cli(["openwebui"], state);
    assert.equal(again.code, 0);
    assert.doesNotMatch(again.stderr, /now using ai&/);
    assert.ok(owui.requests.every((r) => r.method === "GET"));
  });

  test("opens the instance URL in the browser", {
    skip: process.platform === "win32",
  }, async () => {
    const state = freshState();
    seedTwoUserConnections();
    await withOpener(
      (dir) => `printf '%s' "$1" > "${join(dir, "opened")}"`,
      async () => {
        const openerDir = process.env.PATH.split(delimiter)[0];
        const { code, stdout } = await cli(["openwebui"], state, {
          PATH: `${openerDir}${delimiter}${hermeticPath(dirname(process.execPath))}`,
          AIAND_NO_BROWSER: undefined,
        });
        assert.equal(code, 0);
        assert.match(stdout, new RegExp(`Opened Open WebUI at ${owuiUrl}`));
        const opener = process.env.PATH.split(delimiter)[0];
        assert.equal(readFileSync(join(opener, "opened"), "utf8"), owuiUrl);
      },
    );
  });

  test("passthrough args are refused", async () => {
    const state = freshState();
    seedTwoUserConnections();
    const { code, stderr } = await cli(["openwebui", "serve"], state);
    assert.equal(code, 1);
    assert.match(stderr, /takes no arguments/);
  });

  test("nothing named or recorded: the pip install hint, with no offer", async () => {
    const state = freshState();
    const { code, stderr } = await cli(["openwebui"], state, {
      OPENWEBUI_URL: undefined,
      OPENWEBUI_API_KEY: undefined,
    });
    assert.equal(code, 127);
    assert.match(stderr, /Open WebUI is not installed/);
    assert.match(stderr, /pip install open-webui/);
    assert.match(stderr, /docs\.openwebui\.com/);
  });

  test("help documents the variables and never mentions the Copilot app", async () => {
    const state = freshState();
    const { code, stdout } = await cli(["openwebui", "--help"], state);
    assert.equal(code, 0);
    assert.match(stdout, /OPENWEBUI_URL/);
    assert.match(stdout, /OPENWEBUI_API_KEY/);
    assert.match(stdout, /opens Open WebUI in your browser/);
    assert.match(stdout, /third-party software that ai& does not\s+control/);
    assert.doesNotMatch(stdout, /Copilot/);
    assert.doesNotMatch(stdout, /recommended|verified|tested|secure\b|\bsafe\b/i);
  });

  test("run-agent refuses: there is no session launch", async () => {
    const state = freshState();
    const { code, stderr } = await cli(["run-agent", "openwebui"], state);
    assert.equal(code, 1);
    assert.match(stderr, /does not support session launches/);
  });
});

describe("review follow-ups", () => {
  test("status reads off while Open WebUI's OpenAI API or our connection is switched off", async () => {
    const state = freshState();
    seedTwoUserConnections(true);
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    const status = async () =>
      JSON.parse((await cli(["openwebui", "status", "--json"], state)).stdout);
    assert.equal((await status()).state, "on");
    owui.config.ENABLE_OPENAI_API = false;
    assert.equal((await status()).state, "off", "API off: nothing routes");
    owui.config.ENABLE_OPENAI_API = true;
    owui.config.OPENAI_API_CONFIGS["2"] = { ...owui.config.OPENAI_API_CONFIGS["2"], enable: false };
    assert.equal((await status()).state, "off", "our connection off: nothing routes");
    // on turns ours back on, in place.
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    assert.equal(owui.config.OPENAI_API_CONFIGS["2"].enable, true);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [USER_A, USER_B, OURS_URL]);
    assert.equal((await status()).state, "on");
  });

  test("a write the instance applies but never answers still leaves off able to remove it", async () => {
    const state = freshState();
    seedTwoUserConnections(false);
    owui.dropNextUpdateResponse = true;
    const on = await cli(["openwebui", "on"], state);
    assert.notEqual(on.code, 0, "the lost response is an error");
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [USER_A, USER_B, OURS_URL], "but it landed");
    assert.equal(
      connections.matchesAnyKeyHash(K1, added(state).keyHashes),
      true,
      "and the record names it",
    );
    const off = await cli(["openwebui", "off"], state);
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [USER_A, USER_B]);
    assert.equal(owui.config.ENABLE_OPENAI_API, false, "the API flag on turned on goes back off");
  });

  test("a re-on never records our own URL as one that was there before", async () => {
    const state = freshState();
    seedTwoUserConnections(true);
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    owui.config.ENABLE_OPENAI_API = false; // an admin switched the API off
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    assert.deepEqual(added(state).previousUrls, [USER_A, USER_B]);
  });

  test("off --force forgets an instance it cannot reach, even with the admin key set", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    // The instance went away (the record still names it): CLOSED_URL is loopback, refused.
    const record = added(state);
    record.instanceUrl = CLOSED_URL;
    writeFileSync(addedPath(state), JSON.stringify(record));
    const plain = await cli(["openwebui", "off"], state, { OPENWEBUI_URL: undefined });
    assert.equal(plain.code, 1, "without --force an unreachable instance stops off");
    assert.ok(existsSync(addedPath(state)));
    const forced = await cli(["openwebui", "off", "--force"], state, { OPENWEBUI_URL: undefined });
    assert.equal(forced.code, 0, forced.stderr);
    assert.match(forced.stdout, /could not reach Open WebUI .* the ai& key is still there/);
    assert.equal(existsSync(addedPath(state)), false);
  });

  test("status and URL errors never print credentials from OPENWEBUI_URL", async () => {
    const state = freshState();
    seed();
    const status = await cli(["openwebui", "status", "--json"], state, {
      OPENWEBUI_URL: "https://admin:hunter2@chat.example.com/?api_key=sk-leak",
      OPENWEBUI_API_KEY: undefined,
    });
    assert.doesNotMatch(status.stdout + status.stderr, /hunter2|sk-leak|admin:/);
    for (const url of [
      "https://chat.example.com/?api_key=sk-leak",
      "not a url sk-leak",
      "http://chat.example.com/sk-x?k=sk-leak",
    ]) {
      const on = await cli(["openwebui", "on"], state, { OPENWEBUI_URL: url });
      assert.equal(on.code, 1, url);
      assert.doesNotMatch(on.stdout + on.stderr, /sk-leak/, url);
    }
  });

  test("stray arguments are refused before anything is wired", async () => {
    const state = freshState();
    seedTwoUserConnections();
    const result = await cli(["openwebui", "unexpected"], state);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /takes no arguments/);
    assert.equal(owui.requests.length, 0, "no request reached the instance");
    assert.equal(existsSync(addedPath(state)), false);
  });

  test("a snapshot of a new instance replaces the old one, leaving one copy", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    assert.equal((await cli(["openwebui", "off"], state)).code, 0);
    const other = owuiUrl.replace("127.0.0.1", "localhost");
    assert.equal((await cli(["openwebui", "on"], state, { OPENWEBUI_URL: other })).code, 0);
    const dirs = readdirSync(snapshotDir(state)).filter((name) =>
      statSync(join(snapshotDir(state), name)).isDirectory(),
    );
    assert.equal(dirs.length, 1, dirs.join(", "));
    assert.equal(
      JSON.parse(readFileSync(join(snapshotDir(state), "latest.json"), "utf8")).remote.instanceUrl,
      other,
    );
  });

  test("failed re-on keeps old and new hashes so off still removes the old key", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    owui.failNextUpdate = true;
    const failed = await cli(["openwebui", "on"], state, { AIAND_API_KEY: K2 });
    assert.notEqual(failed.code, 0);
    assert.equal(owui.config.OPENAI_API_KEYS[2], K1);
    const hashes = added(state).keyHashes;
    assert.equal(connections.matchesAnyKeyHash(K1, hashes), true);
    assert.equal(connections.matchesAnyKeyHash(K2, hashes), true);
    const off = await cli(["openwebui", "off"], state);
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [USER_A, USER_B]);
  });

  test("snapshot redacts URL credentials on disk and restore keeps newer and live URLs", async () => {
    const state = freshState();
    const credUrl = "https://user:hunter2@api.example-a.com/v1?api_key=sk-query-secret";
    const addedUrl = "https://added-later.example.com/v1";
    seed({
      enable: false,
      urls: [credUrl, USER_B],
      keys: ["sk-user-a", ""],
      configs: { 0: CONFIG_A, 1: CONFIG_B },
    });
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    const manifestText = readFileSync(join(snapshotDir(state), "latest.json"), "utf8");
    assert.doesNotMatch(manifestText, /hunter2|sk-query-secret|user:/);

    owui.config.OPENAI_API_BASE_URLS.push(addedUrl);
    owui.config.OPENAI_API_KEYS.push("sk-added-later");
    owui.config.OPENAI_API_CONFIGS["3"] = { enable: true, prefix_id: "later" };

    const { code, stderr } = await cli(["restore", "openwebui", "--force"], state);
    assert.equal(code, 0, stderr);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [credUrl, USER_B, addedUrl]);
    assert.deepEqual(owui.config.OPENAI_API_KEYS, ["sk-user-a", "", "sk-added-later"]);
    assert.equal(owui.config.ENABLE_OPENAI_API, true, "kept enabled for the newer connection");
  });

  // #62
  test("disable without force refuses when OPENWEBUI_API_KEY is unset and keeps the record", async () => {
    const { openwebuiAdapter } = await import("../dist/agents/openwebui/adapter.js");
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);

    // Direct disable() without force must throw and retain added.json.
    await withEnv(
      {
        AIAND_HOME: state.home,
        AIAND_CONFIG_DIR: state.cfg,
        OPENWEBUI_API_KEY: undefined,
      },
      async () => {
        await assert.rejects(() => openwebuiAdapter.disable(), /OPENWEBUI_API_KEY is not set/);
        await assert.rejects(
          () => openwebuiAdapter.disable({ force: false }),
          /OPENWEBUI_API_KEY is not set/,
        );
      },
    );
    assert.equal(existsSync(addedPath(state)), true, "record stays intact without --force");

    // `aiand init --off` without OPENWEBUI_API_KEY fails and leaves the record intact.
    const initOff = await cli(["init", "--off"], state, { OPENWEBUI_API_KEY: undefined });
    assert.notEqual(initOff.code, 0, "init --off must fail when openwebui cannot be unwired");
    assert.equal(existsSync(addedPath(state)), true);
  });

  // #62
  test("snapshot strips nested secret and unknown fields and restore re-attaches them from live", async () => {
    const state = freshState();
    const nestedSecretConfig = {
      enable: true,
      auth_type: "bearer",
      prefix_id: "corp",
      custom: {
        label: "keep",
        api_key: "nested-key-secret-value",
        deep: { token: "deep-token-secret-value", mode: "strict" },
      },
      vendor_blob: "9f86d081884c7d659a2feaa0c55ad015",
      authorization: "Bearer top-level-bearer-secret",
    };
    seed({
      enable: true,
      urls: [USER_A],
      keys: ["sk-user-a"],
      configs: { 0: nestedSecretConfig },
    });
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);

    const manifestText = readFileSync(join(snapshotDir(state), "latest.json"), "utf8");
    assert.doesNotMatch(
      manifestText,
      /nested-key-secret-value|deep-token-secret-value|top-level-bearer-secret|9f86d081884c7d659a2feaa0c55ad015|vendor_blob|sk-user-a/,
      "no nested secret, unknown field, or key written to snapshot",
    );

    const { code, stderr } = await cli(["restore", "openwebui", "--force"], state);
    assert.equal(code, 0, stderr);
    assert.deepEqual(owui.config.OPENAI_API_CONFIGS["0"], nestedSecretConfig);
  });

  // #62
  test("restore matches duplicate URLs by key hash and settings without swapping keys", async () => {
    const state = freshState();
    const sharedUrl = "https://shared.example/v1";
    const cfgA = { enable: true, prefix_id: "team-a", tags: [], model_ids: [] };
    const cfgB = { enable: true, prefix_id: "team-b", tags: [], model_ids: [] };
    seed({
      enable: true,
      urls: [sharedUrl, sharedUrl],
      keys: ["sk-team-a-secret", "sk-team-b-secret"],
      configs: { 0: cfgA, 1: cfgB },
    });
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);

    // Reorder team-b ahead of team-a, and have another admin add team-c on the same URL.
    const cfgC = { enable: true, prefix_id: "team-c", tags: [], model_ids: [] };
    owui.config = {
      ENABLE_OPENAI_API: true,
      OPENAI_API_BASE_URLS: [sharedUrl, OURS_URL, sharedUrl, sharedUrl],
      OPENAI_API_KEYS: ["sk-team-b-secret", K1, "sk-team-a-secret", "sk-team-c-secret"],
      OPENAI_API_CONFIGS: { 0: cfgB, 2: cfgA, 3: cfgC },
    };

    const { code, stderr } = await cli(["restore", "openwebui", "--force"], state);
    assert.equal(code, 0, stderr);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [sharedUrl, sharedUrl, sharedUrl]);
    assert.deepEqual(owui.config.OPENAI_API_KEYS, [
      "sk-team-a-secret",
      "sk-team-b-secret",
      "sk-team-c-secret",
    ]);
    assert.deepEqual(owui.config.OPENAI_API_CONFIGS, { 0: cfgA, 1: cfgB, 2: cfgC });
    assert.doesNotMatch(
      stderr,
      /matched in list order/,
      "disambiguated duplicate URLs do not warn about list-order matching",
    );
  });

  // #62
  test("failed profile-switch re-on keeps previous baseUrl so off still removes the live key", async () => {
    const state = freshState();
    seedTwoUserConnections();
    const otherBase = "https://other-gateway.example";
    seedCatalogCache(state.cfg, { apiKey: K2, baseUrl: otherBase });
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);

    // Re-on switches both base URL and key, but the update fails with 500 before applying.
    owui.failNextUpdate = true;
    const failed = await cli(["openwebui", "on"], state, {
      AIAND_API_KEY: K2,
      AIAND_BASE_URL: otherBase,
      AIAND_ALLOW_KEY_TO: otherBase,
    });
    assert.notEqual(failed.code, 0);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [USER_A, USER_B, OURS_URL]);
    assert.deepEqual(owui.config.OPENAI_API_KEYS, ["sk-user-a", "", K1]);

    // `off` must still recognize the old baseUrl + old key and remove it.
    const off = await cli(["openwebui", "off"], state);
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [USER_A, USER_B]);
    assert.deepEqual(owui.config.OPENAI_API_KEYS, ["sk-user-a", ""]);
    assert.equal(existsSync(addedPath(state)), false);
  });

  // #62
  test("definite 403 rejection on update rolls back pre-flight added.json on first on and re-on", async () => {
    const state = freshState();
    seedTwoUserConnections();
    // Create an earlier snapshot, then turn off so the snapshot persists (snapshottedThisCall = false).
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    assert.equal((await cli(["openwebui", "off"], state)).code, 0);
    assert.equal(existsSync(addedPath(state)), false);

    // First `on` with a read-only admin key (GET 200, POST 403): added.json must not linger.
    owui.failNextUpdateStatus = 403;
    const rejectedFirst = await cli(["openwebui", "on"], state);
    assert.equal(rejectedFirst.code, 1);
    assert.equal(existsSync(addedPath(state)), false, "403 must not leave a phantom added.json");

    // Wire cleanly, then attempt re-on with new key + URL that gets 403: prior record is restored.
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    const beforeRecord = added(state);
    const otherBase = "https://other-gateway.example";
    seedCatalogCache(state.cfg, { apiKey: K2, baseUrl: otherBase });
    owui.failNextUpdateStatus = 403;
    const rejectedReOn = await cli(["openwebui", "on"], state, {
      AIAND_API_KEY: K2,
      AIAND_BASE_URL: otherBase,
      AIAND_ALLOW_KEY_TO: otherBase,
    });
    assert.equal(rejectedReOn.code, 1);
    assert.deepEqual(added(state), beforeRecord, "403 restores the pre-flight record");
  });

  // #62
  test("server discarding update reconciles added.json on re-on, off, and refreshKey", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    const initialRecord = added(state);

    // Re-on where server returns 200 without applying K2: record reverts to K1 only.
    owui.discardNextUpdate = true;
    const reOn = await cli(["openwebui", "on"], state, { AIAND_API_KEY: K2 });
    assert.equal(reOn.code, 1);
    assert.match(reOn.stderr, /did not keep the ai& connection/);
    assert.deepEqual(added(state), initialRecord);

    // refreshKey where server returns 200 without applying K2: fails and keeps K1 record.
    owui.discardNextUpdate = true;
    const notes = await withEnv(
      {
        AIAND_HOME: state.home,
        AIAND_CONFIG_DIR: state.cfg,
        AIAND_API_KEY: undefined,
        OPENWEBUI_URL: undefined,
        OPENWEBUI_API_KEY: ADMIN,
      },
      async () => {
        const muted = captureStdio({ mute: true });
        try {
          return await rebakeAgentKeys(K2);
        } finally {
          muted.restore();
        }
      },
    );
    assert.equal(notes.find((n) => n.agent === "openwebui")?.state, "failed");
    assert.deepEqual(added(state), initialRecord);

    // off where server returns 200 without removing our connection: fails and keeps added.json!
    owui.discardNextUpdate = true;
    const badOff = await cli(["openwebui", "off"], state);
    assert.equal(badOff.code, 1);
    assert.match(badOff.stderr, /did not remove the ai& connection/);
    assert.equal(existsSync(addedPath(state)), true, "record kept while key is still live");

    // Normal off afterwards removes the live connection cleanly.
    const goodOff = await cli(["openwebui", "off"], state);
    assert.equal(goodOff.code, 0, goodOff.stderr);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [USER_A, USER_B]);
  });

  // #62
  test("control chars in OPENWEBUI_URL are rejected and tampered added.json URLs are redacted", async () => {
    const state = freshState();
    seed();
    const ctrl = await cli(["openwebui", "on"], state, {
      OPENWEBUI_URL: "https://chat.example.com/\r\nInjected: 1",
    });
    assert.equal(ctrl.code, 1);
    assert.match(ctrl.stderr, /control characters/);

    const bareQuery = await cli(["openwebui", "on"], state, {
      OPENWEBUI_URL: "https://chat.example.com/?",
    });
    assert.equal(bareQuery.code, 1);
    assert.match(bareQuery.stderr, /query or fragment/);

    // Tampered added.json with credentials in instanceUrl must never print them in status.
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    const tampered = added(state);
    tampered.instanceUrl = "https://admin:supersecret@chat.example.com/?token=leaked-tok";
    writeFileSync(addedPath(state), JSON.stringify(tampered));
    const status = await cli(["status", "--json"], state, {
      OPENWEBUI_URL: undefined,
      OPENWEBUI_API_KEY: undefined,
    });
    assert.doesNotMatch(status.stdout + status.stderr, /supersecret|leaked-tok|admin:/);
  });

  // #62
  test("withoutSecrets fail-closed allowlist blocks unknown fields, secret keys/values, non-plain objects, cycles, DAG blowup, and prototype pollution", () => {
    // 1. Cyclic object and cyclic array must not throw RangeError and must omit cyclic branches.
    const cyclic = { enable: true, label: "safe" };
    cyclic.self = cyclic;
    const cyclicArr = ["ok"];
    cyclicArr.push(cyclicArr);
    cyclic.list = cyclicArr;
    assert.deepEqual(connections.withoutSecrets(cyclic), { enable: true });
    assert.deepEqual(connections.secretsOf(cyclic), { label: "safe", list: ["ok"] });
    assert.deepEqual(connections.mergeSecrets({ enable: true }, cyclic), {
      enable: true,
      label: "safe",
      list: ["ok"],
    });

    // 2. Deeply nested (> 40 levels) object with a secret at the leaf must not throw and must not leak.
    const deepSecret = ["sk", "deep", "leaf", "secret", "1234"].join("-");
    let deep = { secret_leaf: deepSecret, benign: "leaf" };
    for (let i = 0; i < 45; i++) deep = { nested: deep };
    const scrubbedDeep = connections.withoutSecrets(deep);
    assert.deepEqual(scrubbedDeep, {});
    assert.doesNotThrow(() => connections.secretsOf(deep));
    assert.doesNotThrow(() => connections.mergeSecrets(scrubbedDeep, deep));

    // 3. Unknown fields (even with benign names/values or opaque vendor tokens), secret object keys,
    //    and allowlisted fields carrying suspicious values are all omitted fail-closed.
    const jwt = [
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "abc123signature",
    ].join(".");
    const gh = ["ghp", "1234567890abcdef1234567890abcdef"].join("_");
    const aws = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADAN\n-----END PRIVATE KEY-----";
    const expanded = {
      enable: true,
      auth_type: "not-a-known-auth-type-secret",
      connection_type: "custom-unknown-type",
      oauth_block: { client: "c" },
      proxy_url: "https://proxy.example:8080",
      dsn: "postgres://svc@db.internal/app",
      pat: "raw-pat-value",
      vendor_hex: "9f86d081884c7d659a2feaa0c55ad015",
      custom_map: { "https://user:pass@proxy.example/v1": true },
      [["sk", "key-in-object-name-1234"].join("-")]: true,
      note_jwt: jwt,
      note_gh: gh,
      note_aws: aws,
      note_pem: pem,
      note_token_scheme: "Token opaque-secret",
      note_header_line: "Authorization: Custom secret",
      note_wss: "wss://user:pass@stream.example/ws",
      note_fragment: "https://app.example/cb#access_token=frag-secret",
      note_malformed: "https://user:pass@bad host:99999/v1",
      note_embedded: "connect via https://api.example/v1?sig=inline-sig",
      note_query_pair: "api_key=bare-query-secret",
      safe_url: "https://api.example-a.com/v1",
      tags: [{ name: "prod" }],
    };
    const sanitized = connections.withoutSecrets(expanded);
    assert.deepEqual(sanitized, {
      enable: true,
      tags: [{ name: "prod" }],
    });
    assert.deepEqual(connections.mergeSecrets(sanitized, expanded), expanded);

    // 4. Allowlisted fields reject credential-like values, non-plain objects, extra keys, and sparse arrays.
    const sparseModels = [];
    sparseModels[0] = "gpt-4o";
    sparseModels[3] = "gpt-4o-mini";
    const badAllowlisted = {
      enable: new Boolean(true),
      azure: "yes",
      auth_type: new String("bearer"),
      prefix_id: ["sk", "1234567890abcdef"].join("-"),
      api_version: "9f86d081884c7d659a2feaa0c55ad015",
      model_ids: sparseModels,
      tags: [{ name: "prod", extra_secret: "leak" }],
      url_obj: new URL("https://user:pass@example.com/v1?api_key=secret"),
    };
    assert.deepEqual(connections.withoutSecrets(badAllowlisted), {});
    assert.deepEqual(
      connections.withoutSecrets({ prefix_id: "Bearer secret-tok", model_ids: ["gpt-4", "a b"] }),
      {},
    );
    assert.deepEqual(
      connections.withoutSecrets({
        prefix_id: "https://user:pass@example.com",
        tags: [{ name: "Authorization: Basic abc" }],
      }),
      {},
    );
    assert.deepEqual(
      connections.withoutSecrets({ prefix_id: "ok\nAuthorization: Bearer leak" }),
      {},
    );

    // 5. Snapshot wins over later live edits to allowlisted fields, while preserving withheld live fields.
    assert.deepEqual(
      connections.mergeSecrets(
        { enable: true, auth_type: "bearer", prefix_id: "orig" },
        {
          enable: false,
          auth_type: "weird-live-override",
          prefix_id: "edited",
          headers: { X: "1" },
        },
      ),
      { enable: true, auth_type: "bearer", prefix_id: "orig", headers: { X: "1" } },
    );

    // 6. Diamond DAGs (shared non-cyclic references) work cleanly, and exponential DAGs + huge sparse arrays stay bounded.
    const sharedTag = { name: "shared" };
    const sharedObj = { x: "keep" };
    assert.deepEqual(connections.withoutSecrets({ tags: [sharedTag, sharedTag] }), {
      tags: [{ name: "shared" }, { name: "shared" }],
    });
    assert.deepEqual(connections.secretsOf({ a: sharedObj, b: sharedObj }), {
      a: { x: "keep" },
      b: { x: "keep" },
    });
    let dag = { leaf: "ok" };
    for (let i = 0; i < 30; i++) dag = { left: dag, right: dag };
    assert.doesNotThrow(() => connections.secretsOf({ dag }));
    const hugeSparse = [];
    hugeSparse[0] = "keep";
    hugeSparse[1_000_000] = "end";
    assert.deepEqual(connections.secretsOf({ sparse: hugeSparse }), { sparse: ["keep", "end"] });

    // 7. Prototype pollution keys in both sanitized snapshot and live config are stripped.
    const maliciousSanitized = JSON.parse(
      '{"enable":true,"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"injected_secret":"nope"}',
    );
    const maliciousLive = JSON.parse(
      '{"__proto__":{"livePolluted":true},"api_key":"live-key","nested":{"__proto__":{"nestedPolluted":true},"ok":1}}',
    );
    const merged = connections.mergeSecrets(maliciousSanitized, maliciousLive);
    assert.equal({}.polluted, undefined);
    assert.equal({}.livePolluted, undefined);
    assert.equal({}.nestedPolluted, undefined);
    assert.equal(Object.hasOwn(merged, "__proto__"), false);
    assert.equal(Object.hasOwn(merged, "constructor"), false);
    assert.equal(Object.hasOwn(merged, "prototype"), false);
    assert.equal(Object.hasOwn(merged, "injected_secret"), false);
    assert.deepEqual(merged, { enable: true, api_key: "live-key", nested: { ok: 1 } });

    // 8. sameUrl normalizes scheme/host casing and default port; removeConnection ignores non-digit keys.
    assert.equal(
      connections.sameUrl("HTTPS://API.EXAMPLE-A.COM:443/v1/", "https://api.example-a.com/v1"),
      true,
    );
    const cleaned = connections.removeConnection(
      {
        ENABLE_OPENAI_API: true,
        OPENAI_API_BASE_URLS: ["a", "b"],
        OPENAI_API_KEYS: ["ka", "kb"],
        OPENAI_API_CONFIGS: {
          "": { bad: true },
          "-1": { bad: true },
          0: { n: "a" },
          1: { n: "b" },
        },
      },
      0,
    );
    assert.deepEqual(cleaned.OPENAI_API_CONFIGS, { 0: { n: "b" } });
  });

  // #62
  test("open scrubs OPENWEBUI_API_KEY from the browser opener env and skips opening over SSH", {
    skip: process.platform === "win32",
  }, async () => {
    const state = freshState();
    seedTwoUserConnections();
    await withOpener(
      (dir) => `printf '%s' "$1" > "${join(dir, "opened")}"\nexport -p > "${join(dir, "env")}"`,
      async (openerDir) => {
        const opened = await cli(["openwebui"], state, {
          PATH: `${openerDir}${delimiter}${hermeticPath(dirname(process.execPath))}`,
          AIAND_NO_BROWSER: undefined,
        });
        assert.equal(opened.code, 0, opened.stderr);
        assert.match(opened.stdout, new RegExp(`Opened Open WebUI at ${owuiUrl}`));
        assert.equal(readFileSync(join(openerDir, "opened"), "utf8"), owuiUrl);
        const childEnvText = readFileSync(join(openerDir, "env"), "utf8");
        assert.doesNotMatch(childEnvText, /\bOPENWEBUI_API_KEY=/);
        assert.equal(childEnvText.includes(ADMIN), false, "admin key must not leak to browser env");
        assert.doesNotMatch(childEnvText, /\bAIAND_API_KEY=/);
      },
    );

    await withOpener(
      (dir) => `touch "${join(dir, "ran")}"\nexit 0`,
      async (openerDir) => {
        const overSsh = await cli(["openwebui"], state, {
          PATH: `${openerDir}${delimiter}${hermeticPath(dirname(process.execPath))}`,
          AIAND_NO_BROWSER: undefined,
          SSH_CONNECTION: "10.0.0.2 50000 10.0.0.1 22",
        });
        assert.equal(overSsh.code, 0, overSsh.stderr);
        assert.match(overSsh.stdout, new RegExp(`Open Open WebUI at ${owuiUrl}`));
        assert.equal(
          existsSync(join(openerDir, "ran")),
          false,
          "browser opener must not run over SSH",
        );
      },
    );
  });

  // #62
  test("open refuses a different OPENWEBUI_URL while another instance is wired without leaking the admin key", async () => {
    const state = freshState();
    seedTwoUserConnections();
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    owui.requests = [];
    const other = owuiUrl.replace("127.0.0.1", "localhost");
    const result = await cli(["openwebui"], state, {
      OPENWEBUI_URL: other,
      OPENWEBUI_API_KEY: "sk-test-other-instance-admin",
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /is still wired to ai&/);
    assert.equal(
      owui.requests.length,
      0,
      "must not send the other instance's admin key to the old instance",
    );
  });

  // #62
  test("runAgentCommand refuses unsafe openConfigured URLs and sanitizes openConfigured output", async () => {
    const { runAgentCommand } = await import("../dist/commands/agent.js");
    const state = freshState();
    const baseAdapter = {
      id: "mock-web",
      label: "Mock Web",
      bin: "mock-web",
      install: { command: "echo install", url: "https://example.com" },
      configOnly: true,
      detect: () => ({ installed: true, path: "https://chat.example" }),
      managedFiles: () => [],
      probe: async () => ({ active: true, model: null }),
      enable: async () => ({ model: "m", filesWritten: [] }),
      disable: async () => ({ stripped: false }),
    };

    for (const badUrl of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "http://chat.example.com",
      "http://0177.0.0.1/",
      "http://localhost\\@evil.com",
      "https:///etc/passwd",
      'https://chat.example.com/"--gpu-launcher=calc',
      "-a /System/Applications/Calculator.app",
      "https://user:secret@chat.example.com",
      "https://@chat.example.com",
      "https://chat.example.com/\x1b]8;;evil\x07",
    ]) {
      await withEnv(
        {
          AIAND_HOME: state.home,
          AIAND_CONFIG_DIR: state.cfg,
          AIAND_API_KEY: K1,
          AIAND_ALLOW_KEY_TO: CLOSED_URL,
          AIAND_BASE_URL: CLOSED_URL,
        },
        async () => {
          const adapter = {
            ...baseAdapter,
            openConfigured: async () => ({ url: badUrl }),
          };
          await assert.rejects(
            () => runAgentCommand(adapter, [], []),
            /Refusing to open an unsafe Mock Web URL/,
            `unsafe URL must be rejected: ${badUrl}`,
          );
        },
      );
    }

    await withEnv(
      {
        AIAND_HOME: state.home,
        AIAND_CONFIG_DIR: state.cfg,
        AIAND_API_KEY: K1,
        AIAND_ALLOW_KEY_TO: CLOSED_URL,
        AIAND_BASE_URL: CLOSED_URL,
        AIAND_NO_BROWSER: "1",
      },
      async () => {
        const captured = captureStdio();
        try {
          await runAgentCommand(
            {
              ...baseAdapter,
              openConfigured: async () => ({
                url: "https://chat.example",
                message: "Pick a model\x1b[31m\r\nSPOOF",
              }),
            },
            [],
            [],
          );
        } finally {
          captured.restore();
        }
        const stdout = captured.log.out.join("");
        const stderr = captured.log.err.join("");
        assert.match(stdout, /Open Mock Web at https:\/\/chat\.example/);
        assert.equal(stderr.includes("\x1b[31m"), false, "ANSI escapes must be stripped");
        assert.equal(stderr.includes("\r"), false, "CR must be sanitized");
      },
    );
  });

  // #62
  test("displayUrl and snapshot URL redaction withhold non-http(s) payloads, path secrets, and opaque path segments", async () => {
    const api = await import("../dist/agents/openwebui/api.js");
    // Opaque-origin and non-http(s) URLs must never emit "null..." or leak payloads.
    const fakeDataSecret = ["sk", "secret", "payload", "123456"].join("-");
    for (const nonHttp of [
      `data:text/plain,${fakeDataSecret}`,
      "custom:user:pass@example.com/v1",
      "file:///etc/passwd",
      "ftp://user:pass@ftp.example.com/secret",
      "javascript:alert('secret')",
      "not a url",
    ]) {
      assert.equal(api.displayUrl(nonHttp), "(not a URL)", nonHttp);
      assert.deepEqual(api.sanitizeSnapshotUrl(nonHttp), { url: "(not a URL)", redacted: true });
    }

    // displayUrl redacts path-embedded credentials while keeping normal subpaths.
    const fakePathKey = ["sk", "proj", "secret12345678"].join("-");
    const jwt = [
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "abc123signature",
    ].join(".");
    assert.equal(
      api.displayUrl(`https://proxy.example.com/v1/${fakePathKey}`),
      "https://proxy.example.com/v1/(redacted)",
    );
    assert.equal(
      api.displayUrl("https://proxy.example.com/9f86d081884c7d659a2feaa0c55ad015/v1"),
      "https://proxy.example.com/(redacted)/v1",
    );
    assert.equal(
      api.displayUrl("https://proxy.example.com/token/my-secret/v1"),
      "https://proxy.example.com/token/(redacted)/v1",
    );
    assert.equal(
      api.displayUrl("https://proxy.example.com/v1;api_key=supersecret"),
      "https://proxy.example.com/(redacted)",
    );
    assert.equal(
      api.displayUrl("https://proxy.example.com/v1/%73%6b-secret12345678"),
      "https://proxy.example.com/v1/(redacted)",
    );
    assert.equal(
      api.displayUrl(`https://proxy.example.com/${jwt}/v1`),
      "https://proxy.example.com/(redacted)/v1",
    );
    assert.equal(
      api.displayUrl("https://proxy.example.com/v1/AbCdEf0123456789XyZ1"),
      "https://proxy.example.com/v1/(redacted)",
    );
    assert.equal(api.displayUrl("https://corp.example.com/chat"), "https://corp.example.com/chat");

    // sanitizeSnapshotUrl is fail-closed: arbitrary non-allowlisted segments are redacted too.
    assert.deepEqual(api.sanitizeSnapshotUrl("https://proxy.example.com/my-opaque-secret/v1"), {
      url: "https://proxy.example.com/(redacted)/v1",
      redacted: true,
    });
    assert.deepEqual(api.sanitizeSnapshotUrl("https://openrouter.ai/api/v1"), {
      url: "https://openrouter.ai/api/v1",
      redacted: false,
    });

    // End-to-end: opaque path tokens, path secrets, and non-http(s) URLs stay off disk in
    // both latest.json and added.json, while restore matches reordered live entries by urlHash
    // and skips deleted non-restorable entries without writing literal placeholders.
    const state = freshState();
    const secretPathA = "https://proxy.example.com/opaque-tenant-secret-a/v1";
    const secretPathB = "https://proxy.example.com/opaque-tenant-secret-b/v1";
    const deletedSecretPath = "https://proxy.example.com/deleted-path-secret/v1";
    const nonHttpSecret = ["sk", "nonhttp", "secret", "12345"].join("-");
    const nonHttpUrl = `data:text/plain,${nonHttpSecret}`;
    const deletedCredQuery = "https://user:pass99@gone-cred.example.com/v1?api_key=sk-gone-q";
    const cfgA = { enable: true, prefix_id: "pa", tags: [], model_ids: [] };
    const cfgB = { enable: true, prefix_id: "pb", tags: [], model_ids: [] };
    const cfgDel = { enable: true, prefix_id: "del", tags: [], model_ids: [] };
    const cfgNonHttp = { enable: true, prefix_id: "nh", tags: [], model_ids: [] };
    const cfgCred = { enable: true, prefix_id: "cred", tags: [], model_ids: [] };
    seed({
      enable: false,
      urls: [secretPathA, secretPathB, deletedSecretPath, nonHttpUrl, deletedCredQuery],
      keys: ["", "", "", "", ""],
      configs: { 0: cfgA, 1: cfgB, 2: cfgDel, 3: cfgNonHttp, 4: cfgCred },
    });
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);

    const onDisk =
      readFileSync(join(snapshotDir(state), "latest.json"), "utf8") +
      readFileSync(addedPath(state), "utf8");
    assert.doesNotMatch(
      onDisk,
      /opaque-tenant-secret-a|opaque-tenant-secret-b|deleted-path-secret|sk-nonhttp-secret|pass99|sk-gone-q|nulltext/,
      "no path secret, opaque segment, query secret, or non-http payload may touch disk",
    );

    // Reorder live entries (all with empty keys!), delete deletedSecretPath and deletedCredQuery.
    owui.config = {
      ENABLE_OPENAI_API: true,
      OPENAI_API_BASE_URLS: [secretPathB, OURS_URL, nonHttpUrl, secretPathA],
      OPENAI_API_KEYS: ["", K1, "", ""],
      OPENAI_API_CONFIGS: { 0: cfgB, 2: cfgNonHttp, 3: cfgA },
    };
    const restored = await cli(["restore", "openwebui", "--force"], state);
    assert.equal(restored.code, 0, restored.stderr);
    assert.deepEqual(owui.config.OPENAI_API_BASE_URLS, [
      secretPathA,
      secretPathB,
      nonHttpUrl,
      "https://gone-cred.example.com/v1",
    ]);
    assert.deepEqual(owui.config.OPENAI_API_CONFIGS, {
      0: cfgA,
      1: cfgB,
      2: cfgNonHttp,
      3: cfgCred,
    });
    assert.doesNotMatch(
      owui.config.OPENAI_API_BASE_URLS.join("\n"),
      /\(not a URL\)|\(redacted\)/,
      "restore must never write literal placeholder URLs into Open WebUI",
    );
    assert.match(restored.stderr, /Skipped restoring a pre-on connection/);
    assert.match(restored.stderr, /credentials or query were redacted/);
    assert.doesNotMatch(restored.stderr, /matched in list order/);
  });

  // #62
  test("off distinguishes redacted pre-on URLs from newly added ones on the same host", async () => {
    const state = freshState();
    const preUrl = "https://proxy.example.com/pre-secret-slug/v1";
    const postUrl = "https://proxy.example.com/post-secret-slug/v1";
    seed({ enable: false, urls: [preUrl], keys: [""], configs: { 0: CONFIG_A } });
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    assert.doesNotMatch(readFileSync(addedPath(state), "utf8"), /pre-secret-slug/);

    // Nothing added: off hands ENABLE_OPENAI_API back to false.
    assert.equal((await cli(["openwebui", "off"], state)).code, 0);
    assert.equal(owui.config.ENABLE_OPENAI_API, false);

    // Re-on, then add a different secret-path connection on the same host: off keeps API on.
    assert.equal((await cli(["openwebui", "on"], state)).code, 0);
    owui.config.OPENAI_API_BASE_URLS.push(postUrl);
    owui.config.OPENAI_API_KEYS.push("");
    const off = await cli(["openwebui", "off"], state);
    assert.equal(off.code, 0, off.stderr);
    assert.equal(owui.config.ENABLE_OPENAI_API, true);
    assert.match(off.stdout, /left the OpenAI API on/);
  });

  // #62
  test("aiand status stays resilient when OPENWEBUI_API_KEY contains control characters", async () => {
    const state = freshState();
    const result = await cli(["status"], state, {
      OPENWEBUI_URL: undefined,
      OPENWEBUI_API_KEY: "bad\x1b]0;pwn\x07key",
      NO_COLOR: "1",
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /openwebui\s+unknown/);
    assert.match(result.stderr, /openwebui: OPENWEBUI_API_KEY must not contain control characters/);
    assert.equal(result.stderr.includes("\x1b"), false, "stderr must not contain raw ESC");
  });
});
