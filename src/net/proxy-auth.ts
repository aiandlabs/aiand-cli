import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { windowsSystemTool } from "../cli/win-spawn.js";
import { type Head, header, SocketReader } from "./socket-reader.js";

/**
 * Proxy sign-in. Basic is answered here. NTLM and Negotiate (Kerberos) need
 * the operating system's own sign-in: SSPI on Windows, GSS-API on macOS and
 * Linux. Node has no binding to either, so aiand asks the system's curl to
 * produce each token: curl is told the corporate proxy sits behind a SOCKS
 * server on loopback that aiand runs, so every Proxy-Authorization curl
 * writes comes to aiand, which relays it on its own connection to the proxy
 * and relays the proxy's challenge back. curl never reaches the network.
 * Windows ships curl.exe in System32 (signed, in the default application
 * allowlist, unaffected by PowerShell's language mode), macOS in /usr/bin.
 */

export type Scheme = "Negotiate" | "NTLM" | "Basic";
export type Challenge = { scheme: string; data: string };
export type ProxyCredentials = { username: string; password: string };

/** Each scheme and its data from the Proxy-Authenticate headers. */
export function parseChallenges(head: Head): Challenge[] {
  const challenges: Challenge[] = [];
  for (const value of header(head, "proxy-authenticate")) {
    for (const part of value.split(/,\s*(?=(?:Negotiate|NTLM|Basic|Digest|Kerberos|Bearer)\b)/i)) {
      const match = /^\s*([A-Za-z0-9-]+)(?:\s+(.*))?$/.exec(part);
      if (match) challenges.push({ scheme: match[1]!, data: (match[2] ?? "").trim() });
    }
  }
  return challenges;
}

export type AuthOptions = {
  platform: NodeJS.Platform;
  /** The system curl, or null when there is none. */
  curl: string | null;
  credentials: ProxyCredentials | null;
};

/**
 * The schemes to try, strongest first, from what the proxy offered and what
 * this machine can answer. NTLM without a password needs Windows' SSPI.
 */
export function schemesToTry(offered: Challenge[], options: AuthOptions): Scheme[] {
  const names = new Set(offered.map((c) => c.scheme.toLowerCase()));
  const schemes: Scheme[] = [];
  if (options.curl !== null && names.has("negotiate")) schemes.push("Negotiate");
  if (
    options.curl !== null &&
    names.has("ntlm") &&
    (options.platform === "win32" || options.credentials !== null)
  ) {
    schemes.push("NTLM");
  }
  if (options.credentials !== null && names.has("basic")) schemes.push("Basic");
  return schemes;
}

export function basicAuthorization(credentials: ProxyCredentials): string {
  const pair = `${credentials.username}:${credentials.password}`;
  return `Basic ${Buffer.from(pair, "utf8").toString("base64")}`;
}

/** The system curl that can speak to the OS's sign-in, or null. */
export function systemCurl(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string | null {
  if (platform === "win32") {
    const curl = windowsSystemTool("curl.exe", env);
    return exists(curl) ? curl : null;
  }
  return ["/usr/bin/curl", "/bin/curl", "/usr/local/bin/curl"].find(exists) ?? null;
}

/**
 * What curl needs to find the system and the user's sign-in (the Windows
 * profile, a Kerberos ticket cache), and nothing else: no key, no proxy
 * password, no proxy variable, no curl config.
 */
const CURL_ENV = new Set([
  "PATH",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "USERNAME",
  "USERDOMAIN",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "KRB5CCNAME",
  "KRB5_CONFIG",
  "NODEFAULTCURRENTDIRECTORYINEXEPATH",
]);

export function curlEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (CURL_ENV.has(name.toUpperCase())) next[name] = value;
  }
  return next;
}

/** A value for a curl config file line, quoted. */
function curlQuote(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error("A proxy credential cannot contain a line break.");
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

const HANDSHAKE_TIMEOUT_MS = 20_000;
const HANDSHAKE_HEADER = "x-aiand-handshake";

function matchesSecret(head: Head, expected: Buffer): boolean {
  const values = header(head, HANDSHAKE_HEADER);
  if (values.length !== 1) return false;
  const given = Buffer.from(values[0]!, "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * One sign-in handshake through curl. `next` returns the next
 * Proxy-Authorization value curl wants to send, given the proxy's latest
 * challenge (none for the first); null when curl has nothing more to send.
 */
export class CurlHandshake {
  readonly #server: Server;
  readonly #child: ReturnType<typeof spawn>;
  readonly #scheme: Scheme;
  readonly #secret: Buffer;
  readonly #pending = new Set<Socket>();
  #reader: SocketReader | null = null;
  #firstHead: Head | null = null;
  #ready: Promise<SocketReader | null>;
  #closed = false;

  private constructor(
    server: Server,
    child: ReturnType<typeof spawn>,
    scheme: Scheme,
    proxyHost: string,
    secret: Buffer,
  ) {
    this.#server = server;
    this.#child = child;
    this.#scheme = scheme;
    this.#secret = secret;
    this.#ready = new Promise((resolve) => {
      let settled = false;
      const finish = (accepted: { reader: SocketReader; firstHead: Head } | null): void => {
        if (settled) {
          accepted?.reader.socket.destroy();
          return;
        }
        settled = true;
        clearTimeout(timer);
        server.close();
        for (const other of this.#pending) {
          if (other !== accepted?.reader.socket) other.destroy();
        }
        this.#pending.clear();
        this.#reader = accepted?.reader ?? null;
        this.#firstHead = accepted?.firstHead ?? null;
        resolve(this.#reader);
      };
      const timer = setTimeout(() => finish(null), HANDSHAKE_TIMEOUT_MS);
      timer.unref();
      child.once("exit", () => finish(null));
      child.once("error", () => finish(null));
      server.on("connection", (socket: Socket) => {
        if (settled || this.#closed) {
          socket.destroy();
          return;
        }
        this.#pending.add(socket);
        socket.on("close", () => this.#pending.delete(socket));
        socket.on("error", () => socket.destroy());
        acceptCurl(socket, proxyHost, secret).then(
          (accepted) => {
            if (settled || this.#closed) {
              accepted.reader.socket.destroy();
              return;
            }
            finish(accepted);
          },
          () => {
            socket.destroy();
          },
        );
      });
    });
  }

  static async start(options: {
    curl: string;
    scheme: Exclude<Scheme, "Basic">;
    proxy: { host: string; port: number };
    credentials: ProxyCredentials | null;
    env?: NodeJS.ProcessEnv;
  }): Promise<CurlHandshake> {
    const user = options.credentials
      ? `${options.credentials.username}:${options.credentials.password}`
      : ":";
    // Validate before opening the listener so an invalid credential leaves no socket behind.
    const quotedUser = curlQuote(user);
    const handshakeSecret = randomBytes(24).toString("base64url");
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    server.unref();
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    // libcurl shares one proxy-user slot between --preproxy and --proxy, so
    // putting credentials in the SOCKS URL would overwrite proxy-user (breaking
    // NTLM and SSPI). Authenticate our curl with a per-handshake header passed
    // only on stdin (-K -), never on argv and never relayed off loopback.
    const config = [
      `proxy-user = ${quotedUser}`,
      `preproxy = ${curlQuote(`socks5h://127.0.0.1:${port}`)}`,
      `proxy-header = ${curlQuote(`X-Aiand-Handshake: ${handshakeSecret}`)}`,
      "",
    ].join("\n");
    const proxyHost = options.proxy.host.includes(":")
      ? `[${options.proxy.host}]`
      : options.proxy.host;
    const args = [
      "-q",
      "-s",
      "-o",
      process.platform === "win32" ? "NUL" : "/dev/null",
      "-K",
      "-",
      "--max-time",
      String(HANDSHAKE_TIMEOUT_MS / 1000),
      "--proxy",
      `http://${proxyHost}:${options.proxy.port}`,
      options.scheme === "Negotiate" ? "--proxy-negotiate" : "--proxy-ntlm",
      "http://aiand.invalid/",
    ];
    const env = curlEnv(options.env ?? process.env);
    const child = spawn(options.curl, args, {
      stdio: ["pipe", "ignore", "ignore"],
      env,
      windowsHide: true,
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(config);
    return new CurlHandshake(
      server,
      child,
      options.scheme,
      options.proxy.host,
      Buffer.from(handshakeSecret, "utf8"),
    );
  }

  /** curl's next Proxy-Authorization value, after passing it `challenge`. */
  async next(challenge: string | null): Promise<string | null> {
    const reader = await this.#ready;
    if (reader === null || this.#closed) return null;
    if (challenge !== null) reader.socket.write(challengeResponse(challenge));
    try {
      for (;;) {
        let head: Head | null;
        if (this.#firstHead !== null) {
          head = this.#firstHead;
          this.#firstHead = null;
        } else {
          head = await withTimeout(reader.head(false), HANDSHAKE_TIMEOUT_MS);
        }
        if (head === null || !matchesSecret(head, this.#secret)) return null;
        const authorization = header(head, "proxy-authorization")[0];
        if (authorization === undefined) {
          reader.socket.write(challengeResponse(this.#scheme));
          continue;
        }
        if (!authorization.toLowerCase().startsWith(`${this.#scheme.toLowerCase()} `)) return null;
        return authorization;
      }
    } catch {
      return null;
    }
  }

  close(): void {
    this.#closed = true;
    this.#server.close();
    for (const socket of this.#pending) socket.destroy();
    this.#pending.clear();
    this.#reader?.socket.destroy();
    if (this.#child.exitCode === null && this.#child.signalCode === null) this.#child.kill();
  }
}

function challengeResponse(challenge: string): string {
  return [
    "HTTP/1.1 407 Proxy Authentication Required",
    `Proxy-Authenticate: ${challenge}`,
    "Content-Length: 0",
    "Proxy-Connection: keep-alive",
    "",
    "",
  ].join("\r\n");
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** A host as the URL parser writes it: lowercased, IPv4 dotted, IPv6 compressed. */
function canonicalHost(host: string): string {
  const name = host.replace(/^\[|\]$/g, "");
  try {
    return new URL(`http://${name.includes(":") ? `[${name}]` : name}/`).hostname.replace(
      /^\[|\]$/g,
      "",
    );
  } catch {
    return `invalid:${name}`;
  }
}

/**
 * Answer curl's SOCKS5 greeting and CONNECT, then verify the per-handshake
 * secret header on curl's first HTTP request before accepting the connection.
 */
async function acceptCurl(
  socket: Socket,
  proxyHost: string,
  expectedSecret: Buffer,
): Promise<{ reader: SocketReader; firstHead: Head }> {
  const reader = await acceptSocks(socket, proxyHost);
  const firstHead = await withTimeout(reader.head(false), HANDSHAKE_TIMEOUT_MS);
  if (firstHead === null || !matchesSecret(firstHead, expectedSecret)) {
    throw new Error("unauthenticated handshake connection");
  }
  return { reader, firstHead };
}

/**
 * Answer curl's SOCKS5 greeting and CONNECT, accepting only the proxy host
 * aiand named, whether curl sends it as a name or as an IPv4 or IPv6 address.
 */
async function acceptSocks(socket: Socket, proxyHost: string): Promise<SocketReader> {
  const reader = new SocketReader(socket);
  const [version, count] = await reader.bytes(2);
  if (version !== 5 || count === undefined || count === 0) throw new Error("not SOCKS5");
  const methods = await reader.bytes(count);
  if (!methods.includes(0)) {
    socket.write(Buffer.from([5, 0xff]));
    throw new Error("no usable SOCKS method");
  }
  socket.write(Buffer.from([5, 0]));
  const [connectVersion, command, , type] = await reader.bytes(4);
  if (connectVersion !== 5 || command !== 1) throw new Error("not a SOCKS CONNECT");
  let host: string;
  if (type === 3) {
    const [length = 0] = await reader.bytes(1);
    host = (await reader.bytes(length)).toString("latin1");
  } else if (type === 1) {
    host = [...(await reader.bytes(4))].join(".");
  } else if (type === 4) {
    const raw = await reader.bytes(16);
    host = Array.from({ length: 8 }, (_, i) => raw.readUInt16BE(i * 2).toString(16)).join(":");
  } else {
    throw new Error("unknown SOCKS address type");
  }
  await reader.bytes(2);
  if (canonicalHost(host) !== canonicalHost(proxyHost)) throw new Error("unexpected host");
  socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
  return reader;
}
