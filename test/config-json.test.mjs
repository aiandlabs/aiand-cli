import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { runCli } from "./helpers.mjs";

function childEnv(dir) {
  const env = { ...process.env };
  delete env.AIAND_API_KEY;
  delete env.AIAND_PROFILE;
  delete env.AIAND_BASE_URL;
  delete env.AIAND_AUTH_URL;
  env.AIAND_HOME = join(dir, "home");
  env.AIAND_CONFIG_DIR = join(dir, "cfg");
  env.NO_UPDATE_CHECK = "1";
  env.CI = "1";
  return env;
}

const storedConfig = (dir) => JSON.parse(readFileSync(join(dir, "cfg", "config.json"), "utf8"));

describe("config --json", () => {
  test("show --json emits pure JSON with versioned resolved settings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-config-show-json-"));
    try {
      const env = childEnv(dir);
      delete env.AIAND_BASE_URL;
      delete env.AIAND_AUTH_URL;
      mkdirSync(join(dir, "cfg"), { recursive: true });
      writeFileSync(
        join(dir, "cfg", "config.json"),
        `${JSON.stringify({
          profile: "staging",
          profiles: {
            default: {},
            staging: {
              apiUrl: "https://api.config-json.example",
              authUrl: "https://auth.config-json.example",
              model: "acme/config-json-model",
            },
          },
        })}\n`,
      );

      const r = await runCli(["config", "--json"], { env });
      assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.version, 1);
      assert.equal(parsed.name, "staging");
      assert.equal(parsed.apiUrl, "https://api.config-json.example");
      assert.equal(parsed.authUrl, "https://auth.config-json.example");
      assert.equal(parsed.model, "acme/config-json-model");
      assert.equal(parsed.signed_in, false);
      assert.equal(parsed.config_path, join(dir, "cfg", "config.json"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("config set/use --json", () => {
  test("set --json emits pure JSON with profile, key, value", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-config-json-"));
    try {
      const r = await runCli(["config", "set", "model", "picked-model", "--json"], {
        env: childEnv(dir),
      });
      assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.version, 1);
      assert.equal(parsed.profile, "default");
      assert.equal(parsed.key, "model");
      assert.equal(parsed.value, "picked-model");
      assert.equal(storedConfig(dir).profiles.default.model, "picked-model");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("set --json emits pure JSON and persists api-url and auth-url", async () => {
    for (const { key, property, value } of [
      { key: "api-url", property: "apiUrl", value: "https://api.example.com" },
      { key: "auth-url", property: "authUrl", value: "https://auth.example.com" },
    ]) {
      const dir = mkdtempSync(join(tmpdir(), "aiand-config-set-url-json-"));
      try {
        const r = await runCli(["config", "set", key, value, "--json"], {
          env: childEnv(dir),
        });
        assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
        assert.deepEqual(JSON.parse(r.stdout), {
          version: 1,
          profile: "default",
          key,
          value,
        });
        assert.equal(storedConfig(dir).profiles.default[property], value);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("set api-url and auth-url --json reject /v1 URLs before writing", async () => {
    for (const key of ["api-url", "auth-url"]) {
      const dir = mkdtempSync(join(tmpdir(), "aiand-config-set-url-json-invalid-"));
      try {
        const before = {
          profile: "default",
          profiles: {
            default: {
              apiUrl: "https://api.before.example",
              authUrl: "https://auth.before.example",
            },
          },
        };
        mkdirSync(join(dir, "cfg"), { recursive: true });
        writeFileSync(join(dir, "cfg", "config.json"), `${JSON.stringify(before)}\n`);

        const r = await runCli(["config", "set", key, "http://127.0.0.1:9/v1", "--json"], {
          env: childEnv(dir),
        });
        assert.equal(r.code, 1, `exit ${r.code}: ${r.stderr}`);
        assert.match(r.stderr, /Base URL must not end in "\/v1"/);
        assert.match(r.stderr, /Pass the origin instead/);
        assert.equal(r.stdout, "");
        assert.deepEqual(storedConfig(dir), before);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("use --json emits pure JSON with profile and switches default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-config-json-"));
    try {
      const r = await runCli(["config", "use", "work", "--json"], { env: childEnv(dir) });
      assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.version, 1);
      assert.equal(parsed.profile, "work");
      assert.equal(storedConfig(dir).profile, "work");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("human paths still print prose, not JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-config-json-"));
    try {
      const env = childEnv(dir);
      const s = await runCli(["config", "set", "model", "m"], { env });
      assert.equal(s.code, 0, `exit ${s.code}: ${s.stderr}`);
      assert.match(s.stdout, /Set model = m/);
      assert.throws(() => JSON.parse(s.stdout));
      const u = await runCli(["config", "use", "other"], { env });
      assert.equal(u.code, 0, `exit ${u.code}: ${u.stderr}`);
      assert.match(u.stdout, /Using profile/);
      assert.throws(() => JSON.parse(u.stdout));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("use rebakes baked Session keys onto the target profile credential", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-config-use-rebake-"));
    try {
      const env = childEnv(dir);
      env.AIAND_KEY_STORAGE = "plaintext";
      mkdirSync(join(dir, "cfg"), { recursive: true });
      mkdirSync(join(dir, "home", ".config", "opencode"), { recursive: true });
      writeFileSync(
        join(dir, "cfg", "config.json"),
        `${JSON.stringify({ profile: "default", profiles: { default: {}, work: {} } })}\n`,
      );
      writeFileSync(
        join(dir, "cfg", "credentials.json"),
        `${JSON.stringify({ work: { origin: "paste", storage: "plaintext" } })}\n`,
      );
      writeFileSync(
        join(dir, "cfg", "credentials-plaintext.json"),
        `${JSON.stringify({ work: JSON.stringify({ access_token: "sk-work" }) })}\n`,
      );
      const oc = join(dir, "home", ".config", "opencode", "opencode.json");
      writeFileSync(
        oc,
        `${JSON.stringify({
          provider: {
            aiand: {
              options: {
                baseURL: "https://api.aiand.com/v1",
                apiKey: "sk-default",
                "x-aiand": true,
              },
            },
          },
          model: "aiand/m-default",
        })}\n`,
      );
      const r = await runCli(["config", "use", "work", "--json"], { env });
      assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
      assert.equal(JSON.parse(r.stdout).profile, "work");
      const baked = JSON.parse(readFileSync(oc, "utf8"));
      assert.equal(baked.provider.aiand.options.apiKey, "sk-work");
      assert.match(r.stderr, /Key refreshed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("use warns when agents are on and the target has no credential", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-config-use-warn-"));
    try {
      const env = childEnv(dir);
      mkdirSync(join(dir, "home", ".config", "opencode"), { recursive: true });
      const oc = join(dir, "home", ".config", "opencode", "opencode.json");
      writeFileSync(
        oc,
        `${JSON.stringify({
          provider: {
            aiand: {
              options: {
                baseURL: "https://api.aiand.com/v1",
                apiKey: "sk-default",
                "x-aiand": true,
              },
            },
          },
          model: "aiand/m-default",
        })}\n`,
      );
      const r = await runCli(["config", "use", "other"], { env });
      assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
      assert.match(r.stdout, /Using profile/);
      assert.match(r.stderr, /baked keys/);
      assert.equal(
        JSON.parse(readFileSync(oc, "utf8")).provider.aiand.options.apiKey,
        "sk-default",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("config profiles --json", () => {
  test("profiles --json emits pure JSON with a versioned profile list", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-config-profiles-json-"));
    try {
      mkdirSync(join(dir, "cfg"), { recursive: true });
      writeFileSync(
        join(dir, "cfg", "config.json"),
        `${JSON.stringify({ profile: "work", profiles: { work: {}, default: {} } })}\n`,
      );

      const r = await runCli(["config", "profiles", "--json"], { env: childEnv(dir) });
      assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.version, 1);
      assert.ok(Array.isArray(parsed.profiles));
      assert.deepEqual(
        parsed.profiles.map(({ name, active, signed_in }) => ({ name, active, signed_in })),
        [
          { name: "work", active: true, signed_in: false },
          { name: "default", active: false, signed_in: false },
        ],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
