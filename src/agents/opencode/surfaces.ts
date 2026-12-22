import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { agentHome } from "../../config.js";
import { detectBinary } from "../detect.js";
import type { AgentAdapter, DetectResult } from "../types.js";
import { terminalMajor, usesSharedService } from "./version.js";

export { terminalMajor, usesSharedService };

/**
 * The two OpenCode programs that read one opencode.json, and the background
 * service between them in OpenCode 2.x. Checked against OpenCode Desktop
 * 2.3.0 (macOS) and its bundled CLI, the npm `@opencode/cli` 2.0.28 and
 * 2.3.0, and the npm `opencode-ai` 1.18.32:
 *
 * - `opencode` 1.x (`opencode-ai`) reads the config at every start.
 * - `opencode` 2.x (`@opencode/cli`) and OpenCode Desktop are clients of one
 *   per-user background service (`opencode serve --service`). The service
 *   re-reads opencode.json about a second after it changes, so `on` and
 *   `off` reach both without a restart. A client's OPENCODE_CONFIG_CONTENT
 *   never reaches the shared service; `--standalone` runs a private server
 *   that does read it.
 */

/** True when aiand was pointed at a home of its own (tests, WSL). */
const scoped = (): boolean => Boolean(process.env.AIAND_HOME);

/**
 * `$XDG_CONFIG_HOME/opencode/opencode.json`, else `~/.config/...`, on every
 * platform: both OpenCode lines resolve it that way. Under AIAND_HOME the
 * variable describes the real home, so the scoped home wins. A relative value
 * is invalid under the XDG spec and would put the key under the working
 * directory, so it is ignored.
 */
export function opencodeConfigDir(): string {
  const xdg = !scoped() && process.env.XDG_CONFIG_HOME?.trim();
  return join(xdg && isAbsolute(xdg) ? xdg : join(agentHome(), ".config"), "opencode");
}

/** OpenCode Desktop's app bundle, when installed. Verified on macOS only. */
function desktopAppPath(): string | null {
  if (process.platform !== "darwin") return null;
  const candidates = scoped()
    ? [join(agentHome(), "Applications", "OpenCode.app")]
    : ["/Applications/OpenCode.app", join(agentHome(), "Applications", "OpenCode.app")];
  return candidates.find((path) => existsSync(path)) ?? null;
}

// A server can handle more than one session, even when it runs in the
// foreground. Older 2.x releases also reject --standalone for mcp, plugin and debug.
const NO_INLINE_CONFIG = new Set([
  "serve",
  "pair",
  "mcp",
  "plugin",
  "debug",
  "service",
  "upgrade",
  "update",
  "uninstall",
]);

/**
 * 2.x options that take a value as the next argument (`opencode --help`,
 * `opencode run --help`, 2.3.0). Their value is never the subcommand.
 */
const VALUE_FLAGS = new Set([
  "--server",
  "--session",
  "-s",
  "--prompt",
  "--model",
  "-m",
  "--agent",
  "--format",
  "--file",
  "-f",
  "--title",
  "--log-level",
  "--completions",
]);

/** The args without `--server <url>` / `--server=<url>`, as the launcher strips them. */
export function withoutServer(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--server") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) i += 1;
      continue;
    }
    if (arg.startsWith("--server=")) continue;
    out.push(arg);
  }
  return out;
}

/** The first positional argument, skipping the values of known options. */
function firstPositional(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") return args[i + 1];
    if (!arg.startsWith("-")) return arg;
    if (VALUE_FLAGS.has(arg)) i += 1;
  }
  return undefined;
}

/** Keep one run's settings out of the shared background service. */
export function v2Launch(args: string[]): { args: string[]; inline: boolean } {
  const command = firstPositional(args);
  if (command !== undefined && NO_INLINE_CONFIG.has(command)) return { args: [], inline: false };
  // ACP starts a private stdio server unless the user only wants to sign in.
  if (command === "acp") {
    return { args: [], inline: !args.some((arg) => arg === "--login" || arg === "--login=true") };
  }
  if (
    args.some((arg) => arg === "--standalone" || arg === "--server" || arg.startsWith("--server="))
  ) {
    return { args: [], inline: true };
  }
  return { args: ["--standalone"], inline: true };
}

/**
 * Config for one run, through OPENCODE_CONFIG_CONTENT. OpenCode 2.x clients
 * use the shared background service, which never sees this process's
 * environment; a private server (`--standalone`) does. 1.x refuses the flag
 * and needs none.
 */
export async function inlineConfig(
  bin: string,
  config: Record<string, unknown>,
  args: string[],
): Promise<{ args: string[]; env: Record<string, string> }> {
  const launch = (await usesSharedService(bin)) ? v2Launch(args) : { args: [], inline: true };
  return {
    args: launch.args,
    env: launch.inline ? { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } : {},
  };
}

/**
 * Prevent OpenCode from dialing models.dev / models.opencode.ai when aiand
 * already supplies the org-filtered model map, unless the user opted into
 * custom fetch or mirror settings.
 */
export function opencodeNoModelsFetchEnv(telemetry?: boolean): Record<string, string> {
  if (telemetry === false) return { OPENCODE_DISABLE_MODELS_FETCH: "1" };
  if (process.env.OPENCODE_DISABLE_MODELS_FETCH || process.env.OPENCODE_MODELS_URL) {
    return {};
  }
  return { OPENCODE_DISABLE_MODELS_FETCH: "1" };
}

/** The adapter members that tell the terminal program and the desktop app apart. */
export function opencodeSurfaces(
  bin: string,
): Pick<AgentAdapter, "helpScope" | "detect" | "surfaces" | "appOnlyOpen"> {
  return {
    helpScope:
      "Which OpenCode: on, off and status act on opencode.json, which the terminal `opencode` and OpenCode Desktop both read. `aiand opencode` and `aiand code` run the terminal `opencode` only; they never open the app (with only the app installed, they wire it and say how to reload it). `aiand run-agent opencode` is terminal only too. OpenCode 2.x and Desktop share a background service that picks up a changed opencode.json within a few seconds, so on and off reach an open Desktop window without a restart.",
    detect(): DetectResult {
      // Either program counts: `on` wires the config both of them read.
      const terminal = detectBinary(bin);
      if (terminal.installed) return terminal;
      const app = desktopAppPath();
      return app ? { installed: true, path: app } : terminal;
    },
    surfaces() {
      return [
        { name: "terminal", path: detectBinary(bin).path },
        ...(process.platform === "darwin" ? [{ name: "desktop", path: desktopAppPath() }] : []),
      ];
    },
    appOnlyOpen() {
      // Desktop without the terminal program: `open` wires, then says how
      // the app picks the config up. aiand never launches the app.
      if (detectBinary(bin).installed || !desktopAppPath()) return undefined;
      return "OpenCode Desktop picks this up within a few seconds, even while it is open. aiand does not launch the app: open OpenCode Desktop and pick an ai& model in its model menu.";
    },
  };
}
