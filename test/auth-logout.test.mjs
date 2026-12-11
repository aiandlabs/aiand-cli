import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import test, { describe } from "node:test";
import { captureOutput, cliStdout, registerAuthStub, state, stubBinding } from "./auth-stub.mjs";
import { plantKeychainStub, withEnv } from "./helpers.mjs";

// Behavioral tests through the real src/auth modules (dist build), against
// the localhost stub server in ./auth-stub.mjs.
// Sign-out: revoke, local clear, and baked-key teardown.

const authLogout = await import("../dist/auth/logout.js");
const config = await import("../dist/config.js");
const snapshot = await import("../dist/agents/snapshot.js");
const wired = await import("../dist/agents/wired.js");

registerAuthStub();

describe("auth logout integration (serial)", { concurrency: 1 }, () => {
  describe("logout (real modules, stub server)", () => {
    test("device-minted key is revoked through the real revoke endpoint", async () => {
      await config.saveCredential("default", {
        access_token: "sk-device",
        refresh_token: "rt-device",
        origin: "device",
        bound_to: stubBinding(),
        storage: "plaintext",
      });

      const captured = captureOutput();
      try {
        await authLogout.logout({ profile: "default" });
      } finally {
        captured.restore();
      }

      assert.deepEqual(state.revocations, ["rt-device"]);
      assert.equal(await config.loadCredential("default"), null);
    });

    test("pasted key is cleared locally and never revoked", async () => {
      await config.saveCredential("default", {
        access_token: "sk-paste",
        origin: "paste",
        storage: "plaintext",
      });

      const captured = captureOutput();
      try {
        await authLogout.logout({ profile: "default" });
      } finally {
        captured.restore();
      }
      assert.deepEqual(state.revocations, []);
      assert.equal(await config.loadCredential("default"), null);
    });

    test("a pasted key with --revoke is refused and the credential survives", async () => {
      await config.saveCredential("default", {
        access_token: "sk-paste",
        origin: "paste",
        storage: "plaintext",
      });

      const captured = captureOutput();
      try {
        await assert.rejects(
          authLogout.logout({ profile: "default", revoke: true }),
          /refusing to revoke/,
        );
      } finally {
        captured.restore();
      }
      assert.ok(await config.loadCredential("default"));
    });

    test("logout of a non-active profile strips its baked key", async () => {
      // The pasted key is baked under "other" while "default" stays active.
      const home = process.env.AIAND_HOME;
      const configPath = join(home, ".config", "opencode", "opencode.json");
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(
        configPath,
        `${JSON.stringify({
          $schema: "https://opencode.ai/config.json",
          provider: {
            aiand: {
              options: { baseURL: "https://api.aiand.com/v1", apiKey: "sk-other", "x-aiand": true },
            },
          },
          model: "aiand/m-default",
          theme: "dark",
        })}\n`,
      );
      await config.saveCredential("default", {
        access_token: "sk-default",
        origin: "paste",
        storage: "plaintext",
      });
      await config.saveCredential("other", {
        access_token: "sk-other",
        origin: "paste",
        storage: "plaintext",
      });
      await wired.recordWired("opencode", "other", "https://api.aiand.com");

      const captured = captureOutput();
      try {
        await authLogout.logout({ profile: "other" });
        assert.doesNotMatch(captured.log.err.join(""), /not the active profile.*left in place/);
      } finally {
        captured.restore();
      }

      assert.equal(await config.loadCredential("other"), null);
      assert.equal((await config.loadCredential("default"))?.access_token, "sk-default");
      assert.deepEqual(state.revocations, []);
      const raw = readFileSync(configPath, "utf8");
      assert.ok(!raw.includes("sk-other"));
      assert.deepEqual(JSON.parse(raw), {
        $schema: "https://opencode.ai/config.json",
        model: "aiand/m-default",
        theme: "dark",
      });
    });

    test("logout of the active profile still strips baked keys", async () => {
      const home = process.env.AIAND_HOME;
      const configPath = join(home, ".config", "opencode", "opencode.json");
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(
        configPath,
        `${JSON.stringify({
          provider: {
            aiand: {
              options: {
                baseURL: "https://api.aiand.com/v1",
                apiKey: "sk-device",
                "x-aiand": true,
              },
            },
          },
          model: "aiand/m-default",
        })}\n`,
      );
      await config.saveCredential("default", {
        access_token: "sk-device",
        refresh_token: "rt-device",
        origin: "device",
        bound_to: stubBinding(),
        storage: "plaintext",
      });

      const captured = captureOutput();
      try {
        await authLogout.logout({ profile: "default" });
        assert.ok(
          !captured.log.err.join("").includes("left in place"),
          "active-profile logout strips instead of warning",
        );
      } finally {
        captured.restore();
      }

      assert.deepEqual(state.revocations, ["rt-device"]);
      assert.equal(await config.loadCredential("default"), null);
      const cfg = JSON.parse(readFileSync(configPath, "utf8"));
      assert.ok(!("aiand" in (cfg.provider ?? {})));
      assert.ok(!readFileSync(configPath, "utf8").includes("sk-device"));
    });

    test("logout deletes snapshot copies that hold the logged-out key", async () => {
      const home = process.env.AIAND_HOME;
      const file = join(home, "leaky", "auth.json");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '{"aiand":{"key":"sk-device-leaky"}}\n');
      // An older aiand copied the wired file; the copy holds the key.
      await snapshot.snapshotFiles("leaky-agent", [file]);
      await config.saveCredential("default", {
        access_token: "sk-device-leaky",
        refresh_token: "rt-device",
        origin: "device",
        // Unbound, the revoke would go to the production auth URL, not the stub.
        bound_to: stubBinding(),
        storage: "plaintext",
      });
      const captured = captureOutput();
      try {
        await authLogout.logout({ profile: "default" });
      } finally {
        captured.restore();
      }
      const root = join(process.env.AIAND_CONFIG_DIR, "snapshots", "leaky-agent");
      for (const stamp of readdirSync(root)) {
        const dir = join(root, stamp);
        if (!statSync(dir).isDirectory()) continue;
        for (const name of readdirSync(dir)) {
          assert.ok(!readFileSync(join(dir, name), "utf8").includes("sk-device-leaky"));
        }
      }
      assert.deepEqual(state.revocations, ["rt-device"]);
    });

    test("a failed revoke keeps the whole sign-in for a retry, and strips nothing", async () => {
      const home = process.env.AIAND_HOME;
      const configPath = join(home, ".config", "opencode", "opencode.json");
      mkdirSync(dirname(configPath), { recursive: true });
      const wired = `${JSON.stringify({
        provider: {
          aiand: {
            options: { baseURL: "https://api.aiand.com/v1", apiKey: "sk-device", "x-aiand": true },
          },
        },
      })}\n`;
      writeFileSync(configPath, wired);
      await config.saveCredential("default", {
        access_token: "sk-device",
        refresh_token: "rt-device",
        origin: "device",
        bound_to: stubBinding(),
        storage: "plaintext",
      });
      state.deviceMode = "down";
      const captured = captureOutput();
      try {
        await assert.rejects(
          () => authLogout.logout({ profile: "default", revoke: true }),
          (error) =>
            /you are still signed in/.test(error.message) &&
            /--keep-remote/.test(error.hint) &&
            error.hint.includes("https://console.aiand.com/api-keys"),
        );
      } finally {
        captured.restore();
        state.deviceMode = "up";
      }
      assert.equal((await config.loadCredential("default")).refresh_token, "rt-device");
      assert.equal(readFileSync(configPath, "utf8"), wired, "nothing stripped");

      // The retry, once ai& answers, completes normally.
      const again = captureOutput();
      try {
        await authLogout.logout({ profile: "default", revoke: true });
      } finally {
        again.restore();
      }
      assert.deepEqual(state.revocations, ["rt-device"]);
      assert.equal(await config.loadCredential("default"), null);
    });

    test("--keep-remote forgets the sign-in without trying to revoke", async () => {
      await config.saveCredential("default", {
        access_token: "sk-device",
        refresh_token: "rt-device",
        origin: "device",
        bound_to: stubBinding(),
        storage: "plaintext",
      });
      state.deviceMode = "down";
      const captured = captureOutput();
      try {
        await authLogout.logout({ profile: "default", keepRemote: true });
      } finally {
        captured.restore();
        state.deviceMode = "up";
      }
      assert.deepEqual(state.revocations, []);
      assert.equal(await config.loadCredential("default"), null);
    });

    test("pasted and refresh-token-less logouts name the console page", async () => {
      await config.saveCredential("default", { access_token: "sk-paste", origin: "paste" });
      let captured = captureOutput();
      try {
        await authLogout.logout({ profile: "default" });
      } finally {
        captured.restore();
      }
      assert.match(cliStdout(captured), /still valid\. Revoke it at https:\/\/console\.aiand\.com/);

      await config.saveCredential("default", { access_token: "sk-no-rt", origin: "device" });
      captured = captureOutput();
      try {
        await authLogout.logout({ profile: "default" });
      } finally {
        captured.restore();
      }
      assert.match(cliStdout(captured), /No refresh token was stored/);
    });

    test("stored credential + AIAND_API_KEY still clears, then warns the Env key session remains", async () => {
      await config.saveCredential("default", {
        access_token: "sk-paste",
        origin: "paste",
        storage: "plaintext",
      });
      process.env.AIAND_API_KEY = "sk-env-12345";

      const captured = captureOutput();
      try {
        await authLogout.logout({ profile: "default" });
        assert.match(captured.log.err.join(""), /AIAND_API_KEY.*still applies until it is unset/);
        assert.match(captured.log.out.join(""), /Signed out/);
      } finally {
        captured.restore();
        delete process.env.AIAND_API_KEY;
      }

      assert.equal(await config.loadCredential("default"), null);
    });

    test("json not-signed-in emits JSON with no prose", async () => {
      delete process.env.AIAND_API_KEY;
      const captured = captureOutput();
      try {
        await authLogout.logout({ profile: "default", json: true });
        // Throws on any leading prose — the --json stdout contract.
        const parsed = JSON.parse(cliStdout(captured));
        assert.equal(parsed.profile, "default");
        assert.equal(parsed.revoked, false);
        assert.equal(parsed.signed_in, false);
        assert.ok(!("note" in parsed), "no Env-key note without the env var");
      } finally {
        captured.restore();
      }
    });

    test("json not-signed-in with AIAND_API_KEY includes the Env-key note", async () => {
      process.env.AIAND_API_KEY = "sk-env-12345";
      const captured = captureOutput();
      try {
        await authLogout.logout({ profile: "default", json: true });
        const parsed = JSON.parse(cliStdout(captured));
        assert.equal(parsed.profile, "default");
        assert.equal(parsed.revoked, false);
        assert.match(parsed.note ?? "", /AIAND_API_KEY.*unset/);
      } finally {
        captured.restore();
        delete process.env.AIAND_API_KEY;
      }
    });
  });

  describe("logout says what it could not remove", () => {
    /** A profile name with a bidi override and a C1 control in it. */
    const TRICKY = "w\u202eork\u0085x";

    test("--json escapes terminal controls in a profile name once signed out", async () => {
      await config.saveCredential(TRICKY, {
        access_token: "sk-paste",
        origin: "paste",
        storage: "plaintext",
      });
      const captured = captureOutput();
      try {
        await authLogout.logout({ profile: TRICKY, json: true });
      } finally {
        captured.restore();
      }
      const stdout = cliStdout(captured);
      assert.doesNotMatch(stdout, /[\u0085\u202e]/);
      assert.equal(JSON.parse(stdout).profile, TRICKY);
    });

    test("--json escapes terminal controls in a profile name that was not signed in", async () => {
      const captured = captureOutput();
      try {
        await authLogout.logout({ profile: TRICKY, json: true });
      } finally {
        captured.restore();
      }
      const stdout = cliStdout(captured);
      assert.doesNotMatch(stdout, /[\u0085\u202e]/);
      assert.equal(JSON.parse(stdout).profile, TRICKY);
    });

    test("a minted sign-in stored while logout waits for the lock is neither cleared nor left unrevocable", async () => {
      const { withRefreshLock } = await import("../dist/api/client.js");
      await config.saveCredential("default", {
        access_token: "sk-paste",
        origin: "paste",
        storage: "plaintext",
      });
      const captured = captureOutput();
      let outcome;
      try {
        let release;
        const held = new Promise((resolve) => {
          release = resolve;
        });
        let locked;
        const lockTaken = new Promise((resolve) => {
          locked = resolve;
        });
        const holder = withRefreshLock("default", async () => {
          locked();
          await held;
        });
        await lockTaken;
        const pending = authLogout.logout({ profile: "default" }).then(
          () => "resolved",
          (error) => error,
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
        // A device login in another process lands while logout waits.
        await config.saveCredential("default", {
          access_token: "sk-device-late",
          refresh_token: "rt-device-late",
          origin: "device",
          bound_to: stubBinding(),
          storage: "plaintext",
        });
        release();
        await holder;
        outcome = await pending;
      } finally {
        captured.restore();
      }
      const kept = await config.loadCredential("default");
      if (state.revocations.includes("rt-device-late")) {
        assert.equal(kept, null);
      } else {
        assert.ok(outcome instanceof Error, "logout must not report success");
        assert.equal(kept?.refresh_token, "rt-device-late", "the refresh token is still here");
      }
    });

    test("a fresh device login while logout waits on the lock is neither revoked nor cleared", async () => {
      const { withRefreshLock } = await import("../dist/api/client.js");
      const shared = {
        origin: "device",
        bound_to: stubBinding(),
        user: { id: "u1", email: "dev@example.com" },
        org: { id: "o1", name: "Acme" },
        storage: "plaintext",
      };
      await config.saveCredential("default", {
        ...shared,
        sign_in_id: "signin-1",
        access_token: "sk-device-1",
        refresh_token: "rt-device-1",
      });
      const captured = captureOutput();
      let outcome;
      try {
        const held = Promise.withResolvers();
        const lockTaken = Promise.withResolvers();
        const holder = withRefreshLock("default", async () => {
          lockTaken.resolve();
          await held.promise;
        });
        await lockTaken.promise;
        const pending = authLogout.logout({ profile: "default" }).then(
          () => "resolved",
          (error) => error,
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
        await config.saveCredential("default", {
          ...shared,
          sign_in_id: "signin-2",
          access_token: "sk-device-2",
          refresh_token: "rt-device-2",
        });
        held.resolve();
        await holder;
        outcome = await pending;
      } finally {
        captured.restore();
      }
      assert.ok(outcome instanceof Error, "logout must not report success");
      assert.match(outcome.message, /changed while signing out/);
      assert.deepEqual(state.revocations, [], "must not revoke the new sign-in");
      assert.equal((await config.loadCredential("default"))?.refresh_token, "rt-device-2");
    });

    test("a device login for another org while logout waits is neither revoked nor cleared", async () => {
      const { withRefreshLock } = await import("../dist/api/client.js");
      await config.saveCredential("default", {
        access_token: "sk-org-a",
        refresh_token: "rt-org-a",
        origin: "device",
        bound_to: stubBinding(),
        org: { id: "o1", name: "Acme" },
        storage: "plaintext",
      });
      const captured = captureOutput();
      let outcome;
      try {
        const held = Promise.withResolvers();
        const lockTaken = Promise.withResolvers();
        const holder = withRefreshLock("default", async () => {
          lockTaken.resolve();
          await held.promise;
        });
        await lockTaken.promise;
        const pending = authLogout.logout({ profile: "default" }).then(
          () => "resolved",
          (error) => error,
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
        await config.saveCredential("default", {
          access_token: "sk-org-b",
          refresh_token: "rt-org-b",
          origin: "device",
          bound_to: stubBinding(),
          org: { id: "o2", name: "Beta" },
          storage: "plaintext",
        });
        held.resolve();
        await holder;
        outcome = await pending;
      } finally {
        captured.restore();
      }
      assert.ok(outcome instanceof Error);
      assert.match(outcome.message, /changed while signing out/);
      assert.deepEqual(state.revocations, []);
      assert.equal((await config.loadCredential("default"))?.refresh_token, "rt-org-b");
    });

    test("a different pasted key stored while logout waits is not cleared", async () => {
      const { withRefreshLock } = await import("../dist/api/client.js");
      await config.saveCredential("default", {
        access_token: "sk-paste-old",
        origin: "paste",
        storage: "plaintext",
      });
      const captured = captureOutput();
      let outcome;
      try {
        const held = Promise.withResolvers();
        const lockTaken = Promise.withResolvers();
        const holder = withRefreshLock("default", async () => {
          lockTaken.resolve();
          await held.promise;
        });
        await lockTaken.promise;
        const pending = authLogout.logout({ profile: "default" }).then(
          () => "resolved",
          (error) => error,
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
        await config.saveCredential("default", {
          access_token: "sk-paste-new",
          origin: "paste",
          storage: "plaintext",
        });
        held.resolve();
        await holder;
        outcome = await pending;
      } finally {
        captured.restore();
      }
      assert.ok(outcome instanceof Error);
      assert.match(outcome.message, /changed while signing out/);
      assert.equal((await config.loadCredential("default"))?.access_token, "sk-paste-new");
    });

    test("a sign-in recorded in a keychain this machine cannot reach still signs out", async () => {
      await withEnv({ AIAND_KEY_STORAGE: "file" }, async () => {
        await config.saveCredential("default", {
          access_token: "sk-shared-config",
          origin: "paste",
        });
      });
      // credentials.json came from a machine whose keychain held the key.
      const credentialsFile = join(process.env.AIAND_CONFIG_DIR, "credentials.json");
      const all = JSON.parse(readFileSync(credentialsFile, "utf8"));
      all.default.storage = "keychain";
      writeFileSync(credentialsFile, JSON.stringify(all));
      assert.equal((await config.loadCredential("default"))?.access_token, "sk-shared-config");

      const captured = captureOutput();
      try {
        await authLogout.logout({ profile: "default", json: true });
      } finally {
        captured.restore();
      }
      assert.equal(JSON.parse(cliStdout(captured)).profile, "default");
      assert.equal((await config.loadAllCredentials()).default, undefined);
    });

    /** A key in the stub keychain, baked into OpenCode for the active profile. */
    const seedKeychainSignIn = async (
      credential = { access_token: "sk-kc-paste", origin: "paste" },
    ) => {
      const bin = join(process.env.AIAND_CONFIG_DIR, "keychain-bin");
      plantKeychainStub(bin);
      const keychainEnv = {
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        AIAND_TEST_KEYCHAIN_DIR: join(process.env.AIAND_CONFIG_DIR, "keychain"),
      };
      await withEnv({ ...keychainEnv, AIAND_KEY_STORAGE: "keychain" }, async () => {
        await config.saveCredential("default", credential);
      });
      assert.equal((await config.loadAllCredentials()).default.storage, "keychain");
      await config.saveConfig({ profile: "default", profiles: { default: {} } });
      const configPath = join(process.env.AIAND_HOME, ".config", "opencode", "opencode.json");
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(
        configPath,
        `${JSON.stringify({
          provider: {
            aiand: {
              options: {
                baseURL: "https://api.aiand.com/v1",
                apiKey: credential.access_token,
                "x-aiand": true,
              },
            },
          },
        })}\n`,
      );
      return { keychainEnv, configPath };
    };

    const logoutRejects = async (options, check) => {
      const captured = captureOutput();
      try {
        await assert.rejects(authLogout.logout({ profile: "default", ...options }), (error) => {
          check(error);
          return true;
        });
      } finally {
        captured.restore();
      }
      assert.doesNotMatch(cliStdout(captured), /Signed out|not signed in/);
    };

    const logoutSucceeds = async (options) => {
      const captured = captureOutput();
      try {
        await authLogout.logout({ profile: "default", ...options });
      } finally {
        captured.restore();
      }
      assert.equal(await config.loadCredential("default"), null);
      assert.equal((await config.loadAllCredentials()).default, undefined);
    };

    test("a keychain that will not delete the key fails logout, keeps the sign-in, still strips agents", {
      skip: process.platform === "win32",
    }, async () => {
      const { keychainEnv, configPath } = await seedKeychainSignIn();
      await withEnv({ ...keychainEnv, AIAND_TEST_KEYCHAIN_FAIL: "delete" }, () =>
        logoutRejects({}, (error) => {
          assert.match(error.message, /still in the OS keychain/);
          assert.match(error.hint ?? "", /--keep-remote/);
        }),
      );
      assert.ok((await config.loadAllCredentials()).default, "the sign-in is kept for a retry");
      assert.doesNotMatch(readFileSync(configPath, "utf8"), /sk-kc-paste/);
      await withEnv(keychainEnv, () => logoutSucceeds({ keepRemote: true }));
    });

    test("a device key revoked on the server whose local delete fails says the revoked key is still stored", {
      skip: process.platform === "win32",
    }, async () => {
      const { keychainEnv, configPath } = await seedKeychainSignIn({
        access_token: "sk-kc-device",
        refresh_token: "rt-kc-device",
        origin: "device",
        bound_to: stubBinding(),
      });
      await withEnv({ ...keychainEnv, AIAND_TEST_KEYCHAIN_FAIL: "delete" }, () =>
        logoutRejects({}, (error) => {
          assert.match(
            error.message,
            /revoked on the server.*revoked key is still stored in the OS keychain/,
          );
          assert.doesNotMatch(error.message, /still signed in here/);
          assert.match(error.hint ?? "", /Unlock the keychain/);
          assert.match(error.hint ?? "", /--keep-remote/);
        }),
      );
      assert.deepEqual(state.revocations, ["rt-kc-device"]);
      assert.ok((await config.loadAllCredentials()).default, "the sign-in is kept for a retry");
      assert.doesNotMatch(readFileSync(configPath, "utf8"), /sk-kc-device/);
      await withEnv(keychainEnv, () => logoutSucceeds({ keepRemote: true }));
    });

    test("a locked keychain is reported, never called signed out", {
      skip: process.platform === "win32",
    }, async () => {
      const { keychainEnv } = await seedKeychainSignIn();
      const locked = { ...keychainEnv, AIAND_TEST_KEYCHAIN_FAIL: "locked" };
      await withEnv(locked, () =>
        logoutRejects({}, (error) => {
          assert.match(error.message, /Could not read the stored sign-in/);
          assert.match(error.hint ?? "", /Unlock the keychain/);
          assert.doesNotMatch(
            error.hint ?? "",
            /--keep-remote/,
            "--keep-remote fails while the recorded keychain is locked",
          );
        }),
      );
      await withEnv(locked, () =>
        logoutRejects({ keepRemote: true }, (error) => {
          assert.match(error.message, /still in the OS keychain/);
        }),
      );
      assert.ok((await config.loadAllCredentials()).default, "the sign-in is kept for a retry");
      await withEnv(keychainEnv, () => logoutSucceeds({}));
    });

    test("an unreadable non-keychain sign-in offers --keep-remote and forgets it on retry", async () => {
      const credentialsFile = join(process.env.AIAND_CONFIG_DIR, "credentials.json");
      writeFileSync(
        credentialsFile,
        `${JSON.stringify({
          default: { origin: "device", bound_to: stubBinding(), storage: "plaintext" },
        })}\n`,
      );
      await logoutRejects({}, (error) => {
        assert.match(error.message, /Could not read the stored sign-in/);
        assert.doesNotMatch(error.message, /keychain locked/);
        assert.match(error.hint ?? "", /--keep-remote/);
      });
      assert.ok((await config.loadAllCredentials()).default, "kept until --keep-remote");
      await logoutSucceeds({ keepRemote: true });
    });
  });
});
