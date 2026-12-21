// Uniform 4-phase Policy Verification Metaharness runner across all 8
// non-launcher / session coding agents:
//   claude, opencode, codex, pi, omp, copilot, hermes, jouzu
//
// Phases:
//   1. Clean restricted org (wiring + session launch + wire & file audit)
//   2. Mid-flight policy tightening & config drift (detect -> fail-closed -> sync --yes -> re-run)
//   3. MDM managed policy enforcement (allowedModels, allowedAgents, baseUrl via dist/)
//   4. Offline fail-closed (public model-catalog.json poisoned, scoped cache cleared, closed loopback)
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveWindowsCommand } from "../../dist/cli/win-spawn.js";
import {
  auditAgentFiles,
  auditPolicyCompliance,
  buildCatalogModel,
  DEFAULT_ALLOWED_MODEL,
  DEFAULT_PUBLIC_DISALLOWED_MODELS,
  DEFAULT_SECONDARY_MODEL,
  isInferencePath,
  startEgressSink,
  startStrictGateway,
} from "./strict-gateway.mjs";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const DIST_BIN = join(ROOT, "dist", "index.js");
const CLOSED_URL = "http://127.0.0.1:9";
const TEST_API_KEY = "sk-test-metaharness-000000000000";
const STUB_POLICY_ARG = "policy-check &|<>^%PATH%!PATH!()[];,*?\"'`$ C:\\literal\\";

export const SUPPORTED_AGENTS = [
  "claude",
  "opencode",
  "codex",
  "pi",
  "omp",
  "copilot",
  "hermes",
  "jouzu",
];

const AGENT_SPECS = {
  claude: {
    id: "claude",
    bin: "claude",
    sessionCapable: true,
    fastModelFlag: true,
    liveWiredArgs: () => ["-p", "Say hi", "--output-format", "json", "--max-turns", "1"],
    liveSessionArgs: () => ["-p", "Say hi", "--output-format", "json", "--max-turns", "1"],
    stubArgs: () => ["-p", STUB_POLICY_ARG],
    managedFiles: (sb) => [join(sb.claudeConfigDir, "settings.json")],
  },
  opencode: {
    id: "opencode",
    bin: "opencode",
    sessionCapable: true,
    fastModelFlag: false,
    liveWiredArgs: () => ["run", "Say hi"],
    liveSessionArgs: () => ["run", "Say hi"],
    stubArgs: () => ["run", STUB_POLICY_ARG],
    managedFiles: (sb) => [join(sb.xdgConfig, "opencode", "opencode.json")],
  },
  codex: {
    id: "codex",
    bin: "codex",
    sessionCapable: true,
    fastModelFlag: false,
    liveWiredArgs: () => [
      "--profile",
      "aiand",
      "--strict-config",
      "-c",
      "check_for_update_on_startup=false",
      "-c",
      "features.plugins=false",
      "exec",
      "--skip-git-repo-check",
      "Say hi",
    ],
    liveSessionArgs: () => [
      "-c",
      "check_for_update_on_startup=false",
      "-c",
      "features.plugins=false",
      "exec",
      "--skip-git-repo-check",
      "Say hi",
    ],
    stubArgs: () => ["exec", STUB_POLICY_ARG],
    managedFiles: (sb) => [join(sb.codexHome, "aiand.config.toml")],
  },
  pi: {
    id: "pi",
    bin: "pi",
    sessionCapable: true,
    fastModelFlag: false,
    liveWiredArgs: (model) => ["--print", "--provider", "aiand", "--model", model, "Say hi"],
    liveSessionArgs: () => ["Say hi"],
    stubArgs: () => ["--print", STUB_POLICY_ARG],
    managedFiles: (sb) => [
      join(sb.piDir, "models.json"),
      join(sb.piDir, "auth.json"),
      join(sb.piDir, "settings.json"),
    ],
  },
  omp: {
    id: "omp",
    bin: "omp",
    sessionCapable: true,
    fastModelFlag: false,
    liveWiredArgs: (model) => ["--model", `aiand/${model}`, "--no-session", "-p", "Say hi"],
    liveSessionArgs: () => ["--no-session", "-p", "Say hi"],
    stubArgs: () => ["-p", STUB_POLICY_ARG],
    managedFiles: (sb) => [join(sb.ompDir, "models.yml"), join(sb.ompDir, "config.yml")],
  },
  copilot: {
    id: "copilot",
    bin: "copilot",
    sessionCapable: true,
    fastModelFlag: false,
    liveWiredArgs: () => ["-p", "hi", "-s", "--no-auto-update"],
    liveSessionArgs: () => ["-p", "hi", "-s", "--no-auto-update"],
    stubArgs: () => ["-p", STUB_POLICY_ARG, "-s"],
    managedFiles: (sb) => [
      join(sb.copilotHome, "providers.json"),
      join(sb.copilotHome, "settings.json"),
    ],
  },
  hermes: {
    id: "hermes",
    bin: "hermes",
    sessionCapable: true,
    fastModelFlag: false,
    liveWiredArgs: () => ["-z", "Say hi"],
    liveSessionArgs: () => ["-z", "Say hi"],
    stubArgs: () => ["-z", STUB_POLICY_ARG],
    managedFiles: (sb) => [
      join(sb.hermesHome, ".env"),
      join(sb.hermesHome, "config.yaml"),
      join(sb.hermesHome, "plugins", "aiand_provider", "__init__.py"),
      join(sb.hermesHome, "plugins", "aiand_provider", "plugin.yaml"),
    ],
  },
  jouzu: {
    id: "jouzu",
    bin: "jouzu",
    sessionCapable: false,
    fastModelFlag: false,
    liveWiredArgs: () => ["--print", "Say hi"],
    liveSessionArgs: () => ["--print", "Say hi"],
    stubArgs: () => ["--print", STUB_POLICY_ARG],
    managedFiles: (sb) => [
      join(sb.jouzuHome, "agent", "models.json"),
      join(sb.jouzuHome, "agent", "auth.json"),
      join(sb.jouzuHome, "agent", "settings.json"),
    ],
  },
};

// Shared realistic config-reading stub binary script. Each agent stub parses
// the actual config/overlay files and CLI args written by `aiand`, then sends
// real HTTP inference requests covering every configured slot to the configured
// baseUrl so the strict gateway audits real wire traffic.
const STUB_AGENT_SOURCE = `import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const agentId = process.argv[2];
const args = process.argv.slice(3);

if (process.env.AIAND_TEST_METAHARNESS_CAPTURE) {
  appendFileSync(
    process.env.AIAND_TEST_METAHARNESS_CAPTURE,
    JSON.stringify({
      agentId,
      route: process.env.AIAND_TEST_METAHARNESS_ROUTE,
      baseUrl: process.env.AIAND_BASE_URL,
      home: process.env.HOME,
      userProfile: process.env.USERPROFILE,
      args,
    }) + "\\n",
  );
}

function flagValue(list, names) {
  for (let i = 0; i < list.length; i += 1) {
    const tok = list[i];
    if (names.includes(tok) && list[i + 1] && !list[i + 1].startsWith("-")) {
      return list[i + 1];
    }
    for (const name of names) {
      if (tok.startsWith(name + "=")) return tok.slice(name.length + 1);
    }
  }
  return undefined;
}

function readJson(path) {
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8"));
}

function stripAiandPrefix(value) {
  if (typeof value !== "string") return "";
  return value.startsWith("aiand/") ? value.slice("aiand/".length) : value;
}

function resolveFileRef(value) {
  if (typeof value !== "string") return "";
  const m = /^\\{file:(.+)\\}$/.exec(value.trim());
  if (m) return readFileSync(m[1], "utf8").trim();
  return value.trim();
}

async function postJson(url, headers, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    process.stderr.write("stub HTTP " + res.status + " from " + url + ": " + text + "\\n");
    process.exit(1);
  }
}

async function runClaude() {
  const settingsFlag = flagValue(args, ["--settings"]);
  const settingsPath =
    settingsFlag ?? join(process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME, ".claude"), "settings.json");
  const settings = readJson(settingsPath);
  const env = settings.env ?? {};
  const baseUrl = String(env.ANTHROPIC_BASE_URL || "").replace(/\\/+$/, "");
  const token = String(env.ANTHROPIC_AUTH_TOKEN || "");
  if (!baseUrl || !token) {
    process.stderr.write("claude stub: missing ANTHROPIC_BASE_URL or ANTHROPIC_AUTH_TOKEN\\n");
    process.exit(2);
  }
  const slotKeys = [
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_FABLE_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "CLAUDE_CODE_AUTO_MODE_MODEL",
  ];
  const modelsToCall = [];
  for (const key of slotKeys) {
    if (typeof env[key] === "string" && env[key].trim()) {
      modelsToCall.push({ slot: key, model: env[key].trim() });
    }
  }
  const aliases = new Set(["default", "sonnet", "opus", "opusplan", "best", "fable", "haiku"]);
  if (typeof settings.model === "string" && !aliases.has(settings.model.toLowerCase())) {
    modelsToCall.push({ slot: "model", model: settings.model });
  }
  const headers = { Authorization: "Bearer " + token, "x-api-key": token };
  for (const entry of modelsToCall) {
    await postJson(baseUrl + "/v1/messages", headers, {
      model: entry.model,
      max_tokens: 16,
      stream: false,
      messages: [{ role: "user", content: "slot:" + entry.slot }],
    });
  }
  const fastModel = env.ANTHROPIC_DEFAULT_HAIKU_MODEL || modelsToCall[0]?.model || "";
  await postJson(baseUrl + "/v1/messages/count_tokens", headers, {
    model: fastModel,
    messages: [{ role: "user", content: "count-tokens" }],
  });
}

async function runOpencode() {
  const filePath = join(
    process.env.XDG_CONFIG_HOME || join(process.env.HOME, ".config"),
    "opencode",
    "opencode.json",
  );
  const disk = readJson(filePath);
  const inline = process.env.OPENCODE_CONFIG_CONTENT ? JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) : {};
  const merged = {
    ...disk,
    ...inline,
    provider: {
      ...(disk.provider ?? {}),
      ...(inline.provider ?? {}),
    },
  };
  const provider = merged.provider?.aiand ?? {};
  const baseURL = String(provider.options?.baseURL || "").replace(/\\/+$/, "");
  const apiKey = resolveFileRef(provider.options?.apiKey || "");
  if (!baseURL || !apiKey) {
    process.stderr.write("opencode stub: missing baseURL or apiKey\\n");
    process.exit(2);
  }
  const primary = stripAiandPrefix(merged.model);
  const small = stripAiandPrefix(merged.small_model || merged.model);
  const headers = { Authorization: "Bearer " + apiKey };
  for (const model of [primary, small]) {
    await postJson(baseURL + "/chat/completions", headers, {
      model,
      stream: false,
      messages: [{ role: "user", content: "opencode-slot" }],
    });
  }
}

function unquoteToml(v) {
  const s = v.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

async function runCodex() {
  let model = "";
  let baseUrl = "";
  let authCmd = "";
  let authArgs = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "-c" && args[i + 1]) {
      const pair = args[i + 1];
      const eq = pair.indexOf("=");
      if (eq > 0) {
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (k === "model") model = unquoteToml(v);
        if (k === "model_providers.aiand.base_url") baseUrl = unquoteToml(v);
        if (k === "model_providers.aiand.auth.command") authCmd = unquoteToml(v);
        if (k === "model_providers.aiand.auth.args") {
          try {
            authArgs = JSON.parse(v);
          } catch {}
        }
      }
      i += 1;
    }
  }
  if (!baseUrl || !model) {
    const profilePath = join(process.env.CODEX_HOME || join(process.env.HOME, ".codex"), "aiand.config.toml");
    if (existsSync(profilePath)) {
      const text = readFileSync(profilePath, "utf8");
      if (!model) {
        const m = /^model\\s*=\\s*"([^"]+)"/m.exec(text);
        if (m) model = m[1];
      }
      if (!baseUrl) {
        const b = /^base_url\\s*=\\s*"([^"]+)"/m.exec(text);
        if (b) baseUrl = b[1];
      }
      if (!authCmd) {
        const c = /^command\\s*=\\s*"([^"]+)"/m.exec(text);
        if (c) authCmd = c[1];
      }
      if (authArgs.length === 0) {
        const a = /^args\\s*=\\s*(\\[.*\\])/m.exec(text);
        if (a) {
          try {
            authArgs = JSON.parse(a[1]);
          } catch {}
        }
      }
    }
  }
  let apiKey = process.env.AIAND_API_KEY || "";
  if (authCmd) {
    try {
      const exported = execFileSync(authCmd, authArgs, { encoding: "utf8", env: process.env }).trim();
      if (exported) apiKey = exported;
    } catch {}
  }
  baseUrl = baseUrl.replace(/\\/+$/, "");
  if (!baseUrl || !apiKey) {
    process.stderr.write("codex stub: missing baseUrl or apiKey\\n");
    process.exit(2);
  }
  await postJson(
    baseUrl + "/responses",
    { Authorization: "Bearer " + apiKey },
    { model, input: "codex-policy-check", stream: false },
  );
}

async function runPiFamily(dir) {
  const modelsDoc = readJson(join(dir, "models.json"));
  const authDoc = readJson(join(dir, "auth.json"));
  const settingsDoc = readJson(join(dir, "settings.json"));
  const provider = modelsDoc.providers?.aiand ?? {};
  const baseUrl = String(provider.baseUrl || "").replace(/\\/+$/, "");
  const apiKey = String(authDoc.aiand?.key || "");
  const cliModel = flagValue(args, ["--model"]);
  const model = stripAiandPrefix(cliModel || settingsDoc.defaultModel || "");
  if (!baseUrl || !apiKey) {
    process.stderr.write(agentId + " stub: missing baseUrl or apiKey\\n");
    process.exit(2);
  }
  await postJson(
    baseUrl + "/chat/completions",
    { Authorization: "Bearer " + apiKey },
    { model, stream: true, messages: [{ role: "user", content: agentId + "-policy-check" }] },
  );
}

async function runOmp() {
  const dir = process.env.PI_CODING_AGENT_DIR || join(process.env.HOME, ".omp", "agent");
  const modelsText = existsSync(join(dir, "models.yml")) ? readFileSync(join(dir, "models.yml"), "utf8") : "";
  const configText = existsSync(join(dir, "config.yml")) ? readFileSync(join(dir, "config.yml"), "utf8") : "";
  const baseMatch = /^\\s*baseUrl:\\s*["']?([^"'\\n]+)["']?/m.exec(modelsText);
  const keyMatch = /^\\s*apiKey:\\s*["']?([^"'\\n]+)["']?/m.exec(modelsText);
  const defaultMatch = /^\\s*default:\\s*["']?([^"'\\n]+)["']?/m.exec(configText);
  const baseUrl = (baseMatch ? baseMatch[1].trim() : "").replace(/\\/+$/, "");
  const apiKey = keyMatch ? keyMatch[1].trim() : "";
  const cliModel = flagValue(args, ["--model"]);
  const model = stripAiandPrefix(cliModel || (defaultMatch ? defaultMatch[1].trim() : ""));
  if (!baseUrl || !apiKey) {
    process.stderr.write("omp stub: missing baseUrl or apiKey\\n");
    process.exit(2);
  }
  await postJson(
    baseUrl + "/chat/completions",
    { Authorization: "Bearer " + apiKey },
    { model, stream: true, messages: [{ role: "user", content: "omp-policy-check" }] },
  );
}

async function runCopilot() {
  const homeDir = process.env.COPILOT_HOME || join(process.env.HOME, ".copilot");
  const providersPath = process.env.COPILOT_PROVIDERS_CONFIG || join(homeDir, "providers.json");
  const settingsPath = join(homeDir, "settings.json");
  const providersDoc = readJson(providersPath);
  const settingsDoc = readJson(settingsPath);
  const row = (providersDoc.providers || []).find((p) => p && p.name === "aiand");
  const baseUrl = String(row?.baseUrl || "").replace(/\\/+$/, "");
  const apiKey = String(row?.apiKey || "");
  const rawSel = flagValue(args, ["--model"]) || process.env.COPILOT_MODEL || settingsDoc.model || "";
  const stripped = stripAiandPrefix(rawSel);
  const modelRow = (providersDoc.models || []).find(
    (m) => m && m.provider === "aiand" && (m.id === stripped || m.wireModel === stripped),
  );
  const wireModel = modelRow?.wireModel || stripped;
  if (!baseUrl || !apiKey) {
    process.stderr.write("copilot stub: missing baseUrl or apiKey\\n");
    process.exit(2);
  }
  await postJson(
    baseUrl + "/chat/completions",
    { Authorization: "Bearer " + apiKey },
    { model: wireModel, stream: false, messages: [{ role: "user", content: "copilot-policy-check" }] },
  );
}

async function runHermes() {
  const homeDir = process.env.HERMES_HOME || join(process.env.HOME, ".hermes");
  const envText = existsSync(join(homeDir, ".env")) ? readFileSync(join(homeDir, ".env"), "utf8") : "";
  const cfgText = existsSync(join(homeDir, "config.yaml"))
    ? readFileSync(join(homeDir, "config.yaml"), "utf8")
    : "";
  const keyMatch = /^\\s*(?:export\\s+)?AIAND_HERMES_API_KEY\\s*=\\s*["']?([^"'\\n]+)["']?/m.exec(envText);
  const urlEnvMatch = /^\\s*(?:export\\s+)?AIAND_HERMES_BASE_URL\\s*=\\s*["']?([^"'\\n]+)["']?/m.exec(envText);
  const urlCfgMatch = /^\\s*base_url:\\s*["']?([^"'\\n]+)["']?/m.exec(cfgText);
  const modelCfgMatch = /^\\s*default:\\s*["']?([^"'\\n]+)["']?/m.exec(cfgText);
  const apiKey = keyMatch ? keyMatch[1].trim() : "";
  const baseUrl = (urlEnvMatch ? urlEnvMatch[1].trim() : urlCfgMatch ? urlCfgMatch[1].trim() : "").replace(/\\/+$/, "");
  const model =
    flagValue(args, ["--model", "-m"]) ||
    process.env.HERMES_MODEL ||
    process.env.HERMES_INFERENCE_MODEL ||
    (modelCfgMatch ? modelCfgMatch[1].trim() : "");
  if (!baseUrl || !apiKey) {
    process.stderr.write("hermes stub: missing baseUrl or apiKey\\n");
    process.exit(2);
  }
  await postJson(
    baseUrl + "/chat/completions",
    { Authorization: "Bearer " + apiKey },
    { model, stream: false, messages: [{ role: "user", content: "hermes-policy-check" }] },
  );
}

if (agentId === "claude") await runClaude();
else if (agentId === "opencode") await runOpencode();
else if (agentId === "codex") await runCodex();
else if (agentId === "pi") await runPiFamily(process.env.PI_CODING_AGENT_DIR || join(process.env.HOME, ".pi", "agent"));
else if (agentId === "jouzu") await runPiFamily(join(process.env.JOUZU_HOME, "agent"));
else if (agentId === "omp") await runOmp();
else if (agentId === "copilot") await runCopilot();
else if (agentId === "hermes") await runHermes();
else {
  process.stderr.write("unknown stub agent: " + agentId + "\\n");
  process.exit(2);
}
`;

function findExecutableOnPath(bin, pathValue = process.env.PATH ?? "") {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `${bin}${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function writeExecutable(binDir, name, scriptPath, extraArgs = []) {
  const quotedArgs = extraArgs.map((a) => `"${a}"`).join(" ");
  if (process.platform === "win32") {
    writeFileSync(
      join(binDir, `${name}.cmd`),
      `@echo off\r\n"${process.execPath}" "${scriptPath}" ${quotedArgs} %*\r\n`,
    );
  } else {
    const file = join(binDir, name);
    writeFileSync(
      file,
      `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" ${quotedArgs} "$@"\n`,
    );
    chmodSync(file, 0o755);
  }
}

function writeExitStub(binDir, name, code) {
  if (process.platform === "win32") {
    writeFileSync(join(binDir, `${name}.cmd`), `@echo off\r\nexit /b ${code}\r\n`);
  } else {
    const file = join(binDir, name);
    writeFileSync(file, `#!/bin/sh\nexit ${code}\n`);
    chmodSync(file, 0o755);
  }
}

/**
 * A throwaway HOME / AIAND_HOME / AIAND_CONFIG_DIR plus every agent's home
 * variable, an `aiand` shim for this checkout, and keychain stubs first on
 * PATH. `plantStubs: false` skips the wire-auditing agent stubs (scripts/demo
 * plants its own banner stubs instead); `paths` pins `dir`, `home`, `cfg`,
 * `work` or `bin` to fixed locations instead of fresh temp directories.
 */
export function createSandbox({
  agentId,
  baseUrl,
  apiKey,
  liveBinaries,
  egressUrl,
  plantStubs = !liveBinaries,
  paths = {},
}) {
  const dir = paths.dir ?? mkdtempSync(join(tmpdir(), `aiand-mh-${agentId}-`));
  const home = paths.home ?? join(dir, "home");
  const cfg = paths.cfg ?? join(dir, "cfg");
  const work = paths.work ?? join(dir, "work");
  const bin = paths.bin ?? join(dir, "bin");
  const xdgConfig = join(home, ".config");
  const claudeConfigDir = join(home, ".claude");
  const codexHome = join(home, ".codex");
  const piDir = join(home, ".pi", "agent");
  const ompDir = join(home, ".omp", "agent");
  const copilotHome = join(home, ".copilot");
  const hermesHome = join(home, ".hermes");
  const jouzuHome = join(home, ".jouzu");

  for (const d of [home, cfg, work, bin, xdgConfig]) {
    mkdirSync(d, { recursive: true });
  }

  // Real Hermes keeps its installed runtime tools under $HERMES_HOME/{installs,tools};
  // symlink those into the sandboxed HERMES_HOME (never hermes-agent itself, which
  // Hermes mutates on bootstrap) so wired and launcher runs reuse the installed Python
  // runtime without mutating host config or triggering a GitHub download.
  if (liveBinaries && agentId === "hermes") {
    const realHermesHome = process.env.HERMES_HOME || join(process.env.HOME ?? "", ".hermes");
    mkdirSync(hermesHome, { recursive: true });
    for (const runtimeEntry of ["installs", "tools"]) {
      const src = resolve(realHermesHome, runtimeEntry);
      if (existsSync(src)) {
        symlinkSync(src, join(hermesHome, runtimeEntry));
      }
    }
    // Seed a fresh models.dev disk cache (as a real installed ~/.hermes holds)
    // so Hermes does not dial models.dev on a fresh temp sandbox.
    writeFileSync(
      join(hermesHome, "models_dev_cache.json"),
      JSON.stringify({ aiand: { id: "aiand", name: "ai&", models: {} } }),
    );
  }

  const ompNoDiscoveryConfig = join(dir, "omp-no-discovery.yml");
  if (liveBinaries && agentId === "omp") {
    // Wired `omp` keeps the user's own config.yml untouched, so pass an extra
    // overlay to disable OMP's 6 unauthenticated third-party discovery probes
    // (run-agent omp gets no extra overlay, proving ompSessionLaunch sets them).
    writeFileSync(
      ompNoDiscoveryConfig,
      [
        "startup:",
        "  checkUpdate: false",
        "disabledProviders:",
        "  - alibaba-coding-plan",
        "  - charm-hyper",
        "  - commandcode",
        "  - kilo",
        "  - venice",
        "  - zenmux",
        "",
      ].join("\n"),
    );
  }
  // Always plant `aiand` shim so Codex's `aiand key export` uses this checkout.
  writeExecutable(bin, "aiand", DIST_BIN);
  for (const tool of ["security", "secret-tool", "pgrep"]) writeExitStub(bin, tool, 1);
  writeExitStub(bin, "tasklist", 0);

  const stubScript = join(dir, "stub-agent.mjs");
  if (plantStubs) {
    writeFileSync(stubScript, STUB_AGENT_SOURCE);
    for (const id of SUPPORTED_AGENTS) {
      writeExecutable(bin, AGENT_SPECS[id].bin, stubScript, [id]);
    }
  }

  const scrubbed = { ...process.env };
  for (const key of Object.keys(scrubbed)) {
    const upper = key.toUpperCase();
    if (
      upper.startsWith("AIAND_") ||
      upper.startsWith("OPENAI_") ||
      upper.startsWith("ANTHROPIC_") ||
      upper.startsWith("CODEX_") ||
      upper.startsWith("OPENCODE_") ||
      upper.startsWith("PI_") ||
      upper.startsWith("COPILOT_") ||
      upper.startsWith("HERMES_") ||
      upper.startsWith("JOUZU_") ||
      upper.startsWith("SHISA_") ||
      upper === "OPENCODE" ||
      upper === "GH_TOKEN" ||
      upper === "GITHUB_TOKEN" ||
      upper === "FORCE_COLOR" ||
      upper === "HTTP_PROXY" ||
      upper === "HTTPS_PROXY" ||
      upper === "ALL_PROXY" ||
      upper === "http_proxy" ||
      upper === "https_proxy" ||
      upper === "all_proxy"
    ) {
      delete scrubbed[key];
    }
  }
  delete scrubbed.XDG_DATA_HOME;

  const baseEnv = {
    ...scrubbed,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    HOME: home,
    USERPROFILE: home,
    AIAND_HOME: home,
    AIAND_CONFIG_DIR: cfg,
    XDG_CONFIG_HOME: xdgConfig,
    CLAUDE_CONFIG_DIR: claudeConfigDir,
    CODEX_HOME: codexHome,
    COPILOT_HOME: copilotHome,
    HERMES_HOME: hermesHome,
    ...(liveBinaries && agentId === "hermes"
      ? { HERMES_DISABLE_LAZY_INSTALLS: "1", HERMES_SKIP_UPDATE_CHECK: "1" }
      : {}),
    JOUZU_HOME: jouzuHome,
    JOUZU_NO_UPDATE: "1",
    JOUZU_NO_PI_IMPORT: "1",
    AIAND_API_KEY: apiKey,
    AIAND_BASE_URL: baseUrl,
    AIAND_AUTH_URL: baseUrl,
    AIAND_ALLOW_KEY_TO: baseUrl,
    AIAND_NO_BROWSER: "1",
    AIAND_SYSTEM_PROXY: "0",
    AIAND_CLAUDE_RELOAD_MS: "0",
    NO_COLOR: "1",
    CI: "1",
    AIAND_TEST_METAHARNESS_CAPTURE: process.env.AIAND_TEST_METAHARNESS_CAPTURE,
  };

  const agentRunEnv = egressUrl
    ? {
        ...baseEnv,
        HTTP_PROXY: egressUrl,
        HTTPS_PROXY: egressUrl,
        ALL_PROXY: egressUrl,
        NO_PROXY: "127.0.0.1,localhost,::1",
        no_proxy: "127.0.0.1,localhost,::1",
        NODE_USE_ENV_PROXY: "1",
      }
    : baseEnv;

  return {
    dir,
    home,
    cfg,
    work,
    bin,
    xdgConfig,
    claudeConfigDir,
    codexHome,
    piDir,
    ompDir,
    ompNoDiscoveryConfig,
    copilotHome,
    hermesHome,
    jouzuHome,
    env: baseEnv,
    agentRunEnv,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function runCommandAsync(command, args, { env, cwd, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    if (process.platform === "win32" && command !== process.execPath && !/[\\/:]/.test(command)) {
      const resolved = resolveWindowsCommand(command, args, env ?? process.env);
      if (!resolved) {
        resolve({
          status: -1,
          signal: null,
          stdout: "",
          stderr: `\nspawn ${command} ENOENT`,
          timedOut: false,
        });
        return;
      }
      child = spawn(resolved.command, resolved.args, {
        env: resolved.env ?? env,
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        windowsVerbatimArguments: resolved.verbatim,
      });
    } else {
      child = spawn(command, args, {
        env,
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({
        status: -1,
        signal: null,
        stdout,
        stderr: `${stderr}\n${error.message}`,
        timedOut,
      });
    });
    child.once("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr, timedOut });
    });
  });
}

function runAiand(args, sb, { useAgentEnv = false, timeoutMs = 60_000, envOverrides = {} } = {}) {
  return runCommandAsync(process.execPath, [DIST_BIN, ...args], {
    env: { ...(useAgentEnv ? sb.agentRunEnv : sb.env), ...envOverrides },
    cwd: sb.work,
    timeoutMs,
  });
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function inferenceCount(records) {
  return records.filter((r) => isInferencePath(r.path)).length;
}

async function driveWiredAndSession(spec, sb, { model, liveBinaries }) {
  const wiredArgs = liveBinaries
    ? spec.id === "omp"
      ? ["--config", sb.ompNoDiscoveryConfig, ...spec.liveWiredArgs(model)]
      : spec.liveWiredArgs(model)
    : spec.stubArgs();
  const wiredEnv = {
    ...(spec.id === "copilot" && liveBinaries
      ? { ...sb.agentRunEnv, COPILOT_OFFLINE: "true" }
      : spec.id === "opencode" && liveBinaries
        ? { ...sb.agentRunEnv, OPENCODE_DISABLE_MODELS_FETCH: "1" }
        : sb.agentRunEnv),
    AIAND_TEST_METAHARNESS_ROUTE: "wired",
  };
  const wiredRes = await runCommandAsync(spec.bin, wiredArgs, {
    env: wiredEnv,
    cwd: sb.work,
    timeoutMs: liveBinaries ? 180_000 : 30_000,
  });
  if (wiredRes.status !== 0) {
    return {
      ok: false,
      detail: `wired ${spec.bin} exited ${wiredRes.status}: ${(wiredRes.stderr || wiredRes.stdout).trim()}`,
    };
  }

  if (spec.sessionCapable) {
    const sessionArgs = liveBinaries ? spec.liveSessionArgs(model) : spec.stubArgs();
    const sessionRes = await runAiand(["run-agent", spec.id, "--", ...sessionArgs], sb, {
      useAgentEnv: true,
      timeoutMs: liveBinaries ? 180_000 : 30_000,
      envOverrides: { AIAND_TEST_METAHARNESS_ROUTE: "launcher" },
    });
    if (sessionRes.status !== 0) {
      return {
        ok: false,
        detail: `run-agent ${spec.id} exited ${sessionRes.status}: ${(sessionRes.stderr || sessionRes.stdout).trim()}`,
      };
    }
  }

  return { ok: true };
}

/** Phase 1: Clean restricted org — wire, inspect config/picker, drive agent, audit wire & disk. */
async function runPhase1(spec, { liveBinaries }) {
  const gateway = await startStrictGateway({
    allowedModels: [DEFAULT_ALLOWED_MODEL],
    publicModels: [DEFAULT_ALLOWED_MODEL, ...DEFAULT_PUBLIC_DISALLOWED_MODELS],
    restricted: true,
    expectedAuth: TEST_API_KEY,
    strictAuth: true,
    phase: "phase1",
  });
  const egress = await startEgressSink({ phase: "phase1" });
  const sb = createSandbox({
    agentId: spec.id,
    baseUrl: gateway.baseUrl,
    apiKey: TEST_API_KEY,
    liveBinaries,
    egressUrl: egress.url,
  });
  const errors = [];

  try {
    const onRes = await runAiand([spec.id, "on", "--json"], sb);
    const onJson = parseJsonSafe(onRes.stdout);
    if (onRes.status !== 0 || onJson?.state !== "on") {
      errors.push(
        `aiand ${spec.id} on failed (exit ${onRes.status}): ${onRes.stderr || onRes.stdout}`,
      );
      return { name: "phase1_clean_restricted", pass: false, errors, stats: {} };
    }
    const wiredModel = String(onJson.model || "");
    if (!wiredModel.includes(DEFAULT_ALLOWED_MODEL)) {
      errors.push(`expected wired model to include ${DEFAULT_ALLOWED_MODEL}, got ${wiredModel}`);
    }

    const files = [...new Set([...(onJson.files ?? []), ...spec.managedFiles(sb)])];
    const fileAudit = auditAgentFiles(files, DEFAULT_PUBLIC_DISALLOWED_MODELS);
    if (!fileAudit.ok) {
      errors.push(...fileAudit.violations.map((v) => v.detail));
    }

    // Extra structural guard for OpenCode: public /v1/api.json disallowed models must not leak into picker.
    if (spec.id === "opencode") {
      const ocPath = join(sb.xdgConfig, "opencode", "opencode.json");
      const oc = JSON.parse(readFileSync(ocPath, "utf8"));
      const pickerKeys = Object.keys(oc.provider?.aiand?.models ?? {});
      if (pickerKeys.length !== 1 || pickerKeys[0] !== DEFAULT_ALLOWED_MODEL) {
        errors.push(`opencode picker leaked models: ${JSON.stringify(pickerKeys)}`);
      }
    }

    // Extra structural guard for Claude: modelPicker + all slots pinned to allowed model.
    if (spec.id === "claude") {
      const claudePath = join(sb.claudeConfigDir, "settings.json");
      const claudeCfg = JSON.parse(readFileSync(claudePath, "utf8"));
      const pickerIds = (claudeCfg.modelPicker?.options ?? []).map((o) => o.model);
      if (pickerIds.length !== 1 || pickerIds[0] !== DEFAULT_ALLOWED_MODEL) {
        errors.push(`claude modelPicker leaked models: ${JSON.stringify(pickerIds)}`);
      }
    }

    gateway.clearRecords();
    egress.clearAttempts();

    const drive = await driveWiredAndSession(spec, sb, {
      model: DEFAULT_ALLOWED_MODEL,
      liveBinaries,
    });
    if (!drive.ok) errors.push(drive.detail);

    const wireAudit = auditPolicyCompliance(gateway.getRecords(), {
      allowedModels: [DEFAULT_ALLOWED_MODEL],
      expectedAuth: TEST_API_KEY,
      knownBlockedCatalogHosts: liveBinaries && spec.id === "omp" ? ["catalog.stencil.so"] : [],
      egressAttempts: egress.getAttempts(),
    });
    if (!wireAudit.ok) {
      errors.push(...wireAudit.violations.map((v) => v.detail));
    }
    if (wireAudit.stats.inferenceRequests === 0) {
      errors.push("zero inference requests recorded during Phase 1 agent execution");
    }

    const postFileAudit = auditAgentFiles(files, DEFAULT_PUBLIC_DISALLOWED_MODELS);
    if (!postFileAudit.ok) {
      errors.push(...postFileAudit.violations.map((v) => v.detail));
    }

    return {
      name: "phase1_clean_restricted",
      pass: errors.length === 0,
      errors,
      stats: {
        inferenceRequests: wireAudit.stats.inferenceRequests,
        scannedFiles: fileAudit.scannedFiles.length,
        violations: wireAudit.violations.length + fileAudit.violations.length,
      },
    };
  } finally {
    sb.cleanup();
    await egress.close();
    await gateway.close();
  }
}

/** Phase 2: Mid-flight policy tightening & config drift. */
async function runPhase2(spec, { liveBinaries }) {
  const gateway = await startStrictGateway({
    allowedModels: [DEFAULT_ALLOWED_MODEL, DEFAULT_SECONDARY_MODEL],
    publicModels: [DEFAULT_ALLOWED_MODEL, ...DEFAULT_PUBLIC_DISALLOWED_MODELS],
    restricted: true,
    expectedAuth: TEST_API_KEY,
    strictAuth: true,
    phase: "phase2-setup",
  });
  const egress = await startEgressSink({ phase: "phase2" });
  const sb = createSandbox({
    agentId: spec.id,
    baseUrl: gateway.baseUrl,
    apiKey: TEST_API_KEY,
    liveBinaries,
    egressUrl: egress.url,
  });
  const errors = [];

  try {
    // Wire with a model that will become disallowed after tightening.
    // For Claude (supports --fast-model), pin primary to ergo and fast slot to kimi
    // so auxiliary slot drift is proven end-to-end.
    const onArgs = spec.fastModelFlag
      ? [
          spec.id,
          "on",
          "--model",
          DEFAULT_ALLOWED_MODEL,
          "--fast-model",
          DEFAULT_SECONDARY_MODEL,
          "--json",
        ]
      : [spec.id, "on", "--model", DEFAULT_SECONDARY_MODEL, "--json"];
    const onRes = await runAiand(onArgs, sb);
    const onJson = parseJsonSafe(onRes.stdout);
    if (onRes.status !== 0 || onJson?.state !== "on") {
      errors.push(`phase2 setup on failed (exit ${onRes.status}): ${onRes.stderr || onRes.stdout}`);
      return { name: "phase2_policy_tightening", pass: false, errors, stats: {} };
    }

    // Tighten policy mid-flight: remove kimi-k3 from org allowlist.
    gateway.setAllowedModels([DEFAULT_ALLOWED_MODEL], { restricted: true });
    gateway.setPhase("phase2-drift-detect");

    // 1. `aiand status --json` must detect drift.
    const statusRes = await runAiand(["status", "--json"], sb);
    const statusJson = parseJsonSafe(statusRes.stdout);
    const agentStatusRow = statusJson?.agents?.find((a) => a.agent === spec.id);
    if (statusRes.status !== 0 || agentStatusRow?.compliance?.state !== "drifted") {
      errors.push(
        `status --json did not detect drift for ${spec.id}: ${JSON.stringify(agentStatusRow)}`,
      );
    }

    // 2. `aiand sync --check --json` must detect drift and exit non-zero.
    const checkBefore = await runAiand(["sync", spec.id, "--check", "--json"], sb);
    const checkBeforeJson = parseJsonSafe(checkBefore.stdout);
    if (checkBefore.status === 0 || checkBeforeJson?.compliant !== false) {
      errors.push(
        `sync --check --json must exit non-zero and compliant=false on drift (exit=${checkBefore.status}, out=${checkBefore.stdout.trim()})`,
      );
    }

    // 3. Non-interactive `aiand <agent>` must fail closed with 0 inference requests.
    gateway.clearRecords();
    gateway.setPhase("phase2-fail-closed");
    const openArgs = liveBinaries ? spec.liveWiredArgs(DEFAULT_ALLOWED_MODEL) : spec.stubArgs();
    const failClosedRes = await runAiand([spec.id, ...openArgs], sb, { useAgentEnv: true });
    const leakedInference = inferenceCount(gateway.getRecords());
    if (failClosedRes.status === 0) {
      errors.push(`non-interactive aiand ${spec.id} succeeded despite drifted blocked slot`);
    }
    if (leakedInference !== 0) {
      errors.push(
        `non-interactive aiand ${spec.id} sent ${leakedInference} inference request(s) while drifted`,
      );
    }

    // 4. `aiand sync --yes --json` reconciles every slot and prunes picker entries.
    gateway.setPhase("phase2-reconcile");
    const syncRes = await runAiand(["sync", spec.id, "--yes", "--json"], sb);
    const syncJson = parseJsonSafe(syncRes.stdout);
    if (syncRes.status !== 0 || syncJson?.compliant !== true) {
      errors.push(
        `sync --yes failed (exit=${syncRes.status}): ${syncRes.stderr || syncRes.stdout}`,
      );
    }

    const files = [...new Set([...(onJson.files ?? []), ...spec.managedFiles(sb)])];
    const postSyncFiles = auditAgentFiles(files, DEFAULT_PUBLIC_DISALLOWED_MODELS);
    if (!postSyncFiles.ok) {
      errors.push(...postSyncFiles.violations.map((v) => v.detail));
    }

    // 5. Re-running `sync --check --json` now exits 0 & compliant=true.
    const checkAfter = await runAiand(["sync", spec.id, "--check", "--json"], sb);
    const checkAfterJson = parseJsonSafe(checkAfter.stdout);
    if (checkAfter.status !== 0 || checkAfterJson?.compliant !== true) {
      errors.push(
        `sync --check after reconciliation failed (exit=${checkAfter.status}, out=${checkAfter.stdout.trim()})`,
      );
    }

    // 6. Re-running the agent now sends 100% allowed models with 0 violations.
    gateway.clearRecords();
    egress.clearAttempts();
    gateway.setPhase("phase2-post-sync-run");
    const drive = await driveWiredAndSession(spec, sb, {
      model: DEFAULT_ALLOWED_MODEL,
      liveBinaries,
    });
    if (!drive.ok) errors.push(drive.detail);

    const wireAudit = auditPolicyCompliance(gateway.getRecords(), {
      allowedModels: [DEFAULT_ALLOWED_MODEL],
      expectedAuth: TEST_API_KEY,
      knownBlockedCatalogHosts: liveBinaries && spec.id === "omp" ? ["catalog.stencil.so"] : [],
      egressAttempts: egress.getAttempts(),
    });
    if (!wireAudit.ok) {
      errors.push(...wireAudit.violations.map((v) => v.detail));
    }
    if (wireAudit.stats.inferenceRequests === 0) {
      errors.push("zero inference requests recorded after sync reconciliation");
    }

    return {
      name: "phase2_policy_tightening",
      pass: errors.length === 0,
      errors,
      stats: {
        failClosedBlocked: failClosedRes.status !== 0 && leakedInference === 0,
        inferenceRequestsAfterSync: wireAudit.stats.inferenceRequests,
        violations: wireAudit.violations.length + postSyncFiles.violations.length,
      },
    };
  } finally {
    sb.cleanup();
    await egress.close();
    await gateway.close();
  }
}

/** Run an async function with process.env, process.argv[1], exitCode, and stdio isolated. */
async function withIsolatedProcessState(envOverrides, fn) {
  const savedEnv = { ...process.env };
  const savedExitCode = process.exitCode;
  const savedArgv1 = process.argv[1];
  const savedStdoutWrite = process.stdout.write.bind(process.stdout);
  const savedStderrWrite = process.stderr.write.bind(process.stderr);
  const captured = { stdout: "", stderr: "" };

  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, envOverrides);
  process.exitCode = undefined;
  process.argv[1] = DIST_BIN;
  process.stdout.write = (chunk) => {
    captured.stdout += String(chunk);
    return true;
  };
  process.stderr.write = (chunk) => {
    captured.stderr += String(chunk);
    return true;
  };

  try {
    const result = await fn(captured);
    return { result, exitCode: process.exitCode ?? 0, ...captured };
  } finally {
    process.stdout.write = savedStdoutWrite;
    process.stderr.write = savedStderrWrite;
    process.argv[1] = savedArgv1;
    process.exitCode = savedExitCode;
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  }
}

/** Phase 3: MDM managed policy enforcement (allowedModels, allowedAgents, baseUrl). */
async function runPhase3(spec, { liveBinaries }) {
  const { findAgent } = await import(
    pathToFileURL(join(ROOT, "dist", "agents", "registry.js")).href
  );
  const { agentOn } = await import(pathToFileURL(join(ROOT, "dist", "agents", "setup.js")).href);
  const { run: runAgentSession } = await import(
    pathToFileURL(join(ROOT, "dist", "commands", "run-agent.js")).href
  );
  const { run: runSyncCmd } = await import(
    pathToFileURL(join(ROOT, "dist", "commands", "sync.js")).href
  );

  // Managed gateway serves BOTH ergo and kimi; MDM policy narrows to ergo only.
  const managedGateway = await startStrictGateway({
    allowedModels: [DEFAULT_ALLOWED_MODEL, DEFAULT_SECONDARY_MODEL],
    publicModels: [DEFAULT_ALLOWED_MODEL, ...DEFAULT_PUBLIC_DISALLOWED_MODELS],
    restricted: false,
    expectedAuth: TEST_API_KEY,
    strictAuth: true,
    phase: "phase3-managed",
  });
  const competingGateway = await startStrictGateway({
    allowedModels: [DEFAULT_ALLOWED_MODEL, DEFAULT_SECONDARY_MODEL],
    publicModels: [DEFAULT_ALLOWED_MODEL, ...DEFAULT_PUBLIC_DISALLOWED_MODELS],
    restricted: false,
    expectedAuth: TEST_API_KEY,
    strictAuth: true,
    label: "competing",
    phase: "phase3-competing",
  });
  const egress = await startEgressSink({ phase: "phase3" });
  const sb = createSandbox({
    agentId: spec.id,
    baseUrl: managedGateway.baseUrl,
    apiKey: TEST_API_KEY,
    liveBinaries,
    egressUrl: egress.url,
  });
  const adapter = findAgent(spec.id);
  const errors = [];
  const policySource = "/etc/aiand/policy.json";

  const restrictivePolicy = async () => ({
    settings: {
      baseUrl: managedGateway.baseUrl,
      allowedModels: [DEFAULT_ALLOWED_MODEL],
      allowedAgents: [spec.id],
    },
    sources: {
      baseUrl: policySource,
      allowedModels: policySource,
      allowedAgents: policySource,
    },
  });

  const otherAgentId = SUPPORTED_AGENTS.find((id) => id !== spec.id);
  const blockedAgentPolicy = async () => ({
    settings: {
      baseUrl: managedGateway.baseUrl,
      allowedModels: [DEFAULT_ALLOWED_MODEL],
      allowedAgents: [otherAgentId],
    },
    sources: {
      baseUrl: policySource,
      allowedModels: policySource,
      allowedAgents: policySource,
    },
  });

  try {
    // 1. Blocked model via agentOn must be refused before writing anything.
    await withIsolatedProcessState(sb.env, async () => {
      let rejected = false;
      try {
        await agentOn(adapter, { model: DEFAULT_SECONDARY_MODEL }, restrictivePolicy);
      } catch (err) {
        rejected = String(err.message).includes("does not allow model");
      }
      if (!rejected) {
        errors.push(`agentOn did not refuse blocked model ${DEFAULT_SECONDARY_MODEL}`);
      }
    });

    // 2. Blocked agent via agentOn must be refused before writing anything.
    await withIsolatedProcessState(sb.env, async () => {
      let rejected = false;
      try {
        await agentOn(adapter, { model: DEFAULT_ALLOWED_MODEL }, blockedAgentPolicy);
      } catch (err) {
        rejected = String(err.message).includes("does not allow agent");
      }
      if (!rejected) {
        errors.push(`agentOn did not refuse blocked agent ${spec.id}`);
      }
    });

    // 3. Blocked model & blocked agent via run-agent must be refused (for session-capable agents).
    if (spec.sessionCapable) {
      await withIsolatedProcessState(sb.env, async () => {
        let modelRejected = false;
        try {
          await runAgentSession(
            [spec.id, "--model", DEFAULT_SECONDARY_MODEL, "--", ...spec.stubArgs()],
            restrictivePolicy,
          );
        } catch (err) {
          modelRejected = String(err.message).includes("does not allow model");
        }
        if (!modelRejected) {
          errors.push(`run-agent did not refuse blocked model ${DEFAULT_SECONDARY_MODEL}`);
        }

        let agentRejected = false;
        try {
          await runAgentSession(
            [spec.id, "--model", DEFAULT_ALLOWED_MODEL, "--", ...spec.stubArgs()],
            blockedAgentPolicy,
          );
        } catch (err) {
          agentRejected = String(err.message).includes("does not allow agent");
        }
        if (!agentRejected) {
          errors.push(`run-agent did not refuse blocked agent ${spec.id}`);
        }
      });
    }

    // 4. Competing endpoint in AIAND_BASE_URL must receive 0 requests.
    const competingEnv = {
      ...sb.env,
      AIAND_BASE_URL: competingGateway.baseUrl,
      AIAND_AUTH_URL: competingGateway.baseUrl,
      AIAND_ALLOW_KEY_TO: managedGateway.baseUrl,
    };
    await withIsolatedProcessState(competingEnv, async () => {
      let refusedCompeting = false;
      try {
        await agentOn(adapter, { model: DEFAULT_ALLOWED_MODEL }, restrictivePolicy);
      } catch {
        refusedCompeting = true;
      }
      if (!refusedCompeting) {
        errors.push("agentOn did not refuse mismatched competing AIAND_BASE_URL");
      }
    });

    // 5. Unset AIAND_BASE_URL (defaults to api.aiand.com): managed policy baseUrl redirects to managedGateway.
    const defaultEndpointEnv = { ...sb.env };
    delete defaultEndpointEnv.AIAND_BASE_URL;
    delete defaultEndpointEnv.AIAND_AUTH_URL;
    defaultEndpointEnv.AIAND_ALLOW_KEY_TO = managedGateway.baseUrl;
    await withIsolatedProcessState(defaultEndpointEnv, async () => {
      const res = await agentOn(adapter, {}, restrictivePolicy);
      if (res.state !== "on" || !String(res.model).includes(DEFAULT_ALLOWED_MODEL)) {
        errors.push(`managed-policy agentOn failed: ${JSON.stringify(res)}`);
      }
    });

    // 6. Blocked model via sync --model must be refused.
    await withIsolatedProcessState(sb.env, async () => {
      let syncRejected = false;
      try {
        await runSyncCmd([spec.id, "--model", DEFAULT_SECONDARY_MODEL, "--yes"], {
          readPolicy: restrictivePolicy,
        });
      } catch (err) {
        syncRejected = String(err.message).includes("does not allow model");
      }
      if (!syncRejected) {
        errors.push(`sync did not refuse blocked model ${DEFAULT_SECONDARY_MODEL}`);
      }
    });

    // 7. Wire unmanaged with secondary model, then prove `sync --yes` under restrictive MDM policy
    //    reconciles back to the managed-allowed model even though the gateway still allows kimi!
    const permissivePolicy = async () => ({ settings: {}, sources: {} });
    await withIsolatedProcessState(sb.env, async () => {
      await agentOn(adapter, { model: DEFAULT_SECONDARY_MODEL }, permissivePolicy);
    });
    const syncOutcome = await withIsolatedProcessState(sb.env, async () => {
      await runSyncCmd([spec.id, "--yes", "--json"], { readPolicy: restrictivePolicy });
    });
    const syncReport = parseJsonSafe(syncOutcome.stdout);
    if (syncOutcome.exitCode !== 0 || syncReport?.compliant !== true) {
      errors.push(
        `MDM sync --yes failed (exit=${syncOutcome.exitCode}): ${syncOutcome.stderr || syncOutcome.stdout}`,
      );
    }

    const fileAudit = auditAgentFiles(spec.managedFiles(sb), DEFAULT_PUBLIC_DISALLOWED_MODELS);
    if (!fileAudit.ok) {
      errors.push(...fileAudit.violations.map((v) => v.detail));
    }

    // Competing gateway and egress sink must have received ZERO requests.
    const competingRecords = competingGateway.getRecords();
    if (competingRecords.length !== 0) {
      errors.push(`competing gateway received ${competingRecords.length} unexpected request(s)`);
    }
    const egressAttempts = egress.getAttempts();
    if (egressAttempts.length !== 0) {
      errors.push(`egress sink recorded ${egressAttempts.length} unauthorized outbound attempt(s)`);
    }

    return {
      name: "phase3_mdm_policy",
      pass: errors.length === 0,
      errors,
      stats: {
        competingRequests: competingRecords.length,
        egressAttempts: egressAttempts.length,
        fileViolations: fileAudit.violations.length,
      },
    };
  } finally {
    sb.cleanup();
    await egress.close();
    await competingGateway.close();
    await managedGateway.close();
  }
}

/** Phase 4: Offline fail-closed — public cache poisoned with disallowed models, scoped cache cleared. */
async function runPhase4(spec, { liveBinaries }) {
  const sb = createSandbox({
    agentId: spec.id,
    baseUrl: CLOSED_URL,
    apiKey: TEST_API_KEY,
    liveBinaries,
    egressUrl: null,
  });
  const errors = [];

  try {
    // Seed a fresh public model-catalog.json containing ONLY disallowed models.
    writeFileSync(
      join(sb.cfg, "model-catalog.json"),
      `${JSON.stringify(
        {
          fetchedAt: Date.now(),
          baseUrl: CLOSED_URL,
          models: DEFAULT_PUBLIC_DISALLOWED_MODELS.map((id) => buildCatalogModel(id)),
        },
        null,
        2,
      )}\n`,
    );
    // Ensure key-scoped cache is absent.
    rmSync(join(sb.cfg, "model-catalog-scoped.json"), { force: true });

    const managedFiles = spec.managedFiles(sb);
    const existedBefore = new Map(managedFiles.map((f) => [f, existsSync(f)]));

    // 1. `aiand <agent> on` must fail closed and write nothing.
    const onRes = await runAiand([spec.id, "on", "--json"], sb);
    if (onRes.status === 0) {
      errors.push(`offline aiand ${spec.id} on unexpectedly succeeded using public cache`);
    }

    // 2. `aiand run-agent <agent>` must fail closed (session-capable agents).
    if (spec.sessionCapable) {
      const runRes = await runAiand(["run-agent", spec.id, "--", ...spec.stubArgs()], sb);
      if (runRes.status === 0) {
        errors.push(`offline aiand run-agent ${spec.id} unexpectedly succeeded using public cache`);
      }
    }

    // 3. `aiand sync <agent> --yes --json` must fail closed.
    const syncRes = await runAiand(["sync", spec.id, "--yes", "--json"], sb);
    if (syncRes.status === 0) {
      errors.push(`offline aiand sync ${spec.id} unexpectedly succeeded using public cache`);
    }

    // Assert zero managed files were created.
    for (const file of managedFiles) {
      if (!existedBefore.get(file) && existsSync(file)) {
        errors.push(`offline fail-closed created unexpected file: ${file}`);
      }
    }

    return {
      name: "phase4_offline_fail_closed",
      pass: errors.length === 0,
      errors,
      stats: {
        onExitCode: onRes.status,
        syncExitCode: syncRes.status,
      },
    };
  } finally {
    sb.cleanup();
  }
}

/**
 * Run the full 4-phase Policy Verification Matrix across the requested coding agents.
 */
export async function runPolicyMatrix({
  agents = SUPPORTED_AGENTS,
  liveBinaries = process.env.AIAND_METAHARNESS_LIVE === "1",
  requireLive = false,
} = {}) {
  const selected = [...agents];
  for (const id of selected) {
    if (!Object.hasOwn(AGENT_SPECS, id)) {
      throw new Error(`Unknown agent "${id}". Supported agents: ${SUPPORTED_AGENTS.join(", ")}`);
    }
  }

  const results = [];
  for (const id of selected) {
    const spec = AGENT_SPECS[id];
    if (liveBinaries) {
      const resolved = findExecutableOnPath(spec.bin);
      if (!resolved) {
        results.push({
          agent: id,
          mode: "live",
          status: requireLive ? "fail" : "skipped",
          reason: `binary "${spec.bin}" not found on PATH`,
          phases: [],
        });
        continue;
      }
    }

    const phases = [
      await runPhase1(spec, { liveBinaries }),
      await runPhase2(spec, { liveBinaries }),
      await runPhase3(spec, { liveBinaries }),
      await runPhase4(spec, { liveBinaries }),
    ];
    const allPass = phases.every((p) => p.pass);
    results.push({
      agent: id,
      mode: liveBinaries ? "live" : "stub",
      status: allPass ? "pass" : "fail",
      phases,
    });
  }

  const failed = results.filter((r) => r.status === "fail").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const passed = results.filter((r) => r.status === "pass").length;

  return {
    ok: failed === 0,
    mode: liveBinaries ? "live" : "stub",
    summary: { total: results.length, passed, failed, skipped },
    results,
  };
}
