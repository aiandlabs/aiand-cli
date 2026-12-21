#!/usr/bin/env node
// Checks an installed package on a CI runner (administrator / passwordless
// sudo), and applies managed policy the way Group Policy, Intune or an MDM
// profile would land it on the machine:
//
//   node scripts/package-smoke.mjs <installed aiand> [--package msi|msix|pkg]
//
// 1. `aiand --version` is package.json's version; the package marker is there.
// 2. With no policy, `aiand status --json --local` reports no locks.
// 3. With the sample policy written to the machine location (HKLM on Windows,
//    /Library/Managed Preferences on macOS), every setting is locked by it.
// 4. With allowedAgents narrowed to one agent, opening another is refused.
// 5. An unknown setting in the machine policy stops the CLI (fails closed).
// The machine policy is removed again afterwards, pass or fail.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PACKAGE_MARKER } from "../dist/housekeeping/package-install.js";
import {
  MACOS_POLICY_PATH,
  MANAGED_POLICY_SETTINGS,
  WINDOWS_MACHINE_POLICY_KEY,
} from "../dist/policy.js";
import { POLICY_SETTINGS } from "./policy-templates.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

function windowsTool(name) {
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);
}

const machinePolicy = {
  win32: {
    source: WINDOWS_MACHINE_POLICY_KEY,
    write(settings) {
      const reg = windowsTool("reg.exe");
      for (const [name, value] of Object.entries(settings)) {
        const kind = MANAGED_POLICY_SETTINGS[name];
        const [type, data] =
          kind === "boolean"
            ? ["REG_DWORD", value ? "1" : "0"]
            : kind === "list"
              ? ["REG_MULTI_SZ", value.join("\\0")]
              : ["REG_SZ", value];
        execFileSync(
          reg,
          ["add", WINDOWS_MACHINE_POLICY_KEY, "/v", name, "/t", type, "/d", data, "/f"],
          {
            stdio: "inherit",
          },
        );
      }
    },
    clear() {
      spawnSync(windowsTool("reg.exe"), ["delete", WINDOWS_MACHINE_POLICY_KEY, "/f"], {
        stdio: "ignore",
      });
    },
  },
  darwin: {
    source: MACOS_POLICY_PATH,
    write(settings) {
      const dir = mkdtempSync(join(tmpdir(), "aiand-managed-"));
      try {
        const json = join(dir, "policy.json");
        writeFileSync(json, JSON.stringify(settings));
        execFileSync("/usr/bin/plutil", [
          "-convert",
          "xml1",
          json,
          "-o",
          join(dir, "policy.plist"),
        ]);
        execFileSync("sudo", ["-n", "/bin/mkdir", "-p", dirname(MACOS_POLICY_PATH)]);
        execFileSync("sudo", [
          "-n",
          "/usr/bin/install",
          "-o",
          "root",
          "-g",
          "wheel",
          "-m",
          "644",
          join(dir, "policy.plist"),
          MACOS_POLICY_PATH,
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    clear() {
      spawnSync("sudo", ["-n", "/bin/rm", "-f", MACOS_POLICY_PATH], { stdio: "ignore" });
    },
  },
}[process.platform];

function aiand(executable, home, args) {
  const result = spawnSync(executable, args, {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      AIAND_HOME: join(home, ".aiand"),
      AIAND_CONFIG_DIR: join(home, "config"),
      AIAND_SYSTEM_PROXY: "0",
      NO_COLOR: "1",
      CI: "1",
    },
  });
  if (result.error) throw result.error;
  return result;
}

/** `aiand status --json --local`'s locks. Signed out (as here), status exits 1 with full JSON. */
function statusLocks(executable, home) {
  const result = aiand(executable, home, ["status", "--json", "--local"]);
  assert.ok(
    result.status === 0 || result.status === 1,
    `status exited ${result.status}: ${result.stderr}`,
  );
  return JSON.parse(result.stdout).locks;
}

function main() {
  const [executable, ...rest] = process.argv.slice(2);
  const expectedPackage = rest[rest.indexOf("--package") + 1];
  if (!executable || machinePolicy === undefined) {
    throw new Error(
      "usage: package-smoke.mjs <installed aiand> [--package kind], on Windows or macOS",
    );
  }
  const home = mkdtempSync(join(tmpdir(), "aiand-package-smoke-"));
  try {
    const version = aiand(executable, home, ["--version"]);
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout.trim(), VERSION);
    console.log(`ok: ${executable} --version is ${VERSION}`);

    if (rest.includes("--package")) {
      const markerDir = rest.includes("--marker-dir")
        ? rest[rest.indexOf("--marker-dir") + 1]
        : dirname(executable);
      const marker = JSON.parse(readFileSync(join(markerDir, PACKAGE_MARKER), "utf8"));
      assert.deepEqual(marker, { package: expectedPackage, version: VERSION });
      console.log(`ok: ${PACKAGE_MARKER} says ${expectedPackage} ${VERSION}`);
    }

    machinePolicy.clear();
    assert.deepEqual(statusLocks(executable, home), {});
    console.log("ok: no machine policy, no locks");

    const sample = Object.fromEntries(POLICY_SETTINGS.map((s) => [s.name, s.example]));
    machinePolicy.write(sample);
    const locks = statusLocks(executable, home);
    assert.deepEqual(Object.keys(locks).sort(), Object.keys(MANAGED_POLICY_SETTINGS).sort());
    for (const source of Object.values(locks)) assert.equal(source, machinePolicy.source);
    console.log(`ok: every setting locked by ${machinePolicy.source}`);

    machinePolicy.clear();
    machinePolicy.write({ allowedAgents: ["opencode"] });
    const refused = aiand(executable, home, ["codex", "--", "--version"]);
    assert.notEqual(refused.status, 0, "codex open must be refused");
    assert.match(refused.stderr, /does not allow agent "codex"/);
    console.log("ok: allowedAgents refuses an open for an agent it does not list");

    machinePolicy.clear();
    machinePolicy.write({ notASetting: "x" });
    const closed = aiand(executable, home, ["status", "--json", "--local"]);
    assert.notEqual(closed.status, 0, "an unknown policy setting must stop the CLI");
    assert.match(closed.stderr, /unknown "notASetting" setting/);
    console.log("ok: an unknown machine policy setting fails closed");
  } finally {
    machinePolicy.clear();
    rmSync(home, { recursive: true, force: true });
  }
}

if (!existsSync(join(ROOT, "dist", "policy.js"))) {
  console.error("package-smoke: run npm run build first");
  process.exitCode = 1;
} else {
  try {
    main();
  } catch (error) {
    console.error(`package-smoke: ${error instanceof Error ? error.stack : String(error)}`);
    process.exitCode = 1;
  }
}
