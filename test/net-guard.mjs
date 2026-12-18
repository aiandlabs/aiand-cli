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

// With NODE_USE_ENV_PROXY=1 (the installers' release helper), Node sends a
// non-loopback URL to the proxy in https_proxy/HTTPS_PROXY or
// http_proxy/HTTP_PROXY instead of to its host. A test that runs its own
// loopback proxy double names it in AIAND_TEST_ALLOW_PROXY; a request passes
// only when Node would send it to exactly that proxy and no no_proxy entry
// could send it direct. Anything doubtful is blocked as before, and other
// loopback proxies (aiand's own bridge, which connects onward) never count.
function viaLoopbackProxy(url) {
  const env = process.env;
  const allowed = env.AIAND_TEST_ALLOW_PROXY;
  if (!allowed || env.NODE_USE_ENV_PROXY !== "1") return false;
  const httpProxy = env.http_proxy ?? env.HTTP_PROXY;
  let proxy;
  if (url.protocol === "https:") proxy = env.https_proxy ?? env.HTTPS_PROXY ?? httpProxy;
  else if (url.protocol === "http:") proxy = httpProxy;
  if (!proxy || proxy !== allowed) return false;
  try {
    if (!LOOPBACK.has(new URL(proxy).hostname)) return false;
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  for (const raw of (env.no_proxy ?? env.NO_PROXY ?? "").split(/[\s,]+/)) {
    if (raw === "*") return false;
    const entry = raw
      .toLowerCase()
      .replace(/^\*?\./, "")
      .replace(/:\d+$/, "");
    if (entry && (host === entry || host.endsWith(`.${entry}`))) return false;
  }
  return true;
}

if (typeof realFetch === "function") {
  globalThis.fetch = function guardedFetch(input, init) {
    if (process.env.AIAND_TEST_ALLOW_NETWORK !== "1") {
      const href = typeof input === "string" || input instanceof URL ? String(input) : input.url;
      const url = new URL(href);
      const { hostname, host } = url;
      if (!LOOPBACK.has(hostname) && !viaLoopbackProxy(url)) {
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
