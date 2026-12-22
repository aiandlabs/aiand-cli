import { type ChildProcess, spawn } from "node:child_process";
import { isLoopbackHost } from "../config.js";
import { withoutBridge } from "../net/system-bridge.js";
import { SECOND_MS } from "../time.js";
import { systemToolEnv } from "./spawn-env.js";
import { windowsSystemTool } from "./win-spawn.js";

/** How long to wait for an opener exit code before assuming it launched and
 * stayed open (real browsers outlive login). */
export const LAUNCH_OK_MS = 2 * SECOND_MS;

// Printable ASCII only (excludes C0/DEL/C1 controls, whitespace, and raw
// non-ASCII/BiDi characters) and none of the RFC 3986 unwise/quote characters
// that can break out of OS opener or Windows ShellExecute quoting.
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
const UNSAFE_URL_CHARS = /["'\\<>`{}|^]/;
const ENCODED_NUL = /%00/i;
const WEB_URL_PREFIX = /^(https?):\/\/([^/?#]+)/i;
const IPV6_AUTHORITY = /^(\[[^\]]+\])(?::([1-9]\d{0,4}))?$/;
const HOST_AUTHORITY = /^([^:]+)(?::([1-9]\d{0,4}))?$/;

/** Over SSH a browser opened on this host isn't the user's, and a loopback
 * callback cannot reach the user's machine. */
export function isSshSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
}

/**
 * True when `url` is safe to hand to an OS opener (`open`, `xdg-open`,
 * `rundll32 url.dll,FileProtocolHandler`): an https URL (or canonical loopback
 * http), printable ASCII with no control, whitespace, quote, backslash, or
 * shell/URI-delimiter characters, no authority userinfo, and a raw host that
 * matches WHATWG `URL.hostname` so OS/RFC 3986 parsers cannot disagree with
 * the validated host or scheme.
 */
export function isSafeBrowserUrl(url: string): boolean {
  if (
    typeof url !== "string" ||
    url.length === 0 ||
    !PRINTABLE_ASCII.test(url) ||
    UNSAFE_URL_CHARS.test(url) ||
    ENCODED_NUL.test(url)
  ) {
    return false;
  }
  const prefix = WEB_URL_PREFIX.exec(url);
  const authority = prefix?.[2];
  // Reject any userinfo (including bare `@` or `:@` where URL.username/password are empty).
  if (!authority || authority.includes("@")) return false;

  const hostMatch = authority.startsWith("[")
    ? IPV6_AUTHORITY.exec(authority)
    : HOST_AUTHORITY.exec(authority);
  const rawHost = hostMatch?.[1]?.toLowerCase();
  if (!rawHost) return false;
  const rawPort = hostMatch?.[2];
  if (rawPort !== undefined && Number(rawPort) > 65_535) return false;

  try {
    const parsed = new URL(url);
    if (parsed.username !== "" || parsed.password !== "") return false;
    if (parsed.hostname.length === 0 || parsed.hostname !== rawHost) return false;
    if (parsed.protocol === "https:") return true;
    return parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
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
  const normalizedUrl = url.replace(/^https?/i, (scheme) => scheme.toLowerCase());
  const [command, args] = browserCommand(normalizedUrl, process.platform, process.env);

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
