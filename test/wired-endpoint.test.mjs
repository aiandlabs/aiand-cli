import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { cliEnv, FAKE_API_KEY, runCli, withEnv, withMockGateway } from "./helpers.mjs";

// A key is bound to the API origin that issued it, so switching the active
// profile (`config use`, or signing in to another profile) must bake it only
// into agents wired for that origin. `on` records the origin in wired.json;
// an agent wired before the record existed is judged by the base URL its own
// config bakes, never by the previously active profile.

const PROD = "https://api.aiand.com";
const STAGING = "https://staging.example.com";

function readObject(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return {};
  }
}

function sandbox(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const env = cliEnv({
    AIAND_HOME: join(dir, "home"),
    AIAND_CONFIG_DIR: join(dir, "cfg"),
    AIAND_KEY_STORAGE: "plaintext",
    NO_UPDATE_CHECK: "1",
    CI: "1",
  });
  delete env.AIAND_API_KEY;
  delete env.AIAND_PROFILE;
  mkdirSync(join(dir, "cfg"), { recursive: true });
  const cfg = (name) => join(dir, "cfg", name);
  const opencode = join(dir, "home", ".config", "opencode", "opencode.json");
  const codex = join(dir, "home", ".codex", "aiand.config.toml");
  return {
    dir,
    env,
    cfg,
    opencode,
    codex,
    writeConfig: (profiles, active = "default") =>
      writeFileSync(cfg("config.json"), `${JSON.stringify({ profile: active, profiles })}\n`),
    // Add a stored credential for `name`, bound to `apiUrl` when given.
    writeCredential(name, key, apiUrl) {
      const bound_to = apiUrl ? { auth_url: apiUrl, api_url: apiUrl } : undefined;
      const credentials = readObject(cfg("credentials.json"));
      credentials[name] = {
        origin: "paste",
        storage: "plaintext",
        ...(bound_to && { bound_to }),
      };
      writeFileSync(cfg("credentials.json"), `${JSON.stringify(credentials)}\n`);
      const plaintext = readObject(cfg("credentials-plaintext.json"));
      plaintext[name] = JSON.stringify({ access_token: key });
      writeFileSync(cfg("credentials-plaintext.json"), `${JSON.stringify(plaintext)}\n`);
    },
    credentials: () => readObject(cfg("credentials.json")),
    wired: () => readObject(cfg("wired.json")),
    wireOpencode(apiKey, baseURL = `${PROD}/v1`) {
      mkdirSync(join(dir, "home", ".config", "opencode"), { recursive: true });
      writeFileSync(
        opencode,
        `${JSON.stringify({
          provider: { aiand: { options: { baseURL, apiKey, "x-aiand": true } } },
          model: "aiand/m-default",
        })}\n`,
      );
    },
    wireCodex(profile) {
      // Windows launches the absolute Node executable and CLI entry, never a bare shim.
      const windows = process.platform === "win32";
      const command = windows ? process.execPath : "aiand";
      const lead = windows ? [join(dir, "dist", "index.js")] : [];
      const args = [...lead, "key", "export", "--profile", profile, "--for", PROD];
      mkdirSync(join(dir, "home", ".codex"), { recursive: true });
      writeFileSync(
        codex,
        `# Managed by aiand: \`aiand codex off\` removes it. Use with \`codex --profile aiand\`.\nmodel = "aiand/m-default"\nmodel_provider = "aiand"\n\n[model_providers.aiand]\nname = "ai&"\nbase_url = "${PROD}/v1"\nwire_api = "responses"\n\n[model_providers.aiand.auth]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`,
      );
    },
    recordWired: (apiUrl, profile = "default", agent = "opencode") =>
      writeFileSync(
        cfg("wired.json"),
        `${JSON.stringify({ [agent]: { profile, api_url: apiUrl } })}\n`,
      ),
    bakedKey: () => JSON.parse(readFileSync(opencode, "utf8")).provider.aiand.options.apiKey,
  };
}

describe("config use holds the rebake to the wired endpoint", () => {
  test("an agent wired for another origin keeps its key and is told how to move it", async () => {
    const box = sandbox("aiand-wired-use-");
    try {
      box.writeConfig({ default: {}, work: { apiUrl: STAGING, authUrl: STAGING } });
      box.writeCredential("work", "sk-work", STAGING);
      box.wireOpencode("sk-default");
      const r = await runCli(["config", "use", "work"], { env: box.env });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(
        box.bakedKey(),
        "sk-default",
        "the staging key was not baked into a prod config",
      );
      assert.match(r.stderr, /\[opencode\] Wired to https:\/\/api\.aiand\.com/);
      assert.match(r.stderr, /bound to https:\/\/staging\.example\.com/);
      assert.match(r.stderr, /aiand --profile work opencode on/);
      assert.doesNotMatch(r.stderr, /sk-work/);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("the recorded origin decides, not the previously active profile", async () => {
    const box = sandbox("aiand-wired-record-");
    try {
      // default is prod, but opencode was wired for staging: switching to a
      // staging-bound profile is a match, so the key is swapped.
      box.writeConfig({ default: {}, work: { apiUrl: STAGING, authUrl: STAGING } });
      box.writeCredential("work", "sk-work", STAGING);
      box.wireOpencode("sk-old", `${STAGING}/v1`);
      box.recordWired(`${STAGING}/`);
      const r = await runCli(["config", "use", "work"], { env: box.env });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(box.bakedKey(), "sk-work");
      assert.match(r.stderr, /Key refreshed/);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("an agent wired before the record existed is judged by the base URL its config bakes", async () => {
    const box = sandbox("aiand-wired-legacy-");
    try {
      // default was staging, so a staging-bound target matches without a record.
      box.writeConfig({
        default: { apiUrl: STAGING, authUrl: STAGING },
        work: { apiUrl: STAGING, authUrl: STAGING },
      });
      box.writeCredential("work", "sk-work", STAGING);
      box.wireOpencode("sk-old", `${STAGING}/v1`);
      const r = await runCli(["config", "use", "work"], { env: box.env });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(box.bakedKey(), "sk-work");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("an unrecorded agent wired for staging is not given a prod key because the previous profile was prod", async () => {
    const box = sandbox("aiand-wired-unrecorded-");
    try {
      // Pre-0.8: `AIAND_BASE_URL=staging aiand opencode on` left no record. The
      // previous profile and the target are both prod, so the old rule said "match".
      box.writeConfig({ default: {}, other: {} });
      box.writeCredential("other", "sk-prod", PROD);
      box.wireOpencode("sk-staging", `${STAGING}/v1`);
      const r = await runCli(["config", "use", "other"], { env: box.env });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(
        box.bakedKey(),
        "sk-staging",
        "the prod key was not baked into a staging config",
      );
      assert.match(r.stderr, /\[opencode\] Wired to https:\/\/staging\.example\.com/);
      assert.match(r.stderr, /aiand --profile other opencode on/);
      assert.doesNotMatch(r.stderr, /sk-prod/);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("a corrupt wired.json does not make an unrecorded agent safe to rebake", async () => {
    const box = sandbox("aiand-wired-corrupt-");
    try {
      box.writeConfig({ default: {}, other: {} });
      box.writeCredential("other", "sk-prod", PROD);
      box.wireOpencode("sk-staging", `${STAGING}/v1`);
      writeFileSync(box.cfg("wired.json"), "{ not json");
      const r = await runCli(["config", "use", "other"], { env: box.env });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(box.bakedKey(), "sk-staging");
      assert.match(r.stderr, /Wired to https:\/\/staging\.example\.com/);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("the config's own base URL outranks a stale record", async () => {
    const box = sandbox("aiand-wired-stale-record-");
    try {
      // The record says prod; the user has since repointed the config at staging.
      box.writeConfig({ default: {}, other: {} });
      box.writeCredential("other", "sk-prod", PROD);
      box.wireOpencode("sk-staging", `${STAGING}/v1`);
      box.recordWired(PROD);
      const r = await runCli(["config", "use", "other"], { env: box.env });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(box.bakedKey(), "sk-staging");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("an agent that is off produces no note for a mismatched profile", async () => {
    const box = sandbox("aiand-wired-off-");
    try {
      box.writeConfig({ default: {}, work: { apiUrl: STAGING, authUrl: STAGING } });
      box.writeCredential("work", "sk-work", STAGING);
      box.recordWired(PROD);
      const r = await runCli(["config", "use", "work"], { env: box.env });
      assert.equal(r.code, 0, r.stderr);
      assert.doesNotMatch(r.stderr, /Wired to/);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
});

describe("sign-in to another profile holds the rebake to the wired endpoint", () => {
  test("a paste login to a profile on another origin leaves wired agents alone", async () => {
    await withMockGateway(async ({ url }) => {
      const box = sandbox("aiand-wired-login-");
      try {
        box.writeConfig({ default: {}, stg: { apiUrl: url, authUrl: url } });
        box.wireOpencode("sk-default");
        box.recordWired(PROD);
        const r = await runCli(["login", "--with-token", "--profile", "stg"], {
          env: box.env,
          input: `${FAKE_API_KEY}\n`,
        });
        assert.equal(r.code, 0, r.stderr);
        assert.equal(box.bakedKey(), "sk-default");
        assert.match(r.stderr, /\[opencode\] Wired to https:\/\/api\.aiand\.com/);
        assert.match(r.stderr, /aiand --profile stg opencode on/);
      } finally {
        rmSync(box.dir, { recursive: true, force: true });
      }
    });
  });

  test("a paste login to a profile on the wired origin still rebakes", async () => {
    await withMockGateway(async ({ url }) => {
      const box = sandbox("aiand-wired-login-same-");
      try {
        box.writeConfig({ default: {}, stg: { apiUrl: url, authUrl: url } });
        box.wireOpencode("sk-default", `${url}/v1`);
        box.recordWired(url);
        const r = await runCli(["login", "--with-token", "--profile", "stg"], {
          env: box.env,
          input: `${FAKE_API_KEY}\n`,
        });
        assert.equal(r.code, 0, r.stderr);
        assert.equal(box.bakedKey(), FAKE_API_KEY);
      } finally {
        rmSync(box.dir, { recursive: true, force: true });
      }
    });
  });
});

describe("logout strips only the logged-out profile's baked key", () => {
  test("logout --profile strips a non-active profile's baked key", async () => {
    const box = sandbox("aiand-wired-logout-");
    try {
      box.writeConfig({ default: {}, other: {} });
      box.writeCredential("default", "sk-default", PROD);
      box.writeCredential("other", "sk-other", PROD);
      box.wireOpencode("sk-other");
      box.recordWired(PROD, "other");

      const r = await runCli(["logout", "--profile", "other"], { env: box.env });

      assert.equal(r.code, 0, r.stderr);
      const raw = readFileSync(box.opencode, "utf8");
      assert.ok(!raw.includes("sk-other"));
      assert.equal(readObject(box.opencode).provider?.aiand, undefined);
      assert.equal(box.credentials().other, undefined);
      assert.equal(box.credentials().default.origin, "paste");
      assert.equal(box.wired().opencode, undefined);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("logout --profile strips a Codex profile pinned to the logged-out profile", async () => {
    const box = sandbox("aiand-wired-logout-codex-");
    try {
      box.writeConfig({ default: {}, other: {} });
      box.writeCredential("default", "sk-default", PROD);
      box.writeCredential("other", "sk-other", PROD);
      box.wireCodex("other");
      box.recordWired(PROD, "other", "codex");

      const r = await runCli(["logout", "--profile", "other"], { env: box.env });

      assert.equal(r.code, 0, r.stderr);
      assert.equal(existsSync(box.codex), false);
      assert.equal(box.credentials().other, undefined);
      assert.equal(box.credentials().default.origin, "paste");
      assert.equal(box.wired().codex, undefined);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  // #255
  test("logout --profile keeps Codex wiring when an unbound non-active credential has an unproven issuer", async () => {
    const box = sandbox("aiand-wired-logout-unbound-");
    try {
      // Untrusted config_id (no matching marker) with an unbound credential.
      writeFileSync(
        box.cfg("config.json"),
        `${JSON.stringify({ profile: "default", profiles: { default: {}, other: {} }, config_id: "0".repeat(32) })}\n`,
      );
      box.writeCredential("default", "sk-default", PROD);
      box.writeCredential("other", "sk-other");
      box.wireCodex("other");
      box.recordWired(PROD, "other", "codex");

      const r = await runCli(["logout", "--profile", "other"], { env: box.env });

      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stderr, /not the active profile.*left in place/);
      assert.equal(existsSync(box.codex), true);
      assert.equal(box.wired().codex.profile, "other");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  // #255
  test("logging out the active profile keeps wired.json for a Codex profile pinned to another profile", async () => {
    const box = sandbox("aiand-wired-logout-active-pinned-");
    try {
      box.writeConfig({ default: {}, other: {} });
      box.writeCredential("default", "sk-default", PROD);
      box.writeCredential("other", "sk-other", PROD);
      box.wireCodex("other");
      box.recordWired(PROD, "other", "codex");

      const first = await runCli(["logout"], { env: box.env });
      assert.equal(first.code, 0, first.stderr);
      assert.equal(existsSync(box.codex), true);
      assert.equal(box.wired().codex?.profile, "other");

      const second = await runCli(["logout", "--profile", "other"], { env: box.env });
      assert.equal(second.code, 0, second.stderr);
      assert.equal(existsSync(box.codex), false);
      assert.equal(box.wired().codex, undefined);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("logout --profile keeps wiring that could belong to the active profile", async () => {
    const box = sandbox("aiand-wired-logout-shared-");
    try {
      box.writeConfig({ default: {}, other: {} });
      box.writeCredential("default", "sk-shared", PROD);
      box.writeCredential("other", "sk-shared", PROD);
      box.wireOpencode("sk-shared");
      box.recordWired(PROD, "other");
      const configBefore = readFileSync(box.opencode, "utf8");
      const wiredBefore = readFileSync(box.cfg("wired.json"), "utf8");

      const r = await runCli(["logout", "--profile", "other"], { env: box.env });

      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stderr, /not the active profile.*left in place/);
      assert.equal(readFileSync(box.opencode, "utf8"), configBefore);
      assert.equal(readFileSync(box.cfg("wired.json"), "utf8"), wiredBefore);
      assert.equal(box.credentials().other, undefined);
      assert.equal(box.credentials().default.origin, "paste");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("logout --profile keeps wiring that could belong to another non-active profile", async () => {
    const box = sandbox("aiand-wired-logout-shared-other-");
    try {
      box.writeConfig({ default: {}, other: {}, work: {} });
      box.writeCredential("default", "sk-default", PROD);
      box.writeCredential("other", "sk-shared", PROD);
      box.writeCredential("work", "sk-shared", PROD);
      box.wireOpencode("sk-shared");
      box.recordWired(PROD, "other");
      const configBefore = readFileSync(box.opencode, "utf8");
      const wiredBefore = readFileSync(box.cfg("wired.json"), "utf8");

      const r = await runCli(["logout", "--profile", "other"], { env: box.env });

      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stderr, /not the active profile.*left in place/);
      assert.equal(readFileSync(box.opencode, "utf8"), configBefore);
      assert.equal(readFileSync(box.cfg("wired.json"), "utf8"), wiredBefore);
      assert.equal(box.credentials().other, undefined);
      assert.equal(box.credentials().work.origin, "paste");
      assert.equal(box.credentials().default.origin, "paste");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("logout --profile keeps wiring when another profile's secret cannot be read", async () => {
    const box = sandbox("aiand-wired-logout-unreadable-other-");
    try {
      box.writeConfig({ default: {}, other: {} });
      box.writeCredential("default", "sk-default", PROD);
      box.writeCredential("other", "sk-other", PROD);
      // Remove default's secret while leaving its credentials.json entry.
      writeFileSync(
        box.cfg("credentials-plaintext.json"),
        `${JSON.stringify({ other: JSON.stringify({ access_token: "sk-other" }) })}\n`,
      );
      box.wireOpencode("sk-other");
      box.recordWired(PROD, "other");
      const configBefore = readFileSync(box.opencode, "utf8");
      const wiredBefore = readFileSync(box.cfg("wired.json"), "utf8");

      const r = await runCli(["logout", "--profile", "other"], { env: box.env });

      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stderr, /not the active profile.*left in place/);
      assert.equal(readFileSync(box.opencode, "utf8"), configBefore);
      assert.equal(readFileSync(box.cfg("wired.json"), "utf8"), wiredBefore);
      assert.equal(box.credentials().other, undefined);
      assert.equal(box.credentials().default.origin, "paste");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("logout --profile keeps wiring when wired origin disagrees with credential binding", async () => {
    const box = sandbox("aiand-wired-logout-origin-mismatch-");
    try {
      box.writeConfig({ default: {}, other: {} });
      box.writeCredential("default", "sk-default", PROD);
      box.writeCredential("other", "sk-other", STAGING);
      box.wireOpencode("sk-other");
      box.recordWired(PROD, "other");
      const configBefore = readFileSync(box.opencode, "utf8");
      const wiredBefore = readFileSync(box.cfg("wired.json"), "utf8");

      const r = await runCli(["logout", "--profile", "other"], { env: box.env });

      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stderr, /not the active profile.*left in place/);
      assert.equal(readFileSync(box.opencode, "utf8"), configBefore);
      assert.equal(readFileSync(box.cfg("wired.json"), "utf8"), wiredBefore);
      assert.equal(box.credentials().other, undefined);
      assert.equal(box.credentials().default.origin, "paste");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("logout --profile keeps wiring when AIAND_API_KEY matches the logged-out key", async () => {
    const box = sandbox("aiand-wired-logout-env-match-");
    try {
      box.writeConfig({ default: {}, other: {} });
      box.writeCredential("default", "sk-default", PROD);
      box.writeCredential("other", "sk-other", PROD);
      box.wireOpencode("sk-other");
      box.recordWired(PROD, "other");
      const configBefore = readFileSync(box.opencode, "utf8");
      const wiredBefore = readFileSync(box.cfg("wired.json"), "utf8");

      const r = await runCli(["logout", "--profile", "other"], {
        env: { ...box.env, AIAND_API_KEY: "sk-other" },
      });

      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stderr, /not the active profile.*left in place/);
      assert.equal(readFileSync(box.opencode, "utf8"), configBefore);
      assert.equal(readFileSync(box.cfg("wired.json"), "utf8"), wiredBefore);
      assert.equal(box.credentials().other, undefined);
      assert.equal(box.credentials().default.origin, "paste");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("logout --profile reports agent keys it cannot identify", async () => {
    const box = sandbox("aiand-wired-logout-unrecorded-");
    try {
      box.writeConfig({ default: {}, other: {} });
      box.writeCredential("default", "sk-default", PROD);
      box.writeCredential("other", "sk-other", PROD);
      box.wireOpencode("sk-other");

      const r = await runCli(["logout", "--profile", "other"], { env: box.env });

      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stderr, /not the active profile.*left in place/);
      assert.equal(box.bakedKey(), "sk-other");
      assert.equal(box.credentials().other, undefined);
      assert.equal(box.credentials().default.origin, "paste");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  test("logout --profile preserves a key rebaked to the active profile when wired.json is stale", async () => {
    const box = sandbox("aiand-wired-logout-stale-");
    try {
      box.writeConfig({ default: {}, work: {} });
      box.writeCredential("default", "sk-default", PROD);
      box.writeCredential("work", "sk-work", PROD);
      box.wireOpencode("sk-default");
      box.recordWired(PROD);

      const switched = await runCli(["config", "use", "work"], { env: box.env });
      assert.equal(switched.code, 0, switched.stderr);
      const configBefore = readFileSync(box.opencode, "utf8");
      const wiredBefore = readFileSync(box.cfg("wired.json"), "utf8");
      assert.equal(box.bakedKey(), "sk-work");
      assert.equal(box.wired().opencode.profile, "default");

      const loggedOut = await runCli(["logout", "--profile", "default", "--json"], {
        env: box.env,
      });

      assert.equal(loggedOut.code, 0, loggedOut.stderr);
      assert.deepEqual(JSON.parse(loggedOut.stdout), {
        version: 1,
        profile: "default",
        revoked: false,
        source: "pasted-key",
      });
      assert.equal(box.credentials().default, undefined);
      assert.equal(box.credentials().work.origin, "paste");
      assert.equal(readFileSync(box.opencode, "utf8"), configBefore);
      assert.ok(configBefore.includes("sk-work"));
      assert.equal(readFileSync(box.cfg("wired.json"), "utf8"), wiredBefore);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
});

describe("wired.json bookkeeping", () => {
  test("on records the profile's API origin and off forgets it", async () => {
    await withMockGateway(async ({ url }) => {
      const box = sandbox("aiand-wired-track-");
      try {
        box.writeConfig({ default: {} });
        const { agentOn, agentOff } = await import("../dist/agents/setup.js");
        const { AGENTS, registerAgent } = await import("../dist/agents/registry.js");
        const marker = join(box.dir, "fixture-state");
        registerAgent({
          id: "__wired_fixture__",
          label: "Wired Fixture",
          bin: "__wired_fixture__",
          install: { command: "", url: "" },
          detect: () => ({ installed: true, path: marker }),
          managedFiles: () => [marker],
          probe: async () => ({ active: false, model: null }),
          enable: async () => ({ model: "fixture", filesWritten: [marker] }),
          disable: async () => ({ stripped: true }),
        });
        const adapter = AGENTS.find((a) => a.id === "__wired_fixture__");
        await withEnv(
          {
            AIAND_CONFIG_DIR: box.cfg(""),
            AIAND_HOME: join(box.dir, "home"),
            AIAND_API_KEY: FAKE_API_KEY,
            AIAND_BASE_URL: `${url}/`,
          },
          async () => {
            await agentOn(adapter, {});
            const wired = JSON.parse(readFileSync(box.cfg("wired.json"), "utf8"));
            assert.equal(wired.__wired_fixture__.api_url, url);
            assert.equal(wired.__wired_fixture__.profile, "default");

            await agentOff(adapter);
            assert.deepEqual(JSON.parse(readFileSync(box.cfg("wired.json"), "utf8")), {});
          },
        );
      } finally {
        rmSync(box.dir, { recursive: true, force: true });
      }
    });
  });
});
