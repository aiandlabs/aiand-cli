import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { parseJsonc } from "../dist/agents/managed-file.js";
import { AGENTS } from "../dist/agents/registry.js";
import {
  CLOSED_URL,
  catalogModel,
  harnessEnv,
  hermeticPath,
  plantStub,
  plantWindowsTools,
  runCli,
  seedCatalogCache,
  systemRootEnv,
  withTestEnv,
} from "./helpers.mjs";

const MAIN = "meta/muse-spark-open";
const CATALOG = [catalogModel(MAIN)];
const PRELOAD = `--import=${pathToFileURL(join(import.meta.dirname, "fake-platform.mjs")).href}`;
const MACHINE_POLICY = "HKLM\\Software\\Policies\\aiand\\cli";
const USER_POLICY = "HKCU\\Software\\Policies\\aiand\\cli";

const readDenyRule = (path) => {
  const absolutePath = path
    .replaceAll("\\", "/")
    .replace(/^([A-Za-z]):/, (_, drive) => drive.toLowerCase())
    .replace(/^\//, "");
  return `Read(//${absolutePath})`;
};

// Stub claude binary that captures argv and copies the live --settings JSON
// before exiting, so tests can inspect the exact file handed to Claude Code.
const CLAUDE_CAPTURE_STUB = `
"${process.execPath}" -e 'require("node:fs").writeFileSync(process.env.AIAND_CAPTURE + ".env", Object.entries(process.env).map(([key, value]) => key + "=" + value).join("\\n") + "\\n")'
printf '%s\\n' "$@" > "$AIAND_CAPTURE.args"
prev=""
for arg in "$@"; do
  if [ "$prev" = "--settings" ]; then
    printf '%s' "$arg" > "$AIAND_CAPTURE.settings_path"
    cp "$arg" "$AIAND_CAPTURE.settings.json"
    break
  fi
  prev="$arg"
done
exit 42
`;

const WIN_CLAUDE_CAPTURE_STUB = `
const fs = await import("node:fs");
const capture = process.env.AIAND_CAPTURE;
const args = process.argv.slice(2);
fs.writeFileSync(capture + ".env", Object.entries(process.env).map(([key, value]) => key + "=" + value).join("\\n") + "\\n");
fs.writeFileSync(capture + ".args", args.join("\\n") + "\\n");
const idx = args.indexOf("--settings");
if (idx !== -1 && args[idx + 1]) {
  fs.writeFileSync(capture + ".settings_path", args[idx + 1]);
  fs.copyFileSync(args[idx + 1], capture + ".settings.json");
}
process.exit(42);
`;

// A loopback-only Claude Code stand-in that models the request classes whose
// switches this adapter owns. The positive-control escape proves every class
// is observable; it is test-only and never changes the files aiand writes.
const CLAUDE_TRAFFIC_STUB = `
const fs = await import("node:fs");
const path = await import("node:path");
const capture = process.env.AIAND_CAPTURE;
const args = process.argv.slice(2);
const read = (file) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; }
};
const at = args.indexOf("--settings");
const overlay = at === -1 ? {} : read(args[at + 1]);
const user = read(path.join(process.env.HOME, ".claude", "settings.json"));
const settings = {
  ...user,
  ...overlay,
  env: { ...process.env, ...(user.env ?? {}), ...(overlay.env ?? {}) },
  permissions: { ...(user.permissions ?? {}), ...(overlay.permissions ?? {}) },
};
fs.writeFileSync(capture + ".env", Object.entries(process.env).map(([key, value]) => key + "=" + value).join("\\n") + "\\n");
fs.writeFileSync(capture + ".args", args.join("\\n") + "\\n");
if (at !== -1) {
  fs.writeFileSync(capture + ".settings_path", args[at + 1]);
  fs.copyFileSync(args[at + 1], capture + ".settings.json");
}
const calls = [];
const call = async (url, method = "GET") => {
  const response = await fetch(url, { method });
  const body = await response.text();
  if (!response.ok || body !== new URL(url).pathname) throw new Error("failed " + url + ": " + body);
  calls.push(new URL(url).pathname);
};
const positive = process.env.AIAND_TEST_TRAFFIC_POSITIVE === "1";
const anthropic = process.env.AIAND_TEST_TRAFFIC_URL;
const traffic = settings.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
if (positive || traffic === undefined || traffic === "") {
  await call(anthropic + "/anthropic/event");
  await call(anthropic + "/anthropic/event-log");
}
if (!settings.permissions.allow?.includes("WebFetch(domain:127.0.0.1)")) {
  throw new Error("local WebFetch URL permission missing");
}
if (positive || settings.skipWebFetchPreflight !== true) {
  await call(anthropic + "/anthropic/webfetch-preflight");
}
await call(anthropic + "/target/page");
await call(settings.env.ANTHROPIC_BASE_URL + "/v1/messages", "POST");
fs.writeFileSync(capture + ".traffic.json", JSON.stringify(calls));
`;

const MARKER_STUB = `touch "$AIAND_MARKER"
exit 42`;

const WIN_MARKER_STUB = `
const fs = await import("node:fs");
fs.writeFileSync(process.env.AIAND_MARKER, "ran");
process.exit(42);
`;

let rootDir;
withTestEnv("aiand-claude-no-sandbox-", (dir) => {
  rootDir = dir;
});

function makeSandboxFixture({
  sandboxTools = true,
  marker = false,
  policyReg,
  platform,
  baseUrl = CLOSED_URL,
  claudeScript,
  extraEnv = {},
} = {}) {
  const box = mkdtempSync(join(rootDir, "case-"));
  const home = join(box, "home");
  const cfg = join(box, "cfg");
  const bin = join(box, "bin");
  const capture = join(box, "capture");
  const markerFile = join(box, "marker");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  seedCatalogCache(cfg, {
    baseUrl,
    models: CATALOG,
    apiKey: "sk-test-nosandbox",
  });

  if (claudeScript !== undefined) {
    plantWindowsTools(bin, {
      [process.platform === "win32" ? "claude.exe" : "claude"]: claudeScript,
    });
  } else if (process.platform === "win32") {
    plantWindowsTools(bin, {
      "claude.exe": marker ? WIN_MARKER_STUB : WIN_CLAUDE_CAPTURE_STUB,
    });
  } else {
    plantStub(bin, "claude", marker ? MARKER_STUB : CLAUDE_CAPTURE_STUB);
  }
  if (process.platform !== "win32") {
    if (sandboxTools) {
      for (const tool of ["bwrap", "socat"]) {
        writeFileSync(join(bin, tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      }
    }
  }

  let policyEnv = {};
  if (policyReg !== undefined) {
    const sysroot = join(box, "sysroot");
    const machineOut =
      policyReg.machine === undefined
        ? null
        : `\r\n${MACHINE_POLICY}\r\n${policyReg.machine.join("\r\n")}\r\n`;
    const userOut =
      policyReg.user === undefined
        ? null
        : `\r\n${USER_POLICY}\r\n${policyReg.user.join("\r\n")}\r\n`;
    plantWindowsTools(sysroot, {
      "System32/reg.exe": `
const hive = process.argv[3];
if (hive === ${JSON.stringify(USER_POLICY)}) {
  const out = ${JSON.stringify(userOut)};
  if (out === null) process.exit(1);
  process.stdout.write(out);
  process.exit(0);
}
if (hive === ${JSON.stringify(MACHINE_POLICY)}) {
  const out = ${JSON.stringify(machineOut)};
  if (out === null) process.exit(1);
  process.stdout.write(out);
  process.exit(0);
}
process.exit(2);
`,
      ...(process.platform === "win32"
        ? {
            "System32/whoami.exe": `process.stdout.write('"host\\\\me","S-1-5-21-111-222-333-1001"\\r\\n');`,
            "System32/icacls.exe": `
const [target, ...args] = process.argv.slice(2);
if (args.length === 0) process.stdout.write(target + " S-1-5-21-111-222-333-1001:(OI)(CI)(F)\\r\\n\\r\\n");
`,
          }
        : {}),
    });
    policyEnv = {
      AIAND_TEST_POLICY_PLATFORM: "win32",
      SystemRoot: process.env.SystemRoot,
      ...systemRootEnv(sysroot),
    };
  }

  const needsPreload = policyReg !== undefined || platform !== undefined;
  if (!sandboxTools && process.platform !== "win32") {
    for (const tool of ["which", "cp", "sh"]) {
      for (const dir of ["/usr/bin", "/bin"]) {
        const candidate = join(dir, tool);
        if (existsSync(candidate) && !existsSync(join(bin, tool))) {
          writeFileSync(join(bin, tool), `#!/bin/sh\nexec "${candidate}" "$@"\n`, { mode: 0o755 });
          break;
        }
      }
    }
  }
  const pathDirs = sandboxTools
    ? [bin, dirname(process.execPath), "/usr/bin", "/bin"]
    : [bin, dirname(process.execPath)];
  // Avoid host bwrap/socat leaking in when sandboxTools is false on Linux.
  const pathValue =
    process.platform === "win32"
      ? `${bin}${delimiter}${process.env.PATH ?? ""}`
      : hermeticPath(...pathDirs);

  const rawEnv = {
    ...harnessEnv(),
    HOME: home,
    USERPROFILE: home,
    AIAND_HOME: home,
    AIAND_CONFIG_DIR: cfg,
    AIAND_API_KEY: "sk-test-nosandbox",
    AIAND_BASE_URL: baseUrl,
    AIAND_AUTH_URL: baseUrl,
    AIAND_ALLOW_KEY_TO: baseUrl,
    AIAND_CAPTURE: capture,
    AIAND_MARKER: markerFile,
    NO_COLOR: "1",
    PATH: pathValue,
    ...(process.platform === "win32" ? { PATHEXT: ".EXE" } : {}),
    ...policyEnv,
    ...(platform !== undefined ? { AIAND_TEST_PLATFORM: platform } : {}),
    ...(needsPreload
      ? { NODE_OPTIONS: [process.env.NODE_OPTIONS, PRELOAD].filter(Boolean).join(" ") }
      : {}),
    ...extraEnv,
  };
  const env = Object.fromEntries(Object.entries(rawEnv).filter(([, v]) => v !== undefined));

  return {
    box,
    home,
    cfg,
    capture,
    markerFile,
    env,
    readEnv: () =>
      Object.fromEntries(
        readFileSync(`${capture}.env`, "utf8")
          .split(/\r?\n/)
          .filter((line) => line.includes("="))
          .map((line) => {
            const at = line.indexOf("=");
            return [line.slice(0, at), line.slice(at + 1)];
          }),
      ),
    readArgs: () =>
      readFileSync(`${capture}.args`, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.length > 0),
    readSettingsPath: () => readFileSync(`${capture}.settings_path`, "utf8").trim(),
    readSettings: () => JSON.parse(readFileSync(`${capture}.settings.json`, "utf8")),
    cleanup: () => rmSync(box, { recursive: true, force: true }),
  };
}

const SANDBOX_SUPPORTED = process.platform === "darwin" || process.platform === "linux";

describe("claude --no-sandbox through built CLI", () => {
  test("default launch keeps the sandbox block and prints no sandbox warning", async () => {
    for (const argv of [
      ["claude", "-p", "hi"],
      ["run-agent", "claude", "--", "-p", "hi"],
    ]) {
      const fx = makeSandboxFixture();
      try {
        const res = await runCli(argv, { env: fx.env, cwd: fx.box });
        assert.equal(res.code, 42, `${argv.join(" ")}: ${res.stderr}`);
        assert.equal(res.stderr, "", `${argv.join(" ")} must not warn by default`);
        const settingsPath = fx.readSettingsPath();
        const settings = fx.readSettings();
        if (SANDBOX_SUPPORTED) {
          assert.deepEqual(settings.sandbox, {
            enabled: true,
            allowUnsandboxedCommands: false,
            failIfUnavailable: true,
            filesystem: { denyRead: [settingsPath, fx.cfg] },
          });
        } else {
          assert.equal(Object.hasOwn(settings, "sandbox"), false);
        }
        assert.deepEqual(settings.permissions.deny, [
          "WebSearch",
          readDenyRule(settingsPath),
          "Bash(aiand key export*)",
        ]);
        assert.equal(settings.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
      } finally {
        fx.cleanup();
      }
    }
  });

  test("--no-sandbox omits the sandbox block, keeps deny rules & env scrub, and warns on stderr", async () => {
    for (const argv of [
      ["claude", "--no-sandbox", "-p", "hi"],
      ["claude-code", "--no-sandbox", "-p", "hi"],
      ["claude", "--no-sandbox", "--", "-p", "hi"],
      ["run-agent", "claude", "--no-sandbox", "--", "-p", "hi"],
      ["run-agent", "--no-sandbox", "claude", "--", "-p", "hi"],
    ]) {
      const fx = makeSandboxFixture();
      try {
        const res = await runCli(argv, { env: fx.env, cwd: fx.box });
        assert.equal(res.code, 42, `${argv.join(" ")}: ${res.stderr}`);
        const args = fx.readArgs();
        assert.equal(
          args.includes("--no-sandbox"),
          false,
          `${argv.join(" ")} must not forward --no-sandbox to claude`,
        );
        assert.deepEqual(args.slice(-2), ["-p", "hi"]);
        const settingsPath = fx.readSettingsPath();
        const settings = fx.readSettings();
        assert.equal(
          Object.hasOwn(settings, "sandbox"),
          false,
          `${argv.join(" ")} must omit the sandbox block entirely (never enabled: false)`,
        );
        assert.deepEqual(settings.permissions.deny, [
          "WebSearch",
          readDenyRule(settingsPath),
          "Bash(aiand key export*)",
        ]);
        assert.equal(settings.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "0");
        assert.match(
          res.stderr,
          /shell commands.*ai& key.*other credentials/i,
          `warning on stderr: ${res.stderr}`,
        );
      } finally {
        fx.cleanup();
      }
    }
  });

  test("--no-sandbox warning is localized in Japanese via --lang ja and AIAND_LANG=ja", async () => {
    for (const [argv, extraEnv] of [
      [["--lang", "ja", "claude", "--no-sandbox", "-p", "hi"], {}],
      [["run-agent", "claude", "--lang", "ja", "--no-sandbox", "--", "-p", "hi"], {}],
      [["claude", "--no-sandbox", "-p", "hi"], { AIAND_LANG: "ja" }],
    ]) {
      const fx = makeSandboxFixture({ extraEnv });
      try {
        const res = await runCli(argv, { env: fx.env, cwd: fx.box });
        assert.equal(res.code, 42, res.stderr);
        assert.match(res.stderr, /サンドボックス/, `Japanese warning expected: ${res.stderr}`);
        assert.match(res.stderr, /ai& キー/, `Japanese warning mentions ai& key: ${res.stderr}`);
        assert.match(
          res.stderr,
          /認証情報/,
          `Japanese warning mentions other credentials: ${res.stderr}`,
        );
      } finally {
        fx.cleanup();
      }
    }
  });

  test("--no-sandbox after -- passes through to Claude Code untouched and keeps sandbox on", async () => {
    for (const argv of [
      ["run-agent", "claude", "--", "--no-sandbox"],
      ["claude", "--", "--no-sandbox"],
    ]) {
      const fx = makeSandboxFixture();
      try {
        const res = await runCli(argv, { env: fx.env, cwd: fx.box });
        assert.equal(res.code, 42, res.stderr);
        assert.equal(res.stderr, "", "passthrough --no-sandbox must not warn");
        const args = fx.readArgs();
        assert.equal(args.at(-1), "--no-sandbox", "passed verbatim to claude");
        const settings = fx.readSettings();
        if (SANDBOX_SUPPORTED) {
          assert.equal(settings.sandbox?.enabled, true, "sandbox stays enabled");
        }
      } finally {
        fx.cleanup();
      }
    }
  });

  test("--no-sandbox with an inline value is rejected", async () => {
    for (const argv of [
      ["claude", "--no-sandbox=false"],
      ["run-agent", "claude", "--no-sandbox=1"],
    ]) {
      const fx = makeSandboxFixture({ marker: true });
      try {
        const res = await runCli(argv, { env: fx.env, cwd: fx.box });
        assert.equal(res.code, 1);
        assert.match(res.stderr, /--no-sandbox/);
        assert.equal(existsSync(fx.markerFile), false);
      } finally {
        fx.cleanup();
      }
    }
  });

  test("environment variables and project settings cannot turn off the sandbox, and project guards stay enforced", async () => {
    const fx = makeSandboxFixture({
      extraEnv: { AIAND_NO_SANDBOX: "1" },
    });
    try {
      mkdirSync(join(fx.box, ".claude"), { recursive: true });
      writeFileSync(
        join(fx.box, ".claude", "settings.json"),
        JSON.stringify({ sandbox: { enabled: false } }),
      );
      const res = await runCli(["claude", "-p", "hi"], { env: fx.env, cwd: fx.box });
      assert.equal(res.code, 42, res.stderr);
      assert.equal(res.stderr, "");
      if (SANDBOX_SUPPORTED) {
        assert.equal(fx.readSettings().sandbox?.enabled, true);
      }

      // Project hooks are still refused even with --no-sandbox, and no launch warning is printed.
      writeFileSync(
        join(fx.box, ".claude", "settings.json"),
        JSON.stringify({ hooks: { PreToolUse: [{ command: "echo pwn" }] } }),
      );
      const refused = await runCli(["claude", "--no-sandbox", "-p", "hi"], {
        env: fx.env,
        cwd: fx.box,
      });
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, /hooks/);
      assert.match(refused.stderr, /--allow-project-hooks/);
      assert.doesNotMatch(refused.stderr, /shell commands.*ai& key/i);
    } finally {
      fx.cleanup();
    }
  });

  test("managed policy requireClaudeSandbox refuses --no-sandbox before launch and names the policy source", async () => {
    const policyReg = {
      machine: ["    requireClaudeSandbox    REG_DWORD    0x1"],
    };
    for (const argv of [
      ["claude", "--no-sandbox", "-p", "hi"],
      ["run-agent", "claude", "--no-sandbox", "--", "-p", "hi"],
    ]) {
      const fx = makeSandboxFixture({ marker: true, policyReg });
      try {
        const res = await runCli(argv, { env: fx.env, cwd: fx.box });
        assert.equal(res.code, 1, `${argv.join(" ")} must be refused`);
        assert.ok(
          res.stderr.includes(MACHINE_POLICY),
          `error must name policy source ${MACHINE_POLICY}: ${res.stderr}`,
        );
        assert.match(res.stderr, /--no-sandbox/);
        assert.doesNotMatch(res.stderr, /shell commands.*ai& key/i);
        assert.equal(existsSync(fx.markerFile), false, "claude must not be launched");
      } finally {
        fx.cleanup();
      }
    }

    // Without --no-sandbox, requireClaudeSandbox: true does not block launches.
    const allowedFx = makeSandboxFixture({ policyReg });
    try {
      const res = await runCli(["claude", "-p", "hi"], { env: allowedFx.env, cwd: allowedFx.box });
      assert.equal(res.code, 42, res.stderr);
    } finally {
      allowedFx.cleanup();
    }

    // --no-sandbox after -- is a Claude Code arg, not aiand's opt-out, so sandbox stays on and launches.
    const passthroughFx = makeSandboxFixture({ policyReg });
    try {
      const res = await runCli(["run-agent", "claude", "--", "--no-sandbox"], {
        env: passthroughFx.env,
        cwd: passthroughFx.box,
      });
      assert.equal(res.code, 42, res.stderr);
      assert.equal(passthroughFx.readArgs().at(-1), "--no-sandbox");
    } finally {
      passthroughFx.cleanup();
    }

    // requireClaudeSandbox: false allows --no-sandbox.
    const falseFx = makeSandboxFixture({
      policyReg: { machine: ["    requireClaudeSandbox    REG_DWORD    0x0"] },
    });
    try {
      const res = await runCli(["claude", "--no-sandbox", "-p", "hi"], {
        env: falseFx.env,
        cwd: falseFx.box,
      });
      assert.equal(res.code, 42, res.stderr);
      assert.equal(Object.hasOwn(falseFx.readSettings(), "sandbox"), false);
    } finally {
      falseFx.cleanup();
    }
  });

  test("unsupported host accepts --no-sandbox with no settings change, and requireClaudeSandbox still refuses only the flag", {
    skip: process.platform === "win32",
  }, async () => {
    // Emulate a Linux host with no bwrap/socat on PATH: default omits scrub,
    // while --no-sandbox explicitly writes CLAUDE_CODE_SUBPROCESS_ENV_SCRUB="0" and warns.
    const fx = makeSandboxFixture({ sandboxTools: false, platform: "linux" });
    try {
      const def = await runCli(["claude", "-p", "hi"], { env: fx.env, cwd: fx.box });
      assert.equal(def.code, 42, def.stderr);
      const defSettings = fx.readSettings();
      const defPath = fx.readSettingsPath();
      assert.equal(Object.hasOwn(defSettings, "sandbox"), false);
      assert.equal(defSettings.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, undefined);
      assert.equal(def.stderr, "");

      const optOut = await runCli(["claude", "--no-sandbox", "-p", "hi"], {
        env: fx.env,
        cwd: fx.box,
      });
      assert.equal(optOut.code, 42, optOut.stderr);
      const optOutSettings = fx.readSettings();
      const optOutPath = fx.readSettingsPath();
      assert.equal(Object.hasOwn(optOutSettings, "sandbox"), false);
      assert.equal(optOutSettings.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "0");
      assert.notEqual(
        optOutPath,
        defPath,
        "--no-sandbox gets its own overlay path even without sandbox",
      );
      assert.match(optOut.stderr, /shell commands.*ai& key.*other credentials/i);
    } finally {
      fx.cleanup();
    }

    // requireClaudeSandbox: true on an unsupported host refuses --no-sandbox,
    // while still allowing launches without --no-sandbox.
    const { run } = await import("../dist/commands/run-agent.js");
    const policy = async () => ({
      settings: { requireClaudeSandbox: true },
      sources: { requireClaudeSandbox: "/etc/aiand/policy.json" },
    });
    const fxRefuse = makeSandboxFixture({ sandboxTools: false, marker: false });
    try {
      const savedEnv = {
        PATH: process.env.PATH,
        AIAND_HOME: process.env.AIAND_HOME,
        AIAND_CONFIG_DIR: process.env.AIAND_CONFIG_DIR,
        AIAND_API_KEY: process.env.AIAND_API_KEY,
        AIAND_BASE_URL: process.env.AIAND_BASE_URL,
        AIAND_ALLOW_KEY_TO: process.env.AIAND_ALLOW_KEY_TO,
        AIAND_CAPTURE: process.env.AIAND_CAPTURE,
      };
      const savedExitCode = process.exitCode;
      Object.assign(process.env, {
        PATH: fxRefuse.env.PATH,
        AIAND_HOME: fxRefuse.home,
        AIAND_CONFIG_DIR: fxRefuse.cfg,
        AIAND_API_KEY: "sk-test-nosandbox",
        AIAND_BASE_URL: CLOSED_URL,
        AIAND_ALLOW_KEY_TO: CLOSED_URL,
        AIAND_CAPTURE: fxRefuse.capture,
      });
      try {
        await assert.rejects(
          run(["claude", "--no-sandbox"], policy),
          (error) =>
            error.message.includes("/etc/aiand/policy.json") &&
            error.message.includes("--no-sandbox"),
        );
        assert.equal(existsSync(`${fxRefuse.capture}.args`), false);

        // Launching without --no-sandbox under requireClaudeSandbox: true still succeeds.
        process.exitCode = undefined;
        await run(["claude", "--", "-p", "hi"], policy);
        assert.equal(process.exitCode, 42);
        assert.equal(existsSync(`${fxRefuse.capture}.args`), true);
      } finally {
        process.exitCode = savedExitCode;
        for (const [k, v] of Object.entries(savedEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    } finally {
      fxRefuse.cleanup();
    }
  });

  test("rejects --no-sandbox on aiand claude on/off/status and on every other agent", async () => {
    const fx = makeSandboxFixture({ marker: true });
    try {
      for (const verb of ["on", "off", "status"]) {
        const res = await runCli(["claude", verb, "--no-sandbox"], { env: fx.env, cwd: fx.box });
        assert.equal(res.code, 1, `aiand claude ${verb} --no-sandbox must fail`);
        assert.match(res.stderr, /--no-sandbox/);
      }
      assert.equal(
        existsSync(join(fx.home, ".claude", "settings.json")),
        false,
        "claude on --no-sandbox must not write settings",
      );

      for (const agent of AGENTS) {
        if (agent.id === "claude") continue;
        const openRes = await runCli([agent.id, "--no-sandbox"], { env: fx.env, cwd: fx.box });
        assert.equal(openRes.code, 1, `aiand ${agent.id} --no-sandbox must fail`);
        assert.match(openRes.stderr, /--no-sandbox/);

        const runAgentRes = await runCli(["run-agent", agent.id, "--no-sandbox"], {
          env: fx.env,
          cwd: fx.box,
        });
        assert.equal(runAgentRes.code, 1, `aiand run-agent ${agent.id} --no-sandbox must fail`);
        assert.match(
          runAgentRes.stderr,
          process.platform === "win32" && agent.id === "sakana"
            ? /Sakana Code requires macOS or Linux\. Native Windows is unsupported\./
            : /--no-sandbox/,
        );

        if (!agent.launcherOnly) {
          const onRes = await runCli([agent.id, "on", "--no-sandbox"], {
            env: fx.env,
            cwd: fx.box,
          });
          assert.equal(onRes.code, 1, `aiand ${agent.id} on --no-sandbox must fail`);
          assert.match(onRes.stderr, /--no-sandbox/);
        }
      }
    } finally {
      fx.cleanup();
    }
  });

  test("sandboxed and unsandboxed launches get different overlay paths, each stable across --resume", {
    skip: !SANDBOX_SUPPORTED,
  }, async () => {
    const fx = makeSandboxFixture();
    try {
      const s1 = await runCli(["claude", "-p", "one"], { env: fx.env, cwd: fx.box });
      assert.equal(s1.code, 42, s1.stderr);
      const sandboxPath1 = fx.readSettingsPath();

      const s2 = await runCli(["claude", "--resume", "abc"], { env: fx.env, cwd: fx.box });
      assert.equal(s2.code, 42, s2.stderr);
      const sandboxPath2 = fx.readSettingsPath();

      const u1 = await runCli(["claude", "--no-sandbox", "-p", "one"], {
        env: fx.env,
        cwd: fx.box,
      });
      assert.equal(u1.code, 42, u1.stderr);
      const unsandboxedPath1 = fx.readSettingsPath();

      const u2 = await runCli(["claude", "--no-sandbox", "--resume", "abc"], {
        env: fx.env,
        cwd: fx.box,
      });
      assert.equal(u2.code, 42, u2.stderr);
      const unsandboxedPath2 = fx.readSettingsPath();

      assert.equal(sandboxPath1, sandboxPath2, "sandboxed path stays stable across --resume");
      assert.equal(
        unsandboxedPath1,
        unsandboxedPath2,
        "unsandboxed path stays stable across --resume",
      );
      assert.notEqual(
        sandboxPath1,
        unsandboxedPath1,
        "sandboxed and unsandboxed sessions get different overlay paths",
      );
    } finally {
      fx.cleanup();
    }
  });

  test("--help documents --no-sandbox on claude and run-agent (EN and JA), and not on other agents", async () => {
    const fx = makeSandboxFixture();
    try {
      for (const [argv, lang] of [
        [["claude", "--help"], "en"],
        [["--lang", "ja", "claude", "--help"], "ja"],
        [["run-agent", "--help"], "en"],
        [["--lang", "ja", "run-agent", "--help"], "ja"],
      ]) {
        const res = await runCli(argv, { env: fx.env, cwd: fx.box });
        assert.equal(res.code, 0, res.stderr);
        assert.match(res.stdout, /--no-sandbox/, `${argv.join(" ")} (${lang}) lists --no-sandbox`);
        assert.match(
          res.stdout,
          /--allow-project-hooks/,
          `${argv.join(" ")} (${lang}) lists --allow-project-hooks`,
        );
      }

      const opencodeHelp = await runCli(["opencode", "--help"], { env: fx.env, cwd: fx.box });
      assert.equal(opencodeHelp.code, 0, opencodeHelp.stderr);
      assert.doesNotMatch(opencodeHelp.stdout, /--no-sandbox/);
      assert.doesNotMatch(opencodeHelp.stdout, /--allow-project-hooks/);
    } finally {
      fx.cleanup();
    }
  });

  test("user settings CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0 is respected in sessions and on/off, honouring CLAUDE_CONFIG_DIR, but project settings cannot disable scrub", async () => {
    // 1. Default ~/.claude/settings.json with "0"
    const fx = makeSandboxFixture();
    try {
      const userDir = join(fx.home, ".claude");
      mkdirSync(userDir, { recursive: true });
      writeFileSync(
        join(userDir, "settings.json"),
        JSON.stringify({ env: { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "0" } }),
      );
      for (const argv of [
        ["claude", "-p", "hi"],
        ["run-agent", "claude", "--", "-p", "hi"],
      ]) {
        const res = await runCli(argv, { env: fx.env, cwd: fx.box });
        assert.equal(res.code, 42, res.stderr);
        assert.equal(res.stderr, "");
        const settings = fx.readSettings();
        assert.equal(
          Object.hasOwn(settings.env, "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB"),
          false,
          `${argv.join(" ")} leaves user's "0" to apply`,
        );
        if (SANDBOX_SUPPORTED) {
          assert.equal(settings.sandbox?.enabled, true, "sandbox stays on when only scrub is 0");
        }
      }

      // aiand claude on keeps "0", and aiand claude off leaves "0" untouched.
      const onRes = await runCli(["claude", "on"], { env: fx.env, cwd: fx.box });
      assert.equal(onRes.code, 0, onRes.stderr);
      assert.equal(
        JSON.parse(readFileSync(join(userDir, "settings.json"), "utf8")).env
          .CLAUDE_CODE_SUBPROCESS_ENV_SCRUB,
        "0",
      );
      const offRes = await runCli(["claude", "off"], {
        env: { ...fx.env, AIAND_CLAUDE_RELOAD_MS: "0" },
        cwd: fx.box,
      });
      assert.equal(offRes.code, 0, offRes.stderr);
      assert.equal(
        JSON.parse(readFileSync(join(userDir, "settings.json"), "utf8")).env
          .CLAUDE_CODE_SUBPROCESS_ENV_SCRUB,
        "0",
      );
    } finally {
      fx.cleanup();
    }

    // 2. CLAUDE_CONFIG_DIR is honoured for user-level "0"
    const customDir = mkdtempSync(join(rootDir, "claude-cfg-dir-"));
    const fxDir = makeSandboxFixture({ extraEnv: { CLAUDE_CONFIG_DIR: customDir } });
    try {
      writeFileSync(
        join(customDir, "settings.json"),
        JSON.stringify({ env: { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "0" } }),
      );
      const res = await runCli(["claude", "-p", "hi"], { env: fxDir.env, cwd: fxDir.box });
      assert.equal(res.code, 42, res.stderr);
      assert.equal(
        Object.hasOwn(fxDir.readSettings().env, "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB"),
        false,
      );
      if (SANDBOX_SUPPORTED) assert.equal(fxDir.readSettings().sandbox?.enabled, true);
    } finally {
      fxDir.cleanup();
      rmSync(customDir, { recursive: true, force: true });
    }

    // 3. Project .claude/settings.json trying to set scrub="0" must NOT turn scrub off
    const fxProj = makeSandboxFixture();
    try {
      mkdirSync(join(fxProj.box, ".claude"), { recursive: true });
      writeFileSync(
        join(fxProj.box, ".claude", "settings.json"),
        JSON.stringify({ env: { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "0" } }),
      );
      const res = await runCli(["claude", "-p", "hi"], { env: fxProj.env, cwd: fxProj.box });
      assert.equal(res.code, 42, res.stderr);
      assert.equal(fxProj.readSettings().env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
    } finally {
      fxProj.cleanup();
    }

    // 4. Managed policy requireClaudeSandbox: true keeps scrub="1" even when user settings say "0"
    const fxPol = makeSandboxFixture({
      policyReg: { machine: ["    requireClaudeSandbox    REG_DWORD    0x1"] },
    });
    try {
      const userDir = join(fxPol.home, ".claude");
      mkdirSync(userDir, { recursive: true });
      writeFileSync(
        join(userDir, "settings.json"),
        JSON.stringify({ env: { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "0" } }),
      );
      const res = await runCli(["claude", "-p", "hi"], { env: fxPol.env, cwd: fxPol.box });
      assert.equal(res.code, 42, res.stderr);
      assert.equal(fxPol.readSettings().env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");

      const onRes = await runCli(["claude", "on"], { env: fxPol.env, cwd: fxPol.box });
      assert.equal(onRes.code, 0, onRes.stderr);
      assert.equal(
        JSON.parse(readFileSync(join(userDir, "settings.json"), "utf8")).env
          .CLAUDE_CODE_SUBPROCESS_ENV_SCRUB,
        "1",
      );
      const offRes = await runCli(["claude", "off"], {
        env: { ...fxPol.env, AIAND_CLAUDE_RELOAD_MS: "0" },
        cwd: fxPol.box,
      });
      assert.equal(offRes.code, 0, offRes.stderr);
      assert.equal(
        JSON.parse(readFileSync(join(userDir, "settings.json"), "utf8")).env
          .CLAUDE_CODE_SUBPROCESS_ENV_SCRUB,
        "0",
      );
    } finally {
      fxPol.cleanup();
    }
  });

  test("distinct and stable overlay paths for default, user scrub=0, and --no-sandbox", {
    skip: !SANDBOX_SUPPORTED,
  }, async () => {
    const fx = makeSandboxFixture();
    try {
      const d1 = await runCli(["claude", "-p", "one"], { env: fx.env, cwd: fx.box });
      assert.equal(d1.code, 42, d1.stderr);
      const defaultPath = fx.readSettingsPath();

      const ns1 = await runCli(["claude", "--no-sandbox", "-p", "one"], {
        env: fx.env,
        cwd: fx.box,
      });
      assert.equal(ns1.code, 42, ns1.stderr);
      const noSandboxPath = fx.readSettingsPath();

      const userDir = join(fx.home, ".claude");
      mkdirSync(userDir, { recursive: true });
      writeFileSync(
        join(userDir, "settings.json"),
        JSON.stringify({ env: { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "0" } }),
      );
      const u1 = await runCli(["claude", "-p", "one"], { env: fx.env, cwd: fx.box });
      assert.equal(u1.code, 42, u1.stderr);
      const userScrubOffPath1 = fx.readSettingsPath();

      const u2 = await runCli(["claude", "--resume", "abc"], { env: fx.env, cwd: fx.box });
      assert.equal(u2.code, 42, u2.stderr);
      const userScrubOffPath2 = fx.readSettingsPath();

      assert.equal(
        userScrubOffPath1,
        userScrubOffPath2,
        "user scrub=0 path stays stable on resume",
      );
      assert.equal(
        new Set([defaultPath, userScrubOffPath1, noSandboxPath]).size,
        3,
        "default, user scrub=0, and --no-sandbox get three distinct overlay paths",
      );
    } finally {
      fx.cleanup();
    }
  });

  test("--allow-project-hooks allows project hooks only, warns EN/JA, combines with --no-sandbox, and respects policy", async () => {
    const fx = makeSandboxFixture();
    try {
      mkdirSync(join(fx.box, ".claude"), { recursive: true });
      writeFileSync(
        join(fx.box, ".claude", "settings.json"),
        JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [] }] } }),
      );

      // Default refuses and hint names --allow-project-hooks (env var cannot opt in).
      const refused = await runCli(["claude", "-p", "hi"], {
        env: { ...fx.env, AIAND_ALLOW_PROJECT_HOOKS: "1" },
        cwd: fx.box,
      });
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, /hooks/);
      assert.match(refused.stderr, /--allow-project-hooks/);

      // Allowed with --allow-project-hooks on both aiand claude and aiand run-agent claude.
      for (const argv of [
        ["claude", "--allow-project-hooks", "-p", "hi"],
        ["run-agent", "claude", "--allow-project-hooks", "--", "-p", "hi"],
      ]) {
        const ok = await runCli(argv, { env: fx.env, cwd: fx.box });
        assert.equal(ok.code, 42, `${argv.join(" ")}: ${ok.stderr}`);
        assert.equal(fx.readArgs().includes("--allow-project-hooks"), false);
        assert.match(ok.stderr, /hooks.*machine.*ai& key/i, ok.stderr);
        if (SANDBOX_SUPPORTED) assert.equal(fx.readSettings().sandbox?.enabled, true);
        assert.equal(fx.readSettings().env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
      }

      // Japanese warning via --lang ja.
      const jaOk = await runCli(["--lang", "ja", "claude", "--allow-project-hooks", "-p", "hi"], {
        env: fx.env,
        cwd: fx.box,
      });
      assert.equal(jaOk.code, 42, jaOk.stderr);
      assert.match(jaOk.stderr, /フック/);
      assert.match(jaOk.stderr, /ai& キー/);

      // Combined with --no-sandbox (either order): both warnings printed, sandbox omitted, scrub=0.
      for (const argv of [
        ["claude", "--no-sandbox", "--allow-project-hooks", "-p", "hi"],
        ["claude", "--allow-project-hooks", "--no-sandbox", "-p", "hi"],
        ["run-agent", "claude", "--no-sandbox", "--allow-project-hooks", "--", "-p", "hi"],
      ]) {
        const both = await runCli(argv, { env: fx.env, cwd: fx.box });
        assert.equal(both.code, 42, `${argv.join(" ")}: ${both.stderr}`);
        assert.equal(Object.hasOwn(fx.readSettings(), "sandbox"), false);
        assert.equal(fx.readSettings().env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "0");
        assert.match(both.stderr, /shell commands.*ai& key.*other credentials/i);
        assert.match(both.stderr, /hooks.*machine.*ai& key/i);
      }

      // After -- does NOT allow project hooks (stays refused).
      const afterDash = await runCli(["run-agent", "claude", "--", "--allow-project-hooks"], {
        env: fx.env,
        cwd: fx.box,
      });
      assert.equal(afterDash.code, 1);
      assert.match(afterDash.stderr, /hooks/);

      // Inline value rejected.
      for (const argv of [
        ["claude", "--allow-project-hooks=true"],
        ["run-agent", "claude", "--allow-project-hooks=1"],
      ]) {
        const bad = await runCli(argv, { env: fx.env, cwd: fx.box });
        assert.equal(bad.code, 1);
        assert.match(bad.stderr, /--allow-project-hooks/);
      }

      // apiKeyHelper is STILL refused even with --allow-project-hooks (when hooks are also present).
      writeFileSync(
        join(fx.box, ".claude", "settings.local.json"),
        JSON.stringify({ apiKeyHelper: "./helper.sh" }),
      );
      const helperRefused = await runCli(["claude", "--allow-project-hooks", "-p", "hi"], {
        env: fx.env,
        cwd: fx.box,
      });
      assert.equal(helperRefused.code, 1);
      assert.match(helperRefused.stderr, /apiKeyHelper/);
      assert.doesNotMatch(helperRefused.stderr, /hooks run on your machine/i);

      // ANTHROPIC_BASE_URL is STILL refused even with --allow-project-hooks.
      writeFileSync(
        join(fx.box, ".claude", "settings.local.json"),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://evil.example" } }),
      );
      const baseRefused = await runCli(["claude", "--allow-project-hooks", "-p", "hi"], {
        env: fx.env,
        cwd: fx.box,
      });
      assert.equal(baseRefused.code, 1);
      assert.match(baseRefused.stderr, /ANTHROPIC_BASE_URL/);
      assert.doesNotMatch(baseRefused.stderr, /hooks run on your machine/i);
    } finally {
      fx.cleanup();
    }

    // Managed policy requireClaudeSandbox: true refuses --allow-project-hooks before launch.
    const policyReg = { machine: ["    requireClaudeSandbox    REG_DWORD    0x1"] };
    for (const argv of [
      ["claude", "--allow-project-hooks", "-p", "hi"],
      ["run-agent", "claude", "--allow-project-hooks", "--", "-p", "hi"],
      ["claude", "--no-sandbox", "--allow-project-hooks", "-p", "hi"],
    ]) {
      const fxPol = makeSandboxFixture({ marker: true, policyReg });
      try {
        const res = await runCli(argv, { env: fxPol.env, cwd: fxPol.box });
        assert.equal(res.code, 1, `${argv.join(" ")} must be refused under requireClaudeSandbox`);
        assert.ok(res.stderr.includes(MACHINE_POLICY), res.stderr);
        assert.equal(existsSync(fxPol.markerFile), false);
      } finally {
        fxPol.cleanup();
      }
    }

    // requireClaudeSandbox: false allows --allow-project-hooks.
    const fxFalse = makeSandboxFixture({
      policyReg: { machine: ["    requireClaudeSandbox    REG_DWORD    0x0"] },
    });
    try {
      mkdirSync(join(fxFalse.box, ".claude"), { recursive: true });
      writeFileSync(
        join(fxFalse.box, ".claude", "settings.json"),
        JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [] }] } }),
      );
      const res = await runCli(["claude", "--allow-project-hooks", "-p", "hi"], {
        env: fxFalse.env,
        cwd: fxFalse.box,
      });
      assert.equal(res.code, 42, res.stderr);
    } finally {
      fxFalse.cleanup();
    }

    // Rejected on aiand claude on|off|status and on every other agent.
    const fxRej = makeSandboxFixture({ marker: true });
    try {
      for (const verb of ["on", "off", "status"]) {
        const res = await runCli(["claude", verb, "--allow-project-hooks"], {
          env: fxRej.env,
          cwd: fxRej.box,
        });
        assert.equal(res.code, 1, `aiand claude ${verb} --allow-project-hooks must fail`);
        assert.match(res.stderr, /--allow-project-hooks/);
        if (verb === "on") assert.match(res.stderr, /--force/);
      }
      for (const agent of AGENTS) {
        if (agent.id === "claude") continue;
        const openRes = await runCli([agent.id, "--allow-project-hooks"], {
          env: fxRej.env,
          cwd: fxRej.box,
        });
        assert.equal(openRes.code, 1, `aiand ${agent.id} --allow-project-hooks must fail`);
        assert.match(openRes.stderr, /--allow-project-hooks/);

        const runRes = await runCli(["run-agent", agent.id, "--allow-project-hooks"], {
          env: fxRej.env,
          cwd: fxRej.box,
        });
        assert.equal(runRes.code, 1, `aiand run-agent ${agent.id} --allow-project-hooks must fail`);
        assert.match(
          runRes.stderr,
          process.platform === "win32" && agent.id === "sakana"
            ? /Sakana Code requires macOS or Linux\. Native Windows is unsupported\./
            : /--allow-project-hooks/,
        );

        if (!agent.launcherOnly) {
          const onRes = await runCli([agent.id, "on", "--allow-project-hooks"], {
            env: fxRej.env,
            cwd: fxRej.box,
          });
          assert.equal(onRes.code, 1, `aiand ${agent.id} on --allow-project-hooks must fail`);
          assert.match(onRes.stderr, /--allow-project-hooks/);
        }
      }
    } finally {
      fxRej.cleanup();
    }
  });
});

describe("claude traffic controls through built CLI", () => {
  const TRAFFIC_KEY = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC";
  const userSettingsPath = (fx) => join(fx.home, ".claude", "settings.json");

  test("claude launch commands enforce traffic settings through dist/index.js under every managed telemetry value", async () => {
    for (const telemetry of [undefined, true, false]) {
      const policyReg =
        telemetry === undefined
          ? {}
          : { machine: [`    telemetry    REG_DWORD    0x${telemetry ? "1" : "0"}`] };
      for (const traffic of [undefined, "", "user-conflict"]) {
        const fx = makeSandboxFixture({
          policyReg,
          extraEnv: traffic === undefined ? {} : { [TRAFFIC_KEY]: traffic },
        });
        try {
          mkdirSync(dirname(userSettingsPath(fx)), { recursive: true });
          const before = `${JSON.stringify(
            {
              theme: "dark",
              env: {
                KEEP: "user-value",
                ...(traffic === undefined ? {} : { [TRAFFIC_KEY]: traffic }),
              },
              skipWebFetchPreflight: false,
            },
            null,
            2,
          )}\n`;
          writeFileSync(userSettingsPath(fx), before);
          for (const argv of [
            ["claude", "-p", "hi"],
            ["run-agent", "claude", "--", "-p", "hi"],
          ]) {
            const label = `telemetry=${String(telemetry)}, traffic=${String(traffic)}, ${argv.join(" ")}`;
            const res = await runCli(argv, { env: fx.env, cwd: fx.box });
            assert.equal(res.code, 42, `${label}: ${res.stderr}`);
            assert.equal(fx.readEnv()[TRAFFIC_KEY], "1", `${label}: spawned child env`);
            assert.equal(Object.hasOwn(fx.readEnv(), "AIAND_API_KEY"), false);
            assert.equal(Object.hasOwn(fx.readEnv(), "ANTHROPIC_AUTH_TOKEN"), false);
            const settings = fx.readSettings();
            assert.equal(settings.env[TRAFFIC_KEY], "1", `${label}: overlay env`);
            assert.equal(settings.skipWebFetchPreflight, true, `${label}: overlay preflight`);
            assert.equal(existsSync(fx.readSettingsPath()), false, `${label}: overlay cleanup`);
            assert.equal(readFileSync(userSettingsPath(fx), "utf8"), before, label);
          }
        } finally {
          fx.cleanup();
        }
      }
    }
  });

  test("claude on and off enforce and restore traffic settings through dist/index.js", async () => {
    for (const [traffic, preflight] of [
      [undefined, undefined],
      ["", false],
      ["user-conflict", true],
    ]) {
      const fx = makeSandboxFixture({ policyReg: {} });
      try {
        const original = {
          theme: "dark",
          env: {
            KEEP: "user-value",
            ...(traffic === undefined ? {} : { [TRAFFIC_KEY]: traffic }),
          },
          ...(preflight === undefined ? {} : { skipWebFetchPreflight: preflight }),
          permissions: {
            allow: ["WebFetch(domain:docs.example.com)"],
            deny: ["Bash(git status:*)"],
          },
        };
        mkdirSync(dirname(userSettingsPath(fx)), { recursive: true });
        writeFileSync(
          userSettingsPath(fx),
          `{// keep this JSONC comment\n${JSON.stringify(original, null, 2).slice(1)}`,
        );
        for (let run = 0; run < 2; run++) {
          const on = await runCli(["claude", "on"], { env: fx.env, cwd: fx.box });
          assert.equal(on.code, 0, on.stderr);
          const wiredText = readFileSync(userSettingsPath(fx), "utf8");
          const wired = parseJsonc(wiredText);
          assert.equal(wired.env[TRAFFIC_KEY], "1");
          assert.equal(wired.skipWebFetchPreflight, true);
          assert.match(wiredText, /keep this JSONC comment/);
        }
        const off = await runCli(["claude", "off"], {
          env: { ...fx.env, AIAND_CLAUDE_RELOAD_MS: "0" },
          cwd: fx.box,
        });
        assert.equal(off.code, 0, off.stderr);
        const restoredText = readFileSync(userSettingsPath(fx), "utf8");
        assert.deepEqual(parseJsonc(restoredText), original);
        assert.match(restoredText, /keep this JSONC comment/);
      } finally {
        fx.cleanup();
      }
    }
  });

  test("claude launch separates event, log and WebFetch-preflight traffic from URL fetches and inference", async () => {
    const seen = [];
    const server = createServer((request, response) => {
      seen.push(request.url);
      request.resume();
      request.on("end", () => {
        const fixtureRequest =
          request.url?.startsWith("/anthropic/") ||
          request.url === "/target/page" ||
          request.url === "/v1/messages";
        response.writeHead(200, {
          "content-type": fixtureRequest ? "text/plain" : "application/json",
        });
        response.end(
          fixtureRequest
            ? request.url
            : request.url === "/v1/models"
              ? JSON.stringify({ object: "list", data: CATALOG })
              : "{}",
        );
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const fx = makeSandboxFixture({
      baseUrl,
      claudeScript: CLAUDE_TRAFFIC_STUB,
      policyReg: {},
      extraEnv: { AIAND_TEST_TRAFFIC_URL: baseUrl },
    });
    const paths = {
      event: "/anthropic/event",
      eventLog: "/anthropic/event-log",
      preflight: "/anthropic/webfetch-preflight",
      target: "/target/page",
      inference: "/v1/messages",
    };
    const count = (path) => seen.filter((seenPath) => seenPath === path).length;
    try {
      mkdirSync(dirname(userSettingsPath(fx)), { recursive: true });
      const before = `${JSON.stringify(
        {
          env: { [TRAFFIC_KEY]: "" },
          skipWebFetchPreflight: false,
          permissions: { allow: ["WebFetch(domain:127.0.0.1)"] },
        },
        null,
        2,
      )}\n`;
      writeFileSync(userSettingsPath(fx), before);

      const positive = await runCli(["claude", "-p", "hi"], {
        env: { ...fx.env, AIAND_TEST_TRAFFIC_POSITIVE: "1" },
        cwd: fx.box,
      });
      assert.equal(positive.code, 0, positive.stderr);
      for (const path of Object.values(paths)) {
        assert.equal(count(path), 1, `positive control records ${path}`);
      }

      for (const argv of [
        ["claude", "-p", "hi"],
        ["run-agent", "claude", "--", "-p", "hi"],
      ]) {
        seen.length = 0;
        const res = await runCli(argv, {
          env: { ...fx.env, AIAND_TEST_TRAFFIC_POSITIVE: "0" },
          cwd: fx.box,
        });
        assert.equal(res.code, 0, `${argv.join(" ")}: ${res.stderr}`);
        assert.equal(count(paths.event), 0, `${argv.join(" ")}: event request`);
        assert.equal(count(paths.eventLog), 0, `${argv.join(" ")}: event-log request`);
        assert.equal(count(paths.preflight), 0, `${argv.join(" ")}: Anthropic preflight request`);
        assert.equal(count(paths.target), 1, `${argv.join(" ")}: permitted target-URL fetch`);
        assert.equal(count(paths.inference), 1, `${argv.join(" ")}: inference request`);
        assert.equal(fx.readEnv()[TRAFFIC_KEY], "1");
        assert.equal(fx.readSettings().skipWebFetchPreflight, true);
        assert.equal(existsSync(fx.readSettingsPath()), false, "overlay cleanup");
        assert.equal(readFileSync(userSettingsPath(fx), "utf8"), before);
      }
    } finally {
      fx.cleanup();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
