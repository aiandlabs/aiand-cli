// Run the real Sakana Code CLI against the loopback gateway. No account needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditRequestLog, startSmokeDouble } from "./smoke-double.mjs";

// Exercise the real shell sandbox. Report only a marker, never the key.
const toolCall = {
  name: "bash",
  arguments: JSON.stringify({
    command:
      'test -z "$AIAND_SAKANA_SESSION_TOKEN$SAKANA_API_KEY$AIAND_API_KEY$AIAND_SECRET_STORE_MASTER_KEY" && test ! -e "$SAKANA_HOME/credentials.json" && echo credentials_absent',
  }),
};

for (const mode of ["read-only", "workspace-write"]) {
  const home = mkdtempSync(join(tmpdir(), "aiand-sakana-smoke-"));
  const workspace = join(home, "project");
  const logPath = join(home, "requests.jsonl");
  const output = join(workspace, "answer.txt");
  const model = "zai-org/glm-5.3";
  const key = "sk-smoke-sakana";
  let gateway;
  try {
    mkdirSync(workspace);
    gateway = await startSmokeDouble(home, { logPath, logAuthorization: true, toolCall });
    execFileSync(
      process.execPath,
      [
        join(import.meta.dirname, "../dist/index.js"),
        "sakana",
        "exec",
        "--model",
        model,
        "--permission-mode",
        mode,
        "-o",
        output,
        "Say hi",
      ],
      {
        cwd: workspace,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          AIAND_CONFIG_DIR: join(home, "config"),
          AIAND_API_KEY: key,
          AIAND_BASE_URL: gateway.baseUrl,
          AIAND_ALLOW_KEY_TO: gateway.baseUrl,
          AIAND_SYSTEM_PROXY: "0",
          SAKANA_BASE_URL: "http://127.0.0.1:9",
          SAKANA_API_KEY: "wrong-key",
          SAKANA_MODEL: "wrong-model",
        },
        timeout: 60_000,
      },
    );
    const requests = auditRequestLog(logPath, {
      expectedModel: model,
      expectedPath: "/v1/responses",
    });
    for (const row of requests) assert.equal(row.authorization, `Bearer ${key}`);
    assert.equal(requests.length, 2);
    assert.match(requests[1].toolOutput, /credentials_absent/);
    assert.equal(readFileSync(output, "utf8").trim(), `echo:${model}:effort=max`);
    // The temporary SAKANA_HOME has been removed. The transcript should
    // still be in the project, separate from the user's session index.
    const sessions = join(workspace, ".sakana", "sessions");
    const transcript = readdirSync(sessions).find(
      (name) => name.endsWith(".jsonl") && !name.endsWith(".events.jsonl"),
    );
    assert.ok(transcript, "missing workspace transcript after exit");
    assert.match(readFileSync(join(sessions, transcript), "utf8"), /Say hi/);
    console.log(`PASS Sakana Code keeps the ${mode} transcript in the workspace after exit`);
    console.log(
      `PASS Sakana Code uses the ai& model and effort and keeps the key out of ${mode} shell commands`,
    );
  } finally {
    gateway?.child.kill();
    rmSync(home, { recursive: true, force: true });
  }
}
