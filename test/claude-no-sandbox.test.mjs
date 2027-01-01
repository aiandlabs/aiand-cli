import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
const claudeCaptureStub = (capture) => `
printf '%s\\n' "$@" > ${JSON.stringify(`${capture}.args`)}
prev=""
for arg in "$@"; do
  if [ "$prev" = "--settings" ]; then
    printf '%s' "$arg" > ${JSON.stringify(`${capture}.settings_path`)}
    cp "$arg" ${JSON.stringify(`${capture}.settings.json`)}
    break
  fi
  prev="$arg"
done
exit 42
`;

const winClaudeCaptureStub = (capture) => `
const fs = await import("node:fs");
const capture = ${JSON.stringify(capture)};
const args = process.argv.slice(2);
fs.writeFileSync(capture + ".args", args.join("\\n") + "\\n");
const idx = args.indexOf("--settings");
if (idx !== -1 && args[idx + 1]) {
  fs.writeFileSync(capture + ".settings_path", args[idx + 1]);
  fs.copyFileSync(args[idx + 1], capture + ".settings.json");
}
process.exit(42);
`;

const markerStub = (markerFile) => `touch ${JSON.stringify(markerFile)}
exit 42`;

const winMarkerStub = (markerFile) => `
const fs = await import("node:fs");
fs.writeFileSync(${JSON.stringify(markerFile)}, "ran");
process.exit(42);
`;

const claudeProcessTreeStub = ({ capture, executable, projectFile, projectText }) => `
const fs = await import("node:fs");
const { spawnSync } = await import("node:child_process");
const grandchild = process.argv[2] === "--capture-grandchild";
const level = grandchild ? "grandchild" : "child";
const args = process.argv.slice(grandchild ? 3 : 2);
const capture = ${JSON.stringify(capture)};
const idx = args.indexOf("--settings");
let settings;
if (idx !== -1 && args[idx + 1]) {
  fs.writeFileSync(capture + ".settings_path", args[idx + 1]);
  fs.copyFileSync(args[idx + 1], capture + ".settings.json");
  settings = JSON.parse(fs.readFileSync(capture + ".settings.json", "utf8"));
}
fs.writeFileSync(capture + ".args", args.join("\\n") + "\\n");
const observation = {
  argv: args,
  cwd: process.cwd(),
  env: process.env,
  settings,
  projectText: fs.readFileSync(${JSON.stringify(projectFile)}, "utf8"),
};
if (observation.projectText !== ${JSON.stringify(projectText)}) {
  throw new Error("project fixture content changed");
}
fs.writeFileSync(capture + "." + level + ".json", JSON.stringify(observation));
if (!grandchild) {
  // Simulate selecting an ai& model as the default in the private test directory.
  const settingsFile = ${JSON.stringify(join(dirname(capture), "custom-claude-config", "settings.json"))};
  if (fs.existsSync(settingsFile)) {
    fs.writeFileSync(settingsFile, JSON.stringify({ model: ${JSON.stringify(MAIN)}, theme: "dark" }));
  }
  const result = spawnSync(
    ${JSON.stringify(executable)},
    ["--capture-grandchild", ...args],
    { cwd: process.cwd(), env: process.env, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.status !== 42) throw new Error("grandchild did not exit 42");
}
process.exit(42);
`;

let rootDir;
withTestEnv("aiand-claude-no-sandbox-", (dir) => {
  rootDir = dir;
});

function makeSandboxFixture({
  sandboxTools = true,
  marker = false,
  processTree = false,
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
  const project = join(box, "project");
  const projectFile = join(project, "fixture.txt");
  const projectText = "readable fixture project data\n";
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(projectFile, projectText);
  seedCatalogCache(cfg, {
    baseUrl: CLOSED_URL,
    models: CATALOG,
    apiKey: "sk-test-nosandbox",
  });

  const executable = join(bin, process.platform === "win32" ? "claude.exe" : "claude");
  if (processTree && !marker) {
    const treeStub = claudeProcessTreeStub({
      capture,
      executable,
      projectFile,
      projectText,
    });
    plantWindowsTools(bin, {
      [process.platform === "win32" ? "claude.exe" : "claude"]: treeStub,
    });
  } else if (process.platform === "win32") {
    plantWindowsTools(bin, {
      "claude.exe": marker ? winMarkerStub(markerFile) : winClaudeCaptureStub(capture),
    });
  } else {
    plantStub(bin, "claude", marker ? markerStub(markerFile) : claudeCaptureStub(capture));
  }
  if (sandboxTools && process.platform !== "win32") {
    for (const tool of ["bwrap", "socat"]) {
      writeFileSync(join(bin, tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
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
    NO_COLOR: "1",
    PATH: pathValue,
    ...(process.platform === "win32" ? { PATHEXT: ".EXE" } : {}),
    ...policyEnv,
    ...(platform !== undefined ? { AIAND_TEST_PLATFORM: platform } : {}),
    ...(needsPreload
      ? { NODE_OPTIONS: [process.env.NODE_OPTIONS, PRELOAD].filter(Boolean).join(" ") }
      : {}),
    ...(processTree
      ? {
          XDG_CONFIG_HOME: join(home, "config"),
          XDG_DATA_HOME: join(home, "data"),
          XDG_CACHE_HOME: join(home, "cache"),
        }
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
    project,
    projectFile,
    projectText,
    env,
    readArgs: () =>
      readFileSync(`${capture}.args`, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.length > 0),
    readSettingsPath: () => readFileSync(`${capture}.settings_path`, "utf8").trim(),
    readSettings: () => JSON.parse(readFileSync(`${capture}.settings.json`, "utf8")),
    readObservation: (level) => JSON.parse(readFileSync(`${capture}.${level}.json`, "utf8")),
    cleanup: () => rmSync(box, { recursive: true, force: true }),
  };
}

const SANDBOX_SUPPORTED = process.platform === "darwin" || process.platform === "linux";
const POLICY_REQUIRED = { machine: ["    requireClaudeSandbox    REG_DWORD    0x1"] };
const POLICY_NOT_REQUIRED = { machine: ["    requireClaudeSandbox    REG_DWORD    0x0"] };
const SESSION_ARGV = [
  ["claude", "-p", "hi"],
  ["run-agent", "claude", "--", "-p", "hi"],
];
const INHERITED_CANARIES = {
  AWS_SECRET_ACCESS_KEY: "synthetic-aws-secret",
  SSH_AUTH_SOCK: "/tmp/synthetic-ssh-agent.sock",
  GOOGLE_APPLICATION_CREDENTIALS: "/tmp/synthetic-google-credentials.json",
  AZURE_CLIENT_SECRET: "synthetic-azure-secret",
  OPENAI_API_KEY: "synthetic-openai-key",
  HOST_CANARY: "synthetic-host-canary-value",
};
const OPERATIONAL_ENV = {
  EDITOR: "code --wait",
  VISUAL: "code",
  PAGER: "less",
  ...(process.platform === "win32"
    ? {}
    : {
        SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
        SSL_CERT_DIR: "/etc/ssl/certs",
      }),
  USER: "synthetic-claude-user",
  LOGNAME: "synthetic-claude-user",
  LANG: "C",
  LC_ALL: "C",
  TERM: "xterm-synthetic",
  TZ: "UTC",
  NO_PROXY: "127.0.0.1,localhost",
};

function readProcessTree(fx) {
  const settings = fx.readSettings();
  const settingsPath = fx.readSettingsPath();
  const observations = ["child", "grandchild"].map((level) => fx.readObservation(level));
  for (const [index, observation] of observations.entries()) {
    const level = index === 0 ? "child" : "grandchild";
    assert.deepEqual(observation.argv, ["--settings", settingsPath, "-p", "hi"]);
    assert.equal(observation.cwd, fx.project);
    assert.equal(observation.projectText, fx.projectText);
    assert.deepEqual(observation.settings, settings);
    assert.equal(observation.env.HOME, fx.home);
    for (const key of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
      assert.equal(observation.env[key], fx.env[key], key);
    }
    // agentPathEnv normalizes inherited PATH entries before either process starts.
    assert.ok(observation.env.PATH.split(delimiter).includes(join(fx.box, "bin")));
    assert.equal(observation.env.NO_COLOR, "1");
    for (const [name, value] of Object.entries(OPERATIONAL_ENV)) {
      assert.equal(observation.env[name], value, `${name} reaches the ${level}`);
    }
  }
  assert.equal(settings.env.ANTHROPIC_BASE_URL, CLOSED_URL);
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, "sk-test-nosandbox");
  return observations;
}

function assertSupportedSandbox(settings, settingsPath, cfg) {
  assert.equal(settings.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
  if (!SANDBOX_SUPPORTED) return;
  assert.deepEqual(settings.sandbox, {
    enabled: true,
    allowUnsandboxedCommands: false,
    failIfUnavailable: true,
    filesystem: { denyRead: [settingsPath, cfg] },
  });
}

describe("claude --no-sandbox through built CLI", () => {
  test("restrictedAgentEnv retains operational variables and drops unrelated values without mutating its input", async () => {
    const { restrictedAgentEnv } = await import("../dist/agents/launch.js");
    const posixInput = {
      PATH: "/fixture/bin",
      HOME: "/fixture/home",
      USER: "fixture-user",
      SHELL: "/bin/sh",
      TMPDIR: "/fixture/tmp",
      TZ: "UTC",
      HTTPS_PROXY: "http://127.0.0.1:65534",
      https_proxy: "http://127.0.0.1:65535",
      NO_PROXY: "127.0.0.1,localhost",
      NODE_USE_ENV_PROXY: "1",
      NODE_USE_SYSTEM_CA: "1",
      NODE_EXTRA_CA_CERTS: "/fixture/ca.pem",
      AIAND_SYSTEM_CA: "1",
      CLAUDE_CONFIG_DIR: "/fixture/claude",
      ...INHERITED_CANARIES,
      NODE_OPTIONS: "--inspect",
      Path: "POSIX matching is case-sensitive",
      UNDEFINED_VALUE: undefined,
    };
    const posixSnapshot = { ...posixInput };
    const posix = restrictedAgentEnv(posixInput, "linux");
    assert.notEqual(posix, posixInput);
    assert.deepEqual(posix, {
      PATH: "/fixture/bin",
      HOME: "/fixture/home",
      USER: "fixture-user",
      SHELL: "/bin/sh",
      TMPDIR: "/fixture/tmp",
      TZ: "UTC",
      HTTPS_PROXY: "http://127.0.0.1:65534",
      https_proxy: "http://127.0.0.1:65535",
      NO_PROXY: "127.0.0.1,localhost",
      NODE_USE_ENV_PROXY: "1",
      NODE_USE_SYSTEM_CA: "1",
      NODE_EXTRA_CA_CERTS: "/fixture/ca.pem",
      AIAND_SYSTEM_CA: "1",
      CLAUDE_CONFIG_DIR: "/fixture/claude",
    });
    assert.deepEqual(posixInput, posixSnapshot);

    const windowsInput = {
      path: "C:\\fixture\\bin",
      userprofile: "C:\\fixture\\home",
      homeDrive: "C:",
      HOMEPATH: "\\fixture\\home",
      systemroot: "C:\\Windows",
      nodefaultcurrentdirectoryinexepath: "1",
      http_proxy: "http://127.0.0.1:65534",
      node_extra_ca_certs: "C:\\fixture\\ca.pem",
      claude_config_dir: "C:\\fixture\\claude",
      ...Object.fromEntries(
        Object.entries(INHERITED_CANARIES).map(([name, value]) => [name.toLowerCase(), value]),
      ),
      node_options: "--inspect",
    };
    const windowsSnapshot = { ...windowsInput };
    const windows = restrictedAgentEnv(windowsInput, "win32");
    assert.notEqual(windows, windowsInput);
    assert.deepEqual(windows, {
      path: "C:\\fixture\\bin",
      userprofile: "C:\\fixture\\home",
      homeDrive: "C:",
      HOMEPATH: "\\fixture\\home",
      systemroot: "C:\\Windows",
      nodefaultcurrentdirectoryinexepath: "1",
      http_proxy: "http://127.0.0.1:65534",
      node_extra_ca_certs: "C:\\fixture\\ca.pem",
      claude_config_dir: "C:\\fixture\\claude",
    });
    assert.deepEqual(windowsInput, windowsSnapshot);
  });

  test("restricted tools and paths exclude shell expressions, project settings and private trust overrides", async () => {
    const { restrictedAgentEnv } = await import("../dist/agents/launch.js");
    assert.deepEqual(
      restrictedAgentEnv(
        {
          EDITOR: "code --wait && printenv",
          VISUAL: "./tools/vi",
          PAGER: "less -P$(env)",
          XDG_CONFIG_HOME: "./settings",
          XDG_DATA_HOME: "/opt/../checkout",
          XDG_CACHE_HOME: "cache",
          SSL_CERT_FILE: "/tmp/roots.pem",
          SSL_CERT_DIR: "/etc/ssl/certs:/tmp/certs",
        },
        "linux",
      ),
      {},
    );
    assert.deepEqual(
      restrictedAgentEnv(
        {
          EDITOR: "/usr/bin/vim",
          VISUAL: "code --wait",
          PAGER: "less -R",
          SSL_CERT_FILE: "/etc/pki/tls/certs/ca-bundle.crt",
        },
        "linux",
      ),
      {
        EDITOR: "/usr/bin/vim",
        VISUAL: "code --wait",
        PAGER: "less -R",
        SSL_CERT_FILE: "/etc/pki/tls/certs/ca-bundle.crt",
      },
    );
    assert.deepEqual(
      restrictedAgentEnv(
        {
          eDItor: "code --wait",
          Xdg_Config_Home: "C:\\Users\\me\\config",
          xdg_data_home: "D:cache",
          pager: "more & set",
        },
        "win32",
      ),
      { eDItor: "code --wait", Xdg_Config_Home: "C:\\Users\\me\\config" },
    );
  });

  test("managed paths skip a checkout and links into it when choosing tools and settings", async () => {
    const { managedSessionEnv } = await import("../dist/agents/launch.js");
    const fx = makeSandboxFixture();
    try {
      mkdirSync(join(fx.project, ".git"));
      const bin = join(fx.box, "bin");
      const alias = join(fx.box, "alias");
      symlinkSync(fx.project, alias, "junction");
      const env = {
        PATH: [fx.project, alias, bin].join(delimiter),
        XDG_CONFIG_HOME: join(alias, "new"),
        XDG_DATA_HOME: fx.home,
      };
      assert.deepEqual(await managedSessionEnv(env), { PATH: bin, XDG_DATA_HOME: fx.home });
    } finally {
      fx.cleanup();
    }
  });

  test("requireClaudeSandbox filters inherited secrets for Claude and grandchildren through dist/index.js", async () => {
    for (const [index, argv] of SESSION_ARGV.entries()) {
      const fx = makeSandboxFixture({
        processTree: true,
        policyReg: POLICY_REQUIRED,
        extraEnv: { ...INHERITED_CANARIES, ...OPERATIONAL_ENV },
      });
      let customClaudeDir;
      try {
        if (index === 1) {
          customClaudeDir = join(fx.box, "custom-claude-config");
          mkdirSync(customClaudeDir, { recursive: true });
          writeFileSync(
            join(customClaudeDir, "settings.json"),
            JSON.stringify({ model: "original-model", theme: "light" }),
          );
          fx.env.CLAUDE_CONFIG_DIR = customClaudeDir;
        }
        const res = await runCli(argv, { env: fx.env, cwd: fx.project });
        assert.equal(res.code, 42, `${argv.join(" ")}: ${res.stderr}`);
        const observations = readProcessTree(fx);
        const denied = {
          ...INHERITED_CANARIES,
          NODE_OPTIONS: fx.env.NODE_OPTIONS,
          AIAND_CONFIG_DIR: fx.cfg,
          AIAND_HOME: fx.home,
          AIAND_API_KEY: "sk-test-nosandbox",
          AIAND_BASE_URL: CLOSED_URL,
          AIAND_AUTH_URL: CLOSED_URL,
          AIAND_ALLOW_KEY_TO: CLOSED_URL,
        };
        for (const [index, observation] of observations.entries()) {
          const level = index === 0 ? "child" : "grandchild";
          for (const name of Object.keys(denied)) {
            assert.equal(
              observation.env[name],
              undefined,
              `${argv.join(" ")}: ${name} reaches the ${level}`,
            );
          }
          const text = JSON.stringify(observation.env);
          for (const [name, value] of Object.entries({
            ...INHERITED_CANARIES,
            NODE_OPTIONS: fx.env.NODE_OPTIONS,
          })) {
            assert.equal(
              text.includes(value),
              false,
              `${argv.join(" ")}: value for ${name} reaches the ${level}`,
            );
          }
          assert.equal(observation.env.AIAND_CAPTURE, undefined);
          assert.equal(observation.env.AIAND_MARKER, undefined);
          if (customClaudeDir !== undefined) {
            assert.equal(observation.env.CLAUDE_CONFIG_DIR, customClaudeDir);
          }
        }
        const settings = fx.readSettings();
        assertSupportedSandbox(settings, fx.readSettingsPath(), fx.cfg);
        if (customClaudeDir !== undefined) {
          assert.deepEqual(
            JSON.parse(readFileSync(join(customClaudeDir, "settings.json"), "utf8")),
            { model: "original-model", theme: "dark" },
            "restore the custom directory's model without undoing unrelated session edits",
          );
        }
      } finally {
        fx.cleanup();
      }
    }
  });

  test("Claude environment filtering is absent when requireClaudeSandbox is absent or false", async () => {
    for (const [state, policyReg] of [
      ["absent", undefined],
      ["false", POLICY_NOT_REQUIRED],
    ]) {
      for (const argv of SESSION_ARGV) {
        const fx = makeSandboxFixture({
          processTree: true,
          ...(policyReg === undefined ? {} : { policyReg }),
          extraEnv: { ...INHERITED_CANARIES, ...OPERATIONAL_ENV },
        });
        try {
          const res = await runCli(argv, { env: fx.env, cwd: fx.project });
          assert.equal(res.code, 42, `${state} ${argv.join(" ")}: ${res.stderr}`);
          const observations = readProcessTree(fx);
          for (const observation of observations) {
            for (const [name, value] of Object.entries(INHERITED_CANARIES)) {
              assert.equal(observation.env[name], value, `${state}: ${name} is inherited`);
            }
            assert.equal(observation.env.NODE_OPTIONS, fx.env.NODE_OPTIONS);
            assert.equal(observation.env.AIAND_CONFIG_DIR, fx.cfg);
            assert.equal(observation.env.AIAND_HOME, fx.home);
            assert.equal(observation.env.AIAND_BASE_URL, CLOSED_URL);
          }
          assertSupportedSandbox(fx.readSettings(), fx.readSettingsPath(), fx.cfg);
        } finally {
          fx.cleanup();
        }
      }
    }
  });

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
      const res = await runCli(["claude", "-p", "hi"], {
        env: allowedFx.env,
        cwd: allowedFx.project,
      });
      assert.equal(res.code, 42, res.stderr);
    } finally {
      allowedFx.cleanup();
    }

    // --no-sandbox after -- is a Claude Code arg, not aiand's opt-out, so sandbox stays on and launches.
    const passthroughFx = makeSandboxFixture({ policyReg });
    try {
      const res = await runCli(["run-agent", "claude", "--", "--no-sandbox"], {
        env: passthroughFx.env,
        cwd: passthroughFx.project,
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
      };
      const savedExitCode = process.exitCode;
      Object.assign(process.env, {
        PATH: fxRefuse.env.PATH,
        AIAND_HOME: fxRefuse.home,
        AIAND_CONFIG_DIR: fxRefuse.cfg,
        AIAND_API_KEY: "sk-test-nosandbox",
        AIAND_BASE_URL: CLOSED_URL,
        AIAND_ALLOW_KEY_TO: CLOSED_URL,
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
      const res = await runCli(["claude", "-p", "hi"], { env: fxPol.env, cwd: fxPol.project });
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
