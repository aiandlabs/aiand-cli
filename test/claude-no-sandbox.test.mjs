import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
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
fs.writeFileSync(capture + ".args", args.join("\\n") + "\\n");
const idx = args.indexOf("--settings");
if (idx !== -1 && args[idx + 1]) {
  fs.writeFileSync(capture + ".settings_path", args[idx + 1]);
  fs.copyFileSync(args[idx + 1], capture + ".settings.json");
}
process.exit(42);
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
    baseUrl: CLOSED_URL,
    models: CATALOG,
    apiKey: "sk-test-nosandbox",
  });

  if (process.platform === "win32") {
    plantWindowsTools(bin, {
      "claude.exe": marker ? WIN_MARKER_STUB : WIN_CLAUDE_CAPTURE_STUB,
    });
  } else {
    plantStub(bin, "claude", marker ? MARKER_STUB : CLAUDE_CAPTURE_STUB);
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
    AIAND_BASE_URL: CLOSED_URL,
    AIAND_AUTH_URL: CLOSED_URL,
    AIAND_ALLOW_KEY_TO: CLOSED_URL,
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
        assert.equal(settings.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
        assert.match(res.stderr, /shell commands.*ai& key/i, `warning on stderr: ${res.stderr}`);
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
    // Emulate a Linux host with no bwrap/socat on PATH: default and --no-sandbox
    // produce identical settings (no sandbox block), and --no-sandbox still warns.
    const fx = makeSandboxFixture({ sandboxTools: false, platform: "linux" });
    try {
      const def = await runCli(["claude", "-p", "hi"], { env: fx.env, cwd: fx.box });
      assert.equal(def.code, 42, def.stderr);
      const defSettings = fx.readSettings();
      assert.equal(Object.hasOwn(defSettings, "sandbox"), false);
      assert.equal(def.stderr, "");

      const optOut = await runCli(["claude", "--no-sandbox", "-p", "hi"], {
        env: fx.env,
        cwd: fx.box,
      });
      assert.equal(optOut.code, 42, optOut.stderr);
      const optOutSettings = fx.readSettings();
      assert.equal(Object.hasOwn(optOutSettings, "sandbox"), false);
      assert.deepEqual(optOutSettings, defSettings);
      assert.match(optOut.stderr, /shell commands.*ai& key/i);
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
        assert.match(runAgentRes.stderr, /--no-sandbox/);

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
      }

      const opencodeHelp = await runCli(["opencode", "--help"], { env: fx.env, cwd: fx.box });
      assert.equal(opencodeHelp.code, 0, opencodeHelp.stderr);
      assert.doesNotMatch(opencodeHelp.stdout, /--no-sandbox/);
    } finally {
      fx.cleanup();
    }
  });
});
