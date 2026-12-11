import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  caseDir,
  controlledNodePath,
  HAS_BASH,
  hostPrebuiltAssetName,
  leftovers,
  newReleaseDouble,
  OWNERSHIP_MARKER,
  PWSH,
  prebuiltFixtureBytes,
  publishToDouble,
  ROOT,
  runInstaller,
  seedInstall,
} from "./installer-fixtures.mjs";

const HOSTS = [
  ["install.sh", "sh", HAS_BASH ? false : "no bash on PATH"],
  ["install.ps1", "ps1", PWSH ? false : "no pwsh on PATH"],
  // How AppLocker and App Control for Business run a script they have not approved.
  ["install.ps1 (Constrained Language Mode)", "ps1-clm", PWSH ? false : "no pwsh on PATH"],
];

let double;
before(async () => {
  double = await newReleaseDouble();
});
after(() => double.close());

let counter = 0;
const nextVersion = () => `10.${++counter}.0`;
const releaseEnv = (version) => ({
  AIAND_INSTALL_RELEASES_URL: `${double.base}/rel`,
  AIAND_INSTALL_NPM_REGISTRY: `${double.base}/npm`,
  AIAND_VERSION: version,
});
const installDir = (home) => join(home, ".aiand", "cli");
const packageAt = (home) =>
  JSON.parse(readFileSync(join(installDir(home), "package.json"), "utf8"));
const requestsSince = (offset) => double.requests.slice(offset);

function assertNoninteractiveLoginOffer(run) {
  assert.ok(run.stderr.includes("Done. Run 'aiand login' to sign in."));
  assert.ok(!run.stdout.includes("Log in to ai& now?"));
  assert.ok(!run.stderr.includes("Log in to ai& now?"));
}

function seedLaunchers(home) {
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const bash = join(bin, "aiand");
  const cmd = join(bin, "aiand.cmd");
  writeFileSync(bash, "#!/bin/sh\n# aiand launcher (seeded install)\nexit 99\n");
  chmodSync(bash, 0o755);
  writeFileSync(cmd, "@echo off\r\nREM aiand launcher (seeded install)\r\nexit /b 99\r\n");
  return {
    bash,
    cmd,
    bashBytes: readFileSync(bash),
    cmdBytes: readFileSync(cmd),
  };
}

function assertSeedPreserved(home, version, seeded) {
  assert.equal(packageAt(home).version, version);
  assert.ok(readFileSync(seeded.bash).equals(seeded.bashBytes), "the Bash launcher is untouched");
  assert.ok(readFileSync(seeded.cmd).equals(seeded.cmdBytes), "the cmd launcher is untouched");
  assert.deepEqual(leftovers(home), []);
}

function launcherWithControlledPath(kind, home, fixture) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, PATH: fixture.path, ...fixture.env };
  for (const [key, value] of Object.entries(fixture.env)) {
    if (value === undefined) delete env[key];
  }
  const bin = join(home, ".local", "bin");
  const launcher = join(bin, kind !== "sh" && process.platform === "win32" ? "aiand.cmd" : "aiand");
  const [command, args] =
    process.platform === "win32" && kind === "sh"
      ? ["bash", [launcher, "--version"]]
      : [launcher, ["--version"]];
  return spawnSync(command, args, {
    env,
    encoding: "utf8",
    // A .cmd launcher needs the host command processor on Windows, never Node.
    shell: process.platform === "win32" && kind !== "sh",
  });
}

for (const [file, kind, skip] of HOSTS) {
  test(`${file} installs a verified host prebuilt without Node on PATH`, { skip }, async () => {
    const c = caseDir();
    try {
      const version = nextVersion();
      publishToDouble(double, version, { prebuilt: prebuiltFixtureBytes(version) });
      const fixture = controlledNodePath(c.dir);
      const requestOffset = double.requests.length;
      const run = await runInstaller(kind, c.dir, {
        env: { ...releaseEnv(version), ...fixture.env },
        path: fixture.path,
      });
      assert.equal(run.status, 0, run.stderr);
      assertNoninteractiveLoginOffer(run);
      const installed = packageAt(run.home);
      assert.deepEqual(installed, { name: "@aiand/cli", version });
      const nativeName = process.platform === "win32" ? "aiand.exe" : "aiand";
      assert.ok(existsSync(join(installDir(run.home), nativeName)));
      for (const script of ["install.sh", "install.ps1"]) {
        assert.ok(
          readFileSync(join(installDir(run.home), script)).equals(readFileSync(join(ROOT, script))),
        );
      }
      assert.ok(existsSync(join(installDir(run.home), OWNERSHIP_MARKER)));
      assert.equal(existsSync(join(installDir(run.home), "dist", "index.js")), false);
      assert.deepEqual(leftovers(run.home), []);

      const launched = launcherWithControlledPath(kind, run.home, fixture);
      assert.equal(launched.status, 0, launched.stderr);
      assert.equal(launched.stdout.trim(), version);
      assert.ok(
        !requestsSince(requestOffset).some((path) => path.startsWith("/npm/")),
        "the prebuilt route never requests an npm manifest or tarball",
      );
      assert.ok(
        requestsSince(requestOffset).includes(
          `/rel/download/v${version}/${hostPrebuiltAssetName()}`,
        ),
      );
    } finally {
      c.cleanup();
    }
  });

  test(`${file} selects prebuilt when Node is below the installer minimum`, { skip }, async () => {
    const c = caseDir();
    try {
      const version = nextVersion();
      publishToDouble(double, version, { prebuilt: prebuiltFixtureBytes(version) });
      const fixture = controlledNodePath(c.dir, "old");
      const requestOffset = double.requests.length;
      const run = await runInstaller(kind, c.dir, {
        env: { ...releaseEnv(version), ...fixture.env },
        path: fixture.path,
      });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(packageAt(run.home).version, version);
      assert.ok(existsSync(fixture.oldNodeLog), "the old-Node probe actually ran");
      const calls = readFileSync(fixture.oldNodeLog, "utf8");
      assert.doesNotMatch(calls, /fetch-release|dist[\\/]index\.js/);
      assert.ok(!requestsSince(requestOffset).some((path) => path.startsWith("/npm/")));
    } finally {
      c.cleanup();
    }
  });

  test(`${file} keeps suitable Node on the verified npm release path`, { skip }, async () => {
    const c = caseDir();
    try {
      const version = nextVersion();
      publishToDouble(double, version, { prebuilt: prebuiltFixtureBytes(version) });
      const requestOffset = double.requests.length;
      const run = await runInstaller(kind, c.dir, { env: releaseEnv(version) });
      assert.equal(run.status, 0, run.stderr);
      assertNoninteractiveLoginOffer(run);
      assert.equal(packageAt(run.home).version, version);
      assert.ok(existsSync(join(installDir(run.home), "dist", "index.js")));
      assert.match(
        run.stderr,
        /Verified @aiand\/cli .* against npm's sha512 and the release's SHA256SUMS/,
      );
      assert.ok(
        !requestsSince(requestOffset).some((path) => path.endsWith(`/${hostPrebuiltAssetName()}`)),
      );
    } finally {
      c.cleanup();
    }
  });

  test(`${file} refuses a prebuilt SHA256SUMS mismatch`, { skip }, async () => {
    const c = caseDir();
    try {
      const oldVersion = "9.0.0";
      const version = nextVersion();
      publishToDouble(double, version, {
        prebuilt: prebuiltFixtureBytes(version),
        prebuiltServed: Buffer.from("tampered prebuilt bytes"),
      });
      seedInstall(join(c.dir, "home", ".aiand", "cli"), oldVersion);
      const seeded = seedLaunchers(join(c.dir, "home"));
      const fixture = controlledNodePath(c.dir);
      const run = await runInstaller(kind, c.dir, {
        env: { ...releaseEnv(version), ...fixture.env },
        path: fixture.path,
      });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /prebuilt.*SHA256SUMS|SHA256SUMS.*prebuilt|integrity check failed/i);
      assertSeedPreserved(run.home, oldVersion, seeded);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} refuses a prebuilt with the wrong version`, { skip }, async () => {
    const c = caseDir();
    try {
      const oldVersion = "9.0.0";
      const version = nextVersion();
      publishToDouble(double, version, {
        prebuilt: prebuiltFixtureBytes(version, { printVersion: "0.0.1" }),
      });
      seedInstall(join(c.dir, "home", ".aiand", "cli"), oldVersion);
      const seeded = seedLaunchers(join(c.dir, "home"));
      const fixture = controlledNodePath(c.dir);
      const run = await runInstaller(kind, c.dir, {
        env: { ...releaseEnv(version), ...fixture.env },
        path: fixture.path,
      });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /staged aiand verification failed/);
      assertSeedPreserved(run.home, oldVersion, seeded);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} refuses a prebuilt whose help fails`, { skip }, async () => {
    const c = caseDir();
    try {
      const oldVersion = "9.0.0";
      const version = nextVersion();
      publishToDouble(double, version, {
        prebuilt: prebuiltFixtureBytes(version, { helpExit: 3 }),
      });
      seedInstall(join(c.dir, "home", ".aiand", "cli"), oldVersion);
      const seeded = seedLaunchers(join(c.dir, "home"));
      const fixture = controlledNodePath(c.dir);
      const run = await runInstaller(kind, c.dir, {
        env: { ...releaseEnv(version), ...fixture.env },
        path: fixture.path,
      });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /staged aiand verification failed/);
      assertSeedPreserved(run.home, oldVersion, seeded);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} refuses an implicit prebuilt downgrade`, { skip }, async () => {
    const c = caseDir();
    try {
      const oldVersion = "20.0.0";
      const version = nextVersion();
      publishToDouble(double, version, { prebuilt: prebuiltFixtureBytes(version), latest: true });
      seedInstall(join(c.dir, "home", ".aiand", "cli"), oldVersion);
      const seeded = seedLaunchers(join(c.dir, "home"));
      const fixture = controlledNodePath(c.dir);
      const requestOffset = double.requests.length;
      const run = await runInstaller(kind, c.dir, {
        env: { ...releaseEnv(undefined), ...fixture.env },
        path: fixture.path,
      });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /Refusing to downgrade/);
      assertSeedPreserved(run.home, oldVersion, seeded);
      assert.ok(requestsSince(requestOffset).includes("/rel/latest/download/SHA256SUMS"));
    } finally {
      c.cleanup();
    }
  });

  test(`${file} keeps development installs dependent on Node`, { skip }, async () => {
    const c = caseDir();
    try {
      const fixture = controlledNodePath(c.dir);
      const requestOffset = double.requests.length;
      const localCheckout = join(c.dir, "local-checkout");
      mkdirSync(join(localCheckout, "dist"), { recursive: true });
      writeFileSync(
        join(localCheckout, "package.json"),
        JSON.stringify({ name: "@aiand/cli", version: "0.0.0-local" }),
      );
      writeFileSync(join(localCheckout, "dist", "index.js"), "// local work stays here\n");
      const script = kind === "sh" ? "install.sh" : "install.ps1";
      const localInstaller = join(localCheckout, script);
      copyFileSync(join(ROOT, script), localInstaller);
      const local = await runInstaller(kind, c.dir, {
        installerPath: localInstaller,
        env: fixture.env,
        path: fixture.path,
      });
      assert.notEqual(local.status, 0);
      assert.match(local.stderr, /Node\.js 22\.21\+ is required/);
      assert.equal(existsSync(installDir(local.home)), false);
      assert.equal(
        JSON.parse(readFileSync(join(localCheckout, "package.json"), "utf8")).version,
        "0.0.0-local",
      );

      const source = join(c.dir, "source-checkout");
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, "local-work.txt"), "keep me\n");
      const cloned = await runInstaller(kind, c.dir, {
        env: { AIAND_SOURCE: source, ...fixture.env },
        path: fixture.path,
      });
      assert.notEqual(cloned.status, 0);
      assert.match(cloned.stderr, /Node\.js 22\.21\+ is required/);
      assert.equal(readFileSync(join(source, "local-work.txt"), "utf8"), "keep me\n");
      assert.equal(requestsSince(requestOffset).length, 0);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} rejects Node 22.20 (below MIN_NODE_MINOR=21) and falls back to prebuilt`, {
    skip,
  }, async () => {
    const c = caseDir();
    try {
      const version = nextVersion();
      publishToDouble(double, version, { prebuilt: prebuiltFixtureBytes(version) });
      const fixture = controlledNodePath(c.dir, "old", { version: "22.20.0" });
      const requestOffset = double.requests.length;
      const run = await runInstaller(kind, c.dir, {
        env: { ...releaseEnv(version), ...fixture.env },
        path: fixture.path,
      });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(packageAt(run.home).version, version);
      assert.equal(existsSync(join(installDir(run.home), "dist", "index.js")), false);
      assert.ok(!requestsSince(requestOffset).some((path) => path.startsWith("/npm/")));

      const source = join(c.dir, "source-22-20");
      mkdirSync(source, { recursive: true });
      const dev = await runInstaller(kind, c.dir, {
        env: { AIAND_SOURCE: source, ...fixture.env },
        path: fixture.path,
      });
      assert.notEqual(dev.status, 0);
      assert.match(dev.stderr, /Node\.js 22\.21\+ is required \(found 22\.20\.0\)/);
    } finally {
      c.cleanup();
    }
  });

  test(`${file} routes fetch-release.cjs through HTTP_PROXY via NODE_USE_ENV_PROXY=1`, {
    skip,
  }, async () => {
    const c = caseDir();
    const proxied = [];
    const sockets = new Set();
    const proxy = http.createServer((req, res) => {
      proxied.push(`HTTP ${req.url}`);
      const target = new URL(req.url);
      const upstream = http.get(
        { host: target.hostname, port: target.port, path: `${target.pathname}${target.search}` },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        },
      );
      upstream.on("error", () => res.writeHead(502).end());
    });
    proxy.on("connect", (req, clientSocket, head) => {
      proxied.push(`CONNECT ${req.url}`);
      const [host, portText] = String(req.url).split(":");
      const upstream = net.connect(Number(portText), host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      sockets.add(clientSocket);
      sockets.add(upstream);
      const cleanup = () => {
        sockets.delete(clientSocket);
        sockets.delete(upstream);
      };
      clientSocket.on("close", cleanup);
      upstream.on("close", cleanup);
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      const version = nextVersion();
      publishToDouble(double, version);
      const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
      const targetHost = new URL(double.base).host;
      const run = await runInstaller(kind, c.dir, {
        env: {
          ...releaseEnv(version),
          HTTP_PROXY: proxyUrl,
          http_proxy: proxyUrl,
          NO_PROXY: "",
          no_proxy: "",
          NODE_USE_ENV_PROXY: undefined,
        },
      });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(packageAt(run.home).version, version);
      assert.ok(
        proxied.some((entry) => entry.includes(targetHost)),
        `expected fetch-release.cjs requests through proxy to ${targetHost}, saw: ${proxied.join(", ")}`,
      );
    } finally {
      for (const socket of sockets) socket.destroy();
      proxy.closeAllConnections();
      proxy.close();
      c.cleanup();
    }
  });
}

// macOS's /bin/bash 3.2 in a UTF-8 locale once matched a byte-range bracket
// against ordinary letters and printed every prebuilt error as blanks. The
// message mixes text with C0, DEL, an encoded C1, a bidi override, a lone C1
// byte and a truncated sequence; bash builds it so raw bytes survive argv.
const PREBUILT_ERROR_FNS = (() => {
  const source = readFileSync(join(ROOT, "install.sh"), "utf8");
  return ["prebuilt_error", "prebuilt_terminal_text", "prebuilt_printable_utf8"]
    .map((name) => source.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m"))?.[0])
    .join("");
})();
const PREBUILT_ERROR_CALL = String.raw`prebuilt_error "Refusing é 日本 — a"$'\x1b'"]0;t"$'\x07'"b"$'\xc2\x9b'"2Jc"$'\x7f'"d"$'\xe2\x80\xae'"e lone"$'\x9b'"X bad"$'\xe2\x9b'"Y"$'\x01'"Z"`;

// Bidi, separator, tag and invisible format characters, plus malformed UTF-8 that
// could decode to a control: an overlong ESC, an overlong C1, a surrogate and
// a code point past U+10FFFF.
const PREBUILT_ERROR_WIDER_CALL = String.raw`prebuilt_error "ok é 日本 😀 |ovl"$'\xe0\x80\x9b'"|c1"$'\xc1\x9b'"|sur"$'\xed\xa0\x80'"|big"$'\xf4\x90\x80\x80'"|ls"$'\xe2\x80\xa8'"|ps"$'\xe2\x80\xa9'"|tag"$'\xf3\xa0\x80\x81'"|fsi"$'\xe2\x81\xa8'"|zw"$'\xe2\x80\x8b'"|lrm"$'\xe2\x80\x8e'"|wj"$'\xe2\x81\xa0'"|bom"$'\xef\xbb\xbf'"|shy"$'\xc2\xad'"|cgj"$'\xcd\x8f'"|alm"$'\xd8\x9c'"|mvs"$'\xe1\xa0\x8e'"|hf"$'\xe3\x85\xa4'"|"`;

function prebuiltError(locale, call = PREBUILT_ERROR_CALL) {
  return spawnSync("bash", ["-c", `${PREBUILT_ERROR_FNS}\n${call}`], {
    env: { ...process.env, LANG: locale, LC_ALL: locale },
  });
}

// Whether bash, under this locale, reads UTF-8 (a missing locale falls back to C).
function bashReadsUtf8(locale) {
  const run = spawnSync("bash", ["-c", "p=$'\\xc3\\xa9'; [[ $p == ? ]] && echo 1"], {
    env: { ...process.env, LANG: locale, LC_ALL: locale },
    encoding: "utf8",
  });
  return run.stdout.trim() === "1";
}

test("install.sh defines the prebuilt_error helpers", { skip: !HAS_BASH }, () => {
  assert.match(
    PREBUILT_ERROR_FNS,
    /^prebuilt_error\(\) \{[\s\S]*^prebuilt_terminal_text\(\) \{[\s\S]*^prebuilt_printable_utf8\(\) \{/m,
  );
});

for (const locale of ["C.UTF-8", "en_US.UTF-8"]) {
  test(`install.sh prebuilt_error keeps text and drops controls under LC_ALL=${locale}`, {
    skip: !HAS_BASH ? "no bash on PATH" : bashReadsUtf8(locale) ? false : `no ${locale} locale`,
  }, () => {
    const run = prebuiltError(locale);
    assert.equal(run.status, 0, run.stderr.toString());
    assert.equal(
      run.stderr.toString("utf8"),
      "error: Refusing é 日本 — a ]0;t b  2Jc d e lone X bad  Y Z\n",
    );
    const wider = prebuiltError(locale, PREBUILT_ERROR_WIDER_CALL);
    assert.equal(wider.status, 0, wider.stderr.toString());
    assert.equal(
      wider.stderr.toString("utf8"),
      "error: ok é 日本 😀 |ovl   |c1  |sur   |big    |ls |ps |tag |fsi |zw |lrm |wj |bom |shy |cgj |alm |mvs |hf |\n",
    );
  });
}

test("install.sh prebuilt_error drops every C0 and C1 byte under LC_ALL=C", {
  skip: HAS_BASH ? false : "no bash on PATH",
}, () => {
  const run = prebuiltError("C");
  assert.equal(run.status, 0, run.stderr.toString());
  for (const call of [PREBUILT_ERROR_CALL, PREBUILT_ERROR_WIDER_CALL]) {
    const each = prebuiltError("C", call);
    const bytes = [...each.stderr.subarray(0, -1)];
    assert.deepEqual(
      bytes.filter((b) => b < 0x20 || (b >= 0x7f && b <= 0x9f)),
      [],
      each.stderr.toString("latin1"),
    );
  }
  assert.match(run.stderr.toString("latin1"), /^error: Refusing .* lone X bad {2}Y Z\n$/);
});

test("install.sh and install.ps1 share MIN_NODE_MINOR=21, NODE_USE_ENV_PROXY=1, and win32-arm64 prebuilt selection", () => {
  const shSource = readFileSync(join(ROOT, "install.sh"), "utf8");
  const psSource = readFileSync(join(ROOT, "install.ps1"), "utf8");
  assert.match(shSource, /^MIN_NODE_MAJOR=22\nMIN_NODE_MINOR=21$/m);
  assert.match(psSource, /^\$MinNodeMajor = 22\n\$MinNodeMinor = 21$/m);
  assert.match(shSource, /NODE_USE_ENV_PROXY=1 node .*fetch-release\.cjs/);
  assert.match(psSource, /\$env:NODE_USE_ENV_PROXY = '1'/);
  assert.match(
    psSource,
    /if \(\$windows -and \$architecture -eq 'arm64'\) \{ return 'aiand-win32-arm64\.exe' \}/,
  );
  if (HAS_BASH) {
    const assetFn = shSource.match(/^prebuilt_asset_name\(\) \{\n[\s\S]*?\n\}\n/m)?.[0];
    assert.ok(assetFn, "install.sh defines prebuilt_asset_name");
    const run = spawnSync(
      "bash",
      [
        "-c",
        `uname() { if [ "$1" = "-s" ]; then echo MINGW64_NT-10.0; else echo ARM64; fi; }\n${assetFn}\nprebuilt_asset_name`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), "aiand-win32-arm64.exe");
  }
});

test("installer CONTROL patterns stay in sync across install.sh and install.ps1", () => {
  const shSource = readFileSync(join(ROOT, "install.sh"), "utf8");
  const psSource = readFileSync(join(ROOT, "install.ps1"), "utf8");
  const extractJsControl = (source, name) => {
    const match = source.match(/^const CONTROL =\s*\n?\s*\/([^\n]+)\/([a-z]+);/m);
    assert.ok(match, `${name} defines const CONTROL`);
    return new RegExp(match[1], match[2]);
  };
  const shControl = extractJsControl(shSource, "install.sh");
  const psControl = extractJsControl(psSource, "install.ps1");
  assert.equal(shControl.source, psControl.source);
  assert.equal(shControl.flags, psControl.flags);

  const psFmtMatch = psSource.match(/function Format-PrebuiltText[\s\S]*?\$control = '([^']+)'/);
  assert.ok(psFmtMatch, "install.ps1 Format-PrebuiltText defines $control");
  // Convert the .NET surrogate-pair notation back to UTF-16 JS RegExp (no /u
  // flag) so we can verify every BMP and supplementary sample matches too.
  const psFmtControl = new RegExp(psFmtMatch[1], "g");

  const samples = [
    ["OSC", "\x1b]0;title\x07"],
    ["CSI", "\x1b[31m"],
    ["U+0007", "\x07"],
    ["U+007F", "\x7f"],
    ["U+009B", "\u009b"],
    ["U+00AD", "\u00ad"],
    ["U+034F", "\u034f"],
    ["U+061C", "\u061c"],
    ["U+115F", "\u115f"],
    ["U+1160", "\u1160"],
    ["U+17B4", "\u17b4"],
    ["U+17B5", "\u17b5"],
    ["U+180B", "\u180b"],
    ["U+180E", "\u180e"],
    ["U+180F", "\u180f"],
    ["U+200B", "\u200b"],
    ["U+200F", "\u200f"],
    ["U+2028", "\u2028"],
    ["U+202E", "\u202e"],
    ["U+2060", "\u2060"],
    ["U+2069", "\u2069"],
    ["U+206F", "\u206f"],
    ["U+3164", "\u3164"],
    ["U+FE00", "\ufe00"],
    ["U+FE0F", "\ufe0f"],
    ["U+FEFF", "\ufeff"],
    ["U+FFA0", "\uffa0"],
    ["U+FFF9", "\ufff9"],
    ["U+FFFB", "\ufffb"],
    ["U+1D173", "\u{1d173}"],
    ["U+1D17A", "\u{1d17a}"],
    ["U+E0000", "\u{e0000}"],
    ["U+E0001", "\u{e0001}"],
    ["U+E0FFF", "\u{e0fff}"],
  ];

  for (const [label, ch] of samples) {
    const text = `a${ch}b`;
    assert.equal(text.replace(shControl, " "), "a b", `install.sh CONTROL strips ${label}`);
    assert.equal(text.replace(psControl, " "), "a b", `install.ps1 CONTROL strips ${label}`);
    assert.equal(
      text.replace(psFmtControl, " "),
      "a b",
      `install.ps1 Format-PrebuiltText strips ${label}`,
    );
  }

  const kept = "ok é 日本 😀 123";
  assert.equal(kept.replace(shControl, " "), kept);
  assert.equal(kept.replace(psControl, " "), kept);
  assert.equal(kept.replace(psFmtControl, " "), kept);
});

test("macos-secrets-smoke keychain guard requires exact path equality", async () => {
  const { isExpectedDefaultKeychain, parseDefaultKeychain } = await import(
    "../scripts/macos-secrets-smoke.mjs"
  );
  const loginPath = join("/Library", "Keychains", "login.keychain-db");
  const loginOutput = `    "${loginPath}"\n`;
  assert.equal(parseDefaultKeychain(loginOutput), loginPath);
  assert.equal(isExpectedDefaultKeychain(loginOutput, "login"), false);
  assert.equal(isExpectedDefaultKeychain(loginOutput, "Keychains"), false);
  assert.equal(isExpectedDefaultKeychain(loginOutput, ""), false);

  const throwaway = "/var/folders/xx/aiand-smoke.keychain-db";
  const canonical = "/private/var/folders/xx/aiand-smoke.keychain-db";
  assert.equal(isExpectedDefaultKeychain(`    "${throwaway}"\n`, throwaway), true);
  assert.equal(
    isExpectedDefaultKeychain(`    "${canonical}"\n`, throwaway, (p) =>
      p.startsWith("/var/") ? `/private${p}` : p,
    ),
    true,
  );
  assert.equal(isExpectedDefaultKeychain(`"${throwaway}"\n"${canonical}"`, throwaway), false);
});
