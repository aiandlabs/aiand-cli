// Copilot desktop app adapter: the app's SQLite provider store
// (data.db model_providers / provider_models), plus the quit-guard process
// matcher. The schema is undocumented and reverse-engineered upstream, so
// every assertion here pins the exact columns ai& writes.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { beforeEach, describe } from "node:test";
import {
  assertMode,
  asWin32,
  enableInput as baseEnableInput,
  CLOSED_URL,
  catalogModel,
  cliEnv,
  plantStub,
  plantWindowsTools,
  runCli,
  seedCatalogCache,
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

const {
  copilotAppAdapter,
  copilotDataDbPath,
  copilotAppProcessSpec,
  copilotAppProcessMatches,
  finishPendingAppKey,
} = await import("../dist/agents/copilot-app/adapter.js");
const { refreshAppKey } = await import("../dist/agents/copilot-app/pending-key.js");
const { saveCredential } = await import("../dist/config.js");
const { resetOwnerRestriction } = await import("../dist/fsutil.js");
const {
  cleanPickerText,
  copilotAppModels,
  copilotModelInsert,
  execCopilotSql,
  hardenCopilotDbPermissions,
  isCopilotProviderId,
  newCopilotProviderId,
  queryCopilotSql,
  readCopilotAppModels,
  replaceCopilotAppModels,
  sqlString,
  withSqliteWarningSuppressed,
} = await import("../dist/agents/copilot-app/sqlite.js");
const { buildComplianceContext, inspectAgentCompliance } = await import(
  "../dist/agents/compliance.js"
);
const { KeyRefreshDeferredError } = await import("../dist/agents/types.js");

const dbPath = () => join(process.env.COPILOT_HOME, "data.db");
// Windows asks `tasklist.exe` and `reg.exe` under SystemRoot, not PATH stubs:
// a fake root whose tasklist lists the app and whose reg reports no managed policy.
const runningAppSystemRoot = () =>
  plantWindowsTools(join(process.env.AIAND_HOME, "sysroot"), {
    "System32/tasklist.exe": 'process.stdout.write("github.exe\\r\\n");',
    "System32/reg.exe": "process.exit(1);",
  });

function withRunningApp(stubBin, fn) {
  return withEnv(
    {
      PATH: [stubBin, process.env.PATH].join(delimiter),
      SystemRoot: runningAppSystemRoot(),
    },
    fn,
  );
}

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

  test("enable(): an app without app_state says to pick the model; native says nothing of it", async () => {
    createAppDb();
    const pinned = await copilotAppAdapter.enable(enableInput({ pinModel: true }));
    assert.ok(
      pinned.warnings.some((w) =>
        /start on Copilot Fusion.*pick zai-org\/glm-5\.3 under ai& in its model menu/.test(w),
      ),
      pinned.warnings.join("\n"),
    );
    assert.equal(pinned.warnings.length, 2, "the Copilot access reminder always rides along");
    const native = await copilotAppAdapter.enable(enableInput({ model: "native" }));
    assert.equal(native.warnings.length, 1);
    assert.match(native.warnings[0], /needs Copilot access.*Copilot Free is enough/);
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
          error.message.includes("The GitHub Copilot app is open, so it keeps your old ai& key"),
        ),
      );
    } finally {
      process.env.PATH = originalPath;
    }
    assert.equal(readFileSync(dbPath()).equals(before), true);
  });

  test("a rotation the open app blocked is finished on the next run, never lost", async () => {
    createAppDb();
    seedForeignProvider();
    await copilotAppAdapter.enable(enableInput()); // the app holds sk-enable-1
    const stubBin = join(process.env.AIAND_HOME, "stub-bin-open");
    plantStub(stubBin, "pgrep", `printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"\nexit 0`);
    plantStub(stubBin, "tasklist", `printf '%s\\n' "github.exe"\nexit 0`);
    const bearer = () =>
      JSON.parse(JSON.parse(ourProviders()[0].settings_json).headersJson).Authorization;
    process.env.AIAND_KEY_STORAGE = "plaintext";
    try {
      await withRunningApp(stubBin, async () => {
        // Rotation 1 (sk-enable-1 -> sk-r1) hits the open app.
        await assert.rejects(
          copilotAppAdapter.refreshKey({
            apiKey: "sk-r1",
            previousKey: "sk-enable-1",
            profile: "default",
          }),
          /the next aiand command you run updates the key/,
        );
        const record = readFileSync(
          join(process.env.AIAND_CONFIG_DIR, "snapshots", "copilot-app", "added.json"),
          "utf8",
        );
        assert.doesNotMatch(
          record,
          /sk-enable-1|sk-r1/,
          "the record keeps a fingerprint, never a key",
        );
        // Still open: the next run leaves it pending and says nothing.
        assert.equal(await finishPendingAppKey(), undefined);
        assert.equal(bearer(), "Bearer sk-enable-1");
      });

      // A rotation for another profile must not steal the pending swap or overwrite its profile.
      assert.equal(
        await copilotAppAdapter.refreshKey({
          apiKey: "sk-other-profile",
          previousKey: "sk-other-prev",
          profile: "other",
        }),
        false,
      );
      assert.equal(bearer(), "Bearer sk-enable-1");

      // Rotation 2 (sk-r1 -> sk-r2) while closed: its previousKey is sk-r1,
      // but the stale sk-enable-1 is matched by the pending fingerprint.
      assert.equal(
        await copilotAppAdapter.refreshKey({
          apiKey: "sk-r2",
          previousKey: "sk-r1",
          profile: "default",
        }),
        true,
      );
      assert.equal(bearer(), "Bearer sk-r2");
      assert.equal(await finishPendingAppKey(), undefined, "nothing pending any more");

      // Blocked again; then a mismatched bound origin drops instead of writing cross-origin.
      await withRunningApp(stubBin, () =>
        assert.rejects(
          copilotAppAdapter.refreshKey({
            apiKey: "sk-r3",
            previousKey: "sk-r2",
            profile: "default",
          }),
        ),
      );
      await saveCredential("default", {
        access_token: "sk-wrong-origin",
        bound_to: { auth_url: "https://other.example", api_url: "https://other.example" },
      });
      assert.equal(await finishPendingAppKey(), undefined);
      assert.equal(bearer(), "Bearer sk-r2");

      // Blocked again; then the app quits and the next command finishes it
      // from the profile's current key.
      await withRunningApp(stubBin, () =>
        assert.rejects(
          copilotAppAdapter.refreshKey({
            apiKey: "sk-r3",
            previousKey: "sk-r2",
            profile: "default",
          }),
        ),
      );
      await saveCredential("default", {
        access_token: "sk-r3",
        bound_to: { auth_url: "https://api.aiand.com", api_url: "https://api.aiand.com" },
      });
      assert.match(await finishPendingAppKey(), /Updated the GitHub Copilot app's ai& key/);
      assert.equal(bearer(), "Bearer sk-r3");
      assert.equal(await finishPendingAppKey(), undefined);
    } finally {
      delete process.env.AIAND_KEY_STORAGE;
    }
  });

  test("any aiand command finishes a pending rotation once the app is closed", async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const stubBin = join(process.env.AIAND_HOME, "stub-bin-open3");
    plantStub(stubBin, "pgrep", `printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"\nexit 0`);
    plantStub(stubBin, "tasklist", `printf '%s\\n' "github.exe"\nexit 0`);
    await withRunningApp(stubBin, () =>
      assert.rejects(
        copilotAppAdapter.refreshKey({ apiKey: "sk-cli-current", profile: "default" }),
      ),
    );
    process.env.AIAND_KEY_STORAGE = "plaintext";
    try {
      await saveCredential("default", { access_token: "sk-cli-current" });
    } finally {
      delete process.env.AIAND_KEY_STORAGE;
    }
    // The test harness's pgrep stub says the app is closed.
    const result = await runCli(["config", "path"], {
      env: cliEnv({ AIAND_API_KEY: undefined, AIAND_KEY_STORAGE: "plaintext" }),
    });
    assert.match(result.stderr, /\[copilot-app\] Updated the GitHub Copilot app's ai& key/);
    assert.equal(
      JSON.parse(JSON.parse(ourProviders()[0].settings_json).headersJson).Authorization,
      "Bearer sk-cli-current",
    );
  });

  test("a pending rotation is dropped when the row changed since", async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const stubBin = join(process.env.AIAND_HOME, "stub-bin-open2");
    plantStub(stubBin, "pgrep", `printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"\nexit 0`);
    plantStub(stubBin, "tasklist", `printf '%s\\n' "github.exe"\nexit 0`);
    await withRunningApp(stubBin, () =>
      assert.rejects(copilotAppAdapter.refreshKey({ apiKey: "sk-r1", profile: "default" })),
    );
    // `on` with the current key rewrites the row and the record.
    await copilotAppAdapter.enable(enableInput({ apiKey: "sk-on-again" }));
    assert.equal(await finishPendingAppKey(), undefined);
    assert.doesNotMatch(
      readFileSync(
        join(process.env.AIAND_CONFIG_DIR, "snapshots", "copilot-app", "added.json"),
        "utf8",
      ),
      /pendingKey/,
    );
  });

  test("pending rotation never bypasses previousKey when profile is missing or key does not chain", async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const stubBin = join(process.env.AIAND_HOME, "stub-bin-chain");
    plantStub(stubBin, "pgrep", `printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"\nexit 0`);
    plantStub(stubBin, "tasklist", `printf '%s\\n' "github.exe"\nexit 0`);
    const addedPath = join(process.env.AIAND_CONFIG_DIR, "snapshots", "copilot-app", "added.json");
    const bearer = () =>
      JSON.parse(JSON.parse(ourProviders()[0].settings_json).headersJson).Authorization;
    try {
      await withRunningApp(stubBin, () =>
        assert.rejects(
          copilotAppAdapter.refreshKey({
            apiKey: "sk-r1",
            previousKey: "sk-enable-1",
            profile: "default",
          }),
        ),
      );

      // Missing input.profile must not match a profiled pending rotation.
      assert.equal(
        await copilotAppAdapter.refreshKey({ apiKey: "sk-hijack", previousKey: "sk-other" }),
        false,
      );
      // Same profile, but previousKey does not match the deferred replacement key.
      assert.equal(
        await copilotAppAdapter.refreshKey({
          apiKey: "sk-hijack",
          previousKey: "sk-unrelated",
          profile: "default",
        }),
        false,
      );
      assert.equal(bearer(), "Bearer sk-enable-1");

      // Tampered/profile-less pendingKey must neither bypass previousKey nor fall back to AIAND_PROFILE.
      const saved = JSON.parse(readFileSync(addedPath, "utf8"));
      delete saved.pendingKey.profile;
      writeFileSync(addedPath, `${JSON.stringify(saved, null, 2)}\n`);
      assert.equal(
        await copilotAppAdapter.refreshKey({
          apiKey: "sk-hijack",
          previousKey: "sk-other",
          profile: "other",
        }),
        false,
      );
      process.env.AIAND_KEY_STORAGE = "plaintext";
      await saveCredential("other", {
        access_token: "sk-other-current",
        bound_to: { auth_url: "https://api.aiand.com", api_url: "https://api.aiand.com" },
      });
      await withEnv({ AIAND_PROFILE: "other" }, async () => {
        assert.equal(await finishPendingAppKey(), undefined);
      });
      assert.equal(bearer(), "Bearer sk-enable-1");
      assert.doesNotMatch(readFileSync(addedPath, "utf8"), /pendingKey/);
    } finally {
      delete process.env.AIAND_KEY_STORAGE;
    }
  });

  test("finishPendingAppKey() enforces managed policy before writing data.db", async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const stubBin = join(process.env.AIAND_HOME, "stub-bin-policy");
    plantStub(stubBin, "pgrep", `printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"\nexit 0`);
    plantStub(stubBin, "tasklist", `printf '%s\\n' "github.exe"\nexit 0`);
    const bearer = () =>
      JSON.parse(JSON.parse(ourProviders()[0].settings_json).headersJson).Authorization;
    process.env.AIAND_KEY_STORAGE = "plaintext";
    try {
      await withRunningApp(stubBin, () =>
        assert.rejects(
          copilotAppAdapter.refreshKey({
            apiKey: "sk-r1",
            previousKey: "sk-enable-1",
            profile: "default",
          }),
        ),
      );
      await saveCredential("default", {
        access_token: "sk-r1",
        bound_to: { auth_url: "https://api.aiand.com", api_url: "https://api.aiand.com" },
      });

      const blockedPolicies = [
        async () => ({ settings: { allowedAgents: ["opencode"] }, sources: {} }),
        async () => ({ settings: { allowedModels: ["zai-org/glm-5.3"] }, sources: {} }),
        async () => ({ settings: { baseUrl: "https://managed.example" }, sources: {} }),
        async () => {
          throw new Error("corrupt managed policy");
        },
      ];
      for (const readPolicy of blockedPolicies) {
        assert.equal(await finishPendingAppKey({ readPolicy }), undefined);
        assert.equal(bearer(), "Bearer sk-enable-1");
      }

      assert.match(
        await finishPendingAppKey({ readPolicy: async () => ({ settings: {}, sources: {} }) }),
        /Updated the GitHub Copilot app's ai& key/,
      );
      assert.equal(bearer(), "Bearer sk-r1");
    } finally {
      delete process.env.AIAND_KEY_STORAGE;
    }
  });

  test("finishPendingAppKey() refuses symlinked db, git work trees, and unbound credentials", async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const stubBin = join(process.env.AIAND_HOME, "stub-bin-safe");
    plantStub(stubBin, "pgrep", `printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"\nexit 0`);
    plantStub(stubBin, "tasklist", `printf '%s\\n' "github.exe"\nexit 0`);
    const bearer = () =>
      JSON.parse(JSON.parse(ourProviders()[0].settings_json).headersJson).Authorization;
    process.env.AIAND_KEY_STORAGE = "plaintext";
    try {
      await withRunningApp(stubBin, () =>
        assert.rejects(
          copilotAppAdapter.refreshKey({
            apiKey: "sk-r1",
            previousKey: "sk-enable-1",
            profile: "default",
          }),
        ),
      );
      await saveCredential("default", {
        access_token: "sk-r1",
        bound_to: { auth_url: "https://api.aiand.com", api_url: "https://api.aiand.com" },
      });

      // Git work tree: refused without mutating data.db.
      const gitMarker = join(process.env.COPILOT_HOME, ".git");
      mkdirSync(gitMarker, { recursive: true });
      assert.equal(await finishPendingAppKey(), undefined);
      assert.equal(bearer(), "Bearer sk-enable-1");
      rmSync(gitMarker, { recursive: true, force: true });

      // Symlinked data.db and WAL sidecar: refused without following or mutating target.
      if (process.platform !== "win32") {
        const realTarget = join(process.env.AIAND_HOME, "real-data.db");
        writeFileSync(realTarget, readFileSync(dbPath()));
        rmSync(dbPath());
        symlinkSync(realTarget, dbPath());
        assert.equal(await finishPendingAppKey(), undefined);
        rmSync(dbPath());
        writeFileSync(dbPath(), readFileSync(realTarget));
        rmSync(realTarget, { force: true });
        assert.equal(bearer(), "Bearer sk-enable-1");

        const walTarget = join(process.env.AIAND_HOME, "wal-target.txt");
        writeFileSync(walTarget, "untouched");
        symlinkSync(walTarget, `${dbPath()}-wal`);
        assert.equal(await finishPendingAppKey(), undefined);
        assert.equal(readFileSync(walTarget, "utf8"), "untouched");
        rmSync(`${dbPath()}-wal`, { force: true });
        rmSync(walTarget, { force: true });
        assert.equal(bearer(), "Bearer sk-enable-1");
      }

      // Unbound credential (no bound_to): refused and pending note cleared.
      const credsPath = join(process.env.AIAND_CONFIG_DIR, "credentials.json");
      const creds = JSON.parse(readFileSync(credsPath, "utf8"));
      delete creds.default.bound_to;
      writeFileSync(credsPath, `${JSON.stringify(creds, null, 2)}\n`);
      assert.equal(await finishPendingAppKey(), undefined);
      assert.equal(bearer(), "Bearer sk-enable-1");
    } finally {
      delete process.env.AIAND_KEY_STORAGE;
    }
  });

  test("refreshKey() while open refuses unsafe db paths, missing profile deferral, non-routable origins, and missing dbPath pins", async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const stubBin = join(process.env.AIAND_HOME, "stub-bin-defer-guards");
    plantStub(stubBin, "pgrep", `printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"\nexit 0`);
    plantStub(stubBin, "tasklist", `printf '%s\\n' "github.exe"\nexit 0`);
    const addedPath = join(process.env.AIAND_CONFIG_DIR, "snapshots", "copilot-app", "added.json");
    const bearer = () =>
      JSON.parse(JSON.parse(ourProviders()[0].settings_json).headersJson).Authorization;
    process.env.AIAND_KEY_STORAGE = "plaintext";
    try {
      await withRunningApp(stubBin, async () => {
        // Missing profile while open must not claim a deferred auto-update or record pendingKey.
        await assert.rejects(
          copilotAppAdapter.refreshKey({ apiKey: "sk-no-profile" }),
          (error) =>
            !(error instanceof KeyRefreshDeferredError) &&
            error.message.includes("The GitHub Copilot app is open") &&
            !error.message.includes("the next aiand command you run updates the key"),
        );
        assert.doesNotMatch(readFileSync(addedPath, "utf8"), /pendingKey/);

        // Invalid key shape is refused before recording or writing.
        assert.equal(
          await copilotAppAdapter.refreshKey({ apiKey: "sk-bad\r\nheader", profile: "default" }),
          false,
        );
        assert.doesNotMatch(readFileSync(addedPath, "utf8"), /pendingKey/);

        // Git work tree while open must fail closed without recording pendingKey.
        const gitMarker = join(process.env.COPILOT_HOME, ".git");
        mkdirSync(gitMarker, { recursive: true });
        await assert.rejects(
          copilotAppAdapter.refreshKey({
            apiKey: "sk-r1",
            previousKey: "sk-enable-1",
            profile: "default",
          }),
          /inside a git work tree/,
        );
        assert.doesNotMatch(readFileSync(addedPath, "utf8"), /pendingKey/);
        rmSync(gitMarker, { recursive: true, force: true });

        // Symlinked/hardlinked data.db and symlinked WAL sidecar while open must fail closed without recording pendingKey.
        if (process.platform !== "win32") {
          const realTarget = join(process.env.AIAND_HOME, "symlink-open-data.db");
          writeFileSync(realTarget, readFileSync(dbPath()));
          rmSync(dbPath());
          symlinkSync(realTarget, dbPath());
          await assert.rejects(
            copilotAppAdapter.refreshKey({
              apiKey: "sk-r1",
              previousKey: "sk-enable-1",
              profile: "default",
            }),
            /not a regular file/,
          );
          assert.doesNotMatch(readFileSync(addedPath, "utf8"), /pendingKey/);
          rmSync(dbPath());
          writeFileSync(dbPath(), readFileSync(realTarget));
          rmSync(realTarget, { force: true });

          const hardlink = join(process.env.AIAND_HOME, "hardlink-open-data.db");
          linkSync(dbPath(), hardlink);
          await assert.rejects(
            copilotAppAdapter.refreshKey({
              apiKey: "sk-r1",
              previousKey: "sk-enable-1",
              profile: "default",
            }),
            /not a regular file/,
          );
          assert.doesNotMatch(readFileSync(addedPath, "utf8"), /pendingKey/);
          rmSync(hardlink, { force: true });

          const walTarget = join(process.env.AIAND_HOME, "open-wal-target.txt");
          writeFileSync(walTarget, "untouched");
          symlinkSync(walTarget, `${dbPath()}-wal`);
          await assert.rejects(
            copilotAppAdapter.refreshKey({
              apiKey: "sk-r1",
              previousKey: "sk-enable-1",
              profile: "default",
            }),
            /sidecar is not a regular file/,
          );
          assert.doesNotMatch(readFileSync(addedPath, "utf8"), /pendingKey/);
          rmSync(`${dbPath()}-wal`, { force: true });
          rmSync(walTarget, { force: true });
        }

        // Record a valid pending rotation, then verify stripping dbPath drops it instead of bypassing pin.
        await assert.rejects(
          copilotAppAdapter.refreshKey({
            apiKey: "sk-r1",
            previousKey: "sk-enable-1",
            profile: "default",
          }),
          (error) => error instanceof KeyRefreshDeferredError,
        );
      });
      await saveCredential("default", {
        access_token: "sk-r1",
        bound_to: { auth_url: "https://api.aiand.com", api_url: "https://api.aiand.com" },
      });

      const tampered = JSON.parse(readFileSync(addedPath, "utf8"));
      assert.equal(typeof tampered.pendingKey.dbPath, "string");
      delete tampered.pendingKey.dbPath;
      writeFileSync(addedPath, `${JSON.stringify(tampered, null, 2)}\n`);
      // Missing dbPath cannot chain previousKey or finish the swap.
      assert.equal(
        await copilotAppAdapter.refreshKey({
          apiKey: "sk-r2",
          previousKey: "sk-r1",
          profile: "default",
        }),
        false,
      );
      assert.equal(await finishPendingAppKey(), undefined);
      assert.equal(bearer(), "Bearer sk-enable-1");
      assert.doesNotMatch(readFileSync(addedPath, "utf8"), /pendingKey/);

      // Non-routable or credentialed baseUrl in data.db is refused both open and closed.
      const providerId = ourProviders()[0].id;
      for (const badUrl of [
        "http://attacker.example/v1",
        "https://user:pass@api.aiand.com/v1",
        "https://api.aiand.com/v1?leak=1",
      ]) {
        const db = new DatabaseSync(dbPath());
        const settings = JSON.parse(ourProviders()[0].settings_json);
        settings.baseUrl = badUrl;
        db.prepare("UPDATE model_providers SET settings_json = ? WHERE id = ?").run(
          JSON.stringify(settings),
          providerId,
        );
        db.close();
        await withRunningApp(stubBin, async () => {
          assert.equal(
            await copilotAppAdapter.refreshKey({
              apiKey: "sk-r-bad",
              previousKey: "sk-enable-1",
              profile: "default",
            }),
            false,
            `open app must refuse ${badUrl}`,
          );
        });
        assert.equal(
          await copilotAppAdapter.refreshKey({
            apiKey: "sk-r-bad",
            previousKey: "sk-enable-1",
            profile: "default",
          }),
          false,
          `closed app must refuse ${badUrl}`,
        );
        assert.equal(bearer(), "Bearer sk-enable-1");
      }
    } finally {
      delete process.env.AIAND_KEY_STORAGE;
    }
  });

  test("teardown and help commands never trigger finishPendingWork()", async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const stubBin = join(process.env.AIAND_HOME, "stub-bin-skip");
    plantStub(stubBin, "pgrep", `printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"\nexit 0`);
    plantStub(stubBin, "tasklist", `printf '%s\\n' "github.exe"\nexit 0`);
    const bearer = () =>
      JSON.parse(JSON.parse(ourProviders()[0].settings_json).headersJson).Authorization;
    process.env.AIAND_KEY_STORAGE = "plaintext";
    try {
      await withRunningApp(stubBin, () =>
        assert.rejects(
          copilotAppAdapter.refreshKey({
            apiKey: "sk-cli-after-skip",
            previousKey: "sk-enable-1",
            profile: "default",
          }),
        ),
      );
      await saveCredential("default", {
        access_token: "sk-cli-after-skip",
        bound_to: { auth_url: "https://api.aiand.com", api_url: "https://api.aiand.com" },
      });

      const env = cliEnv({ AIAND_API_KEY: undefined, AIAND_KEY_STORAGE: "plaintext" });
      for (const argv of [
        ["config", "--help"],
        ["copilot-app", "off", "--help"],
        ["restore", "copilot-app"],
        ["logout", "--all"],
      ]) {
        const res = await runCli(argv, { env });
        assert.doesNotMatch(res.stderr, /Updated the GitHub Copilot app's ai& key/, argv.join(" "));
        assert.equal(bearer(), "Bearer sk-enable-1", argv.join(" "));
      }

      const normal = await runCli(["config", "path"], { env });
      assert.match(normal.stderr, /\[copilot-app\] Updated the GitHub Copilot app's ai& key/);
      assert.equal(bearer(), "Bearer sk-cli-after-skip");
    } finally {
      delete process.env.AIAND_KEY_STORAGE;
    }
  });

  // #63
  test("finishPendingAppKey() pins nextHash and providerId, and refreshAppKey() enforces managed policy", async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const stubBin = join(process.env.AIAND_HOME, "stub-bin-pin-policy");
    plantStub(stubBin, "pgrep", `printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"\nexit 0`);
    plantStub(stubBin, "tasklist", `printf '%s\\n' "github.exe"\nexit 0`);
    const addedPath = join(process.env.AIAND_CONFIG_DIR, "snapshots", "copilot-app", "added.json");
    const bearer = () =>
      JSON.parse(JSON.parse(ourProviders()[0].settings_json).headersJson).Authorization;
    process.env.AIAND_KEY_STORAGE = "plaintext";
    try {
      // Managed policy denials fail closed in refreshAppKey() both open and closed.
      const providerRow = () => {
        const row = ourProviders()[0];
        const settings = JSON.parse(row.settings_json);
        const headers = JSON.parse(settings.headersJson);
        return {
          id: row.id,
          name: row.name,
          settings,
          apiKey: headers.Authorization.replace(/^Bearer\s+/i, ""),
        };
      };
      const denyPolicies = [
        async () => ({ settings: { allowedAgents: ["opencode"] }, sources: {} }),
        async () => ({ settings: { baseUrl: "https://managed.example" }, sources: {} }),
        async () => {
          throw new Error("corrupt managed policy");
        },
      ];
      for (const readPolicy of denyPolicies) {
        assert.equal(
          await refreshAppKey(
            { apiKey: "sk-denied", previousKey: "sk-enable-1", profile: "default" },
            {
              dbPath,
              findProvider: async () => providerRow(),
              isRunning: () => true,
              readPolicy,
            },
          ),
          false,
        );
        assert.doesNotMatch(readFileSync(addedPath, "utf8"), /pendingKey/);
      }
      // Managed allowedModels blocks local post-command finish, so open-app refresh must not defer.
      await assert.rejects(
        refreshAppKey(
          { apiKey: "sk-models-blocked", previousKey: "sk-enable-1", profile: "default" },
          {
            dbPath,
            findProvider: async () => providerRow(),
            isRunning: () => true,
            readPolicy: async () => ({
              settings: { allowedModels: ["zai-org/glm-5.3"] },
              sources: {},
            }),
          },
        ),
        (error) =>
          !(error instanceof KeyRefreshDeferredError) &&
          error.message.includes("Quit the app and run `aiand copilot-app on`"),
      );
      assert.doesNotMatch(readFileSync(addedPath, "utf8"), /pendingKey/);

      // Defer sk-r1 while open, then replace profile credential with an unapproved key sk-other-org:
      // finishPendingAppKey() must reject the mismatched key and drop the pending note.
      await withRunningApp(stubBin, () =>
        assert.rejects(
          copilotAppAdapter.refreshKey({
            apiKey: "sk-r1",
            previousKey: "sk-enable-1",
            profile: "default",
          }),
          (error) => error instanceof KeyRefreshDeferredError,
        ),
      );
      await saveCredential("default", {
        access_token: "sk-other-org",
        bound_to: { auth_url: "https://api.aiand.com", api_url: "https://api.aiand.com" },
      });
      assert.equal(await finishPendingAppKey(), undefined);
      assert.equal(bearer(), "Bearer sk-enable-1");
      assert.doesNotMatch(readFileSync(addedPath, "utf8"), /pendingKey/);

      // Stripping providerId or nextHash from pendingKey drops the note instead of writing.
      for (const field of ["providerId", "nextHash"]) {
        await withRunningApp(stubBin, () =>
          assert.rejects(
            copilotAppAdapter.refreshKey({
              apiKey: "sk-r2",
              previousKey: "sk-enable-1",
              profile: "default",
            }),
            (error) => error instanceof KeyRefreshDeferredError,
          ),
        );
        await saveCredential("default", {
          access_token: "sk-r2",
          bound_to: { auth_url: "https://api.aiand.com", api_url: "https://api.aiand.com" },
        });
        const tampered = JSON.parse(readFileSync(addedPath, "utf8"));
        assert.equal(typeof tampered.pendingKey[field], "string");
        delete tampered.pendingKey[field];
        writeFileSync(addedPath, `${JSON.stringify(tampered, null, 2)}\n`);
        assert.equal(await finishPendingAppKey(), undefined);
        assert.equal(bearer(), "Bearer sk-enable-1");
        assert.doesNotMatch(readFileSync(addedPath, "utf8"), /pendingKey/);
      }

      // Unclaimed row (no added.json ownership record) must not defer or create added.json while open.
      rmSync(addedPath, { force: true });
      await withRunningApp(stubBin, () =>
        assert.rejects(
          copilotAppAdapter.refreshKey({
            apiKey: "sk-unclaimed",
            previousKey: "sk-enable-1",
            profile: "default",
          }),
          (error) =>
            !(error instanceof KeyRefreshDeferredError) &&
            error.message.includes("Quit the app and run `aiand copilot-app on`"),
        ),
      );
      assert.equal(existsSync(addedPath), false);

      // Drifted provider row shape (wireApi/authKind/name edited) is refused instead of mutated.
      await copilotAppAdapter.enable(enableInput());
      const pid = ourProviders()[0].id;
      const driftedSettings = JSON.parse(ourProviders()[0].settings_json);
      driftedSettings.wireApi = "responses";
      const db = new DatabaseSync(dbPath());
      db.prepare("UPDATE model_providers SET settings_json = ? WHERE id = ?").run(
        JSON.stringify(driftedSettings),
        pid,
      );
      db.close();
      assert.equal(
        await copilotAppAdapter.refreshKey({
          apiKey: "sk-after-drift",
          previousKey: "sk-enable-1",
          profile: "default",
        }),
        false,
      );
      assert.equal(bearer(), "Bearer sk-enable-1");
    } finally {
      delete process.env.AIAND_KEY_STORAGE;
    }
  });

  // #63
  test("withSqliteWarningSuppressed drops only Node's SQLite ExperimentalWarning", async () => {
    const seen = [];
    const listener = (warning) => seen.push(`${warning.name}:${warning.message}`);
    process.on("warning", listener);
    try {
      await withSqliteWarningSuppressed(async () => {
        process.emitWarning(
          "SQLite is an experimental feature and might change at any time",
          "ExperimentalWarning",
        );
        process.emitWarning("other experimental warning", "ExperimentalWarning");
        process.emitWarning("custom warning", "CustomWarning");
      });
      await new Promise((resolve) => process.nextTick(resolve));
    } finally {
      process.removeListener("warning", listener);
    }
    assert.deepEqual(seen, [
      "ExperimentalWarning:other experimental warning",
      "CustomWarning:custom warning",
    ]);
  });

  // #63
  test("finishPendingWork() skips key export, agent sessions, failed commands, and stays quiet on --json", async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const stubBin = join(process.env.AIAND_HOME, "stub-bin-cli-guards");
    plantStub(stubBin, "pgrep", `printf '%s\\n' "/opt/GitHub Copilot/GitHub Copilot"\nexit 0`);
    plantStub(stubBin, "tasklist", `printf '%s\\n' "github.exe"\nexit 0`);
    const bearer = () =>
      JSON.parse(JSON.parse(ourProviders()[0].settings_json).headersJson).Authorization;
    process.env.AIAND_KEY_STORAGE = "plaintext";
    try {
      await withRunningApp(stubBin, () =>
        assert.rejects(
          copilotAppAdapter.refreshKey({
            apiKey: "sk-cli-guarded",
            previousKey: "sk-enable-1",
            profile: "default",
          }),
          (error) => error instanceof KeyRefreshDeferredError,
        ),
      );
      await saveCredential("default", {
        access_token: "sk-cli-guarded",
        bound_to: { auth_url: "https://api.aiand.com", api_url: "https://api.aiand.com" },
      });

      const baseEnv = cliEnv({ AIAND_API_KEY: undefined, AIAND_KEY_STORAGE: "plaintext" });
      // key export never mutates data.db or prints a copilot-app notice.
      const exported = await runCli(["key", "export"], { env: baseEnv });
      assert.equal(exported.code, 0, exported.stderr);
      assert.equal(exported.stdout.trim(), "sk-cli-guarded");
      assert.equal(exported.stderr, "");
      assert.equal(bearer(), "Bearer sk-enable-1");

      // Agent sessions never trigger finishPendingWork().
      for (const flag of [{ AIAND_AGENT_SESSION: "1" }, { CLAUDECODE: "1" }, { OPENCODE: "1" }]) {
        const res = await runCli(["config", "path"], { env: { ...baseEnv, ...flag } });
        assert.equal(res.code, 0, res.stderr);
        assert.equal(res.stderr, "");
        assert.equal(bearer(), "Bearer sk-enable-1");
      }

      // Failed commands never run finishPendingWork().
      const failed = await runCli(["config", "no-such-subcommand"], { env: baseEnv });
      assert.notEqual(failed.code, 0);
      assert.doesNotMatch(failed.stderr, /Updated the GitHub Copilot app's ai& key/);
      assert.equal(bearer(), "Bearer sk-enable-1");

      // Bundled short help flag (-qh) never triggers finishPendingWork().
      const bundledHelp = await runCli(["copilot-app", "status", "-qh"], { env: baseEnv });
      assert.equal(bundledHelp.code, 0, bundledHelp.stderr);
      assert.equal(bundledHelp.stderr, "");
      assert.equal(bearer(), "Bearer sk-enable-1");

      // --json finishes the pending swap silently without emitting a stderr banner.
      const jsonRun = await runCli(["config", "profiles", "--json"], { env: baseEnv });
      assert.equal(jsonRun.code, 0, jsonRun.stderr);
      assert.equal(jsonRun.stderr, "");
      assert.equal(bearer(), "Bearer sk-cli-guarded");
    } finally {
      delete process.env.AIAND_KEY_STORAGE;
    }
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
          error.message.includes("The GitHub Copilot app is open, so it keeps your old ai& key"),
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

  test("Copilot app inspectPicker strips escape, bidi, zero-width, and tag characters", async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const providerId = ownedProviderId();
    const hostile = "bad\x1b[31m\u202e\u200b\u061c\ufeff\u{E0000}/model";
    const db = new DatabaseSync(dbPath());
    db.prepare(
      "INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name) VALUES (?, ?, ?, ?, ?)",
    ).run("pm-hostile", providerId, hostile, hostile, "Hostile");
    db.close();

    const inspection = await copilotAppAdapter.inspectPicker(CATALOG);
    assert.equal(inspection?.stale, true);
    assert.deepEqual(inspection?.disallowedModels, ["bad/model"]);
  });

  test("disable() still removes a recorded row whose settings_json is corrupt", async () => {
    createAppDb();
    seedForeignProvider();
    await copilotAppAdapter.enable(enableInput());
    const providerId = ownedProviderId();
    const db = new DatabaseSync(dbPath());
    db.prepare("UPDATE model_providers SET settings_json = '{not json' WHERE id = ?").run(
      providerId,
    );
    db.close();

    const result = await copilotAppAdapter.disable();
    assert.equal(result.stripped, true);
    assert.equal(rows(`SELECT * FROM model_providers WHERE id = '${providerId}'`).length, 0);
    assert.equal(
      rows(`SELECT * FROM provider_models WHERE provider_id = '${providerId}'`).length,
      0,
    );
    assert.equal(rows("SELECT * FROM model_providers WHERE id = 'user-1'").length, 1);
    assert.equal(existsSync(addedStatePath()), false);
  });

  test("repurposed recorded row: picker inspection stands down, while disable() still strips it", async () => {
    createAppDb();
    seedForeignProvider();
    await copilotAppAdapter.enable(enableInput());
    const providerId = ownedProviderId();
    const db = new DatabaseSync(dbPath());
    db.prepare("UPDATE model_providers SET name = 'Custom', settings_json = ? WHERE id = ?").run(
      JSON.stringify({
        authKind: "keychain",
        wireApi: "responses",
        baseUrl: "https://api.user.example/v1",
        headersJson: JSON.stringify({ Authorization: "Bearer sk-enable-1" }),
      }),
      providerId,
    );
    db.prepare(
      "INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name) VALUES ('pm-custom', ?, 'user/model', 'user/model', 'User Model')",
    ).run(providerId);
    db.close();

    const before = readFileSync(dbPath());
    assert.equal(await copilotAppAdapter.inspectPicker(CATALOG), undefined);
    assert.deepEqual(await copilotAppAdapter.refreshModels({ catalog: CATALOG }), []);
    assert.equal(readFileSync(dbPath()).equals(before), true, "picker refresh leaves row alone");

    const off = await copilotAppAdapter.disable();
    assert.equal(off.stripped, true);
    assert.equal(rows(`SELECT * FROM model_providers WHERE id = '${providerId}'`).length, 0);
    assert.equal(readFileSync(dbPath()).includes("sk-enable-1"), false);
  });

  test("isCopilotProviderId enforces strict aiand-<uuid> format and gates picker operations", async () => {
    const valid = newCopilotProviderId();
    assert.equal(isCopilotProviderId(valid), true);
    assert.equal(isCopilotProviderId(valid.toUpperCase().replace("AIAND-", "aiand-")), true);
    for (const bad of [
      null,
      undefined,
      123,
      "",
      "aiand-",
      "aiand-custom",
      "aiand-one",
      `${valid}\0`,
      `${valid}\n.shell echo pwned`,
      `${valid}' OR 1=1 --`,
      `${valid}/model`,
      `aiand-\x1b[31m${valid.slice(6)}`,
    ]) {
      assert.equal(isCopilotProviderId(bad), false, `must reject ${JSON.stringify(bad)}`);
    }

    createAppDb();
    seedUserCreatedPrefixProvider();
    mkdirSync(join(process.env.AIAND_CONFIG_DIR, "snapshots", "copilot-app"), { recursive: true });
    for (const tampered of ["aiand-", "aiand-custom", "aiand-x'\n.shell echo pwned"]) {
      writeFileSync(addedStatePath(), JSON.stringify({ providerId: tampered }));
      const before = readFileSync(dbPath());
      assert.equal(await copilotAppAdapter.inspectPicker(CATALOG), undefined, tampered);
      assert.deepEqual(await copilotAppAdapter.refreshModels({ catalog: CATALOG }), [], tampered);
      assert.equal(readFileSync(dbPath()).equals(before), true, tampered);
    }

    await assert.rejects(
      readCopilotAppModels(dbPath(), "aiand-"),
      /Invalid Copilot app provider id/,
    );
    await assert.rejects(
      replaceCopilotAppModels(dbPath(), "aiand-custom", copilotAppModels(CATALOG)),
      /Invalid Copilot app provider id/,
    );
  });

  test("cleanPickerText strips smuggled invisible chars inside escapes, non-chars, and bounds length", async () => {
    assert.equal(cleanPickerText("bad\x1b\u200b[31m/model"), "bad/model");
    assert.equal(cleanPickerText("bad\x1b[\u200b31m/model"), "bad/model");
    assert.equal(cleanPickerText("bad\x1b\0[31m/model"), "bad/model");
    assert.equal(cleanPickerText("bad\x1b\u{E0000}[31m/model"), "bad/model");
    assert.equal(cleanPickerText("\x1b\u200b]0;sudo me\x07"), "");
    assert.equal(cleanPickerText("  a\u00a0\u3000b\ufdd0\ufffe\uffff  "), "a b");
    const capped = cleanPickerText("🚀".repeat(600));
    assert.equal(Array.from(capped).length, 512);
    assert.equal(capped.endsWith("…"), true);
    assert.equal(/\p{Cs}/u.test(capped), false, "truncation must not split surrogate pairs");

    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const providerId = ownedProviderId();
    const db = new DatabaseSync(dbPath());
    db.prepare(
      "INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name) VALUES (?, ?, ?, ?, ?)",
    ).run("pm-invisible", providerId, "\x1b[31m\u202e\u200b", "x", "Invisible");
    db.prepare(
      "INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name) VALUES (?, ?, ?, ?, ?)",
    ).run("pm-smuggled", providerId, "bad\x1b\u200b[31m/model", "x", "Smuggled");
    db.close();

    const inspection = await copilotAppAdapter.inspectPicker(CATALOG);
    assert.equal(inspection?.stale, true);
    assert.deepEqual(inspection?.disallowedModels, ["bad/model"]);
  });

  test("copilotModelInsert, copilotAppModels, and sqlString reject NUL/injection and sanitize catalog", async () => {
    const providerId = newCopilotProviderId();
    assert.throws(() => sqlString("a\0b"), /NUL/);
    const multiline = "line1\n.shell echo NO\r\n'quoted'";
    const encoded = sqlString(multiline);
    assert.equal(/[\r\n]/.test(encoded), false, "multiline SQL literal must stay single-line");
    assert.match(encoded, /^CAST\(X'[0-9a-f]+' AS TEXT\)$/);

    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const ownedId = ownedProviderId();
    await assert.rejects(execCopilotSql(dbPath(), ["SELECT 'a\0b';"]), /NUL/);
    await assert.rejects(
      execCopilotSql(dbPath(), [
        { sql: "DELETE FROM provider_models WHERE provider_id = ?;", params: ["a\0b"] },
      ]),
      /NUL/,
    );
    await assert.rejects(queryCopilotSql(dbPath(), { sql: "SELECT ?;", params: ["a\0b"] }), /NUL/);
    const roundTrip = await queryCopilotSql(dbPath(), `SELECT ${encoded} AS value;`);
    assert.equal(roundTrip[0]?.value, multiline);

    assert.throws(
      () =>
        copilotModelInsert("aiand-", {
          id: "ok/model",
          name: "Ok",
          maxPromptTokens: 1000,
          maxOutputTokens: 100,
          reasoningEfforts: "[]",
        }),
      /Invalid Copilot app provider id/,
    );
    assert.throws(
      () =>
        copilotModelInsert(providerId, {
          id: "bad\0/model",
          name: "Bad",
          maxPromptTokens: 1000,
          maxOutputTokens: 100,
          reasoningEfforts: "[]",
        }),
      /Invalid Copilot app model id/,
    );
    assert.throws(
      () =>
        copilotModelInsert(providerId, {
          id: "ok/model",
          name: "Bad\0Name",
          maxPromptTokens: 1000,
          maxOutputTokens: 100,
          reasoningEfforts: "[]",
        }),
      /NUL/,
    );

    const insert = copilotModelInsert(ownedId, {
      id: "ok/model",
      name: "Clean\x1b[31m\u202e Name",
      maxPromptTokens: 1000,
      maxOutputTokens: 100,
      reasoningEfforts: '["low"]',
    });
    assert.equal(typeof insert, "object");
    assert.equal(insert.params[4], "Clean Name");

    const filtered = copilotAppModels([
      catalogModel("bad\0/model"),
      catalogModel("bad\u{E0000}/model"),
      catalogModel("ok/model", {
        name: "Display\x1b[31m\u200b Name",
        reasoning_efforts: ["low", "bad\x1b[31m", "high"],
        context_window: Number.NaN,
        max_output_tokens: Number.POSITIVE_INFINITY,
      }),
      catalogModel("ok/model", { name: "Duplicate" }),
    ]);
    assert.deepEqual(filtered, [
      {
        id: "ok/model",
        name: "Display Name",
        maxPromptTokens: 0,
        maxOutputTokens: null,
        reasoningEfforts: '["low","high"]',
      },
    ]);
  });

  test("replaceCopilotAppModels rejects symlinked SQLite WAL sidecar without touching target", {
    skip:
      process.platform === "win32" && "symlink creation requires elevated privileges on Windows",
  }, async () => {
    createAppDb();
    await copilotAppAdapter.enable(enableInput());
    const providerId = ownedProviderId();
    const target = join(process.env.AIAND_HOME, "wal-target.txt");
    writeFileSync(target, "untouched-secret");
    symlinkSync(target, `${dbPath()}-wal`);
    try {
      await assert.rejects(
        replaceCopilotAppModels(dbPath(), providerId, copilotAppModels(CATALOG)),
        /sidecar is not a regular file/,
      );
      assert.equal(readFileSync(target, "utf8"), "untouched-secret");
    } finally {
      rmSync(`${dbPath()}-wal`, { force: true });
    }
  });
});

// New sessions start on the app's selected model, and the app needs Copilot
// access (Free is enough) even when every request goes to ai&.
describe("copilot-app default model and Copilot access", () => {
  const SELECTED = "copilot-selected-model";
  /** The app's own row for GitHub's models: a pick of one names it, like any provider's. */
  const GITHUB = "github_copilot:acct-0";
  const selected = () => rows(`SELECT value FROM app_state WHERE key = '${SELECTED}'`)[0]?.value;

  /** The live app's (1.4.x) app_state and accounts columns, on top of createAppDb(). */
  function addLiveAppTables({ selection, account, accounts, tokenTrap = false } = {}) {
    const db = new DatabaseSync(dbPath());
    db.exec(`
      CREATE TABLE app_state (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      ALTER TABLE accounts ADD COLUMN login TEXT NOT NULL DEFAULT '';
      ALTER TABLE accounts ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE accounts ADD COLUMN kind TEXT NOT NULL DEFAULT 'github';
      ALTER TABLE accounts ADD COLUMN settings_json TEXT NOT NULL DEFAULT '{}';
    `);
    if (!tokenTrap) db.exec("ALTER TABLE accounts ADD COLUMN access_token TEXT;");
    db.prepare(
      "INSERT INTO model_providers (id, name, type, settings_json) VALUES (?, 'GitHub Copilot', 'github_copilot', '{}')",
    ).run(GITHUB);
    if (selection !== undefined) {
      db.prepare("INSERT INTO app_state (key, value) VALUES (?, ?)").run(SELECTED, selection);
    }
    const all = account ? [{ ...account, isDefault: true }] : (accounts ?? []);
    all.forEach((a, i) => {
      db.prepare(
        "INSERT INTO accounts (id, login, is_default, kind, settings_json) VALUES (?, ?, ?, ?, ?)",
      ).run(
        `acct-${i}`,
        a.login,
        a.isDefault ? 1 : 0,
        a.kind ?? "github",
        JSON.stringify(a.settings),
      );
      if (!tokenTrap) {
        db.prepare("UPDATE accounts SET access_token = 'gho_secret' WHERE id = ?").run(`acct-${i}`);
      }
    });
    // A token column that fails whenever it is read: any query that touches
    // it (SELECT * included) errors, so access reads as unknown, not none.
    if (tokenTrap) {
      db.exec(
        "ALTER TABLE accounts ADD COLUMN access_token TEXT GENERATED ALWAYS AS (json_extract('{', '$')) VIRTUAL;",
      );
    }
    db.close();
  }
  const setSelection = (value) => {
    const db = new DatabaseSync(dbPath());
    db.prepare("UPDATE app_state SET value = ? WHERE key = ?").run(value, SELECTED);
    db.close();
  };
  const dropProvider = (id) => {
    const db = new DatabaseSync(dbPath());
    db.prepare("DELETE FROM provider_models WHERE provider_id = ?").run(id);
    db.prepare("DELETE FROM model_providers WHERE id = ?").run(id);
    db.close();
  };
  const withAccess = { login: "octo", settings: { copilotAccess: true, copilotAppEnabled: true } };
  const noAccess = { login: "octo", settings: { copilotAccess: false, copilotAppEnabled: false } };
  const GET_ACCESS =
    "Turn on Copilot Free (https://github.com/settings/copilot) or get a Copilot seat, then reopen the app.";
  /** Characters a terminal or a JSON viewer may act on, as the R5/R11 rules list them. */
  const UNSAFE =
    /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]|\u{e0000}|[\u{e0001}-\u{e007f}]/u;

  test("on makes the ai& model the default for new sessions; off puts the old pick back", async () => {
    createAppDb();
    addLiveAppTables({ selection: "auto", account: withAccess });
    const result = await copilotAppAdapter.enable(enableInput());
    const id = ourProviders()[0].id;
    assert.equal(selected(), `${id}/zai-org/glm-5.3`);
    assert.deepEqual(result.warnings, [
      "New sessions in the GitHub Copilot app start on zai-org/glm-5.3; sessions you already have keep their model.",
    ]);
    assert.deepEqual(await copilotAppAdapter.probe(), { active: true, model: "zai-org/glm-5.3" });

    // A re-on with another model moves the default, and off still restores the first pick.
    await copilotAppAdapter.enable(enableInput({ model: "qwen/qwen3.8-27b", pinModel: true }));
    assert.equal(selected(), `${id}/qwen/qwen3.8-27b`);
    await copilotAppAdapter.disable();
    assert.equal(selected(), "auto");
  });

  test("off removes the selection when the app had none, and leaves one the user changed", async () => {
    createAppDb();
    addLiveAppTables({ account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    await copilotAppAdapter.disable();
    assert.equal(selected(), undefined);

    await copilotAppAdapter.enable(enableInput());
    setSelection("auto");
    assert.deepEqual(await copilotAppAdapter.probe(), { active: true, model: null });
    const off = await copilotAppAdapter.disable();
    assert.equal(selected(), "auto", "the user's own pick stays");
    assert.deepEqual(off.notes, [
      "left the model the GitHub Copilot app starts new sessions on, because you picked another provider's model after aiand copilot-app on",
    ]);
  });

  test("a pick made between two ons is the one off puts back", async () => {
    createAppDb();
    addLiveAppTables({ selection: "auto", account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    setSelection(`${GITHUB}/gpt-x`);
    await copilotAppAdapter.enable(enableInput());
    await copilotAppAdapter.disable();
    assert.equal(selected(), `${GITHUB}/gpt-x`);
  });

  test("a pick naming no provider in the app is not kept; off lets the app fall back", async () => {
    createAppDb();
    addLiveAppTables({ selection: "gone-provider/model", account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    const added = readFileSync(
      join(process.env.AIAND_CONFIG_DIR, "snapshots", "copilot-app", "added.json"),
      "utf8",
    );
    assert.doesNotMatch(added, /gone-provider/);
    await copilotAppAdapter.disable();
    assert.equal(selected(), undefined);
  });

  test("off lets the app fall back when the pick it would hand back names a provider since removed", async () => {
    createAppDb();
    addLiveAppTables({ selection: `${GITHUB}/gpt-x`, account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    dropProvider(GITHUB);
    await copilotAppAdapter.disable();
    assert.equal(selected(), undefined);
  });

  test("a re-on that finds the selection still ours keeps the first pick for off", async () => {
    createAppDb();
    addLiveAppTables({ selection: "auto", account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    await copilotAppAdapter.enable(enableInput({ model: "qwen/qwen3.8-27b", pinModel: true }));
    await copilotAppAdapter.disable();
    assert.equal(selected(), "auto");
  });

  test("on, the app removes our provider, on again, off: the original pick comes back", async () => {
    createAppDb();
    addLiveAppTables({ selection: "auto", account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    const first = ourProviders()[0].id;
    dropProvider(first);
    // The selection still names the removed row: it is ours, not a user pick.
    assert.equal(selected(), `${first}/zai-org/glm-5.3`);
    await copilotAppAdapter.enable(enableInput());
    const second = ourProviders()[0].id;
    assert.notEqual(second, first, "a removed row is replaced by a new one");
    assert.equal(selected(), `${second}/zai-org/glm-5.3`);
    const off = await copilotAppAdapter.disable();
    assert.equal(selected(), "auto", "not the dead selection naming the removed row");
    assert.equal(off.notes, undefined);
  });

  test("a record from another COPILOT_HOME never hands its pick to this database", async () => {
    createAppDb();
    addLiveAppTables({ selection: "auto", account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    const other = join(process.env.AIAND_HOME, "other-copilot-home");
    rmSync(other, { recursive: true, force: true });
    mkdirSync(other, { recursive: true });
    await withEnv({ COPILOT_HOME: other }, async () => {
      createAppDb();
      addLiveAppTables({ selection: `${GITHUB}/pick`, account: withAccess });
      await copilotAppAdapter.enable(enableInput());
      await copilotAppAdapter.disable();
      assert.equal(selected(), `${GITHUB}/pick`);
    });
  });

  test("off hands the pick back even when the app already removed our row", async () => {
    createAppDb();
    addLiveAppTables({ selection: "auto", account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    const id = ourProviders()[0].id;
    dropProvider(id);
    assert.equal(selected(), `${id}/zai-org/glm-5.3`);
    assert.equal((await copilotAppAdapter.disable()).stripped, true);
    assert.equal(selected(), "auto");
  });

  test("off clears a stale selection of ours even with the record gone", async () => {
    createAppDb();
    addLiveAppTables({ selection: "auto", account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    rmSync(join(process.env.AIAND_CONFIG_DIR, "snapshots", "copilot-app"), {
      recursive: true,
      force: true,
    });
    assert.equal((await copilotAppAdapter.disable()).stripped, true);
    assert.equal(selected(), undefined, "no record names the old pick; the app falls back itself");
  });

  test("native leaves the app's selection alone", async () => {
    createAppDb();
    addLiveAppTables({ selection: "auto", account: withAccess });
    await copilotAppAdapter.enable(enableInput({ model: "native" }));
    assert.equal(selected(), "auto");
  });

  test("a model with no row of ours is never made the selection", async () => {
    createAppDb();
    addLiveAppTables({ selection: "auto", account: withAccess });
    const result = await copilotAppAdapter.enable(enableInput({ model: "not/in-catalog" }));
    assert.equal(selected(), "auto");
    assert.ok(result.warnings.some((w) => /start on Copilot Fusion/.test(w)));
  });

  test("an account with no Copilot access: on and status say so, and that Free is enough", async () => {
    createAppDb();
    addLiveAppTables({ account: noAccess });
    const warning = `When the GitHub Copilot app last checked, its GitHub account (octo) had no Copilot access, so it will not start a session, even on ai&. ${GET_ACCESS}`;
    const result = await copilotAppAdapter.enable(enableInput());
    assert.ok(result.warnings.includes(warning), result.warnings.join("\n"));
    const probe = await copilotAppAdapter.probe();
    assert.equal(probe.active, true);
    assert.deepEqual(probe.warnings, [warning]);
  });

  test("an app with no GitHub account signed in: on and status say to sign in", async () => {
    createAppDb();
    addLiveAppTables();
    const result = await copilotAppAdapter.enable(enableInput());
    assert.ok(
      result.warnings.some((w) =>
        /^No GitHub account is signed in to the GitHub Copilot app/.test(w),
      ),
    );
    assert.match(
      (await copilotAppAdapter.probe()).warnings[0],
      /No GitHub account is signed in.*Copilot Free is enough/,
    );
  });

  test("status stays quiet about access while off, and the token column never shows", async () => {
    createAppDb();
    addLiveAppTables({ account: noAccess });
    assert.deepEqual(await copilotAppAdapter.probe(), { active: false, model: null });
    await copilotAppAdapter.enable(enableInput());
    const out = JSON.stringify([
      await copilotAppAdapter.probe(),
      await copilotAppAdapter.disable(),
    ]);
    assert.doesNotMatch(out, /gho_secret/);
  });

  test("access is read without ever touching the token column", async () => {
    createAppDb();
    addLiveAppTables({ account: noAccess, tokenTrap: true });
    const result = await copilotAppAdapter.enable(enableInput());
    // Reading access_token throws, which would read as unknown access.
    assert.ok(result.warnings.some((w) => /\(octo\) had no Copilot access/.test(w)));
    assert.match((await copilotAppAdapter.probe()).warnings[0], /\(octo\) had no Copilot access/);
  });

  test("a GitHub Enterprise Server account counts as signed in", async () => {
    createAppDb();
    addLiveAppTables({ accounts: [{ ...noAccess, kind: "github_enterprise_server" }] });
    await copilotAppAdapter.enable(enableInput());
    assert.match((await copilotAppAdapter.probe()).warnings[0], /\(octo\) had no Copilot access/);
  });

  test("several accounts: the app picks one per project, so only some lacking access is softer", async () => {
    createAppDb();
    addLiveAppTables({
      accounts: [
        { login: "work", settings: { copilotAppEnabled: true }, isDefault: true },
        { login: "home", settings: { copilotAppEnabled: false } },
      ],
    });
    const warning = `When the GitHub Copilot app last checked, one of its GitHub accounts (home) had no Copilot access. The app picks an account for each project, and a project that uses one without access will not start a session, even on ai&. ${GET_ACCESS}`;
    const result = await copilotAppAdapter.enable(enableInput());
    assert.ok(result.warnings.includes(warning), result.warnings.join("\n"));
    assert.deepEqual((await copilotAppAdapter.probe()).warnings, [warning]);
  });

  test("several accounts, none with access: on and status say none of them has it", async () => {
    createAppDb();
    addLiveAppTables({
      accounts: [
        { login: "work", settings: { copilotAppEnabled: false }, isDefault: true },
        { login: "home", settings: { copilotAppEnabled: false } },
      ],
    });
    await copilotAppAdapter.enable(enableInput());
    assert.match(
      (await copilotAppAdapter.probe()).warnings[0],
      /^When the GitHub Copilot app last checked, none of its GitHub accounts \(work, home\) had Copilot access/,
    );
  });

  test("an unparsable account row reads as unknown access, never a failure", async () => {
    createAppDb();
    addLiveAppTables();
    const db = new DatabaseSync(dbPath());
    db.exec(
      "INSERT INTO accounts (id, login, is_default, kind, settings_json) VALUES ('a', 'octo', 1, 'github', '{not json')",
    );
    db.close();
    const result = await copilotAppAdapter.enable(enableInput());
    const unreadable = /could not read whether .* has Copilot access.*Copilot Free is enough/;
    assert.ok(
      result.warnings.some((w) => unreadable.test(w)),
      result.warnings.join("\n"),
    );
    // Signed in, access unknown: the case the ticket started from, so status says so too.
    assert.match((await copilotAppAdapter.probe()).warnings[0], unreadable);
  });

  test("an app that keeps no account access stays quiet in status", async () => {
    createAppDb();
    const result = await copilotAppAdapter.enable(enableInput());
    assert.ok(result.warnings.some((w) => /needs Copilot access.*Copilot Free is enough/.test(w)));
    assert.equal((await copilotAppAdapter.probe()).warnings, undefined);
  });

  test("on, the app removes our provider, on --model native, off: the original pick comes back", async () => {
    createAppDb();
    addLiveAppTables({ selection: "auto", account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    const first = ourProviders()[0].id;
    dropProvider(first);
    await copilotAppAdapter.enable(enableInput({ model: "native" }));
    assert.notEqual(ourProviders()[0].id, first);
    assert.equal(selected(), `${first}/zai-org/glm-5.3`, "native leaves the selection alone");
    const off = await copilotAppAdapter.disable();
    assert.equal(selected(), "auto");
    assert.equal(off.notes, undefined, "aiand's own selection is not called the user's pick");
  });

  test("an ai& model picked in the app after on still hands back the earlier pick, and off says so", async () => {
    createAppDb();
    addLiveAppTables({ selection: `${GITHUB}/gpt-x`, account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    const id = ourProviders()[0].id;
    setSelection(`${id}/qwen/qwen3.8-27b`);
    assert.equal((await copilotAppAdapter.probe()).model, "qwen/qwen3.8-27b");
    const off = await copilotAppAdapter.disable();
    // The ai& row goes with off, so its pick cannot stay; the earlier one comes back.
    assert.equal(selected(), `${GITHUB}/gpt-x`);
    assert.deepEqual(off.notes, [
      "put back the model the GitHub Copilot app started new sessions on before aiand copilot-app on, in place of the ai& model you picked since (ai& models go with off)",
    ]);
  });

  test("an ai& model picked after on, with no earlier pick: off clears it and says so", async () => {
    createAppDb();
    addLiveAppTables({ account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    setSelection(`${ourProviders()[0].id}/qwen/qwen3.8-27b`);
    const off = await copilotAppAdapter.disable();
    assert.equal(selected(), undefined);
    assert.match(off.notes[0], /^cleared the ai& model you picked .*the app's own default$/);
  });

  test("an Enterprise Server account without access is not sent to Copilot Free", async () => {
    createAppDb();
    addLiveAppTables({ accounts: [{ ...noAccess, kind: "github_enterprise_server" }] });
    const result = await copilotAppAdapter.enable(enableInput());
    const warning = result.warnings.find((w) => /had no Copilot access/.test(w));
    assert.match(warning, /Enterprise Server administrator for a Copilot seat/);
    assert.doesNotMatch(warning, /Copilot Free/);
    // Mixed: each kind of account without access gets its own advice.
    rmSync(dbPath(), { force: true });
    createAppDb();
    addLiveAppTables({
      accounts: [
        { ...noAccess, kind: "github_enterprise_server" },
        { login: "home", settings: { copilotAppEnabled: false } },
      ],
    });
    await copilotAppAdapter.enable(enableInput());
    const mixed = (await copilotAppAdapter.probe()).warnings[0];
    assert.match(
      mixed,
      /For a github\.com account, turn on Copilot Free \(https:\/\/github\.com\/settings\/copilot\) or get a Copilot seat; for a GitHub Enterprise Server account, ask its administrator for a Copilot seat\. Then reopen the app\.$/,
    );
    await withEnv({ AIAND_LANG: "ja" }, async () => {
      assert.match(
        (await copilotAppAdapter.probe()).warnings[0],
        /github\.com のアカウントでは Copilot Free.*GitHub Enterprise Server のアカウントでは管理者/,
      );
    });
    // Mixed, but only the Enterprise Server account lacks access: no Free advice.
    rmSync(dbPath(), { force: true });
    createAppDb();
    addLiveAppTables({
      accounts: [{ ...noAccess, kind: "github_enterprise_server" }, withAccess],
    });
    await copilotAppAdapter.enable(enableInput());
    assert.doesNotMatch((await copilotAppAdapter.probe()).warnings[0], /Copilot Free/);
  });

  test("Japanese: on and status speak the active locale", async () => {
    createAppDb();
    addLiveAppTables({ account: noAccess });
    await withEnv({ AIAND_LANG: "ja" }, async () => {
      const result = await copilotAppAdapter.enable(enableInput());
      assert.match(result.warnings[0], /新しいセッションは zai-org\/glm-5\.3 で始まります/);
      assert.match(result.warnings[1], /\(octo\)には Copilot のアクセス権がありませんでした/);
      assert.match((await copilotAppAdapter.probe()).warnings[0], /Copilot Free/);
    });
  });

  // Strings read from data.db never reach a warning, a note or `model` with
  // bytes a terminal or a JSON viewer could act on.
  for (const [label, login] of [
    ["C1, DEL, ESC and bidi", "evil\x9b2J\x7f\x1b]52;c;test\x07\u202emalicious"],
    ["U+2028, U+2029 and a tag character", "evil\u2028line\u2029\u{e0000}end"],
  ]) {
    test(`a hostile login (${label}) is never quoted in on or status`, async () => {
      createAppDb();
      addLiveAppTables({ accounts: [{ login, settings: { copilotAppEnabled: false } }] });
      const result = await copilotAppAdapter.enable(enableInput());
      const probe = await copilotAppAdapter.probe();
      const text = JSON.stringify([result, probe]);
      assert.doesNotMatch(text, UNSAFE);
      assert.doesNotMatch(text, /evil/);
      assert.ok(
        probe.warnings[0].startsWith(
          "When the GitHub Copilot app last checked, its GitHub account had no Copilot access",
        ),
        probe.warnings[0],
      );
    });
  }

  test("a model row with a tag character is never reported, even when the selection names it", async () => {
    createAppDb();
    addLiveAppTables({ selection: "auto", account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    const id = ourProviders()[0].id;
    const hostile = "evil\u{e0000}";
    const db = new DatabaseSync(dbPath());
    db.prepare(
      "INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name) VALUES ('hostile', ?, ?, ?, 'Hostile')",
    ).run(id, hostile, hostile);
    db.close();
    setSelection(`${id}/${hostile}`);
    assert.equal((await copilotAppAdapter.probe()).model, null);
  });

  test("a hostile previous pick is never kept in aiand's state; off lets the app fall back", async () => {
    createAppDb();
    addLiveAppTables({ selection: "evil\x1b[31mRed\x07\x9b2J\u{e0000}", account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    const added = readFileSync(
      join(process.env.AIAND_CONFIG_DIR, "snapshots", "copilot-app", "added.json"),
      "utf8",
    );
    assert.doesNotMatch(JSON.stringify(JSON.parse(added)), UNSAFE);
    assert.doesNotMatch(added, /evil|\x1b|\x9b/);
    await copilotAppAdapter.disable();
    assert.equal(selected(), undefined);
  });

  test("a hostile selection is never reported as the model, and off never quotes it", async () => {
    createAppDb();
    addLiveAppTables({ selection: "auto", account: withAccess });
    await copilotAppAdapter.enable(enableInput());
    const id = ourProviders()[0].id;
    const hostile = "evil\x9b2J\x7f\x1b]52;c;payload\x07\u202emalicious\u2028\u{e0000}";
    setSelection(`${id}/${hostile}`);
    assert.deepEqual(await copilotAppAdapter.probe(), { active: true, model: null });
    // A plain id that `on` never wrote is not reported either.
    setSelection(`${id}/plain/unlisted`);
    assert.equal((await copilotAppAdapter.probe()).model, null);
    // The user's own pick (which could be anything) stays, unquoted.
    setSelection(`other/${hostile}`);
    const off = await copilotAppAdapter.disable();
    assert.doesNotMatch(JSON.stringify(off), UNSAFE);
    assert.doesNotMatch(JSON.stringify(off), /evil/);
    assert.equal(selected(), `other/${hostile}`);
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
      "System32/reg.exe": "process.exit(1);",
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

describe("aiand restore copilot-app", () => {
  test("refuses plainly instead of claiming a restore, and keeps the record off needs", async () => {
    // It used to print "config restored from snapshot" and exit 0 while the
    // ai& row, key included, stayed in data.db: `on` keeps no copy of data.db.
    createAppDb();
    seedForeignProvider();
    const env = cliEnv({ AIAND_BASE_URL: CLOSED_URL, AIAND_ALLOW_KEY_TO: CLOSED_URL });
    seedCatalogCache(process.env.AIAND_CONFIG_DIR, {
      baseUrl: CLOSED_URL,
      apiKey: env.AIAND_API_KEY,
    });
    const on = await runCli(["copilot-app", "on"], { env });
    assert.equal(on.code, 0, on.stderr);
    const before = readFileSync(dbPath());

    for (const args of [
      ["restore", "copilot-app", "--force"],
      ["restore", "copilot-app"],
    ]) {
      const restore = await runCli(args, { env });
      assert.equal(restore.code, 1, args.join(" "));
      assert.doesNotMatch(restore.stdout, /restored/);
      assert.match(restore.stderr, /aiand cannot restore the GitHub Copilot app from a snapshot/);
      assert.match(restore.stderr, /aiand copilot-app off/);
    }
    assert.ok(before.equals(readFileSync(dbPath())), "restore touched nothing");
    assert.equal(ourProviders().length, 1);

    const off = await runCli(["copilot-app", "off"], { env });
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(ourProviders(), []);
    assert.deepEqual(
      rows("SELECT id FROM model_providers").map((row) => row.id),
      ["user-1"],
    );
  });
});
