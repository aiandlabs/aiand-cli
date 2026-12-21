// Stand-in for a coding agent's binary in a demo scene: `<agent> [args…]`.
// It reads the config `aiand` wrote (or the launcher's --settings overlay),
// prints a short banner naming the model it would start on, and exits 0.
// It never starts a session and never makes a network request, so recordings
// do not depend on agent versions, accounts, or the network.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [agent = "agent", ...args] = process.argv.slice(2);
const color = process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== "0";
const paint = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);

const LABELS = {
  claude: "Claude Code",
  opencode: "OpenCode",
  codex: "Codex",
  pi: "Pi",
  omp: "Oh My Pi",
  copilot: "GitHub Copilot CLI",
  hermes: "Hermes Agent",
  jouzu: "Jouzu",
};

function readJson(path) {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  } catch {
    return {};
  }
}

function flag(name) {
  const index = args.indexOf(name);
  if (index !== -1 && args[index + 1] !== undefined) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  return inline?.slice(name.length + 1);
}

function claudeModel() {
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME ?? "", ".claude");
  const base = readJson(join(configDir, "settings.json"));
  const settingsFlag = flag("--settings");
  const overlay = settingsFlag
    ? settingsFlag.trim().startsWith("{")
      ? JSON.parse(settingsFlag)
      : readJson(settingsFlag)
    : {};
  const env = { ...base.env, ...overlay.env };
  return (
    flag("--model") ??
    env.ANTHROPIC_MODEL ??
    overlay.model ??
    env.ANTHROPIC_DEFAULT_SONNET_MODEL ??
    base.model ??
    null
  );
}

if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write(`${agent} 0.0.0-demo\n`);
  process.exit(0);
}

const label = LABELS[agent] ?? agent;
const model = agent === "claude" ? claudeModel() : (flag("--model") ?? null);
const lines = [
  "",
  `${paint("1;31", "●")} ${paint("1", label)} ${paint("2", "· demo stand-in, no session started")}`,
];
if (model) lines.push(`  ${paint("2", "model")}  ${model}`);
lines.push(`  ${paint("2", "route")}  ai& gateway`, "");
process.stdout.write(`${lines.join("\n")}\n`);
