// Copilot desktop app adapter: the app's SQLite provider store
// (data.db model_providers / provider_models), plus the quit-guard process
// matcher. The schema is undocumented and reverse-engineered upstream, so
// every assertion here pins the exact columns ai& writes.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { beforeEach, describe } from "node:test";
import {
  assertMode,
  asWin32,
  enableInput as baseEnableInput,
  catalogModel,
  plantStub,
  plantWindowsTools,
  withEnv,
  withTestEnv,
} from "./helpers.mjs";

withTestEnv("aiand-copilot-app-test-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.AIAND_API_KEY = "sk-test-123";
  // Relocate the config tree: COPILOT_HOME gates detect()'s GUI-install
  // probe (src), so the absolute host paths (/Applications, LOCALAPPDATA)
  // are never read for this tree. LOCALAPPDATA stays sandboxed as belt and
  // braces for older dists.
  process.env.COPILOT_HOME = join(dir, "copilot-home");
  // Keep win32 detect()'s GUI-install probe inside the sandbox: it reads
  // $LOCALAPPDATA, which a developer's real value would point at a real app.
  process.env.LOCALAPPDATA = join(dir, "localappdata");
  mkdirSync(join(process.env.AIAND_HOME, ".copilot"), { recursive: true });
  mkdirSync(process.env.COPILOT_HOME, { recursive: true });
  mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
});

const { copilotAppAdapter, copilotDataDbPath, copilotAppProcessSpec, copilotAppProcessMatches } =
  await import("../dist/agents/copilot-app/adapter.js");
const { resetOwnerRestriction } = await import("../dist/fsutil.js");
const { hardenCopilotDbPermissions } = await import("../dist/agents/copilot-app/sqlite.js");
const { buildComplianceContext, inspectAgentCompliance } = await import(
  "../dist/agents/compliance.js"
);

const dbPath = () => join(process.env.COPILOT_HOME, "data.db");
// Windows asks `tasklist.exe` under SystemRoot, not a PATH stub: a fake root whose tasklist lists the app.
const runningAppSystemRoot = () =>
  plantWindowsTools(join(process.env.AIAND_HOME, "sysroot"), {
    "System32/tasklist.exe": 'process.stdout.write("github.exe\\r\\n");',
  });

// COPILOT_HOME is relocated (withTestEnv), so detect()'s GUI-install probe
// never reads the host's absolute paths (/Applications, LOCALAPPDATA) for
// this tree: installed reads false before the fixture db exists, on every
// platform, regardless of what the host has installed.

beforeEach(() => {
  rmSync(process.env.COPILOT_HOME, { recursive: true, force: true });
  rmSync(join(process.env.AIAND_CONFIG_DIR, "snapshots", "copilot-app"), {
    recursive: true,
    force: true,
  });
  mkdirSync(process.env.COPILOT_HOME, { recursive: true });
});

const CATALOG = [
  catalogModel("zai-org/glm-5.3", { capabilities: ["tools", "vision"] }),
  catalogModel("qwen/qwen3.8-27b", { reasoning_efforts: ["low", "high"] }),
];

const enableInput = (overrides = {}) =>
  baseEnableInput({
    apiKey: "sk-enable-1",
    model: "zai-org/glm-5.3",
    catalog: CATALOG,
    baseUrl: "https://api.aiand.com",
    ...overrides,
  });

/** Create the app's BYOK tables exactly as the live app (v1.1.x) has them. */
function createAppDb(path = dbPath()) {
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

/** Plant a foreign provider row with two models, as the app's own GUI would. */
function seedForeignProvider(path = dbPath()) {
  const db = new DatabaseSync(path);
  db.exec(`
    INSERT INTO model_providers (id, name, type, settings_json) VALUES ('user-1', 'Fireworks', 'openai', '{"baseUrl":"https://api.fireworks.ai/inference/v1"}');
    INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name) VALUES ('pm-user-1', 'user-1', 'kimi-k2', 'kimi-k2', 'Kimi K2');
  `);
  db.close();
}

function rows(sql) {
  const db = new DatabaseSync(dbPath(), { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

const ourProviders = () => rows("SELECT * FROM model_providers WHERE id LIKE 'aiand-%'");
const ourModels = () =>
  rows("SELECT * FROM provider_models WHERE provider_id LIKE 'aiand-%' ORDER BY model_id");
const addedStatePath = () =>
  join(process.env.AIAND_CONFIG_DIR, "snapshots", "copilot-app", "added.json");
const ownedProviderId = () => JSON.parse(readFileSync(addedStatePath(), "utf8")).providerId;

function seedUserCreatedPrefixProvider() {
  const db = new DatabaseSync(dbPath());
  db.exec(`
    INSERT INTO model_providers (id, name, type, settings_json) VALUES ('aiand-custom', 'ai&', 'openai', '{"baseUrl":"https://api.user.example/v1"}');
    INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name) VALUES ('pm-aiand-custom', 'aiand-custom', 'user-model', 'user-model', 'User Model');
  `);
  db.close();
}

function foreignPickerSnapshot() {
  return {
    providers: rows(
      "SELECT * FROM model_providers WHERE id IN ('user-1', 'aiand-custom') ORDER BY id",
    ),
    models: rows(
      "SELECT * FROM provider_models WHERE provider_id IN ('user-1', 'aiand-custom') ORDER BY provider_id, id",
    ),
  };
}

const complianceContext = () =>
  buildComplianceContext(CATALOG, { settings: {}, sources: {} }, false);

describe("copilot-app adapter", () => {
  test("id/label/bin/managedFiles/detect", () => {
    assert.equal(copilotAppAdapter.id, "copilot-app");
    assert.equal(copilotAppAdapter.label, "GitHub Copilot app");
    assert.deepEqual(copilotAppAdapter.managedFiles(), []);
    assert.equal(copilotDataDbPath(), dbPath());
    assert.deepEqual(copilotAppAdapter.keyScanFiles(), [copilotDataDbPath()]);
    assert.deepEqual(copilotAppAdapter.keyScanFiles(), [dbPath()]);
    // No db and no app dir in this tree: not installed, on every host
    // (COPILOT_HOME gates the absolute install-dir probes, above).
    assert.equal(copilotAppAdapter.detect().installed, false);
    createAppDb();
    const detected = copilotAppAdapter.detect();
    assert.equal(detected.installed, true);
    assert.equal(detected.path, dbPath());
  });

  test("COPILOT_HOME relocates data.db", () => {
    const original = process.env.COPILOT_HOME;
    const elsewhere = join(process.env.AIAND_HOME, "elsewhere");
    assert.deepEqual(copilotAppAdapter.keyScanFiles(), [dbPath()]);
    process.env.COPILOT_HOME = elsewhere;
    try {
      const relocated = join(elsewhere, "data.db");
      assert.equal(copilotDataDbPath(), relocated);
      assert.deepEqual(copilotAppAdapter.keyScanFiles(), [relocated]);
      assert.deepEqual(copilotAppAdapter.managedFiles(), []);
    } finally {
      process.env.COPILOT_HOME = original;
    }
  });

  test("enable(): refuses when the app never ran (no data.db)", async () => {
    await assert.rejects(
      copilotAppAdapter.enable(enableInput()),
      (error) =>
        error.message.includes("has not created its config database") &&
        error.hint.includes("Open the GitHub Copilot app once"),
    );
    assert.equal(existsSync(dbPath()), false, "never create the app's db shell");
  });

  test("bakedBaseUrl(): reads back the URL `on` baked, and nothing once off", async () => {
    createAppDb();
    assert.equal(await copilotAppAdapter.bakedBaseUrl(), undefined, "nothing wired yet");
    await copilotAppAdapter.enable(enableInput());
    assert.equal(await copilotAppAdapter.bakedBaseUrl(), "https://api.aiand.com/v1");
    await copilotAppAdapter.disable();
    assert.equal(await copilotAppAdapter.bakedBaseUrl(), undefined, "off: nothing baked");
  });

  test("enable(): inserts the provider row and every catalog model", async () => {
    createAppDb();
    seedForeignProvider();
    const result = await copilotAppAdapter.enable(enableInput());
    assert.deepEqual(result.filesWritten, [dbPath()]);
    assert.equal(result.model, "zai-org/glm-5.3");

    const providers = ourProviders();
    assert.equal(providers.length, 1);
    const provider = providers[0];
    assert.match(provider.id, /^aiand-/);
    assert.equal(provider.name, "ai&");
    assert.equal(provider.type, "openai");
    assert.equal(provider.account_id, null);
    const settings = JSON.parse(provider.settings_json);
    assert.equal(settings.authKind, "none");
    assert.equal(settings.baseUrl, "https://api.aiand.com/v1");
    assert.equal(settings.wireApi, "completions");
    assert.deepEqual(JSON.parse(settings.headersJson), {
      Authorization: "Bearer sk-enable-1",
    });

    const models = ourModels();
    assert.deepEqual(
      models.map((row) => row.model_id),
      ["qwen/qwen3.8-27b", "zai-org/glm-5.3"],
    );
    const glm = models.find((row) => row.model_id === "zai-org/glm-5.3");
    assert.equal(glm.wire_model, "zai-org/glm-5.3");
    assert.equal(glm.display_name, "zai-org/glm-5.3");
    assert.equal(glm.max_prompt_tokens, 128000 - 32768);
    assert.equal(glm.max_output_tokens, 32768, "the published output cap, not the context window");
    assert.equal(glm.wire_api_override, "completions");
    assert.deepEqual(JSON.parse(glm.supported_reasoning_efforts), []);
    const qwen = models.find((row) => row.model_id === "qwen/qwen3.8-27b");
    assert.deepEqual(JSON.parse(qwen.supported_reasoning_efforts), ["low", "high"]);

    assert.equal(rows("SELECT * FROM model_providers").length, 2, "foreign provider survives");
  });

  test("enable(): splits each context window so prompt plus output fits", async () => {
    createAppDb();
    const catalog = [
      catalogModel("motif-technologies/motif-3", {
        context_window: 262144,
        max_output_tokens: 262144,
      }),
      catalogModel("deepseek-ai/deepseek-v4.1-flash-1017", {
        context_window: 1048576,
        max_output_tokens: 384000,
      }),
      catalogModel("zai-org/glm-5.3", { max_output_tokens: null }),
      catalogModel("tiny/model", { context_window: 1, max_output_tokens: 1 }),
      catalogModel("unset/cap", { max_output_tokens: undefined }),
      catalogModel("zero/cap", { max_output_tokens: 0 }),
      catalogModel("negative/cap", { max_output_tokens: -5 }),
    ];
    await copilotAppAdapter.enable(enableInput({ catalog }));
    const budget = Object.fromEntries(
      ourModels().map((row) => [row.model_id, [row.max_prompt_tokens, row.max_output_tokens]]),
    );
    assert.deepEqual(budget["motif-technologies/motif-3"], [131072, 131072]);
    assert.deepEqual(budget["deepseek-ai/deepseek-v4.1-flash-1017"], [664576, 384000]);
    assert.deepEqual(budget["zai-org/glm-5.3"], [128000, null]);
    assert.deepEqual(budget["tiny/model"], [1, null]);
    for (const id of ["unset/cap", "zero/cap", "negative/cap"]) {
      assert.deepEqual(budget[id], [128000, null], id);
    }
  });

  test("enable(): --model warns the app keeps its own pick; native stays quiet", async () => {
    createAppDb();
    const pinned = await copilotAppAdapter.enable(enableInput({ pinModel: true }));
    assert.ok(
      pinned.warnings.some((w) =>
        /The app keeps its own model pick: choose zai-org\/glm-5\.3 in its model menu\./.test(w),
      ),
    );
    assert.equal(pinned.warnings.length, 2, "the sign-in warning always rides along");
    const native = await copilotAppAdapter.enable(enableInput({ model: "native" }));
    assert.equal(native.warnings.length, 1);
  });

  test("enable(): a re-on reuses the provider id and replaces model rows", async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const firstId = ourProviders()[0].id;
    await copilotAppAdapter.enable(enableInput({ apiKey: "sk-enable-2" }));
    const providers = ourProviders();
    assert.equal(providers.length, 1);
    assert.equal(providers[0].id, firstId, "stored sessions keep resolving");
    assert.deepEqual(
      JSON.parse(providers[0].settings_json).headersJson &&
        JSON.parse(JSON.parse(providers[0].settings_json).headersJson),
      { Authorization: "Bearer sk-enable-2" },
    );
    assert.equal(ourModels().length, CATALOG.length, "no duplicate model rows");
  });

  test("probe(): our row reads active with no model; absent reads inactive", async () => {
    assert.deepEqual(await copilotAppAdapter.probe(), { active: false, model: null });
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    assert.deepEqual(await copilotAppAdapter.probe(), { active: true, model: null });
  });

  test("probe(): a foreign or unroutable aiand- row never reads active", async () => {
    createAppDb();
    const db = new DatabaseSync(dbPath());
    db.exec(
      `INSERT INTO model_providers (id, name, type, settings_json) VALUES ('aiand-x', 'ai&', 'openai', '{"baseUrl":"ftp://elsewhere.invalid"}')`,
    );
    db.close();
    assert.equal((await copilotAppAdapter.probe()).active, false);
  });

  test("disable(): deletes exactly our rows and keeps the user's", async () => {
    createAppDb();
    seedForeignProvider();
    await copilotAppAdapter.enable(enableInput());
    const result = await copilotAppAdapter.disable();
    assert.equal(result.stripped, true);
    assert.equal(ourProviders().length, 0);
    assert.equal(ourModels().length, 0);
    assert.equal(rows("SELECT * FROM model_providers WHERE id = 'user-1'").length, 1);
    assert.equal(rows("SELECT * FROM provider_models WHERE id = 'pm-user-1'").length, 1);
    assert.deepEqual(await copilotAppAdapter.probe(), { active: false, model: null });
  });

  test("disable(): with no row of ours strips nothing", async () => {
    createAppDb();
    seedForeignProvider();
    const result = await copilotAppAdapter.disable();
    assert.equal(result.stripped, false);
    assert.equal(rows("SELECT * FROM model_providers").length, 1);
  });

  test("disable(): a missing db is a clean no-op", async () => {
    const result = await copilotAppAdapter.disable();
    assert.equal(result.stripped, false);
  });

  // The `aiand-` prefix is a naming convention,
  // not an ownership proof. off deletes exactly the
  // row `on` created — the recorded row id — so a user-made
  // `aiand-` row and its models are never collateral damage.
  test("disable(): leaves a user-made aiand- row and deletes only ours", async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const ourId = ourProviders()[0].id;
    const db = new DatabaseSync(dbPath());
    db.exec(`
      INSERT INTO model_providers (id, name, type, settings_json) VALUES ('aiand-custom', 'ai&', 'openai', '{"baseUrl":"https://api.user.example/v1"}');
      INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name) VALUES ('pm-aiand-custom', 'aiand-custom', 'user-model', 'user-model', 'User Model');
    `);
    db.close();

    const result = await copilotAppAdapter.disable();

    assert.equal(result.stripped, true);
    assert.equal(rows(`SELECT * FROM model_providers WHERE id = '${ourId}'`).length, 0);
    assert.equal(rows(`SELECT * FROM provider_models WHERE provider_id = '${ourId}'`).length, 0);
    assert.equal(rows("SELECT * FROM model_providers WHERE id = 'aiand-custom'").length, 1);
    assert.equal(
      rows("SELECT * FROM provider_models WHERE provider_id = 'aiand-custom'").length,
      1,
    );
  });

  // No enable() ran, so no added-state record
  // names either row. Two unclaimed `aiand-` rows of our exact shape
  // are ambiguous, and the ambiguity resolves in the user's favour
  // across the whole verb set: off strips nothing, status reads off,
  // refreshKey writes nothing (a first-match win here would bake our
  // session key into whichever row sorts first — the user's own row).
  test("two unclaimed aiand- rows with no record: off, status, and refreshKey all stand down", async () => {
    createAppDb();
    const db = new DatabaseSync(dbPath());
    db.exec(`
      INSERT INTO model_providers (id, name, type, settings_json) VALUES ('aiand-one', 'ai&', 'openai', '{"authKind":"none","wireApi":"completions","baseUrl":"https://api.one.example/v1"}');
      INSERT INTO model_providers (id, name, type, settings_json) VALUES ('aiand-two', 'ai&', 'openai', '{"authKind":"none","wireApi":"completions","baseUrl":"https://api.two.example/v1"}');
      INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name) VALUES ('pm-one', 'aiand-one', 'm1', 'm1', 'M1');
      INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name) VALUES ('pm-two', 'aiand-two', 'm2', 'm2', 'M2');
    `);
    db.close();

    const before = readFileSync(dbPath());
    const result = await copilotAppAdapter.disable();
    assert.equal(result.stripped, false);
    assert.deepEqual(await copilotAppAdapter.probe(), { active: false, model: null });
    assert.equal(await copilotAppAdapter.refreshKey({ apiKey: "sk-new" }), false);
    assert.equal(readFileSync(dbPath()).equals(before), true, "nothing written anywhere");
    assert.equal(ourProviders().length, 2);
    assert.equal(ourModels().length, 2);
  });

  // A row of our name and auth shape but a
  // `responses` wire (not what `on` writes) has no record naming
  // it. The old `rowLooksOurs` accepted it (name + authKind only)
  // while `off`'s shape check refused it: status read on forever
  // with nothing to turn off. Both now share one predicate, so the
  // row reads inactive and off leaves it alone.
  test("probe()/disable(): a responses-wire ai& row with no record is not ours", async () => {
    createAppDb();
    const db = new DatabaseSync(dbPath());
    db.exec(
      `INSERT INTO model_providers (id, name, type, settings_json) VALUES ('aiand-resp', 'ai&', 'openai', '{"authKind":"none","wireApi":"responses","baseUrl":"https://api.resp.example/v1"}')`,
    );
    db.close();

    assert.deepEqual(await copilotAppAdapter.probe(), { active: false, model: null });
    const result = await copilotAppAdapter.disable();
    assert.equal(result.stripped, false);
    assert.equal(rows("SELECT * FROM model_providers WHERE id = 'aiand-resp'").length, 1);
  });

  test("refreshKey(): rotates only the bearer inside settings_json", async () => {
    createAppDb();
    seedForeignProvider();
    await copilotAppAdapter.enable(enableInput());
    const before = ourProviders()[0];

    assert.equal(await copilotAppAdapter.refreshKey({ apiKey: "sk-enable-1" }), true);
    assert.equal(
      await copilotAppAdapter.refreshKey({ apiKey: "sk-new", previousKey: "sk-other" }),
      false,
    );
    assert.equal(
      await copilotAppAdapter.refreshKey({ apiKey: "sk-new", previousKey: "sk-enable-1" }),
      true,
    );

    const after = ourProviders()[0];
    assert.equal(after.id, before.id);
    assert.deepEqual(JSON.parse(JSON.parse(after.settings_json).headersJson), {
      Authorization: "Bearer sk-new",
    });
    assert.equal(JSON.parse(after.settings_json).baseUrl, "https://api.aiand.com/v1");
    assert.equal(rows("SELECT * FROM model_providers WHERE id = 'user-1'").length, 1);
  });

  // refreshKey writes data.db, so it
  // runs under the same quit-guard as on/off:
  // while the app is "running" (a
  // pgrep/tasklist stub that finds a process) the
  // rotation refuses and the db stays byte-identical.
  test("refreshKey(): refuses while the app is running", async () => {
    createAppDb();
    seedForeignProvider();
    await copilotAppAdapter.enable(enableInput());
    const stubBin = join(process.env.AIAND_HOME, "stub-bin");
    plantStub(stubBin, "pgrep", `printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"\nexit 0`);
    plantStub(stubBin, "tasklist", `printf '%s\\n' "github.exe"\nexit 0`);
    const before = readFileSync(dbPath());
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = [stubBin, originalPath].join(delimiter);
      await withEnv({ SystemRoot: runningAppSystemRoot() }, () =>
        assert.rejects(copilotAppAdapter.refreshKey({ apiKey: "sk-new" }), (error) =>
          error.message.includes("Quit the GitHub Copilot app first"),
        ),
      );
    } finally {
      process.env.PATH = originalPath;
    }
    assert.equal(readFileSync(dbPath()).equals(before), true);
  });

  // The quit-guard asks `pgrep` by bare name. A repo holding its own `pgrep`
  // must not answer for the real one through an empty or `.` PATH entry.
  test("refreshKey(): a pgrep planted in the current directory is not the one asked", {
    skip: process.platform === "win32",
  }, async () => {
    createAppDb();
    seedForeignProvider();
    await copilotAppAdapter.enable(enableInput());
    const stubBin = join(process.env.AIAND_HOME, "stub-bin");
    plantStub(stubBin, "pgrep", `printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"\nexit 0`);
    const repo = join(process.env.AIAND_HOME, "planted-repo");
    const marker = join(repo, "planted-ran");
    plantStub(repo, "pgrep", `echo ran > "${marker}"\nexit 1`);
    const originalPath = process.env.PATH;
    const originalCwd = process.cwd();
    try {
      process.chdir(repo);
      for (const entry of ["", ".", "./"]) {
        process.env.PATH = [entry, stubBin, originalPath].join(delimiter);
        await assert.rejects(copilotAppAdapter.refreshKey({ apiKey: "sk-new" }), (error) =>
          error.message.includes("Quit the GitHub Copilot app first"),
        );
        assert.equal(existsSync(marker), false, `planted pgrep ran with PATH entry "${entry}"`);
      }
    } finally {
      process.chdir(originalCwd);
      process.env.PATH = originalPath;
    }
  });

  // rebakeAgentKeys calls refreshKey on
  // every adapter, wired or not. With the app running
  // but no aiand- row, the lookup misses and returns
  // false before the quit-guard ever runs — login,
  // config use and token rotation must not demand a
  // quit from a user who never ran `copilot-app on`.
  test("refreshKey(): running app without our row is a silent false", async () => {
    createAppDb();
    seedForeignProvider();
    const stubBin = join(process.env.AIAND_HOME, "stub-bin");
    plantStub(stubBin, "pgrep", `printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"\nexit 0`);
    plantStub(stubBin, "tasklist", `printf '%s\\n' "github.exe"\nexit 0`);
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = [stubBin, originalPath].join(delimiter);
      await withEnv({ SystemRoot: runningAppSystemRoot() }, async () =>
        assert.equal(await copilotAppAdapter.refreshKey({ apiKey: "sk-new" }), false),
      );
    } finally {
      process.env.PATH = originalPath;
    }
  });

  // A corrupt settings_json must fail
  // loud, not mint a second row beside it.
  test("enable(): a corrupt ai& provider row fails loud instead of adding a second", async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const id = ourProviders()[0].id;
    const db = new DatabaseSync(dbPath());
    db.exec(`UPDATE model_providers SET settings_json = '{not json' WHERE id = '${id}'`);
    db.close();
    await assert.rejects(copilotAppAdapter.enable(enableInput()), (error) =>
      error.message.includes("provider row is corrupt"),
    );
    assert.equal(ourProviders().length, 1, "no second row was minted");
  });

  test("refreshKey(): no row is false", async () => {
    createAppDb();
    assert.equal(await copilotAppAdapter.refreshKey({ apiKey: "sk-new" }), false);
  });

  test("schema drift surfaces as a CliError pointing at the GUI", async () => {
    writeFileSync(dbPath(), "not a sqlite file at all");
    await assert.rejects(
      copilotAppAdapter.enable(enableInput()),
      (error) =>
        error.message.includes("provider database") && error.hint.includes("Model providers"),
    );
  });

  // The app's real process names, verified upstream. The guard must match
  // the desktop app only: its bundled CLI child copilot.exe is
  // image-name-identical to the standalone Copilot CLI binary and must
  // never be blocked for, and /usr/local/bin/copilot is the CLI itself.
  const APP_PROCESSES = {
    darwin: [
      "/Applications/GitHub Copilot.app/Contents/MacOS/GitHub Copilot",
      "/tmp/GitHub Copilot.app/Contents/MacOS/github-copilot-helper",
    ],
    linux: ["/opt/GitHub Copilot/GitHub Copilot --ozone", "/tmp/GitHub Copilot"],
    win32: ["github.exe"],
  };
  const NOT_APP_PROCESSES = {
    darwin: ["/usr/local/bin/copilot -p hi -s", "pgrep -fi GitHub Copilot"],
    linux: ["/usr/bin/copilot", "GitHub Copilot"],
    win32: [
      "C:\\Users\\someone\\.copilot\\sdk\\cli\\1.2.3\\copilot.exe --server --stdio",
      "copilot.exe",
      "github-desktop.exe",
    ],
  };

  test("process guard: matches the app, never the CLI", () => {
    for (const platform of ["darwin", "linux", "win32"]) {
      for (const line of APP_PROCESSES[platform]) {
        assert.equal(
          copilotAppProcessMatches(copilotAppProcessSpec, platform, line),
          true,
          `${platform}: ${line}`,
        );
      }
      for (const line of NOT_APP_PROCESSES[platform]) {
        assert.equal(
          copilotAppProcessMatches(copilotAppProcessSpec, platform, line),
          false,
          `${platform}: ${line}`,
        );
      }
    }
  });

  test("Copilot app reports owned provider model drift instead of verified", async () => {
    createAppDb();
    seedForeignProvider();
    await copilotAppAdapter.enable(enableInput());
    seedUserCreatedPrefixProvider();
    const providerId = ownedProviderId();

    assert.deepEqual(await copilotAppAdapter.inspectPicker(CATALOG), {
      disallowedModels: [],
      stale: false,
    });
    const clean = await inspectAgentCompliance(copilotAppAdapter, complianceContext());
    assert.equal(clean?.state, "verified");
    assert.equal(clean?.stalePicker, false);
    assert.equal(clean?.primaryModel, null);
    assert.equal(clean?.primaryAllowed, false);
    assert.deepEqual(clean?.blockedSlots, []);
    assert.equal(copilotAppAdapter.modelSlots, undefined);

    const db = new DatabaseSync(dbPath());
    db.prepare(
      `INSERT INTO provider_models (
        id, provider_id, model_id, wire_model, display_name, max_prompt_tokens,
        max_output_tokens, wire_api_override, supported_reasoning_efforts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "pm-retired",
      providerId,
      "retired/model",
      "retired/model",
      "Retired model",
      4096,
      1024,
      "completions",
      '["low"]',
    );
    db.prepare("DELETE FROM provider_models WHERE provider_id = ? AND model_id = ?").run(
      providerId,
      "qwen/qwen3.8-27b",
    );
    db.close();

    assert.deepEqual(await copilotAppAdapter.inspectPicker(CATALOG), {
      disallowedModels: ["retired/model"],
      stale: true,
    });
    const drifted = await inspectAgentCompliance(copilotAppAdapter, complianceContext());
    assert.equal(drifted?.state, "drifted");
    assert.equal(drifted?.stalePicker, true);
    assert.deepEqual(drifted?.prunedPickerModels, ["retired/model"]);
    assert.equal(drifted?.primaryModel, null);
    assert.equal(drifted?.primaryAllowed, false);
    assert.deepEqual(drifted?.blockedSlots, []);

    const foreignBefore = foreignPickerSnapshot();
    const providerBefore = rows(`SELECT * FROM model_providers WHERE id = '${providerId}'`);
    const addedBefore = readFileSync(addedStatePath());
    assert.deepEqual(await copilotAppAdapter.refreshModels({ catalog: CATALOG }), []);

    const expectedIds = CATALOG.map((model) => model.id).sort();
    assert.deepEqual(
      rows(
        `SELECT model_id FROM provider_models WHERE provider_id = '${providerId}' ORDER BY model_id`,
      ).map((row) => row.model_id),
      expectedIds,
    );
    assert.deepEqual(foreignPickerSnapshot(), foreignBefore);
    assert.deepEqual(
      rows(`SELECT * FROM model_providers WHERE id = '${providerId}'`),
      providerBefore,
    );
    assert.equal(readFileSync(addedStatePath()).equals(addedBefore), true);
    assert.deepEqual(await copilotAppAdapter.probe(), { active: true, model: null });
    assert.deepEqual(await copilotAppAdapter.inspectPicker(CATALOG), {
      disallowedModels: [],
      stale: false,
    });
    assert.equal(
      (await inspectAgentCompliance(copilotAppAdapter, complianceContext()))?.state,
      "verified",
    );

    const stableBytes = readFileSync(dbPath());
    const stableRows = rows("SELECT * FROM provider_models ORDER BY id");
    assert.deepEqual(await copilotAppAdapter.refreshModels(), []);
    assert.deepEqual(await copilotAppAdapter.refreshModels({}), []);
    assert.deepEqual(await copilotAppAdapter.refreshModels({ catalog: CATALOG }), []);
    assert.equal(readFileSync(dbPath()).equals(stableBytes), true, "no-op refresh rewrote data.db");
    assert.deepEqual(rows("SELECT * FROM provider_models ORDER BY id"), stableRows);
  });

  test("Copilot app picker refresh leaves unowned or malformed state untouched", async () => {
    const reset = () => {
      rmSync(process.env.COPILOT_HOME, { recursive: true, force: true });
      rmSync(join(process.env.AIAND_CONFIG_DIR, "snapshots", "copilot-app"), {
        recursive: true,
        force: true,
      });
      mkdirSync(process.env.COPILOT_HOME, { recursive: true });
    };
    const enableOwned = async () => {
      createAppDb();
      await copilotAppAdapter.enable(enableInput());
    };
    const scenarios = [
      {
        name: "missing database",
        note: false,
        setup: async () => {},
      },
      {
        name: "only foreign providers",
        note: false,
        setup: async () => {
          createAppDb();
          seedForeignProvider();
          seedUserCreatedPrefixProvider();
        },
      },
      {
        name: "ambiguous unclaimed providers",
        note: false,
        setup: async () => {
          createAppDb();
          const db = new DatabaseSync(dbPath());
          db.exec(`
            INSERT INTO model_providers (id, name, type, settings_json) VALUES ('aiand-one', 'ai&', 'openai', '{"authKind":"none","wireApi":"completions","baseUrl":"https://api.one.example/v1"}');
            INSERT INTO model_providers (id, name, type, settings_json) VALUES ('aiand-two', 'ai&', 'openai', '{"authKind":"none","wireApi":"completions","baseUrl":"https://api.two.example/v1"}');
          `);
          db.close();
        },
      },
      {
        name: "disappeared recorded provider id",
        note: false,
        setup: async () => {
          await enableOwned();
          const db = new DatabaseSync(dbPath());
          db.prepare("DELETE FROM provider_models WHERE provider_id = ?").run(ownedProviderId());
          db.prepare("DELETE FROM model_providers WHERE id = ?").run(ownedProviderId());
          db.close();
        },
      },
      {
        name: "corrupt owned provider settings",
        note: true,
        setup: async () => {
          await enableOwned();
          const db = new DatabaseSync(dbPath());
          db.prepare("UPDATE model_providers SET settings_json = '{not json' WHERE id = ?").run(
            ownedProviderId(),
          );
          db.close();
        },
      },
      {
        name: "malformed owned model fields",
        note: true,
        setup: async () => {
          await enableOwned();
          const db = new DatabaseSync(dbPath());
          db.prepare(
            "UPDATE provider_models SET model_id = '' WHERE provider_id = ? AND model_id = ?",
          ).run(ownedProviderId(), "zai-org/glm-5.3");
          db.close();
        },
      },
      {
        name: "invalid owned database",
        note: true,
        setup: async () => {
          await enableOwned();
          writeFileSync(dbPath(), "not a sqlite database");
        },
      },
      {
        name: "unreadable owned model schema",
        note: true,
        setup: async () => {
          await enableOwned();
          const db = new DatabaseSync(dbPath());
          db.exec("DROP TABLE provider_models");
          db.close();
        },
      },
      {
        name: "unreadable owned provider schema",
        note: true,
        setup: async () => {
          await enableOwned();
          const db = new DatabaseSync(dbPath());
          db.exec("DROP TABLE model_providers");
          db.close();
        },
      },
    ];

    for (const scenario of scenarios) {
      reset();
      await scenario.setup();
      const existed = existsSync(dbPath());
      const before = existed ? readFileSync(dbPath()) : null;
      const stateExisted = existsSync(addedStatePath());
      const stateBefore = stateExisted ? readFileSync(addedStatePath()) : null;
      assert.equal(await copilotAppAdapter.inspectPicker(CATALOG), undefined, scenario.name);
      const notes = await copilotAppAdapter.refreshModels({ catalog: CATALOG });
      if (scenario.note) {
        assert.ok(notes.length > 0 && notes.every((note) => note.trim()), scenario.name);
      } else {
        assert.deepEqual(notes, [], scenario.name);
      }
      assert.equal(existsSync(dbPath()), existed, `${scenario.name}: database existence changed`);
      if (before) {
        assert.equal(
          readFileSync(dbPath()).equals(before),
          true,
          `${scenario.name}: database bytes changed`,
        );
      }
      assert.equal(
        existsSync(addedStatePath()),
        stateExisted,
        `${scenario.name}: AddedState existence changed`,
      );
      if (stateBefore) {
        assert.equal(readFileSync(addedStatePath()).equals(stateBefore), true, scenario.name);
      }
    }
  });

  test("Copilot app picker refresh respects the running-app guard", async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const providerId = ownedProviderId();
    const db = new DatabaseSync(dbPath());
    db.prepare(
      "INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name) VALUES (?, ?, ?, ?, ?)",
    ).run("pm-retired", providerId, "retired/model", "retired/model", "Retired model");
    db.close();

    const stubBin = join(process.env.AIAND_HOME, "picker-stub-bin");
    plantStub(stubBin, "pgrep", `printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"\nexit 0`);
    plantStub(stubBin, "tasklist", `printf '%s\\n' "github.exe"\nexit 0`);
    const runningEnv = {
      PATH: [stubBin, process.env.PATH].join(delimiter),
      SystemRoot: runningAppSystemRoot(),
    };
    const staleBytes = readFileSync(dbPath());
    await withEnv(runningEnv, async () => {
      const notes = await copilotAppAdapter.refreshModels({ catalog: CATALOG });
      assert.ok(
        notes.some((note) => /quit/i.test(note)),
        notes.join("\n"),
      );
    });
    assert.equal(readFileSync(dbPath()).equals(staleBytes), true);

    assert.deepEqual(await copilotAppAdapter.refreshModels({ catalog: CATALOG }), []);
    const cleanBytes = readFileSync(dbPath());
    await withEnv(runningEnv, async () => {
      assert.deepEqual(await copilotAppAdapter.refreshModels({ catalog: CATALOG }), []);
    });
    assert.equal(readFileSync(dbPath()).equals(cleanBytes), true);

    await copilotAppAdapter.disable();
    const unownedBytes = readFileSync(dbPath());
    await withEnv(runningEnv, async () => {
      assert.deepEqual(await copilotAppAdapter.refreshModels({ catalog: CATALOG }), []);
    });
    assert.equal(readFileSync(dbPath()).equals(unownedBytes), true);
  });
});

describe("copilot-app db hygiene", () => {
  test("enable/disable on an unreadable db fail as CliError, never a stack", {
    skip: process.platform === "win32" && "chmod 000 does not make a file unreadable on Windows",
  }, async () => {
    createAppDb();
    chmodSync(dbPath(), 0o000);
    try {
      await assert.rejects(copilotAppAdapter.enable(enableInput()), (error) =>
        error.message.includes("Could not open the Copilot app's provider database"),
      );
      await assert.rejects(copilotAppAdapter.disable(), (error) =>
        error.message.includes("Could not open the Copilot app's provider database"),
      );
    } finally {
      chmodSync(dbPath(), 0o644);
    }
  });

  test("off leaves the session key unrecoverable in the db file", async () => {
    createAppDb();
    seedForeignProvider();
    const input = enableInput();
    await copilotAppAdapter.enable(input);
    assert.equal(readFileSync(dbPath()).includes(input.apiKey), true, "key baked while on");
    await copilotAppAdapter.disable();
    // A DELETE alone leaves the old settings_json bytes readable in freed
    // pages; off must rewrite the file so the key is gone from the bytes.
    assert.equal(readFileSync(dbPath()).includes(input.apiKey), false);
  });

  test("refreshKey leaves the previous session key unrecoverable in the db file", async () => {
    createAppDb();
    seedForeignProvider();
    const previousKey = "sk-test-old-copilot-session";
    const input = enableInput({ apiKey: previousKey });
    await copilotAppAdapter.enable(input);
    assert.equal(readFileSync(dbPath()).includes(previousKey), true, "key baked while on");
    // Keep a copy in a freed page regardless of how the subsequent UPDATE
    // lays out its replacement cell. Without VACUUM, this deleted canary makes
    // the residual bearer deterministic rather than dependent on page packing.
    const db = new DatabaseSync(dbPath());
    db.prepare(
      "INSERT INTO model_providers (id, name, type, settings_json) VALUES ('vacuum-canary', 'Canary', 'openai', ?)",
    ).run(ourProviders()[0].settings_json);
    db.exec("DELETE FROM model_providers WHERE id = 'vacuum-canary'");
    db.close();
    const foreignBefore = {
      providers: rows("SELECT * FROM model_providers WHERE id = 'user-1'"),
      models: rows("SELECT * FROM provider_models WHERE provider_id = 'user-1'"),
    };

    assert.equal(await copilotAppAdapter.refreshKey({ apiKey: "sk-refreshed", previousKey }), true);

    const providers = ourProviders();
    assert.equal(providers.length, 1);
    const settings = JSON.parse(providers[0].settings_json);
    assert.deepEqual(JSON.parse(settings.headersJson), {
      Authorization: "Bearer sk-refreshed",
    });
    assert.equal(providers[0].settings_json.includes(input.apiKey), false);
    // An UPDATE alone leaves the old settings_json bytes readable in freed
    // pages; refresh must rewrite the file so the replaced key is gone.
    assert.equal(readFileSync(dbPath()).includes(input.apiKey), false);
    assert.deepEqual(
      {
        providers: rows("SELECT * FROM model_providers WHERE id = 'user-1'"),
        models: rows("SELECT * FROM provider_models WHERE provider_id = 'user-1'"),
      },
      foreignBefore,
      "the foreign provider and its model rows survive the refresh and vacuum",
    );
  });

  test("enable() and refreshKey() re-tighten data.db to 0600 on POSIX", {
    skip: process.platform === "win32" && "POSIX mode bits do not apply on Windows",
  }, async () => {
    createAppDb();
    chmodSync(dbPath(), 0o644);
    assertMode(dbPath(), 0o644);
    await copilotAppAdapter.enable(enableInput());
    assertMode(dbPath(), 0o600, "enable() makes the database owner-only");

    chmodSync(dbPath(), 0o644);
    assertMode(dbPath(), 0o644);
    assert.equal(
      await copilotAppAdapter.refreshKey({ apiKey: "sk-refreshed", previousKey: "sk-enable-1" }),
      true,
    );
    assertMode(dbPath(), 0o600, "refreshKey() re-tightens the database");
    await hardenCopilotDbPermissions(dbPath());
    assertMode(dbPath(), 0o600, "permission hardening is idempotent");
  });

  test("enable() and refreshKey() restrict data.db to its owner on Windows", async () => {
    createAppDb();
    const sid = "S-1-5-21-111-222-333-1001";
    const systemRoot = join(process.env.AIAND_HOME, "copilot-owner-sysroot");
    const log = join(systemRoot, "calls.jsonl");
    const thirdParty = join(process.env.AIAND_HOME, "third-party");
    mkdirSync(thirdParty, { recursive: true });
    plantWindowsTools(systemRoot, {
      "System32/whoami.exe": String.raw`
import { appendFileSync } from "node:fs";
appendFileSync(process.env.AIAND_TEST_TOOL_LOG, JSON.stringify({ tool: "whoami", argv: process.argv.slice(2) }) + "\n");
process.stdout.write('"host\\me","${sid}"\r\n');
`,
      "System32/icacls.exe": String.raw`
import { appendFileSync } from "node:fs";
const [path, ...rest] = process.argv.slice(2);
appendFileSync(process.env.AIAND_TEST_TOOL_LOG, JSON.stringify({ tool: "icacls", argv: process.argv.slice(2) }) + "\n");
if (rest.length === 0) {
  process.stdout.write(path + ' host\\me:(F)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n');
}
`,
      "System32/tasklist.exe": "",
    });
    const calls = () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    const assertOwnerOnlyDbCalls = (flow) => {
      const seen = calls();
      const grants = seen.filter(
        (call) =>
          call.tool === "icacls" && call.argv[0] === dbPath() && call.argv.includes("/grant:r"),
      );
      assert.ok(grants.length > 0, `${flow} did not restrict data.db: ${JSON.stringify(seen)}`);
      for (const grant of grants) {
        assert.deepEqual(grant.argv, [dbPath(), "/inheritance:r", "/grant:r", `*${sid}:F`]);
      }
      for (const forbidden of [process.env.COPILOT_HOME, thirdParty]) {
        assert.equal(
          seen.some((call) => call.tool === "icacls" && call.argv[0] === forbidden),
          false,
          `${flow} must not apply an ACL to ${forbidden}`,
        );
      }
    };

    await withEnv({ SystemRoot: systemRoot, AIAND_TEST_TOOL_LOG: log }, () =>
      asWin32(async () => {
        resetOwnerRestriction();
        writeFileSync(log, "");
        await copilotAppAdapter.enable(enableInput());
        assertOwnerOnlyDbCalls("enable()");

        writeFileSync(log, "");
        assert.equal(
          await copilotAppAdapter.refreshKey({
            apiKey: "sk-refreshed",
            previousKey: "sk-enable-1",
          }),
          true,
        );
        assertOwnerOnlyDbCalls("refreshKey()");
      }),
    );
  });
});
