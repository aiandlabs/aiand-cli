import { type ChildProcess, spawn } from "node:child_process";
import { isRoutableBaseUrl } from "../config.js";
import { withoutBridge } from "../net/system-bridge.js";
import { SECOND_MS } from "../time.js";
import { systemToolEnv } from "./spawn-env.js";
import { windowsSystemTool } from "./win-spawn.js";

/** How long to wait for an opener exit code before assuming it launched and
 * stayed open (real browsers outlive login). */
export const LAUNCH_OK_MS = 2 * SECOND_MS;

const CONTROL_OR_SPACE = /[\u0000-\u001f\u007f\s]/;

/** Over SSH a browser opened on this host isn't the user's, and a loopback
 * callback cannot reach the user's machine. */
export function isSshSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
}

/**
 * True when `url` is safe to hand to an OS opener (`open`, `xdg-open`,
 * `rundll32 url.dll,FileProtocolHandler`): an https URL (or loopback http),
 * no control characters or whitespace, no embedded credentials, and starting
 * with an http(s) scheme so it cannot be parsed as an opener flag, file path,
 * or non-web protocol handler.
 */
export function isSafeBrowserUrl(url: string): boolean {
  if (typeof url !== "string" || url.length === 0 || CONTROL_OR_SPACE.test(url)) return false;
  if (!/^https?:\/\//i.test(url)) return false;
  if (!isRoutableBaseUrl(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

/**
 * The opener for `url`. Never `cmd /c start`: cmd re-parses `& | ^ < >` after
 * Node quoting, so a server-controlled URL would be a command-injection shape
 * on Windows. rundll32 FileProtocolHandler takes the URL as one argv entry,
 * and is spawned from System32 so the current directory is never searched.
 */
export function browserCommand(
  url: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): [string, string[]] {
  if (platform === "darwin") return ["open", [url]];
  if (platform === "win32") {
    return [windowsSystemTool("rundll32.exe", env), ["url.dll,FileProtocolHandler", url]];
  }
  return ["xdg-open", [url]];
}

/** Open a URL in the default browser. Resolves false when no opener exists
 * (e.g. a bare WSL install); callers print the URL instead. Waits for a
 * quick nonzero exit (missing handler); otherwise treats a still-running
 * opener as success after LAUNCH_OK_MS. AIAND_NO_BROWSER=1 and SSH sessions
 * skip the opener entirely (test runs, a desktop whose browser isn't yours),
 * and non-web or malformed URLs are refused. `launchOkMs` exists for tests: on a
 * loaded machine, spawning a shell alone can outlast 2 s, and an exit-code
 * test needs a window it cannot miss. */
export function openBrowser(
  url: string,
  { launchOkMs = LAUNCH_OK_MS }: { launchOkMs?: number } = {},
): Promise<boolean> {
  if (process.env.AIAND_NO_BROWSER === "1" || isSshSession() || !isSafeBrowserUrl(url)) {
    return Promise.resolve(false);
  }
  const [command, args] = browserCommand(url, process.platform, process.env);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let launchTimer: NodeJS.Timeout | undefined;
    const settle = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (launchTimer) clearTimeout(launchTimer);
      resolve(ok);
    };

    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        env: withoutBridge(systemToolEnv()),
        stdio: "ignore",
        detached: true,
      });
    } catch {
      settle(false);
      return;
    }

    launchTimer = setTimeout(() => {
      child.unref();
      settle(true);
    }, launchOkMs);

    child.once("error", () => settle(false));
    child.once("close", (code) => {
      if (settled) return;
      child.unref();
      settle(code === 0);
    });
  });
}
