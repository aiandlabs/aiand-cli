import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream/promises";
import { agentStream, responseKeys, retryAfterSeconds } from "../../api/agent-response.js";
import { TokenRefreshError } from "../../api/device.js";
import { ApiError, CliError, EXIT } from "../../cli/errors.js";
import { msg } from "../../cli/i18n.js";
import type { SessionLaunchInput } from "../types.js";

const HOST = "127.0.0.1";
// Model checks require reading the request. Bound the input, including images,
// but stream the answer immediately, regardless of its length.
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
// Until the gateway answers, a request holds several copies of its body.
// Upload two at a time. Answers still stream in parallel.
const UPLOADS = 2;
// The client is on this machine and sends its request at once. Free the
// upload slot if it stalls.
const READ_TIMEOUT_MS = 30_000;

function listenerRetryGuidance(): string {
  return msg(
    "Restart with `aiand sakana`. Resume the last session with `aiand sakana resume --last`.",
    "`aiand sakana` で再起動してください。最後のセッションを再開するには `aiand sakana resume --last` を使用してください。",
  );
}

function listenerStartupError(): CliError {
  return new CliError(
    msg(
      "Could not open a local connection for Sakana Code: the managed listener on 127.0.0.1 could not start.",
      "Sakana Code 用のローカル接続を開けませんでした。127.0.0.1 の管理リスナーを開始できません。",
    ),
    { hint: listenerRetryGuidance() },
  );
}

function listenerStoppedError(): CliError {
  return new CliError(
    msg(
      "Sakana Code's managed listener on 127.0.0.1 stopped unexpectedly.",
      "Sakana Code の 127.0.0.1 の管理リスナーが予期せず停止しました。",
    ),
    { hint: listenerRetryGuidance() },
  );
}

function fail(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message } }));
}

async function readPrompt(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

// Sakana's Git and editor processes can inherit its provider environment.
// Give it a token good only for this listener, never the gateway credential.
export async function startSakanaServer({
  gatewayRequest,
  catalog,
}: Pick<SessionLaunchInput, "gatewayRequest" | "catalog">) {
  const session = new AbortController();
  const failure = Promise.withResolvers<CliError>();
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  const allowed = new Set(catalog.map(({ id }) => id));
  const models = JSON.stringify({ object: "list", data: catalog });

  let uploads = 0;
  const waiting: (() => void)[] = [];
  async function upload<T>(send: () => Promise<T>): Promise<T> {
    if (uploads < UPLOADS) uploads++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await send();
    } finally {
      // Hand the slot straight to the next request, or free it.
      const next = waiting.shift();
      if (next) next();
      else uploads--;
    }
  }

  // Return only the gateway response, so the request body can be freed
  // while the answer streams.
  async function forward(req: IncomingMessage, res: ServerResponse, signal: AbortSignal) {
    if (signal.aborted) return undefined;
    const timer = setTimeout(
      () => req.destroy(new Error("Request read timed out.")),
      READ_TIMEOUT_MS,
    );
    const bytes = await readPrompt(req).finally(() => clearTimeout(timer));
    if (!bytes) return fail(res, 413, "Sakana request exceeds 64 MiB.");
    let prompt: unknown;
    try {
      prompt = JSON.parse(bytes.toString("utf8"));
    } catch {
      return fail(res, 400, "Expected a JSON request.");
    }
    if (
      !prompt ||
      typeof prompt !== "object" ||
      !("model" in prompt) ||
      typeof prompt.model !== "string" ||
      !allowed.has(prompt.model)
    ) {
      return fail(res, 403, "Choose a model from this session's model list.");
    }
    // The CLI authenticates against the original profile. Sakana supplies
    // neither the destination nor the gateway credentials.
    const headers: Record<string, string> = { Accept: "text/event-stream" };
    for (const name of ["User-Agent", "x-session-id", "x-session-affinity"]) {
      const value = req.headers[name.toLowerCase()];
      if (typeof value === "string") headers[name] = value;
    }
    return gatewayRequest({
      method: "POST",
      path: "/v1/responses",
      headers,
      body: prompt,
      signal,
      sessionSignal: session.signal,
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const hosts = req.headersDistinct.host;
    if (hosts?.length !== 1 || hosts[0] !== `${HOST}:${req.socket.localPort}`) {
      return fail(res, 400, "Invalid Sakana session address.");
    }
    // Only the native client uses this listener. It never sends an Origin
    // or browser fetch metadata, even when it runs behind a corporate proxy.
    if (
      req.headers.origin !== undefined ||
      Object.keys(req.headers).some((name) => name.startsWith("sec-fetch-"))
    ) {
      return fail(res, 403, "Browser requests are not supported by this session.");
    }
    const given = Buffer.from(req.headers.authorization ?? "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return fail(res, 401, "Invalid Sakana session token.");
    }
    // The picker and inference use the same signed-in, policy-filtered list.
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(models);
      return;
    }
    if (req.method !== "POST" || req.url !== "/v1/responses") {
      return fail(res, 404, "Unknown Sakana session request.");
    }

    const controller = new AbortController();
    res.once("close", () => controller.abort());
    const response = await upload(() => forward(req, res, controller.signal));
    if (!response) return;
    for (const name of ["content-type", "retry-after", "x-request-id"]) {
      const value = response.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    res.writeHead(response.status);
    // Process the stream exactly once, at the boundary with the native client.
    if (response.body) {
      const keys = responseKeys(response);
      await pipeline(response.ok ? agentStream(response.body, keys) : response.body, res);
    } else res.end();
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent || res.destroyed) {
        res.destroy();
      } else if (error instanceof TokenRefreshError && error.retryStatus) {
        const delay = retryAfterSeconds(error.retryAfter);
        if (delay) res.setHeader("Retry-After", delay);
        fail(res, error.retryStatus, "Could not renew the ai& session. Try again shortly.");
      } else if (error instanceof CliError && error.exitCode === EXIT.NOT_SIGNED_IN) {
        fail(res, 401, "Your session expired. Run `aiand login` again.");
      } else if (error instanceof CliError && !(error instanceof ApiError)) {
        // Sakana retries 5xx. Retrying a refused redirect will never help.
        fail(res, 403, "aiand refused the request. Check the gateway address.");
      } else {
        fail(res, 502, "Could not reach the ai& gateway.");
      }
    });
  });
  let active = false;
  let cleanedUp = false;
  let failed = false;
  function shutdown(): void {
    session.abort();
    if (server.listening) server.close();
    server.closeAllConnections();
  }
  function unexpectedStop(): void {
    if (!active || cleanedUp || failed) return;
    failed = true;
    failure.resolve(listenerStoppedError());
    shutdown();
  }
  server.on("error", unexpectedStop);
  server.on("close", unexpectedStop);
  try {
    server.listen(0, HOST);
    await once(server, "listening");
    active = true;
  } catch {
    cleanedUp = true;
    shutdown();
    throw listenerStartupError();
  }
  server.unref();
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://${HOST}:${port}/v1`,
    token,
    failure: failure.promise,
    close() {
      cleanedUp = true;
      shutdown();
    },
  };
}
