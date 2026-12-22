import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { describe } from "node:test";
import { pathToFileURL } from "node:url";
import {
  baseUrl,
  captureOutput,
  dir,
  MINTED_ACCESS_TOKEN,
  MINTED_REFRESH_TOKEN,
  registerAuthStub,
  state,
  stubBinding,
} from "./auth-stub.mjs";
import { BIN, cliEnv, runCli, waitFor } from "./helpers.mjs";

// `aiand login` replacing a profile's sign-in: the old minted key is revoked
// where it was issued, after the new tokens arrive and before they are
// stored, and never when the new sign-in fails. Runs the real command (dist
// build) against the stub server; no TTY here, so the command takes the
// device path and needs --force to replace.

const loginCommand = await import("../dist/commands/login.js");
const config = await import("../dist/config.js");
const replace = await import("../dist/auth/replace.js");
const authLogin = await import("../dist/auth/login.js");
const client = await import("../dist/api/client.js");
const errors = await import("../dist/cli/errors.js");
const readInertPolicy = async () => ({ settings: {}, sources: {} });

registerAuthStub();

async function seed(credential) {
  await config.saveCredential("default", { storage: "plaintext", ...credential });
}

/** A pre-0.8 sign-in: saveCredential always records a binding, so drop it. */
async function seedUnbound(credential) {
  await seed(credential);
  const path = join(dir, "credentials.json");
  const all = JSON.parse(readFileSync(path, "utf8"));
  delete all.default.bound_to;
  writeFileSync(path, `${JSON.stringify(all, null, 2)}\n`);
  assert.equal((await config.loadCredential("default")).bound_to, undefined);
}

async function login(argv) {
  const captured = captureOutput();
  try {
    await loginCommand.run(argv, readInertPolicy);
  } finally {
    captured.restore();
  }
  const stderr = captured.log.err.join("");
  assert.doesNotMatch(stderr, /aiand\.com\b(?!\/api-keys)/, "a test sign-in reached past the stub");
  return stderr;
}

/** A pre-0.8 agent snapshot holding `key`, as scrubKeyCopies finds them. */
function seedSnapshotCopy(key) {
  const stamp = join(dir, "snapshots", "codex", "20250101T000000Z");
  mkdirSync(stamp, { recursive: true });
  const copy = join(stamp, "config.toml");
  writeFileSync(copy, `api_key = "${key}"\n`);
  return copy;
}

/** A second issuer, to see where a revoke for the old binding is sent. */
async function otherIssuer() {
  const revocations = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if (req.url === "/auth/device/logout") {
        revocations.push(JSON.parse(raw || "{}").refresh_token ?? null);
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end("{}");
      }
      res.writeHead(404);
      res.end();
    });
  });
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    revocations,
    close: () => {
      server.closeAllConnections?.();
      server.close();
    },
  };
}

describe("login replacing a sign-in (serial)", { concurrency: 1 }, () => {
  test("an unbound sign-in in aiand's own config dir is revoked at the issuer config.json names", async () => {
    await seedUnbound({ access_token: "sk-old", refresh_token: "rt-old", origin: "device" });
    // aiand's config.json, no id yet (pre-0.8), naming the stub as the issuer.
    writeFileSync(
      join(dir, "config.json"),
      `${JSON.stringify({ profile: "default", profiles: { default: { apiUrl: stubBinding().api_url, authUrl: stubBinding().auth_url } } })}\n`,
    );

    await login(["--force"]);

    assert.equal((await config.loadCredential("default")).access_token, MINTED_ACCESS_TOKEN);
    assert.deepEqual(state.revocations, ["rt-old"]);
  });

  test("--force revokes the replaced minted key and stores the new one", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });

    const stderr = await login(["--force"]);

    const now = await config.loadCredential("default");
    assert.equal(now.access_token, MINTED_ACCESS_TOKEN);
    assert.equal(now.refresh_token, MINTED_REFRESH_TOKEN);
    assert.deepEqual(state.revocations, ["rt-old"], "only the old refresh token is revoked");
    assert.match(stderr, /Revoked the key this profile signed in with before/);
  });

  test("the revoke goes to the issuer the old sign-in recorded, not the new one", async () => {
    const other = await otherIssuer();
    try {
      await seed({
        access_token: "sk-old",
        refresh_token: "rt-old",
        origin: "device",
        bound_to: { auth_url: other.url, api_url: other.url },
      });

      await login(["--force"]);

      assert.deepEqual(other.revocations, ["rt-old"]);
      assert.deepEqual(state.revocations, [], "the new issuer never sees the old refresh token");
    } finally {
      other.close();
    }
  });

  test("--keep-remote replaces the sign-in and leaves the old key valid", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });

    const stderr = await login(["--force", "--keep-remote"]);

    assert.equal((await config.loadCredential("default")).access_token, MINTED_ACCESS_TOKEN);
    assert.deepEqual(state.revocations, []);
    assert.match(stderr, /still valid/);
  });

  test("a failed revoke off a terminal keeps the old sign-in and revokes the new key", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    state.rejectRefresh.push("rt-old");

    const captured = captureOutput();
    try {
      await assert.rejects(loginCommand.run(["--force"]), /Kept the existing sign-in/);
    } finally {
      captured.restore();
    }

    const kept = await config.loadCredential("default");
    assert.equal(kept.access_token, "sk-old");
    assert.equal(kept.refresh_token, "rt-old");
    assert.deepEqual(
      state.revocations,
      [MINTED_REFRESH_TOKEN],
      "the new key is revoked, not left orphaned",
    );
    assert.match(captured.log.err.join(""), /HTTP 500/);
  });

  test("the old key is revoked before the new sign-in is stored", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    let storedAtRevoke;
    state.onLogout = () => {
      storedAtRevoke = JSON.parse(readFileSync(join(dir, "credentials.json"), "utf8")).default;
    };
    try {
      await login(["--force"]);
    } finally {
      state.onLogout = null;
    }
    assert.ok(storedAtRevoke, "a revoke was sent");
    assert.notEqual(
      storedAtRevoke.access_token,
      MINTED_ACCESS_TOKEN,
      "the new sign-in was not stored yet",
    );
    assert.deepEqual(state.revocations, ["rt-old"]);
    assert.equal((await config.loadCredential("default")).access_token, MINTED_ACCESS_TOKEN);
  });

  test("a failed revoke prints the profile as one safe line", async () => {
    const profile = "old-profile\x1b[2J\nInjected";
    await config.saveCredential(profile, {
      storage: "plaintext",
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    state.rejectRefresh.push("rt-old");

    const captured = captureOutput();
    try {
      await assert.rejects(
        loginCommand.run(["--force", "--profile", profile], readInertPolicy),
        /Kept the existing sign-in for "old-profile Injected"/,
      );
    } finally {
      captured.restore();
    }
    const stderr = captured.log.err.join("");

    assert.doesNotMatch(stderr, /\x1b/);
    assert.ok(
      !stderr.includes("\nInjected"),
      `injected newline reached stderr: ${JSON.stringify(stderr)}`,
    );
    assert.match(stderr, /Could not revoke the key "old-profile Injected" signed in with before/);
  });

  test("a pasted key is replaced but never revoked", async () => {
    await seed({ access_token: "sk-pasted-old", origin: "paste", bound_to: stubBinding() });

    const stderr = await login(["--force"]);

    assert.equal((await config.loadCredential("default")).access_token, MINTED_ACCESS_TOKEN);
    assert.deepEqual(state.revocations, []);
    assert.match(stderr, /was pasted, so this CLI did not revoke it/);
  });

  test("a minted key with no refresh token is kept off a terminal, as a failed revoke is", async () => {
    await seed({ access_token: "sk-old", origin: "device", bound_to: stubBinding() });

    const captured = captureOutput();
    try {
      await assert.rejects(loginCommand.run(["--force"]), /Kept the existing sign-in/);
    } finally {
      captured.restore();
    }

    assert.equal((await config.loadCredential("default")).access_token, "sk-old");
    assert.deepEqual(state.revocations, [MINTED_REFRESH_TOKEN], "the new key is revoked");
    assert.match(captured.log.err.join(""), /No refresh token was stored/);
  });

  test("--keep-remote replaces a minted key that has no refresh token", async () => {
    await seed({ access_token: "sk-old", origin: "device", bound_to: stubBinding() });

    await login(["--force", "--keep-remote"]);

    assert.equal((await config.loadCredential("default")).access_token, MINTED_ACCESS_TOKEN);
    assert.deepEqual(state.revocations, []);
  });

  test("a failed sign-in keeps the old sign-in and revokes nothing", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    // Denied, not down: the revoke endpoint stays up, so a revoke sent too
    // early would land and show in state.revocations.
    state.tokenError = "access_denied";

    const captured = captureOutput();
    try {
      await assert.rejects(loginCommand.run(["--force"], readInertPolicy), /denied/i);
    } finally {
      captured.restore();
    }

    const kept = await config.loadCredential("default");
    assert.equal(kept.access_token, "sk-old");
    assert.equal(kept.refresh_token, "rt-old");
    assert.deepEqual(state.revocations, []);
  });

  test("an unbound sign-in beside another install's config.json is kept, not revoked", async () => {
    // Pre-0.8 shape: no bound_to, so the issuer would come from config.json,
    // and this one carries an id the marker does not: copied from elsewhere.
    await seedUnbound({ access_token: "sk-old", refresh_token: "rt-old", origin: "device" });
    writeFileSync(
      join(dir, "config.json"),
      `${JSON.stringify({ profile: "default", profiles: { default: { apiUrl: stubBinding().api_url, authUrl: stubBinding().auth_url } }, config_id: "0".repeat(32) })}\n`,
    );

    const captured = captureOutput();
    try {
      await assert.rejects(loginCommand.run(["--force"]), /Kept the existing sign-in/);
    } finally {
      captured.restore();
    }

    assert.equal((await config.loadCredential("default")).access_token, "sk-old");
    assert.deepEqual(state.revocations, [MINTED_REFRESH_TOKEN], "only the new key is revoked");
    assert.match(captured.log.err.join(""), /does not record where it was issued/);
  });

  test("a step that fails after the new sign-in is stored still revokes and scrubs the old key", async () => {
    const copy = seedSnapshotCopy("sk-test-old-0123456789");
    await seed({
      access_token: "sk-test-old-0123456789",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    // activateProfile writes config.json (an atomic rename) after the credential is saved.
    const original = fsp.rename;
    fsp.rename = async (from, to, ...rest) => {
      if (String(to).endsWith("config.json"))
        throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
      return original(from, to, ...rest);
    };
    syncBuiltinESMExports();
    const captured = captureOutput();
    try {
      await assert.rejects(loginCommand.run(["--force"], readInertPolicy), /no space left/);
    } finally {
      fsp.rename = original;
      syncBuiltinESMExports();
      captured.restore();
    }
    assert.equal((await config.loadCredential("default")).access_token, MINTED_ACCESS_TOKEN);
    assert.deepEqual(state.revocations, ["rt-old"]);
    assert.equal(existsSync(copy), false, "the old key's snapshot copy is scrubbed");
  });

  test("a kept sign-in leaves its key's snapshot copies alone", async () => {
    const copy = seedSnapshotCopy("sk-test-old-0123456789");
    await seed({
      access_token: "sk-test-old-0123456789",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    state.rejectRefresh.push("rt-old");
    const captured = captureOutput();
    try {
      await assert.rejects(loginCommand.run(["--force"]), /Kept the existing sign-in/);
    } finally {
      captured.restore();
    }
    assert.equal(existsSync(copy), true);
  });

  test("the re-read, the revoke and the save hold the refresh lock together", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    // A refresh elsewhere asks for the lock while the old key's revoke is in flight.
    let seenByRefresh;
    state.onLogout = () => {
      seenByRefresh ??= client.withRefreshLock(
        "default",
        async () => (await config.loadCredential("default")).access_token,
      );
    };
    try {
      await login(["--force"]);
    } finally {
      state.onLogout = null;
    }
    assert.equal(
      await seenByRefresh,
      MINTED_ACCESS_TOKEN,
      "the refresh got the lock only once the new sign-in was stored",
    );
  });

  test("the login command rechecks a rotation made at its replacement prompt", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    state.rejectRefresh.push("rt-old");

    // The real CLI entry point uses pipes in this test, so mark only this child
    // as interactive. SSH selects the device flow without opening a browser.
    const home = join(dir, "home");
    const preload = join(dir, "interactive.mjs");
    writeFileSync(
      preload,
      'Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });\n' +
        'Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });\n',
    );
    const child = spawn(process.execPath, [BIN, "login", "--force"], {
      env: cliEnv({
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href}`,
        AIAND_CONFIG_DIR: dir,
        AIAND_HOME: home,
        AIAND_BASE_URL: baseUrl,
        AIAND_AUTH_URL: baseUrl,
        AIAND_KEY_STORAGE: "plaintext",
        AIAND_API_KEY: undefined,
        AIAND_PROFILE: undefined,
        HOME: home,
        USERPROFILE: home,
        SSH_CONNECTION: "1",
        NO_UPDATE_CHECK: "1",
      }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code));
    });
    const timeout = setTimeout(() => child.kill(), 30_000);
    timeout.unref();
    try {
      await waitFor(
        () => stderr.includes("Replace the sign-in anyway?"),
        10_000,
        "the replacement prompt",
      );
      const lockFreeAtPrompt = await Promise.race([
        client.withRefreshLock("default", async () => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
      ]);
      assert.equal(lockFreeAtPrompt, true, "the real command does not prompt under the lock");

      // Another process rotates the stored sign-in while the question is open.
      await seed({
        access_token: "sk-rotated",
        refresh_token: "rt-rotated",
        origin: "device",
        bound_to: stubBinding(),
      });
      child.stdin.end("y\n");
      const code = await closed;
      assert.equal(code, 0, `exit ${code}: ${stderr}\n${stdout}`);
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await closed;
      }
    }

    assert.deepEqual(state.revocations, ["rt-rotated"]);
    assert.equal((await config.loadCredential("default")).access_token, MINTED_ACCESS_TOKEN);
    // This message comes from the re-run retirement decision, not the former
    // best-effort side revoke performed only after the user answered yes.
    assert.match(stderr, /Revoked the key this profile signed in with before\./);
  });

  test("a failed revoke names the profile without its control characters", async () => {
    const profile = "evil\x1b[2J";
    await config.saveCredential(profile, {
      storage: "plaintext",
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    state.rejectRefresh.push("rt-old");
    const captured = captureOutput();
    try {
      await assert.rejects(loginCommand.run(["--profile", profile, "--force"]));
    } finally {
      captured.restore();
    }
    const stderr = captured.log.err.join("");
    assert.match(stderr, /Could not revoke/);
    assert.equal(stderr.includes("\x1b[2J"), false);
  });

  test("a pasted key that is the stored key is saved without revoking it", async () => {
    await seed({
      access_token: "sk-test-same-0123456789",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    const replaced = await replace.noteReplacedSignIn(
      "default",
      await config.loadCredential("default"),
    );
    const captured = captureOutput();
    let result;
    try {
      result = await replace.retireBeforeSave(replaced, {
        accessToken: "sk-test-same-0123456789",
        binding: stubBinding(),
      });
    } finally {
      captured.restore();
    }
    assert.equal(result.outcome, "unchanged");
    assert.equal(result.failed, undefined);
    assert.deepEqual(state.revocations, []);
  });

  test("a token rotated during the sign-in is the one revoked", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    const replaced = await replace.noteReplacedSignIn(
      "default",
      await config.loadCredential("default"),
    );
    // Another process (Codex's key export) rotates the old sign-in while the browser waits.
    await seed({
      access_token: "sk-rotated",
      refresh_token: "rt-rotated",
      origin: "device",
      bound_to: stubBinding(),
    });
    const captured = captureOutput();
    let result;
    try {
      result = await replace.retireBeforeSave(replaced, {
        accessToken: "sk-new",
        refreshToken: "rt-new",
        binding: stubBinding(),
      });
    } finally {
      captured.restore();
    }
    assert.deepEqual(result, { outcome: "revoked", key: "sk-rotated" });
    assert.deepEqual(state.revocations, ["rt-rotated"]);
  });

  /** Another process rotates the session once, mid-sign-in, the first time `path` is requested. */
  function rotateElsewhereOn(path) {
    let rotated = false;
    state.beforeRequest = async (requested) => {
      if (rotated || requested !== path) return;
      rotated = true;
      await config.saveCredential("default", {
        storage: "plaintext",
        access_token: "sk-rotated",
        refresh_token: "rt-rotated",
        origin: "device",
        bound_to: stubBinding(),
      });
    };
  }

  /** Another process signs the profile out, without revoking, the first time `path` is requested. */
  function clearElsewhereOn(path) {
    let cleared = false;
    state.beforeRequest = async (requested) => {
      if (cleared || requested !== path) return;
      cleared = true;
      await config.clearCredential("default");
    };
  }

  /** `aiand login --force --with-token` in a child process, pasting the stub's accepted key. */
  function pasteWithToken() {
    return runCli(["login", "--force", "--with-token"], {
      env: cliEnv({
        AIAND_CONFIG_DIR: dir,
        AIAND_HOME: join(dir, "home"),
        AIAND_BASE_URL: baseUrl,
        AIAND_AUTH_URL: baseUrl,
        AIAND_KEY_STORAGE: "plaintext",
        AIAND_API_KEY: undefined,
        AIAND_PROFILE: undefined,
        NO_UPDATE_CHECK: "1",
        CI: "1",
      }),
      input: "sk-abc123\n",
    });
  }

  test("a login that overwrites a deleted sign-in still revokes the old key", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    clearElsewhereOn("/auth/device/code");

    await login(["--force"]);

    assert.equal((await config.loadCredential("default")).access_token, MINTED_ACCESS_TOKEN);
    assert.deepEqual(state.revocations, ["rt-old"]);
  });

  test("a paste that overwrites a deleted sign-in still revokes the old key", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    clearElsewhereOn("/api/user");

    const r = await pasteWithToken();

    assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
    assert.equal((await config.loadCredential("default")).access_token, "sk-abc123");
    assert.deepEqual(state.revocations, ["rt-old"]);
  });

  test("a login is not failed by a revoke the issuer refuses after a sign-out elsewhere", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    clearElsewhereOn("/auth/device/code");
    state.rejectRefresh = ["rt-old"];

    const stderr = await login(["--force"]);

    assert.equal((await config.loadCredential("default")).access_token, MINTED_ACCESS_TOKEN);
    assert.match(stderr, /Could not revoke/);
  });

  test("a device sign-in revokes the key a rotation elsewhere left in place of the old one", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    rotateElsewhereOn("/auth/device/code");

    await login(["--force"]);

    assert.equal((await config.loadCredential("default")).access_token, MINTED_ACCESS_TOKEN);
    assert.deepEqual(state.revocations, ["rt-rotated"]);
  });

  test("a paste that replaces a device login revokes the rotated key it overwrote", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    rotateElsewhereOn("/api/user");

    const r = await pasteWithToken();

    assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
    const now = await config.loadCredential("default");
    assert.equal(now.access_token, "sk-abc123");
    assert.equal(now.origin, "paste");
    assert.deepEqual(state.revocations, ["rt-rotated"]);
  });

  test("an unreadable store at revoke time falls back to the sign-in read when login started", async () => {
    const profile = "old-profile\x1b[2J\nInjected";
    await config.saveCredential(profile, {
      storage: "plaintext",
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    const replaced = await replace.noteReplacedSignIn(
      profile,
      await config.loadCredential(profile),
    );
    writeFileSync(join(dir, "credentials.json"), "{ not json");
    const captured = captureOutput();
    let result;
    try {
      result = await replace.retireBeforeSave(replaced, {
        accessToken: "sk-new",
        refreshToken: "rt-new",
        binding: stubBinding(),
      });
    } finally {
      captured.restore();
    }
    assert.equal(result.outcome, "revoked");
    assert.deepEqual(state.revocations, ["rt-old"]);
  });

  test("a failed revoke is reported to the caller, not decided where it happens", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    state.rejectRefresh.push("rt-old");
    const replaced = await replace.noteReplacedSignIn(
      "default",
      await config.loadCredential("default"),
    );
    const captured = captureOutput();
    let result;
    try {
      result = await replace.retireBeforeSave(replaced, {
        accessToken: "sk-new",
        refreshToken: "rt-new",
        binding: stubBinding(),
      });
    } finally {
      captured.restore();
    }
    assert.equal(result.outcome, "failed");
    assert.match(result.failed.question, /Replace the sign-in anyway/);
    assert.match(result.failed.keep.message, /Kept the existing sign-in/);
    assert.deepEqual(state.revocations, [], "nothing revoked yet: the caller decides");
  });

  describe("replaceAndSave", () => {
    const incoming = () => ({
      accessToken: "sk-test-new-0123456789",
      refreshToken: "rt-new",
      binding: stubBinding(),
    });
    const quiet = async (promise) => {
      const captured = captureOutput();
      try {
        return await promise;
      } finally {
        captured.restore();
      }
    };
    const keep = () => new Error("kept the old sign-in");
    const retirementDecision = (replaced, confirm) => async (current) => {
      const result = await replace.retireBeforeSave(replaced, current);
      if (!result.failed) return { kind: "save", retired: result.outcome === "revoked" };
      return { kind: "ask", keep: result.failed.keep, confirm };
    };

    test("asks with the refresh lock released, and saves on yes", async () => {
      let lockFreeWhileAsking = false;
      let decisions = 0;
      const saved = await authLogin.replaceAndSave(
        "default",
        incoming(),
        async () => {
          decisions++;
          if (decisions > 1) return { kind: "save", retired: false };
          return {
            kind: "ask",
            keep: keep(),
            confirm: async () => {
              lockFreeWhileAsking = await Promise.race([
                client.withRefreshLock("default", async () => true),
                new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
              ]);
              return true;
            },
          };
        },
        async () => "saved",
      );
      assert.equal(saved, "saved");
      assert.equal(decisions, 2);
      assert.equal(
        lockFreeWhileAsking,
        true,
        "another process could take the lock during the question",
      );
      assert.deepEqual(state.revocations, []);
    });

    test("a rotation while asking to replace the sign-in is retired before saving", async () => {
      await seed({
        access_token: "sk-old",
        refresh_token: "rt-old",
        origin: "device",
        bound_to: stubBinding(),
      });
      state.rejectRefresh.push("rt-old");
      const replaced = await replace.noteReplacedSignIn(
        "default",
        await config.loadCredential("default"),
      );
      let decisions = 0;
      let storedAtRevoke;
      const lockFreeAtPrompts = [];
      const decide = retirementDecision(replaced, async () => {
        lockFreeAtPrompts.push(
          await Promise.race([
            client.withRefreshLock("default", async () => true),
            new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
          ]),
        );
        await seed({
          access_token: "sk-rotated",
          refresh_token: "rt-rotated",
          origin: "device",
          bound_to: stubBinding(),
        });
        return true;
      });
      state.beforeRequest = async (path) => {
        if (path === "/auth/device/logout") {
          storedAtRevoke = await config.loadCredential("default");
        }
      };
      try {
        await quiet(
          authLogin.replaceAndSave(
            "default",
            incoming(),
            async (current) => {
              decisions++;
              return decide(current);
            },
            async () => {
              assert.equal((await config.loadCredential("default")).refresh_token, "rt-rotated");
              assert.deepEqual(state.revocations, ["rt-rotated"]);
              return config.saveCredential("default", {
                storage: "plaintext",
                access_token: "sk-test-new-0123456789",
                refresh_token: "rt-new",
                origin: "device",
                bound_to: stubBinding(),
              });
            },
          ),
        );
      } finally {
        state.beforeRequest = null;
      }
      assert.equal(decisions, 2, "the save decision is revalidated after a yes");
      assert.deepEqual(lockFreeAtPrompts, [true], "no prompt runs under the refresh lock");
      assert.equal(storedAtRevoke.refresh_token, "rt-rotated");
      assert.deepEqual(state.revocations, ["rt-rotated"]);
      assert.equal((await config.loadCredential("default")).access_token, "sk-test-new-0123456789");
    });

    test("no to the question keeps the old sign-in and revokes the new key", async () => {
      let saves = 0;
      await assert.rejects(
        authLogin.replaceAndSave(
          "default",
          incoming(),
          async () => ({
            kind: "ask",
            keep: keep(),
            confirm: async () => false,
          }),
          async () => saves++,
        ),
        /kept the old sign-in/,
      );
      assert.equal(saves, 0);
      assert.deepEqual(state.revocations, ["rt-new"]);
    });

    test("keep revokes the new key without asking", async () => {
      await assert.rejects(
        authLogin.replaceAndSave(
          "default",
          incoming(),
          async () => ({ kind: "keep", keep: keep() }),
          async () => "x",
        ),
        /kept the old sign-in/,
      );
      assert.deepEqual(state.revocations, ["rt-new"]);
    });

    test("a save that fails after the old key was retired revokes the new key and says so", async () => {
      const error = await quiet(
        authLogin
          .replaceAndSave(
            "default",
            incoming(),
            async () => ({ kind: "save", retired: true }),
            async () => {
              throw new Error("disk full");
            },
          )
          .then(
            () => assert.fail("the save failure must surface"),
            (e) => e,
          ),
      );
      assert.match(error.message, /disk full/);
      assert.match(error.message, /revoked/);
      assert.match(error.message, /not saved/);
      assert.match(error.hint, /aiand login --force/);
      assert.deepEqual(
        state.revocations,
        ["rt-new"],
        "no key is left live without a local way to revoke it",
      );
    });

    test("a save that fails after writing the secret leaves the new key unrevoked and reports partial save", async () => {
      await seed({
        access_token: "sk-old",
        refresh_token: "rt-old",
        origin: "device",
        bound_to: stubBinding(),
      });
      const original = fsp.rename;
      fsp.rename = async (from, to, ...rest) => {
        if (String(to).endsWith("credentials.json")) {
          throw Object.assign(new Error("disk full on rename"), { code: "ENOSPC" });
        }
        return original(from, to, ...rest);
      };
      syncBuiltinESMExports();
      let error;
      try {
        error = await quiet(
          authLogin
            .replaceAndSave(
              "default",
              incoming(),
              async () => ({ kind: "save", retired: true }),
              () =>
                config.saveCredential("default", {
                  storage: "plaintext",
                  access_token: "sk-test-new-0123456789",
                  refresh_token: "rt-new",
                  origin: "device",
                  bound_to: stubBinding(),
                }),
            )
            .then(
              () => assert.fail("the save failure must surface"),
              (e) => e,
            ),
        );
      } finally {
        fsp.rename = original;
        syncBuiltinESMExports();
      }
      assert.match(error.message, /was saved/);
      assert.match(error.message, /credentials\.json/);
      assert.match(error.hint, /partial/i);
      assert.match(error.hint, /not revoked/i);
      assert.deepEqual(state.revocations, []);
    });

    test("a new key that cannot be revoked is named in the error", async () => {
      state.rejectRefresh.push("rt-new");
      const error = await quiet(
        authLogin
          .replaceAndSave(
            "default",
            incoming(),
            async () => ({ kind: "keep", keep: keep() }),
            async () => "x",
          )
          .then(
            () => assert.fail("keep must reject"),
            (e) => e,
          ),
      );
      assert.match(error.message, /kept the old sign-in/);
      const told = `${error.message} ${error.hint ?? ""}`;
      assert.match(told, /new key .*was not revoked/);
      assert.ok(told.includes(config.maskKey("sk-test-new-0123456789")), told);
      assert.ok(told.includes(config.CONSOLE_KEYS_URL), told);
      assert.deepEqual(state.revocations, []);
    });

    test("Ctrl-C at the question revokes the new key and saves nothing", async () => {
      let saves = 0;
      await assert.rejects(
        quiet(
          authLogin.replaceAndSave(
            "default",
            incoming(),
            async () => ({
              kind: "ask",
              keep: keep(),
              confirm: async () => {
                throw errors.loginCancelled();
              },
            }),
            async () => saves++,
          ),
        ),
        /cancelled/i,
      );
      assert.equal(saves, 0);
      assert.deepEqual(state.revocations, ["rt-new"]);
    });

    test("a rotation while the question is open is revoked before the save", async () => {
      await seed({
        access_token: "sk-old",
        refresh_token: "rt-old",
        origin: "device",
        bound_to: stubBinding(),
      });
      state.rejectRefresh.push("rt-old");
      const replaced = await replace.noteReplacedSignIn(
        "default",
        await config.loadCredential("default"),
      );
      const saved = await quiet(
        authLogin.replaceAndSave(
          "default",
          incoming(),
          retirementDecision(replaced, async () => {
            // Codex's key export rotates the old sign-in while the user decides.
            await seed({
              access_token: "sk-rotated",
              refresh_token: "rt-rotated",
              origin: "device",
              bound_to: stubBinding(),
            });
            return true;
          }),
          async () => "saved",
        ),
      );
      assert.equal(saved, "saved");
      assert.deepEqual(state.revocations, ["rt-rotated"]);
    });

    test("a save failure after revoking a rotation during the question reports the revoked key", async () => {
      await seed({
        access_token: "sk-old",
        refresh_token: "rt-old",
        origin: "device",
        bound_to: stubBinding(),
      });
      state.rejectRefresh.push("rt-old");
      const replaced = await replace.noteReplacedSignIn(
        "default",
        await config.loadCredential("default"),
      );
      const error = await quiet(
        authLogin
          .replaceAndSave(
            "default",
            incoming(),
            retirementDecision(replaced, async () => {
              await seed({
                access_token: "sk-rotated",
                refresh_token: "rt-rotated",
                origin: "device",
                bound_to: stubBinding(),
              });
              return true;
            }),
            async () => {
              throw new Error("disk full with sk-test-secret-0123456789");
            },
          )
          .then(
            () => assert.fail("the save failure must surface"),
            (e) => e,
          ),
      );
      assert.match(error.message, /was revoked/);
      assert.match(error.message, /not saved/);
      assert.doesNotMatch(error.message, /sk-test-secret-0123456789/);
      assert.match(error.hint, /aiand login --force/);
      assert.deepEqual(state.revocations, ["rt-rotated", "rt-new"]);
    });

    test("a throwing beforeSave revokes the incoming key", async () => {
      await assert.rejects(
        quiet(
          authLogin.replaceAndSave(
            "default",
            incoming(),
            async () => {
              throw new Error("boom in beforeSave");
            },
            async () => assert.fail("save must not run"),
          ),
        ),
        /boom in beforeSave/,
      );
      assert.deepEqual(state.revocations, ["rt-new"]);
    });

    test("a partial save across issuers revokes and clears the new secret instead of pairing it with the old issuer", async () => {
      const other = await otherIssuer();
      try {
        await seed({
          access_token: "sk-old",
          refresh_token: "rt-old",
          origin: "device",
          bound_to: { auth_url: other.url, api_url: other.url },
        });
        const original = fsp.rename;
        fsp.rename = async (from, to, ...rest) => {
          if (String(to).endsWith("credentials.json")) {
            throw Object.assign(new Error("disk full on rename"), { code: "ENOSPC" });
          }
          return original(from, to, ...rest);
        };
        syncBuiltinESMExports();
        try {
          await assert.rejects(
            quiet(
              authLogin.replaceAndSave(
                "default",
                incoming(),
                async () => ({ kind: "save", retired: true }),
                () =>
                  config.saveCredential("default", {
                    storage: "plaintext",
                    access_token: "sk-test-new-0123456789",
                    refresh_token: "rt-new",
                    origin: "device",
                    bound_to: stubBinding(),
                  }),
              ),
            ),
            /not saved/,
          );
        } finally {
          fsp.rename = original;
          syncBuiltinESMExports();
        }
        assert.deepEqual(state.revocations, ["rt-new"]);
        assert.equal(await config.loadCredential("default"), null);
      } finally {
        other.close();
      }
    });

    // #77
    test("a failed save of the already-stored key to another issuer keeps the existing secret intact", async () => {
      const other = await otherIssuer();
      try {
        await seed({
          access_token: "sk-test-same-0123456789",
          refresh_token: "rt-old",
          origin: "device",
          bound_to: { auth_url: other.url, api_url: other.url },
        });
        await assert.rejects(
          quiet(
            authLogin.replaceAndSave(
              "default",
              {
                accessToken: "sk-test-same-0123456789",
                binding: stubBinding(),
                origin: "paste",
              },
              async () => ({ kind: "save", retired: false }),
              async () => {
                throw new Error("secret store read-only");
              },
            ),
          ),
          /secret store read-only/,
        );
        const kept = await config.loadCredential("default");
        assert.equal(kept?.access_token, "sk-test-same-0123456789");
        assert.equal(kept?.refresh_token, "rt-old");
        assert.deepEqual(state.revocations, []);
      } finally {
        other.close();
      }
    });

    // #77
    test("a partial save from paste to device on the same issuer revokes and clears the mismatched secret", async () => {
      await seed({
        access_token: "sk-pasted-old",
        origin: "paste",
        bound_to: stubBinding(),
      });
      const original = fsp.rename;
      fsp.rename = async (from, to, ...rest) => {
        if (String(to).endsWith("credentials.json")) {
          throw Object.assign(new Error("disk full on rename"), { code: "ENOSPC" });
        }
        return original(from, to, ...rest);
      };
      syncBuiltinESMExports();
      try {
        await assert.rejects(
          quiet(
            authLogin.replaceAndSave(
              "default",
              { ...incoming(), origin: "device" },
              async () => ({ kind: "save", retired: false }),
              () =>
                config.saveCredential("default", {
                  storage: "plaintext",
                  access_token: "sk-test-new-0123456789",
                  refresh_token: "rt-new",
                  origin: "device",
                  bound_to: stubBinding(),
                }),
            ),
          ),
          /disk full on rename/,
        );
      } finally {
        fsp.rename = original;
        syncBuiltinESMExports();
      }
      assert.deepEqual(state.revocations, ["rt-new"]);
      assert.equal(await config.loadCredential("default"), null);
    });

    // #77
    test("a partial save across storage tiers cleans up the new tier without deleting the old live secret", async () => {
      const secrets = await import("../dist/secrets.js");
      const prevStorage = process.env.AIAND_KEY_STORAGE;
      const original = fsp.rename;
      try {
        process.env.AIAND_KEY_STORAGE = "plaintext";
        await seed({
          access_token: "sk-pasted-old",
          origin: "paste",
          bound_to: stubBinding(),
        });
        process.env.AIAND_KEY_STORAGE = "file";
        fsp.rename = async (from, to, ...rest) => {
          if (String(to).endsWith("credentials.json")) {
            throw Object.assign(new Error("disk full on rename"), { code: "ENOSPC" });
          }
          return original(from, to, ...rest);
        };
        syncBuiltinESMExports();
        await assert.rejects(
          quiet(
            authLogin.replaceAndSave(
              "default",
              { ...incoming(), origin: "device" },
              async () => ({ kind: "save", retired: false }),
              () =>
                config.saveCredential("default", {
                  access_token: "sk-test-new-0123456789",
                  refresh_token: "rt-new",
                  origin: "device",
                  bound_to: stubBinding(),
                }),
            ),
          ),
          /disk full on rename/,
        );
      } finally {
        fsp.rename = original;
        syncBuiltinESMExports();
        if (prevStorage === undefined) delete process.env.AIAND_KEY_STORAGE;
        else process.env.AIAND_KEY_STORAGE = prevStorage;
      }
      assert.deepEqual(state.revocations, ["rt-new"]);
      assert.equal(
        await secrets.loadSecret("default", "file"),
        null,
        "new tier secret must be cleaned up",
      );
      assert.equal(
        (await config.loadCredential("default"))?.access_token,
        "sk-pasted-old",
        "previous live secret in the recorded tier stays intact",
      );
    });

    // #77
    test("a partial save into a corrupt credentials.json clears the newly written secret", async () => {
      const secrets = await import("../dist/secrets.js");
      writeFileSync(join(dir, "credentials.json"), "{ not json");
      await assert.rejects(
        quiet(
          authLogin.replaceAndSave(
            "default",
            { ...incoming(), origin: "device" },
            async () => ({ kind: "save", retired: false }),
            () =>
              config.saveCredential("default", {
                access_token: "sk-test-new-0123456789",
                refresh_token: "rt-new",
                origin: "device",
                bound_to: stubBinding(),
              }),
          ),
        ),
        /not valid JSON/,
      );
      assert.deepEqual(state.revocations, ["rt-new"]);
      assert.equal(await secrets.loadSecret("default", "plaintext"), null);
    });

    // #77
    test("a non-retired save failure redacts access keys, refresh tokens, and terminal controls", async () => {
      const error = await quiet(
        authLogin
          .replaceAndSave(
            "default",
            incoming(),
            async () => ({ kind: "save", retired: false }),
            async () => {
              throw new Error("write failed \x1b[2J sk-test-secret-0123456789 rt-new\nInjected");
            },
          )
          .then(
            () => assert.fail("save failure must surface"),
            (e) => e,
          ),
      );
      assert.doesNotMatch(error.message, /sk-test-secret-0123456789/);
      assert.doesNotMatch(error.message, /rt-new/);
      assert.doesNotMatch(error.message, /\x1b/);
      assert.ok(!error.message.includes("\n"));
      assert.deepEqual(state.revocations, ["rt-new"]);
    });
  });

  test("retireBeforeSave does not send an unbound replacement's refresh token to the previous issuer", async () => {
    const other = await otherIssuer();
    try {
      await seed({
        access_token: "sk-old",
        refresh_token: "rt-old",
        origin: "device",
        bound_to: { auth_url: other.url, api_url: other.url },
      });
      const replaced = await replace.noteReplacedSignIn(
        "default",
        await config.loadCredential("default"),
      );
      // Another process replaced the sign-in with an unbound credential beside an untrusted config.json.
      await seedUnbound({
        access_token: "sk-other",
        refresh_token: "rt-other",
        origin: "device",
      });
      writeFileSync(
        join(dir, "config.json"),
        `${JSON.stringify({ profile: "default", profiles: { default: { apiUrl: stubBinding().api_url, authUrl: stubBinding().auth_url } }, config_id: "0".repeat(32) })}\n`,
      );
      const captured = captureOutput();
      let result;
      try {
        result = await replace.retireBeforeSave(replaced, {
          accessToken: "sk-new",
          refreshToken: "rt-new",
          binding: stubBinding(),
        });
      } finally {
        captured.restore();
      }
      assert.equal(result.outcome, "unrevocable");
      assert.ok(result.failed, "must ask or keep rather than sending rt-other to the old issuer");
      assert.deepEqual(other.revocations, [], "previous issuer must never see rt-other");
      assert.deepEqual(state.revocations, []);
    } finally {
      other.close();
    }
  });

  test("retireBeforeSave does not treat an unreadable secret store as already cleared", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });
    const replaced = await replace.noteReplacedSignIn(
      "default",
      await config.loadCredential("default"),
    );
    // Corrupt the secret blob while keeping credentials.json intact (simulating a locked/unreadable store).
    writeFileSync(join(dir, "credentials.plaintext.json"), "{ not json");
    state.rejectRefresh.push("rt-old");
    const captured = captureOutput();
    let result;
    try {
      result = await replace.retireBeforeSave(replaced, {
        accessToken: "sk-new",
        refreshToken: "rt-new",
        binding: stubBinding(),
      });
    } finally {
      captured.restore();
    }
    assert.equal(result.outcome, "failed");
    assert.ok(
      result.failed,
      "a locked/unreadable secret store must not bypass the failed-revoke stop",
    );
  });

  test("without --force and no terminal, an existing sign-in is refused untouched", async () => {
    await seed({
      access_token: "sk-old",
      refresh_token: "rt-old",
      origin: "device",
      bound_to: stubBinding(),
    });

    const captured = captureOutput();
    try {
      await assert.rejects(loginCommand.run([], readInertPolicy), /already signed in/);
    } finally {
      captured.restore();
    }
    assert.equal((await config.loadCredential("default")).access_token, "sk-old");
    assert.deepEqual(state.revocations, []);
  });
});
