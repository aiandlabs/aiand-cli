import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import test, { describe } from "node:test";
import { pathToFileURL } from "node:url";
import {
  BIN,
  CLOSED_URL,
  cliEnv,
  FAKE_API_KEY,
  hermeticPath,
  plantStub,
  runCli,
  seedCatalogCache,
  withTestEnv,
  writeConfigMarker,
} from "./helpers.mjs";

const DEFAULT_SEED_COUNT = 8;
const BOUNDARIES = ["open", "write", "sync", "before-rename", "after-rename"];
const PRELOAD = pathToFileURL(join(import.meta.dirname, "interrupted-write-preload.mjs")).href;
const KILL_TIMEOUT_MS = 15_000;
const STATUS_ARGS = ["status", "--local", "--json"];
const STAMP = "2000-01-02T03-04-05.006Z";
const CREATED_AT = "2000-01-02T03:04:05.006Z";
const PREEXISTING_PROFILE = `# The user's Codex settings, retained by both verbs.
approval_policy = "never"

[mcp_servers.docs]
command = "docs-mcp"
args = ["--local"]
`;
const PREEXISTING_OPENCODE = `{
  "$schema": "https://opencode.ai/config.json",
  "theme": "dark",
  "model": "anthropic/claude-sonnet-4-5",
  "provider": {
    "sibling": {
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "https://user.invalid/v1"
      }
    }
  },
  "unrelated": {
    "retained": true,
    "values": [1, 2, 3]
  }
}
`;
const PREEXISTING_CLAUDE = `{
  // The user's own comment and settings.
  "theme": "dark",
  "env": {
    "FOO": "bar"
  },
  "unrelated": {
    "retained": true
  }
}
`;
const PREEXISTING_PI_MODELS = `{
  // Keep the user's providers and their comments.
  "providers": {
    "openai": {
      "name": "OpenAI",
      "baseUrl": "https://api.openai.com/v1"
    },
    "sibling": {
      "name": "Sibling",
      "baseUrl": "https://sibling.invalid/v1"
    }
  }
}
`;
const PREEXISTING_PI_AUTH = `{
  // Keep both pre-existing credentials.
  "openai": {
    "type": "api_key",
    "key": "sk-user-openai"
  },
  "sibling": {
    "type": "api_key",
    "key": "sk-user-sibling"
  }
}
`;
const PREEXISTING_PI_SETTINGS = `{
  // Keep the user's settings, including this JSONC comment.
  "theme": "dark",
  "defaultProvider": "openai"
}
`;
const PREEXISTING_OMP_MODELS = `# Keep the user's providers and credentials, including these comments.
providers:
  openai:
    name: OpenAI
    baseUrl: https://api.openai.com/v1
    apiKey: sk-user-openai # retained credential
`;
const PREEXISTING_OMP_CONFIG = `# Keep the user's default model and bash rules.
modelRoles:
  default: anthropic/claude-haiku-4-5 # retained default
bash: # user shell policy
  patterns:
    - match: "echo *"
      approval: prompt
`;
const PREEXISTING_COPILOT_PROVIDERS = `{
  // Keep the user's provider, model, and unrelated JSONC content.
  "providers": [
    {
      "name": "fireworks",
      "type": "openai",
      "baseUrl": "https://api.fireworks.ai/inference/v1",
      "apiKey": "sk-user-fireworks"
    }
  ],
  "models": [
    {
      "id": "kimi",
      "provider": "fireworks",
      "wireModel": "kimi-k2",
      "name": "Kimi"
    }
  ],
  "unrelated": {
    // This comment and setting belong to the user.
    "retained": true,
    "values": [1, 2, 3]
  }
}
`;
const PREEXISTING_COPILOT_SETTINGS = `{
  // Keep the user's model and settings, including this JSONC comment.
  "theme": "dark",
  "model": "gpt-5.1",
  "unrelated": {
    "retained": true,
    "values": [1, 2, 3]
  }
}
`;
const PREEXISTING_HERMES_ENV = `# Keep the user's comments, credential, and endpoint.
USER_KEY=keep
ANTHROPIC_API_KEY="user-key"
ANTHROPIC_BASE_URL="https://user.invalid/v1"
`;
const PREEXISTING_HERMES_CONFIG = `# Keep the user's model, comments, and sibling settings.
theme: dark
model:
  provider: "auto"
  default: "user-model"
  base_url: "https://user.invalid/v1"

unrelated:
  retained: true
  values: [1, 2, 3]
`;
const USER_NOTES = Buffer.from("Codex notes that aiand does not manage.\n", "utf8");
const OPENCODE_USER_NOTES = Buffer.from("OpenCode notes that aiand does not manage.\n", "utf8");
const CLAUDE_USER_NOTES = Buffer.from("Claude Code notes that aiand does not manage.\n", "utf8");
const PI_USER_NOTES = Buffer.from("Pi notes that aiand does not manage.\n", "utf8");
const JOUZU_USER_NOTES = Buffer.from("Jouzu notes that aiand does not manage.\n", "utf8");
const OMP_USER_NOTES = Buffer.from("Oh My Pi notes that aiand does not manage.\n", "utf8");
const COPILOT_USER_NOTES = Buffer.from(
  "GitHub Copilot notes that aiand does not manage.\n",
  "utf8",
);
const HERMES_USER_NOTES = Buffer.from("Hermes Agent notes that aiand does not manage.\n", "utf8");
const SENTINEL = Buffer.from([0, 255, 1, 254, 2, 253, 10, 13, 0]);
const CODEX_SPEC = {
  id: "codex",
  label: "Codex",
  managedHome: [".codex"],
  managedFile: "aiand.config.toml",
  preexisting: PREEXISTING_PROFILE,
  notes: USER_NOTES,
  stub: "printf 'codex-cli 0.174.0\\n'",
};
const OPENCODE_SPEC = {
  id: "opencode",
  label: "OpenCode",
  managedHome: [".config", "opencode"],
  managedFile: "opencode.json",
  preexisting: PREEXISTING_OPENCODE,
  notes: OPENCODE_USER_NOTES,
  stub: "printf 'opencode 1.18.32\\n'",
};
const CLAUDE_SPEC = {
  id: "claude",
  label: "Claude Code",
  managedHome: [".claude"],
  managedFile: "settings.json",
  preexisting: PREEXISTING_CLAUDE,
  notes: CLAUDE_USER_NOTES,
  stub: "printf 'claude 2.1.312\\n'",
};
const PI_SPEC = {
  id: "pi",
  label: "Pi",
  managedHome: [".pi", "agent"],
  managedFiles: [
    { name: "models.json", preexisting: PREEXISTING_PI_MODELS },
    { name: "auth.json", preexisting: PREEXISTING_PI_AUTH },
    { name: "settings.json", preexisting: PREEXISTING_PI_SETTINGS },
  ],
  notes: PI_USER_NOTES,
  stub: "printf 'pi 0.87.1\\n'",
};
const JOUZU_SPEC = {
  id: "jouzu",
  label: "Jouzu",
  managedHome: [".jouzu", "agent"],
  managedFiles: [
    { name: "models.json", preexisting: PREEXISTING_PI_MODELS },
    { name: "auth.json", preexisting: PREEXISTING_PI_AUTH },
    { name: "settings.json", preexisting: PREEXISTING_PI_SETTINGS },
  ],
  notes: JOUZU_USER_NOTES,
  stub: "printf 'jouzu 0.2.5\\n'",
};
const OMP_SPEC = {
  id: "omp",
  label: "Oh My Pi",
  managedHome: [".omp", "agent"],
  managedFiles: [
    { name: "models.yml", preexisting: PREEXISTING_OMP_MODELS },
    { name: "config.yml", preexisting: PREEXISTING_OMP_CONFIG },
  ],
  snapshotAdded: { wroteBaseUrl: `${CLOSED_URL}/v1` },
  notes: OMP_USER_NOTES,
  stub: "printf 'omp 18.4.4\\n'",
};
const COPILOT_SPEC = {
  id: "copilot",
  label: "GitHub Copilot",
  managedHome: [".copilot"],
  managedFiles: [
    { name: "providers.json", preexisting: PREEXISTING_COPILOT_PROVIDERS },
    { name: "settings.json", preexisting: PREEXISTING_COPILOT_SETTINGS },
  ],
  snapshotAdded: { wroteBaseUrl: `${CLOSED_URL}/v1` },
  notes: COPILOT_USER_NOTES,
  stub: "printf 'copilot 1.0.89\\n'",
};
const HERMES_SPEC = {
  id: "hermes",
  label: "Hermes Agent",
  managedHome: [".hermes"],
  managedFiles: [
    { name: ".env", preexisting: PREEXISTING_HERMES_ENV },
    { name: "config.yaml", preexisting: PREEXISTING_HERMES_CONFIG },
    { name: "plugins/model-providers/aiand/__init__.py", existed: false },
    { name: "plugins/model-providers/aiand/plugin.yaml", existed: false },
  ],
  profileFile: "config.yaml",
  snapshotAdded: { wroteBaseUrl: `${CLOSED_URL}/v1` },
  notes: HERMES_USER_NOTES,
  stub: "printf 'hermes 0.21.5\\n'",
};
const SPECS = [
  CODEX_SPEC,
  OPENCODE_SPEC,
  CLAUDE_SPEC,
  PI_SPEC,
  JOUZU_SPEC,
  OMP_SPEC,
  COPILOT_SPEC,
  HERMES_SPEC,
];

const scratch = withTestEnv("aiand-interrupted-write-", () => {});
let fixedAssets;

function normalized(root, path) {
  return relative(root, path).split(sep).join("/");
}

function pathsFor(root, spec) {
  const home = join(root, "home");
  const config = join(root, "config");
  const managedHome = join(home, ...spec.managedHome);
  const snapshot = join(config, "snapshots", spec.id);
  const stampedCopy = join(snapshot, STAMP);
  const managedFiles = (
    spec.managedFiles ?? [{ name: spec.managedFile, preexisting: spec.preexisting }]
  ).map((file) => {
    const path = join(managedHome, file.name);
    return {
      ...file,
      path,
      ...(file.existed === false ? {} : { backupPath: join(stampedCopy, snapshotCopyName(path)) }),
    };
  });
  return {
    root,
    spec,
    home,
    config,
    bin: join(root, "bin"),
    managedHome,
    managedFiles,
    // Pi lists models.json first; Hermes instead routes through config.yaml.
    profile:
      managedFiles.find((file) => file.name === spec.profileFile)?.path ?? managedFiles[0].path,
    notes: join(managedHome, "user-notes.txt"),
    sentinel: join(root, "unrelated-sentinel.bin"),
    snapshot,
    stampedCopy,
    added: join(snapshot, "added.json"),
    wired: join(config, "wired.json"),
  };
}

function environment(paths) {
  return cliEnv({
    HOME: paths.home,
    USERPROFILE: paths.home,
    AIAND_HOME: paths.home,
    AIAND_CONFIG_DIR: paths.config,
    AIAND_AGENT_SESSION: undefined,
    AIAND_PROFILE: undefined,
    AIAND_API_KEY: FAKE_API_KEY,
    AIAND_ALLOW_KEY_TO: CLOSED_URL,
    AIAND_BASE_URL: CLOSED_URL,
    AIAND_AUTH_URL: CLOSED_URL,
    AIAND_KEY_STORAGE: "plaintext",
    AIAND_CLAUDE_RELOAD_MS: "50",
    AIAND_TEST_INTERRUPT_WRITE: undefined,
    CLAUDE_CONFIG_DIR: undefined,
    CODEX_HOME: undefined,
    HERMES_HOME: undefined,
    COPILOT_HOME: undefined,
    COPILOT_PROVIDERS_CONFIG: undefined,
    COPILOT_MODEL: undefined,
    COPILOT_OFFLINE: undefined,
    CI: "1",
    CLAUDECODE: undefined,
    JOUZU_HOME: paths.spec.id === "jouzu" ? join(paths.home, ".jouzu") : undefined,
    OMP_PROFILE: undefined,
    OPENCODE: undefined,
    PI_CODING_AGENT_DIR: undefined,
    PI_CODING_AGENT_SESSION_DIR: undefined,
    PI_CONFIG_DIR: undefined,
    XDG_DATA_HOME: undefined,
    PATH: hermeticPath(paths.bin, "/usr/bin", "/bin"),
  });
}

function loadFixedAssets() {
  if (fixedAssets) return fixedAssets;
  const dir = join(scratch.dir, "fixed-assets");
  mkdirSync(dir, { recursive: true });
  writeConfigMarker(dir);
  seedCatalogCache(dir, { baseUrl: CLOSED_URL, apiKey: FAKE_API_KEY });
  fixedAssets = Object.fromEntries(
    [
      ".aiand-config",
      "config.json",
      "model-catalog.json",
      "model-catalog-scoped.json",
      "opencode-api.json",
    ].map((name) => [name, readFileSync(join(dir, name))]),
  );
  return fixedAssets;
}

/** The same flattened filename that agents/snapshot.ts gives a managed path. */
function snapshotCopyName(file) {
  return (
    file
      .replace(/^[a-zA-Z]:/, "")
      .split(/[\\/]/)
      .filter(Boolean)
      .join("__") || "file"
  );
}

function commandFor(spec, verb) {
  return verb === "on" ? [spec.id, "on", "--force", "--json"] : [spec.id, "off", "--json"];
}

async function ordinary(paths, spec, verb) {
  const result = await runCli(commandFor(spec, verb), {
    env: environment(paths),
    timeoutMs: KILL_TIMEOUT_MS,
  });
  assert.equal(
    result.code,
    0,
    `${spec.id} ${verb} control failed: ${result.stderr}\n${result.stdout}`,
  );
  let output;
  assert.doesNotThrow(() => {
    output = JSON.parse(result.stdout);
  }, `${spec.id} ${verb} control did not emit complete JSON`);
  assert.equal(output?.state, verb, `${spec.id} ${verb} control JSON state`);
  return result;
}

async function resetFixture(root, spec, verb) {
  const paths = pathsFor(root, spec);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(paths.managedHome, { recursive: true });
  mkdirSync(paths.stampedCopy, { recursive: true });
  plantStub(paths.bin, spec.id, spec.stub);
  for (const [name, bytes] of Object.entries(loadFixedAssets())) {
    writeFileSync(join(paths.config, name), bytes);
  }
  for (const file of paths.managedFiles) {
    if (file.existed === false) continue;
    mkdirSync(dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.preexisting);
    writeFileSync(file.backupPath, file.preexisting);
  }
  writeFileSync(paths.notes, spec.notes);
  writeFileSync(paths.sentinel, SENTINEL);
  writeFileSync(
    join(paths.snapshot, "latest.json"),
    `${JSON.stringify(
      {
        createdAt: CREATED_AT,
        // Keep custom-gateway routing recognizable after the routing file publishes
        // and before this on's added.json replaces the prior publication record.
        ...(spec.snapshotAdded ? { added: spec.snapshotAdded } : {}),
        files: paths.managedFiles.map((file) => ({
          path: file.path,
          ...(file.existed === false ? {} : { backupPath: file.backupPath }),
          existed: file.existed ?? true,
        })),
      },
      null,
      2,
    )}\n`,
  );
  if (verb === "off") await ordinary(paths, spec, "on");
  return paths;
}

function caseRoot(name) {
  const root = join(scratch.dir, name);
  mkdirSync(root, { recursive: true });
  return realpathSync(root);
}

function inspectTree(root) {
  const files = new Map();
  const directories = new Set();
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const path = join(dir, entry.name);
      const key = normalized(root, path);
      if (entry.isDirectory()) {
        directories.add(key);
        walk(path);
      } else {
        files.set(key, readFileSync(path));
      }
    }
  };
  walk(root);
  return { files, directories };
}

function sameBytes(actual, expected) {
  if (actual === undefined || expected === undefined) return actual === expected;
  return actual.equals(expected);
}

function assertGeneration(actual, expected, context) {
  assert.ok(
    sameBytes(actual, expected),
    `${context}: expected ${expected === undefined ? "absence" : `${expected.length} exact bytes`}, got ${actual === undefined ? "absence" : `${actual.length} bytes (${actual.toString("hex")})`}`,
  );
}

function selectionContext(paths, control, selection) {
  const entry = control.journal[selection.writeIndex];
  const file = entry ? normalized(paths.root, entry.destination) : "<journal unavailable>";
  return `seed=${selection.seed} verb=${selection.verb} file=${file} writeIndex=${selection.writeIndex} boundary=${selection.boundary}`;
}

function launchInstrumented(paths, selection) {
  const env = environment(paths);
  env.NODE_OPTIONS = [process.env.NODE_OPTIONS, `--import=${PRELOAD}`].filter(Boolean).join(" ");
  env.AIAND_TEST_INTERRUPT_WRITE = JSON.stringify(selection);
  const child = spawn(process.execPath, [BIN, ...commandFor(paths.spec, selection.verb)], {
    env,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const messages = [];
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.on("message", (message) => messages.push(message));
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  return { child, messages, closed, stdout: () => stdout, stderr: () => stderr };
}

async function waitForBoundary(running, control, selection) {
  const context = selectionContext(pathsFor(control.root, control.spec), control, selection);
  const matches = (message) =>
    message?.kind === "boundary" &&
    message.seed === selection.seed &&
    message.verb === selection.verb &&
    message.writeIndex === selection.writeIndex &&
    message.boundary === selection.boundary;
  const already = running.messages.find(matches);
  if (already) return already;
  let timer;
  try {
    return await Promise.race([
      new Promise((resolve) => {
        const onMessage = (message) => {
          if (!matches(message)) return;
          running.child.off("message", onMessage);
          resolve(message);
        };
        running.child.on("message", onMessage);
        running.closed.then(() => {
          running.child.off("message", onMessage);
        });
      }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${context}: selected boundary was not observed`)),
          KILL_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (error) {
    throw new Error(
      `${context}: kill never reached its selected boundary; IPC=${JSON.stringify(running.messages)}; stderr=${running.stderr()}`,
      { cause: error },
    );
  } finally {
    clearTimeout(timer);
  }
}

async function finishControl(running, verb) {
  let timer;
  try {
    const result = await Promise.race([
      running.closed,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${verb} instrumented control timed out`)),
          KILL_TIMEOUT_MS,
        );
      }),
    ]);
    assert.equal(
      result.code,
      0,
      `${verb} instrumented control failed: ${running.stderr()}\n${running.stdout()}`,
    );
    let output;
    assert.doesNotThrow(() => {
      output = JSON.parse(running.stdout());
    }, `${verb} instrumented control did not emit complete JSON`);
    assert.equal(output?.state, verb, `${verb} instrumented control JSON state`);
  } catch (error) {
    await killTree(running).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function killTree(running) {
  const { child } = running;
  assert.ok(child.pid, "the instrumented CLI has a pid");
  if (process.platform === "win32") {
    await new Promise((resolve, reject) => {
      execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  } else {
    process.kill(-child.pid, "SIGKILL");
  }
  const result = await running.closed;
  if (process.platform !== "win32") {
    const deadline = Date.now() + 2_000;
    for (;;) {
      let alive = true;
      try {
        process.kill(-child.pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") alive = false;
        else throw error;
      }
      if (!alive) break;
      if (Date.now() > deadline) throw new Error("a fixture descendant survived SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  return result;
}

async function localStatus(paths, context) {
  const result = await runCli(STATUS_ARGS, { env: environment(paths), timeoutMs: KILL_TIMEOUT_MS });
  assert.equal(result.code, 0, `${context}: status failed: ${result.stderr}\n${result.stdout}`);
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`${context}: status did not return parseable complete JSON: ${result.stdout}`, {
      cause: error,
    });
  }
  assert.equal(report.auth?.signed_in, true, `${context}: status auth.signed_in`);
  assert.equal(report.auth?.source, "AIAND_API_KEY", `${context}: status auth.source`);
  assert.ok(
    report.agents?.some((agent) => agent.agent === paths.spec.id),
    `${context}: ${paths.spec.label} status row`,
  );
  return report;
}

function decodeJournal(paths, messages) {
  const renames = messages
    .filter((message) => message?.kind === "rename")
    .sort((a, b) => a.writeIndex - b.writeIndex);
  assert.ok(renames.length > 0, "the instrumented control observed atomic renames");
  renames.forEach((entry, index) => {
    assert.equal(entry.writeIndex, index, "contiguous write order");
  });
  return renames.map((entry) => ({
    ...entry,
    key: normalized(paths.root, entry.destination),
    oldBytes: entry.oldBytes === null ? undefined : Buffer.from(entry.oldBytes, "base64"),
    newBytes: Buffer.from(entry.newBytes, "base64"),
  }));
}

function expectedGenerations(control, selection) {
  const expected = new Map(control.starting.files);
  const atomic = new Set(control.journal.map((entry) => entry.key));
  // Claude Code off publishes two settings generations. Later entries' oldBytes
  // describe writes that have not fired yet, so stop at the selected publication.
  for (const entry of control.journal) {
    if (entry.writeIndex < selection.writeIndex) expected.set(entry.key, entry.newBytes);
    else if (entry.writeIndex === selection.writeIndex) {
      expected.set(
        entry.key,
        selection.boundary === "after-rename" && selection.mode !== "direct-chunk"
          ? entry.newBytes
          : entry.oldBytes,
      );
      break;
    }
  }
  for (const key of new Set([...control.starting.files.keys(), ...control.final.files.keys()])) {
    if (atomic.has(key)) continue;
    const hermesPluginRemoval =
      control.spec.id === "hermes" &&
      control.verb === "off" &&
      control.paths.managedFiles.some(
        (file) => file.existed === false && key === normalized(control.root, file.path),
      );
    if (
      (key === normalized(control.root, control.paths.added) && control.verb === "off") ||
      hermesPluginRemoval
    ) {
      // Hermes unlinks its plugins, then clearAddedState removes added.json, before
      // latest.json opens. Their starting bytes remain required until that write.
      const latestIndex = control.journal.findIndex(
        (entry) => basename(entry.key) === "latest.json",
      );
      expected.set(
        key,
        selection.writeIndex >= latestIndex
          ? control.final.files.get(key)
          : control.starting.files.get(key),
      );
    } else {
      // Pre-existing user content, the fixed snapshot copy, caches, marker/config,
      // binaries and the sentinel are never legitimate command generations.
      expected.set(key, control.starting.files.get(key));
    }
  }
  return expected;
}

function isAtomicTemp(key) {
  return /^\.\d+-[0-9a-f]{12}\.tmp$/.test(basename(key));
}

function isKnownLockOrStaging(key) {
  return (
    key.startsWith("config/locks/") ||
    /^(?:credentials|secret-store)\.lock(?:\.steal)?$/.test(basename(key))
  );
}

function assertFileGenerations(control, selection, observed, selectedEvent) {
  const context = selectionContext(control.paths, control, selection);
  const expected = expectedGenerations(control, selection);
  const selectedTemp = selectedEvent?.tempPath
    ? normalized(control.root, selectedEvent.tempPath)
    : undefined;
  const artifacts = [];
  for (const [key, bytes] of observed.files) {
    if (isAtomicTemp(key)) {
      assert.equal(
        key,
        selectedTemp,
        `${context}: unrelated atomic temp residue ${key}; expected only ${selectedTemp ?? "none"}`,
      );
      artifacts.push(key);
      continue;
    }
    if (!expected.has(key) && isKnownLockOrStaging(key)) {
      artifacts.push(key);
      continue;
    }
    assert.ok(expected.has(key), `${context}: unexpected final path ${key}`);
    assertGeneration(bytes, expected.get(key), `${context}; observed=${key}`);
  }
  for (const [key, bytes] of expected) {
    if (!observed.files.has(key)) {
      assertGeneration(undefined, bytes, `${context}; observed=${key}`);
    }
  }
  for (const key of observed.directories) {
    assert.ok(
      control.starting.directories.has(key) || control.final.directories.has(key),
      `${context}: unexpected final directory ${key}`,
    );
  }
  return artifacts;
}

function assertAgentAgrees(control, report, observed, selection) {
  const context = selectionContext(control.paths, control, selection);
  const profile = observed.files.get(normalized(control.root, control.paths.profile));
  const routed = control.journal.find(
    (entry) => entry.key === normalized(control.root, control.paths.profile),
  );
  assert.ok(routed, `${context}: control has a managed ${control.spec.label} generation`);
  const routedBytes = control.verb === "on" ? routed.newBytes : routed.oldBytes;
  const expectedState = sameBytes(profile, routedBytes) ? "on" : "off";
  const actual = report.agents.find((agent) => agent.agent === control.spec.id);
  assert.equal(
    actual.state,
    expectedState,
    `${context}: ${control.spec.label} state versus complete routed generation`,
  );
}

async function recordControl(root, spec, verb) {
  const paths = await resetFixture(root, spec, verb);
  const starting = inspectTree(root);
  const selection = { seed: 0, verb, writeIndex: 0, boundary: "open", mode: "record" };
  const running = launchInstrumented(paths, selection);
  await finishControl(running, verb);
  const report = await localStatus(paths, `${spec.id} ${verb} uninterrupted control`);
  const final = inspectTree(root);
  const journal = decodeJournal(paths, running.messages);
  if (spec.id === "claude" && verb === "off") {
    const profileKey = normalized(root, paths.profile);
    const settings = journal.filter((entry) => entry.key === profileKey);
    assert.equal(settings.length, 2, "Claude Code off has separate empty and restored writes");
    const [emptied, restored] = settings;
    const emptyText = emptied.newBytes.toString("utf8");
    assert.match(emptyText, /"ANTHROPIC_BASE_URL":\s*""/, "empty intermediate base URL");
    assert.match(emptyText, /"ANTHROPIC_AUTH_TOKEN":\s*""/, "empty intermediate token");
    assert.match(emptyText, /"AIAND_MANAGED":\s*"1"/, "intermediate managed marker survives");
    assertGeneration(
      restored.oldBytes,
      emptied.newBytes,
      "Claude Code final write starts from the exact empty generation",
    );
    assertGeneration(
      restored.newBytes,
      Buffer.from(spec.preexisting),
      "Claude Code final write restores exact user settings",
    );
  }
  for (const entry of journal) {
    for (const boundary of BOUNDARIES) {
      assert.ok(
        running.messages.some(
          (message) =>
            message?.kind === "boundary" &&
            message.writeIndex === entry.writeIndex &&
            message.boundary === boundary,
        ),
        `${spec.id} ${verb} control write ${entry.writeIndex} observed ${boundary}`,
      );
    }
  }
  const control = { root, spec, verb, paths, starting, final, journal };
  const accepted = {
    seed: 0,
    verb,
    writeIndex: journal.length - 1,
    boundary: "after-rename",
    mode: "hold",
  };
  assertFileGenerations(control, accepted, final, journal.at(-1));
  assertAgentAgrees(control, report, final, accepted);
  if (spec.id === "claude" && verb === "off") {
    assertGeneration(
      final.files.get(normalized(root, paths.profile)),
      Buffer.from(spec.preexisting),
      "Claude Code uninterrupted off restores exact pre-existing bytes",
    );
  }
  if ((spec.id === "pi" || spec.id === "jouzu") && verb === "off") {
    for (const file of paths.managedFiles) {
      assertGeneration(
        final.files.get(normalized(root, file.path)),
        Buffer.from(file.preexisting),
        `${spec.label} uninterrupted off restores exact pre-existing ${file.name} bytes`,
      );
    }
  }
  if (spec.id === "omp" && verb === "off") {
    for (const file of paths.managedFiles) {
      assertGeneration(
        final.files.get(normalized(root, file.path)),
        Buffer.from(file.preexisting),
        `Oh My Pi uninterrupted off restores exact pre-existing ${file.name} bytes`,
      );
    }
  }
  if (spec.id === "copilot" && verb === "off") {
    for (const file of paths.managedFiles) {
      assertGeneration(
        final.files.get(normalized(root, file.path)),
        Buffer.from(file.preexisting),
        `GitHub Copilot uninterrupted off restores exact pre-existing ${file.name} bytes`,
      );
    }
  }
  if (spec.id === "hermes" && verb === "off") {
    for (const file of paths.managedFiles) {
      const actual = final.files.get(normalized(root, file.path));
      if (file.existed === false) {
        assertGeneration(
          actual,
          undefined,
          `Hermes uninterrupted off removes generated ${file.name}`,
        );
      } else {
        assertGeneration(
          actual,
          Buffer.from(file.preexisting),
          `Hermes uninterrupted off restores exact pre-existing ${file.name} bytes`,
        );
      }
    }
  }
  return control;
}

async function killAttempt(control, selection) {
  const paths = await resetFixture(control.root, control.spec, control.verb);
  const starting = inspectTree(control.root);
  const context = selectionContext(paths, control, selection);
  for (const [key, bytes] of control.starting.files) {
    assertGeneration(starting.files.get(key), bytes, `${context}: reset fixture ${key}`);
  }
  const running = launchInstrumented(paths, selection);
  let selectedEvent;
  try {
    selectedEvent = await waitForBoundary(running, control, selection);
  } catch (error) {
    await killTree(running).catch(() => {});
    throw error;
  }
  assert.equal(selectedEvent.writeIndex, selection.writeIndex, `${context}: exact write fired`);
  assert.equal(selectedEvent.boundary, selection.boundary, `${context}: exact boundary fired`);
  assert.equal(selectedEvent.seed, selection.seed, `${context}: exact seed fired`);
  assert.equal(selectedEvent.verb, selection.verb, `${context}: exact verb fired`);
  try {
    await killTree(running);
  } catch (error) {
    throw new Error(`${context}: could not kill the complete fixture process tree`, {
      cause: error,
    });
  }
  const report = await localStatus(paths, context);
  const observed = inspectTree(control.root);
  assertAgentAgrees(control, report, observed, selection);
  return { observed, selectedEvent, report };
}

async function enospcAttempt(control, selection) {
  const paths = await resetFixture(control.root, control.spec, control.verb);
  const starting = inspectTree(control.root);
  const context = selectionContext(paths, control, selection);
  for (const [key, bytes] of control.starting.files) {
    assertGeneration(starting.files.get(key), bytes, `${context}: reset fixture ${key}`);
  }

  const running = launchInstrumented(paths, selection);
  const timeout = Symbol("timeout");
  let timer;
  let outcome;
  try {
    outcome = await Promise.race([
      running.closed,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(timeout), KILL_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (outcome === timeout) {
    await killTree(running);
    assert.fail(`${context}: ENOSPC attempt timed out`);
  }
  assert.equal(
    outcome.code,
    1,
    `${context}: disk-full CLI exit: ${running.stderr()}\n${running.stdout()}`,
  );
  assert.equal(outcome.signal, null, `${context}: disk-full CLI exited without a signal`);

  const failpoints = running.messages.filter((message) => message?.kind === "boundary");
  assert.equal(failpoints.length, 1, `${context}: exactly one failpoint fired`);
  const [selectedEvent] = failpoints;
  assert.equal(selectedEvent.writeIndex, selection.writeIndex, `${context}: exact write fired`);
  assert.equal(selectedEvent.boundary, "write", `${context}: exact boundary fired`);
  assert.equal(selectedEvent.seed, selection.seed, `${context}: exact seed fired`);
  assert.equal(selectedEvent.verb, selection.verb, `${context}: exact verb fired`);
  assert.equal(
    typeof selectedEvent.tempPath,
    "string",
    `${context}: failpoint names the temp path`,
  );

  const destination = control.journal[selection.writeIndex].destination;
  const cachedModelWarning =
    control.spec.id === "opencode" && control.verb === "on"
      ? "OpenCode model map unreachable; using the last cached map.\n"
      : "";
  assert.equal(
    running.stderr().trim(),
    `${cachedModelWarning}Cannot write ${destination}: no space left on device.`,
    `${context}: concise disk-full diagnostic without a stack`,
  );
  assert.doesNotMatch(running.stderr(), /Unexpected error:|^\s+at\s/m, context);

  const report = await localStatus(paths, context);
  const observed = inspectTree(control.root);
  assertAgentAgrees(control, report, observed, selection);
  // Unlike an interrupted child, an ENOSPC failure must clean up even its selected temp file.
  assert.deepEqual(
    assertFileGenerations(control, selection, observed),
    [],
    `${context}: ENOSPC left staging or lock artifacts`,
  );
  // Fresh children inherit only the ordinary fixture environment, never the injected child's preload.
  await ordinary(paths, control.spec, control.verb);
}

async function readOnlyAttempt(control, selection) {
  const paths = await resetFixture(control.root, control.spec, control.verb);
  const starting = inspectTree(control.root);
  const context = selectionContext(paths, control, selection);
  for (const [key, bytes] of control.starting.files) {
    assertGeneration(starting.files.get(key), bytes, `${context}: reset fixture ${key}`);
  }

  const destination = control.journal[selection.writeIndex].destination;
  const directory = dirname(destination);
  const realPermissions = process.platform !== "win32" && process.getuid?.() !== 0;
  const originalMode = realPermissions ? statSync(directory).mode & 0o7777 : undefined;
  const timeout = Symbol("timeout");
  let timer;
  try {
    const running = launchInstrumented(paths, { ...selection, fixtureRoot: control.root });
    let outcome;
    try {
      outcome = await Promise.race([
        running.closed,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(timeout), KILL_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (outcome === timeout) {
      await killTree(running);
      assert.fail(`${context}: read-only attempt timed out`);
    }
    assert.equal(
      outcome.code,
      1,
      `${context}: read-only CLI exit: ${running.stderr()}\n${running.stdout()}`,
    );
    assert.equal(outcome.signal, null, `${context}: read-only CLI exited without a signal`);

    const failpoints = running.messages.filter((message) => message?.kind === "boundary");
    assert.equal(failpoints.length, 1, `${context}: exactly one failpoint fired`);
    const [selectedEvent] = failpoints;
    assert.equal(selectedEvent.writeIndex, selection.writeIndex, `${context}: exact write fired`);
    assert.equal(selectedEvent.boundary, "open", `${context}: exact boundary fired`);
    assert.equal(selectedEvent.seed, selection.seed, `${context}: exact seed fired`);
    assert.equal(selectedEvent.verb, selection.verb, `${context}: exact verb fired`);
    assert.equal(
      selectedEvent.readOnly,
      realPermissions ? "permissions" : "injected",
      `${context}: expected directory permissions or the injected EACCES fault`,
    );
    assert.equal(
      typeof selectedEvent.tempPath,
      "string",
      `${context}: failpoint names the temp path`,
    );
    assert.equal(
      dirname(selectedEvent.tempPath),
      directory,
      `${context}: failpoint selected the requested destination directory`,
    );
    const cachedModelWarning =
      control.spec.id === "opencode" && control.verb === "on"
        ? "OpenCode model map unreachable; using the last cached map.\n"
        : "";
    assert.equal(
      running.stderr().trim(),
      `${cachedModelWarning}Cannot write ${destination}: permission denied.`,
      `${context}: concise read-only diagnostic names the destination without a stack`,
    );
    assert.doesNotMatch(running.stderr(), /Unexpected error:|^\s+at\s/m, context);
  } finally {
    if (originalMode !== undefined) chmodSync(directory, originalMode);
  }

  const report = await localStatus(paths, context);
  const observed = inspectTree(control.root);
  assertAgentAgrees(control, report, observed, selection);
  assert.deepEqual(
    assertFileGenerations(control, selection, observed),
    [],
    `${context}: read-only failure left staging or lock artifacts`,
  );
  // Fresh children inherit only the ordinary fixture environment, never the injected child's preload.
  await ordinary(paths, control.spec, control.verb);
}

describe("seeded kills during agent on/off leave only complete file generations", () => {
  for (const spec of SPECS) {
    for (const verb of ["on", "off"]) {
      test(`${spec.id} ${verb} preserves exact file generations at eight seeded boundaries`, {
        timeout: 240_000,
      }, async () => {
        const control = await recordControl(caseRoot(`${spec.id}-${verb}`), spec, verb);
        for (let seed = 0; seed < DEFAULT_SEED_COUNT; seed++) {
          const selection = {
            seed,
            verb,
            writeIndex: seed % control.journal.length,
            boundary: BOUNDARIES[seed % BOUNDARIES.length],
            mode: "hold",
          };
          const { observed, selectedEvent } = await killAttempt(control, selection);
          assertFileGenerations(control, selection, observed, selectedEvent);
        }
      });
    }
  }
});

describe("every observed interruption has a complete-file and status oracle", () => {
  test("a chunked direct target replacement fails the seeded oracle while the unmodified control passes", {
    timeout: 240_000,
  }, async () => {
    const control = await recordControl(caseRoot("codex-direct-chunk"), CODEX_SPEC, "on");
    const accepted = {
      seed: 0,
      verb: "on",
      writeIndex: control.journal.length - 1,
      boundary: "after-rename",
      mode: "record",
    };
    assert.doesNotThrow(() =>
      assertFileGenerations(control, accepted, control.final, control.journal.at(-1)),
    );
    let rejected = 0;
    for (let seed = 0; seed < DEFAULT_SEED_COUNT; seed++) {
      const selection = {
        seed,
        verb: "on",
        writeIndex: seed % control.journal.length,
        boundary: "before-rename",
        mode: "direct-chunk",
      };
      const { observed, selectedEvent } = await killAttempt(control, selection);
      assert.equal(selectedEvent.mutated, true, "the child made the isolated direct write");
      assert.throws(
        () => assertFileGenerations(control, selection, observed, selectedEvent),
        (error) => {
          assert.equal(error.code, "ERR_ASSERTION");
          assert.match(error.message, new RegExp(`seed=${seed} verb=on`));
          assert.match(error.message, /writeIndex=\d+ boundary=before-rename/);
          rejected++;
          return true;
        },
        "a one-byte non-atomic target generation must fail the byte oracle",
      );
    }
    assert.ok(rejected >= 1, "at least one of the unchanged eight seeds rejected direct chunking");
  });
});

test("ENOSPC during temporary-file writes preserves the old target and removes staging files", {
  timeout: 480_000,
}, async () => {
  for (const spec of [CODEX_SPEC, OPENCODE_SPEC, CLAUDE_SPEC, PI_SPEC, OMP_SPEC, COPILOT_SPEC]) {
    for (const verb of ["on", "off"]) {
      const control = await recordControl(caseRoot(`${spec.id}-enospc-${verb}`), spec, verb);
      for (const entry of control.journal) {
        await enospcAttempt(control, {
          seed: 0,
          verb,
          writeIndex: entry.writeIndex,
          boundary: "write",
          mode: "enospc",
        });
      }
    }
  }
});

test("read-only agent and config directories fail without changing other files", {
  timeout: 480_000,
}, async () => {
  for (const spec of [CODEX_SPEC, OPENCODE_SPEC]) {
    for (const verb of ["on", "off"]) {
      const control = await recordControl(caseRoot(`${spec.id}-read-only-${verb}`), spec, verb);
      for (const entry of control.journal) {
        await readOnlyAttempt(control, {
          seed: 0,
          verb,
          writeIndex: entry.writeIndex,
          boundary: "open",
          mode: "read-only",
        });
      }
    }
  }
});

test("codex rejects an unknown option without changing the fixture", {
  timeout: KILL_TIMEOUT_MS,
}, async () => {
  const root = caseRoot("codex-invalid-option");
  const paths = await resetFixture(root, CODEX_SPEC, "on");
  const starting = inspectTree(root);
  const result = await runCli([...commandFor(CODEX_SPEC, "on"), "--bogus"], {
    env: environment(paths),
    timeoutMs: KILL_TIMEOUT_MS,
  });
  assert.notEqual(result.code, 0, result.stdout);
  assert.match(result.stderr, /Unknown option ['"]?--bogus/);
  assert.doesNotMatch(result.stderr, /Unexpected error:|^\s+at\s/m);
  assert.deepEqual(inspectTree(root), starting);
});
