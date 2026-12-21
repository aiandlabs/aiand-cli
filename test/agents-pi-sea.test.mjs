// Pi `on` inside a SEA binary: the guard extension is an embedded asset that
// `on` must write to the config dir before wiring anything. node:sea is faked
// in this process (as test/fake-sea.mjs does for subprocesses), so it gets its
// own file.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertMode, catalogModel, enableInput, withTestEnv } from "./helpers.mjs";

const guardSource = readFileSync(
  fileURLToPath(new URL("../dist/agents/pi/guard.js", import.meta.url)),
  "utf8",
);
const sea = createRequire(import.meta.url)("node:sea");
sea.isSea = () => true;
sea.getAsset = (key, encoding) => {
  assert.equal(key, "pi-guard.mjs");
  return encoding ? guardSource : Buffer.from(guardSource);
};
syncBuiltinESMExports();

withTestEnv("aiand-pi-sea-test-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true, mode: 0o700 });
});

const { piAdapter } = await import("../dist/agents/pi/adapter.js");
const { handBackSettings } = await import("../dist/agents/pi/ownership.js");
const { getAddedState, recordAddedState } = await import("../dist/agents/snapshot.js");
const { CliError } = await import("../dist/cli/errors.js");

const agentDir = () => join(process.env.AIAND_HOME, ".pi", "agent");
const input = () =>
  enableInput({
    apiKey: "sk-sea-1",
    catalog: [catalogModel("zai-org/glm-5.3", { capabilities: ["tools"] })],
    baseUrl: "https://api.aiand.com",
  });

beforeEach(() => {
  mkdirSync(agentDir(), { recursive: true });
});

test("on under SEA writes the guard file it names in settings.json", async () => {
  chmodSync(process.env.AIAND_CONFIG_DIR, 0o700);
  await piAdapter.enable(input());
  const settings = JSON.parse(readFileSync(join(agentDir(), "settings.json"), "utf8"));
  const guard = join(process.env.AIAND_CONFIG_DIR, "pi-guard.mjs");
  assert.deepEqual(settings.extensions, [guard]);
  assert.equal(readFileSync(guard, "utf8"), guardSource);
  assertMode(guard, 0o600);
  await piAdapter.disable();
});

test("on under SEA refuses before any write when the guard cannot be placed", {
  skip: process.platform === "win32",
}, async () => {
  const auth = join(agentDir(), "auth.json");
  const settingsPath = join(agentDir(), "settings.json");
  const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null);
  const before = { auth: read(auth), settings: read(settingsPath) };
  chmodSync(process.env.AIAND_CONFIG_DIR, 0o770);
  try {
    await assert.rejects(piAdapter.enable(input()), (error) => {
      assert.ok(error instanceof CliError);
      assert.match(error.message, /Cannot wire Pi: .*writable by other users/);
      return true;
    });
    assert.deepEqual({ auth: read(auth), settings: read(settingsPath) }, before);
    assert.ok(!String(before.auth).includes("sk-sea-1"), "no key written");
  } finally {
    chmodSync(process.env.AIAND_CONFIG_DIR, 0o700);
  }
});

test("re-on across guard paths records all added paths and off strips every one", async () => {
  const oldGuard = "/old/npm/dist/agents/pi/guard.js";
  const userExt = "/opt/user/my-ext.js";
  const settingsPath = join(agentDir(), "settings.json");
  writeFileSync(
    join(agentDir(), "auth.json"),
    JSON.stringify({ aiand: { type: "api_key", key: "sk-old", managedBy: "aiand" } }),
  );
  writeFileSync(
    join(agentDir(), "models.json"),
    JSON.stringify({ providers: { aiand: { baseUrl: "https://api.aiand.com/v1" } } }),
  );
  writeFileSync(
    settingsPath,
    JSON.stringify({ defaultProvider: "aiand", extensions: [userExt, oldGuard] }, null, 2),
  );
  await recordAddedState("pi", {
    addedKeyExportGuard: true,
    wroteKeyExportGuardPath: oldGuard,
    wroteBaseUrl: "https://api.aiand.com/v1",
  });
  chmodSync(process.env.AIAND_CONFIG_DIR, 0o700);
  await piAdapter.enable(input());
  const seaGuard = join(process.env.AIAND_CONFIG_DIR, "pi-guard.mjs");
  const recorded = await getAddedState("pi");
  assert.deepEqual(recorded?.wroteKeyExportGuardPaths, [oldGuard, seaGuard]);
  const afterOn = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.deepEqual(afterOn.extensions, [userExt, oldGuard, seaGuard]);

  await piAdapter.disable();
  const afterOff = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.deepEqual(afterOff.extensions, [userExt]);
});

test("off strips legacy 1.0.0 prebuilt guard.js next to execPath when no path was recorded", () => {
  const legacyGuard = join(dirname(process.execPath), "guard.js");
  const userExt = "/opt/user/my-ext.js";
  const settings = JSON.stringify({ extensions: [userExt, legacyGuard] }, null, 2);
  const { text } = handBackSettings(settings, { addedKeyExportGuard: true });
  assert.deepEqual(JSON.parse(text).extensions, [userExt]);
});

test("re-on from SEA after pre-owned dist guard adds SEA guard and off leaves the user guard", async () => {
  const userGuard = "/opt/user/dist/agents/pi/guard.js";
  const settingsPath = join(agentDir(), "settings.json");
  writeFileSync(
    join(agentDir(), "auth.json"),
    JSON.stringify({ aiand: { type: "api_key", key: "sk-old", managedBy: "aiand" } }),
  );
  writeFileSync(
    join(agentDir(), "models.json"),
    JSON.stringify({ providers: { aiand: { baseUrl: "https://api.aiand.com/v1" } } }),
  );
  writeFileSync(
    settingsPath,
    JSON.stringify({ defaultProvider: "aiand", extensions: [userGuard] }, null, 2),
  );
  await recordAddedState("pi", {
    addedKeyExportGuard: false,
    wroteBaseUrl: "https://api.aiand.com/v1",
  });
  chmodSync(process.env.AIAND_CONFIG_DIR, 0o700);
  await piAdapter.enable(input());
  const seaGuard = join(process.env.AIAND_CONFIG_DIR, "pi-guard.mjs");
  const recorded = await getAddedState("pi");
  assert.equal(recorded?.addedKeyExportGuard, true);
  assert.deepEqual(recorded?.wroteKeyExportGuardPaths, [seaGuard]);

  await piAdapter.disable();
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")).extensions, [userGuard]);
});
