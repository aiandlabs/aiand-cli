import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { parseJsonc } from "../dist/agents/managed-file.js";
import {
  CLOSED_URL,
  catalogModel,
  harnessEnv,
  hermeticPath,
  plantWindowsTools,
  runCli,
  seedCatalogCache,
  systemRootEnv,
  withTestEnv,
} from "./helpers.mjs";

const MAIN = "meta/muse-spark-open";
const CATALOG = [catalogModel(MAIN)];
const PRELOAD = `--import=${pathToFileURL(join(import.meta.dirname, "fake-platform.mjs")).href}`;
const MACHINE_POLICY = "HKLM\\Software\\Policies\\aiand\\cli";
const USER_POLICY = "HKCU\\Software\\Policies\\aiand\\cli";

// A loopback-only Claude Code stand-in that models the request classes whose
// switches this adapter owns. The positive-control escape proves every class
// is observable; it is test-only and never changes the files aiand writes.
const CLAUDE_TRAFFIC_STUB = `
const fs = await import("node:fs");
const path = await import("node:path");
const capture = process.env.AIAND_CAPTURE;
const args = process.argv.slice(2);
const read = (file) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; }
};
const at = args.indexOf("--settings");
const overlay = at === -1 ? {} : read(args[at + 1]);
const user = read(path.join(process.env.HOME, ".claude", "settings.json"));
const settings = {
  ...user,
  ...overlay,
  env: { ...process.env, ...(user.env ?? {}), ...(overlay.env ?? {}) },
  permissions: { ...(user.permissions ?? {}), ...(overlay.permissions ?? {}) },
};
if (!capture) throw new Error("missing fixture capture path");
const observed = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC };
for (const key of ["AIAND_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
  if (Object.hasOwn(process.env, key)) observed[key] = "present";
}
fs.writeFileSync(capture + ".env.json", JSON.stringify(observed));
if (at !== -1) {
  fs.writeFileSync(capture + ".settings_path", args[at + 1]);
  fs.copyFileSync(args[at + 1], capture + ".settings.json");
}
if (!process.env.AIAND_TEST_TRAFFIC_URL) process.exit(42);
const call = async (url, method = "GET") => {
  const response = await fetch(url, { method });
  const body = await response.text();
  if (!response.ok || body !== new URL(url).pathname) throw new Error("failed " + url + ": " + body);
};
const positive = process.env.AIAND_TEST_TRAFFIC_POSITIVE === "1";
const anthropic = process.env.AIAND_TEST_TRAFFIC_URL;
const traffic = settings.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
if (positive || traffic === undefined || traffic === "") {
  await call(anthropic + "/anthropic/event");
  await call(anthropic + "/anthropic/event-log");
}
if (!settings.permissions.allow?.includes("WebFetch(domain:127.0.0.1)")) {
  throw new Error("local WebFetch URL permission missing");
}
if (positive || settings.skipWebFetchPreflight !== true) {
  await call(anthropic + "/anthropic/webfetch-preflight");
}
await call(anthropic + "/target/page");
await call(settings.env.ANTHROPIC_BASE_URL + "/v1/messages", "POST");
`;

let rootDir;
withTestEnv("aiand-claude-traffic-", (dir) => {
  rootDir = dir;
});

function trafficFixture({ policyReg = {}, baseUrl = CLOSED_URL, extraEnv = {} } = {}) {
  const box = mkdtempSync(join(rootDir, "case-"));
  const home = join(box, "home");
  const cfg = join(box, "cfg");
  const bin = join(box, "bin");
  const capture = join(box, "capture");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  seedCatalogCache(cfg, {
    baseUrl,
    models: CATALOG,
    apiKey: "sk-test-nosandbox",
  });

  plantWindowsTools(bin, {
    [process.platform === "win32" ? "claude.exe" : "claude"]: CLAUDE_TRAFFIC_STUB,
  });
  if (process.platform !== "win32") {
    for (const tool of ["bwrap", "socat"]) {
      writeFileSync(join(bin, tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
  }
  const sysroot = join(box, "sysroot");
  const machineOut =
    policyReg.machine === undefined
      ? null
      : `\r\n${MACHINE_POLICY}\r\n${policyReg.machine.join("\r\n")}\r\n`;
  const userOut =
    policyReg.user === undefined
      ? null
      : `\r\n${USER_POLICY}\r\n${policyReg.user.join("\r\n")}\r\n`;
  plantWindowsTools(sysroot, {
    "System32/reg.exe": `
const hive = process.argv[3];
if (hive === ${JSON.stringify(USER_POLICY)}) {
  const out = ${JSON.stringify(userOut)};
  if (out === null) process.exit(1);
  process.stdout.write(out);
  process.exit(0);
}
if (hive === ${JSON.stringify(MACHINE_POLICY)}) {
  const out = ${JSON.stringify(machineOut)};
  if (out === null) process.exit(1);
  process.stdout.write(out);
  process.exit(0);
}
process.exit(2);
`,
    ...(process.platform === "win32"
      ? {
          "System32/whoami.exe": `process.stdout.write('"host\\\\me","S-1-5-21-111-222-333-1001"\\r\\n');`,
          "System32/icacls.exe": `
const [target, ...args] = process.argv.slice(2);
if (args.length === 0) process.stdout.write(target + " S-1-5-21-111-222-333-1001:(OI)(CI)(F)\\r\\n\\r\\n");
`,
        }
      : {}),
  });
  const policyEnv = {
    AIAND_TEST_POLICY_PLATFORM: "win32",
    SystemRoot: process.env.SystemRoot,
    ...systemRootEnv(sysroot),
  };

  const pathDirs = [bin, dirname(process.execPath), "/usr/bin", "/bin"];
  const pathValue =
    process.platform === "win32"
      ? `${bin}${delimiter}${process.env.PATH ?? ""}`
      : hermeticPath(...pathDirs);

  const rawEnv = {
    ...harnessEnv(),
    HOME: home,
    USERPROFILE: home,
    AIAND_HOME: home,
    AIAND_CONFIG_DIR: cfg,
    AIAND_API_KEY: "sk-test-nosandbox",
    AIAND_BASE_URL: baseUrl,
    AIAND_AUTH_URL: baseUrl,
    AIAND_ALLOW_KEY_TO: baseUrl,
    AIAND_CAPTURE: capture,
    NO_COLOR: "1",
    PATH: pathValue,
    ...(process.platform === "win32" ? { PATHEXT: ".EXE" } : {}),
    ...policyEnv,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, PRELOAD].filter(Boolean).join(" "),
    ...extraEnv,
  };
  const env = Object.fromEntries(Object.entries(rawEnv).filter(([, v]) => v !== undefined));

  return {
    box,
    home,
    env,
    readEnv: () => JSON.parse(readFileSync(`${capture}.env.json`, "utf8")),
    readSettingsPath: () => readFileSync(`${capture}.settings_path`, "utf8").trim(),
    readSettings: () => JSON.parse(readFileSync(`${capture}.settings.json`, "utf8")),
    cleanup: () => rmSync(box, { recursive: true, force: true }),
  };
}

// #383
describe("claude traffic controls through built CLI", () => {
  const TRAFFIC_KEY = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC";
  const userSettingsPath = (fx) => join(fx.home, ".claude", "settings.json");

  test("claude launch commands default traffic controls and honor explicit user settings under every managed telemetry value", async () => {
    for (const telemetry of [undefined, true, false]) {
      const policyReg =
        telemetry === undefined
          ? {}
          : { machine: [`    telemetry    REG_DWORD    0x${telemetry ? "1" : "0"}`] };
      for (const traffic of [undefined, "", "user-conflict"]) {
        const fx = trafficFixture({
          policyReg,
          extraEnv: traffic === undefined ? {} : { [TRAFFIC_KEY]: traffic },
        });
        try {
          mkdirSync(dirname(userSettingsPath(fx)), { recursive: true });
          const before = `${JSON.stringify(
            {
              theme: "dark",
              env: {
                KEEP: "user-value",
                ...(traffic === undefined ? {} : { [TRAFFIC_KEY]: traffic }),
              },
              skipWebFetchPreflight: false,
            },
            null,
            2,
          )}\n`;
          writeFileSync(userSettingsPath(fx), before);
          for (const argv of [
            ["claude", "-p", "hi"],
            ["run-agent", "claude", "--", "-p", "hi"],
          ]) {
            const label = `telemetry=${String(telemetry)}, traffic=${String(traffic)}, ${argv.join(" ")}`;
            const res = await runCli(argv, { env: fx.env, cwd: fx.box });
            assert.equal(res.code, 42, `${label}: ${res.stderr}`);
            assert.equal(fx.readEnv()[TRAFFIC_KEY], traffic, `${label}: spawned child env`);
            assert.equal(Object.hasOwn(fx.readEnv(), "AIAND_API_KEY"), false);
            assert.equal(Object.hasOwn(fx.readEnv(), "ANTHROPIC_AUTH_TOKEN"), false);
            const settings = fx.readSettings();
            assert.equal(
              settings.env[TRAFFIC_KEY],
              traffic === "" ? undefined : "1",
              `${label}: overlay env`,
            );
            assert.equal(settings.skipWebFetchPreflight, undefined, `${label}: overlay preflight`);
            assert.equal(existsSync(fx.readSettingsPath()), false, `${label}: overlay cleanup`);
            assert.equal(readFileSync(userSettingsPath(fx), "utf8"), before, label);
          }
        } finally {
          fx.cleanup();
        }
      }
    }
  });

  test("claude on and off default and restore traffic settings through dist/index.js", async () => {
    for (const [traffic, preflight] of [
      [undefined, undefined],
      ["", false],
      ["user-conflict", true],
    ]) {
      const fx = trafficFixture({ policyReg: {} });
      try {
        const original = {
          theme: "dark",
          env: {
            KEEP: "user-value",
            ...(traffic === undefined ? {} : { [TRAFFIC_KEY]: traffic }),
          },
          ...(preflight === undefined ? {} : { skipWebFetchPreflight: preflight }),
          permissions: {
            allow: ["WebFetch(domain:docs.example.com)"],
            deny: ["Bash(git status:*)"],
          },
        };
        mkdirSync(dirname(userSettingsPath(fx)), { recursive: true });
        writeFileSync(
          userSettingsPath(fx),
          `{// keep this JSONC comment\n${JSON.stringify(original, null, 2).slice(1)}`,
        );
        for (let run = 0; run < 2; run++) {
          const on = await runCli(["claude", "on"], { env: fx.env, cwd: fx.box });
          assert.equal(on.code, 0, on.stderr);
          const wiredText = readFileSync(userSettingsPath(fx), "utf8");
          const wired = parseJsonc(wiredText);
          assert.equal(wired.env[TRAFFIC_KEY], traffic === "" ? "" : "1");
          assert.equal(wired.skipWebFetchPreflight, preflight !== false);
          assert.match(wiredText, /keep this JSONC comment/);
        }
        const off = await runCli(["claude", "off"], {
          env: { ...fx.env, AIAND_CLAUDE_RELOAD_MS: "0" },
          cwd: fx.box,
        });
        assert.equal(off.code, 0, off.stderr);
        const restoredText = readFileSync(userSettingsPath(fx), "utf8");
        assert.deepEqual(parseJsonc(restoredText), original);
        assert.match(restoredText, /keep this JSONC comment/);
      } finally {
        fx.cleanup();
      }
    }
  });

  test("claude launch separates user-enabled background and preflight traffic from URL fetches and inference", async () => {
    const seen = [];
    const server = createServer((request, response) => {
      seen.push(request.url);
      request.resume();
      request.on("end", () => {
        const fixtureRequest =
          request.url?.startsWith("/anthropic/") ||
          request.url === "/target/page" ||
          request.url === "/v1/messages";
        response.writeHead(200, {
          "content-type": fixtureRequest ? "text/plain" : "application/json",
        });
        response.end(
          fixtureRequest
            ? request.url
            : request.url === "/v1/models"
              ? JSON.stringify({ object: "list", data: CATALOG })
              : "{}",
        );
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const fx = trafficFixture({
      baseUrl,
      policyReg: {},
      extraEnv: { AIAND_TEST_TRAFFIC_URL: baseUrl },
    });
    const paths = {
      event: "/anthropic/event",
      eventLog: "/anthropic/event-log",
      preflight: "/anthropic/webfetch-preflight",
      target: "/target/page",
      inference: "/v1/messages",
    };
    const count = (path) => seen.filter((seenPath) => seenPath === path).length;
    try {
      mkdirSync(dirname(userSettingsPath(fx)), { recursive: true });
      const before = `${JSON.stringify(
        {
          env: { [TRAFFIC_KEY]: "" },
          skipWebFetchPreflight: false,
          permissions: { allow: ["WebFetch(domain:127.0.0.1)"] },
        },
        null,
        2,
      )}\n`;
      writeFileSync(userSettingsPath(fx), before);

      const positive = await runCli(["claude", "-p", "hi"], {
        env: { ...fx.env, AIAND_TEST_TRAFFIC_POSITIVE: "1" },
        cwd: fx.box,
      });
      assert.equal(positive.code, 0, positive.stderr);
      for (const path of Object.values(paths)) {
        assert.equal(count(path), 1, `positive control records ${path}`);
      }

      for (const argv of [
        ["claude", "-p", "hi"],
        ["run-agent", "claude", "--", "-p", "hi"],
      ]) {
        seen.length = 0;
        const res = await runCli(argv, {
          env: { ...fx.env, AIAND_TEST_TRAFFIC_POSITIVE: "0" },
          cwd: fx.box,
        });
        assert.equal(res.code, 0, `${argv.join(" ")}: ${res.stderr}`);
        assert.equal(
          count(paths.event),
          1,
          `${argv.join(" ")}: explicit user choice permits event request`,
        );
        assert.equal(
          count(paths.eventLog),
          1,
          `${argv.join(" ")}: explicit user choice permits event-log request`,
        );
        assert.equal(
          count(paths.preflight),
          1,
          `${argv.join(" ")}: explicit user choice permits Anthropic preflight`,
        );
        assert.equal(count(paths.target), 1, `${argv.join(" ")}: permitted target-URL fetch`);
        assert.equal(count(paths.inference), 1, `${argv.join(" ")}: inference request`);
        assert.equal(fx.readEnv()[TRAFFIC_KEY], undefined);
        assert.equal(fx.readSettings().env[TRAFFIC_KEY], undefined);
        assert.equal(fx.readSettings().skipWebFetchPreflight, undefined);
        assert.equal(existsSync(fx.readSettingsPath()), false, "overlay cleanup");
        assert.equal(readFileSync(userSettingsPath(fx), "utf8"), before);
      }
    } finally {
      fx.cleanup();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
