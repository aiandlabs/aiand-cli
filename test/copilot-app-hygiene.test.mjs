import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { assertMode, cliEnv, runCli, withMockGateway } from "./helpers.mjs";

const INITIAL_KEY = "sk-test-copilot-app-default-fixture";
const WORK_KEY = "sk-test-copilot-app-work-fixture";

/** The local app's BYOK schema, created without any host Copilot state. */
function createAppDb(path) {
  const db = new DatabaseSync(path);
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
  db.close();
  chmodSync(path, 0o644);
}

function ourProviders(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT * FROM model_providers WHERE id LIKE 'aiand-%'").all();
  } finally {
    db.close();
  }
}

test("copilot-app on and config use keep data.db private and erase the replaced bearer", async (t) => {
  await withMockGateway(async ({ url }) => {
    const root = mkdtempSync(join(tmpdir(), "aiand-copilot-app-hygiene-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, "home");
    const aiandHome = join(root, "aiand-home");
    const configDir = join(root, "config");
    const copilotHome = join(root, "copilot-home");
    for (const directory of [home, aiandHome, configDir, copilotHome]) {
      mkdirSync(directory, { recursive: true });
    }
    const dataDb = join(copilotHome, "data.db");
    createAppDb(dataDb);
    assertMode(dataDb, 0o644);

    const bound_to = { auth_url: url, api_url: url };
    writeFileSync(
      join(configDir, "config.json"),
      `${JSON.stringify({
        profile: "default",
        profiles: {
          default: { apiUrl: url, authUrl: url },
          work: { apiUrl: url, authUrl: url },
        },
      })}\n`,
    );
    writeFileSync(
      join(configDir, "credentials.json"),
      `${JSON.stringify({
        default: { origin: "paste", storage: "plaintext", bound_to },
        work: { origin: "paste", storage: "plaintext", bound_to },
      })}\n`,
    );
    writeFileSync(
      join(configDir, "credentials-plaintext.json"),
      `${JSON.stringify({
        default: JSON.stringify({ access_token: INITIAL_KEY }),
        work: JSON.stringify({ access_token: WORK_KEY }),
      })}\n`,
    );

    const env = cliEnv({
      HOME: home,
      USERPROFILE: home,
      AIAND_HOME: aiandHome,
      AIAND_CONFIG_DIR: configDir,
      COPILOT_HOME: copilotHome,
      AIAND_PROFILE: undefined,
      AIAND_API_KEY: undefined,
      AIAND_BASE_URL: undefined,
      AIAND_AUTH_URL: undefined,
      AIAND_ALLOW_KEY_TO: url,
      AIAND_KEY_STORAGE: "plaintext",
      CI: "1",
      NO_COLOR: "1",
      NO_UPDATE_CHECK: "1",
    });
    assert.equal(env.AIAND_API_KEY, undefined, "the stored work credential must drive the rebake");

    const on = await runCli(["copilot-app", "on", "--json"], { env, stdin: "ignore" });
    assert.equal(on.code, 0, `${on.stderr}\n${on.stdout}`);
    const onResult = JSON.parse(on.stdout);
    assert.equal(onResult.version, 1);
    assert.equal(onResult.agent, "copilot-app");
    assert.equal(onResult.state, "on");
    assert.deepEqual(onResult.files, [dataDb]);
    assert.equal(readFileSync(dataDb).includes(INITIAL_KEY), true);
    assertMode(dataDb, 0o600);

    chmodSync(dataDb, 0o644);
    assertMode(dataDb, 0o644);
    const use = await runCli(["config", "use", "work", "--json"], { env, stdin: "ignore" });
    assert.equal(use.code, 0, `${use.stderr}\n${use.stdout}`);
    assert.deepEqual(JSON.parse(use.stdout), { version: 1, profile: "work" });

    const providers = ourProviders(dataDb);
    assert.equal(providers.length, 1, "profile switching reuses the one active aiand provider");
    const settings = JSON.parse(providers[0].settings_json);
    assert.equal(settings.baseUrl, `${url}/v1`);
    assert.deepEqual(JSON.parse(settings.headersJson), { Authorization: `Bearer ${WORK_KEY}` });
    assert.equal(
      readFileSync(dataDb).includes(INITIAL_KEY),
      false,
      "VACUUM removes the replaced bearer from freed SQLite pages",
    );
    assertMode(dataDb, 0o600);
  });
});
