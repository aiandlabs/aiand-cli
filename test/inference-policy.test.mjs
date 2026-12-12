import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { describe } from "node:test";
import { pathToFileURL } from "node:url";
import {
  cliEnv,
  FAKE_API_KEY,
  hermeticPath,
  plantWindowsTools,
  runCli,
  startMockGateway,
  systemRootEnv,
  withTestEnv,
} from "./helpers.mjs";

const box = withTestEnv("aiand-inference-policy-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "config");
  process.env.AIAND_KEY_STORAGE = "plaintext";
  process.env.CI = "1";
  process.env.NO_COLOR = "1";
  delete process.env.AIAND_API_KEY;
  delete process.env.AIAND_AUTH_URL;
  delete process.env.AIAND_BASE_URL;
  delete process.env.AIAND_PROFILE;
});

const WINDOWS_USER_POLICY_KEY = "HKCU\\Software\\Policies\\aiand\\cli";
const WINDOWS_MACHINE_POLICY_KEY = "HKLM\\Software\\Policies\\aiand\\cli";
const FAKE_PLATFORM_PRELOAD = `--import=${
  pathToFileURL(join(import.meta.dirname, "fake-platform.mjs")).href
}`;
const FAKE_TTY_PRELOAD = `--import=${pathToFileURL(join(import.meta.dirname, "fake-tty.mjs")).href}`;

const ordinaryFooter = "m/run-metrics  ·  7 in / 2 out  ·  req-run-metrics";
const metricsFooter =
  "m/run-metrics  ·  7 in / 2 out  ·  0.000018 USD  ·  850ms  ·  req-run-metrics";

function sandbox(prefix) {
  return mkdtempSync(join(box.dir, prefix));
}

function windowsInferenceCli({ root, baseUrl, policy = "absent", allowedModels, tty = false }) {
  const home = join(root, "home");
  const cfg = join(root, "config");
  const sysroot = join(root, "sysroot");
  mkdirSync(home, { recursive: true });
  mkdirSync(cfg, { recursive: true });

  const registryType = policy === "wrong-type" ? "REG_SZ" : "REG_DWORD";
  const registryValue = policy === "true" ? "0x1" : "0x0";
  const values = [
    ...(policy === "absent" ? [] : [`    telemetry    ${registryType}    ${registryValue}`]),
    ...(allowedModels === undefined
      ? []
      : [`    allowedModels    REG_MULTI_SZ    ${allowedModels.join("\\0")}`]),
  ];
  const machineOutput = `\r\n${WINDOWS_MACHINE_POLICY_KEY}\r\n${values.join("\r\n")}\r\n`;
  plantWindowsTools(sysroot, {
    "System32/reg.exe": `
const hive = process.argv[3];
if (hive === ${JSON.stringify(WINDOWS_USER_POLICY_KEY)}) process.exit(1);
if (hive === ${JSON.stringify(WINDOWS_MACHINE_POLICY_KEY)}) {
  if (${JSON.stringify(policy === "unreadable")}) process.exit(2);
  if (${JSON.stringify(policy === "absent" && allowedModels === undefined)}) process.exit(1);
  process.stdout.write(${JSON.stringify(machineOutput)});
  process.exit(0);
}
process.exit(2);
`,
  });

  const env = cliEnv({
    AIAND_ALLOW_KEY_TO: new URL(baseUrl).origin,
    AIAND_API_KEY: FAKE_API_KEY,
    AIAND_AUTH_URL: undefined,
    AIAND_BASE_URL: baseUrl,
    AIAND_CONFIG_DIR: cfg,
    AIAND_HOME: home,
    AIAND_KEY_STORAGE: "plaintext",
    AIAND_PROFILE: undefined,
    AIAND_TEST_ALLOW_NETWORK: undefined,
    AIAND_TEST_FAKE_TTY_STDIN: tty ? "1" : undefined,
    AIAND_TEST_PLATFORM: "win32",
    CI: "1",
    HOME: home,
    NO_COLOR: "1",
    NODE_OPTIONS: [process.env.NODE_OPTIONS, FAKE_PLATFORM_PRELOAD, tty ? FAKE_TTY_PRELOAD : ""]
      .filter(Boolean)
      .join(" "),
    PATH: hermeticPath(dirname(process.execPath)),
    USERPROFILE: home,
    ...systemRootEnv(sysroot),
  });
  return { env };
}

function requests(log) {
  if (!existsSync(log)) return [];
  const text = readFileSync(log, "utf8").trim();
  return text === "" ? [] : text.split("\n").map((line) => JSON.parse(line));
}

function completionRequests(log) {
  return requests(log).filter((request) => request.path.endsWith("/v1/chat/completions"));
}

function runInference(env, args = []) {
  return runCli(["run", "-m", "m/run-metrics", ...args, "hi"], {
    env,
    stdin: "ignore",
  });
}

const expectedCompletion = {
  version: 1,
  id: "chatcmpl-run-metrics",
  object: "chat.completion",
  created: 1700000000,
  model: "m/run-metrics",
  choices: [
    {
      index: 0,
      message: {
        role: "assistant",
        content: "Metrics answer",
        reasoning_content: "Reasoning.",
      },
      finish_reason: "stop",
    },
  ],
  usage: {
    prompt_tokens: 7,
    completion_tokens: 2,
    total_tokens: 9,
    prompt_tokens_details: { cached_tokens: 0 },
  },
  cost: 0.000018,
  currency: "usd",
  inference_ms: 850,
};

describe("managed telemetry inference policy through dist/index.js", { concurrency: 1 }, () => {
  test("managed telemetry false omits X-Aiand-Metrics from streaming and non-streaming aiand run through dist/index.js", async () => {
    const root = sandbox("telemetry-false-run-");
    const log = join(root, "gateway.log");
    const gateway = await startMockGateway({ args: ["--log", log] });
    try {
      const cli = windowsInferenceCli({
        root,
        baseUrl: `${gateway.url}/stub/run-metrics-none`,
        policy: "false",
      });
      for (const args of [[], ["--no-stream"]]) {
        const result = await runInference(cli.env, args);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.stdout, "Metrics answer\n");
        assert.equal(result.stderr.trim(), ordinaryFooter);
        assert.doesNotMatch(result.stderr, /0\.000018|\busd\b|850ms|Cancelled\./i);
      }

      const completions = completionRequests(log);
      assert.equal(completions.length, 2);
      for (const request of completions) assert.equal(request["x-aiand-metrics"], null);
    } finally {
      await gateway.stop();
    }
  });

  test("managed telemetry absent or true preserves opt-in headers and run metrics through dist/index.js", async () => {
    for (const policy of ["absent", "true"]) {
      const root = sandbox(`telemetry-${policy}-run-`);
      const log = join(root, "gateway.log");
      const gateway = await startMockGateway({ args: ["--log", log] });
      try {
        const cli = windowsInferenceCli({
          root,
          baseUrl: `${gateway.url}/stub/run-metrics`,
          policy,
        });
        for (const args of [[], ["--no-stream"]]) {
          const result = await runInference(cli.env, args);
          assert.equal(result.code, 0, result.stderr);
          assert.equal(result.stdout, "Metrics answer\n");
          assert.equal(result.stderr.trim(), metricsFooter);
        }

        const documents = [];
        for (const args of [["--json"], ["--no-stream", "--json"]]) {
          const result = await runInference(cli.env, args);
          assert.equal(result.code, 0, result.stderr);
          assert.equal(result.stderr, "");
          documents.push(JSON.parse(result.stdout));
        }
        for (const document of documents) assert.deepEqual(document, expectedCompletion);
        assert.deepEqual(documents[0], documents[1]);

        const completions = completionRequests(log);
        assert.equal(completions.length, 4);
        for (const request of completions) assert.equal(request["x-aiand-metrics"], "true");
      } finally {
        await gateway.stop();
      }
    }
  });

  test("managed telemetry false applies to aiand chat through dist/index.js", async () => {
    const root = sandbox("telemetry-false-chat-");
    const log = join(root, "gateway.log");
    const gateway = await startMockGateway({ args: ["--log", log] });
    try {
      const cli = windowsInferenceCli({
        root,
        baseUrl: `${gateway.url}/stub/run-metrics`,
        policy: "false",
        tty: true,
      });
      const result = await runCli(["chat", "-m", "m/run-metrics"], {
        env: cli.env,
        input: "hi\n/exit\n",
      });

      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /ai& chat -- model m\/run-metrics\./);
      assert.ok(result.stdout.includes("Metrics answer"), result.stdout);
      assert.match(result.stdout, /Bye\. 7 in \/ 2 out this session\./);
      const completions = completionRequests(log);
      assert.equal(completions.length, 1);
      assert.equal(completions[0]["x-aiand-metrics"], null);
    } finally {
      await gateway.stop();
    }
  });

  test("unreadable or malformed managed policy fails closed before inference without disabling aiand usage through dist/index.js", async () => {
    for (const policy of ["unreadable", "wrong-type"]) {
      const root = sandbox(`telemetry-${policy}-`);
      const log = join(root, "gateway.log");
      const gateway = await startMockGateway({ args: ["--log", log] });
      try {
        const cli = windowsInferenceCli({
          root,
          baseUrl: `${gateway.url}/stub/run-metrics`,
          policy,
        });
        const run = await runInference(cli.env);
        const expectedError =
          policy === "unreadable"
            ? `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" could not be read with reg.exe.`
            : `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" has an invalid "telemetry" setting.`;
        assert.equal(run.code, 1, run.stderr);
        assert.ok(run.stderr.includes(expectedError), run.stderr);
        assert.deepEqual(completionRequests(log), []);

        const usage = await runCli(["usage", "--metrics", "--json"], {
          env: cli.env,
          stdin: "ignore",
        });
        assert.equal(usage.code, 0, usage.stderr);
        assert.deepEqual(JSON.parse(usage.stdout), { version: 1, metrics: [] });
        assert.equal(usage.stderr, "");
        assert.deepEqual(
          requests(log).map((request) => ({ method: request.method, path: request.path })),
          [{ method: "GET", path: "/stub/run-metrics/analytics/metrics" }],
        );
      } finally {
        await gateway.stop();
      }
    }
  });
});

describe("managed allowedModels inference policy through dist/index.js", { concurrency: 1 }, () => {
  test("managed allowedModels permits only listed aiand run models and rejects native through dist/index.js", async () => {
    const root = sandbox("allowed-models-run-explicit-");
    const log = join(root, "gateway.log");
    const gateway = await startMockGateway({ args: ["--log", log] });
    try {
      const cli = windowsInferenceCli({
        root,
        baseUrl: `${gateway.url}/stub/run-metrics`,
        allowedModels: ["m/run-metrics", "native"],
      });

      const allowed = await runInference(cli.env);
      assert.equal(allowed.code, 0, allowed.stderr);

      for (const model of ["other/model", "native"]) {
        const rejected = await runCli(["run", "--no-stream", "-m", model, "hi"], {
          env: cli.env,
          stdin: "ignore",
        });
        assert.equal(rejected.code, 1, rejected.stderr);
        assert.ok(
          rejected.stderr.includes(
            `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" does not allow model "${model}" to be written.`,
          ),
          rejected.stderr,
        );
      }

      assert.deepEqual(
        completionRequests(log).map((request) => request.model),
        ["m/run-metrics"],
      );
    } finally {
      await gateway.stop();
    }
  });

  test("managed allowedModels rejects a native configured-profile fallback when the catalog is unreachable through dist/index.js", async () => {
    const root = sandbox("allowed-models-native-offline-");
    const log = join(root, "gateway.log");
    const gateway = await startMockGateway({ args: ["--log", log] });
    try {
      for (const command of ["run", "chat"]) {
        const commandRoot = sandbox(`allowed-models-native-offline-${command}-`);
        const cli = windowsInferenceCli({
          root: commandRoot,
          baseUrl: `${gateway.url}/stub/catalog-down`,
          allowedModels: ["native"],
          tty: command === "chat",
        });
        writeFileSync(
          join(commandRoot, "config", "config.json"),
          `${JSON.stringify({
            profile: "default",
            profiles: { default: { model: "native" } },
          })}\n`,
        );

        const result =
          command === "run"
            ? await runCli(["run", "--no-stream", "--json", "hi"], {
                env: cli.env,
                stdin: "ignore",
              })
            : await runCli(["chat"], {
                env: cli.env,
                input: "hi\n/exit\n",
              });
        assert.equal(result.code, 1, result.stderr);
        assert.ok(
          result.stderr.includes(
            `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" does not allow model "native" to be written.`,
          ),
          result.stderr,
        );
      }
      assert.deepEqual(completionRequests(log), []);
    } finally {
      await gateway.stop();
    }
  });

  test("managed allowedModels constrains default model resolution for aiand run and chat through dist/index.js", async () => {
    const root = sandbox("allowed-models-default-");
    const log = join(root, "gateway.log");
    const gateway = await startMockGateway({ args: ["--log", log] });
    try {
      const runCliFixture = windowsInferenceCli({
        root,
        baseUrl: `${gateway.url}/stub/run-metrics`,
        allowedModels: ["zai-org/glm-5.3"],
      });
      const run = await runCli(["run", "--no-stream", "--json", "hi"], {
        env: runCliFixture.env,
        stdin: "ignore",
      });
      assert.equal(run.code, 0, run.stderr);
      assert.equal(JSON.parse(run.stdout).model, "zai-org/glm-5.3");

      const chatCliFixture = windowsInferenceCli({
        root,
        baseUrl: `${gateway.url}/stub/run-metrics`,
        allowedModels: ["zai-org/glm-5.3"],
        tty: true,
      });
      const chat = await runCli(["chat"], {
        env: chatCliFixture.env,
        input: "hi\n/exit\n",
      });
      assert.equal(chat.code, 0, chat.stderr);
      assert.match(chat.stdout, /ai& chat -- model zai-org\/glm-5\.3\./);
      assert.doesNotMatch(chat.stdout, /model meta\/muse-spark-open/);
      assert.deepEqual(
        completionRequests(log).map((request) => request.model),
        ["zai-org/glm-5.3", "zai-org/glm-5.3"],
      );
    } finally {
      await gateway.stop();
    }

    for (const { label, allowedModels } of [
      { label: "empty", allowedModels: [] },
      { label: "no-match", allowedModels: ["not/in-catalog"] },
    ]) {
      const root = sandbox(`allowed-models-${label}-default-`);
      const log = join(root, "gateway.log");
      const gateway = await startMockGateway({ args: ["--log", log] });
      try {
        const expectedError = `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" does not allow any model in the signed-in catalog.`;
        const runCliFixture = windowsInferenceCli({
          root,
          baseUrl: gateway.url,
          allowedModels,
        });
        const run = await runCli(["run", "--no-stream", "--json", "hi"], {
          env: runCliFixture.env,
          stdin: "ignore",
        });
        assert.equal(run.code, 1, run.stderr);
        assert.ok(run.stderr.includes(expectedError), run.stderr);

        const chatCliFixture = windowsInferenceCli({
          root,
          baseUrl: `${gateway.url}/stub/run-metrics`,
          allowedModels,
          tty: true,
        });
        const chat = await runCli(["chat"], {
          env: chatCliFixture.env,
          input: "hi\n/exit\n",
        });
        assert.equal(chat.code, 1, chat.stderr);
        assert.ok(chat.stderr.includes(expectedError), chat.stderr);
        assert.deepEqual(completionRequests(log), []);
      } finally {
        await gateway.stop();
      }
    }
  });

  test("managed allowedModels rejects aiand chat -m and /model changes without sending or switching through dist/index.js", async () => {
    const root = sandbox("allowed-models-chat-model-");
    const log = join(root, "gateway.log");
    const gateway = await startMockGateway({ args: ["--log", log] });
    try {
      const rejectedCli = windowsInferenceCli({
        root,
        baseUrl: `${gateway.url}/stub/run-metrics`,
        allowedModels: ["m/run-metrics", "native"],
        tty: true,
      });
      const rejected = await runCli(["chat", "-m", "other/model"], {
        env: rejectedCli.env,
        input: "hi\n/exit\n",
      });
      assert.equal(rejected.code, 1, rejected.stderr);
      assert.ok(
        rejected.stderr.includes(
          `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" does not allow model "other/model" to be written.`,
        ),
        rejected.stderr,
      );
      assert.deepEqual(completionRequests(log), []);

      const sessionRoot = sandbox("allowed-models-chat-session-");
      const sessionCli = windowsInferenceCli({
        root: sessionRoot,
        baseUrl: `${gateway.url}/stub/run-metrics`,
        allowedModels: ["m/run-metrics", "native"],
        tty: true,
      });
      const session = await runCli(["chat", "-m", "m/run-metrics"], {
        env: sessionCli.env,
        input: "/model other/model\n/model native\n/model\nafter rejections\n/exit\n",
      });
      assert.equal(session.code, 0, session.stderr);
      for (const model of ["other/model", "native"]) {
        assert.ok(
          session.stderr.includes(
            `Managed policy "${WINDOWS_MACHINE_POLICY_KEY}" does not allow model "${model}" to be written.`,
          ),
          session.stderr,
        );
      }
      assert.match(session.stdout, /Model is m\/run-metrics\./);
      assert.doesNotMatch(session.stdout, /Model set to (?:other\/model|native)\./);
      assert.match(session.stdout, /Bye\. 7 in \/ 2 out this session\./);
      const completions = completionRequests(log);
      assert.equal(completions.length, 1);
      assert.equal(completions[0].model, "m/run-metrics");
      assert.equal(completions[0].prompt, "after rejections");
    } finally {
      await gateway.stop();
    }
  });
});
