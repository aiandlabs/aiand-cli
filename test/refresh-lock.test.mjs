import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import fsp from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { after, before, describe } from "node:test";
import {
  captureStdio,
  waitFor,
  withEnv,
  withFetch,
  withTestEnv,
  writeConfigMarker,
} from "./helpers.mjs";

// The refresh-<profile> lock is held across a network call, a PowerShell start
// and a rebake. These pin the parts of that which keep two processes from
// rotating one refresh token (the server treats a reused one as theft).

const env = withTestEnv("aiand-refresh-lock-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = dir;
  process.env.AIAND_KEY_STORAGE = "plaintext";
  process.env.CI = "1";
  delete process.env.AIAND_API_KEY;
  delete process.env.AIAND_BASE_URL;
  delete process.env.AIAND_AUTH_URL;
  delete process.env.AIAND_PROFILE;
});

const { rotateTokens } = await import("../dist/api/device.js");
const { openSession, request } = await import("../dist/api/client.js");
const { logout } = await import("../dist/auth/logout.js");
const { logoutAll } = await import("../dist/auth/logout-all.js");
const { deviceLogin } = await import("../dist/auth/login.js");
const config = await import("../dist/config.js");

describe("rotateTokens", () => {
  let server;
  let url;
  before(async () => {
    // Accepts the request and never answers.
    server = createServer(() => {});
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  test("gives up on a server that never answers, so the refresh lock is released", async () => {
    const started = Date.now();
    await assert.rejects(() => rotateTokens(url, "rt-hung", { timeoutMs: 150 }), /Could not reach/);
    assert.ok(Date.now() - started < 5_000);
  });
});

describe("a rotation that finds the profile signed out", () => {
  test("does not resurrect it with the stale refresh token", async () => {
    const cfg = mkdtempSync(join(env.dir, "cfg-"));
    const origin = "http://127.0.0.1:9";
    await withEnv(
      {
        AIAND_CONFIG_DIR: cfg,
        AIAND_HOME: join(cfg, "home"),
        AIAND_BASE_URL: origin,
        AIAND_AUTH_URL: origin,
      },
      async () => {
        await config.saveCredential("default", {
          access_token: "sk-live",
          refresh_token: "rt-live",
          origin: "device",
          expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
          bound_to: { auth_url: origin, api_url: origin },
        });
        const session = await openSession(config.resolveProfile("default"));
        // Another process runs `aiand logout` while this session is live.
        await config.clearCredential("default");
        const posts = [];
        await withFetch(
          async (url, init) => {
            if (init?.method === "POST") posts.push(String(url));
            return new Response("{}", { status: 401 });
          },
          () =>
            assert.rejects(request(session, { path: "/api/user" }), { name: "NotLoggedInError" }),
        );
        assert.deepEqual(posts, [], "a refresh token for a signed-out profile was sent");
        assert.equal(await config.loadCredential("default"), null, "the profile stays signed out");
      },
    );
  });
});

test("sign-out waits for an in-flight refresh and cannot be signed back in by it", async () => {
  for (const kind of ["logout", "logoutAll"]) {
    const cfg = mkdtempSync(join(env.dir, `cfg-sign-out-${kind}-`));
    const origin = "http://127.0.0.1:9";
    const oldAccess = `sk-old-${kind}`;
    const oldRefresh = `rt-old-${kind}`;
    const newAccess = `sk-refreshed-${kind}`;
    const newRefresh = `rt-refreshed-${kind}`;
    await withEnv(
      {
        AIAND_CONFIG_DIR: cfg,
        AIAND_HOME: join(cfg, "home"),
        AIAND_BASE_URL: origin,
        AIAND_AUTH_URL: origin,
        AIAND_WIPE_OUTSIDE_HOME: "1",
      },
      async () => {
        writeConfigMarker(cfg);
        await config.saveCredential("default", {
          access_token: oldAccess,
          refresh_token: oldRefresh,
          origin: "device",
          sign_in_id: "signin-1",
          expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
          bound_to: { auth_url: origin, api_url: origin },
        });
        const session = await openSession(config.resolveProfile("default"));
        const tokenResponse = Promise.withResolvers();
        const tokenRequests = [];
        const revocations = [];
        let refreshedKeyUses = 0;
        const captured = captureStdio({ mute: true });
        try {
          await withFetch(
            async (url, init) => {
              const path = new URL(String(url)).pathname;
              if (path === "/auth/device/token") {
                tokenRequests.push(JSON.parse(String(init?.body)).refresh_token);
                await tokenResponse.promise;
                return Response.json({
                  access_token: newAccess,
                  refresh_token: newRefresh,
                  token_type: "Bearer",
                  expires_in: 3600,
                });
              }
              if (path === "/auth/device/logout") {
                revocations.push(JSON.parse(String(init?.body)).refresh_token);
                return Response.json({ ok: true });
              }
              const authorization = new Headers(init?.headers).get("Authorization");
              if (authorization === `Bearer ${newAccess}` && refreshedKeyUses++ === 0) {
                return Response.json({ id: "u1", email: "dev@example.com" });
              }
              return new Response("{}", { status: 401 });
            },
            async () => {
              const refreshing = request(session, { path: "/api/user" });
              await waitFor(() => tokenRequests.length === 1, "the in-flight token request");
              let signOutCompleted = false;
              const signingOut = (
                kind === "logout"
                  ? logout({ profile: "default", revoke: true })
                  : logoutAll({ force: true })
              ).then(() => {
                signOutCompleted = true;
              });

              // The token response is still held. A serialized sign-out must be
              // waiting on the refresh lock, not revoking the pre-refresh key.
              await new Promise((resolve) => setTimeout(resolve, 150));
              const waitedForRefresh = !signOutCompleted && revocations.length === 0;
              tokenResponse.resolve();
              const results = await Promise.allSettled([refreshing, signingOut]);
              assert.deepEqual(
                results.map((result) => result.status),
                ["fulfilled", "fulfilled"],
              );
              await new Promise((resolve) => setTimeout(resolve, 50));

              assert.equal(waitedForRefresh, true, `${kind} did not wait for the refresh lock`);
              assert.deepEqual(revocations, [newRefresh], `${kind} revoked a stale credential`);
              assert.equal(
                await config.loadCredential("default"),
                null,
                `${kind} succeeded before a later refresh saved the credential again`,
              );

              const tokenRequestCount = tokenRequests.length;
              await assert.rejects(() => request(session, { path: "/api/user" }), {
                name: "NotLoggedInError",
              });
              assert.equal(
                tokenRequests.length,
                tokenRequestCount,
                `${kind} let a later refresh spend the old refresh token`,
              );
              assert.deepEqual(tokenRequests, [oldRefresh]);
            },
          );
        } finally {
          tokenResponse.resolve();
          captured.restore();
          process.exitCode = 0;
        }
      },
    );
  }
});

test("device login waits for an in-flight rotation and preserves the fresh sign-in", async () => {
  const cfg = mkdtempSync(join(env.dir, "cfg-device-login-"));
  const origin = "http://127.0.0.1:9";
  const kind = "device-login";
  const oldAccess = `sk-old-${kind}`;
  const oldRefresh = "rt-old-device-login";
  const rotatedAccess = `sk-rotated-${kind}`;
  const rotatedRefresh = "rt-rotated-device-login";
  const freshAccess = `sk-fresh-${kind}`;
  const freshRefresh = "rt-fresh-device-login";
  await withEnv(
    {
      AIAND_CONFIG_DIR: cfg,
      AIAND_HOME: join(cfg, "home"),
      AIAND_BASE_URL: origin,
      AIAND_AUTH_URL: origin,
    },
    async () => {
      await config.saveCredential("default", {
        access_token: oldAccess,
        refresh_token: oldRefresh,
        origin: "device",
        expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
        bound_to: { auth_url: origin, api_url: origin },
      });
      const session = await openSession(config.resolveProfile("default"));
      const rotationResponse = Promise.withResolvers();
      const rotationRequests = [];
      let freshTokenRequests = 0;
      let freshIdentityRequests = 0;
      const captured = captureStdio({ mute: true });
      try {
        await withFetch(
          async (url, init) => {
            const path = new URL(String(url)).pathname;
            if (path === "/auth/device/code") {
              return Response.json({
                device_code: "device-code",
                user_code: "USER-CODE",
                verification_uri: "/activate",
                verification_uri_complete: "",
                expires_in: 600,
                interval: 0,
              });
            }
            if (path === "/auth/device/token") {
              const body = JSON.parse(String(init?.body));
              if (body.grant_type === "refresh_token") {
                rotationRequests.push(body.refresh_token);
                await rotationResponse.promise;
                return Response.json({
                  access_token: rotatedAccess,
                  refresh_token: rotatedRefresh,
                  token_type: "Bearer",
                  expires_in: 3600,
                });
              }
              freshTokenRequests++;
              return Response.json({
                access_token: freshAccess,
                refresh_token: freshRefresh,
                token_type: "Bearer",
                expires_in: 30 * 24 * 3600,
              });
            }
            if (path === "/api/user" || path === "/api/orgs") {
              const authorization = new Headers(init?.headers).get("Authorization");
              if (authorization === `Bearer ${oldAccess}`) {
                return Response.json({}, { status: 401 });
              }
              if (authorization === `Bearer ${freshAccess}`) {
                freshIdentityRequests++;
                return path === "/api/user"
                  ? Response.json({ id: "u1", email: "fresh@example.com" })
                  : Response.json([]);
              }
              if (authorization === `Bearer ${rotatedAccess}`) {
                return Response.json({ id: "u1", email: "rotated@example.com" });
              }
            }
            return Response.json({}, { status: 500 });
          },
          async () => {
            const refreshing = request(session, { path: "/api/user" });
            await waitFor(
              () => rotationRequests.length === 1,
              undefined,
              "the in-flight token request",
            );
            // The rotation holds the refresh lock from here on, so the next
            // attempt to take it is the sign-in's save asking to wait.
            const lockPath = join(cfg, "locks", "refresh-default");
            const realOpen = fsp.open;
            let signInWaitsOnLock = false;
            fsp.open = (path, flags, ...rest) => {
              if (String(path) === lockPath && flags === "wx") signInWaitsOnLock = true;
              return realOpen(path, flags, ...rest);
            };
            syncBuiltinESMExports();
            let signingIn;
            try {
              signingIn = deviceLogin({ profile: "default", sleep: async () => {} });
              await waitFor(
                () => signInWaitsOnLock,
                undefined,
                "the sign-in save to wait on the refresh lock",
              );
            } finally {
              fsp.open = realOpen;
              syncBuiltinESMExports();
            }
            assert.equal(freshTokenRequests, 1);
            assert.equal(freshIdentityRequests, 2);
            rotationResponse.resolve();
            const results = await Promise.allSettled([refreshing, signingIn]);
            assert.deepEqual(
              results.map((result) => result.status),
              ["fulfilled", "fulfilled"],
            );

            const stored = await config.loadCredential("default");
            assert.equal(stored.access_token, freshAccess);
            assert.equal(stored.refresh_token, freshRefresh);
            assert.match(stored.sign_in_id ?? "", /^[0-9a-f]{32}$/);
            assert.deepEqual(rotationRequests, [oldRefresh]);
          },
        );
      } finally {
        rotationResponse.resolve();
        captured.restore();
        process.exitCode = 0;
      }
    },
  );
});

test("a request retries with the current key after the profile changes sign-in", async () => {
  const cfg = mkdtempSync(join(env.dir, "cfg-replaced-login-"));
  const origin = "http://127.0.0.1:9";
  const binding = { auth_url: origin, api_url: origin };
  await withEnv(
    {
      AIAND_CONFIG_DIR: cfg,
      AIAND_HOME: join(cfg, "home"),
      AIAND_BASE_URL: origin,
      AIAND_AUTH_URL: origin,
    },
    async () => {
      await config.saveCredential("default", {
        access_token: "sk-previous",
        refresh_token: "rt-previous",
        expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
        origin: "device",
        bound_to: binding,
      });
      const session = await openSession(config.resolveProfile("default"));
      await config.saveCredential("default", {
        access_token: "sk-current",
        origin: "paste",
        bound_to: binding,
      });
      await withFetch(
        async (url, init) => {
          assert.equal(new URL(String(url)).pathname, "/api/user");
          return new Headers(init?.headers).get("Authorization") === "Bearer sk-current"
            ? Response.json({ email: "current@example.com" })
            : Response.json({}, { status: 401 });
        },
        async () => {
          const response = await request(session, { path: "/api/user" });
          assert.equal((await response.json()).email, "current@example.com");
          assert.equal((await config.loadCredential("default")).access_token, "sk-current");
        },
      );
    },
  );
});

test("a lock path left as a link to nothing is cleared instead of waited on forever", async (t) => {
  const { withFileLock } = await import("../dist/filelock.js");
  const dir = mkdtempSync(join(env.dir, "dangling-lock-"));
  const lockPath = join(dir, "locks", "refresh-default");
  const target = join(dir, "gone");
  await fsp.mkdir(join(dir, "locks"));
  try {
    await fsp.symlink(target, lockPath, "file");
  } catch (error) {
    if (process.platform === "win32" && (error.code === "EPERM" || error.code === "EACCES")) {
      t.skip("creating a symlink requires a privilege on Windows");
      return;
    }
    throw error;
  }

  let timer;
  const ran = await Promise.race([
    withFileLock(lockPath, async () => true),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), 2_000);
    }),
  ]);
  clearTimeout(timer);

  assert.equal(ran, true, "the lock was never taken");
  await assert.rejects(fsp.access(target), { code: "ENOENT" });
  await assert.rejects(fsp.lstat(lockPath), { code: "ENOENT" });
});
