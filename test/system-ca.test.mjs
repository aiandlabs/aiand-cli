import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";
import test, { after, before, describe } from "node:test";
import * as tls from "node:tls";
import { fileURLToPath } from "node:url";
import {
  EXTRA_CA_VAR,
  storeTrustNotes,
  USE_SYSTEM_CA_VAR,
  withStoreTrust,
} from "../dist/agents/ca-trust.js";
import { publicRequest } from "../dist/api/client.js";
import {
  isUntrustedCertificate,
  LINUX_BUNDLES,
  missingFrom,
  nodeReadsSystemStore,
  storeOnlyCertificates,
  trustSystemCertificates,
  UNTRUSTED_CERTIFICATE,
  untrustedCertificateHint,
} from "../dist/cli/system-ca.js";
import {
  cliEnv,
  FAKE_API_KEY,
  hermeticPath,
  plantStub,
  runCli,
  startMockGateway,
  withTestEnv,
} from "./helpers.mjs";

// A company that inspects HTTPS re-signs every site with its own root, which
// sits in the OS store only. These tests make a throwaway root and a server
// certificate it signs, serve HTTPS on loopback with it, and show requests
// fail without the root and succeed once the store (as the CLI reads it,
// through tls.getCACertificates("system")) holds it. No real store is touched.

const env = withTestEnv("aiand-system-ca-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.NO_COLOR = "1";
});

const FAKE_STORE = fileURLToPath(new URL("./fake-system-store.mjs", import.meta.url));
const HAS_OPENSSL = spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;
const needsOpenssl = HAS_OPENSSL ? {} : { skip: "openssl is not on PATH" };

let pki;
function openssl(args, cwd) {
  const r = spawnSync("openssl", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

/** A throwaway root and a 127.0.0.1 server certificate it signs. */
function makePki(dir, cn = "aiand test inspection root") {
  mkdirSync(dir, { recursive: true });
  openssl(
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      `/CN=${cn}`,
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
      "-keyout",
      "ca.key",
      "-out",
      "ca.pem",
    ],
    dir,
  );
  openssl(
    [
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
      "-keyout",
      "server.key",
      "-out",
      "server.csr",
    ],
    dir,
  );
  writeFileSync(
    join(dir, "server.ext"),
    "subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n",
  );
  openssl(
    [
      "x509",
      "-req",
      "-in",
      "server.csr",
      "-CA",
      "ca.pem",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-days",
      "2",
      "-extfile",
      "server.ext",
      "-out",
      "server.pem",
    ],
    dir,
  );
  openssl(
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      "/CN=aiand test unrelated root",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-keyout",
      "other.key",
      "-out",
      "other.pem",
    ],
    dir,
  );
  return {
    dir,
    other: readFileSync(join(dir, "other.pem"), "utf8"),
    caFile: join(dir, "ca.pem"),
    ca: readFileSync(join(dir, "ca.pem"), "utf8"),
    certFile: join(dir, "server.pem"),
    keyFile: join(dir, "server.key"),
  };
}

let server;
let serverUrl;
let runtimeHonoursSslCertFile = false;
before(async () => {
  if (!HAS_OPENSSL) return;
  pki = makePki(join(env.dir, "pki"));
  server = createServer(
    { cert: readFileSync(pki.certFile), key: readFileSync(pki.keyFile) },
    (_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end('{"ok":true}');
    },
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  serverUrl = `https://127.0.0.1:${server.address().port}/`;
  const probe = await fetchFromChild({
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    SSL_CERT_FILE: pki.caFile,
  });
  runtimeHonoursSslCertFile = probe.code === 0;
});
after(() => server?.close());

/** A plain Node process (an agent's runtime) fetching `url` with `childEnv`. */
function fetchFromChild(childEnv, url = serverUrl) {
  const probe = `fetch(${JSON.stringify(url)}).then(r => r.text()).then(t => { console.log(t); }, e => { console.log(e.cause?.code); process.exitCode = 1; })`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", probe], { env: childEnv });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("close", (code) => resolve({ code, out: out.trim() }));
  });
}

const fakeApi = (system, calls = []) => ({
  getCACertificates: (type) => (type === "system" ? system : ["BUNDLED-A", "BUNDLED-B"]),
  setDefaultCACertificates: (certs) => calls.push(certs),
});

describe("trustSystemCertificates", () => {
  test("adds the store's certificates Node does not already trust, once each", () => {
    const calls = [];
    const outcome = trustSystemCertificates({
      platform: "darwin",
      env: {},
      execArgv: [],
      api: fakeApi(["BUNDLED-A", "STORE-1", "STORE-1", " STORE-2\n"], calls),
    });
    assert.deepEqual(outcome, { state: "added", added: 2 });
    assert.deepEqual(calls, [["BUNDLED-A", "BUNDLED-B", "STORE-1", " STORE-2\n"]]);
  });

  test("an empty store changes nothing", () => {
    const calls = [];
    assert.deepEqual(
      trustSystemCertificates({
        platform: "darwin",
        env: {},
        execArgv: [],
        api: fakeApi([], calls),
      }),
      {
        state: "added",
        added: 0,
      },
    );
    assert.deepEqual(calls, []);
  });

  test("AIAND_SYSTEM_CA=0 keeps Node's own store", () => {
    const calls = [];
    const outcome = trustSystemCertificates({
      platform: "darwin",
      env: { AIAND_SYSTEM_CA: "0" },
      execArgv: [],
      api: fakeApi(["STORE-1"], calls),
    });
    assert.deepEqual(outcome, { state: "off" });
    assert.deepEqual(calls, []);
  });

  test("a Node already reading the store is left to it", () => {
    for (const [envVars, execArgv] of [
      [{}, ["--use-system-ca"]],
      [{ NODE_USE_SYSTEM_CA: "1" }, []],
      [{ NODE_OPTIONS: "--max-old-space-size=100 --use-system-ca" }, []],
    ]) {
      assert.equal(nodeReadsSystemStore(envVars, execArgv), true);
      assert.deepEqual(
        trustSystemCertificates({
          platform: "darwin",
          env: envVars,
          execArgv,
          api: fakeApi(["S"]),
        }),
        {
          state: "node",
        },
      );
    }
    assert.equal(nodeReadsSystemStore({ NODE_USE_SYSTEM_CA: "0" }, []), false);
  });

  test("a Node without the store API is reported, not crashed on", () => {
    assert.deepEqual(
      trustSystemCertificates({ platform: "darwin", env: {}, execArgv: [], api: {} }),
      {
        state: "unsupported",
      },
    );
    assert.deepEqual(storeOnlyCertificates({ platform: "darwin", env: {}, api: {} }), []);
  });

  test("an unreadable store keeps Node's own roots", () => {
    const api = {
      getCACertificates: (type) => {
        if (type === "system") throw new Error("keychain locked");
        return ["BUNDLED-A"];
      },
      setDefaultCACertificates: () => assert.fail("must not replace the store"),
    };
    assert.deepEqual(trustSystemCertificates({ platform: "darwin", env: {}, execArgv: [], api }), {
      state: "failed",
      reason: "keychain locked",
    });
    assert.deepEqual(storeOnlyCertificates({ platform: "darwin", env: {}, api }), []);
  });

  test("on Linux the store is the distribution's bundle, never a file an environment variable names", () => {
    const calls = [];
    const api = {
      getCACertificates: (type) => {
        assert.notEqual(type, "system", "Node's own read follows SSL_CERT_FILE and SSL_CERT_DIR");
        return ["BUNDLED-A"];
      },
      setDefaultCACertificates: (certs) => calls.push(certs),
    };
    const company = "-----BEGIN CERTIFICATE-----\nCOMPANY\n-----END CERTIFICATE-----\n";
    const files = {
      "/etc/ssl/certs/ca-certificates.crt": company,
      "/env/chosen.pem": "-----BEGIN CERTIFICATE-----\nPLANTED\n-----END CERTIFICATE-----\n",
    };
    const reads = [];
    const readFile = (path) => {
      reads.push(path);
      return files[path] ?? null;
    };
    const outcome = trustSystemCertificates({
      env: { SSL_CERT_FILE: "/env/chosen.pem", SSL_CERT_DIR: "/env" },
      execArgv: [],
      api,
      platform: "linux",
      readFile,
    });
    assert.deepEqual(outcome, { state: "added", added: 1 });
    assert.deepEqual(calls, [["BUNDLED-A", company]]);
    assert.ok(
      reads.length > 0 && reads.every((path) => path.startsWith("/etc/")),
      reads.join(", "),
    );
  });

  test("on Linux the bundle is merged in even when Node reads its own store", () => {
    const calls = [];
    const outcome = trustSystemCertificates({
      env: { NODE_USE_SYSTEM_CA: "1" },
      execArgv: ["--use-system-ca"],
      api: fakeApi([], calls),
      platform: "linux",
      readFile: (path) =>
        path === "/etc/ssl/certs/ca-certificates.crt"
          ? "-----BEGIN CERTIFICATE-----\nCOMPANY\n-----END CERTIFICATE-----\n"
          : null,
    });
    assert.deepEqual(outcome, { state: "added", added: 1 });
  });

  test("a Linux machine with no bundle trusts nothing more", () => {
    const calls = [];
    const outcome = trustSystemCertificates({
      env: {},
      execArgv: [],
      api: fakeApi(["NEVER"], calls),
      platform: "linux",
      readFile: () => null,
    });
    assert.deepEqual(outcome, { state: "added", added: 0 });
    assert.deepEqual(calls, []);
    assert.deepEqual(
      storeOnlyCertificates({
        env: {},
        api: fakeApi(["NEVER"]),
        platform: "linux",
        readFile: () => null,
      }),
      [],
    );
  });

  test("missingFrom ignores whitespace differences", () => {
    assert.deepEqual(missingFrom(["A\nB"], ["AB", "C", "C\n"]), ["C"]);
  });

  test("storeOnlyCertificates is the store minus the bundled roots", () => {
    assert.deepEqual(
      storeOnlyCertificates({
        platform: "darwin",
        env: {},
        api: fakeApi(["BUNDLED-B", "COMPANY"]),
      }),
      ["COMPANY"],
    );
    assert.deepEqual(
      storeOnlyCertificates({
        platform: "darwin",
        env: { AIAND_SYSTEM_CA: "0" },
        api: fakeApi(["COMPANY"]),
      }),
      [],
    );
  });
});

describe("untrusted certificates are named in plain words", () => {
  test("only chain-of-trust codes count", () => {
    const wrapped = new TypeError("fetch failed", {
      cause: Object.assign(new Error("self-signed certificate in certificate chain"), {
        code: "SELF_SIGNED_CERT_IN_CHAIN",
      }),
    });
    assert.equal(isUntrustedCertificate(wrapped), true);
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    });
    assert.equal(isUntrustedCertificate(refused), false);
    const expired = { code: "CERT_HAS_EXPIRED" };
    assert.equal(isUntrustedCertificate(expired), false);
    assert.equal(isUntrustedCertificate(undefined), false);
  });

  test("the hint says what to do for each way the store was (not) read", () => {
    assert.match(untrustedCertificateHint({ state: "off" }), /AIAND_SYSTEM_CA=0 is set/);
    assert.match(untrustedCertificateHint({ state: "unsupported" }), /Node\.js 22\.21 or later/);
    assert.match(
      untrustedCertificateHint({ state: "failed", reason: "x" }),
      /could not read that store \(x\)/,
    );
    const read = untrustedCertificateHint({ state: "added", added: 0 });
    assert.match(read, /does not hold the root/);
    for (const hint of [read, untrustedCertificateHint({ state: "node" })]) {
      assert.match(hint, /NODE_EXTRA_CA_CERTS/);
      assert.match(hint, /it-admin-certificates\.md/);
    }
  });
});

describe("a request through an inspecting network", needsOpenssl, () => {
  test("fails on the unknown root, then succeeds once the store holds it", async () => {
    await assert.rejects(publicRequest(serverUrl), (error) => {
      assert.equal(error.type, UNTRUSTED_CERTIFICATE);
      assert.match(error.message, /certificate is not trusted on this computer/);
      assert.match(error.hint, /certificate store/);
      return true;
    });

    const outcome = trustSystemCertificates({
      platform: "darwin",
      env: {},
      execArgv: [],
      api: {
        getCACertificates: (type) =>
          type === "system"
            ? [...tls.getCACertificates("system"), pki.ca]
            : tls.getCACertificates(type),
        setDefaultCACertificates: tls.setDefaultCACertificates,
      },
    });
    assert.equal(outcome.state, "added");
    assert.ok(outcome.added >= 1);

    const response = await publicRequest(serverUrl);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  });
});

describe("the CLI trusts the store with no flag and no variable", needsOpenssl, () => {
  let gateway;
  let storeFile;
  before(async () => {
    gateway = await startMockGateway({ args: ["--cert", pki.certFile, "--key", pki.keyFile] });
    storeFile = join(env.dir, "store.pem");
    writeFileSync(storeFile, pki.ca);
  });
  after(() => gateway?.stop());

  const cli = (args, overrides = {}) =>
    runCli(args, {
      env: cliEnv({
        AIAND_BASE_URL: `${gateway.url}/stub/vision-catalog`,
        AIAND_API_KEY: "",
        NODE_EXTRA_CA_CERTS: undefined,
        NODE_USE_SYSTEM_CA: undefined,
        ...overrides,
      }),
    });
  const withStore = (extra = {}) => ({
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${JSON.stringify(FAKE_STORE)}`.trim(),
    AIAND_TEST_SYSTEM_STORE: storeFile,
    ...extra,
  });

  test("models works when the root is only in the store", async () => {
    const r = await cli(["models"], withStore());
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /vision/i);
  });

  test("without the root, models says the certificate is not trusted", async () => {
    const r = await cli(["models"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /certificate is not trusted on this computer/);
    assert.match(r.stderr, /certificate store/);
  });

  test("AIAND_SYSTEM_CA=0 turns the store off and says so", async () => {
    const r = await cli(["models"], withStore({ AIAND_SYSTEM_CA: "0" }));
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /AIAND_SYSTEM_CA=0 is set/);
  });

  test("status reports an untrusted certificate, not a bare outage", async () => {
    const r = await cli(["status"], { AIAND_API_KEY: FAKE_API_KEY });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Gateway unreachable/);
    assert.match(r.stderr, /certificate is not trusted on this computer/);
    assert.doesNotMatch(r.stderr, /Check your network and retry/);

    const json = await cli(["status", "--json"], { AIAND_API_KEY: FAKE_API_KEY });
    const auth = JSON.parse(json.stdout).auth;
    assert.equal(auth.reachable, false);
    assert.match(auth.reason, /certificate is not trusted/);
  });

  // On Linux, Node's own system read follows SSL_CERT_FILE and SSL_CERT_DIR, so
  // a variable a project's environment sets would choose what the CLI trusts
  // with the key. The CLI reads only the distribution's bundle.
  test("a root an environment variable names is not trusted", async (t) => {
    if (runtimeHonoursSslCertFile) {
      t.skip("this Node build honours SSL_CERT_FILE itself");
      return;
    }
    const dir = join(env.dir, "env-cert-dir");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "planted.pem"), pki.ca);
    const r = await cli(["models"], { SSL_CERT_FILE: storeFile, SSL_CERT_DIR: dir });
    assert.notEqual(r.code, 0, r.stdout);
    assert.match(r.stderr, /certificate is not trusted on this computer/);
  });
});

describe("agents and npm get the store too", () => {
  const bundlePath = () => join(env.dir, "cfg", "system-ca.pem");

  test("a child gets NODE_USE_SYSTEM_CA and the store's extra roots", async () => {
    const next = await withStoreTrust(
      { PATH: "/bin" },
      {
        certs: ["-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----"],
        bundlePath: bundlePath(),
        platform: "darwin",
      },
    );
    assert.equal(next[USE_SYSTEM_CA_VAR], "1");
    assert.equal(next[EXTRA_CA_VAR], bundlePath());
    assert.equal(
      readFileSync(bundlePath(), "utf8"),
      "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
    );
  });

  test("a link planted where the bundle goes is replaced, and what it points at is untouched", async (t) => {
    const outside = join(env.dir, "outside.txt");
    writeFileSync(outside, "original");
    const link = join(env.dir, "linked-bundle.pem");
    try {
      symlinkSync(outside, link);
    } catch {
      t.skip("this system cannot make symlinks");
      return;
    }
    const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
    const next = await withStoreTrust({}, { certs: [pem], bundlePath: link, platform: "linux" });
    assert.equal(readFileSync(outside, "utf8"), "original");
    assert.equal(lstatSync(link).isSymbolicLink(), false);
    assert.equal(readFileSync(link, "utf8"), `${pem}\n`);
    assert.equal(next[EXTRA_CA_VAR], link);
  });

  test("nothing extra in the store means no bundle file", async () => {
    const path = join(env.dir, "never.pem");
    const next = await withStoreTrust({}, { certs: [], bundlePath: path, platform: "darwin" });
    assert.equal(next[USE_SYSTEM_CA_VAR], "1");
    assert.equal(next[EXTRA_CA_VAR], undefined);
    assert.equal(existsSync(path), false);
  });

  test("values the caller set are kept on macOS and Windows, in any case on Windows", async () => {
    const mac = await withStoreTrust(
      { NODE_USE_SYSTEM_CA: "0", NODE_EXTRA_CA_CERTS: "/etc/company.pem" },
      { certs: ["C"], bundlePath: bundlePath(), platform: "darwin" },
    );
    assert.equal(mac[USE_SYSTEM_CA_VAR], "0");
    assert.equal(mac[EXTRA_CA_VAR], "/etc/company.pem");
    const win = await withStoreTrust(
      { node_extra_ca_certs: "C:\\company.pem", Node_Use_System_CA: "1" },
      { certs: ["C"], bundlePath: bundlePath(), platform: "win32" },
    );
    assert.equal(win[EXTRA_CA_VAR], undefined);
    assert.equal(win[USE_SYSTEM_CA_VAR], undefined);
  });

  test("withStoreTrust never sets SSL_CERT_FILE", async () => {
    const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
    const userPem = join(env.dir, "ssl-check-user.pem");
    writeFileSync(userPem, "-----BEGIN CERTIFICATE-----\nUSER\n-----END CERTIFICATE-----\n");
    for (const platform of ["darwin", "win32", "linux"]) {
      for (const agent of [undefined, "pi", "codex", "claude"]) {
        for (const base of [{ PATH: "/bin" }, { PATH: "/bin", NODE_EXTRA_CA_CERTS: userPem }]) {
          const next = await withStoreTrust(base, {
            agent,
            certs: [pem],
            bundlePath: join(env.dir, `no-ssl-${platform}-${agent ?? "npm"}.pem`),
            platform,
          });
          assert.equal(
            Object.keys(next).some((k) => k.toUpperCase() === "SSL_CERT_FILE"),
            false,
            `${platform} / ${agent ?? "npm"} must never set SSL_CERT_FILE`,
          );
        }
      }
    }
  });

  test("AIAND_SYSTEM_CA=0 passes the environment through untouched", async () => {
    const base = { AIAND_SYSTEM_CA: "0" };
    assert.equal(await withStoreTrust(base, { certs: ["C"], bundlePath: bundlePath() }), base);
  });

  test(
    "a Node agent started with that environment reaches the inspected server",
    needsOpenssl,
    async () => {
      const run = fetchFromChild;
      const base = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT };
      const without = await run(base);
      assert.equal(without.code, 1);
      assert.equal(without.out, "UNABLE_TO_VERIFY_LEAF_SIGNATURE");
      const agentEnv = await withStoreTrust(base, { certs: [pki.ca], bundlePath: bundlePath() });
      const withTrust = await run(agentEnv);
      assert.equal(withTrust.code, 0, withTrust.out);
      assert.equal(withTrust.out, '{"ok":true}');
    },
  );

  test("a root an environment variable names reaches no agent", needsOpenssl, async (t) => {
    if (runtimeHonoursSslCertFile) {
      t.skip("this Node build honours SSL_CERT_FILE itself");
      return;
    }
    const dir = join(env.dir, "agent-env-cert-dir");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "planted.pem"), pki.ca);
    const base = {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      SSL_CERT_FILE: pki.caFile,
      SSL_CERT_DIR: dir,
    };
    const agentEnv = await withStoreTrust(base, { bundlePath: join(env.dir, "agent-env.pem") });
    const result = await fetchFromChild(agentEnv);
    assert.equal(result.code, 1, result.out);
  });

  test("agents that read the store themselves get no bundle file", async () => {
    const path = join(env.dir, "self-reading.pem");
    for (const agent of ["claude", "codex", "opencode", "copilot", "copilot-app", "hermes"]) {
      const next = await withStoreTrust({}, { agent, certs: ["C"], bundlePath: path });
      assert.equal(next[EXTRA_CA_VAR], undefined, agent);
    }
    assert.equal(existsSync(path), false);
  });

  test("Linux children get the bundle, not NODE_USE_SYSTEM_CA, which reads SSL_CERT_FILE", async () => {
    const next = await withStoreTrust(
      {},
      { certs: ["C"], bundlePath: join(env.dir, "linux.pem"), platform: "linux" },
    );
    assert.equal(next[USE_SYSTEM_CA_VAR], undefined);
    assert.equal(next[EXTRA_CA_VAR], join(env.dir, "linux.pem"));
  });

  const validUserCert =
    "-----BEGIN CERTIFICATE-----\n" +
    "MIIBUTCB+KADAgECAhRqE7r6kahXgXLYUJUIlyme3EJWOjAKBggqhkjOPQQDAjAP\n" +
    "MQ0wCwYDVQQDDAR0ZXN0MB4XDTI2MTIxMDE1MDM1NFoXDTI2MTIxMTE1MDM1NFow\n" +
    "DzENMAsGA1UEAwwEdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABGYwcuzX\n" +
    "znFy+T3hPqJhxk6+tI7nvai5BzYMGwt9hUijbSI4NatBk+7hQu69nHq/GJLup3Yt\n" +
    "tz5jeQkVQ1z7NO6jMjAwMB0GA1UdDgQWBBQmD6MPXObzgo/6WkmPKFEre7li1DAP\n" +
    "BgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIQDTeAun62yV9G1ZBsRf\n" +
    "bUXilyUw3ksRZBU1MX6xNCYLXwIgI8sJh9unq1nxX44Preur5eKbedKWBKM+xitT\n" +
    "m9K0lO0=\n" +
    "-----END CERTIFICATE-----";

  test("on Linux, an existing NODE_EXTRA_CA_CERTS file is combined with the store's roots", async () => {
    const userCert = validUserCert;
    const storeCert = "-----BEGIN CERTIFICATE-----\nSTORE-COMPANY\n-----END CERTIFICATE-----";
    const userFile = join(env.dir, "linux-user.pem");
    writeFileSync(userFile, `# user comment\n${userCert}\n`);
    const combined = join(env.dir, "linux-combined.pem");
    const next = await withStoreTrust(
      { NODE_EXTRA_CA_CERTS: userFile },
      { certs: [storeCert], bundlePath: combined, platform: "linux" },
    );
    assert.equal(next[USE_SYSTEM_CA_VAR], undefined);
    assert.equal(next[EXTRA_CA_VAR], combined);
    assert.equal(readFileSync(combined, "utf8"), `${userCert}\n${storeCert}\n`);

    // When the user's file already holds every store root, keep the user's path untouched.
    const alreadyUserFile = join(env.dir, "linux-already-user.pem");
    writeFileSync(alreadyUserFile, `${userCert}\n`);
    const alreadyPath = join(env.dir, "linux-already.pem");
    const kept = await withStoreTrust(
      { NODE_EXTRA_CA_CERTS: alreadyUserFile },
      { certs: [userCert], bundlePath: alreadyPath, platform: "linux" },
    );
    assert.equal(kept[EXTRA_CA_VAR], alreadyUserFile);
    assert.equal(existsSync(alreadyPath), false);

    // Self-reading agents on Linux keep their existing NODE_EXTRA_CA_CERTS with no bundle.
    const selfPath = join(env.dir, "linux-self.pem");
    const selfNext = await withStoreTrust(
      { NODE_EXTRA_CA_CERTS: userFile },
      { agent: "claude", certs: [storeCert], bundlePath: selfPath, platform: "linux" },
    );
    assert.equal(selfNext[EXTRA_CA_VAR], userFile);
    assert.equal(existsSync(selfPath), false);
  });

  test("on Linux, combining into a symlinked bundle path replaces the link without touching its target", async (t) => {
    const outside = join(env.dir, "linux-combined-outside.txt");
    writeFileSync(outside, "original");
    const link = join(env.dir, "linux-combined-link.pem");
    try {
      symlinkSync(outside, link);
    } catch {
      t.skip("this system cannot make symlinks");
      return;
    }
    const userCert = validUserCert;
    const storeCert = "-----BEGIN CERTIFICATE-----\nSTORE-LINK\n-----END CERTIFICATE-----";
    const userFile = join(env.dir, "linux-link-user.pem");
    writeFileSync(userFile, `${userCert}\n`);
    const next = await withStoreTrust(
      { NODE_EXTRA_CA_CERTS: userFile },
      { certs: [storeCert], bundlePath: link, platform: "linux" },
    );
    assert.equal(readFileSync(outside, "utf8"), "original");
    assert.equal(lstatSync(link).isSymbolicLink(), false);
    assert.equal(readFileSync(link, "utf8"), `${userCert}\n${storeCert}\n`);
    assert.equal(next[EXTRA_CA_VAR], link);
  });

  test("on Linux, an unreadable, non-PEM, or invalid-X.509 NODE_EXTRA_CA_CERTS falls back to the caller's value", async () => {
    const storeCert = "-----BEGIN CERTIFICATE-----\nSTORE-ONLY\n-----END CERTIFICATE-----";
    const missing = join(env.dir, "does-not-exist.pem");
    const nonPem = join(env.dir, "not-a-cert.txt");
    writeFileSync(nonPem, "not a certificate\nsecret=123\n");
    const forgedPem = join(env.dir, "forged-cert.pem");
    writeFileSync(
      forgedPem,
      "-----BEGIN CERTIFICATE-----\nsecret-token=do-not-copy\n-----END CERTIFICATE-----\n",
    );
    const mixedPem = join(env.dir, "mixed-cert.pem");
    writeFileSync(
      mixedPem,
      `${validUserCert}\n-----BEGIN CERTIFICATE-----\nsecret-token=do-not-copy\n-----END CERTIFICATE-----\n`,
    );
    const dirPath = join(env.dir, "cert-dir-not-file");
    mkdirSync(dirPath, { recursive: true });
    for (const [label, userPath] of [
      ["missing", missing],
      ["non-pem", nonPem],
      ["forged-pem", forgedPem],
      ["mixed-pem", mixedPem],
      ["directory", dirPath],
    ]) {
      const outPath = join(env.dir, `fallback-${label}.pem`);
      const next = await withStoreTrust(
        { NODE_EXTRA_CA_CERTS: userPath },
        { certs: [storeCert], bundlePath: outPath, platform: "linux" },
      );
      assert.equal(next[EXTRA_CA_VAR], userPath, label);
      assert.equal(existsSync(outPath), false, label);
    }
  });

  test(
    "on Linux, a Node child with an existing NODE_EXTRA_CA_CERTS trusts both that root and the store root",
    needsOpenssl,
    async () => {
      const userPki = makePki(join(env.dir, "user-pki"), "aiand test user root");
      const userServer = createServer(
        { cert: readFileSync(userPki.certFile), key: readFileSync(userPki.keyFile) },
        (_req, res) => {
          res.setHeader("content-type", "application/json");
          res.end('{"ok":true}');
        },
      );
      await new Promise((resolve) => userServer.listen(0, "127.0.0.1", resolve));
      const userServerUrl = `https://127.0.0.1:${userServer.address().port}/`;
      try {
        const base = {
          PATH: process.env.PATH,
          SYSTEMROOT: process.env.SYSTEMROOT,
          NODE_EXTRA_CA_CERTS: userPki.caFile,
        };
        const agentEnv = await withStoreTrust(base, {
          certs: [pki.ca],
          bundlePath: join(env.dir, "linux-both.pem"),
          platform: "linux",
        });
        assert.equal(agentEnv[USE_SYSTEM_CA_VAR], undefined);
        assert.equal(agentEnv[EXTRA_CA_VAR], join(env.dir, "linux-both.pem"));
        const [fromStore, fromUser] = await Promise.all([
          fetchFromChild(agentEnv, serverUrl),
          fetchFromChild(agentEnv, userServerUrl),
        ]);
        assert.equal(fromStore.code, 0, fromStore.out);
        assert.equal(fromStore.out, '{"ok":true}');
        assert.equal(fromUser.code, 0, fromUser.out);
        assert.equal(fromUser.out, '{"ok":true}');
      } finally {
        userServer.close();
      }
    },
  );

  /** Run an inline ESM script with FAKE_STORE preloaded so launch.ts sees a fake OS store root. */
  function runLaunchWithStore(script, { storeFile, cfgDir, binDir, extraEnv = {} }) {
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--import", FAKE_STORE, "--input-type=module", "-e", script],
        {
          env: cliEnv({
            AIAND_TEST_SYSTEM_STORE: storeFile,
            AIAND_CONFIG_DIR: cfgDir,
            AIAND_TEST_NODE: process.execPath,
            PATH: hermeticPath(binDir, "/usr/bin", "/bin"),
            NODE_USE_SYSTEM_CA: undefined,
            NODE_EXTRA_CA_CERTS: undefined,
            SSL_CERT_FILE: undefined,
            SSL_CERT_DIR: undefined,
            AIAND_SYSTEM_CA: undefined,
            ...extraEnv,
          }),
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
      child.stdin.end("\n");
    });
  }

  const CAPTURE_CA_ENV_STUB =
    '"$AIAND_TEST_NODE" -e \'const fs=require("node:fs"); fs.writeFileSync(process.env.AIAND_TEST_OUT, JSON.stringify({ use: process.env.NODE_USE_SYSTEM_CA ?? null, extra: process.env.NODE_EXTRA_CA_CERTS ?? null, ssl: process.env.SSL_CERT_FILE ?? null })); if (process.env.AIAND_TEST_MARKER) fs.writeFileSync(process.env.AIAND_TEST_MARKER, "");\'';

  test("installIfMissing passes the OS store to npm install -g", async () => {
    const runDir = mkdtempSync(join(env.dir, "npm-store-"));
    const cfgDir = join(runDir, "cfg");
    const binDir = join(runDir, "bin");
    const outFile = join(runDir, "npm-env.json");
    const marker = join(runDir, "installed-agent");
    const storeFile = join(runDir, "store.pem");
    const storePem = "-----BEGIN CERTIFICATE-----\nAIANDTESTNPMROOT\n-----END CERTIFICATE-----\n";
    writeFileSync(storeFile, storePem);
    plantStub(binDir, "npm", CAPTURE_CA_ENV_STUB);

    const launchUrl = new URL("../dist/agents/launch.js", import.meta.url).href;
    const script = `
      import { existsSync } from "node:fs";
      import { installIfMissing } from ${JSON.stringify(launchUrl)};
      Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
      const marker = ${JSON.stringify(marker)};
      const adapter = {
        id: "fixture-agent",
        label: "Fixture Agent",
        bin: "fixture-agent",
        install: { command: "npm install -g fixture-agent@1.0.0", url: "https://example.com" },
        detect: () => existsSync(marker) ? { installed: true, path: marker } : { installed: false, path: null },
      };
      try {
        await installIfMissing(adapter);
      } finally {
        process.stdin.destroy();
      }
    `;
    const r = await runLaunchWithStore(script, {
      storeFile,
      cfgDir,
      binDir,
      extraEnv: { AIAND_TEST_OUT: outFile, AIAND_TEST_MARKER: marker },
    });
    assert.equal(r.code, 0, r.stderr);
    const captured = JSON.parse(readFileSync(outFile, "utf8"));
    const expectedBundle = join(cfgDir, "system-ca.pem");
    assert.equal(captured.extra, expectedBundle);
    assert.equal(readFileSync(expectedBundle, "utf8"), storePem);
    assert.equal(captured.use, process.platform === "linux" ? null : "1");
    assert.equal(captured.ssl, null);
  });

  test("runAgentBinary passes the OS store to the spawned agent", async () => {
    const runDir = mkdtempSync(join(env.dir, "agent-store-"));
    const binDir = join(runDir, "bin");
    const storeFile = join(runDir, "store.pem");
    const storePem = "-----BEGIN CERTIFICATE-----\nAIANDTESTAGENTROOT\n-----END CERTIFICATE-----\n";
    writeFileSync(storeFile, storePem);
    plantStub(binDir, "pi", CAPTURE_CA_ENV_STUB);
    plantStub(binDir, "claude", CAPTURE_CA_ENV_STUB);

    const launchUrl = new URL("../dist/agents/launch.js", import.meta.url).href;
    const runOne = async (id) => {
      const cfgDir = join(runDir, `cfg-${id}`);
      const outFile = join(runDir, `${id}-env.json`);
      const script = `
        import { runAgentBinary } from ${JSON.stringify(launchUrl)};
        const adapter = { id: ${JSON.stringify(id)}, label: ${JSON.stringify(id)}, bin: ${JSON.stringify(id)} };
        await runAgentBinary(adapter, [], process.env);
      `;
      const r = await runLaunchWithStore(script, {
        storeFile,
        cfgDir,
        binDir,
        extraEnv: { AIAND_TEST_OUT: outFile },
      });
      assert.equal(r.code, 0, r.stderr);
      return { cfgDir, captured: JSON.parse(readFileSync(outFile, "utf8")) };
    };

    const pi = await runOne("pi");
    const expectedBundle = join(pi.cfgDir, "system-ca.pem");
    assert.equal(pi.captured.extra, expectedBundle);
    assert.equal(readFileSync(expectedBundle, "utf8"), storePem);
    assert.equal(pi.captured.use, process.platform === "linux" ? null : "1");
    assert.equal(pi.captured.ssl, null);

    const claude = await runOne("claude");
    assert.equal(claude.captured.extra, null);
    assert.equal(existsSync(join(claude.cfgDir, "system-ca.pem")), false);
    assert.equal(claude.captured.use, process.platform === "linux" ? null : "1");
    assert.equal(claude.captured.ssl, null);
  });
});

describe(
  "on names the setting only when an agent would refuse the connection",
  needsOpenssl,
  () => {
    const pi = { id: "pi", label: "Pi", bin: "pi" };

    test("a root Pi's own set lacks, in use for the gateway: the note names the setting", async () => {
      const [note] = await storeTrustNotes(pi, { url: serverUrl, env: {}, certs: [pki.ca] });
      assert.match(note, /Pi would not trust the certificate https:\/\/127\.0\.0\.1:\d+ presents/);
      assert.match(note, /NODE_USE_SYSTEM_CA=1/);
      assert.match(note, /`aiand pi`/);
    });

    test("NODE_USE_SYSTEM_CA=0 is no reason to stay quiet", async () => {
      const notes = await storeTrustNotes(pi, {
        url: serverUrl,
        env: { NODE_USE_SYSTEM_CA: "0" },
        certs: [pki.ca],
      });
      assert.equal(notes.length, 1);
    });

    test("a refusal the store's roots would not cure names no setting", async () => {
      assert.deepEqual(
        await storeTrustNotes(pi, { url: serverUrl, env: {}, certs: [pki.other] }),
        [],
      );
    });

    test("extra roots in the store that the gateway does not use: no note", async () => {
      const notes = await storeTrustNotes(pi, {
        url: serverUrl,
        env: {},
        certs: ["APPLE-OR-MDM-ROOT"],
        roots: [...tls.getCACertificates("bundled"), pki.ca],
      });
      assert.deepEqual(notes, []);
    });

    test("nothing to say when the store adds nothing, the agent reads it, or it is off", async () => {
      const url = serverUrl;
      assert.deepEqual(await storeTrustNotes(pi, { url, env: {}, certs: [] }), []);
      assert.deepEqual(
        await storeTrustNotes(pi, { url, env: { NODE_USE_SYSTEM_CA: "1" }, certs: ["C"] }),
        [],
      );
      assert.deepEqual(
        await storeTrustNotes(pi, { url, env: { AIAND_SYSTEM_CA: "0" }, certs: ["C"] }),
        [],
      );
      assert.deepEqual(
        await storeTrustNotes(pi, { url: "http://127.0.0.1:9", env: {}, certs: ["C"] }),
        [],
      );
      for (const id of ["claude", "codex", "opencode", "copilot", "copilot-app", "hermes"]) {
        assert.deepEqual(
          await storeTrustNotes({ id, label: id, bin: id }, { url, env: {}, certs: ["C"] }),
          [],
        );
      }
    });

    test("behind a proxy the check cannot run, so the note says when it applies", async () => {
      const [note] = await storeTrustNotes(pi, {
        url: serverUrl,
        env: { HTTPS_PROXY: "http://proxy.example:8080" },
        certs: ["C"],
      });
      assert.match(note, /^If your network inspects HTTPS/);
    });
  },
);

test("both installers' release helpers read the store and name an untrusted root", () => {
  for (const file of ["../install.sh", "../install.ps1"]) {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.match(text, /tls\.getCACertificates\("system"\)/, file);
    assert.match(text, /tls\.setDefaultCACertificates\(\[\.\.\.current, \.\.\.added\]\)/, file);
    assert.match(text, /its certificate is not trusted on this computer/, file);
    for (const bundle of LINUX_BUNDLES)
      assert.ok(text.includes(`"${bundle}"`), `${file}: ${bundle}`);
  }
});
