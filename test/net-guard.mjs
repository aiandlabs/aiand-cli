// Loaded into every Node process of a test run (test files and the CLI
// subprocesses they spawn) through NODE_OPTIONS, set by test/setup.mjs.
// Any fetch to a non-loopback host fails the way an offline machine would
// (TypeError "fetch failed", cause ECONNREFUSED), so a test that forgot to
// point the CLI at a stub degrades deterministically instead of reaching
// api.aiand.com or real DNS. Tests that stub globalThis.fetch replace this
// wrapper and restore it afterwards, as before.
//
// AIAND_TEST_ALLOW_NETWORK=1 lifts the guard (test/e2e-live.test.mjs).
// AIAND_TEST_ALLOW_PROXY=<loopback proxy URL> lets through what Node sends to
// that one proxy double under NODE_USE_ENV_PROXY=1 (viaLoopbackProxy).
// AIAND_TEST_NET_LOG=<file> appends each blocked URL, for auditing a run.
import { appendFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const realFetch = globalThis.fetch;
// Node creates its global EnvHttpProxyAgent once at bootstrap, reading
// NODE_USE_ENV_PROXY and the proxy URL variables from the startup environment
// (mutations to process.env afterwards do not change where fetch connects).
// no_proxy/NO_PROXY is re-read on each request, so we check both startup and
// current values and fail closed if either could bypass the proxy.
const STARTUP_ENV = {
  NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY,
  AIAND_TEST_ALLOW_PROXY: process.env.AIAND_TEST_ALLOW_PROXY,
  http_proxy: process.env.http_proxy,
  HTTP_PROXY: process.env.HTTP_PROXY,
  https_proxy: process.env.https_proxy,
  HTTPS_PROXY: process.env.HTTPS_PROXY,
  no_proxy: process.env.no_proxy,
  NO_PROXY: process.env.NO_PROXY,
};

function isLoopbackProxyUrl(value) {
  if (!value || value !== value.trim()) return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      LOOPBACK.has(parsed.hostname) &&
      !parsed.username &&
      !parsed.password &&
      parsed.pathname === "/" &&
      !parsed.search &&
      !parsed.hash
    );
  } catch {
    return false;
  }
}

function canonicalIpv6(value) {
  const bracketed = value.startsWith("[") && value.endsWith("]") ? value : `[${value}]`;
  try {
    return new URL(`http://${bracketed}`).hostname;
  } catch {
    return null;
  }
}

function matchesNoProxy(hostname, list) {
  if (!list) return false;
  const host = hostname.toLowerCase();
  const bareHost = host.replace(/\.+$/, "");
  for (const raw of list.split(/[\s,]+/)) {
    if (!raw) continue;
    if (raw === "*") return true;
    const lower = raw.toLowerCase();
    let entry;
    if (lower.startsWith("[")) {
      entry = lower.replace(/^(\[[^\]]+\]):\d+$/, "$1");
    } else if (/^[^:]+:\d+$/.test(lower)) {
      entry = lower.replace(/:\d+$/, "");
    } else {
      entry = lower;
    }
    if (entry.includes(":")) {
      const normalized = canonicalIpv6(entry);
      if (normalized && normalized === host) return true;
      continue;
    }
    entry = entry.replace(/^\*?\./, "").replace(/\.+$/, "");
    if (!entry) continue;
    if (entry === "*" || bareHost === entry || bareHost.endsWith(`.${entry}`)) return true;
  }
  return false;
}

// With NODE_USE_ENV_PROXY=1 (the installers' release helper), Node sends a
// non-loopback URL to the startup proxy in https_proxy/HTTPS_PROXY or
// http_proxy/HTTP_PROXY instead of to its host, unless a custom dispatcher or
// no_proxy/NO_PROXY bypasses it. A test that runs its own loopback proxy double
// names it in AIAND_TEST_ALLOW_PROXY at startup; a request passes only when
// Node's startup proxy config routes it to that exact loopback HTTP(S) proxy,
// no custom dispatcher is passed, and neither the startup nor current no_proxy
// list could send it direct. Anything doubtful is blocked as before, and other
// loopback proxies (aiand's own bridge, which connects onward) never count.
function viaLoopbackProxy(url, init, input) {
  const allowed = STARTUP_ENV.AIAND_TEST_ALLOW_PROXY;
  if (!allowed || STARTUP_ENV.NODE_USE_ENV_PROXY !== "1") return false;
  if (init?.dispatcher !== undefined) return false;
  if (
    input !== null &&
    typeof input === "object" &&
    "dispatcher" in input &&
    input.dispatcher !== undefined
  ) {
    return false;
  }
  if (!isLoopbackProxyUrl(allowed)) return false;
  const httpProxy = STARTUP_ENV.http_proxy ?? STARTUP_ENV.HTTP_PROXY;
  const httpsProxy = STARTUP_ENV.https_proxy ?? STARTUP_ENV.HTTPS_PROXY;
  let proxy;
  if (url.protocol === "https:") {
    proxy = httpsProxy ?? httpProxy;
    if (httpProxy && httpProxy !== allowed) return false;
  } else if (url.protocol === "http:") {
    proxy = httpProxy;
    if (httpsProxy && httpsProxy !== allowed) return false;
  } else {
    return false;
  }
  if (!proxy || proxy !== allowed) return false;
  const startupNoProxy = STARTUP_ENV.no_proxy ?? STARTUP_ENV.NO_PROXY ?? "";
  const currentNoProxy = process.env.no_proxy ?? process.env.NO_PROXY ?? "";
  if (
    matchesNoProxy(url.hostname, startupNoProxy) ||
    matchesNoProxy(url.hostname, currentNoProxy)
  ) {
    return false;
  }
  return true;
}

if (typeof realFetch === "function") {
  globalThis.fetch = function guardedFetch(input, init) {
    if (process.env.AIAND_TEST_ALLOW_NETWORK !== "1") {
      const href = typeof input === "string" || input instanceof URL ? String(input) : input.url;
      const url = new URL(href);
      const { hostname, host } = url;
      if (!LOOPBACK.has(hostname) && !viaLoopbackProxy(url, init, input)) {
        if (process.env.AIAND_TEST_NET_LOG) {
          appendFileSync(process.env.AIAND_TEST_NET_LOG, `${href}\n`);
        }
        const cause = Object.assign(
          new Error(`connect ECONNREFUSED ${host} (blocked by test/net-guard.mjs)`),
          {
            code: "ECONNREFUSED",
          },
        );
        return Promise.reject(new TypeError("fetch failed", { cause }));
      }
    }
    return realFetch(input, init);
  };
}

// tls.connect too (the CLI's certificate check before `on` notes): a
// non-loopback host is sent to a closed loopback port, so it fails with
// ECONNREFUSED the same way.
const tls = createRequire(import.meta.url)("node:tls");
const realConnect = tls.connect;
tls.connect = function guardedConnect(...args) {
  const options = args.find((arg) => arg !== null && typeof arg === "object");
  const host = options?.host ?? (typeof args[1] === "string" ? args[1] : undefined);
  if (
    process.env.AIAND_TEST_ALLOW_NETWORK !== "1" &&
    options &&
    host !== undefined &&
    !LOOPBACK.has(host)
  ) {
    if (process.env.AIAND_TEST_NET_LOG) {
      appendFileSync(process.env.AIAND_TEST_NET_LOG, `tls://${host}\n`);
    }
    return realConnect.call(tls, { ...options, host: "127.0.0.1", port: 9, servername: undefined });
  }
  return realConnect.apply(tls, args);
};
syncBuiltinESMExports();
