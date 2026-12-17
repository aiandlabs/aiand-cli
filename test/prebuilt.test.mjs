import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import test, { after, before, beforeEach } from "node:test";
import { pathToFileURL } from "node:url";
import { PI_GUARD_CONFIG_FILE } from "../dist/agents/pi/guard-path.js";
import {
  buildPrebuilt,
  findWindowsKitTool,
  MACOS_ENTITLEMENTS,
  macOSSigningFromEnv,
  removeWindowsSignature,
  resolveMacOSEntitlements,
  seaConfiguration,
  signMacOSPrebuilt,
  signWindowsPrebuilt,
  windowsSigningFromEnv,
} from "../scripts/build-prebuilt.mjs";
import { assertMode, cliEnv, FAKE_API_KEY, hermeticPath } from "./helpers.mjs";
import { child, findAll, parseXml } from "./xml.mjs";

const CHILD_TIMEOUT_MS = 30_000;
const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const requestedUrls = [];
const tunnelOrigins = new WeakMap();
const tunnelSockets = new Set();
let root;
let outputDir;
let artifact;
let home;
let config;
let emptyPath;
let proxy;
let proxyUrl;
let api;
let apiUrl;

function listen(server) {
  server.listen(0, "127.0.0.1");
  return once(server, "listening");
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

function artifactEnv(overrides = {}) {
  return cliEnv({
    HOME: home,
    USERPROFILE: home,
    AIAND_HOME: home,
    AIAND_CONFIG_DIR: config,
    AIAND_API_KEY: FAKE_API_KEY,
    AIAND_BASE_URL: apiUrl,
    AIAND_AUTH_URL: undefined,
    PATH: emptyPath,
    HTTP_PROXY: undefined,
    HTTPS_PROXY: undefined,
    http_proxy: undefined,
    https_proxy: undefined,
    ALL_PROXY: undefined,
    all_proxy: undefined,
    NO_PROXY: undefined,
    no_proxy: undefined,
    NODE_OPTIONS: undefined,
    NODE_USE_ENV_PROXY: undefined,
    AIAND_PROXY_RELAUNCHED: undefined,
    ...overrides,
  });
}

function runArtifact(args, env = artifactEnv(), executable = artifact) {
  const child = spawn(executable, args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const kill = () => {
    if (process.platform !== "win32" && child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
        return;
      } catch {
        // The process group has already exited.
      }
    }
    child.kill("SIGKILL");
  };
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, CHILD_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      kill();
      assert.equal(
        timedOut,
        false,
        `artifact did not finish within ${CHILD_TIMEOUT_MS} ms (signal ${signal}); proxy saw ${JSON.stringify(requestedUrls)}\n${stderr}`,
      );
      resolve({ code, stdout, stderr });
    });
  });
}

function forward(req, res, target) {
  assert.equal(target.protocol, "http:");
  assert.equal(target.hostname, "127.0.0.1");
  requestedUrls.push(target.href);
  const upstream = request(
    "http://127.0.0.1",
    {
      method: "GET",
      port: target.port,
      path: `${target.pathname}${target.search}`,
      headers: { ...req.headers, host: target.host },
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end("test proxy upstream error");
  });
  req.pipe(upstream);
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "aiand-prebuilt-"));
  outputDir = join(root, "artifact");
  home = join(root, "home");
  config = join(root, "config");
  emptyPath = join(root, "empty-path");
  for (const dir of [home, config, emptyPath]) mkdirSync(dir, { recursive: true });

  proxy = createServer((req, res) => {
    try {
      const target = new URL(req.url);
      if (req.method !== "GET" || target.protocol !== "http:") throw new Error("unsupported");
      forward(req, res, target);
    } catch {
      res.writeHead(400);
      res.end("the test proxy only forwards loopback plain GET requests with absolute URLs");
      req.resume();
    }
  });

  // Copied from proxy-relaunch: this Node release tunnels even plain HTTP
  // through CONNECT. Feed the plain GET through the same loopback forwarder.
  const tunnel = createServer((req, res) => {
    try {
      const origin = tunnelOrigins.get(req.socket);
      if (req.method !== "GET" || origin === undefined) throw new Error("unsupported");
      forward(req, res, new URL(req.url, origin));
    } catch {
      res.writeHead(400);
      res.end("bad tunneled request");
      req.resume();
    }
  });
  proxy.on("connect", (req, socket, head) => {
    tunnelOrigins.set(socket, `http://${req.url}`);
    tunnelSockets.add(socket);
    socket.once("close", () => tunnelSockets.delete(socket));
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) socket.unshift(head);
    tunnel.emit("connection", socket);
  });

  api = createServer((req, res) => {
    res.writeHead(req.url === "/v1/models" ? 200 : 404, {
      "Content-Type": "application/json",
    });
    res.end(
      JSON.stringify(
        req.url === "/v1/models"
          ? {
              data: [
                {
                  id: "zai-org/glm-5.3",
                  capabilities: ["tools"],
                  reasoning_efforts: ["high"],
                },
              ],
            }
          : { error: "stub error" },
      ),
    );
    req.resume();
  });

  await Promise.all([listen(proxy), listen(api)]);
  proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  apiUrl = `http://127.0.0.1:${api.address().port}`;
  artifact = await buildPrebuilt(outputDir);
});

beforeEach(() => {
  requestedUrls.length = 0;
});

after(async () => {
  for (const socket of tunnelSockets) socket.destroy();
  await Promise.all([close(proxy), close(api)]);
  rmSync(root, { recursive: true, force: true });
  for (const dir of stagedDirs) rmSync(dir, { recursive: true, force: true });
});

// The shared temp directories the POSIX launcher refuses to bake a path in
// (src/agents/codex/launcher.ts): anyone may recreate a path there once it is
// cleaned up.
const SHARED_TEMP_ROOTS = ["/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp", "/dev/shm"];
const stagedDirs = [];

function underSharedTemp(path) {
  return SHARED_TEMP_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
}

function stageArtifactIn(base) {
  const dir = mkdtempSync(join(base, "aiand-prebuilt-stage-"));
  stagedDirs.push(dir);
  chmodSync(dir, 0o700);
  const copy = join(dir, basename(artifact));
  copyFileSync(artifact, copy);
  chmodSync(copy, 0o755);
  return copy;
}

/**
 * The artifact at a path the launcher may bake: outside the shared temp
 * directories, in a directory only this user can write. Linux test temp dirs
 * live under /tmp, so the artifact is copied to the runner's own temp dir
 * (RUNNER_TEMP in CI) or the user's runtime dir; null when neither exists.
 */
function privateArtifact() {
  if (process.platform === "win32") return artifact;
  if (!underSharedTemp(artifact) && !underSharedTemp(realpathSync(artifact))) return artifact;
  for (const base of [process.env.RUNNER_TEMP, process.env.XDG_RUNTIME_DIR]) {
    if (!base || !isAbsolute(base) || !existsSync(base)) continue;
    if (underSharedTemp(base) || underSharedTemp(realpathSync(base))) continue;
    return stageArtifactIn(base);
  }
  return null;
}

/** The artifact at a path under a shared temp directory. */
function sharedTempArtifact() {
  if (underSharedTemp(artifact)) return artifact;
  return stageArtifactIn("/tmp");
}

test("seaConfiguration embeds pi-guard.mjs and omits --use-system-ca on Linux only", () => {
  const main = join(root, "main.cjs");
  const output = join(root, "sea.blob");
  const embeddedPackage = join(root, "package.json");
  const embeddedGuard = join(root, "guard.js");
  for (const platform of ["darwin", "win32"]) {
    assert.deepEqual(
      seaConfiguration(main, output, embeddedPackage, { piGuard: embeddedGuard, platform }),
      {
        main,
        output,
        assets: { "package.json": embeddedPackage, "pi-guard.mjs": embeddedGuard },
        disableExperimentalSEAWarning: true,
        useCodeCache: false,
        useSnapshot: false,
        execArgv: ["--use-env-proxy", "--use-system-ca"],
        execArgvExtension: "none",
      },
    );
  }
  assert.deepEqual(
    seaConfiguration(main, output, embeddedPackage, { piGuard: embeddedGuard, platform: "linux" }),
    {
      main,
      output,
      assets: { "package.json": embeddedPackage, "pi-guard.mjs": embeddedGuard },
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
      useSnapshot: false,
      execArgv: ["--use-env-proxy"],
      execArgvExtension: "none",
    },
  );
});

test("macOSSigningFromEnv returns null without release signing configuration", () => {
  assert.equal(macOSSigningFromEnv({ PATH: "/bin" }), null);
});

test("macOSSigningFromEnv accepts complete configuration and rejects partial or empty configuration", () => {
  const variables = {
    AIAND_MACOS_SIGNING_IDENTITY: "Developer ID Application: Example (TEAMID)",
    AIAND_MACOS_NOTARY_KEY_PATH: join(root, "fake-auth-key.p8"),
    AIAND_MACOS_NOTARY_KEY_ID: "FAKEKEYID",
    AIAND_MACOS_NOTARY_ISSUER: "00000000-0000-0000-0000-000000000000",
  };
  assert.deepEqual(macOSSigningFromEnv(variables), {
    identity: "Developer ID Application: Example (TEAMID)",
    notaryKeyPath: join(root, "fake-auth-key.p8"),
    notaryKeyId: "FAKEKEYID",
    notaryIssuer: "00000000-0000-0000-0000-000000000000",
  });

  for (const name of Object.keys(variables)) {
    const partial = { ...variables };
    delete partial[name];
    assert.throws(() => macOSSigningFromEnv(partial), new RegExp(name));
    assert.throws(() => macOSSigningFromEnv({ ...variables, [name]: "" }), new RegExp(name));
  }

  const customEntitlements = join(root, "custom.plist");
  assert.deepEqual(
    macOSSigningFromEnv({ ...variables, AIAND_MACOS_ENTITLEMENTS: customEntitlements }),
    {
      identity: "Developer ID Application: Example (TEAMID)",
      notaryKeyPath: join(root, "fake-auth-key.p8"),
      notaryKeyId: "FAKEKEYID",
      notaryIssuer: "00000000-0000-0000-0000-000000000000",
      entitlements: customEntitlements,
    },
  );
  assert.throws(
    () => macOSSigningFromEnv({ ...variables, AIAND_MACOS_ENTITLEMENTS: "   " }),
    /AIAND_MACOS_ENTITLEMENTS/,
  );
  // Relative or in-repo entitlements overrides are ignored rather than trusted.
  assert.deepEqual(
    macOSSigningFromEnv({ ...variables, AIAND_MACOS_ENTITLEMENTS: "./custom.plist" }),
    {
      identity: "Developer ID Application: Example (TEAMID)",
      notaryKeyPath: join(root, "fake-auth-key.p8"),
      notaryKeyId: "FAKEKEYID",
      notaryIssuer: "00000000-0000-0000-0000-000000000000",
    },
  );
  assert.equal(
    resolveMacOSEntitlements({ AIAND_MACOS_ENTITLEMENTS: customEntitlements }),
    customEntitlements,
  );
  assert.equal(
    resolveMacOSEntitlements({ AIAND_MACOS_ENTITLEMENTS: "./custom.plist" }),
    MACOS_ENTITLEMENTS,
  );
  assert.equal(
    resolveMacOSEntitlements({
      AIAND_MACOS_ENTITLEMENTS: join(process.cwd(), "packaging", "macos", "entitlements.plist"),
    }),
    MACOS_ENTITLEMENTS,
  );
  // Paths whose first repo-relative segment starts with `..` (e.g. `..signing/`) are still inside the repo.
  assert.equal(
    resolveMacOSEntitlements({
      AIAND_MACOS_ENTITLEMENTS: join(process.cwd(), "..signing", "custom.plist"),
    }),
    MACOS_ENTITLEMENTS,
  );
});

test("packaging/macos/entitlements.plist grants only the V8 hardened-runtime entitlements", () => {
  const raw = readFileSync(MACOS_ENTITLEMENTS, "utf8");
  const plist = parseXml(raw);
  const dict = child(plist, "dict");
  const keys = findAll(dict, "key").map((node) => node.text);
  assert.deepEqual(keys.sort(), [
    "com.apple.security.cs.allow-jit",
    "com.apple.security.cs.allow-unsigned-executable-memory",
  ]);
  assert.equal(findAll(dict, "true").length, 2);
  assert.equal(findAll(dict, "false").length, 0);
  for (const forbidden of [
    "com.apple.security.get-task-allow",
    "com.apple.security.cs.allow-dyld-environment-variables",
    "com.apple.security.cs.disable-library-validation",
  ]) {
    assert.equal(raw.includes(forbidden), false, `must not include ${forbidden}`);
  }
});

test("macOS hardened-runtime binary signed with entitlements.plist executes cleanly", {
  skip: process.platform !== "darwin",
}, () => {
  const dir = mkdtempSync(join(root, "hardened-"));
  const hardened = join(dir, basename(artifact));
  copyFileSync(artifact, hardened);
  execFileSync("plutil", ["-lint", MACOS_ENTITLEMENTS], { stdio: "pipe" });
  execFileSync(
    "codesign",
    [
      "--force",
      "--sign",
      "-",
      "--options",
      "runtime",
      "--entitlements",
      MACOS_ENTITLEMENTS,
      hardened,
    ],
    { stdio: "pipe" },
  );
  const version = execFileSync(hardened, ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  assert.equal(version, packageJson.version);
});

test("windowsSigningFromEnv returns null without release signing configuration", () => {
  assert.equal(windowsSigningFromEnv({ PATH: "C:\\Windows\\System32" }), null);
});

test("windowsSigningFromEnv accepts complete configuration and rejects partial or empty configuration", () => {
  const variables = {
    AIAND_WINDOWS_SIGNING_CERTIFICATE_SHA1: "0123456789ABCDEF0123456789ABCDEF01234567",
    AIAND_WINDOWS_SIGNING_TIMESTAMP_URL: "https://timestamp.example.com/rfc3161",
  };
  assert.deepEqual(windowsSigningFromEnv(variables), {
    certificateSha1: "0123456789ABCDEF0123456789ABCDEF01234567",
    timestampUrl: "https://timestamp.example.com/rfc3161",
  });

  for (const name of Object.keys(variables)) {
    const partial = { ...variables };
    delete partial[name];
    assert.throws(() => windowsSigningFromEnv(partial), new RegExp(name));
    assert.throws(() => windowsSigningFromEnv({ ...variables, [name]: "" }), new RegExp(name));
  }
});

test("windowsSigningFromEnv accepts Azure Trusted Signing and rejects partial or ambiguous configs", () => {
  const variables = {
    AIAND_WINDOWS_SIGNING_DLIB: "C:\\Tools\\Azure.CodeSigning.Dlib.dll",
    AIAND_WINDOWS_SIGNING_METADATA_FILE: "C:\\Tools\\metadata.json",
    AIAND_WINDOWS_SIGNING_TIMESTAMP_URL: "http://timestamp.acs.microsoft.com",
  };
  assert.deepEqual(windowsSigningFromEnv(variables), {
    dlibPath: "C:\\Tools\\Azure.CodeSigning.Dlib.dll",
    metadataPath: "C:\\Tools\\metadata.json",
    timestampUrl: "http://timestamp.acs.microsoft.com",
  });

  for (const name of Object.keys(variables)) {
    const partial = { ...variables };
    delete partial[name];
    assert.throws(() => windowsSigningFromEnv(partial), new RegExp(name));
    assert.throws(() => windowsSigningFromEnv({ ...variables, [name]: "  " }), new RegExp(name));
  }

  assert.throws(
    () =>
      windowsSigningFromEnv({
        ...variables,
        AIAND_WINDOWS_SIGNING_CERTIFICATE_SHA1: "0123456789ABCDEF0123456789ABCDEF01234567",
      }),
    /not both/,
  );
  assert.throws(
    () =>
      windowsSigningFromEnv({
        AIAND_WINDOWS_SIGNING_DLIB: "./src/agents/custom.dll",
        AIAND_WINDOWS_SIGNING_METADATA_FILE: "./metadata.json",
        AIAND_WINDOWS_SIGNING_TIMESTAMP_URL: "http://timestamp.acs.microsoft.com",
      }),
    /absolute path outside the repository/,
  );
});

test("removeWindowsSignature invokes signtool remove /s and tolerates missing signtool when optional", () => {
  const target = join(root, "aiand-win32-x64.exe");
  const commands = [];
  const exec = (command, args, options) => commands.push([command, args, options]);

  assert.equal(removeWindowsSignature(target, exec, { env: {} }), true);
  assert.deepEqual(commands, [["signtool", ["remove", "/s", target], { stdio: "inherit" }]]);

  // Ambient SIGNTOOL overrides are ignored so signing always invokes signtool.
  const externalSigntool = join(root, "signtool.exe");
  const ignoredOverrideCommands = [];
  assert.equal(
    removeWindowsSignature(
      target,
      (command, args) => ignoredOverrideCommands.push([command, args]),
      { env: { SIGNTOOL: externalSigntool } },
    ),
    true,
  );
  assert.deepEqual(ignoredOverrideCommands, [["signtool", ["remove", "/s", target]]]);

  const missingExec = () => {
    throw Object.assign(new Error("spawn signtool ENOENT"), { code: "ENOENT" });
  };
  assert.equal(
    removeWindowsSignature(target, missingExec, { required: false, platform: "linux", env: {} }),
    false,
  );
  assert.throws(
    () =>
      removeWindowsSignature(target, missingExec, { required: true, platform: "linux", env: {} }),
    /ENOENT/,
  );

  const failingExec = () => {
    throw new Error("signtool failed");
  };
  assert.throws(
    () =>
      removeWindowsSignature(target, failingExec, { required: false, platform: "linux", env: {} }),
    /signtool failed/,
  );

  let ignoredCmd = null;
  removeWindowsSignature(
    target,
    (cmd) => {
      ignoredCmd = cmd;
      throw Object.assign(new Error("spawn signtool ENOENT"), { code: "ENOENT" });
    },
    { required: false, platform: "linux", env: { SIGNTOOL: "./tools/signtool.exe" } },
  );
  assert.equal(ignoredCmd, "signtool");
});

test("findWindowsKitTool ignores ambient ProgramFiles(x86) overrides", () => {
  const externalBase = mkdtempSync(join(root, "pf86-"));
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const toolDir = join(externalBase, "Windows Kits", "10", "bin", "10.0.22621.0", arch);
  mkdirSync(toolDir, { recursive: true });
  const fakeTool = join(toolDir, "signtool.exe");
  writeFileSync(fakeTool, "");

  const found = findWindowsKitTool("signtool.exe");
  assert.notEqual(found, fakeTool);
});

test("signWindowsPrebuilt signs and verifies with SHA-256 and an RFC 3161 timestamp", () => {
  const signedArtifact = join(root, "aiand-win32-x64.exe");
  const certificateSha1 = "0123456789ABCDEF0123456789ABCDEF01234567";
  const timestampUrl = "https://timestamp.example.com/rfc3161";
  const commands = [];
  const exec = (command, args, options) => commands.push([command, args, options]);

  signWindowsPrebuilt(signedArtifact, { certificateSha1, timestampUrl }, exec, { env: {} });

  assert.deepEqual(commands, [
    [
      "signtool",
      [
        "sign",
        "/fd",
        "SHA256",
        "/sha1",
        certificateSha1,
        "/tr",
        timestampUrl,
        "/td",
        "SHA256",
        signedArtifact,
      ],
      { stdio: "inherit" },
    ],
    ["signtool", ["verify", "/pa", "/all", "/v", signedArtifact], { stdio: "inherit" }],
  ]);

  const externalSigntool = join(root, "signtool.exe");
  const ignoredOverrideCommands = [];
  signWindowsPrebuilt(
    signedArtifact,
    { certificateSha1, timestampUrl },
    (command, args) => ignoredOverrideCommands.push([command, args]),
    { env: { SIGNTOOL: externalSigntool } },
  );
  assert.equal(ignoredOverrideCommands[0][0], "signtool");
  assert.equal(ignoredOverrideCommands[1][0], "signtool");
});

test("signWindowsPrebuilt supports Azure Trusted Signing with /dlib and /dmdf", () => {
  const signedArtifact = join(root, "aiand-win32-x64.exe");
  const dlibPath = "C:\\Tools\\Azure.CodeSigning.Dlib.dll";
  const metadataPath = "C:\\Tools\\metadata.json";
  const timestampUrl = "http://timestamp.acs.microsoft.com";
  const commands = [];
  const exec = (command, args, options) => commands.push([command, args, options]);

  signWindowsPrebuilt(signedArtifact, { dlibPath, metadataPath, timestampUrl }, exec, { env: {} });

  assert.deepEqual(commands, [
    [
      "signtool",
      [
        "sign",
        "/fd",
        "SHA256",
        "/dlib",
        dlibPath,
        "/dmdf",
        metadataPath,
        "/tr",
        timestampUrl,
        "/td",
        "SHA256",
        signedArtifact,
      ],
      { stdio: "inherit" },
    ],
    ["signtool", ["verify", "/pa", "/all", "/v", signedArtifact], { stdio: "inherit" }],
  ]);

  assert.throws(
    () =>
      signWindowsPrebuilt(
        signedArtifact,
        {
          certificateSha1: "0123456789ABCDEF0123456789ABCDEF01234567",
          dlibPath,
          metadataPath,
          timestampUrl,
        },
        exec,
      ),
    /cannot combine/,
  );
  assert.throws(
    () => signWindowsPrebuilt(signedArtifact, { dlibPath, timestampUrl }, exec),
    /either certificateSha1 or both dlibPath and metadataPath/,
  );
});

test("signWindowsPrebuilt stops when signing fails", () => {
  const commands = [];
  const exec = (command, args) => {
    commands.push([command, args]);
    throw new Error("simulated signing failure");
  };

  assert.throws(
    () =>
      signWindowsPrebuilt(
        join(root, "aiand-win32-x64.exe"),
        {
          certificateSha1: "0123456789ABCDEF0123456789ABCDEF01234567",
          timestampUrl: "https://timestamp.example.com/rfc3161",
        },
        exec,
      ),
    /simulated signing failure/,
  );
  assert.equal(commands.length, 1);
  assert.equal(commands[0][1][0], "sign");
});

test("signMacOSPrebuilt signs with entitlements, notarizes without stapling bare Mach-O, verifies, and removes its temporary zip", async () => {
  const directory = mkdtempSync(join(root, "signed-"));
  const signedArtifact = join(directory, "aiand-darwin-arm64");
  const zip = `${signedArtifact}.notary.zip`;
  writeFileSync(signedArtifact, "fake injected artifact");
  const commands = [];
  const exec = (command, args) => {
    commands.push([command, args]);
    if (command === "ditto") writeFileSync(zip, "fake notarization archive");
  };

  await signMacOSPrebuilt(
    signedArtifact,
    {
      identity: "Developer ID Application: Example (TEAMID)",
      notaryKeyPath: join(root, "fake-auth-key.p8"),
      notaryKeyId: "FAKEKEYID",
      notaryIssuer: "00000000-0000-0000-0000-000000000000",
    },
    exec,
  );

  assert.deepEqual(commands, [
    [
      "codesign",
      [
        "--sign",
        "Developer ID Application: Example (TEAMID)",
        "--options",
        "runtime",
        "--timestamp",
        "--entitlements",
        MACOS_ENTITLEMENTS,
        signedArtifact,
      ],
    ],
    ["ditto", ["-c", "-k", "--keepParent", signedArtifact, zip]],
    [
      "xcrun",
      [
        "notarytool",
        "submit",
        zip,
        "--key",
        join(root, "fake-auth-key.p8"),
        "--key-id",
        "FAKEKEYID",
        "--issuer",
        "00000000-0000-0000-0000-000000000000",
        "--wait",
      ],
    ],
    ["codesign", ["--verify", "--strict", signedArtifact]],
    ["spctl", ["--assess", "--type", "execute", signedArtifact]],
  ]);
  assert.equal(
    commands.some(([, args]) => args.includes("stapler")),
    false,
    "bare Mach-O binaries must not be passed to xcrun stapler",
  );
  assert.deepEqual(readdirSync(directory), [basename(signedArtifact)]);
});

test("signMacOSPrebuilt cleans up and stops when notarization fails", async () => {
  const directory = mkdtempSync(join(root, "notary-failure-"));
  const signedArtifact = join(directory, "aiand-darwin-arm64");
  const zip = `${signedArtifact}.notary.zip`;
  writeFileSync(signedArtifact, "fake injected artifact");
  const commands = [];
  const exec = (command, args) => {
    commands.push([command, args]);
    if (command === "ditto") writeFileSync(zip, "fake notarization archive");
    if (command === "xcrun" && args[0] === "notarytool") {
      throw new Error("simulated notarization failure");
    }
  };

  await assert.rejects(
    signMacOSPrebuilt(
      signedArtifact,
      {
        identity: "Developer ID Application: Example (TEAMID)",
        notaryKeyPath: join(root, "fake-auth-key.p8"),
        notaryKeyId: "FAKEKEYID",
        notaryIssuer: "00000000-0000-0000-0000-000000000000",
      },
      exec,
    ),
    /simulated notarization failure/,
  );

  assert.equal(commands.length, 3);
  assert.equal(
    commands.some(
      ([command, args]) =>
        args.includes("stapler") || args.includes("--verify") || command === "spctl",
    ),
    false,
  );
  assert.deepEqual(readdirSync(directory), [basename(signedArtifact)]);
});

test("buildPrebuilt rejects macOS signing configuration on other hosts", {
  skip: process.platform === "darwin",
}, async () => {
  await assert.rejects(
    buildPrebuilt(join(root, "rejected"), {
      identity: "Developer ID Application: Example (TEAMID)",
      notaryKeyPath: join(root, "fake-auth-key.p8"),
      notaryKeyId: "FAKEKEYID",
      notaryIssuer: "00000000-0000-0000-0000-000000000000",
    }),
    /only supported on macOS/,
  );
});

test("buildPrebuilt rejects Windows signing configuration on other hosts", {
  skip: process.platform === "win32",
}, async () => {
  await assert.rejects(
    buildPrebuilt(join(root, "rejected-windows"), null, {
      certificateSha1: "0123456789ABCDEF0123456789ABCDEF01234567",
      timestampUrl: "https://timestamp.example.com/rfc3161",
    }),
    new Error("Signed Windows prebuilt builds are only supported on Windows."),
  );
});

test("buildPrebuilt emits one relocated executable for --version and --help", async () => {
  assert.deepEqual(readdirSync(outputDir), [basename(artifact)]);
  const version = await runArtifact(["--version"]);
  assert.equal(version.code, 0, version.stderr || version.stdout);
  assert.equal(version.stdout.trim(), packageJson.version);

  const help = await runArtifact(["--help"]);
  assert.equal(help.code, 0, help.stderr || help.stdout);
  assert.equal(help.stderr.includes("ExperimentalWarning"), false, help.stderr);
  assert.equal(help.stderr.includes("single executable"), false, help.stderr);
});

test("the prebuilt executable uses HTTP_PROXY without Node on PATH or proxy startup environment", async () => {
  const env = artifactEnv({ HTTP_PROXY: proxyUrl });
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.NODE_USE_ENV_PROXY, undefined);
  assert.equal(env.AIAND_PROXY_RELAUNCHED, undefined);
  assert.equal(env.PATH, emptyPath);

  const result = await runArtifact(["models", "--json"], env);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.ok(
    requestedUrls.includes(`${apiUrl}/v1/models`),
    `proxy did not record the models request: ${JSON.stringify(requestedUrls)}`,
  );
});

function makeAgentStubs(dir, capturePath) {
  mkdirSync(dir, { recursive: true });
  for (const name of ["codex", "pi", "jouzu"]) {
    if (process.platform === "win32") {
      const body =
        name === "codex"
          ? `@echo off\r\nif "%~1"=="--version" (echo codex-cli 0.177.0 & exit /b 0)\r\necho %*>"${capturePath}"\r\n`
          : "@echo off\r\necho stub 1.0.0\r\n";
      writeFileSync(join(dir, `${name}.cmd`), body);
    } else {
      const bin = join(dir, name);
      const body =
        name === "codex"
          ? `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.177.0"; exit 0; fi\nprintf '%s\\n' "$@" > "${capturePath}"\n`
          : "#!/bin/sh\necho 'stub 1.0.0'\n";
      writeFileSync(bin, body);
      chmodSync(bin, 0o755);
    }
  }
  const sysDirs = process.platform === "win32" ? [] : ["/usr/bin", "/bin"];
  return hermeticPath(dir, ...sysDirs);
}

test("the prebuilt executable wires codex on/status/off and run-agent codex without index.js", async (t) => {
  const executable = privateArtifact();
  if (executable === null) {
    t.skip("no private directory outside the shared temp dirs to stage the artifact in");
    return;
  }
  const run = (args, env) => runArtifact(args, env, executable);
  const stubDir = join(root, "codex-stub-bin");
  const capturePath = join(root, "codex-argv.txt");
  const env = artifactEnv({
    PATH: makeAgentStubs(stubDir, capturePath),
    AIAND_ALLOW_KEY_TO: apiUrl,
  });
  const on = await run(["codex", "on", "--model", "zai-org/glm-5.3"], env);
  assert.equal(on.code, 0, on.stderr || on.stdout);

  const profilePath = join(home, ".codex", "aiand.config.toml");
  const profile = readFileSync(profilePath, "utf8");
  const expectedArtifact = realpathSync(executable);
  assert.match(
    profile,
    new RegExp(
      `^command = ${JSON.stringify(expectedArtifact).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
      "m",
    ),
  );
  assert.match(
    profile,
    new RegExp(
      `^args = \\["key", "export", "--for", ${JSON.stringify(apiUrl).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]$`,
      "m",
    ),
  );
  assert.doesNotMatch(profile, /index\.js/);

  // Executing the baked auth command directly prints the API key.
  const exported = await run(["key", "export", "--for", apiUrl], env);
  assert.equal(exported.code, 0, exported.stderr || exported.stdout);
  assert.equal(exported.stdout.trim(), FAKE_API_KEY);

  const status = await run(["codex", "status", "--json"], env);
  assert.equal(status.code, 0, status.stderr || status.stdout);
  assert.equal(JSON.parse(status.stdout).state, "on");

  const off = await run(["codex", "off"], env);
  assert.equal(off.code, 0, off.stderr || off.stdout);
  assert.equal(existsSync(profilePath), false);

  // run-agent codex passes the SEA executable directly with no stray argv[1].
  const launch = await run(["run-agent", "codex", "--model", "zai-org/glm-5.3"], env);
  assert.equal(launch.code, 0, launch.stderr || launch.stdout);
  const captured = readFileSync(capturePath, "utf8");
  assert.ok(
    captured.includes(`command = ${JSON.stringify(expectedArtifact)}`),
    `expected SEA artifact path in run-agent overrides:\n${captured}`,
  );
  assert.ok(
    captured.includes('args = ["key", "export",'),
    `expected clean args without run-agent or index.js:\n${captured}`,
  );
  assert.equal(captured.includes("index.js"), false, captured);
});

test("the prebuilt executable in a shared temp dir is not baked as the Codex auth command", {
  skip: process.platform === "win32",
}, async () => {
  const executable = sharedTempArtifact();
  const env = artifactEnv({
    PATH: makeAgentStubs(join(root, "codex-shared-stub-bin"), join(root, "codex-shared-argv.txt")),
    AIAND_ALLOW_KEY_TO: apiUrl,
  });
  const on = await runArtifact(["codex", "on", "--model", "zai-org/glm-5.3"], env, executable);
  assert.equal(on.code, 0, on.stderr || on.stdout);
  const profilePath = join(home, ".codex", "aiand.config.toml");
  const profile = readFileSync(profilePath, "utf8");
  assert.match(profile, /^command = "aiand"$/m);
  assert.equal(profile.includes(executable), false, profile);
  assert.match(on.stdout + on.stderr, /aiand key export/);

  const off = await runArtifact(["codex", "off"], env, executable);
  assert.equal(off.code, 0, off.stderr || off.stdout);
  assert.equal(existsSync(profilePath), false);
});

test("the prebuilt executable materializes the pi/jouzu guard asset under configDir and strips it on off", async () => {
  const jouzuHome = join(home, "jouzu-home");
  const stubDir = join(root, "pi-stub-bin");
  const env = artifactEnv({
    JOUZU_HOME: jouzuHome,
    AIAND_ALLOW_KEY_TO: apiUrl,
    PATH: makeAgentStubs(stubDir, join(root, "unused-argv.txt")),
  });
  const expectedGuard = join(config, PI_GUARD_CONFIG_FILE);

  for (const [agent, settingsPath] of [
    ["pi", join(home, ".pi", "agent", "settings.json")],
    ["jouzu", join(jouzuHome, "agent", "settings.json")],
  ]) {
    const on = await runArtifact([agent, "on", "--model", "zai-org/glm-5.3"], env);
    assert.equal(on.code, 0, on.stderr || on.stdout);
    assert.equal(existsSync(expectedGuard), true, `${agent} materialized ${expectedGuard}`);
    assertMode(expectedGuard, 0o600);
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    assert.ok(
      Array.isArray(settings.extensions) && settings.extensions.includes(expectedGuard),
      `${agent} settings.json did not register ${expectedGuard}: ${JSON.stringify(settings)}`,
    );

    const mod = await import(`${pathToFileURL(expectedGuard).href}?agent=${agent}&t=${Date.now()}`);
    let handler;
    mod.default({
      on(event, registered) {
        assert.equal(event, "tool_call");
        handler = registered;
      },
    });
    assert.equal(
      (await handler({ toolName: "bash", input: { command: "aiand key export" } }))?.block,
      true,
    );

    const off = await runArtifact([agent, "off"], env);
    assert.equal(off.code, 0, off.stderr || off.stdout);
    if (existsSync(settingsPath)) {
      const afterOff = JSON.parse(readFileSync(settingsPath, "utf8"));
      assert.equal(afterOff.extensions?.includes(expectedGuard) ?? false, false);
    }
  }
});
