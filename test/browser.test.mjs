import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  browserCommand,
  isSafeBrowserUrl,
  LAUNCH_OK_MS,
  openBrowser,
} from "../dist/cli/browser.js";
import { withOpener } from "./helpers.mjs";

const skip = process.platform === "win32";

// An exit-code test must see the opener exit inside the launch window however
// loaded the machine is: spawning a shell can take longer than the real 2 s.
const WIDE = { launchOkMs: 60_000 };

// Signature contract: async, resolves boolean, never throws.
test("browser: openBrowser spawns the platform opener", { skip }, () =>
  withOpener(
    () => "exit 0",
    async () => {
      assert.equal(await openBrowser("https://example.com", WIDE), true);
    },
  ),
);

test("browser: openBrowser reports a nonzero opener exit as failure", { skip }, () =>
  withOpener(
    () => "exit 1",
    async () => {
      assert.equal(await openBrowser("https://example.com", WIDE), false);
    },
  ),
);

test("browser: openBrowser treats a slow exit 0 as success", { skip }, () =>
  withOpener(
    () => "sleep 0.1\nexit 0",
    async () => {
      assert.equal(await openBrowser("https://example.com", WIDE), true);
    },
  ),
);

test("browser: openBrowser treats a slow exit 1 as failure", { skip }, () =>
  withOpener(
    () => "sleep 0.1\nexit 1",
    async () => {
      assert.equal(await openBrowser("https://example.com", WIDE), false);
    },
  ),
);

test("browser: openBrowser does not wait for a long-lived opener", { skip }, () =>
  withOpener(
    (dir) => `echo $$ > "${join(dir, "opener.pid")}"\nsleep 30`,
    async (dir) => {
      const pidfile = join(dir, "opener.pid");
      try {
        const started = Date.now();
        assert.equal(await openBrowser("https://example.com"), true);
        // The bound only has to prove we did not wait out the 30 s opener, so
        // leave headroom over LAUNCH_OK_MS for a loaded runner.
        assert.ok(
          Date.now() - started < LAUNCH_OK_MS + 8_000,
          "openBrowser waited for the opener lifetime",
        );
      } finally {
        try {
          if (existsSync(pidfile))
            process.kill(Number(readFileSync(pidfile, "utf8").trim()), "SIGTERM");
        } catch {
          // opener may already have exited
        }
      }
    },
  ),
);

test("browser: AIAND_NO_BROWSER=1 never spawns the opener", { skip }, () =>
  withOpener(
    (dir) => `touch "${join(dir, "ran")}"\nexit 0`,
    async (dir) => {
      process.env.AIAND_NO_BROWSER = "1";
      assert.equal(await openBrowser("https://example.com"), false);
      assert.equal(existsSync(join(dir, "ran")), false, "opener must not run");
    },
  ),
);

test("browserCommand: Windows opens through System32's rundll32 with the URL as one argument", () => {
  const url = "https://example.com/a?b=1&c=^|<>";
  assert.deepEqual(browserCommand(url, "win32", { SystemRoot: "C:\\Windows" }), [
    "C:\\Windows\\System32\\rundll32.exe",
    ["url.dll,FileProtocolHandler", url],
  ]);
  assert.deepEqual(browserCommand(url, "darwin", {}), ["open", [url]]);
  assert.deepEqual(browserCommand(url, "linux", {}), ["xdg-open", [url]]);
});

// #62
test("browser: isSafeBrowserUrl accepts https and loopback http only", () => {
  assert.equal(isSafeBrowserUrl("https://example.com/a?b=1"), true);
  assert.equal(isSafeBrowserUrl("http://localhost:3000"), true);
  assert.equal(isSafeBrowserUrl("http://127.0.0.1:8080/path"), true);
  assert.equal(isSafeBrowserUrl("http://[::1]:3000"), true);
  for (const bad of [
    "",
    "http://example.com",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "-a Calculator",
    "https://user:pass@example.com",
    "https://example.com/a b",
    "https://example.com/\r\n",
  ]) {
    assert.equal(isSafeBrowserUrl(bad), false, `expected unsafe: ${bad}`);
  }
});

// #62
test(
  "browser: openBrowser skips in SSH sessions, refuses unsafe URLs, and scrubs OPENWEBUI_API_KEY",
  {
    skip,
  },
  () =>
    withOpener(
      (dir) => `touch "${join(dir, "ran")}"\nenv > "${join(dir, "env")}"\nexit 0`,
      async (dir) => {
        process.env.SSH_CONNECTION = "10.0.0.2 50000 10.0.0.1 22";
        assert.equal(await openBrowser("https://example.com", WIDE), false);
        assert.equal(existsSync(join(dir, "ran")), false, "opener must not run over SSH");
        delete process.env.SSH_CONNECTION;

        assert.equal(await openBrowser("file:///etc/passwd", WIDE), false);
        assert.equal(await openBrowser("-a Calculator", WIDE), false);
        assert.equal(await openBrowser("http://example.com", WIDE), false);
        assert.equal(existsSync(join(dir, "ran")), false, "opener must not run for unsafe URLs");

        process.env.OPENWEBUI_API_KEY = "sk-test-owui-canary";
        try {
          assert.equal(await openBrowser("https://example.com", WIDE), true);
          const childEnvText = readFileSync(join(dir, "env"), "utf8");
          assert.equal(
            childEnvText.includes("sk-test-owui-canary"),
            false,
            "OPENWEBUI_API_KEY must be scrubbed from browser opener env",
          );
        } finally {
          delete process.env.OPENWEBUI_API_KEY;
        }
      },
    ),
);
