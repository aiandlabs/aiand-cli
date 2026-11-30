import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { runCli } from "./helpers.mjs";

function childEnv(dir, extra = {}) {
  return {
    ...process.env,
    AIAND_HOME: join(dir, "home"),
    AIAND_CONFIG_DIR: join(dir, "cfg"),
    AIAND_API_KEY: "sk-test-env-key",
    NO_UPDATE_CHECK: "1",
    CI: "1",
    ...extra,
  };
}

describe("login JSON", () => {
  test("--json emits pure JSON with profile and AIAND_API_KEY source", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-login-json-"));
    try {
      const r = await runCli(["login", "--json"], { env: childEnv(dir) });
      assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.profile, "default");
      assert.equal(parsed.source, "AIAND_API_KEY");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--json honors --profile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-login-json-"));
    try {
      const r = await runCli(["login", "--json", "--profile", "work"], { env: childEnv(dir) });
      assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
      assert.equal(JSON.parse(r.stdout).profile, "work");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("human path still prints prose, not JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-login-json-"));
    try {
      const r = await runCli(["login"], { env: childEnv(dir) });
      assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
      assert.match(r.stdout, /AIAND_API_KEY is set/);
      assert.throws(() => JSON.parse(r.stdout));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("device sign-in emits terminal-safe JSON with a numeric polling interval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-login-json-"));
    const orgName = "Example\u009b\u202e Org";
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://fixture").pathname;
      let body;
      if (path === "/auth/device/code") {
        body = {
          device_code: "device-code",
          user_code: "USER-CODE",
          verification_uri: "/activate",
          verification_uri_complete: "",
          expires_in: 600,
          interval: 0,
        };
      } else if (path === "/auth/device/token") {
        body = {
          access_token: "sk-device-fixture",
          refresh_token: "rt-device-fixture",
          token_type: "Bearer",
          expires_in: 30 * 24 * 3600,
          org: { id: "org-1", name: orgName },
        };
      } else if (path === "/api/user") {
        body = { id: "u1", email: "device@example.com" };
      } else if (path === "/api/orgs") {
        body = [];
      } else {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
    server.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      const env = childEnv(dir, {
        AIAND_BASE_URL: origin,
        AIAND_AUTH_URL: origin,
        AIAND_KEY_STORAGE: "plaintext",
      });
      delete env.AIAND_API_KEY;
      delete env.AIAND_PROFILE;
      const r = await runCli(["login", "--json"], { env });
      assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.profile, "default");
      assert.equal(parsed.user.email, "device@example.com");
      assert.equal(parsed.org.name, orgName);
      assert.equal(r.stdout.includes("\u009b"), false);
      assert.equal(r.stdout.includes("\u202e"), false);
      assert.ok(r.stdout.includes("\\u009b"));
      assert.ok(r.stdout.includes("\\u202e"));
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("device sign-in reports an invalid response for an unsupported login URL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aiand-login-json-"));
    let tokenRequests = 0;
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://fixture").pathname;
      if (path === "/auth/device/token") tokenRequests++;
      const deviceCode = path === "/auth/device/code";
      res.writeHead(deviceCode ? 200 : 404, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          deviceCode
            ? {
                device_code: "device-code",
                user_code: "USER-CODE",
                verification_uri: "javascript:alert(1)",
                verification_uri_complete: "",
                expires_in: 600,
                interval: 0,
              }
            : { error: "not found" },
        ),
      );
    });
    server.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      const env = childEnv(dir, {
        AIAND_BASE_URL: origin,
        AIAND_AUTH_URL: origin,
        AIAND_KEY_STORAGE: "plaintext",
      });
      delete env.AIAND_API_KEY;
      delete env.AIAND_PROFILE;
      const r = await runCli(["login", "--json"], { env });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /invalid device-code response/);
      assert.equal(tokenRequests, 0);
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
