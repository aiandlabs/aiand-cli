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
test("browser: isSafeBrowserUrl accepts canonical https and loopback http only", () => {
  for (const good of [
    "https://example.com/a?b=1&c=2#frag",
    "HTTPS://EXAMPLE.COM/Path",
    "https://example.com/@user",
    "https://api.aiand.com/auth/authorize?client_id=aiand-cli&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321&state=abc_123-XYZ&code_challenge_method=S256&code_challenge=xyz&key_name=aiand%40host",
    "http://localhost:3000",
    "http://LOCALHOST:3000",
    "http://127.0.0.1:8080/path",
    "http://[::1]:3000",
    "https://[::1]:8443/",
  ]) {
    assert.equal(isSafeBrowserUrl(good), true, `expected safe: ${good}`);
  }
  for (const bad of [
    "",
    "http://example.com",
    "http://0.0.0.0:3000",
    "http://127.0.0.2:3000",
    "http://[::ffff:127.0.0.1]:3000",
    "http://localhost.:3000",
    "http://0177.0.0.1/",
    "http://0x7f000001/",
    "http://2130706433/",
    "http://127.1/",
    "http://[0:0:0:0:0:0:0:1]:3000/",
    "http://localhost\\@evil.com",
    "http://127.0.0.1\\@evil.com",
    "https:///etc/passwd",
    "https:////evil.com",
    "https://\\\\evil.com\\share\\payload.exe",
    "https://example.com\\foo",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "-a Calculator",
    "https://user:pass@example.com",
    "https://@example.com",
    "https://:@example.com",
    "https://example.com:0/",
    "https://example.com:080/",
    "https://example.com:/",
    "https://example.com:65536/",
    "https://example.com/a b",
    "https://example.com/\r\n",
    "https://example.com/\u0000",
    "https://example.com/%00",
    "https://example.com/\u0085",
    "https://example.com/\u009b31m",
    "https://example.com/\u202eevil",
    'https://example.com/"--gpu-launcher=calc',
    "https://example.com/'foo'",
    "https://example.com/`id`",
    "https://example.com/<a>",
    "https://example.com/a|b",
    "https://example.com/a^b",
    "https://example.com/{a}",
  ]) {
    assert.equal(isSafeBrowserUrl(bad), false, `expected unsafe: ${bad}`);
  }
});

// #62
test(
  "browser: openBrowser skips in SSH sessions, refuses unsafe URLs, normalizes scheme, and scrubs OPENWEBUI_API_KEY",
  {
    skip,
  },
  () =>
    withOpener(
      (dir) =>
        `printf '%s' "$1" > "${join(dir, "opened")}"\ntouch "${join(dir, "ran")}"\nenv > "${join(dir, "env")}"\nexit 0`,
      async (dir) => {
        process.env.SSH_CONNECTION = "10.0.0.2 50000 10.0.0.1 22";
        assert.equal(await openBrowser("https://example.com", WIDE), false);
        assert.equal(existsSync(join(dir, "ran")), false, "opener must not run over SSH");
        delete process.env.SSH_CONNECTION;

        assert.equal(await openBrowser("file:///etc/passwd", WIDE), false);
        assert.equal(await openBrowser("-a Calculator", WIDE), false);
        assert.equal(await openBrowser("http://example.com", WIDE), false);
        assert.equal(await openBrowser("http://localhost\\@evil.com", WIDE), false);
        assert.equal(await openBrowser("http://0177.0.0.1/", WIDE), false);
        assert.equal(await openBrowser('https://example.com/"--flag', WIDE), false);
        assert.equal(existsSync(join(dir, "ran")), false, "opener must not run for unsafe URLs");

        process.env.OPENWEBUI_API_KEY = "sk-test-owui-canary";
        try {
          assert.equal(await openBrowser("HTTPS://example.com/Path", WIDE), true);
          assert.equal(
            readFileSync(join(dir, "opened"), "utf8"),
            "https://example.com/Path",
            "uppercase scheme must be lowercased before invoking the OS opener",
          );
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
