// What `uninstall --purge` decides from. The installers parse the JSON the
// installed CLI prints for `logout --all --force --json` (or `logout --profile
// <name> --json` on an older CLI), not its exit code, so the field names and
// the pasted / minted / revoked distinction have to match what the real CLI
// emits. Nothing is stubbed here: the real built CLI runs against a loopback
// double and install.sh's own parser (the node script inside
// `unrevoked_profiles`) reads what it printed. scripts/e2e.mjs runs the whole
// purge the same way; this keeps the contract in `npm test`.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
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
import { createServer } from "node:http";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before, describe } from "node:test";
import { BIN, cliEnv, runCli, withTestEnv } from "./helpers.mjs";
import { controlledNodePath, HAS_BASH } from "./installer-fixtures.mjs";

const env = withTestEnv("aiand-purge-contract-", () => {});
const root = join(import.meta.dirname, "..");
const installSh = readFileSync(join(root, "install.sh"), "utf8");
const installPs1 = readFileSync(join(root, "install.ps1"), "utf8");

/** The node program install.sh's `unrevoked_profiles` runs on stdin. */
const PARSER =
  /unrevoked_profiles\(\) \{[\s\S]*?\n {2}node -e '([\s\S]*?)'\s*2>\/dev\/null\n\}/.exec(
    installSh,
  )?.[1];

/** The POSIX awk fallback install.sh uses when `node` is absent or below minimum. */
const AWK_FUNC = /purge_json_awk\(\) \{[\s\S]*?\n\}/.exec(installSh)?.[0];

function parseVerdictRun(run) {
  if (run.status === 2) return "unreadable";
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.split("\n").filter(Boolean);
}

/**
 * install.sh's verdict on `text`: the profiles it calls unrevoked, or
 * "unreadable". Runs both the node parser and the node-less awk fallback and
 * asserts they agree. `names` is what credentials.json listed before sign-out
 * (AIAND_PURGE_NAMES).
 */
function installerVerdict(text, names = []) {
  assert.ok(PARSER, "found the node parser in install.sh");
  const nodeRun = spawnSync(process.execPath, ["-e", PARSER], {
    input: text,
    encoding: "utf8",
    env: { ...process.env, AIAND_PURGE_NAMES: names.join("\n") },
  });
  const nodeVerdict = parseVerdictRun(nodeRun);
  if (HAS_BASH) {
    assert.ok(AWK_FUNC, "found purge_json_awk in install.sh");
    const awkRun = spawnSync("bash", ["-c", `${AWK_FUNC}\npurge_json_awk unrevoked`], {
      input: text,
      encoding: "utf8",
      env: { ...process.env, AIAND_PURGE_NAMES: names.join("\n") },
    });
    const awkVerdict = parseVerdictRun(awkRun);
    assert.deepEqual(awkVerdict, nodeVerdict, `awk fallback diverged from node on: ${text}`);
  }
  return nodeVerdict;
}

let gateway;
let baseUrl;
before(async () => {
  gateway = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const refused = req.url === "/auth/device/logout" && body.includes("rt-fail");
      res.writeHead(refused ? 500 : 200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${gateway.address().port}`;
});
after(() => new Promise((resolve) => gateway.close(resolve)));

/** A config dir holding the given sign-ins ({ name: { origin, refresh? } }), in the plaintext tier. */
function seed(signIns) {
  const home = mkdtempSync(join(env.dir, "home-"));
  const cfg = join(home, ".config", "aiand");
  mkdirSync(cfg, { recursive: true });
  const binding = { auth_url: baseUrl, api_url: baseUrl };
  const meta = {};
  const secrets = {};
  for (const [name, { origin, refresh }] of Object.entries(signIns)) {
    meta[name] = { origin, bound_to: binding, storage: "plaintext" };
    secrets[name] = JSON.stringify({
      access_token: `sk-${name}-contract-000000`,
      ...(refresh ? { refresh_token: refresh } : {}),
    });
  }
  writeFileSync(join(cfg, "credentials.json"), JSON.stringify(meta));
  writeFileSync(join(cfg, "credentials-plaintext.json"), JSON.stringify(secrets));
  writeFileSync(
    join(cfg, "config.json"),
    JSON.stringify({
      profile: Object.keys(signIns)[0] ?? "default",
      profiles: Object.fromEntries(Object.keys(signIns).map((name) => [name, {}])),
    }),
  );
  return { home, cfg };
}

function cli(box, args, environment = {}) {
  return runCli(args, {
    env: cliEnv({
      HOME: box.home,
      USERPROFILE: box.home,
      AIAND_HOME: box.home,
      AIAND_CONFIG_DIR: box.cfg,
      AIAND_API_KEY: undefined,
      AIAND_KEY_STORAGE: "plaintext",
      AIAND_BASE_URL: "http://127.0.0.1:9",
      AIAND_AUTH_URL: undefined,
      ...environment,
    }),
    stdin: "ignore",
  });
}

describe("logout --all --force --json, as install.sh reads it", () => {
  test("every minted key revoked, and a pasted one, leave nothing unrevoked", async () => {
    const box = seed({
      default: { origin: "device", refresh: "rt-ok-1" },
      work: { origin: "device", refresh: "rt-ok-2" },
      mine: { origin: "paste" },
    });
    const { code, stdout } = await cli(box, ["logout", "--all", "--force", "--json"]);
    assert.equal(code, 0);
    const report = JSON.parse(stdout);
    assert.equal(report.version, 1);
    assert.equal(report.complete, true);
    assert.deepEqual(
      report.profiles.map((p) => [p.profile, p.source, p.revoked]),
      [
        ["default", "device-login", true],
        ["work", "device-login", true],
        ["mine", "pasted-key", false],
      ],
    );
    assert.equal(report.console_url, "https://console.aiand.com/api-keys");
    assert.deepEqual(installerVerdict(stdout), []);
  });

  test("logout --all reports a Copilot app key left in data.db through the real CLI", async () => {
    const box = seed({ default: { origin: "device", refresh: "rt-ok-1" } });
    const storedBearer = JSON.parse(
      JSON.parse(readFileSync(join(box.cfg, "credentials-plaintext.json"), "utf8")).default,
    ).access_token;
    const copilotHome = mkdtempSync(join(env.dir, "copilot-home-"));
    const dataDb = join(copilotHome, "data.db");
    const db = new DatabaseSync(dataDb);
    try {
      db.exec(`
        CREATE TABLE "accounts" (id TEXT PRIMARY KEY NOT NULL);
        CREATE TABLE "model_providers" (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          type TEXT NOT NULL DEFAULT 'openai',
          settings_json TEXT NOT NULL DEFAULT '{}',
          account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE
        );
        CREATE TABLE "provider_models" (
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
        CREATE INDEX idx_provider_models_provider ON provider_models(provider_id);
      `);
      const insertProvider = db.prepare(
        "INSERT INTO model_providers (id, name, type, settings_json) VALUES (?, 'ai&', 'openai', ?)",
      );
      const insertModel = db.prepare(
        "INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name) VALUES (?, ?, ?, ?, ?)",
      );
      for (const id of ["aiand-purge-one", "aiand-purge-two"]) {
        const settings = JSON.stringify({
          authKind: "none",
          baseUrl: `${baseUrl}/v1`,
          headersJson: JSON.stringify({ Authorization: `Bearer ${storedBearer}` }),
          wireApi: "completions",
        });
        insertProvider.run(id, settings);
        insertModel.run(`pm-${id}`, id, `model-${id}`, `model-${id}`, `Model ${id}`);
      }
    } finally {
      db.close();
    }

    const { code, stdout, stderr } = await cli(box, ["logout", "--all", "--force", "--json"], {
      COPILOT_HOME: copilotHome,
    });
    assert.equal(code, 1, stderr || stdout);
    const report = JSON.parse(stdout);
    assert.equal(report.complete, false);
    assert.deepEqual(report.keys_left_on_disk, [dataDb]);
    assert.equal(readFileSync(dataDb).includes(storedBearer), true);
    assert.equal(stdout.includes(storedBearer), false);
    assert.equal(stderr.includes(storedBearer), false);
  });

  test("logout --all removes the key-scoped catalog cache and lets the purge proceed", async () => {
    const box = seed({ default: { origin: "device", refresh: "rt-ok-1" } });
    const scopedCache = join(box.cfg, "model-catalog-scoped.json");
    writeFileSync(scopedCache, "{}\n");

    const { code, stdout, stderr } = await cli(box, ["logout", "--all", "--force", "--json"]);
    assert.equal(code, 0, stderr || stdout);
    const report = JSON.parse(stdout);
    assert.equal(report.complete, true, stdout);
    assert.equal(report.config_dir.removed, true);
    assert.deepEqual(report.config_dir.left, []);
    assert.deepEqual(report.config_dir.kept, []);
    assert.deepEqual(installerVerdict(stdout), []);
    assert.equal(existsSync(scopedCache), false);
    assert.equal(existsSync(box.cfg), false);
  });

  test("a revoke the gateway refuses is named, and the exit code agrees", async () => {
    const box = seed({
      default: { origin: "device", refresh: "rt-ok-1" },
      work: { origin: "device", refresh: "rt-fail-2" },
    });
    const { code, stdout } = await cli(box, ["logout", "--all", "--force", "--json"]);
    assert.equal(code, 1);
    const report = JSON.parse(stdout);
    assert.equal(report.version, 1);
    assert.equal(report.complete, false);
    assert.equal(Object.hasOwn(report, "console_url"), false);
    const work = report.profiles.find((profile) => profile.profile === "work");
    assert.ok(work, "the report names the work profile");
    assert.equal(work.revoked, false);
    assert.equal(work.kept, true);
    assert.equal(work.http_status, 500);
    assert.match(work.error, /HTTP 500/);
    assert.deepEqual(installerVerdict(stdout), ["work"]);
  });

  test("a minted key with no refresh token cannot be confirmed revoked, so it blocks the purge", async () => {
    const box = seed({ default: { origin: "device" } });
    const { stdout } = await cli(box, ["logout", "--all", "--force", "--json"]);
    assert.deepEqual(installerVerdict(stdout), ["default"]);
  });

  test("a machine with no sign-in at all has nothing unrevoked", async () => {
    const box = seed({});
    const { code, stdout } = await cli(box, ["logout", "--all", "--force", "--json"]);
    assert.equal(code, 0);
    assert.deepEqual(installerVerdict(stdout), []);
  });

  test("a refusal prints no JSON, which the installer reads as unconfirmed", async () => {
    const box = seed({ default: { origin: "device", refresh: "rt-ok-1" } });
    // Without --force off a terminal, logout --all refuses before touching anything.
    const { code, stdout } = await cli(box, ["logout", "--all", "--json"]);
    assert.notEqual(code, 0);
    assert.equal(installerVerdict(stdout), "unreadable");
  });
});

// What `logout --all` prints when it could not read what it was asked to sign
// out of: a row with revoked:false for each unreadable credential, and
// complete:false with a `problems` entry when the credentials file itself
// could not be read. None of it may pass for "nothing was signed in".
describe("logout --all results that fail closed", () => {
  test("a credential it could not read is a kept row, so it is unrevoked", () => {
    const doc = {
      complete: false,
      profiles: [
        { profile: "default", source: "device-login", revoked: true },
        { profile: "work", source: "unknown", revoked: false, kept: true, error: "boom" },
      ],
      problems: [],
    };
    assert.deepEqual(installerVerdict(JSON.stringify(doc)), ["work"]);
  });

  test("complete:false with problems is unrevoked even when every row reads as revoked", () => {
    const doc = {
      complete: false,
      profiles: [{ profile: "default", source: "device-login", revoked: true }],
      problems: ["Could not read stored credentials: boom"],
    };
    assert.equal(installerVerdict(JSON.stringify(doc)).length, 1);
  });

  test("an empty profile list with problems is unrevoked", () => {
    const doc = { complete: false, profiles: [], problems: ["Could not read config.json: boom"] };
    assert.equal(installerVerdict(JSON.stringify(doc)).length, 1);
  });

  test("an empty profile list over credentials.json names reports those names", () => {
    const doc = { complete: true, profiles: [], problems: [] };
    assert.deepEqual(installerVerdict(JSON.stringify(doc), ["default", "work"]), [
      "default",
      "work",
    ]);
  });

  test("complete:false without problems leaves the verdict to the rows", () => {
    const doc = {
      complete: false,
      profiles: [{ profile: "default", source: "device-login", revoked: true }],
      problems: [],
    };
    assert.deepEqual(installerVerdict(JSON.stringify(doc)), []);
  });

  test("an empty list with no names in credentials.json is a clean machine", () => {
    assert.deepEqual(installerVerdict(JSON.stringify({ complete: true, profiles: [] })), []);
  });

  test("control characters in a name never reach the terminal", () => {
    const doc = { profiles: [{ profile: "a\u001b[2Jb", source: "device-login", revoked: false }] };
    assert.deepEqual(installerVerdict(JSON.stringify(doc)), ["a?[2Jb"]);
  });
});

describe("a credential whose secret cannot be read (a locked keychain)", () => {
  /** credentials.json lists `default`, but its secret is gone from the store. */
  function seedUnreadable() {
    const box = seed({ default: { origin: "device", refresh: "rt-ok-1" } });
    writeFileSync(join(box.cfg, "credentials-plaintext.json"), "{}");
    return box;
  }

  test("the real logout --all keeps it, says so, and install.sh reads it as unrevoked", async () => {
    const box = seedUnreadable();
    const { code, stdout } = await cli(box, ["logout", "--all", "--force", "--json"]);
    assert.equal(code, 1);
    const report = JSON.parse(stdout);
    assert.equal(report.complete, false);
    const row = report.profiles.find((p) => p.profile === "default");
    assert.equal(row.revoked, false);
    assert.equal(row.kept, true);
    const verdict = installerVerdict(stdout, ["default"]);
    assert.ok(Array.isArray(verdict) && verdict.includes("default"), JSON.stringify(verdict));
    assert.ok(existsSync(join(box.cfg, "credentials.json")), "the sign-in stays for a retry");
  });

  test("install.sh uninstall --purge aborts on it and deletes nothing", () => {
    const box = seedUnreadable();
    const checkout = join(box.home, ".aiand", "cli");
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "@aiand/cli" }));
    writeFileSync(
      join(checkout, ".aiand-installer-owned"),
      "aiand-cli installer ownership marker\n",
    );
    const launcherDir = join(box.home, ".local", "bin");
    mkdirSync(launcherDir, { recursive: true });
    const launcher = join(launcherDir, "aiand");
    writeFileSync(
      launcher,
      `#!/bin/sh\n# aiand launcher (test stub)\nexec "${process.execPath}" "${BIN}" "$@"\n`,
    );
    chmodSync(launcher, 0o755);

    const run = spawnSync("bash", [join(root, "install.sh"), "uninstall", "--purge"], {
      env: {
        ...process.env,
        HOME: box.home,
        AIAND_HOME: box.home,
        AIAND_CONFIG_DIR: box.cfg,
        AIAND_API_KEY: undefined,
        AIAND_BASE_URL: "http://127.0.0.1:9",
        AIAND_AUTH_URL: undefined,
        AIAND_DIR: undefined,
        AIAND_UNINSTALL_FORCE: undefined,
        AIAND_SOURCE: undefined,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.notEqual(run.status, 0, `${run.stdout}${run.stderr}`);
    assert.match(run.stderr, /could not revoke the keys of:.*default/i);
    assert.ok(existsSync(join(box.cfg, "credentials.json")), "kept the sign-in");
    assert.ok(existsSync(join(box.cfg, "config.json")), "kept the config dir");
    assert.ok(existsSync(checkout), "kept the checkout");
    assert.ok(existsSync(launcher), "kept the launcher");
  });
});

describe("install.sh uninstall --purge without node on PATH", { skip: !HAS_BASH }, () => {
  function seedInstalled(box) {
    const checkout = join(box.home, ".aiand", "cli");
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "@aiand/cli" }));
    writeFileSync(
      join(checkout, ".aiand-installer-owned"),
      "aiand-cli installer ownership marker\n",
    );
    const launcherDir = join(box.home, ".local", "bin");
    mkdirSync(launcherDir, { recursive: true });
    const launcher = join(launcherDir, "aiand");
    // The launcher invokes an absolute path (like a prebuilt SEA executable),
    // while install.sh itself runs with no `node` on PATH.
    writeFileSync(
      launcher,
      `#!/bin/sh\n# aiand launcher (test stub)\nexec "${process.execPath}" "${BIN}" "$@"\n`,
    );
    chmodSync(launcher, 0o755);
    return { checkout, launcher };
  }

  // Node 14.17 runs the helpers' syntax but has no `node:` builtin prefix for
  // require (added in 14.18): a node on PATH whose `node -e` scripts cannot
  // require those, and no awk anywhere on PATH.
  function node1417Without(dir, fixture) {
    const bin = join(dir, "node-none-path");
    rmSync(join(bin, "awk"), { force: true });
    const path = fixture.path
      .split(delimiter)
      .filter((entry) => !existsSync(join(entry, "awk")))
      .join(delimiter);
    const preload = join(dir, "no-node-prefix.cjs");
    writeFileSync(
      preload,
      [
        'const Module = require("module");',
        "const original = Module.prototype.require;",
        "Module.prototype.require = function (id) {",
        '  if (this.id === "[eval]" && typeof id === "string" && id.startsWith("node:")) {',
        '    const error = new Error("Cannot find module " + id);',
        '    error.code = "MODULE_NOT_FOUND";',
        "    throw error;",
        "  }",
        "  return original.apply(this, arguments);",
        "};",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(bin, "node"),
      `#!/bin/sh\nexec "${process.execPath}" --require "${preload}" "$@"\n`,
    );
    chmodSync(join(bin, "node"), 0o755);
    return { ...fixture, path };
  }

  function runPurgeWithoutNode(box, mode = "none") {
    const dir = mkdtempSync(join(env.dir, "no-node-"));
    let fixture = controlledNodePath(dir, "none");
    if (mode === "node14.17-no-awk") fixture = node1417Without(dir, fixture);
    return new Promise((resolve, reject) => {
      execFile(
        "bash",
        [join(root, "install.sh"), "uninstall", "--purge"],
        {
          env: {
            ...process.env,
            ...fixture.env,
            PATH: fixture.path,
            HOME: box.home,
            USERPROFILE: box.home,
            AIAND_HOME: box.home,
            AIAND_CONFIG_DIR: box.cfg,
            AIAND_API_KEY: undefined,
            AIAND_KEY_STORAGE: "plaintext",
            AIAND_BASE_URL: "http://127.0.0.1:9",
            AIAND_AUTH_URL: undefined,
            AIAND_DIR: undefined,
            AIAND_UNINSTALL_FORCE: undefined,
            AIAND_SOURCE: undefined,
          },
          encoding: "utf8",
          timeout: 30_000,
        },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== "number") {
            reject(error);
            return;
          }
          resolve({ status: error ? error.code : 0, stdout, stderr });
        },
      );
    });
  }

  test("revokes minted keys and removes checkout, launcher, and config dir without node", async () => {
    const box = seed({
      default: { origin: "device", refresh: "rt-ok-1" },
      mine: { origin: "paste" },
    });
    const { checkout, launcher } = seedInstalled(box);
    const run = await runPurgeWithoutNode(box);
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.equal(existsSync(box.cfg), false, "removed config dir");
    assert.equal(existsSync(checkout), false, "removed checkout");
    assert.equal(existsSync(launcher), false, "removed launcher");
  });

  test("revokes and removes everything on Node 14.17 with no awk", async () => {
    const box = seed({
      default: { origin: "device", refresh: "rt-ok-1" },
      mine: { origin: "paste" },
    });
    const { checkout, launcher } = seedInstalled(box);
    const run = await runPurgeWithoutNode(box, "node14.17-no-awk");
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.equal(existsSync(box.cfg), false, "removed config dir");
    assert.equal(existsSync(checkout), false, "removed checkout");
    assert.equal(existsSync(launcher), false, "removed launcher");
  });

  test("aborts and deletes nothing when a revoke fails without node", async () => {
    const box = seed({
      default: { origin: "device", refresh: "rt-ok-1" },
      work: { origin: "device", refresh: "rt-fail-2" },
    });
    const { checkout, launcher } = seedInstalled(box);
    const run = await runPurgeWithoutNode(box);
    assert.notEqual(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stderr, /could not revoke the keys of:.*work/i);
    assert.ok(existsSync(join(box.cfg, "credentials.json")), "kept failed revoke sign-in");
    assert.ok(existsSync(checkout), "kept the checkout");
    assert.ok(existsSync(launcher), "kept the launcher");
  });

  test("aborts and deletes nothing when credentials.json is malformed without node", async () => {
    const box = seed({ default: { origin: "device", refresh: "rt-ok-1" } });
    writeFileSync(join(box.cfg, "credentials.json"), "{not valid json");
    const { checkout, launcher } = seedInstalled(box);
    const run = await runPurgeWithoutNode(box);
    assert.notEqual(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stderr, /could not read .*credentials\.json/i);
    assert.ok(existsSync(join(box.cfg, "credentials.json")), "kept credentials.json");
    assert.ok(existsSync(checkout), "kept the checkout");
    assert.ok(existsSync(launcher), "kept the launcher");
  });

  test("aborts and deletes nothing when credentials.json is a symlink loop without node", async () => {
    const box = seed({});
    rmSync(join(box.cfg, "credentials.json"), { force: true });
    symlinkSync("b", join(box.cfg, "a"));
    symlinkSync("a", join(box.cfg, "b"));
    symlinkSync("a", join(box.cfg, "credentials.json"));
    const { checkout, launcher } = seedInstalled(box);
    const run = await runPurgeWithoutNode(box);
    assert.notEqual(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stderr, /could not read .*credentials\.json/i);
    assert.ok(existsSync(box.cfg), "kept the config dir");
    assert.ok(existsSync(checkout), "kept the checkout");
    assert.ok(existsSync(launcher), "kept the launcher");
  });

  test("awk leftovers parser matches node leftovers parser including control-char sanitization", () => {
    const payload = JSON.stringify({
      keys_left_on_disk: ["/tmp/a\u001b[31mb"],
      config_dir: { kept: ["credentials.json"], left: ["notes\u0007.txt"] },
      problems: ["problem\u0085one"],
    });
    const awkRun = spawnSync("bash", ["-c", `${AWK_FUNC}\npurge_json_awk leftovers`], {
      input: payload,
      encoding: "utf8",
    });
    assert.equal(awkRun.status, 0, awkRun.stderr);
    assert.deepEqual(awkRun.stdout.split("\n").filter(Boolean), [
      "key\t/tmp/a?[31mb",
      "kept\tcredentials.json",
      "left\tnotes?.txt",
      "problem\tproblem?one",
    ]);
  });

  // A session overlay logout could not prove was ours, still holding a key,
  // is a leftover both parsers report, so the purge cannot end in success.
  test("both leftovers parsers report overlays.unmarked_with_key as a problem", () => {
    const payload = JSON.stringify({
      keys_left_on_disk: [],
      config_dir: { kept: [], left: [] },
      problems: [],
      overlays: {
        removed: 0,
        in_use: [],
        unmarked_with_key: ["/fixture/overlays/legacy"],
        failed: [],
      },
    });
    const expected = ["problem\t/fixture/overlays/legacy"];
    const nodeParser = /logout_leftovers\(\) \{[\s\S]*?node -e '([\s\S]*?)' 2>\/dev\/null\n\}/.exec(
      installSh,
    )?.[1];
    assert.ok(nodeParser, "found the node leftovers parser in install.sh");
    const nodeRun = spawnSync(process.execPath, ["-e", nodeParser], {
      input: payload,
      encoding: "utf8",
    });
    assert.equal(nodeRun.status, 0, nodeRun.stderr);
    assert.deepEqual(nodeRun.stdout.split("\n").filter(Boolean), expected);
    if (HAS_BASH) {
      const awkRun = spawnSync("bash", ["-c", `${AWK_FUNC}\npurge_json_awk leftovers`], {
        input: payload,
        encoding: "utf8",
      });
      assert.equal(awkRun.status, 0, awkRun.stderr);
      assert.deepEqual(awkRun.stdout.split("\n").filter(Boolean), expected);
    }
  });
});

describe("logout --profile <name> --json, as install.sh reads it", () => {
  test("revoked, pasted and signed-out profiles pass; a refused revoke prints nothing", async () => {
    const box = seed({
      default: { origin: "device", refresh: "rt-ok-1" },
      work: { origin: "device", refresh: "rt-fail-2" },
      mine: { origin: "paste" },
    });
    const revoked = await cli(box, ["logout", "--profile", "default", "--json"]);
    assert.equal(revoked.code, 0);
    const revokedReport = JSON.parse(revoked.stdout);
    assert.equal(revokedReport.version, 1);
    assert.equal(revokedReport.profile, "default");
    assert.equal(revokedReport.revoked, true);
    assert.equal(revokedReport.source, "device-login");
    assert.deepEqual(installerVerdict(revoked.stdout), []);

    const pasted = await cli(box, ["logout", "--profile", "mine", "--json"]);
    assert.equal(pasted.code, 0);
    const pastedReport = JSON.parse(pasted.stdout);
    assert.equal(pastedReport.version, 1);
    assert.equal(pastedReport.profile, "mine");
    assert.equal(pastedReport.revoked, false);
    assert.equal(pastedReport.source, "pasted-key");
    assert.deepEqual(installerVerdict(pasted.stdout), []);

    const gone = await cli(box, ["logout", "--profile", "default", "--json"]);
    assert.equal(gone.code, 0);
    const goneReport = JSON.parse(gone.stdout);
    assert.equal(goneReport.version, 1);
    assert.equal(goneReport.profile, "default");
    assert.equal(goneReport.revoked, false);
    assert.equal(goneReport.signed_in, false);
    assert.equal(Object.hasOwn(goneReport, "note"), false);
    assert.deepEqual(installerVerdict(gone.stdout), []);

    const refused = await cli(box, ["logout", "--profile", "work", "--json"]);
    assert.notEqual(refused.code, 0);
    assert.equal(refused.stdout, "");
    assert.equal(installerVerdict(refused.stdout), "unreadable");
  });

  test("signed-out JSON includes the Env-key note through dist/index.js", async () => {
    const box = seed({});
    const result = await cli(box, ["logout", "--json"], {
      AIAND_API_KEY: "sk-test-env-contract-key",
    });
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.version, 1);
    assert.equal(report.profile, "default");
    assert.equal(report.revoked, false);
    assert.equal(report.signed_in, false);
    assert.equal(report.note, "AIAND_API_KEY still applies until unset");
  });
});

test("install.ps1 fails closed on the same shapes install.sh does", () => {
  const parser = /function Get-UnrevokedProfiles \{[\s\S]*?\n\}/.exec(installPs1)?.[0] ?? "";
  assert.match(parser, /complete -eq \$false/, "complete:false");
  assert.match(
    parser,
    /\$all -and \$rows\.Count -eq 0/,
    "an empty profile list over credentials.json names",
  );
  assert.match(
    installPs1,
    /Get-PurgeCredentialNames -Path \$credentialsPath/,
    "reads credentials.json before sign-out",
  );
  assert.match(
    installPs1,
    /Invoke-PurgeSignOut -Launcher \$workingLauncher -ConfigDir \$configDir/,
  );
  assert.match(
    installPs1,
    /\$script:PurgeAllExit -eq 0/,
    "deletes the config dir only after a clean logout --all",
  );
});

test("install.ps1 reads the same fields install.sh does", () => {
  const parser = /function Get-UnrevokedProfiles \{[\s\S]*?\n\}/.exec(installPs1)?.[0];
  assert.ok(parser, "found the parser in install.ps1");
  for (const field of [
    "profiles",
    "signed_in",
    "source",
    "pasted-key",
    "revoked",
    "profile",
    "complete",
    "problems",
  ]) {
    assert.ok(parser.includes(field), `install.ps1 reads ${field}`);
    assert.ok(PARSER.includes(field), `install.sh reads ${field}`);
  }
});

test("install.ps1 link-checks the checkout before it deletes it", () => {
  const uninstall = /function Uninstall-Cli \{[\s\S]*?\n\}/.exec(installPs1)?.[0] ?? "";
  const guard = uninstall.indexOf("Test-LinkBelow -Path $checkout");
  const inside = uninstall.indexOf("Test-ReparsePointInside -Path $checkout");
  const teardown = uninstall.indexOf("Turning agents off");
  const remove = uninstall.indexOf("Remove-Item -LiteralPath $checkout -Recurse");
  assert.ok(guard > 0 && inside > 0, "checks the checkout for links");
  assert.ok(guard < teardown && inside < teardown, "before any teardown");
  assert.ok(inside < remove, "before the recursive delete");
});
