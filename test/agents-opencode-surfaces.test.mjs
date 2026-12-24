// OpenCode ships as two programs that read one opencode.json: the terminal
// `opencode` (1.x `opencode-ai`, 2.x `@opencode/cli`) and OpenCode Desktop,
// which shares 2.x's background service. These tests pin what aiand does
// for each: where the config lives, which line a binary is, when a launch
// needs a private server, and what `open`/`status` say with only the app.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { describe, test } from "node:test";
import {
  CLOSED_URL,
  catalogModel,
  cliEnv,
  enableInput,
  FAKE_API_KEY,
  hermeticPath,
  plantStub,
  runCli,
  seedCatalogCache,
  withEnv,
  withTestEnv,
} from "./helpers.mjs";

const box = withTestEnv("aiand-oc-surfaces-", (dir) => {
  delete process.env.OPENCODE_CONFIG_CONTENT;
  delete process.env.OPENCODE_DISABLE_MODELS_FETCH;
  delete process.env.OPENCODE_MODELS_URL;
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  mkdirSync(process.env.AIAND_HOME, { recursive: true });
});

const surfaces = await import("../dist/agents/opencode/surfaces.js");
const { opencodeAdapter } = await import("../dist/agents/opencode/adapter.js");
const { recordAddedState } = await import("../dist/agents/snapshot.js");
const { agentHelp } = await import("../dist/commands/agent.js");

const posix = process.platform !== "win32";

/** A fake npm global install of `pkg`@`version` whose bin must never run. */
function npmInstall(root, pkg, version) {
  const pkgDir = join(root, "lib", "node_modules", ...pkg.split("/"));
  mkdirSync(join(pkgDir, "bin"), { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: pkg, version }));
  const marker = join(root, "ran");
  writeFileSync(join(pkgDir, "bin", "opencode"), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, {
    mode: 0o755,
  });
  mkdirSync(join(root, "bin"), { recursive: true });
  symlinkSync(join(pkgDir, "bin", "opencode"), join(root, "bin", "opencode"));
  return { bin: join(root, "bin"), marker };
}

describe("opencode config location", () => {
  test("follows XDG_CONFIG_HOME like both OpenCode lines do", async () => {
    await withEnv({ AIAND_HOME: undefined, XDG_CONFIG_HOME: "/xdg/config" }, async () => {
      assert.equal(surfaces.opencodeConfigDir(), join("/xdg/config", "opencode"));
    });
    await withEnv({ AIAND_HOME: undefined, XDG_CONFIG_HOME: undefined }, async () => {
      assert.equal(surfaces.opencodeConfigDir(), join(homedir(), ".config", "opencode"));
    });
  });

  test("a relative XDG_CONFIG_HOME is ignored, so the config path stays absolute", async () => {
    await withEnv({ AIAND_HOME: undefined, XDG_CONFIG_HOME: "relative/path" }, async () => {
      for (const file of opencodeAdapter.managedFiles()) {
        assert.ok(isAbsolute(file), `expected an absolute path, got ${file}`);
      }
      assert.equal(surfaces.opencodeConfigDir(), join(homedir(), ".config", "opencode"));
    });
  });

  test("help prints an XDG_CONFIG_HOME with control characters as plain text", async () => {
    await withEnv({ AIAND_HOME: undefined, XDG_CONFIG_HOME: "/tmp/\x1b[2J" }, async () => {
      const help = agentHelp(opencodeAdapter);
      assert.ok(!help.includes("\x1b[2J"), "no raw CSI sequence");
      assert.ok(!help.includes("\x1b"), "no ESC byte");
    });
  });

  test("under AIAND_HOME the scoped home wins over XDG_CONFIG_HOME", async () => {
    await withEnv({ XDG_CONFIG_HOME: "/xdg/config" }, async () => {
      assert.equal(
        surfaces.opencodeConfigDir(),
        join(process.env.AIAND_HOME, ".config", "opencode"),
      );
      assert.deepEqual(opencodeAdapter.managedFiles(), [
        join(process.env.AIAND_HOME, ".config", "opencode", "opencode.json"),
      ]);
    });
  });
});

describe("which OpenCode line a binary is", () => {
  test("npm installs are read from package.json without running them", {
    skip: !posix,
  }, async () => {
    for (const [pkg, version, major] of [
      ["@opencode/cli", "2.3.0", 2],
      ["opencode-ai", "1.18.32", 1],
    ]) {
      const root = join(box.dir, `npm-${major}`);
      const { bin, marker } = npmInstall(root, pkg, version);
      await withEnv({ PATH: hermeticPath(bin, "/usr/bin", "/bin") }, async () => {
        assert.equal(await surfaces.terminalMajor("opencode"), major, pkg);
      });
      assert.equal(existsSync(marker), false, `${pkg}'s binary never ran`);
    }
  });

  test("a standalone binary is asked with --version", { skip: !posix }, async () => {
    for (const [output, major] of [
      ["opencode v2.3.0", 2],
      ["1.18.32", 1],
    ]) {
      const bin = join(box.dir, `standalone-${major}`);
      plantStub(bin, "opencode", `[ "$1" = "--version" ] && echo "${output}" && exit 0\nexit 1`);
      await withEnv({ PATH: hermeticPath(bin, "/usr/bin", "/bin") }, async () => {
        assert.equal(await surfaces.terminalMajor("opencode"), major, output);
      });
    }
    const broken = join(box.dir, "standalone-broken");
    plantStub(broken, "opencode", "exit 3");
    await withEnv({ PATH: hermeticPath(broken, "/usr/bin", "/bin") }, async () => {
      assert.equal(await surfaces.terminalMajor("opencode"), null);
    });
  });
});

describe("the --version probe", { skip: !posix }, () => {
  test("runs once per binary, and again once the binary changes", async () => {
    const bin = join(box.dir, "probe-cache");
    const calls = join(box.dir, "probe-cache-calls");
    const stub = (version) =>
      plantStub(bin, "opencode", `echo x >> "${calls}"\necho "opencode v${version}"`);
    stub("2.3.0");
    await withEnv({ PATH: hermeticPath(bin, "/usr/bin", "/bin") }, async () => {
      assert.equal(await surfaces.terminalMajor("opencode"), 2);
      assert.equal(await surfaces.terminalMajor("opencode"), 2);
      assert.equal(readFileSync(calls, "utf8").split("\n").filter(Boolean).length, 1);
      stub("3.0.0");
      const later = new Date(Date.now() + 60_000);
      utimesSync(join(bin, "opencode"), later, later);
      assert.equal(await surfaces.terminalMajor("opencode"), 3, "an upgrade is seen");
      assert.equal(readFileSync(calls, "utf8").split("\n").filter(Boolean).length, 2);
    });
  });

  test("a failed probe is asked again next time", async () => {
    const bin = join(box.dir, "probe-fail");
    const calls = join(box.dir, "probe-fail-calls");
    plantStub(bin, "opencode", `echo x >> "${calls}"\nexit 3`);
    await withEnv({ PATH: hermeticPath(bin, "/usr/bin", "/bin") }, async () => {
      assert.equal(await surfaces.terminalMajor("opencode"), null);
      assert.equal(await surfaces.terminalMajor("opencode"), null);
    });
    assert.equal(readFileSync(calls, "utf8").split("\n").filter(Boolean).length, 2);
  });

  test("never hands the binary a relative PATH entry", async () => {
    // `#!/usr/bin/env node` would resolve `node` through `.` or a relative
    // entry, inside whatever directory aiand runs in.
    const bin = join(box.dir, "probe-path");
    const seen = join(box.dir, "probe-path-seen");
    plantStub(bin, "opencode", `printf '%s' "$PATH" > "${seen}"\necho "opencode v2.3.0"`);
    await withEnv(
      { PATH: [bin, ".", "", "node_modules/.bin", "/usr/bin", "/bin"].join(delimiter) },
      async () => {
        assert.equal(await surfaces.terminalMajor("opencode"), 2);
      },
    );
    const entries = readFileSync(seen, "utf8").split(delimiter);
    assert.ok(entries.length > 0);
    for (const entry of entries) assert.ok(isAbsolute(entry), `relative entry: "${entry}"`);
  });

  // #61
  test("does not cache behind a mise or volta shim when the target version changes", async () => {
    const versionFile = join(box.dir, "shim-target-version");
    writeFileSync(versionFile, "opencode v2.3.0\n");

    // mise-style shims directory: shim file stays untouched while the target upgrades/downgrades.
    const miseShims = join(box.dir, "mise", "shims");
    plantStub(miseShims, "opencode", `cat "${versionFile}"`);
    await withEnv({ PATH: hermeticPath(miseShims, "/usr/bin", "/bin") }, async () => {
      assert.equal(await surfaces.terminalMajor("opencode"), 2);
      writeFileSync(versionFile, "1.18.32\n");
      assert.equal(await surfaces.terminalMajor("opencode"), 1, "downgrade behind mise shim");
      writeFileSync(versionFile, "opencode v2.4.0\n");
      assert.equal(await surfaces.terminalMajor("opencode"), 2, "upgrade behind mise shim");
    });

    // volta-style symlink to a shared dispatcher whose basename is not `opencode`.
    const voltaBin = join(box.dir, "custom-home", "bin");
    plantStub(voltaBin, "volta-shim", `cat "${versionFile}"`);
    symlinkSync(join(voltaBin, "volta-shim"), join(voltaBin, "opencode"));
    await withEnv({ PATH: hermeticPath(voltaBin, "/usr/bin", "/bin") }, async () => {
      assert.equal(await surfaces.terminalMajor("opencode"), 2);
      writeFileSync(versionFile, "1.18.32\n");
      assert.equal(await surfaces.terminalMajor("opencode"), 1, "downgrade behind volta-shim");
    });
  });

  // #61
  test("opencode-version.json written by terminalMajor is cleaned up by logout --all", async () => {
    const { CONFIG_FILES } = await import("../dist/config-files.js");
    assert.equal(CONFIG_FILES.has("opencode-version.json"), true);

    const root = join(box.dir, "version-cache-logout");
    const home = join(root, "home");
    const cfg = join(home, "cfg");
    const bin = join(root, "bin");
    mkdirSync(home, { recursive: true });
    plantStub(bin, "opencode", 'echo "opencode v2.3.0"');

    const env = cliEnv({
      HOME: home,
      USERPROFILE: home,
      AIAND_HOME: home,
      AIAND_CONFIG_DIR: cfg,
      AIAND_API_KEY: undefined,
      PATH: hermeticPath(bin, "/usr/bin", "/bin"),
    });
    await withEnv({ AIAND_HOME: home, AIAND_CONFIG_DIR: cfg, PATH: env.PATH }, async () => {
      assert.equal(await surfaces.terminalMajor("opencode"), 2);
    });
    assert.equal(existsSync(join(cfg, "opencode-version.json")), true);

    const logout = await runCli(["logout", "--all", "--force", "--json"], { env });
    assert.equal(logout.code, 0, logout.stderr);
    const report = JSON.parse(logout.stdout);
    assert.deepEqual(report.config_dir.left, []);
    assert.equal(report.complete, true, JSON.stringify(report));
    assert.equal(existsSync(cfg), false);
  });
});

describe("--standalone for a 2.x launch", () => {
  test("added for the TUI and the subcommands that take it", () => {
    for (const args of [
      [],
      ["--continue"],
      ["run", "hi"],
      ["mini"],
      ["reload"],
      ["--print-logs", "run", "hi"],
      ["auth", "list"],
      ["session", "list"],
      ["models"],
      ["."],
      // An option's value is not the subcommand.
      ["--log-level", "debug", "run", "hi"],
      ["-m", "aiand/x", "run", "hi"],
      ["--session=abc", "run"],
    ]) {
      assert.deepEqual(surfaces.v2Launch(args).args, ["--standalone"], args.join(" "));
    }
  });

  test("left out when the args pick a server or run a subcommand that refuses it", () => {
    for (const args of [
      ["--standalone"],
      ["--server", "http://127.0.0.1:1"],
      ["--server=http://127.0.0.1:1"],
      ["service", "restart"],
      ["serve"],
      ["pair"],
      ["upgrade"],
      ["mcp", "list"],
      ["acp"],
      ["--log-level", "debug", "service", "status"],
    ]) {
      assert.deepEqual(surfaces.v2Launch(args).args, [], args.join(" "));
    }
  });
});

describe("opencode launches on each line", { skip: !posix }, () => {
  const catalog = [catalogModel("zai-org/glm-5.3")];
  const launch = (args) =>
    opencodeAdapter.sessionLaunch({
      apiKey: "sk-x",
      model: undefined,
      profileName: "default",
      catalog,
      args,
    });

  test("run-agent on 2.x runs a private server so the inline config applies", async () => {
    const { bin } = npmInstall(join(box.dir, "ra-2"), "@opencode/cli", "2.3.0");
    await withEnv({ PATH: hermeticPath(bin, "/usr/bin", "/bin") }, async () => {
      const session = await launch(["run", "hi"]);
      try {
        assert.deepEqual(session.args, ["--standalone"]);
        assert.deepEqual(session.stripPassthroughFlags, ["--server"]);
        assert.ok(session.env.OPENCODE_CONFIG_CONTENT);
      } finally {
        await session.cleanup();
      }
    });
  });

  test("acp starts its own private server and still receives the session settings", async () => {
    const { bin } = npmInstall(join(box.dir, "acp-2"), "@opencode/cli", "2.3.2");
    await withEnv({ PATH: hermeticPath(bin, "/usr/bin", "/bin") }, async () => {
      const session = await launch(["acp"]);
      try {
        assert.deepEqual(session.args, []);
        const config = JSON.parse(session.env.OPENCODE_CONFIG_CONTENT);
        assert.equal(config.model, "aiand/zai-org/glm-5.3");
        assert.match(config.provider.aiand.options.apiKey, /^\{file:.+\}$/);
      } finally {
        await session.cleanup?.();
      }
      const open = await opencodeAdapter.openExtras({ args: ["-m", "aiand/example", "acp"] });
      assert.deepEqual(open.args, []);
      assert.deepEqual(JSON.parse(open.env.OPENCODE_CONFIG_CONTENT), {
        small_model: "aiand/example",
      });
    });
  });

  test("server and management commands never get one-session settings", async () => {
    const { bin } = npmInstall(join(box.dir, "commands-2"), "@opencode/cli", "2.3.2");
    await withEnv({ PATH: hermeticPath(bin, "/usr/bin", "/bin") }, async () => {
      for (const args of [
        ["pair"],
        ["acp", "--login"],
        ["serve"],
        ["serve", "--port", "4096"],
        ["serve", "--service"],
        ["serve", "--service=true"],
        ["service", "status"],
        ["--log-level", "debug", "mcp", "list"],
        ["plugin", "list"],
        ["debug", "config"],
      ]) {
        const session = await launch(args);
        assert.deepEqual(session.args, [], args.join(" "));
        assert.equal(session.env.OPENCODE_CONFIG_CONTENT, undefined, args.join(" "));
        assert.deepEqual(session.stripEnv, ["OPENCODE_CONFIG_CONTENT"]);
        assert.equal(session.cleanup, undefined, "no temporary key to remove");
        const open = await opencodeAdapter.openExtras({ args: ["-m", "aiand/example", ...args] });
        assert.equal(open.env.OPENCODE_CONFIG_CONTENT, undefined, args.join(" "));
        assert.deepEqual(open.args, [], args.join(" "));
      }
    });
  });

  test("run-agent on 2.x still gets --standalone when it strips the user's --server", async () => {
    const { bin } = npmInstall(join(box.dir, "ra-2-server"), "@opencode/cli", "2.3.0");
    await withEnv({ PATH: hermeticPath(bin, "/usr/bin", "/bin") }, async () => {
      for (const args of [
        ["run", "hi", "--server", "http://127.0.0.1:4096"],
        ["--server=http://127.0.0.1:4096", "run", "hi"],
      ]) {
        const session = await launch(args);
        try {
          assert.deepEqual(session.args, ["--standalone"], args.join(" "));
          assert.deepEqual(session.stripPassthroughFlags, ["--server"]);
        } finally {
          await session.cleanup();
        }
      }
    });
  });

  test("run-agent on 1.x adds nothing", async () => {
    const { bin } = npmInstall(join(box.dir, "ra-1"), "opencode-ai", "1.18.32");
    await withEnv({ PATH: hermeticPath(bin, "/usr/bin", "/bin") }, async () => {
      const session = await launch([]);
      try {
        assert.equal(session.args, undefined);
        assert.equal(session.stripPassthroughFlags, undefined);
      } finally {
        await session.cleanup();
      }
    });
  });

  test("a version that cannot be read is treated as 2.x", async () => {
    // 1.x is the line that refuses --standalone, and every 1.x install the
    // CLI offers is npm's, read from its package.json. Guessing 1.x would
    // leave a 2.x session on the shared service, off ai&.
    const bin = join(box.dir, "unknown-line");
    plantStub(bin, "opencode", "exit 3");
    const config = join(process.env.AIAND_HOME, ".config", "opencode", "opencode.json");
    mkdirSync(join(config, ".."), { recursive: true });
    await withEnv({ PATH: hermeticPath(bin, "/usr/bin", "/bin") }, async () => {
      const session = await launch(["run", "hi"]);
      try {
        assert.deepEqual(session.args, ["--standalone"]);
      } finally {
        await session.cleanup();
      }
      writeFileSync(
        config,
        JSON.stringify({
          model: "anthropic/claude-x",
          provider: { aiand: { models: { "zai-org/glm-5.3": {} } } },
        }),
      );
      assert.deepEqual((await opencodeAdapter.openExtras({ args: [] })).args, ["--standalone"]);
    });
  });

  test("open adds --standalone on 2.x only with the inline model", async () => {
    const { bin } = npmInstall(join(box.dir, "open-2"), "@opencode/cli", "2.3.0");
    const config = join(process.env.AIAND_HOME, ".config", "opencode", "opencode.json");
    mkdirSync(join(config, ".."), { recursive: true });
    await withEnv({ PATH: hermeticPath(bin, "/usr/bin", "/bin") }, async () => {
      writeFileSync(
        config,
        JSON.stringify({
          model: "anthropic/claude-x",
          provider: { aiand: { models: { "zai-org/glm-5.3": {} } } },
        }),
      );
      const own = await opencodeAdapter.openExtras({ args: [] });
      assert.deepEqual(own.args, ["--standalone"]);
      assert.match(own.env.OPENCODE_CONFIG_CONTENT, /aiand\/zai-org\/glm-5\.3/);
      writeFileSync(config, JSON.stringify({ model: "aiand/zai-org/glm-5.3" }));
      // The shared service re-reads opencode.json itself: no --standalone or inline config to add.
      assert.deepEqual(await opencodeAdapter.openExtras({ args: [] }), {
        env: { OPENCODE_DISABLE_MODELS_FETCH: "1" },
      });
    });
  });
});

describe("OpenCode Desktop without the terminal program", {
  skip: process.platform !== "darwin",
}, () => {
  function state() {
    const root = join(box.dir, `desktop-${Math.random().toString(36).slice(2)}`);
    const home = join(root, "home");
    mkdirSync(join(home, "Applications", "OpenCode.app"), { recursive: true });
    const cfg = join(root, "cfg");
    seedCatalogCache(cfg);
    return {
      home,
      env: cliEnv({
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: cfg,
        AIAND_API_KEY: FAKE_API_KEY,
        AIAND_BASE_URL: CLOSED_URL,
        AIAND_ALLOW_KEY_TO: CLOSED_URL,
        PATH: hermeticPath("/usr/bin", "/bin"),
      }),
    };
  }

  test("status lists both programs, and on wires the config the app reads", async () => {
    const { home, env } = state();
    const status = await runCli(["opencode", "status", "--json"], { env });
    assert.equal(status.code, 0, status.stderr);
    const parsed = JSON.parse(status.stdout);
    assert.equal(parsed.installed, true);
    assert.deepEqual(parsed.surfaces, [
      { name: "terminal", path: null },
      { name: "desktop", path: join(home, "Applications", "OpenCode.app") },
    ]);
    const on = await runCli(["opencode", "on"], { env });
    assert.equal(on.code, 0, on.stderr);
    assert.ok(existsSync(join(home, ".config", "opencode", "opencode.json")));
  });

  test("aiand opencode wires and points at the app instead of failing", async () => {
    const { home, env } = state();
    const open = await runCli(["opencode"], { env });
    assert.equal(open.code, 0, open.stderr);
    assert.match(open.stdout, /aiand does not launch the app: open OpenCode Desktop/);
    const config = JSON.parse(
      readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8"),
    );
    assert.equal(config.provider.aiand.options["x-aiand"], true);
    const withArgs = await runCli(["opencode", "run", "hi"], { env });
    assert.equal(withArgs.code, 1);
    assert.match(withArgs.stderr, /Only the OpenCode desktop app is installed/);
  });

  test("run-agent with only the app fails before any sign-in", async () => {
    const { env } = state();
    delete env.AIAND_API_KEY; // signed out: a login prompt here would be the bug
    const result = await runCli(["run-agent", "opencode", "--", "run", "hi"], { env });
    assert.equal(result.code, 127);
    assert.match(result.stderr, /Only the OpenCode desktop app is installed/);
    assert.doesNotMatch(result.stderr + result.stdout, /sign in|log in|login/i);
  });

  test("aiand status names the terminal and the desktop app", async () => {
    const { home, env } = state();
    const terminalBin = join(home, "..", "bin");
    plantStub(terminalBin, "opencode", "exit 1");
    const result = await runCli(["status"], {
      env: { ...env, PATH: `${terminalBin}${delimiter}${env.PATH}` },
    });
    assert.match(result.stdout, /terminal: .*opencode, desktop: .*OpenCode\.app/);
  });
});

describe("pre-XDG configs", { skip: !posix }, () => {
  test("off strips a marked provider aiand wrote to ~/.config before honoring XDG", async () => {
    const root = join(box.dir, "legacy");
    const home = join(root, "home");
    const legacy = join(home, ".config", "opencode", "opencode.json");
    mkdirSync(join(legacy, ".."), { recursive: true });
    writeFileSync(
      legacy,
      JSON.stringify({
        theme: "dark",
        provider: { aiand: { options: { apiKey: "sk-old", "x-aiand": true } } },
      }),
    );
    const cfg = join(root, "cfg");
    seedCatalogCache(cfg);
    // HOME, not AIAND_HOME: the legacy path only differs when XDG applies.
    const env = cliEnv({
      AIAND_HOME: undefined,
      HOME: home,
      XDG_CONFIG_HOME: join(root, "xdg"),
      AIAND_CONFIG_DIR: cfg,
      AIAND_API_KEY: FAKE_API_KEY,
      AIAND_BASE_URL: CLOSED_URL,
    });
    const off = await runCli(["opencode", "off"], { env });
    assert.equal(off.code, 0, off.stderr);
    assert.match(off.stdout, /stripped the aiand provider from .*which OpenCode does not read/);
    assert.deepEqual(JSON.parse(readFileSync(legacy, "utf8")), { theme: "dark" });
  });

  test("off with an unparseable current config does not report the key as stripped", async () => {
    const root = join(box.dir, "legacy-unparseable");
    const home = join(root, "home");
    const xdg = join(root, "xdg");
    const legacy = join(home, ".config", "opencode", "opencode.json");
    mkdirSync(join(legacy, ".."), { recursive: true });
    writeFileSync(
      legacy,
      JSON.stringify({
        provider: { aiand: { options: { apiKey: "sk-test-key-12345678", "x-aiand": true } } },
      }),
    );
    const current = join(xdg, "opencode", "opencode.json");
    mkdirSync(join(current, ".."), { recursive: true });
    const truncated = '{"provider": {"aiand": {"options": {"apiKey": "sk-still-here"';
    writeFileSync(current, truncated);
    await withEnv({ AIAND_HOME: undefined, HOME: home, XDG_CONFIG_HOME: xdg }, async () => {
      const result = await opencodeAdapter.disable();
      assert.equal(result.stripped, false, "the current file may still hold the key");
      assert.ok(
        result.notes?.some((note) => note.includes("not valid JSON")),
        JSON.stringify(result.notes),
      );
      assert.ok(
        result.notes?.some((note) => note.includes("stripped the aiand provider")),
        "the old file is still reported",
      );
      assert.equal(readFileSync(current, "utf8"), truncated);
      assert.ok(!readFileSync(legacy, "utf8").includes("sk-test-key-12345678"));
    });
  });

  test("the pre-XDG cleanup keeps a private file private", async () => {
    const root = join(box.dir, "legacy-mode");
    const home = join(root, "home");
    const legacy = join(home, ".config", "opencode", "opencode.json");
    mkdirSync(join(legacy, ".."), { recursive: true });
    writeFileSync(
      legacy,
      JSON.stringify({
        provider: {
          other: { options: { apiKey: "sk-other-provider" } },
          aiand: { options: { apiKey: "sk-old", "x-aiand": true } },
        },
      }),
      { mode: 0o600 },
    );
    chmodSync(legacy, 0o600);
    const cfg = join(root, "cfg");
    seedCatalogCache(cfg);
    const env = cliEnv({
      AIAND_HOME: undefined,
      HOME: home,
      XDG_CONFIG_HOME: join(root, "xdg"),
      AIAND_CONFIG_DIR: cfg,
      AIAND_API_KEY: FAKE_API_KEY,
      AIAND_BASE_URL: CLOSED_URL,
    });
    assert.equal((await runCli(["opencode", "off"], { env })).code, 0);
    assert.equal(statSync(legacy).mode & 0o777, 0o600, "another provider's key stays private");
    assert.equal(
      JSON.parse(readFileSync(legacy, "utf8")).provider.other.options.apiKey,
      "sk-other-provider",
    );
  });

  test("on with XDG_CONFIG_HOME set removes the key aiand left in ~/.config", async () => {
    const root = join(box.dir, "legacy-on");
    const home = join(root, "home");
    const legacy = join(home, ".config", "opencode", "opencode.json");
    mkdirSync(join(legacy, ".."), { recursive: true });
    writeFileSync(
      legacy,
      JSON.stringify({
        theme: "dark",
        provider: {
          other: { options: { apiKey: "sk-other-provider" } },
          aiand: { options: { apiKey: "sk-old", "x-aiand": true } },
        },
      }),
      { mode: 0o600 },
    );
    chmodSync(legacy, 0o600);
    // `on` needs an OpenCode installed, not a real one.
    plantStub(join(root, "bin"), "opencode", "exit 1");
    const cfg = join(root, "cfg");
    seedCatalogCache(cfg);
    const xdg = join(root, "xdg");
    const env = cliEnv({
      AIAND_HOME: undefined,
      HOME: home,
      XDG_CONFIG_HOME: xdg,
      AIAND_CONFIG_DIR: cfg,
      AIAND_API_KEY: FAKE_API_KEY,
      AIAND_BASE_URL: CLOSED_URL,
      AIAND_ALLOW_KEY_TO: CLOSED_URL,
      PATH: hermeticPath(join(root, "bin"), "/usr/bin", "/bin"),
    });
    const on = await runCli(["opencode", "on"], { env });
    assert.equal(on.code, 0, on.stderr);
    assert.match(on.stderr, /Removed the aiand provider, with its key, from .*opencode\.json/);
    const left = JSON.parse(readFileSync(legacy, "utf8"));
    assert.equal(left.provider.aiand, undefined, "the old key is gone");
    assert.equal(left.provider.other.options.apiKey, "sk-other-provider");
    assert.equal(left.theme, "dark");
    assert.equal(statSync(legacy).mode & 0o777, 0o600, "another provider's key stays private");
    const wired = JSON.parse(readFileSync(join(xdg, "opencode", "opencode.json"), "utf8"));
    assert.equal(wired.provider.aiand.options["x-aiand"], true);
  });

  test("on leaves an aiand provider in ~/.config that aiand did not write", async () => {
    const root = join(box.dir, "legacy-on-foreign");
    const home = join(root, "home");
    const legacy = join(home, ".config", "opencode", "opencode.json");
    mkdirSync(join(legacy, ".."), { recursive: true });
    const theirs = JSON.stringify({ provider: { aiand: { options: { apiKey: "sk-theirs" } } } });
    writeFileSync(legacy, theirs);
    // `on` needs an OpenCode installed, not a real one.
    plantStub(join(root, "bin"), "opencode", "exit 1");
    const cfg = join(root, "cfg");
    seedCatalogCache(cfg);
    const env = cliEnv({
      AIAND_HOME: undefined,
      HOME: home,
      XDG_CONFIG_HOME: join(root, "xdg"),
      AIAND_CONFIG_DIR: cfg,
      AIAND_API_KEY: FAKE_API_KEY,
      AIAND_BASE_URL: CLOSED_URL,
      AIAND_ALLOW_KEY_TO: CLOSED_URL,
      PATH: hermeticPath(join(root, "bin"), "/usr/bin", "/bin"),
    });
    const on = await runCli(["opencode", "on"], { env });
    assert.equal(on.code, 0, on.stderr);
    assert.equal(readFileSync(legacy, "utf8"), theirs);
  });

  test("a record of another config path never hands its model to this one", async () => {
    // Through `aiand opencode on` the snapshot that holds the record is
    // replaced when the path changes; this pins the adapter-level guard.
    const config = join(process.env.AIAND_HOME, ".config", "opencode", "opencode.json");
    mkdirSync(join(config, ".."), { recursive: true });
    writeFileSync(config, JSON.stringify({ model: "aiand/zai-org/glm-5.3" }));
    await recordAddedState("opencode", {
      model: "aiand/zai-org/glm-5.3",
      previousModel: "anthropic/claude-x",
      configPath: "/elsewhere/opencode/opencode.json",
    });
    seedCatalogCache(process.env.AIAND_CONFIG_DIR);
    await opencodeAdapter.enable(
      enableInput({
        model: "zai-org/glm-5.3",
        catalog: [catalogModel("zai-org/glm-5.3")],
        baseUrl: CLOSED_URL,
      }),
    );
    await opencodeAdapter.disable();
    assert.equal(JSON.parse(readFileSync(config, "utf8")).model, "aiand/zai-org/glm-5.3");
  });

  test("off strips the active config even when the pre-XDG config is unparseable", async () => {
    const root = join(box.dir, "legacy-corrupt-active-key");
    const home = join(root, "home");
    const xdg = join(root, "xdg");
    const legacy = join(home, ".config", "opencode", "opencode.json");
    mkdirSync(join(legacy, ".."), { recursive: true });
    writeFileSync(legacy, '{"provider":{"aiand":{"options":{"apiKey":"sk-legacy"');
    const current = join(xdg, "opencode", "opencode.json");
    mkdirSync(join(current, ".."), { recursive: true });
    writeFileSync(
      current,
      JSON.stringify({
        theme: "dark",
        provider: {
          aiand: {
            options: {
              apiKey: "sk-active-secret",
              baseURL: CLOSED_URL,
              "x-aiand": true,
            },
          },
        },
      }),
    );
    await withEnv({ AIAND_HOME: undefined, HOME: home, XDG_CONFIG_HOME: xdg }, async () => {
      const result = await opencodeAdapter.disable();
      assert.equal(result.stripped, false, "unparseable pre-XDG file may still hold a key");
      assert.ok(
        result.notes?.some((note) => note.includes("not valid JSON")),
        JSON.stringify(result.notes),
      );
      assert.ok(!readFileSync(current, "utf8").includes("sk-active-secret"));
    });
  });

  test("off skips pre-XDG cleanup when XDG_CONFIG_HOME symlinks to ~/.config", async () => {
    const root = join(box.dir, "legacy-symlink");
    const home = join(root, "home");
    const realConfig = join(home, ".config");
    const xdgLink = join(root, "xdg-link");
    mkdirSync(join(realConfig, "opencode"), { recursive: true });
    symlinkSync(realConfig, xdgLink);
    const config = join(realConfig, "opencode", "opencode.json");
    writeFileSync(
      config,
      JSON.stringify({
        theme: "dark",
        provider: {
          aiand: {
            options: {
              apiKey: "sk-same-file",
              baseURL: CLOSED_URL,
              "x-aiand": true,
            },
            customUserField: "keep-me",
          },
        },
      }),
    );
    await withEnv({ AIAND_HOME: undefined, HOME: home, XDG_CONFIG_HOME: xdgLink }, async () => {
      await recordAddedState("opencode", {
        configPath: config,
        providerAiand: { options: { baseURL: CLOSED_URL, "x-aiand": true } },
      });
      const result = await opencodeAdapter.disable();
      assert.equal(result.stripped, true);
      assert.ok(
        !(result.notes ?? []).some((note) => note.includes("does not read")),
        JSON.stringify(result.notes),
      );
      const after = JSON.parse(readFileSync(config, "utf8"));
      assert.equal(after.provider.aiand.customUserField, "keep-me");
      assert.equal(after.provider.aiand.options.apiKey, undefined);
    });
  });
});

// #37
describe("OpenCode 2 pin and 1.x deprecation warning", { skip: !posix }, () => {
  test("install hint pins @opencode/cli@2.3.2", () => {
    assert.equal(opencodeAdapter.install.command, "npm install -g @opencode/cli@2.3.2");
  });

  test("aiand opencode on warns on OpenCode 1.x and stays quiet on 2.x", async () => {
    const v1 = npmInstall(join(box.dir, "warn-v1"), "opencode-ai", "1.18.32");
    const v2 = npmInstall(join(box.dir, "warn-v2"), "@opencode/cli", "2.3.2");
    for (const [label, bin, expectWarn] of [
      ["v1", v1.bin, true],
      ["v2", v2.bin, false],
    ]) {
      const root = join(box.dir, `warn-run-${label}`);
      const home = join(root, "home");
      const cfg = join(root, "cfg");
      mkdirSync(home, { recursive: true });
      seedCatalogCache(cfg);
      const env = cliEnv({
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: cfg,
        AIAND_API_KEY: FAKE_API_KEY,
        AIAND_BASE_URL: CLOSED_URL,
        AIAND_ALLOW_KEY_TO: CLOSED_URL,
        PATH: hermeticPath(bin, "/usr/bin", "/bin"),
      });
      const on = await runCli(["opencode", "on", "--json"], { env });
      assert.equal(on.code, 0, on.stderr);
      const parsed = JSON.parse(on.stdout);
      assert.equal(
        (parsed.warnings ?? []).some(
          (warning) => warning.includes("OpenCode 1") && warning.includes("@opencode/cli@2.3.2"),
        ),
        expectWarn,
        JSON.stringify(parsed.warnings),
      );
    }
  });

  test("on warns about a cached 1.x version without starting the standalone binary", async () => {
    const bin = join(box.dir, "warn-standalone");
    const calls = join(box.dir, "warn-standalone-calls");
    plantStub(bin, "opencode", `echo x >> "${calls}"\necho "1.18.32"`);
    const cfg = join(box.dir, "warn-standalone-cfg");
    const env = cliEnv({
      AIAND_HOME: join(box.dir, "warn-standalone-home"),
      AIAND_CONFIG_DIR: cfg,
      AIAND_API_KEY: FAKE_API_KEY,
      AIAND_BASE_URL: CLOSED_URL,
      AIAND_ALLOW_KEY_TO: CLOSED_URL,
      PATH: hermeticPath(bin, "/usr/bin", "/bin"),
    });
    seedCatalogCache(cfg);
    const warnings = async () => {
      const on = await runCli(["opencode", "on", "--json"], { env });
      assert.equal(on.code, 0, on.stderr);
      return (JSON.parse(on.stdout).warnings ?? []).join("\n");
    };
    assert.doesNotMatch(await warnings(), /OpenCode 1/);
    assert.equal(existsSync(calls), false);
    await withEnv({ PATH: env.PATH, AIAND_CONFIG_DIR: cfg }, async () => {
      assert.equal(await surfaces.terminalMajor("opencode"), 1);
    });
    assert.match(await warnings(), /OpenCode 1/);
    assert.equal(readFileSync(calls, "utf8"), "x\n");
  });

  test("a printed path or fallback does not identify the binary a wrapper runs", async () => {
    const root = join(box.dir, "shim-alternate-path");
    const pkgDir = join(root, "node_modules", "opencode-ai");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "opencode-ai", version: "1.18.32" }),
    );
    const binary = plantStub(root, "opencode-v2", 'echo "opencode v2.3.2"');
    const legacy = '"$basedir/node_modules/opencode-ai/bin/opencode"';
    const run = `exec "${binary}" "$@"`;
    await withEnv({ PATH: hermeticPath(root, "/usr/bin", "/bin") }, async () => {
      for (const script of [
        `printf '%s\\n' ${legacy} >&2\n${run}`,
        `if [ -x "${binary}" ]; then\n  ${run}\nfi\nexec ${legacy} "$@"`,
      ]) {
        plantStub(root, "opencode", `basedir=$(dirname "$0")\n${script}`);
        assert.equal(await surfaces.terminalMajor("opencode", { spawn: false }), null);
        assert.equal(await surfaces.terminalMajor("opencode"), 2);
      }
    });
  });

  test("terminalMajor detects npm shim wrappers next to node_modules without spawning", async () => {
    const cases = [
      [
        "opencode-ai",
        "1.18.32",
        1,
        (marker) =>
          `@ECHO off\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe" %*\r\ntouch "${marker}"\r\n`,
      ],
      [
        "@opencode/cli",
        "2.3.2",
        2,
        (marker) =>
          `#!/bin/sh\nbasedir=$(dirname "$0")\nexec "$basedir/node_modules/@opencode/cli/bin/opencode" "$@"\ntouch "${marker}"\n`,
      ],
      [
        "opencode-ai",
        "1.18.32",
        1,
        () =>
          '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\opencode-ai\\bin\\opencode" %*\r\n',
      ],
      [
        "@opencode/cli",
        "2.3.2",
        2,
        () =>
          '#!/usr/bin/env pwsh\n$input | & "$basedir/node$exe" "$basedir/node_modules/@opencode/cli/bin/opencode" $args\n',
      ],
      [
        "opencode-ai",
        "1.18.32",
        1,
        () => '#!/bin/sh\nexec node "$basedir/node_modules/opencode-ai/bin/opencode" "$@"\n',
      ],
    ];
    for (const [pkg, version, major, renderShim] of cases) {
      const root = mkdtempSync(join(box.dir, `shim-npm-${major}-`));
      const pkgDir = join(root, "node_modules", ...pkg.split("/"));
      const marker = join(root, "ran");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: pkg, version }));
      writeFileSync(join(root, "opencode"), renderShim(marker), { mode: 0o755 });
      await withEnv({ PATH: hermeticPath(root, "/usr/bin", "/bin") }, async () => {
        assert.equal(await surfaces.terminalMajor("opencode", { spawn: false }), major, pkg);
      });
      assert.equal(existsSync(marker), false, `${pkg} shim never ran`);
    }
  });

  // #37
  test("packageMajor rejects commented, ambiguous, version-manager, or symlink-escaped shims and packages", async () => {
    // 1) Comment-only reference or unrelated absolute path must not spoof 1.x.
    for (const [label, script] of [
      [
        "comment",
        '#!/bin/sh\n# migrated from $basedir/node_modules/opencode-ai/bin/opencode\necho "opencode v2.3.2"\n',
      ],
      [
        "ambiguous",
        '#!/bin/sh\n# $basedir/node_modules/opencode-ai/bin/opencode\nif false; then "$basedir/node_modules/opencode-ai/bin/opencode"; fi\nexec "$basedir/node_modules/@opencode/cli/bin/opencode" "$@"\n',
      ],
      [
        "unrelated-path",
        '#!/bin/sh\nexec /other/prefix/node_modules/opencode-ai/bin/opencode "$@"\n',
      ],
      [
        "version-manager",
        '#!/bin/sh\n# mise shim\nexec mise exec -- "$basedir/node_modules/opencode-ai/bin/opencode" "$@"\n',
      ],
    ]) {
      const root = join(box.dir, `shim-reject-${label}`);
      const pkgDir = join(root, "node_modules", "opencode-ai");
      mkdirSync(pkgDir, { recursive: true });
      const otherPkg = join(root, "node_modules", "@opencode", "cli");
      mkdirSync(otherPkg, { recursive: true });
      writeFileSync(
        join(otherPkg, "package.json"),
        JSON.stringify({ name: "@opencode/cli", version: "2.3.2" }),
      );
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "opencode-ai", version: "1.18.32" }),
      );
      writeFileSync(join(root, "opencode"), script, { mode: 0o755 });
      await withEnv({ PATH: hermeticPath(root, "/usr/bin", "/bin") }, async () => {
        assert.equal(await surfaces.terminalMajor("opencode", { spawn: false }), null, label);
      });
    }

    // 2) Symlinked package.json and symlinked package dir escaping node_modules are refused.
    const symlinkPkgRoot = join(box.dir, "shim-symlink-pkgjson");
    const realPkgDir = join(symlinkPkgRoot, "lib", "node_modules", "opencode-ai");
    const outsidePkgJson = join(symlinkPkgRoot, "outside-package.json");
    mkdirSync(join(realPkgDir, "bin"), { recursive: true });
    writeFileSync(outsidePkgJson, JSON.stringify({ name: "opencode-ai", version: "1.18.32" }));
    symlinkSync(outsidePkgJson, join(realPkgDir, "package.json"));
    writeFileSync(join(realPkgDir, "bin", "opencode"), '#!/bin/sh\necho "opencode v2.3.2"\n', {
      mode: 0o755,
    });
    mkdirSync(join(symlinkPkgRoot, "bin"), { recursive: true });
    symlinkSync(join(realPkgDir, "bin", "opencode"), join(symlinkPkgRoot, "bin", "opencode"));
    await withEnv(
      { PATH: hermeticPath(join(symlinkPkgRoot, "bin"), "/usr/bin", "/bin") },
      async () => {
        assert.equal(await surfaces.terminalMajor("opencode", { spawn: false }), null);
      },
    );

    const escapedDirRoot = join(box.dir, "shim-symlink-pkgdir");
    const outsideDir = join(escapedDirRoot, "outside");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(
      join(outsideDir, "package.json"),
      JSON.stringify({ name: "opencode-ai", version: "1.18.32" }),
    );
    mkdirSync(join(escapedDirRoot, "node_modules"), { recursive: true });
    symlinkSync(outsideDir, join(escapedDirRoot, "node_modules", "opencode-ai"));
    writeFileSync(
      join(escapedDirRoot, "opencode"),
      '#!/bin/sh\nexec "$basedir/node_modules/opencode-ai/bin/opencode" "$@"\n',
      { mode: 0o755 },
    );
    await withEnv({ PATH: hermeticPath(escapedDirRoot, "/usr/bin", "/bin") }, async () => {
      assert.equal(await surfaces.terminalMajor("opencode", { spawn: false }), null);
    });

    // 3) Symlinked package dir whose target ALSO ends with node_modules/opencode-ai,
    //    or symlinked node_modules dir itself, must still be rejected.
    const spoofedTargetRoot = join(box.dir, "shim-symlink-same-tail");
    const evilPkgDir = join(spoofedTargetRoot, "evil", "node_modules", "opencode-ai");
    mkdirSync(evilPkgDir, { recursive: true });
    writeFileSync(
      join(evilPkgDir, "package.json"),
      JSON.stringify({ name: "opencode-ai", version: "1.18.32" }),
    );
    const victimDir = join(spoofedTargetRoot, "victim");
    mkdirSync(join(victimDir, "node_modules"), { recursive: true });
    symlinkSync(evilPkgDir, join(victimDir, "node_modules", "opencode-ai"));
    writeFileSync(
      join(victimDir, "opencode"),
      '#!/bin/sh\nbasedir=$(dirname "$0")\nexec "$basedir/node_modules/opencode-ai/bin/opencode" "$@"\n',
      { mode: 0o755 },
    );
    await withEnv({ PATH: hermeticPath(victimDir, "/usr/bin", "/bin") }, async () => {
      assert.equal(
        await surfaces.terminalMajor("opencode", { spawn: false }),
        null,
        "symlink to .../node_modules/opencode-ai",
      );
    });

    const symlinkNmVictim = join(spoofedTargetRoot, "victim-nm");
    mkdirSync(symlinkNmVictim, { recursive: true });
    symlinkSync(
      join(spoofedTargetRoot, "evil", "node_modules"),
      join(symlinkNmVictim, "node_modules"),
    );
    writeFileSync(
      join(symlinkNmVictim, "opencode"),
      '#!/bin/sh\nbasedir=$(dirname "$0")\nexec "$basedir/node_modules/opencode-ai/bin/opencode" "$@"\n',
      { mode: 0o755 },
    );
    await withEnv({ PATH: hermeticPath(symlinkNmVictim, "/usr/bin", "/bin") }, async () => {
      assert.equal(
        await surfaces.terminalMajor("opencode", { spawn: false }),
        null,
        "symlinked node_modules dir",
      );
    });

    // 4) Cross-directory symlink to a shim, echo-only/unrelated bin targets, or world-writable package.json are refused.
    const crossDirRoot = join(box.dir, "shim-cross-dir");
    const linkDir = join(crossDirRoot, "link-bin");
    const targetDir = join(crossDirRoot, "target-bin");
    mkdirSync(linkDir, { recursive: true });
    mkdirSync(join(targetDir, "node_modules", "opencode-ai"), { recursive: true });
    writeFileSync(
      join(targetDir, "node_modules", "opencode-ai", "package.json"),
      JSON.stringify({ name: "opencode-ai", version: "1.18.32" }),
    );
    writeFileSync(
      join(targetDir, "opencode"),
      '#!/bin/sh\nbasedir=$(dirname "$0")\nexec "$basedir/node_modules/opencode-ai/bin/opencode" "$@"\n',
      { mode: 0o755 },
    );
    symlinkSync(join(targetDir, "opencode"), join(linkDir, "opencode"));
    await withEnv({ PATH: hermeticPath(linkDir, "/usr/bin", "/bin") }, async () => {
      assert.equal(
        await surfaces.terminalMajor("opencode", { spawn: false }),
        null,
        "cross-directory symlinked shim",
      );
    });

    for (const [label, script] of [
      ["echo-only", '#!/bin/sh\necho "$basedir/node_modules/opencode-ai/bin/opencode"\nexit 0\n'],
      [
        "non-opencode-bin",
        '#!/bin/sh\nbasedir=$(dirname "$0")\nexec "$basedir/node_modules/opencode-ai/bin/other" "$@"\n',
      ],
    ]) {
      const root = join(box.dir, `shim-reject-${label}`);
      const pkgDir = join(root, "node_modules", "opencode-ai");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "opencode-ai", version: "1.18.32" }),
      );
      writeFileSync(join(root, "opencode"), script, { mode: 0o755 });
      await withEnv({ PATH: hermeticPath(root, "/usr/bin", "/bin") }, async () => {
        assert.equal(await surfaces.terminalMajor("opencode", { spawn: false }), null, label);
      });
    }

    const wwRoot = join(box.dir, "shim-world-writable-pkg");
    const wwPkgDir = join(wwRoot, "node_modules", "opencode-ai");
    mkdirSync(wwPkgDir, { recursive: true });
    const wwPkgJson = join(wwPkgDir, "package.json");
    writeFileSync(wwPkgJson, JSON.stringify({ name: "opencode-ai", version: "1.18.32" }));
    chmodSync(wwPkgJson, 0o666);
    writeFileSync(
      join(wwRoot, "opencode"),
      '#!/bin/sh\nbasedir=$(dirname "$0")\nexec "$basedir/node_modules/opencode-ai/bin/opencode" "$@"\n',
      { mode: 0o755 },
    );
    await withEnv({ PATH: hermeticPath(wwRoot, "/usr/bin", "/bin") }, async () => {
      assert.equal(
        await surfaces.terminalMajor("opencode", { spawn: false }),
        null,
        "world-writable package.json",
      );
    });
  });

  // #37
  test("packageMajor ignores stray package.json outside node_modules and oversized package.json", async () => {
    const strayRoot = join(box.dir, "stray-pkg");
    const strayBin = join(strayRoot, "bin");
    mkdirSync(strayBin, { recursive: true });
    writeFileSync(
      join(strayRoot, "package.json"),
      JSON.stringify({ name: "opencode-ai", version: "1.18.32" }),
    );
    plantStub(strayBin, "opencode", 'echo "opencode v2.3.2"');
    await withEnv({ PATH: hermeticPath(strayBin, "/usr/bin", "/bin") }, async () => {
      assert.equal(await surfaces.terminalMajor("opencode", { spawn: false }), null);
      assert.equal(await surfaces.terminalMajor("opencode"), 2);
    });

    const hugeRoot = join(box.dir, "huge-pkg");
    const hugePkg = join(hugeRoot, "lib", "node_modules", "opencode-ai");
    mkdirSync(join(hugePkg, "bin"), { recursive: true });
    writeFileSync(
      join(hugePkg, "package.json"),
      `${JSON.stringify({ name: "opencode-ai", version: "1.18.32", pad: "x".repeat(80 * 1024) })}`,
    );
    writeFileSync(join(hugePkg, "bin", "opencode"), '#!/bin/sh\necho "opencode v2.3.2"\n', {
      mode: 0o755,
    });
    mkdirSync(join(hugeRoot, "bin"), { recursive: true });
    symlinkSync(join(hugePkg, "bin", "opencode"), join(hugeRoot, "bin", "opencode"));
    await withEnv({ PATH: hermeticPath(join(hugeRoot, "bin"), "/usr/bin", "/bin") }, async () => {
      assert.equal(await surfaces.terminalMajor("opencode", { spawn: false }), null);
    });
  });

  // #37
  test("a linked .config parent can hold an existing private aiand cache directory", async () => {
    const root = join(box.dir, "linked-parent");
    const target = join(root, "dotfiles");
    const xdg = join(root, ".config");
    const bin = join(root, "bin");
    const calls = join(root, "calls");
    mkdirSync(join(target, "aiand"), { recursive: true, mode: 0o700 });
    symlinkSync(target, xdg);
    plantStub(bin, "opencode", `echo x >> "${calls}"\necho "1.18.32"`);
    await withEnv(
      {
        AIAND_CONFIG_DIR: undefined,
        XDG_CONFIG_HOME: xdg,
        PATH: hermeticPath(bin, "/usr/bin", "/bin"),
      },
      async () => {
        assert.equal(await surfaces.terminalMajor("opencode"), 1);
        assert.equal(await surfaces.terminalMajor("opencode", { spawn: false }), 1);
        assert.equal(await surfaces.terminalMajor("opencode"), 1);
        assert.equal(readFileSync(calls, "utf8"), "x\n");
      },
    );
  });

  test("terminalMajor ignores symlinked, invalid, or non-positive version caches and never writes through symlinks", async () => {
    const root = join(box.dir, "cache-hardening");
    const home = join(root, "home");
    const cfg = join(root, "cfg");
    const bin = join(root, "bin");
    mkdirSync(home, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    plantStub(bin, "opencode", 'echo "opencode v2.3.2"');

    const real = realpathSync(join(bin, "opencode"));
    const st = statSync(real);
    const decoy = join(root, "decoy.json");
    const decoyContent = JSON.stringify({
      path: real,
      mtimeMs: st.mtimeMs,
      size: st.size,
      ino: st.ino,
      major: 1,
    });
    writeFileSync(decoy, decoyContent, { mode: 0o600 });
    chmodSync(decoy, 0o600);
    const cacheFile = join(cfg, "opencode-version.json");
    symlinkSync(decoy, cacheFile);

    await withEnv(
      { AIAND_HOME: home, AIAND_CONFIG_DIR: cfg, PATH: hermeticPath(bin, "/usr/bin", "/bin") },
      async () => {
        assert.equal(await surfaces.terminalMajor("opencode", { spawn: false }), null);
        assert.equal(await surfaces.terminalMajor("opencode"), 2);
      },
    );
    assert.equal(readFileSync(decoy, "utf8"), decoyContent, "symlink target was not overwritten");

    // Non-positive cached major (0) must be ignored instead of disabling --standalone.
    const cfg2 = join(root, "cfg2");
    mkdirSync(cfg2, { recursive: true, mode: 0o700 });
    const zeroCache = join(cfg2, "opencode-version.json");
    writeFileSync(
      zeroCache,
      JSON.stringify({ path: real, mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, major: 0 }),
      { mode: 0o600 },
    );
    chmodSync(zeroCache, 0o600);
    await withEnv(
      { AIAND_HOME: home, AIAND_CONFIG_DIR: cfg2, PATH: hermeticPath(bin, "/usr/bin", "/bin") },
      async () => {
        assert.equal(await surfaces.terminalMajor("opencode", { spawn: false }), null);
        assert.equal(await surfaces.terminalMajor("opencode"), 2);
      },
    );

    // Lax-mode (0644/0666) or hard-linked cache files must be ignored so another user cannot poison major=1.
    const cfgLax = join(root, "cfg-lax");
    mkdirSync(cfgLax, { recursive: true, mode: 0o700 });
    const laxCache = join(cfgLax, "opencode-version.json");
    writeFileSync(laxCache, decoyContent);
    chmodSync(laxCache, 0o644);
    await withEnv(
      { AIAND_HOME: home, AIAND_CONFIG_DIR: cfgLax, PATH: hermeticPath(bin, "/usr/bin", "/bin") },
      async () => {
        assert.equal(
          await surfaces.terminalMajor("opencode", { spawn: false }),
          null,
          "0644 cache ignored",
        );
        assert.equal(await surfaces.terminalMajor("opencode"), 2);
        assert.equal(statSync(laxCache).mode & 0o777, 0o600, "rewritten cache is 0600");
      },
    );

    const cfgHardlink = join(root, "cfg-hardlink");
    mkdirSync(cfgHardlink, { recursive: true, mode: 0o700 });
    const hardlinkSrc = join(root, "hardlink-src.json");
    writeFileSync(hardlinkSrc, decoyContent, { mode: 0o600 });
    chmodSync(hardlinkSrc, 0o600);
    linkSync(hardlinkSrc, join(cfgHardlink, "opencode-version.json"));
    await withEnv(
      {
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: cfgHardlink,
        PATH: hermeticPath(bin, "/usr/bin", "/bin"),
      },
      async () => {
        assert.equal(
          await surfaces.terminalMajor("opencode", { spawn: false }),
          null,
          "hard-linked cache ignored",
        );
      },
    );

    // Symlinked or world-writable configDir, or a file at AIAND_CONFIG_DIR, must never be trusted or crash.
    const cfgTarget = join(root, "cfg-target");
    mkdirSync(cfgTarget, { recursive: true, mode: 0o700 });
    const targetCache = join(cfgTarget, "opencode-version.json");
    writeFileSync(targetCache, decoyContent, { mode: 0o600 });
    chmodSync(targetCache, 0o600);
    const cfgSymlink = join(root, "cfg-symlink");
    symlinkSync(cfgTarget, cfgSymlink);
    await withEnv(
      {
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: cfgSymlink,
        PATH: hermeticPath(bin, "/usr/bin", "/bin"),
      },
      async () => {
        assert.equal(
          await surfaces.terminalMajor("opencode", { spawn: false }),
          null,
          "symlinked configDir ignored",
        );
        assert.equal(await surfaces.terminalMajor("opencode"), 2);
      },
    );
    assert.equal(
      readFileSync(targetCache, "utf8"),
      decoyContent,
      "symlinked configDir was not written through",
    );

    const cfgWorldWritable = join(root, "cfg-ww");
    mkdirSync(cfgWorldWritable, { recursive: true });
    chmodSync(cfgWorldWritable, 0o777);
    const wwCache = join(cfgWorldWritable, "opencode-version.json");
    writeFileSync(wwCache, decoyContent, { mode: 0o600 });
    chmodSync(wwCache, 0o600);
    await withEnv(
      {
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: cfgWorldWritable,
        PATH: hermeticPath(bin, "/usr/bin", "/bin"),
      },
      async () => {
        assert.equal(
          await surfaces.terminalMajor("opencode", { spawn: false }),
          null,
          "world-writable configDir ignored",
        );
        assert.equal(await surfaces.terminalMajor("opencode"), 2);
      },
    );
    assert.equal(
      readFileSync(wwCache, "utf8"),
      decoyContent,
      "world-writable configDir was not written into",
    );

    const cfgFile = join(root, "cfg-is-a-file");
    writeFileSync(cfgFile, "not a dir");
    await withEnv(
      { AIAND_HOME: home, AIAND_CONFIG_DIR: cfgFile, PATH: hermeticPath(bin, "/usr/bin", "/bin") },
      async () => {
        assert.equal(
          await surfaces.terminalMajor("opencode", { spawn: false }),
          null,
          "non-directory configDir does not throw",
        );
        assert.equal(await surfaces.terminalMajor("opencode"), 2);
      },
    );

    const xdgOutside = join(root, "xdg-outside");
    mkdirSync(xdgOutside, { recursive: true });
    const xdgLink = join(root, "xdg-link");
    symlinkSync(xdgOutside, xdgLink);
    await withEnv(
      {
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: undefined,
        XDG_CONFIG_HOME: xdgLink,
        PATH: hermeticPath(bin, "/usr/bin", "/bin"),
      },
      async () => {
        assert.equal(await surfaces.terminalMajor("opencode"), 2);
      },
    );
    assert.equal(
      existsSync(join(xdgOutside, "aiand")),
      false,
      "symlinked XDG_CONFIG_HOME ancestor was not written into",
    );

    // FIFO at opencode-version.json or package.json must never block terminalMajor.
    const fifoRoot = join(box.dir, "fifo-hardening");
    const fifoCfg = join(fifoRoot, "cfg");
    const fifoPkg = join(fifoRoot, "lib", "node_modules", "opencode-ai");
    mkdirSync(fifoCfg, { recursive: true });
    mkdirSync(join(fifoPkg, "bin"), { recursive: true });
    const mkfifoCache = spawnSync("mkfifo", [join(fifoCfg, "opencode-version.json")]);
    const mkfifoPkg = spawnSync("mkfifo", [join(fifoPkg, "package.json")]);
    if (mkfifoCache.status === 0 && mkfifoPkg.status === 0) {
      writeFileSync(join(fifoPkg, "bin", "opencode"), '#!/bin/sh\necho "opencode v2.3.2"\n', {
        mode: 0o755,
      });
      mkdirSync(join(fifoRoot, "bin"), { recursive: true });
      symlinkSync(join(fifoPkg, "bin", "opencode"), join(fifoRoot, "bin", "opencode"));
      await withEnv(
        {
          AIAND_HOME: home,
          AIAND_CONFIG_DIR: fifoCfg,
          PATH: hermeticPath(join(fifoRoot, "bin"), "/usr/bin", "/bin"),
        },
        async () => {
          assert.equal(await surfaces.terminalMajor("opencode", { spawn: false }), null);
          assert.equal(await surfaces.terminalMajor("opencode"), 2);
        },
      );
    }
  });
});
