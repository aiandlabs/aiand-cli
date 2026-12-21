#!/usr/bin/env node
// Prepare one demo scene and hand it over:
//
//   node scripts/demo/run.mjs <scene> [--lang en|ja]
//     Start the demo gateway, build the sandbox, run the scene's setup, then
//     open an interactive bash in it for VHS (or you) to type into. The
//     gateway lives as long as that shell.
//
//   node scripts/demo/run.mjs <scene|all> [--lang en|ja|all] --transcript [--write]
//     Run the scene's steps with NO_COLOR=1 and piped stdio and print the
//     normalized transcript; --write saves it as the golden
//     docs/assets/demos/<scene>.<lang>.txt that test/demo-transcripts.test.mjs
//     compares against.
//
// Needs a built CLI (npm run build). Zero secrets: the only key is the fake
// DEMO_KEY, the only host the loopback demo gateway.
import { spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { startDemoGateway } from "./gateway.mjs";
import { COLUMNS, createDemoSandbox, inContainer, LINES } from "./sandbox.mjs";
import { LANGS, SCENES, writeManagedPolicy } from "./scenes.mjs";

const TRANSCRIPT_DIR = ["docs", "assets", "demos"];

/** Run `sh -c command` in the sandbox; resolves with combined output and exit code. */
function sh(command, { env, cwd, stdin = "" }) {
  return new Promise((resolve, reject) => {
    // One pipe for both streams keeps their interleaving deterministic.
    const child = spawn("sh", ["-c", `${command} 2>&1`], {
      env,
      cwd,
      stdio: ["pipe", "pipe", "inherit"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
    // A command that never reads stdin may exit before the write lands.
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}

function cleanEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined));
}

/**
 * Start the gateway, build the sandbox and run the scene's prepare step.
 * Returns everything a caller needs to drive the scene, plus close().
 */
export async function setUpScene(sceneId, lang) {
  const scene = SCENES[sceneId];
  if (!scene)
    throw new Error(`Unknown scene "${sceneId}". Scenes: ${Object.keys(SCENES).join(", ")}`);
  if (!LANGS.includes(lang)) throw new Error(`Unknown language "${lang}" (en or ja).`);
  const container = inContainer();
  const gateway = await startDemoGateway();
  let sb = null;
  let env;
  try {
    sb = createDemoSandbox({ baseUrl: gateway.baseUrl, lang });
    env = cleanEnv({ ...sb.env, ...scene.env });
    if (scene.rows) env.LINES = String(scene.rows);
    const quiet = cleanEnv({ ...env, NO_COLOR: "1", FORCE_COLOR: "0" });

    const ctx = {
      lang,
      sb,
      gateway,
      async aiand(args, { stdin } = {}) {
        const result = await sh(`aiand ${args}`, { env: quiet, cwd: sb.project, stdin });
        if (result.code !== 0) {
          throw new Error(`setup step \`aiand ${args}\` exited ${result.code}:\n${result.output}`);
        }
        return result.output;
      },
      installManagedPolicy(contents) {
        const extra = writeManagedPolicy({ container, sandboxDir: sb.dir, contents });
        env = { ...env, ...extra };
      },
    };
    await scene.prepare(ctx);
  } catch (error) {
    await gateway.close();
    if (container) rmSync("/etc/aiand/policy.json", { force: true });
    sb?.cleanup();
    throw error;
  }
  return {
    scene,
    sb,
    gateway,
    get env() {
      return env;
    },
    async close() {
      await gateway.close();
      if (container) rmSync("/etc/aiand/policy.json", { force: true });
      sb.cleanup();
    },
  };
}

/** The normalized, uncoloured transcript of one scene in one language. */
export async function transcript(sceneId, lang) {
  const run = await setUpScene(sceneId, lang);
  try {
    const version = JSON.parse(readFileSync(join(run.sb.repoRoot, "package.json"), "utf8")).version;
    const env = cleanEnv({ ...run.env, NO_COLOR: "1", FORCE_COLOR: "0" });
    const parts = [`# ${sceneId}.${lang}: ${run.scene.summary[lang]}`, ""];
    for (const step of run.scene.steps(lang)) {
      if (step.clear) continue;
      const result = await sh(step.transcriptCmd ?? step.cmd, {
        env,
        cwd: run.sb.project,
        stdin: step.stdin,
      });
      parts.push(`$ ${step.cmd}`);
      parts.push(result.output.replace(/\n+$/, ""));
      if (result.code !== 0) parts.push(`[exit ${result.code}]`);
      parts.push("");
    }
    return normalizeTranscript(run.sb.normalize(parts.join("\n")), version);
  } finally {
    await run.close();
  }
}

/** Line endings, trailing blanks, colour codes and the release version. */
export function normalizeTranscript(text, version) {
  return `${text
    .replaceAll("\r\n", "\n")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replaceAll(`v${version}`, "v<version>")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n+$/, "")}\n`;
}

export function transcriptPath(repoRoot, sceneId, lang) {
  return join(repoRoot, ...TRANSCRIPT_DIR, `${sceneId}.${lang}.txt`);
}

/** Open an interactive bash inside the prepared scene, for VHS to type into. */
async function shell(sceneId, lang) {
  const run = await setUpScene(sceneId, lang);
  try {
    const rc = join(run.sb.dir, "demo.bashrc");
    writeFileSync(
      rc,
      [
        // The prompt: dim working directory, then an ai& red `$`.
        "PS1='\\[\\e[38;2;161;161;170m\\]\\w\\[\\e[0m\\] \\[\\e[38;2;255;84;89m\\]$\\[\\e[0m\\] '",
        "unset HISTFILE PROMPT_COMMAND",
        // Outside the render container, S8 writes its policy to AIAND_DEMO_POLICY_FILE;
        // keep `cat /etc/aiand/policy.json` working locally without reading the host's file.
        'if [ -n "$AIAND_DEMO_POLICY_FILE" ]; then',
        "  cat() {",
        '    if [ "$#" -eq 1 ] && [ "$1" = "/etc/aiand/policy.json" ]; then',
        '      if [ -f "$AIAND_DEMO_POLICY_FILE" ]; then',
        '        command cat "$AIAND_DEMO_POLICY_FILE"',
        "      else",
        '        printf "cat: /etc/aiand/policy.json: No such file or directory\\n" >&2',
        "        return 1",
        "      fi",
        "    else",
        '      command cat "$@"',
        "    fi",
        "  }",
        "fi",
        `cd "${run.sb.project}"`,
        "clear",
        "",
      ].join("\n"),
    );
    const child = spawn("bash", ["--noprofile", "--rcfile", rc, "-i"], {
      env: run.env,
      cwd: run.sb.project,
      stdio: "inherit",
    });
    const code = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (c) => resolve(c ?? 0));
    });
    process.exitCode = code;
  } finally {
    await run.close();
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      lang: { type: "string", default: "en" },
      transcript: { type: "boolean", default: false },
      write: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [sceneId] = positionals;
  if (values.help || !sceneId) {
    process.stdout.write(
      `Usage: node scripts/demo/run.mjs <${Object.keys(SCENES).join("|")}> [--lang en|ja]\n` +
        "       node scripts/demo/run.mjs <scene|all> [--lang en|ja|all] --transcript [--write]\n" +
        `Recorded at ${COLUMNS}x${LINES}.\n`,
    );
    process.exitCode = sceneId ? 0 : 2;
    return;
  }
  if (!values.transcript) return shell(sceneId, values.lang);

  const scenes = sceneId === "all" ? Object.keys(SCENES) : [sceneId];
  const langs = values.lang === "all" ? LANGS : [values.lang];
  for (const id of scenes) {
    for (const lang of langs) {
      const text = await transcript(id, lang);
      if (values.write) {
        const repoRoot = join(import.meta.dirname, "..", "..");
        writeFileSync(transcriptPath(repoRoot, id, lang), text);
        process.stderr.write(`wrote docs/assets/demos/${id}.${lang}.txt\n`);
      } else {
        process.stdout.write(`${text}\n`);
      }
    }
  }
}

if (import.meta.main) await main();
