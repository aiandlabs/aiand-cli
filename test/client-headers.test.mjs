import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { refreshOnce } from "../dist/api/refresh-lock.js";
import { withEnv, withFetch, withTestEnv } from "./helpers.mjs";

withTestEnv("aiand-client-headers-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = dir;
  // Env key wins in openSession; refresh-grant tests need the stored credential.
  delete process.env.AIAND_API_KEY;
});

const client = await import("../dist/api/client.js");
const config = await import("../dist/config.js");
const { publicRequest, request, openSession } = client;
const { startDeviceAuthorization, verificationUrl } = await import("../dist/api/device.js");

/** Stored device credential on stub gateway/auth origins (every fetch is stubbed). */
const REFRESH_ENV = {
  AIAND_BASE_URL: "https://api.example.test",
  AIAND_AUTH_URL: "https://auth.example.test",
  AIAND_KEY_STORAGE: "plaintext",
};
/** Where those stored credentials were issued, as credentials.json records it. */
const REFRESH_BINDING = {
  auth_url: REFRESH_ENV.AIAND_AUTH_URL,
  api_url: REFRESH_ENV.AIAND_BASE_URL,
};

test("publicRequest preserves Headers and tuple Authorization", async () => {
  /** @type {Headers | undefined} */
  let seen;
  await withFetch(
    async (_url, init) => {
      seen = new Headers(init.headers);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
    async () => {
      await publicRequest("https://example.test/api", {
        headers: new Headers({ Authorization: "Bearer from-headers" }),
      });
      assert.equal(seen.get("Authorization"), "Bearer from-headers");
      assert.equal(seen.get("Accept"), "application/json");

      await publicRequest("https://example.test/api", {
        headers: [["Authorization", "Bearer from-tuples"]],
      });
      assert.equal(seen.get("Authorization"), "Bearer from-tuples");
    },
  );
});

test("JSON POST callers set application/json; FormData and URLSearchParams do not", async () => {
  /** @type {Headers | undefined} */
  let seen;
  await withFetch(
    async (_url, init) => {
      seen = new Headers(init.headers);
      return new Response(
        JSON.stringify({
          device_code: "dc",
          user_code: "uc",
          verification_uri: "/v",
          verification_uri_complete: "/v",
          expires_in: 60,
          interval: 1,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
    async () => {
      await startDeviceAuthorization("https://example.test");
      assert.equal(seen.get("Content-Type"), "application/json");

      await publicRequest("https://example.test/form", {
        method: "POST",
        body: new FormData(),
      });
      assert.notEqual(seen.get("Content-Type"), "application/json");
      assert.equal(seen.has("Content-Type"), false);

      await publicRequest("https://example.test/params", {
        method: "POST",
        body: new URLSearchParams({ a: "1" }),
      });
      assert.notEqual(seen.get("Content-Type"), "application/json");
      assert.equal(seen.has("Content-Type"), false);
    },
  );
});

test("network failure hint mentions --base-url", async () => {
  await withFetch(
    async () => {
      throw new Error("ECONNREFUSED");
    },
    async () => {
      await assert.rejects(publicRequest("https://example.test/api/user"), (error) => {
        assert.match(error.hint, /--base-url/);
        assert.ok(!/--env/.test(error.hint ?? ""));
        return true;
      });
    },
  );
});

test("two overlapping 401s send exactly one refresh_token grant", async () => {
  const cfg = process.env.AIAND_CONFIG_DIR;
  writeFileSync(
    join(cfg, "credentials.json"),
    `${JSON.stringify({
      default: {
        origin: "device",
        bound_to: REFRESH_BINDING,
        expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
        storage: "plaintext",
      },
    })}\n`,
  );
  writeFileSync(
    join(cfg, "credentials-plaintext.json"),
    `${JSON.stringify({
      default: JSON.stringify({
        access_token: "sk-stale",
        refresh_token: "rt-stale",
      }),
    })}\n`,
  );
  let refreshGrants = 0;

  await withEnv(REFRESH_ENV, () =>
    withFetch(
      async (url, init) => {
        const path = new URL(url).pathname;
        if (path === "/auth/device/token") {
          refreshGrants += 1;
          await new Promise((resolve) => setTimeout(resolve, 30));
          return new Response(
            JSON.stringify({
              access_token: "sk-new",
              refresh_token: "rt-new",
              token_type: "Bearer",
              expires_in: 2592000,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const auth = new Headers(init?.headers).get("Authorization");
        if (auth === "Bearer sk-new") {
          if (path === "/api/user") {
            return new Response(JSON.stringify({ id: "u1", email: "ok@example.com" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (path === "/api/orgs") {
            return new Response(JSON.stringify([{ id: "org_1", name: "Org" }]), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
        }
        return new Response("{}", { status: 401 });
      },
      async () => {
        const profile = config.resolveProfile("default");
        const session = await openSession(profile);
        await Promise.all([
          request(session, { path: "/api/user" }),
          request(session, { path: "/api/orgs" }),
        ]);
        assert.equal(refreshGrants, 1);
      },
    ),
  );
});

function staleCredentials() {
  const cfg = process.env.AIAND_CONFIG_DIR;
  writeFileSync(
    join(cfg, "credentials.json"),
    `${JSON.stringify({
      default: {
        origin: "device",
        bound_to: REFRESH_BINDING,
        expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
        storage: "plaintext",
      },
    })}\n`,
  );
  writeFileSync(
    join(cfg, "credentials-plaintext.json"),
    `${JSON.stringify({ default: JSON.stringify({ access_token: "sk-stale", refresh_token: "rt-stale" }) })}\n`,
  );
}

const renewedTokens = () =>
  new Response(
    JSON.stringify({
      access_token: "sk-new",
      refresh_token: "rt-new",
      token_type: "Bearer",
      expires_in: 2592000,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

test("a 401 that arrives after another request renewed the login retries without a new grant", async () => {
  staleCredentials();
  let refreshGrants = 0;
  const renewed = Promise.withResolvers();
  await withEnv(REFRESH_ENV, () =>
    withFetch(
      async (url, init) => {
        const path = new URL(url).pathname;
        if (path === "/auth/device/token") {
          refreshGrants += 1;
          return renewedTokens();
        }
        if (new Headers(init?.headers).get("Authorization") === "Bearer sk-new") {
          if (path === "/api/user") renewed.resolve();
          return Response.json({ path });
        }
        // The second request's 401 arrives only after the first one renewed.
        if (path === "/api/orgs") await renewed.promise;
        return new Response("{}", { status: 401 });
      },
      async () => {
        const session = await openSession(config.resolveProfile("default"));
        const replies = await Promise.all([
          request(session, { path: "/api/user" }),
          request(session, { path: "/api/orgs" }),
        ]);
        assert.deepEqual(await Promise.all(replies.map((reply) => reply.json())), [
          { path: "/api/user" },
          { path: "/api/orgs" },
        ]);
        assert.equal(refreshGrants, 1);
      },
    ),
  );
});

test("a session that ends once the refresh lock is taken sends no refresh grant", async () => {
  staleCredentials();
  const lock = join(process.env.AIAND_CONFIG_DIR, "locks", "refresh-default");
  const controller = new AbortController();
  const { signal } = controller;
  const check = signal.throwIfAborted.bind(signal);
  // End the session right after this process takes the lock.
  signal.throwIfAborted = () => {
    check();
    if (existsSync(lock)) controller.abort();
  };
  let refreshGrants = 0;
  await withEnv(REFRESH_ENV, () =>
    withFetch(
      async (url) => {
        if (new URL(url).pathname === "/auth/device/token") {
          refreshGrants += 1;
          return renewedTokens();
        }
        return new Response("{}", { status: 401 });
      },
      async () => {
        const session = await openSession(config.resolveProfile("default"));
        await assert.rejects(request(session, { path: "/api/user", sessionSignal: signal }), {
          name: "AbortError",
        });
        assert.equal(refreshGrants, 0);
        assert.equal(existsSync(lock), false);
      },
    ),
  );
});

test("if the session waiting for the refresh lock exits, remaining callers refresh once", async () => {
  const controller = new AbortController();
  const login = { token: "renewed", credential: { access_token: "renewed" } };
  let rotations = 0;
  const rotate = async () => {
    rotations++;
    return login;
  };
  const closing = refreshOnce(
    "waiting",
    async () => assert.fail("session closed"),
    controller.signal,
  );
  const first = refreshOnce("waiting", rotate);
  const second = refreshOnce("waiting", rotate, new AbortController().signal);
  controller.abort();
  await Promise.all([
    assert.rejects(closing, { name: "AbortError" }),
    first.then((result) => assert.equal(result, login)),
    second.then((result) => assert.equal(result, login)),
  ]);
  assert.equal(rotations, 1);
});

test("a session can stop waiting for another caller without interrupting its refresh", {
  timeout: 5000,
}, async () => {
  const controller = new AbortController();
  const ready = Promise.withResolvers();
  const active = refreshOnce("joining", () => ready.promise);
  const duplicate = async () => assert.fail("already refreshing");
  const joining = refreshOnce("joining", duplicate, controller.signal);
  const remaining = refreshOnce("joining", duplicate, new AbortController().signal);
  controller.abort();
  try {
    await assert.rejects(joining, { name: "AbortError" });
  } finally {
    ready.resolve({ token: "renewed", credential: { access_token: "renewed" } });
  }
  assert.equal(await remaining, await active);
});

test("a failed refresh is shared even if its session closes during the grant", async () => {
  const controller = new AbortController();
  const failure = new Error("try again later");
  const active = refreshOnce(
    "failure",
    async () => {
      controller.abort();
      throw failure;
    },
    controller.signal,
  );
  const joining = refreshOnce("failure", async () => assert.fail("must not retry a failed grant"));
  await Promise.all([assert.rejects(active, failure), assert.rejects(joining, failure)]);
});

test("an expiring key another process already rotated is reused, not rotated again", async () => {
  const cfg = process.env.AIAND_CONFIG_DIR;
  const credentials = (token, days) => {
    writeFileSync(
      join(cfg, "credentials.json"),
      `${JSON.stringify({
        default: {
          origin: "device",
          bound_to: REFRESH_BINDING,
          expires_at: Math.floor(Date.now() / 1000) + days * 24 * 3600,
          storage: "plaintext",
        },
      })}\n`,
    );
    writeFileSync(
      join(cfg, "credentials-plaintext.json"),
      `${JSON.stringify({ default: JSON.stringify({ access_token: token, refresh_token: `rt-${token}` }) })}\n`,
    );
  };
  credentials("sk-expiring", 1);
  const lock = join(cfg, "locks", "refresh-default");
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, "");
  let refreshGrants = 0;

  await withEnv(REFRESH_ENV, () =>
    withFetch(
      async () => {
        refreshGrants += 1;
        return new Response("{}", { status: 400 });
      },
      async () => {
        const opening = openSession(config.resolveProfile("default"));
        await new Promise((resolve) => setTimeout(resolve, 100));
        credentials("sk-rotated", 30);
        rmSync(lock);
        const session = await opening;
        assert.equal(session.token, "sk-rotated");
        assert.equal(refreshGrants, 0);
      },
    ),
  );
});

test("a padded env key or stored key wires trimmed", async () => {
  const cfg = process.env.AIAND_CONFIG_DIR;
  const credentials = (token) => {
    writeFileSync(
      join(cfg, "credentials.json"),
      `${JSON.stringify({
        default: {
          origin: "device",
          bound_to: REFRESH_BINDING,
          expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
          storage: "plaintext",
        },
      })}\n`,
    );
    writeFileSync(
      join(cfg, "credentials-plaintext.json"),
      `${JSON.stringify({ default: JSON.stringify({ access_token: token, refresh_token: `rt-${token}` }) })}\n`,
    );
  };
  credentials("sk-padded");
  await withEnv(
    {
      ...REFRESH_ENV,
      AIAND_API_KEY: "  sk-env-padded  ",
      AIAND_ALLOW_KEY_TO: REFRESH_ENV.AIAND_BASE_URL,
    },
    async () => {
      const session = await openSession(config.resolveProfile("default"));
      assert.equal(session.token, "sk-env-padded", "the env key wires trimmed");
    },
  );
  delete process.env.AIAND_API_KEY;
  await withEnv(REFRESH_ENV, async () => {
    const session = await openSession(config.resolveProfile("default"));
    assert.equal(session.token, "sk-padded", "the stored key wires trimmed");
  });
});

test("staggered second 401 reloads persisted refresh_token after first rotation", async () => {
  const cfg = process.env.AIAND_CONFIG_DIR;
  writeFileSync(
    join(cfg, "credentials.json"),
    `${JSON.stringify({
      default: {
        origin: "device",
        bound_to: REFRESH_BINDING,
        expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
        storage: "plaintext",
      },
    })}\n`,
  );
  writeFileSync(
    join(cfg, "credentials-plaintext.json"),
    `${JSON.stringify({
      default: JSON.stringify({
        access_token: "sk-stale",
        refresh_token: "rt-stale",
      }),
    })}\n`,
  );
  /** @type {string[]} */
  const refreshTokensUsed = [];

  await withEnv(REFRESH_ENV, () =>
    withFetch(
      async (url, init) => {
        const path = new URL(url).pathname;
        if (path === "/auth/device/token") {
          const body = JSON.parse(String(init?.body ?? "{}"));
          refreshTokensUsed.push(body.refresh_token);
          if (body.refresh_token === "rt-stale") {
            return new Response(
              JSON.stringify({
                access_token: "sk-new",
                refresh_token: "rt-new",
                token_type: "Bearer",
                expires_in: 2592000,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (body.refresh_token === "rt-new") {
            return new Response(
              JSON.stringify({
                access_token: "sk-newer",
                refresh_token: "rt-newer",
                token_type: "Bearer",
                expires_in: 2592000,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response("{}", { status: 400 });
        }
        const auth = new Headers(init?.headers).get("Authorization");
        if (auth === "Bearer sk-new" || auth === "Bearer sk-newer") {
          if (path === "/api/user") {
            return new Response(JSON.stringify({ id: "u1", email: "ok@example.com" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
        }
        if (auth === "Bearer sk-stale") {
          return new Response("{}", { status: 401 });
        }
        return new Response("{}", { status: 401 });
      },
      async () => {
        const profile = config.resolveProfile("default");
        const session = await openSession(profile);
        await request(session, { path: "/api/user" });

        const staleSession = {
          profile,
          token: "sk-stale",
          credential: {
            access_token: "sk-stale",
            refresh_token: "rt-stale",
            origin: "device",
            bound_to: REFRESH_BINDING,
            expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
            storage: "plaintext",
          },
        };
        await request(staleSession, { path: "/api/user" });

        assert.deepEqual(refreshTokensUsed, ["rt-stale", "rt-new"]);
      },
    ),
  );
});

{
  const device = (over = {}) => ({
    device_code: "dc",
    user_code: "ABCD",
    verification_uri: "/auth/device",
    verification_uri_complete: "",
    expires_in: 600,
    interval: 5,
    ...over,
  });

  test("verificationUrl: relative path stays on the auth origin", () => {
    assert.equal(
      verificationUrl("https://console.aiand.com", device()),
      "https://console.aiand.com/auth/device",
    );
  });

  test("verificationUrl: absolute same-origin https is accepted", () => {
    assert.equal(
      verificationUrl(
        "https://console.aiand.com",
        device({
          verification_uri_complete: "https://console.aiand.com/auth/device?user_code=ABCD",
        }),
      ),
      "https://console.aiand.com/auth/device?user_code=ABCD",
    );
  });

  test("verificationUrl: foreign origin is refused", () => {
    assert.throws(
      () =>
        verificationUrl(
          "https://console.aiand.com",
          device({ verification_uri_complete: "https://phishing.example/x" }),
        ),
      /not on this gateway/,
    );
  });

  test("verificationUrl: plain http off-loopback is refused", () => {
    assert.throws(
      () =>
        verificationUrl(
          "https://console.aiand.com",
          device({ verification_uri_complete: "http://console.aiand.com/x" }),
        ),
      /not on this gateway/,
    );
  });
}
