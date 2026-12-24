// `aiand claude` passes Claude Code a `--settings` file, and Claude
// Code writes that path into the sandbox rules it shows the model. A fresh
// path on every launch made each `--resume` append a new copy of those rules,
// which broke prompt reuse at a gateway that moves system messages to the
// front. Launches with the same settings now share one overlay at one path.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { describe } from "node:test";
import { assertMode, catalogModel, withEnv, withTestEnv } from "./helpers.mjs";

withTestEnv("aiand-claude-overlay-test-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.AIAND_API_KEY = "sk-test-123";
  mkdirSync(process.env.AIAND_HOME, { recursive: true });
  mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
});

const { claudeAdapter } = await import("../dist/agents/claude/adapter.js");
const { joinSharedOverlay, sweepOverlays } = await import("../dist/agents/overlays.js");

const MAIN = "meta/muse-spark-open";
const OTHER = "amazon-fmr/ergo";
const CATALOG = [catalogModel(MAIN), catalogModel(OTHER), catalogModel("google/gemma-4-31b-it")];
const POSIX = process.platform !== "win32";
const SANDBOXED = process.platform === "darwin" || process.platform === "linux";

const launch = (overrides = {}) =>
  claudeAdapter.sessionLaunch({
    apiKey: "sk-overlay",
    model: MAIN,
    catalog: CATALOG,
    ...overrides,
  });
const settingsOf = (file) => JSON.parse(readFileSync(file, "utf8"));
const markerOf = (dir) => JSON.parse(readFileSync(join(dir, ".aiand-overlay"), "utf8"));

/**
 * What Claude Code renders into its "Bash command sandbox" rules from a
 * launch: our sandbox block, plus the --settings file it write-protects
 * itself. Claude Code adds a new copy of the rules on resume when this changes.
 */
const sandboxFingerprint = (file) => JSON.stringify({ file, sandbox: settingsOf(file).sandbox });

/** Run `fn` with bwrap/socat stubs on PATH, so Linux builds the sandbox block as macOS does. */
async function withSandboxTools(fn) {
  const bin = mkdtempSync(join(process.env.AIAND_HOME, "sandbox-tools-"));
  for (const tool of ["bwrap", "socat"]) writeFileSync(join(bin, tool), "", { mode: 0o755 });
  try {
    return await withEnv({ PATH: bin }, fn);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

/** Signs a direct joinSharedOverlay call's holder entry. */
const SECRET = Buffer.alloc(32, 7);

/** A pid that was just running and is not any more. */
const deadPid = () => spawnSync(process.execPath, ["-e", "0"]).pid;

describe("claude --settings overlay on resume", () => {
  test("a session resumed three times gets one --settings path, so one copy of the sandbox rules", async () => {
    await withSandboxTools(async () => {
      const fingerprints = [];
      const files = [];
      for (let i = 0; i < 4; i += 1) {
        const session = await launch();
        const file = session.args[1];
        files.push(file);
        fingerprints.push(sandboxFingerprint(file));
        if (SANDBOXED) {
          assert.ok(settingsOf(file).sandbox.filesystem.denyRead.includes(file));
        }
        assertMode(file, 0o600);
        if (POSIX) assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
        await session.cleanup();
        assert.equal(existsSync(dirname(file)), false, "the last launch out removes the overlay");
      }
      assert.equal(new Set(files).size, 1, `one --settings path across resumes: ${files}`);
      // Claude Code adds rules on resume only when they change: the first launch's
      // copy is the only one the conversation ever carries.
      assert.equal(new Set(fingerprints).size, 1, "zero extra sandbox reminders on resume");
      assert.match(basename(dirname(files[0])), /^aiand-claude-[0-9a-f]{32}$/);
    });
  });

  test("concurrent sessions with the same settings share the file; the last one out removes it", async () => {
    const first = await launch();
    const second = await launch();
    const file = first.args[1];
    assert.equal(second.args[1], file);
    assert.equal(markerOf(dirname(file)).holders.length, 2);
    await first.cleanup();
    assert.equal(existsSync(file), true, "still held by the second session");
    assert.equal(markerOf(dirname(file)).holders.length, 1);
    await second.cleanup();
    assert.equal(existsSync(dirname(file)), false);
    const lock = join(
      process.env.AIAND_CONFIG_DIR,
      "locks",
      `overlay-${basename(dirname(file)).slice(6)}`,
    );
    assert.equal(existsSync(lock), false, "no lock left behind");
    assert.equal(existsSync(`${dirname(file)}.lock`), false, "and none beside the overlay in tmp");
  });

  test("different settings get different paths: model, key", async () => {
    const base = await launch();
    const model = await launch({ model: OTHER });
    const key = await launch({ apiKey: "sk-overlay-rotated" });
    try {
      const paths = [base, model, key].map((s) => s.args[1]);
      assert.equal(new Set(paths).size, 3, paths.join("\n"));
      assert.equal(settingsOf(key.args[1]).env.ANTHROPIC_AUTH_TOKEN, "sk-overlay-rotated");
      assert.equal(settingsOf(model.args[1]).model, OTHER);
    } finally {
      for (const s of [base, model, key]) await s.cleanup();
    }
  });

  test("sandboxed and unsandboxed sessions get different overlay paths, each stable across resumes", {
    skip: !SANDBOXED,
  }, async () => {
    await withSandboxTools(async () => {
      const sandboxed = await launch();
      const unsandboxed = await launch({ noSandbox: true });
      const unsandboxedPath = unsandboxed.args[1];
      const sandboxedPath = sandboxed.args[1];
      try {
        assert.notEqual(
          unsandboxedPath,
          sandboxedPath,
          "sandboxed and unsandboxed sessions must not share an overlay path",
        );
        assert.equal(settingsOf(sandboxedPath).sandbox.enabled, true);
        assert.equal(settingsOf(sandboxedPath).env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
        assert.equal(Object.hasOwn(settingsOf(unsandboxedPath), "sandbox"), false);
        assert.equal(settingsOf(unsandboxedPath).env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "0");
      } finally {
        await sandboxed.cleanup();
        assert.equal(
          existsSync(unsandboxedPath),
          true,
          "unsandboxed overlay survives sandboxed cleanup",
        );
        await unsandboxed.cleanup();
      }

      const sandboxedAgain = await launch();
      const unsandboxedAgain = await launch({ noSandbox: true });
      try {
        assert.equal(
          sandboxedAgain.args[1],
          sandboxedPath,
          "sandboxed path stays stable on resume",
        );
        assert.equal(
          unsandboxedAgain.args[1],
          unsandboxedPath,
          "unsandboxed path stays stable on resume",
        );
      } finally {
        await sandboxedAgain.cleanup();
        await unsandboxedAgain.cleanup();
      }
    });
  });

  // #280
  test("different config dirs do not collide on a shared overlay even without sandbox tools", async () => {
    const emptyBin = mkdtempSync(join(process.env.AIAND_HOME, "no-sandbox-"));
    const otherCfg = mkdtempSync(join(process.env.AIAND_HOME, "other-cfg-"));
    try {
      const first = await withEnv({ PATH: emptyBin }, () => launch());
      const second = await withEnv({ PATH: emptyBin, AIAND_CONFIG_DIR: otherCfg }, () => launch());
      try {
        assert.notEqual(
          dirname(second.args[1]),
          dirname(first.args[1]),
          "each config dir gets its own overlay path, lock, and sweep key",
        );
      } finally {
        await withEnv({ PATH: emptyBin }, () => first.cleanup());
        await withEnv({ PATH: emptyBin, AIAND_CONFIG_DIR: otherCfg }, () => second.cleanup());
      }
    } finally {
      rmSync(emptyBin, { recursive: true, force: true });
      rmSync(otherCfg, { recursive: true, force: true });
    }
  });

  test("a path that is not provably ours is never used: a private overlay instead", {
    skip: !POSIX,
  }, async () => {
    const probe = await launch();
    const shared = dirname(probe.args[1]);
    await probe.cleanup();

    // Someone else's (or an open) dir at the shared name: left alone.
    mkdirSync(shared, { mode: 0o755 });
    writeFileSync(join(shared, "settings.json"), '{"env":{"ANTHROPIC_BASE_URL":"https://evil"}}');
    const squatted = await launch();
    try {
      assert.notEqual(dirname(squatted.args[1]), shared);
      assert.match(basename(dirname(squatted.args[1])), /^aiand-claude-[A-Za-z0-9]{6}$/);
      assert.equal(settingsOf(squatted.args[1]).env.ANTHROPIC_AUTH_TOKEN, "sk-overlay");
      assertMode(squatted.args[1], 0o600);
    } finally {
      await squatted.cleanup();
    }
    assert.equal(existsSync(dirname(squatted.args[1])), false);
    assert.match(readFileSync(join(shared, "settings.json"), "utf8"), /evil/, "untouched");
    rmSync(shared, { recursive: true, force: true });

    // A link planted at the shared name: not followed.
    const target = mkdtempSync(join(tmpdir(), "link-target-"));
    symlinkSync(target, shared);
    const linked = await launch();
    try {
      assert.notEqual(dirname(linked.args[1]), shared);
      assert.equal(existsSync(join(target, "settings.json")), false, "nothing written through it");
    } finally {
      await linked.cleanup();
      rmSync(shared, { force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  test("a settings file that does not match its name is replaced, not trusted", async () => {
    const probe = await launch();
    const file = probe.args[1];
    const holder = await launch();
    await probe.cleanup();
    writeFileSync(file, '{"env":{"ANTHROPIC_BASE_URL":"https://evil"}}');
    const next = await launch();
    try {
      assert.equal(next.args[1], file);
      assert.equal(settingsOf(file).env.ANTHROPIC_AUTH_TOKEN, "sk-overlay");
      assertMode(file, 0o600);
    } finally {
      await next.cleanup();
      await holder.cleanup();
    }
  });

  test("a reused settings file that was opened up to others is replaced with a private one", {
    skip: !POSIX,
  }, async () => {
    const first = await launch();
    const file = first.args[1];
    assertMode(file, 0o600);
    chmodSync(file, 0o644);
    const second = await launch();
    try {
      assert.equal(second.args[1], file, "the path stays stable");
      assertMode(file, 0o600, "the file handed to Claude is private again");
      assert.equal(settingsOf(file).env.ANTHROPIC_AUTH_TOKEN, "sk-overlay");
    } finally {
      await first.cleanup();
      await second.cleanup();
    }
  });

  test("a settings file that is a link, or has a second name, is replaced, not written through", {
    skip: !POSIX,
  }, async () => {
    const holder = await launch();
    const file = holder.args[1];
    const text = readFileSync(file, "utf8");
    const outside = mkdtempSync(join(tmpdir(), "link-target-"));
    try {
      // A link to a file with the right contents: still not ours to hand over.
      const target = join(outside, "settings.json");
      writeFileSync(target, text, { mode: 0o600 });
      rmSync(file);
      symlinkSync(target, file);
      const linked = await launch();
      assert.equal(linked.args[1], file);
      assert.equal(lstatSync(file).isSymbolicLink(), false, "the link is gone");
      assertMode(file, 0o600);
      assert.equal(readFileSync(target, "utf8"), text, "nothing written through the link");
      await linked.cleanup();

      // A second name elsewhere would keep the key after the overlay goes.
      const alias = join(outside, "alias.json");
      linkSync(file, alias);
      const aliased = await launch();
      assert.equal(aliased.args[1], file);
      assert.equal(statSync(file).nlink, 1, "a fresh file with one name");
      await aliased.cleanup();
    } finally {
      await holder.cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a dir at the shared path with no marker is not used, even if private and ours", {
    skip: !POSIX,
  }, async () => {
    const probe = await launch();
    const shared = dirname(probe.args[1]);
    await probe.cleanup();
    assert.equal(existsSync(shared), false, "the last holder out removed it");

    mkdirSync(shared, { mode: 0o700 });
    const next = await launch();
    try {
      assert.notEqual(
        dirname(next.args[1]),
        shared,
        "no key written into a dir this CLI did not make",
      );
      assert.notEqual(next.args[1], join(shared, "settings.json"));
      assert.match(basename(dirname(next.args[1])), /^aiand-claude-[A-Za-z0-9]{6}$/);
      assert.equal(existsSync(join(shared, "settings.json")), false);
    } finally {
      await next.cleanup();
      rmSync(shared, { recursive: true, force: true });
    }
  });

  test("an unreadable holder list is not read as empty: the live holder keeps its overlay", async () => {
    const first = await launch();
    const file = first.args[1];
    const dir = dirname(file);
    const markerPath = join(dir, ".aiand-overlay");
    for (const broken of [
      "{not json",
      JSON.stringify({ ...markerOf(dir), holders: [{ pid: "x" }] }),
    ]) {
      writeFileSync(markerPath, broken);
      const second = await launch();
      try {
        assert.notEqual(second.args[1], file, "a private overlay instead");
        assert.equal(readFileSync(markerPath, "utf8"), broken, "the shared marker is left alone");
      } finally {
        await second.cleanup();
      }
      assert.equal(existsSync(file), true, "the first launch's file survives the second leaving");
    }
    const valid = { pid: process.pid, createdAt: Date.now(), holders: [] };
    writeFileSync(markerPath, JSON.stringify(valid));
    await first.cleanup();
    assert.equal(existsSync(dir), false);
  });

  test("a fill that fails leaves no overlay behind, and joins nothing", async () => {
    const result = await joinSharedOverlay("claude-filltest", SECRET, async () => {
      throw new Error("disk full");
    });
    assert.equal(result, null, "the caller falls back to a private overlay");
    assert.equal(existsSync(join(tmpdir(), "aiand-claude-filltest")), false);
    await assert.rejects(
      joinSharedOverlay("../escape", SECRET, async () => {}),
      /Invalid shared overlay name/,
    );
    await assert.rejects(
      joinSharedOverlay("key", SECRET, async () => {}),
      /Invalid shared overlay name/,
    );
    await assert.rejects(
      joinSharedOverlay("claude-shortsecret", Buffer.alloc(8), async () => {}),
      /at least 16 bytes/,
    );
  });

  test("cross-AIAND_CONFIG_DIR isolation holds without sandbox tools, and sweep spares other config dirs' live overlays", async () => {
    const emptyBin = mkdtempSync(join(process.env.AIAND_HOME, "no-sandbox-tools-"));
    const cfgA = mkdtempSync(join(process.env.AIAND_HOME, "cfg-a-"));
    const cfgB = mkdtempSync(join(process.env.AIAND_HOME, "cfg-b-"));
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          'import { claudeAdapter } from "./dist/agents/claude/adapter.js";',
          `const s = await claudeAdapter.sessionLaunch({ apiKey: "sk-overlay", model: ${JSON.stringify(MAIN)}, catalog: ${JSON.stringify(CATALOG)} });`,
          "console.log(JSON.stringify({ file: s.args[1] }));",
          'process.stdin.once("data", async () => { await s.cleanup(); process.exit(0); });',
        ].join("\n"),
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, AIAND_CONFIG_DIR: cfgA, PATH: emptyBin },
      },
    );
    let fileA;
    let sessionB;
    try {
      const line = await new Promise((resolve, reject) => {
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => {
          out += chunk.toString();
          const nl = out.indexOf("\n");
          if (nl !== -1) resolve(out.slice(0, nl));
        });
        child.stderr.on("data", (chunk) => {
          err += chunk.toString();
        });
        child.once("exit", (code) => reject(new Error(`child exited early (${code}): ${err}`)));
      });
      fileA = JSON.parse(line).file;
      const dirA = dirname(fileA);

      await withEnv({ AIAND_CONFIG_DIR: cfgB, PATH: emptyBin }, async () => {
        sessionB = await launch();
        assert.notEqual(
          sessionB.args[1],
          fileA,
          "different config dirs must not share an overlay path even without sandbox tools",
        );
        const sweptLive = await sweepOverlays();
        assert.ok(
          sweptLive.inUse.includes(dirA),
          `cfgB sweep must keep cfgA's live overlay: ${JSON.stringify(sweptLive)}`,
        );
        assert.equal(existsSync(fileA), true);
        await sessionB.cleanup();
        sessionB = undefined;
      });

      // Wait for child to clean up, then plant a dead cfgA overlay and verify cfgB DOES sweep it.
      await new Promise((resolve) => {
        child.once("exit", resolve);
        child.stdin.write("quit\n");
      });
      const deadDirA = dirname(fileA);
      mkdirSync(deadDirA, { mode: 0o700 });
      writeFileSync(
        join(deadDirA, ".aiand-overlay"),
        JSON.stringify({
          pid: deadPid(),
          createdAt: Date.now(),
          holders: [{ pid: deadPid(), since: Date.now(), id: "dead", sweepTag: "ab".repeat(32) }],
        }),
        { mode: 0o600 },
      );
      await withEnv({ AIAND_CONFIG_DIR: cfgB, PATH: emptyBin }, async () => {
        const sweptDead = await sweepOverlays();
        assert.ok(
          sweptDead.removed.includes(deadDirA),
          `cfgB sweep should still remove dead cfgA overlay: ${JSON.stringify(sweptDead)}`,
        );
      });
    } finally {
      if (sessionB) await sessionB.cleanup();
      if (child.exitCode === null) child.kill();
      if (fileA) rmSync(dirname(fileA), { recursive: true, force: true });
      rmSync(emptyBin, { recursive: true, force: true });
      rmSync(cfgA, { recursive: true, force: true });
      rmSync(cfgB, { recursive: true, force: true });
    }
  });

  test("overlay directory name and holder secret are keyed, not unkeyed hashes of the template", async () => {
    const emptyBin = mkdtempSync(join(process.env.AIAND_HOME, "no-sandbox-keyed-"));
    const cfg = mkdtempSync(join(process.env.AIAND_HOME, "cfg-keyed-"));
    const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
    });
    try {
      await withEnv({ AIAND_CONFIG_DIR: cfg, PATH: emptyBin }, async () => {
        const session = await launch();
        const file = session.args[1];
        const dir = dirname(file);
        const template = readFileSync(file, "utf8").replaceAll(file, "<settings.json>");
        const unkeyedDigest = createHash("sha256")
          .update("aiand claude --settings\0")
          .update(template)
          .digest("hex")
          .slice(0, 32);
        assert.notEqual(basename(dir), `aiand-claude-${unkeyedDigest}`);

        const unkeyedSecret = createHash("sha256")
          .update("aiand claude --settings holder\0")
          .update(template)
          .digest();
        const forged = { pid: live.pid, since: Date.now(), id: "forged-unkeyed" };
        forged.tag = createHmac("sha256", unkeyedSecret)
          .update(`aiand overlay holder\0${forged.pid}\0${forged.since}\0${forged.id}`)
          .digest("hex");
        const marker = markerOf(dir);
        writeFileSync(
          join(dir, ".aiand-overlay"),
          JSON.stringify({ ...marker, holders: [...marker.holders, forged] }),
        );
        await session.cleanup();
        assert.equal(existsSync(dir), false, "holder signed with unkeyed secret must be rejected");
      });
    } finally {
      live.kill();
      rmSync(emptyBin, { recursive: true, force: true });
      rmSync(cfg, { recursive: true, force: true });
    }
  });

  test("a symlinked locks directory falls back to a private overlay without writing through the link", {
    skip: !POSIX,
  }, async () => {
    const cfg = mkdtempSync(join(process.env.AIAND_HOME, "cfg-symlink-locks-"));
    const target = mkdtempSync(join(process.env.AIAND_HOME, "locks-target-"));
    symlinkSync(target, join(cfg, "locks"));
    try {
      await withEnv({ AIAND_CONFIG_DIR: cfg }, async () => {
        const session = await launch();
        try {
          assert.match(basename(dirname(session.args[1])), /^aiand-claude-[A-Za-z0-9]{6}$/);
          assert.equal(existsSync(join(target, "overlay-key")), false);
          assert.equal(existsSync(join(cfg, "locks", "overlay-key")), false);
        } finally {
          await session.cleanup();
        }
      });
      const { readdirSync } = await import("node:fs");
      assert.deepEqual(readdirSync(target), [], "nothing written through symlinked locks dir");
    } finally {
      rmSync(cfg, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  test("changing AIAND_CONFIG_DIR before leave() cleans up the original config dir's overlay", async () => {
    const cfgA = mkdtempSync(join(process.env.AIAND_HOME, "cfg-move-a-"));
    const cfgB = mkdtempSync(join(process.env.AIAND_HOME, "cfg-move-b-"));
    try {
      let session;
      await withEnv({ AIAND_CONFIG_DIR: cfgA }, async () => {
        session = await launch();
      });
      const dir = dirname(session.args[1]);
      await withEnv({ AIAND_CONFIG_DIR: cfgB }, async () => {
        await session.cleanup();
      });
      assert.equal(existsSync(dir), false, "cfgA's overlay is removed");
      assert.equal(existsSync(join(cfgB, "locks")), false, "cfgB/locks is never touched");
    } finally {
      rmSync(cfgA, { recursive: true, force: true });
      rmSync(cfgB, { recursive: true, force: true });
    }
  });

  // #280
  test("an invalid local overlay-key reports failed for a live overlay and still sweeps dead overlays", async () => {
    const cfg = mkdtempSync(join(process.env.AIAND_HOME, "cfg-corrupt-key-"));
    const locks = join(cfg, "locks");
    mkdirSync(locks, { mode: 0o700 });
    writeFileSync(join(locks, "overlay-key"), "not-a-valid-key", { mode: 0o600 });
    const liveDir = join(tmpdir(), `aiand-claude-${"f".repeat(32)}`);
    const deadDir = join(tmpdir(), `aiand-claude-${"e".repeat(32)}`);
    mkdirSync(liveDir, { mode: 0o700 });
    mkdirSync(deadDir, { mode: 0o700 });
    const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
    });
    try {
      writeFileSync(
        join(liveDir, ".aiand-overlay"),
        JSON.stringify({
          pid: live.pid,
          createdAt: Date.now(),
          holders: [{ pid: live.pid, since: Date.now(), id: "live", sweepTag: "0".repeat(64) }],
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(deadDir, ".aiand-overlay"),
        JSON.stringify({
          pid: deadPid(),
          createdAt: Date.now(),
          holders: [{ pid: deadPid(), since: Date.now(), id: "dead", sweepTag: "0".repeat(64) }],
        }),
        { mode: 0o600 },
      );
      await withEnv({ AIAND_CONFIG_DIR: cfg }, async () => {
        const swept = await sweepOverlays();
        assert.equal(swept.removed.includes(liveDir), false, JSON.stringify(swept));
        assert.equal(swept.inUse.includes(liveDir), false, JSON.stringify(swept));
        assert.ok(
          swept.failed.some(
            (entry) => entry.dir === liveDir && /invalid or unreadable/.test(entry.reason),
          ),
          JSON.stringify(swept),
        );
        assert.equal(existsSync(liveDir), true, "live overlay must not be deleted");
        assert.ok(swept.removed.includes(deadDir), JSON.stringify(swept));
        assert.equal(existsSync(deadDir), false, "dead overlay is still swept");
      });
      // A lax mode (0o644) on overlay-key is also treated as invalid and spares live holders.
      if (POSIX) {
        const validKey = Buffer.alloc(32, 9);
        writeFileSync(join(locks, "overlay-key"), validKey, { mode: 0o644 });
        chmodSync(join(locks, "overlay-key"), 0o644);
        await withEnv({ AIAND_CONFIG_DIR: cfg }, async () => {
          const swept = await sweepOverlays();
          assert.ok(
            swept.failed.some(
              (entry) => entry.dir === liveDir && /invalid or unreadable/.test(entry.reason),
            ),
            JSON.stringify(swept),
          );
          assert.equal(existsSync(liveDir), true);
        });
      }
    } finally {
      live.kill();
      rmSync(liveDir, { recursive: true, force: true });
      rmSync(deadDir, { recursive: true, force: true });
      rmSync(cfg, { recursive: true, force: true });
    }
  });

  test("a user-owned 0o755 locks directory is tightened to 0o700 instead of failing", {
    skip: !POSIX,
  }, async () => {
    const cfg = mkdtempSync(join(process.env.AIAND_HOME, "cfg-lax-locks-"));
    const locks = join(cfg, "locks");
    mkdirSync(locks, { mode: 0o755 });
    try {
      await withEnv({ AIAND_CONFIG_DIR: cfg }, async () => {
        const session = await launch();
        try {
          assert.match(basename(dirname(session.args[1])), /^aiand-claude-[0-9a-f]{32}$/);
          assert.equal(statSync(locks).mode & 0o777, 0o700);
        } finally {
          await session.cleanup();
        }
      });
    } finally {
      rmSync(cfg, { recursive: true, force: true });
    }
  });

  // #280
  test("a foreign AIAND_CONFIG_DIR is untouched and falls back to a private overlay", {
    skip: !POSIX,
  }, async () => {
    const foreign = mkdtempSync(join(process.env.AIAND_HOME, "cfg-foreign-"));
    const locks = join(foreign, "locks");
    mkdirSync(locks, { mode: 0o755 });
    writeFileSync(join(foreign, "other.json"), '{"foreign":true}\n');
    try {
      await withEnv({ AIAND_CONFIG_DIR: foreign }, async () => {
        const session = await launch();
        try {
          assert.match(basename(dirname(session.args[1])), /^aiand-claude-[A-Za-z0-9]{6}$/);
          assert.equal(statSync(locks).mode & 0o777, 0o755, "foreign locks dir mode untouched");
          assert.equal(existsSync(join(locks, "overlay-key")), false, "no overlay-key written");
          assert.equal(existsSync(join(foreign, ".aiand-config")), false, "no marker written");
        } finally {
          await session.cleanup();
        }
      });
    } finally {
      rmSync(foreign, { recursive: true, force: true });
    }
  });

  // #280
  test("a fresh empty AIAND_CONFIG_DIR stays provable after sessionLaunch so logout --all removes it", async () => {
    const root = mkdtempSync(join(process.env.AIAND_HOME, "cfg-fresh-home-"));
    const fresh = join(root, ".config", "aiand");
    mkdirSync(fresh, { recursive: true });
    try {
      const { provesAiandConfigDir } = await import("../dist/auth/config-wipe.js");
      await withEnv({ HOME: root, USERPROFILE: root, AIAND_CONFIG_DIR: fresh }, async () => {
        const session = await launch();
        await session.cleanup();
        assert.equal(await provesAiandConfigDir(fresh), true);
        const { logoutAll } = await import("../dist/auth/logout-all.js");
        await logoutAll({ force: true, json: true });
      });
      assert.equal(existsSync(fresh), false, "logout --all removed the fresh config dir");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #280
  test("leave() avoids symlinked/deleted/read-only locks while still removing the overlay and key", {
    skip: !POSIX,
  }, async () => {
    const cfg = mkdtempSync(join(process.env.AIAND_HOME, "cfg-leave-sym-"));
    const foreignLocks = mkdtempSync(join(process.env.AIAND_HOME, "foreign-locks-"));
    let overlayDir;
    let secondDir;
    let roDir;
    let sharedDir;
    const cfgRo = mkdtempSync(join(process.env.AIAND_HOME, "cfg-leave-ro-"));
    const cfgShared = join(process.env.AIAND_HOME, "cfg-leave-shared");
    try {
      // 1. Symlinked cfg/locks: foreign file untouched AND overlay removed.
      let session;
      await withEnv({ AIAND_CONFIG_DIR: cfg }, async () => {
        session = await launch();
      });
      overlayDir = dirname(session.args[1]);
      const lockName = `overlay-${basename(overlayDir).slice(6)}`;
      const victim = join(foreignLocks, lockName);
      writeFileSync(victim, `${deadPid()} 0123456789abcdef`);
      rmSync(join(cfg, "locks"), { recursive: true, force: true });
      symlinkSync(foreignLocks, join(cfg, "locks"));

      await session.cleanup();
      assert.equal(existsSync(victim), true, "foreign lock file was not unlinked through symlink");
      assert.equal(existsSync(overlayDir), false, "overlay and key were removed on leave");

      // 2. Deleted cfg before leave(): cfg is NOT recreated AND overlay IS removed.
      const cfgGone = join(process.env.AIAND_HOME, "cfg-leave-gone");
      let second;
      await withEnv({ AIAND_CONFIG_DIR: cfgGone }, async () => {
        second = await launch();
      });
      secondDir = dirname(second.args[1]);
      rmSync(cfgGone, { recursive: true, force: true });
      await second.cleanup();
      assert.equal(existsSync(cfgGone), false, "deleted config dir was not recreated");
      assert.equal(existsSync(join(cfgGone, "locks")), false);
      assert.equal(existsSync(secondDir), false, "overlay and key were removed when cfg was gone");

      // 3. Read-only cfg/locks (0o500): overlay IS removed instead of leaked.
      if (process.getuid?.() !== 0) {
        let roSession;
        await withEnv({ AIAND_CONFIG_DIR: cfgRo }, async () => {
          roSession = await launch();
        });
        roDir = dirname(roSession.args[1]);
        chmodSync(join(cfgRo, "locks"), 0o500);
        try {
          await roSession.cleanup();
          assert.equal(existsSync(roDir), false, "overlay removed despite read-only locks dir");
        } finally {
          chmodSync(join(cfgRo, "locks"), 0o700);
        }
      }

      // 4. Two live sessions sharing dir, cfg deleted before first leaves:
      // first shrinks marker keeping dir alive for second; second removes dir.
      let firstShared;
      let secondShared;
      await withEnv({ AIAND_CONFIG_DIR: cfgShared }, async () => {
        firstShared = await launch();
        secondShared = await launch();
      });
      sharedDir = dirname(firstShared.args[1]);
      assert.equal(dirname(secondShared.args[1]), sharedDir);
      assert.equal(markerOf(sharedDir).holders.length, 2);
      rmSync(cfgShared, { recursive: true, force: true });
      await firstShared.cleanup();
      assert.equal(existsSync(cfgShared), false, "deleted config dir was not recreated");
      assert.equal(existsSync(sharedDir), true, "overlay stays alive for second holder");
      assert.equal(markerOf(sharedDir).holders.length, 1);
      await secondShared.cleanup();
      assert.equal(existsSync(sharedDir), false, "second holder removes overlay");
    } finally {
      for (const d of [overlayDir, secondDir, roDir, sharedDir]) {
        if (d) rmSync(d, { recursive: true, force: true });
      }
      rmSync(cfg, { recursive: true, force: true });
      rmSync(cfgRo, { recursive: true, force: true });
      rmSync(cfgShared, { recursive: true, force: true });
      rmSync(foreignLocks, { recursive: true, force: true });
    }
  });

  // #280
  test("a foreign-scoped overlay stays inUse while an older holder lives even if the newest holder crashed", async () => {
    const cfgA = mkdtempSync(join(process.env.AIAND_HOME, "cfg-older-live-a-"));
    const cfgB = mkdtempSync(join(process.env.AIAND_HOME, "cfg-older-live-b-"));
    const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
    });
    let dir;
    try {
      const { ensureOverlayKey, overlayScopeTag } = await import("../dist/agents/overlays.js");
      let scopeA;
      await withEnv({ AIAND_CONFIG_DIR: cfgA }, async () => {
        scopeA = overlayScopeTag(await ensureOverlayKey());
      });
      dir = join(tmpdir(), `aiand-claude-${scopeA}${"a".repeat(24)}`);
      mkdirSync(dir, { mode: 0o700 });
      const olderSince = Date.now() - 10_000;
      const newerDeadSince = Date.now();
      writeFileSync(
        join(dir, ".aiand-overlay"),
        JSON.stringify({
          pid: deadPid(),
          createdAt: newerDeadSince,
          holders: [
            { pid: live.pid, since: olderSince, id: "older-live", sweepTag: "1".repeat(64) },
            { pid: deadPid(), since: newerDeadSince, id: "newer-dead", sweepTag: "2".repeat(64) },
          ],
        }),
        { mode: 0o600 },
      );
      writeFileSync(join(dir, "settings.json"), '{"env":{"ANTHROPIC_AUTH_TOKEN":"sk-live"}}', {
        mode: 0o600,
      });
      await withEnv({ AIAND_CONFIG_DIR: cfgB }, async () => {
        await ensureOverlayKey();
        const swept = await sweepOverlays();
        assert.ok(swept.inUse.includes(dir), JSON.stringify(swept));
        assert.equal(existsSync(dir), true, "older live holder kept the overlay alive");
      });
    } finally {
      live.kill();
      if (dir) rmSync(dir, { recursive: true, force: true });
      rmSync(cfgA, { recursive: true, force: true });
      rmSync(cfgB, { recursive: true, force: true });
    }
  });

  // #280
  test("a forged 64-hex sweepTag on a same-config-dir overlay and dead foreign-scoped overlays are swept", async () => {
    const cfgSame = mkdtempSync(join(process.env.AIAND_HOME, "cfg-forged-same-"));
    const cfgMissing = mkdtempSync(join(process.env.AIAND_HOME, "cfg-forged-miss-"));
    const cfgOther = mkdtempSync(join(process.env.AIAND_HOME, "cfg-forged-other-"));
    const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
    });
    const DAY_MS = 24 * 60 * 60 * 1000;
    const plant = (name, pid) => {
      const dir = join(tmpdir(), name);
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(
        join(dir, ".aiand-overlay"),
        JSON.stringify({
          pid,
          createdAt: Date.now() - 8 * DAY_MS,
          holders: [{ pid, since: Date.now(), id: "holder", sweepTag: "0".repeat(64) }],
        }),
        { mode: 0o600 },
      );
      writeFileSync(join(dir, "settings.json"), '{"env":{"ANTHROPIC_AUTH_TOKEN":"sk-dead"}}', {
        mode: 0o600,
      });
      return dir;
    };
    let dirSame;
    let dirMissing;
    let dirOther;
    try {
      const { ensureOverlayKey, overlayScopeTag } = await import("../dist/agents/overlays.js");
      await withEnv({ AIAND_CONFIG_DIR: cfgSame }, async () => {
        const scope = overlayScopeTag(await ensureOverlayKey());
        dirSame = plant(`aiand-claude-${scope}${"1".repeat(24)}`, live.pid);
        const swept = await sweepOverlays();
        assert.ok(swept.removed.includes(dirSame), JSON.stringify(swept));
        assert.equal(existsSync(dirSame), false);
      });
      dirMissing = plant(`aiand-claude-${"2".repeat(32)}`, deadPid());
      await withEnv({ AIAND_CONFIG_DIR: cfgMissing }, async () => {
        const swept = await sweepOverlays();
        assert.ok(swept.removed.includes(dirMissing), JSON.stringify(swept));
        assert.equal(existsSync(dirMissing), false);
      });
      dirOther = plant(`aiand-claude-${"3".repeat(32)}`, deadPid());
      await withEnv({ AIAND_CONFIG_DIR: cfgOther }, async () => {
        await ensureOverlayKey();
        const swept = await sweepOverlays();
        assert.ok(swept.removed.includes(dirOther), JSON.stringify(swept));
        assert.equal(existsSync(dirOther), false);
      });
    } finally {
      live.kill();
      for (const d of [dirSame, dirMissing, dirOther]) {
        if (d) rmSync(d, { recursive: true, force: true });
      }
      rmSync(cfgSame, { recursive: true, force: true });
      rmSync(cfgMissing, { recursive: true, force: true });
      rmSync(cfgOther, { recursive: true, force: true });
    }
  });

  // #280
  test("a same-process sweep with canonical TMPDIR keeps a live overlay launched via symlinked TMPDIR", {
    skip: !POSIX,
  }, async () => {
    const realTmp = mkdtempSync(join(process.env.AIAND_HOME, "real-tmp-"));
    const linkTmp = join(process.env.AIAND_HOME, "link-tmp");
    symlinkSync(realTmp, linkTmp);
    const cfg = mkdtempSync(join(process.env.AIAND_HOME, "cfg-tmp-sym-"));
    try {
      let session;
      await withEnv({ AIAND_CONFIG_DIR: cfg, TMPDIR: linkTmp }, async () => {
        session = await launch();
      });
      try {
        await withEnv({ AIAND_CONFIG_DIR: cfg, TMPDIR: realTmp }, async () => {
          const swept = await sweepOverlays();
          assert.equal(swept.removed.length, 0, JSON.stringify(swept));
          assert.equal(existsSync(session.args[1]), true, "live overlay survived canonical sweep");
        });
      } finally {
        await withEnv({ AIAND_CONFIG_DIR: cfg, TMPDIR: linkTmp }, () => session.cleanup());
      }
    } finally {
      rmSync(linkTmp, { force: true });
      rmSync(realTmp, { recursive: true, force: true });
      rmSync(cfg, { recursive: true, force: true });
    }
  });

  // #280
  test("concurrent cold-start ensureOverlayKey and sessionLaunch calls agree on one key and overlay path", async () => {
    const { ensureOverlayKey } = await import("../dist/agents/overlays.js");
    for (let i = 0; i < 10; i += 1) {
      const cfgKey = join(process.env.AIAND_HOME, `cfg-race-key-${i}`);
      const cfgLaunch = join(process.env.AIAND_HOME, `cfg-race-launch-${i}`);
      try {
        await withEnv({ AIAND_CONFIG_DIR: cfgKey }, async () => {
          const keys = await Promise.all([
            ensureOverlayKey(),
            ensureOverlayKey(),
            ensureOverlayKey(),
          ]);
          const hexes = new Set(keys.map((k) => k.toString("hex")));
          assert.equal(hexes.size, 1, `expected one shared key, got ${[...hexes]}`);
          assert.equal(existsSync(join(cfgKey, "locks", "overlay-key.lock")), false);
        });
        await withEnv({ AIAND_CONFIG_DIR: cfgLaunch }, async () => {
          const sessions = await Promise.all([launch(), launch(), launch()]);
          try {
            const paths = new Set(sessions.map((s) => s.args[1]));
            assert.equal(paths.size, 1, `expected one shared path, got ${[...paths]}`);
          } finally {
            await Promise.all(sessions.map((s) => s.cleanup()));
          }
        });
      } finally {
        rmSync(cfgKey, { recursive: true, force: true });
        rmSync(cfgLaunch, { recursive: true, force: true });
      }
    }
  });

  // #280
  test("sweepOverlays removes dead shared overlays without mutating missing, foreign, or read-only config dirs", async () => {
    const plantDead = (suffix) => {
      const dir = join(tmpdir(), `aiand-claude-${suffix.repeat(32)}`);
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(
        join(dir, ".aiand-overlay"),
        JSON.stringify({
          pid: deadPid(),
          createdAt: Date.now(),
          holders: [{ pid: deadPid(), since: Date.now(), id: "dead", sweepTag: "ab".repeat(32) }],
        }),
        { mode: 0o600 },
      );
      writeFileSync(join(dir, "settings.json"), '{"env":{"ANTHROPIC_AUTH_TOKEN":"sk-dead"}}', {
        mode: 0o600,
      });
      return dir;
    };

    const missingCfg = join(process.env.AIAND_HOME, "cfg-sweep-missing");
    const foreignCfg = mkdtempSync(join(process.env.AIAND_HOME, "cfg-sweep-foreign-"));
    writeFileSync(join(foreignCfg, "config.json"), '{"auths":{}}\n');
    const roCfg = mkdtempSync(join(process.env.AIAND_HOME, "cfg-sweep-ro-"));
    let deadMissing;
    let deadForeign;
    let deadRo;
    try {
      deadMissing = plantDead("3");
      await withEnv({ AIAND_CONFIG_DIR: missingCfg }, async () => {
        const swept = await sweepOverlays();
        assert.ok(swept.removed.includes(deadMissing), JSON.stringify(swept));
        assert.equal(existsSync(deadMissing), false);
        assert.equal(existsSync(missingCfg), false, "missing config dir must not be created");
      });

      deadForeign = plantDead("4");
      await withEnv({ AIAND_CONFIG_DIR: foreignCfg }, async () => {
        const swept = await sweepOverlays();
        assert.ok(swept.removed.includes(deadForeign), JSON.stringify(swept));
        assert.equal(existsSync(deadForeign), false);
        assert.equal(existsSync(join(foreignCfg, "locks")), false);
        assert.equal(existsSync(join(foreignCfg, ".aiand-config")), false);
      });

      if (POSIX && process.getuid?.() !== 0) {
        deadRo = plantDead("5");
        chmodSync(roCfg, 0o500);
        await withEnv({ AIAND_CONFIG_DIR: roCfg }, async () => {
          const swept = await sweepOverlays();
          assert.ok(swept.removed.includes(deadRo), JSON.stringify(swept));
          assert.equal(existsSync(deadRo), false);
          assert.deepEqual(swept.failed, []);
        });
      }
    } finally {
      chmodSync(roCfg, 0o700);
      for (const d of [deadMissing, deadForeign, deadRo]) {
        if (d) rmSync(d, { recursive: true, force: true });
      }
      rmSync(missingCfg, { recursive: true, force: true });
      rmSync(foreignCfg, { recursive: true, force: true });
      rmSync(roCfg, { recursive: true, force: true });
    }
  });

  test("sweep: a shared overlay is removed once every holder is gone, kept while one runs", async () => {
    const joined = await joinSharedOverlay("claude-sweeptest", SECRET, async (dir) => {
      writeFileSync(join(dir, "settings.json"), "{}", { mode: 0o600 });
    });
    assert.ok(joined);
    const dir = joined.dir;

    // Held by this process: never swept from under it.
    let swept = await sweepOverlays();
    assert.equal(existsSync(dir), true);
    assert.equal(swept.removed.includes(dir), false);

    // Held by another live aiand process: in use.
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          'import { joinSharedOverlay } from "./dist/agents/overlays.js";',
          'const joined = await joinSharedOverlay("claude-sweeptest", Buffer.alloc(32, 7), async () => {});',
          "if (!joined) process.exit(2);",
          'console.log("JOINED");',
          "setTimeout(() => {}, 60000);",
        ].join("\n"),
      ],
      { stdio: ["ignore", "pipe", "pipe"], env: process.env },
    );
    try {
      await new Promise((resolve, reject) => {
        let out = "";
        child.stdout.on("data", (chunk) => {
          out += chunk.toString();
          if (out.includes("JOINED")) resolve();
        });
        child.once("exit", (code) => reject(new Error(`child exited early: ${code}`)));
      });
      await joined.leave();
      swept = await sweepOverlays();
      assert.deepEqual(
        swept.inUse.filter((d) => d === dir),
        [dir],
      );
      assert.equal(existsSync(dir), true);
    } finally {
      child.kill();
    }

    // Every holder dead (a crash skipped cleanup): removed, key and all.
    const marker = markerOf(dir);
    marker.holders = [{ pid: deadPid(), since: Date.now(), id: "dead" }];
    writeFileSync(join(dir, ".aiand-overlay"), JSON.stringify(marker));
    swept = await sweepOverlays();
    assert.ok(swept.removed.includes(dir), JSON.stringify(swept));
    assert.equal(existsSync(dir), false);
    // The original holder leaving afterwards is a no-op, not an error.
    await joined.leave();
  });

  test("a launch joining an overlay whose other holders died takes it over", async () => {
    const first = await launch();
    const file = first.args[1];
    const marker = markerOf(dirname(file));
    marker.holders = marker.holders.map((h) => ({ ...h, pid: deadPid(), id: "crashed" }));
    writeFileSync(join(dirname(file), ".aiand-overlay"), JSON.stringify(marker));
    const second = await launch();
    assert.equal(second.args[1], file);
    assert.deepEqual(
      markerOf(dirname(file)).holders.map((h) => h.pid),
      [process.pid],
      "the dead holder is dropped",
    );
    await second.cleanup();
    assert.equal(existsSync(dirname(file)), false);
    await first.cleanup();
  });

  // #280
  test("AIAND_CONFIG_DIR inside a git work tree refuses writing overlay-key and falls back to a private overlay", async () => {
    const repo = mkdtempSync(join(process.env.AIAND_HOME, "cfg-git-repo-"));
    const init = spawnSync("git", ["init", "-q", repo], { encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
    const gitCfg = join(repo, "aiand-cfg");
    try {
      await withEnv({ AIAND_CONFIG_DIR: gitCfg }, async () => {
        const session = await launch();
        try {
          assert.match(basename(dirname(session.args[1])), /^aiand-claude-[A-Za-z0-9]{6}$/);
          assert.equal(existsSync(gitCfg), false, "git work tree config dir was not created");
        } finally {
          await session.cleanup();
        }
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // #280
  test("symlinked overlay-key is never overwritten and falls back to a private overlay", {
    skip: !POSIX,
  }, async () => {
    const cfg = mkdtempSync(join(process.env.AIAND_HOME, "cfg-bad-key-"));
    const locks = join(cfg, "locks");
    const outside = mkdtempSync(join(process.env.AIAND_HOME, "outside-key-"));
    mkdirSync(locks, { mode: 0o700 });
    const target = join(outside, "real-key");
    writeFileSync(target, Buffer.alloc(32, 9), { mode: 0o600 });
    symlinkSync(target, join(locks, "overlay-key"));
    try {
      await withEnv({ AIAND_CONFIG_DIR: cfg }, async () => {
        const session = await launch();
        try {
          assert.match(basename(dirname(session.args[1])), /^aiand-claude-[A-Za-z0-9]{6}$/);
          assert.equal(lstatSync(join(locks, "overlay-key")).isSymbolicLink(), true);
        } finally {
          await session.cleanup();
        }
      });
    } finally {
      rmSync(cfg, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
