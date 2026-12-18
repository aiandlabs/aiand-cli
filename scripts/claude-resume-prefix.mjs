#!/usr/bin/env node
// Resuming a session through `aiand claude` must not change the
// prompt. Runs the real Claude Code on PATH through the built launcher against
// the loopback mock gateway, starts one session, resumes it three times, and
// fails when a resume adds a system message (Claude Code's sandbox rules
// re-sent because the --settings path changed) or rewrites earlier messages.
//
//   npm run build && node scripts/claude-resume-prefix.mjs
//
// Needs `claude` on PATH. Nothing leaves loopback; HOME, CLAUDE_CONFIG_DIR and
// the aiand config are throwaway dirs.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist", "index.js");
const MODEL = "zai-org/glm-5.3";
const RESUMES = 3;

let claudeVersion;
try {
  claudeVersion = execFileSync("claude", ["--version"], { encoding: "utf8" }).trim();
} catch {
  console.log("SKIP claude-resume-prefix: no `claude` on PATH");
  process.exit(0);
}

const work = mkdtempSync(join(tmpdir(), "aiand-resume-prefix-"));
const log = join(work, "requests.jsonl");

/** The mock gateway, as its own process (see test/mock-gateway.mjs). */
async function startGateway() {
  const child = spawn(process.execPath, [join(ROOT, "test", "mock-gateway.mjs"), "--port", "0"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const port = await new Promise((resolve, reject) => {
    child.stdout.once("data", (line) => resolve(JSON.parse(String(line)).port));
    child.once("exit", () => reject(new Error("mock gateway exited")));
  });
  return { child, port };
}

/** Records each /v1/messages body whole, then forwards to the gateway. */
function startRecorder(upstreamPort) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.method === "POST" && /\/v1\/messages$/.test(req.url.split("?")[0])) {
        appendFileSync(log, `${body.toString()}\n`);
      }
      const upstream = request(
        {
          host: "127.0.0.1",
          port: upstreamPort,
          method: req.method,
          path: req.url,
          headers: req.headers,
        },
        (reply) => {
          res.writeHead(reply.statusCode, reply.headers);
          reply.pipe(res);
        },
      );
      upstream.on("error", () => res.destroy());
      upstream.end(body);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/** Content without cache markers, and a string and a one-text-block list alike. */
function normal(message) {
  const blocks =
    typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : message.content;
  return JSON.stringify({
    role: message.role,
    content: blocks.map(({ cache_control: _, ...block }) => block),
  });
}

const gateway = await startGateway();
const recorder = await startRecorder(gateway.port);
const baseUrl = `http://127.0.0.1:${recorder.address().port}`;
const home = join(work, "home");
const project = join(work, "project");
mkdirSync(home, { recursive: true });
mkdirSync(project, { recursive: true });
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  USERPROFILE: home,
  AIAND_HOME: home,
  AIAND_CONFIG_DIR: join(home, ".aiand"),
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  AIAND_API_KEY: "sk-test-resume-prefix",
  AIAND_BASE_URL: baseUrl,
  AIAND_ALLOW_KEY_TO: baseUrl,
  AIAND_NO_BROWSER: "1",
  TMPDIR: process.env.TMPDIR ?? tmpdir(),
};
if (process.platform === "win32") env.Path = env.PATH.split(delimiter).join(delimiter);

const failures = [];
try {
  const session = randomUUID();
  for (let i = 0; i <= RESUMES; i += 1) {
    const flags = i === 0 ? ["--session-id", session] : ["--resume", session];
    // Async: the recorder runs on this process's event loop.
    const code = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [DIST, "claude", "--model", MODEL, "--print", ...flags, `say resume ${i}`],
        { env, cwd: project, stdio: ["ignore", "ignore", "inherit"], timeout: 120_000 },
      );
      child.once("error", reject);
      child.once("exit", resolve);
    });
    if (code !== 0) throw new Error(`aiand claude exited ${code} on launch ${i}`);
  }
  const main = readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((body) => JSON.stringify(body.messages ?? []).includes("say resume"));
  if (main.length !== RESUMES + 1) {
    failures.push(`expected ${RESUMES + 1} main requests, saw ${main.length}`);
  }
  const systemCount = (body) => body.messages.filter((m) => m.role === "system").length;
  for (let i = 1; i < main.length; i += 1) {
    const before = main[i - 1].messages.map(normal);
    const after = main[i].messages.map(normal);
    const kept = before.every((message, k) => after[k] === message);
    if (!kept) failures.push(`resume ${i} rewrote earlier messages`);
    if (systemCount(main[i]) !== systemCount(main[0])) {
      failures.push(
        `resume ${i} carries ${systemCount(main[i])} system messages, the first request ${systemCount(main[0])}`,
      );
    }
    if (JSON.stringify(main[i].system) !== JSON.stringify(main[0].system)) {
      failures.push(`resume ${i} changed the system prompt`);
    }
  }
  console.log(
    `${claudeVersion}: ${main.length} requests, system messages per request ${main.map(systemCount).join(", ")}`,
  );
} finally {
  recorder.close();
  gateway.child.kill();
  rmSync(work, { recursive: true, force: true });
}
if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log("PASS resuming through aiand claude keeps the prompt prefix");
