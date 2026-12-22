import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { pathToFileURL } from "node:url";

const NET_GUARD = pathToFileURL(join(import.meta.dirname, "net-guard.mjs")).href;

let proxy;
let proxyUrl;
const seen = [];
const sockets = new Set();

before(async () => {
  proxy = http.createServer((req, res) => {
    seen.push(`HTTP ${req.url}`);
    res.writeHead(502).end();
  });
  proxy.on("connect", (req, socket) => {
    seen.push(`CONNECT ${req.url}`);
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
});

after(() => {
  for (const socket of sockets) socket.destroy();
  proxy.closeAllConnections();
  proxy.close();
});

async function runGuarded(env, script) {
  seen.length = 0;
  const childEnv = {
    PATH: process.env.PATH,
    NODE_OPTIONS: `--import=${NET_GUARD}`,
    ...env,
  };
  for (const [key, value] of Object.entries(childEnv)) {
    if (value === undefined) delete childEnv[key];
  }
  const child = spawn(process.execPath, ["-e", script], {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return { code, stdout: stdout.trim(), stderr: stderr.trim(), seen: [...seen] };
}

const fetchProbe = (url, extra = "") => `
${extra}
fetch(${JSON.stringify(url)}, { signal: AbortSignal.timeout(1000) })
  .then((res) => console.log("STATUS", res.status))
  .catch((err) => console.log("ERR", err?.cause?.code ?? "", err?.cause?.message ?? err?.message ?? ""));
`;

test("net-guard allows non-loopback fetch routed to the startup AIAND_TEST_ALLOW_PROXY", async () => {
  const res = await runGuarded(
    {
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: proxyUrl,
      https_proxy: proxyUrl,
      AIAND_TEST_ALLOW_PROXY: proxyUrl,
      NO_PROXY: "127.0.0.1,localhost,::1,[::1]",
      no_proxy: "127.0.0.1,localhost,::1,[::1]",
    },
    fetchProbe("https://mirror.example.invalid/releases"),
  );
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(res.seen, ["CONNECT mirror.example.invalid:443"]);
});

test("net-guard blocks post-startup mutation of NODE_USE_ENV_PROXY, proxy vars, and AIAND_TEST_ALLOW_PROXY", async () => {
  // Mutating NODE_USE_ENV_PROXY + HTTP_PROXY + AIAND_TEST_ALLOW_PROXY after startup.
  const lateEnable = await runGuarded(
    {},
    fetchProbe(
      "http://mirror.example.invalid/",
      `process.env.NODE_USE_ENV_PROXY = "1";
process.env.HTTP_PROXY = ${JSON.stringify(proxyUrl)};
process.env.AIAND_TEST_ALLOW_PROXY = ${JSON.stringify(proxyUrl)};`,
    ),
  );
  assert.equal(lateEnable.code, 0, lateEnable.stderr);
  assert.deepEqual(lateEnable.seen, []);
  assert.match(lateEnable.stdout, /blocked by test\/net-guard\.mjs/);

  // Starting with NODE_USE_ENV_PROXY=1 and no HTTP_PROXY, then mutating HTTP_PROXY later.
  const lateProxy = await runGuarded(
    {
      NODE_USE_ENV_PROXY: "1",
      AIAND_TEST_ALLOW_PROXY: proxyUrl,
    },
    fetchProbe(
      "http://mirror.example.invalid/",
      `process.env.HTTP_PROXY = ${JSON.stringify(proxyUrl)};`,
    ),
  );
  assert.equal(lateProxy.code, 0, lateProxy.stderr);
  assert.deepEqual(lateProxy.seen, []);
  assert.match(lateProxy.stdout, /blocked by test\/net-guard\.mjs/);

  // Starting with a non-loopback proxy, then swapping HTTPS_PROXY to the allowed loopback proxy.
  const swappedProxy = await runGuarded(
    {
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: "http://evil-proxy.example.invalid:8080",
      AIAND_TEST_ALLOW_PROXY: proxyUrl,
    },
    fetchProbe(
      "https://mirror.example.invalid/",
      `process.env.HTTPS_PROXY = ${JSON.stringify(proxyUrl)};`,
    ),
  );
  assert.equal(swappedProxy.code, 0, swappedProxy.stderr);
  assert.deepEqual(swappedProxy.seen, []);
  assert.match(swappedProxy.stdout, /blocked by test\/net-guard\.mjs/);
});

test("net-guard rejects non-HTTP(S), credentialed, path-bearing, non-loopback, or mismatched proxy URLs", async () => {
  const blockedByGuard = [
    `http://user:pass@127.0.0.1:${proxy.address().port}`,
    ` ${proxyUrl} `,
    "http://127.0.0.1:8080@evil.example.invalid",
    "http://127.0.0.2:8080",
    "http://evil.example.invalid:8080",
  ];
  for (const bad of blockedByGuard) {
    const res = await runGuarded(
      {
        NODE_USE_ENV_PROXY: "1",
        HTTPS_PROXY: bad,
        https_proxy: bad,
        AIAND_TEST_ALLOW_PROXY: bad,
      },
      fetchProbe("https://mirror.example.invalid/"),
    );
    assert.equal(res.code, 0, `${bad}: ${res.stderr}`);
    assert.deepEqual(res.seen, [], bad);
    assert.match(res.stdout, /blocked by test\/net-guard\.mjs/, bad);
  }

  // Non-HTTP(S) schemes and path/query/fragment proxy URLs are rejected either by
  // Node's EnvHttpProxyAgent bootstrap or by net-guard's URL check.
  const invalidOriginProxies = [
    `ftp://127.0.0.1:${proxy.address().port}`,
    `socks5://127.0.0.1:${proxy.address().port}`,
    `${proxyUrl}/extra`,
    `${proxyUrl}?q=1`,
    `${proxyUrl}#frag`,
  ];
  for (const bad of invalidOriginProxies) {
    const res = await runGuarded(
      {
        NODE_USE_ENV_PROXY: "1",
        HTTPS_PROXY: bad,
        https_proxy: bad,
        AIAND_TEST_ALLOW_PROXY: bad,
      },
      fetchProbe("https://mirror.example.invalid/"),
    );
    assert.deepEqual(res.seen, [], bad);
    if (res.code === 0) {
      assert.match(res.stdout, /blocked by test\/net-guard\.mjs/, bad);
    } else {
      assert.match(res.stderr, /InvalidArgumentError|UND_ERR_INVALID_ARG/, bad);
    }
  }

  // An external HTTP_PROXY alongside an allowed HTTPS_PROXY is also rejected.
  const mixed = await runGuarded(
    {
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: proxyUrl,
      https_proxy: proxyUrl,
      HTTP_PROXY: "http://evil-proxy.example.invalid:8080",
      AIAND_TEST_ALLOW_PROXY: proxyUrl,
    },
    fetchProbe("https://mirror.example.invalid/"),
  );
  assert.equal(mixed.code, 0, mixed.stderr);
  assert.deepEqual(mixed.seen, []);
  assert.match(mixed.stdout, /blocked by test\/net-guard\.mjs/);
});

test("net-guard blocks custom fetch dispatchers even when AIAND_TEST_ALLOW_PROXY is active", async () => {
  const res = await runGuarded(
    {
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: proxyUrl,
      https_proxy: proxyUrl,
      AIAND_TEST_ALLOW_PROXY: proxyUrl,
    },
    `fetch("https://mirror.example.invalid/", { dispatcher: { dispatch() {} } })
      .then(() => console.log("ALLOWED"))
      .catch((err) => console.log("ERR", err?.cause?.code ?? "", err?.cause?.message ?? err?.message ?? ""));`,
  );
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(res.seen, []);
  assert.match(res.stdout, /blocked by test\/net-guard\.mjs/);
});

test("net-guard blocks NO_PROXY bypasses including IPv6, trailing dots, and runtime NO_PROXY changes", async () => {
  const cases = [
    ["https://[2001:db8::1]/", { NO_PROXY: "[2001:db8::1]" }],
    ["https://[2001:db8::1]/", { NO_PROXY: "[2001:db8::1]:443" }],
    ["https://[2001:db8::1]/", { NO_PROXY: "[2001:0db8::1]" }],
    ["https://[2001:db8::1]/", { NO_PROXY: "2001:db8::1" }],
    ["https://mirror.example.invalid./", { NO_PROXY: "mirror.example.invalid" }],
    ["https://mirror.example.invalid/", { NO_PROXY: "mirror.example.invalid." }],
    ["https://mirror.example.invalid/", { NO_PROXY: "*.example.invalid" }],
    ["https://mirror.example.invalid/", { NO_PROXY: "*" }],
  ];
  for (const [url, extraEnv] of cases) {
    const res = await runGuarded(
      {
        NODE_USE_ENV_PROXY: "1",
        HTTPS_PROXY: proxyUrl,
        https_proxy: proxyUrl,
        AIAND_TEST_ALLOW_PROXY: proxyUrl,
        ...extraEnv,
      },
      fetchProbe(url),
    );
    assert.equal(res.code, 0, `${url} ${JSON.stringify(extraEnv)}: ${res.stderr}`);
    assert.deepEqual(res.seen, [], `${url} ${JSON.stringify(extraEnv)}`);
    assert.match(
      res.stdout,
      /blocked by test\/net-guard\.mjs/,
      `${url} ${JSON.stringify(extraEnv)}`,
    );
  }

  // Runtime NO_PROXY addition is caught before fetch bypasses the proxy.
  const runtimeNoProxy = await runGuarded(
    {
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: proxyUrl,
      https_proxy: proxyUrl,
      AIAND_TEST_ALLOW_PROXY: proxyUrl,
    },
    fetchProbe(
      "https://mirror.example.invalid/",
      `process.env.NO_PROXY = "mirror.example.invalid";`,
    ),
  );
  assert.equal(runtimeNoProxy.code, 0, runtimeNoProxy.stderr);
  assert.deepEqual(runtimeNoProxy.seen, []);
  assert.match(runtimeNoProxy.stdout, /blocked by test\/net-guard\.mjs/);

  // Deleting a startup NO_PROXY entry at runtime still stays blocked.
  const deletedNoProxy = await runGuarded(
    {
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: proxyUrl,
      https_proxy: proxyUrl,
      AIAND_TEST_ALLOW_PROXY: proxyUrl,
      NO_PROXY: "mirror.example.invalid",
    },
    fetchProbe("https://mirror.example.invalid/", "delete process.env.NO_PROXY;"),
  );
  assert.equal(deletedNoProxy.code, 0, deletedNoProxy.stderr);
  assert.deepEqual(deletedNoProxy.seen, []);
  assert.match(deletedNoProxy.stdout, /blocked by test\/net-guard\.mjs/);
});
