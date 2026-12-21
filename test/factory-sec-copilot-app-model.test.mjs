import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { beforeEach } from "node:test";
import { catalogModel, withTestEnv } from "./helpers.mjs";

withTestEnv("aiand-factory-sec-copilot-app-model--", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.AIAND_API_KEY = "sk-test-123";
  process.env.COPILOT_HOME = join(dir, "copilot-home");
  process.env.LOCALAPPDATA = join(dir, "localappdata");
  mkdirSync(join(process.env.AIAND_HOME, ".copilot"), { recursive: true });
  mkdirSync(process.env.COPILOT_HOME, { recursive: true });
  mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
});

const { copilotAppAdapter } = await import("../dist/agents/copilot-app/adapter.js");
const dbPath = () => join(process.env.COPILOT_HOME, "data.db");

beforeEach(() => {
  rmSync(process.env.COPILOT_HOME, { recursive: true, force: true });
  rmSync(join(process.env.AIAND_CONFIG_DIR, "snapshots", "copilot-app"), {
    recursive: true,
    force: true,
  });
  mkdirSync(process.env.COPILOT_HOME, { recursive: true });
});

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
}
function addLiveAppTables({ selection } = {}) {
  const db = new DatabaseSync(dbPath());
  db.exec(`
    CREATE TABLE app_state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
  `);
  if (selection !== undefined) {
    db.prepare("INSERT INTO app_state (key, value) VALUES (?, ?)").run(
      "copilot-selected-model",
      selection,
    );
  }
  db.close();
}
const CATALOG = [catalogModel("zai-org/glm-5.3")];
const enableInput = (overrides = {}) => ({
  apiKey: "sk-enable-1",
  model: "zai-org/glm-5.3",
  catalog: CATALOG,
  baseUrl: "https://api.aiand.com",
  ...overrides,
});
const addedState = () =>
  readFileSync(
    join(process.env.AIAND_CONFIG_DIR, "snapshots", "copilot-app", "added.json"),
    "utf8",
  );

test("a hostile catalog model id does not reach the stored selection", async () => {
  createAppDb();
  addLiveAppTables();
  const hostile = "hostile\u{E0000}";
  await copilotAppAdapter.enable(
    enableInput({
      model: hostile,
      catalog: [catalogModel(hostile), catalogModel("zai-org/glm-5.3")],
    }),
  );
  const added = addedState();
  const UNSAFE =
    /[\u007f\u0080-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]|\u{E0000}|[\u{E0001}-\u{E007F}]/u;
  assert.doesNotMatch(added, UNSAFE, "stored selection must not contain tag or control characters");
  assert.doesNotMatch(added, /hostile/);
});
