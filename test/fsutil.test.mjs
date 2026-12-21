import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, relative, win32 } from "node:path";
import test, { after, before, describe } from "node:test";
import { fileURLToPath } from "node:url";
import { settingsOverlay } from "../dist/agents/claude/settings-overlay.js";
import { createSessionOverlay } from "../dist/agents/managed-file.js";
import { ensureOverlayKey, makeOverlayDir } from "../dist/agents/overlays.js";
import {
  FILE_LOCK_TIMEOUT,
  lockHost,
  machineIdentity,
  pidIsLocal,
  stealLock,
  withFileLock,
} from "../dist/filelock.js";
import {
  configDir,
  decodeWindowsToolOutput,
  makePrivateTempDir,
  ownerRestrictionFailedFor,
  PRIVATE_FILE_MODE,
  pathIsInside,
  resetOwnerRestriction,
  restrictToOwner,
  writeFileAtomic,
} from "../dist/fsutil.js";
import { assertMode, asWin32, plantWindowsTools, systemRootEnv, withEnv } from "./helpers.mjs";

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "aiand-fsutil-test-"));
  // configDir() must point inside the sandbox: the "chmod under configDir"
  // test writes through the real configDir() and must never touch ~/.config/aiand.
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

function symlinkOrSkip(t, target, path, type) {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch (error) {
    if (process.platform === "win32" && (error.code === "EPERM" || error.code === "EACCES")) {
      t.skip("creating a symlink requires a privilege on Windows");
      return false;
    }
    throw error;
  }
}

describe("writeFileAtomic", () => {
  test("a file where a directory belongs is a CliError, not a raw errno", async () => {
    const sandbox = mkdtempSync(join(dir, "squat-"));
    const blocker = join(sandbox, "blocker");
    writeFileSync(blocker, "in the way\n");
    await assert.rejects(
      () => writeFileAtomic(join(blocker, "config.json"), "{}\n"),
      (error) =>
        error.name === "CliError" &&
        /not a directory/.test(error.message) &&
        /Remove or rename/.test(error.hint),
    );
    assert.equal(readFileSync(blocker, "utf8"), "in the way\n");
  });

  test("writes through a symlink instead of replacing the link", async (t) => {
    const sandbox = mkdtempSync(join(dir, "link-"));
    const real = join(sandbox, "real.json");
    const link = join(sandbox, "link.json");
    writeFileSync(real, '{"old":true}\n');
    if (!symlinkOrSkip(t, real, link, "file")) return;

    const next = '{"new":true}\n';
    await writeFileAtomic(link, next, { mode: 0o600 });

    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(readFileSync(link, "utf8"), next);
    assert.equal(readFileSync(real, "utf8"), next);
    assert.deepEqual(
      readdirSync(sandbox).filter((name) => name.endsWith(".tmp")),
      [],
    );
  });

  test("writes a plain path and preserves an existing file's mode", async () => {
    const sandbox = mkdtempSync(join(dir, "plain-"));
    const target = join(sandbox, "config.json");
    writeFileSync(target, '{"old":true}\n');
    chmodSync(target, 0o640);

    const next = '{"new":true}\n';
    await writeFileAtomic(target, next);
    assert.equal(readFileSync(target, "utf8"), next);
    assertMode(target, 0o640);
    assert.deepEqual(
      readdirSync(sandbox).filter((name) => name.endsWith(".tmp")),
      [],
    );
  });

  test("writes through a relative symlink", async (t) => {
    const sandbox = mkdtempSync(join(dir, "rel-"));
    const real = join(sandbox, "real.json");
    const link = join(sandbox, "link.json");
    writeFileSync(real, '{"old":true}\n');
    if (!symlinkOrSkip(t, "real.json", link, "file")) return;

    const next = '{"new":true}\n';
    await writeFileAtomic(link, next, { mode: 0o600 });
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(readFileSync(real, "utf8"), next);
  });

  test("refuses file and parent-directory symlinks from outside configDir into the credential store", async (t) => {
    mkdirSync(configDir(), { recursive: true });
    for (const shape of ["file", "parent-directory"]) {
      const sandbox = mkdtempSync(join(dir, `credential-link-${shape}-`));
      const credential = join(configDir(), `credentials-${shape}.json`);
      const before = `{"sentinel":"keep ${shape} credential bytes"}\n`;
      writeFileSync(credential, before);
      const requested =
        shape === "file"
          ? join(sandbox, "opencode.json")
          : join(sandbox, "linked-parent", `credentials-${shape}.json`);
      const link = shape === "file" ? requested : dirname(requested);
      if (
        !symlinkOrSkip(
          t,
          shape === "file" ? credential : configDir(),
          link,
          shape === "file" ? "file" : "dir",
        )
      ) {
        return;
      }

      await assert.rejects(
        () => writeFileAtomic(requested, '{"overwritten":true}\n'),
        (error) => {
          assert.equal(error.name, "CliError");
          assert.ok(error.message.includes(requested), error.message);
          assert.match(error.message, /link resolves into aiand's credential directory/);
          assert.ok(!error.message.includes(before), "the refusal does not print file contents");
          return true;
        },
      );
      assert.equal(lstatSync(link).isSymbolicLink(), true);
      assert.equal(readFileSync(credential, "utf8"), before);
      assert.deepEqual(
        readdirSync(configDir()).filter((name) => name.endsWith(".tmp")),
        [],
        `${shape}: no temporary file was created`,
      );
    }
  });

  test("does not chmod third-party parent directories", async () => {
    const thirdParty = mkdtempSync(join(dir, "third-party-"));
    chmodSync(thirdParty, 0o755);
    const target = join(thirdParty, "nested", "config.json");
    await writeFileAtomic(target, '{"ok":true}\n', { mode: 0o600 });
    assertMode(thirdParty, 0o755);
    assert.equal(readFileSync(target, "utf8"), '{"ok":true}\n');
  });

  test("pathIsInside holds for a config dir on a network share (UNC)", () => {
    // A redirected or roaming profile can put the config dir on \\server\share.
    const root = "\\\\files01\\home$\\u\\.config\\aiand";
    assert.equal(pathIsInside(root, `${root}\\credentials.json`, win32), true);
    assert.equal(pathIsInside(root, "\\\\files01\\home$\\u\\.config\\other", win32), false);
    assert.equal(pathIsInside(root, "\\\\files02\\home$\\u\\.config\\aiand\\x", win32), false);
    assert.equal(pathIsInside(root, "C:\\Users\\u\\.config\\aiand", win32), false);
  });

  test("pathIsInside rejects absolute relative results (win32 cross-drive)", () => {
    // win32.relative('C:\\cfg', 'D:\\other') === 'D:\\other': absolute, no
    // '..' prefix. Without the isAbsolute guard this reads as "inside" and
    // writeFileAtomic would chmod 0700 a foreign drive.
    assert.equal(win32.isAbsolute(win32.relative("C:\\cfg", "D:\\other")), true);
    assert.equal(pathIsInside("C:\\cfg", "D:\\other", win32), false);
    assert.equal(pathIsInside("C:\\cfg", "C:\\cfg\\nested", win32), true);
    assert.equal(pathIsInside("C:\\cfg", "C:\\cfg", win32), true);
    assert.equal(pathIsInside("C:\\cfg", "C:\\other", win32), false);
    // POSIX sanity on the default impl.
    assert.equal(pathIsInside("/cfg", "/cfg/nested"), true);
    assert.equal(pathIsInside("/cfg", "/cfg"), true);
    assert.equal(pathIsInside("/cfg", "/other"), false);
  });

  test("chmod 0700 parents under configDir", async () => {
    const cfgRoot = configDir();
    const nested = join(cfgRoot, "profiles", "nested");
    mkdirSync(nested, { recursive: true, mode: 0o755 });
    chmodSync(nested, 0o755);
    const target = join(nested, "state.json");
    await writeFileAtomic(target, '{"ok":true}\n', { mode: 0o600 });
    assertMode(nested, 0o700);
    assert.equal(readFileSync(target, "utf8"), '{"ok":true}\n');
  });

  test("does not chmod symlinked-outside parent directories under configDir", async (t) => {
    const cfgRoot = configDir();
    mkdirSync(cfgRoot, { recursive: true });
    const outside = mkdtempSync(join(dir, "outside-"));
    chmodSync(outside, 0o755);
    const linkPath = join(cfgRoot, "outside-link");
    if (!symlinkOrSkip(t, outside, linkPath, "dir")) return;
    const target = join(linkPath, "nested", "config.json");
    await writeFileAtomic(target, '{"ok":true}\n', { mode: 0o600 });
    assertMode(outside, 0o755);
    assert.equal(readFileSync(target, "utf8"), '{"ok":true}\n');
  });

  test("replaces a broken symlink with a regular file", async (t) => {
    const sandbox = mkdtempSync(join(dir, "broken-"));
    const link = join(sandbox, "link.json");
    if (!symlinkOrSkip(t, join(sandbox, "missing.json"), link, "file")) return;

    const next = '{"new":true}\n';
    await writeFileAtomic(link, next, { mode: 0o600 });
    assert.equal(lstatSync(link).isSymbolicLink(), false);
    assert.equal(readFileSync(link, "utf8"), next);
  });
});

describe("withFileLock", () => {
  test("runs one holder at a time and replaces a stale lock", async () => {
    const lock = join(dir, "locks", "one");
    const order = [];
    const hold = (name) =>
      withFileLock(lock, async () => {
        order.push(`${name}+`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push(`${name}-`);
      });
    await Promise.all([hold("a"), hold("b")]);
    assert.ok(["a+,a-,b+,b-", "b+,b-,a+,a-"].includes(order.join()));

    writeFileSync(lock, "");
    assert.equal(await withFileLock(lock, async () => "ran", { unreadableGraceMs: 100 }), "ran");
  });

  test("replaces a fresh lock whose holder was killed", {
    skip:
      !lockHost().startsWith("m:") &&
      "no readable machine id here: every lock waits out its heartbeat",
  }, async () => {
    const lock = join(dir, "locks", "dead");
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    }).stdout;
    writeFileSync(lock, `${dead} 0123456789abcdef ${lockHost()}`);
    const started = Date.now();
    assert.equal(await withFileLock(lock, async () => "ran"), "ran");
    assert.ok(Date.now() - started < 5_000, "did not wait out the stale age");
  });

  test("keeps a lock whose live holder has not touched it for a minute", async () => {
    const lock = join(dir, "locks", "live-old");
    writeFileSync(lock, String(process.pid));
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    let ran = false;
    const pending = withFileLock(lock, async () => {
      ran = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(ran, false, "stole the lock of a process that is still running");
    rmSync(lock);
    await pending;
    assert.equal(ran, true);
  });

  test("steals a live pid's lock once nothing has touched it for the hung limit", async () => {
    // A killed `aiand key export` whose pid now belongs to an unrelated
    // process: alive, and it will never touch the lock.
    const lock = join(dir, "locks", "hung");
    writeFileSync(lock, `${process.pid} 0123456789abcdef`);
    const started = Date.now();
    assert.equal(await withFileLock(lock, async () => "ran", { hungMs: 400 }), "ran");
    const waited = Date.now() - started;
    assert.ok(waited >= 400, `stole after ${waited} ms, before the limit`);
    assert.ok(waited < 5_000, `waited ${waited} ms: the limit is not what held it`);
  });

  test("a live holder whose lock mtime is far behind the clock but still changing is not hung", async () => {
    // After a sleep or a clock step, mtimes (written from the wall clock) and
    // Date.now() disagree for good. Only a lock that stops changing is hung.
    const lock = join(dir, "locks", "clock-behind");
    writeFileSync(lock, `${process.pid} 0123456789abcdef`);
    let beat = 0;
    const heartbeat = setInterval(() => {
      beat += 1;
      const behind = new Date(Date.now() - 3_600_000 + beat * 1_000);
      utimesSync(lock, behind, behind);
    }, 50);
    let ran = false;
    const pending = withFileLock(
      lock,
      async () => {
        ran = true;
      },
      { hungMs: 300 },
    );
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    clearInterval(heartbeat);
    assert.equal(ran, false, "took the lock of a holder that was still beating");
    assert.equal(await pending, undefined);
    assert.equal(ran, true, "once the beat stopped the lock was taken");
  });

  test("a waiter that was itself stopped does not count the stop against the holder", async () => {
    // A sleeping laptop stops the waiter and the holder together: the holder's
    // next beat is still to come when the waiter wakes. Stand in for the stop
    // by blocking this process's event loop.
    const lock = join(dir, "locks", "waiter-frozen");
    writeFileSync(lock, `${process.pid} 0123456789abcdef`);
    const started = Date.now();
    setTimeout(() => {
      const until = Date.now() + 1_400;
      while (Date.now() < until);
    }, 300);
    await withFileLock(lock, async () => {}, { hungMs: 1_500 });
    const waited = Date.now() - started;
    // Without the restart the lock is judged hung at about 1.7 s (1.4 s of it
    // stopped); with it, 1.5 s of silence has to be watched from the wake.
    assert.ok(waited >= 2_900, `stole after ${waited} ms: the stop counted as silence`);
  });

  test("a lock from before the host was recorded is judged by its heartbeat, even with a dead pid", async () => {
    // An older aiand on another PC sharing the folder writes these, and its
    // pid says nothing here. A stale one costs one wait of the hung limit.
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    }).stdout;
    for (const [name, text] of [
      ["legacy-pid", dead],
      ["legacy-nonce", `${dead} 0123456789abcdef`],
    ]) {
      const lock = join(dir, "locks", name);
      writeFileSync(lock, text);
      const started = Date.now();
      assert.equal(await withFileLock(lock, async () => "ran", { hungMs: 400 }), "ran");
      const waited = Date.now() - started;
      assert.ok(waited >= 400, `${name}: stole an old-format lock by its pid after ${waited} ms`);
      assert.ok(waited < 5_000, `${name}: waited ${waited} ms, past the hung limit`);
    }
  });

  test("a holder writes its pid and a nonce, and a second run gets a different nonce", async () => {
    const lock = join(dir, "locks", "identity");
    const seen = [];
    for (let i = 0; i < 2; i += 1) {
      await withFileLock(lock, async () => {
        seen.push(readFileSync(lock, "utf8"));
      });
    }
    const host = lockHost().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const text of seen)
      assert.match(text, new RegExp(`^${process.pid} [0-9a-f]{16} ${host}$`));
    assert.notEqual(seen[0], seen[1]);
  });

  test("a lock another machine holds is judged by its heartbeat, not by its pid", async () => {
    // A config folder on a network share used from two PCs: the other PC's
    // pid is not running here, which proves nothing about its holder.
    const lock = join(dir, "locks", "other-host");
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    }).stdout;
    writeFileSync(lock, `${dead} 0123456789abcdef m:0123456789abcdef0123456789abcdef`);
    const started = Date.now();
    assert.equal(await withFileLock(lock, async () => "ran", { hungMs: 400 }), "ran");
    const waited = Date.now() - started;
    assert.ok(waited >= 400, `stole another machine's lock after ${waited} ms, by its pid`);

    // Every CI host has a machine id; without one, the next test covers it.
    if (lockHost().startsWith("m:")) {
      writeFileSync(lock, `${dead} 0123456789abcdef ${lockHost()}`);
      const again = Date.now();
      assert.equal(await withFileLock(lock, async () => "ran", { hungMs: 4_000 }), "ran");
      assert.ok(Date.now() - again < 2_000, "this machine's dead holder was not stolen at once");
    }
  });

  test("only a lock naming this PC's machine id has a pid checked here", () => {
    const id = "m:0123456789abcdef0123456789abcdef";
    assert.equal(pidIsLocal("123", id), false);
    assert.equal(pidIsLocal("123 abc", id), false);
    assert.equal(pidIsLocal(`123 abc ${id}`, id), true);
    assert.equal(pidIsLocal("123 abc m:ffffffffffffffffffffffffffffffff", id), false);
    assert.equal(pidIsLocal("123 abc h:PC01", "h:PC01"), false);
    assert.equal(pidIsLocal("123 - h:PC01", "h:PC01"), false);
  });

  test("a lock named by a host name alone is judged by its heartbeat, even this PC's name", async () => {
    // Two PCs with no readable machine id and one host name would each read
    // the other's pid as dead.
    const lock = join(dir, "locks", "host-name-only");
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    }).stdout;
    const fallback = machineIdentity({ platform: "linux", read: () => "", host: hostname });
    assert.match(fallback, /^h:/);
    writeFileSync(lock, `${dead} 0123456789abcdef ${fallback}`);
    const started = Date.now();
    assert.equal(await withFileLock(lock, async () => "ran", { hungMs: 400 }), "ran");
    assert.ok(Date.now() - started >= 400, "judged a host-name lock by its pid");
  });

  test("a lock from a PC with the same host name but another machine id is not local", async () => {
    // PCs built from one disk image often share a host name; their machine
    // ids differ, and the lock names this PC by its id.
    const lock = join(dir, "locks", "same-name");
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    }).stdout;
    const other = machineIdentity({
      platform: "linux",
      read: () => "f".repeat(32),
      host: hostname,
    });
    assert.notEqual(other, lockHost());
    writeFileSync(lock, `${dead} 0123456789abcdef ${other}`);
    const started = Date.now();
    assert.equal(await withFileLock(lock, async () => "ran", { hungMs: 400 }), "ran");
    assert.ok(Date.now() - started >= 400, "judged the other PC's lock by its pid");
  });

  describe("machineIdentity", () => {
    const GUID = "4C4C4544-0042-3510-8051-B4C04F4E4B31";
    const recorded = (id, host = hostname()) =>
      `m:${createHash("sha256").update(`aiand-lock:${id}:${host}`).digest("hex").slice(0, 32)}`;
    const fail = () => {
      throw Object.assign(new Error("not here"), { code: "ENOENT" });
    };

    test("Windows: MachineGuid from reg.exe in System32", () => {
      const calls = [];
      const id = machineIdentity({
        platform: "win32",
        run: (file, args) => {
          calls.push([file, args]);
          return `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    ${GUID}\r\n\r\n`;
        },
        host: () => "PC01",
      });
      assert.equal(id, recorded(GUID.toLowerCase(), "PC01"));
      assert.match(calls[0][0], /System32[\\/]reg\.exe$/);
      assert.deepEqual(calls[0][1], [
        "query",
        "HKLM\\SOFTWARE\\Microsoft\\Cryptography",
        "/v",
        "MachineGuid",
      ]);
    });

    test("macOS: IOPlatformUUID from ioreg", () => {
      const id = machineIdentity({
        platform: "darwin",
        run: (file) => {
          assert.equal(file, "/usr/sbin/ioreg");
          return `+-o J316sAP  <class IOPlatformExpertDevice>\n    "IOPlatformUUID" = "${GUID}"\n`;
        },
        host: () => "mac",
      });
      assert.equal(id, recorded(GUID.toLowerCase(), "mac"));
    });

    test("Linux: /etc/machine-id, then D-Bus's copy", () => {
      const id = "0123456789abcdef0123456789abcdef";
      assert.equal(
        machineIdentity({
          platform: "linux",
          read: (p) => (p === "/etc/machine-id" ? `${id}\n` : fail()),
        }),
        recorded(id),
      );
      assert.equal(
        machineIdentity({
          platform: "linux",
          read: (p) => (p === "/var/lib/dbus/machine-id" ? id : fail()),
        }),
        recorded(id),
      );
    });

    test("falls back to the host name, encoded, when no id is readable", () => {
      for (const deps of [
        { platform: "win32", run: fail },
        {
          platform: "win32",
          run: () => "ERROR: The system was unable to find the specified registry key or value.",
        },
        { platform: "darwin", run: () => "nothing useful" },
        { platform: "linux", read: fail },
        { platform: "linux", read: () => "not-an-id" },
      ]) {
        assert.equal(machineIdentity({ ...deps, host: () => "Build PC 01" }), "h:Build%20PC%2001");
      }
      const host = (name) => machineIdentity({ platform: "linux", read: fail, host: () => name });
      assert.notEqual(host("a b"), host("ab"));
      assert.notEqual(host("ab"), host("AB"));
      assert.equal(host(""), "h:?");
      assert.doesNotMatch(host("x y\tz"), /\s/);
    });

    test("an id and a host name never match each other", () => {
      const id = "0123456789abcdef0123456789abcdef";
      assert.notEqual(
        machineIdentity({ platform: "linux", read: () => id }),
        machineIdentity({ platform: "linux", read: fail, host: () => id }),
      );
    });

    test("the id file's contents never reach the lock, only a hash of them", () => {
      // A lock on a share is readable by anyone who can read the share.
      const content = "a".repeat(64);
      const id = machineIdentity({ platform: "linux", read: () => content });
      assert.doesNotMatch(id, new RegExp(content));
      assert.match(id, /^m:[0-9a-f]{32}$/);
      assert.equal(id, machineIdentity({ platform: "linux", read: () => content }));
      assert.notEqual(id, machineIdentity({ platform: "linux", read: () => "b".repeat(64) }));
    });

    test("clones with one machine id still differ by host name, and collide only on both", () => {
      // An image deployed without resetting /etc/machine-id: every copy has the same id.
      const cloned = "0123456789abcdef0123456789abcdef";
      const as = (host) =>
        machineIdentity({ platform: "linux", read: () => cloned, host: () => host });
      assert.notEqual(as("build-01"), as("build-02"));
      assert.equal(as("build-01"), as("build-01"));
      assert.match(as("build-01"), /^m:[0-9a-f]{32}$/);
    });

    test("reg.exe comes from System32 under SystemRoot via windowsSystemTool", async () => {
      const seen = async (root) => {
        let ran = "";
        await withEnv({ SystemRoot: root }, () => {
          machineIdentity({
            platform: "win32",
            run: (file) => {
              ran = file;
              return "";
            },
            host: () => "PC01",
          });
        });
        return ran;
      };
      assert.equal(await seen("C:\\Windows"), "C:\\Windows\\System32\\reg.exe");
      assert.equal(await seen("D:\\Win\\"), "D:\\Win\\System32\\reg.exe");
      for (const root of [
        "",
        ".",
        "Windows",
        "C:Windows",
        "\\\\srv\\share\\Windows",
        "C:\\Windows\\..\\Users",
      ]) {
        assert.equal(await seen(root), "C:\\Windows\\System32\\reg.exe", root);
      }
    });

    test("this process names itself by the same identity every time", () => {
      assert.equal(lockHost(), lockHost());
      assert.match(lockHost(), /^[mh]:\S+$/);
    });
  });

  test("a release never deletes a lock a recycled pid with another nonce holds", async () => {
    const lock = join(dir, "locks", "same-pid");
    await withFileLock(lock, async () => {
      rmSync(lock);
      writeFileSync(lock, `${process.pid} ffffffffffffffff`);
    });
    assert.equal(readFileSync(lock, "utf8"), `${process.pid} ffffffffffffffff`);
    rmSync(lock);
  });

  test("refreshes the lock's mtime while the holder is still working", async () => {
    const lock = join(dir, "locks", "heartbeat");
    const seen = [];
    await withFileLock(
      lock,
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
        seen.push(Date.now() - statSync(lock).mtimeMs);
      },
      { heartbeatMs: 25 },
    );
    assert.ok(seen[0] < 150, `mtime was ${seen[0]} ms old after 250 ms of work`);
  });

  test("an unreadable lock is stolen only after a grace period", async () => {
    const lock = join(dir, "locks", "unreadable");
    writeFileSync(lock, "");
    let ran = false;
    const pending = withFileLock(
      lock,
      async () => {
        ran = true;
      },
      { unreadableGraceMs: 400 },
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(ran, false, "stole a lock whose holder may still be writing its pid");
    await pending;
    assert.equal(ran, true);
  });

  test("waiters stealing the same dead lock never run together", {
    skip:
      !lockHost().startsWith("m:") &&
      "no readable machine id here: every lock waits out its heartbeat",
  }, async () => {
    const lock = join(dir, "locks", "steal-race");
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    }).stdout;
    writeFileSync(lock, `${dead} 0123456789abcdef ${lockHost()}`);
    let active = 0;
    let overlapped = false;
    await Promise.all(
      Array.from({ length: 12 }, () =>
        withFileLock(lock, async () => {
          active += 1;
          if (active > 1) overlapped = true;
          await new Promise((resolve) => setTimeout(resolve, 15));
          active -= 1;
        }),
      ),
    );
    assert.equal(overlapped, false, "two holders ran inside the lock at once");
    assert.deepEqual(
      readdirSync(join(dir, "locks")).filter((name) => name.startsWith("steal-race")),
      [],
      "left a stolen lock behind",
    );
  });

  test("a steal guard left by a dead stealer does not block the next steal", {
    skip:
      !lockHost().startsWith("m:") &&
      "no readable machine id here: every lock waits out its heartbeat",
  }, async () => {
    const lock = join(dir, "locks", "dead-guard");
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    }).stdout;
    writeFileSync(lock, `${dead} 0123456789abcdef ${lockHost()}`);
    writeFileSync(`${lock}.steal`, `${dead} - ${lockHost()}`);
    assert.equal(await withFileLock(lock, async () => "ran"), "ran");
    assert.equal(existsSync(`${lock}.steal`), false);
  });

  test("a lock that vanishes between the open and the read is retried, never judged stale", async (t) => {
    // A dangling symlink answers the exclusive open with EEXIST and every read
    // with ENOENT, which is what a lock released mid-check looks like. The
    // waiter removes the link itself, since aiand never makes one, and must
    // never touch what it named.
    const lock = join(dir, "locks", "vanished");
    const nowhere = join(dir, "nowhere");
    mkdirSync(join(dir, "locks"), { recursive: true });
    if (!symlinkOrSkip(t, nowhere, lock, "file")) return;
    const pending = withFileLock(lock, async () => "ran");
    await new Promise((resolve) => setTimeout(resolve, 100));
    rmSync(lock, { force: true });
    assert.equal(await pending, "ran");
    assert.equal(existsSync(nowhere), false);
  });

  describe("the steal re-check", () => {
    // A waiter judges a lock stale, then another waiter steals it and creates
    // its own. Under the guard the first one must look again: deleting the new
    // lock would put two holders in the critical section, and the refresh
    // token would be rotated twice.
    const staleText = "999999999 0000000000000000";
    const freshText = `${process.pid} 1111111111111111`;

    test("leaves a lock that changed after it was judged stale", async () => {
      const lock = join(dir, "locks", "recheck-changed");
      writeFileSync(lock, freshText);
      assert.equal(await stealLock(lock, staleText, () => true), false);
      assert.equal(readFileSync(lock, "utf8"), freshText, "deleted the new holder's lock");
      assert.equal(existsSync(`${lock}.steal`), false, "left its guard behind");
    });

    test("leaves a lock that is not stale when looked at again", async () => {
      const lock = join(dir, "locks", "recheck-fresh");
      writeFileSync(lock, freshText);
      assert.equal(await stealLock(lock, freshText, () => false), false);
      assert.equal(readFileSync(lock, "utf8"), freshText);
    });

    test("leaves a lock that vanished", async () => {
      const lock = join(dir, "locks", "recheck-gone");
      mkdirSync(join(dir, "locks"), { recursive: true });
      assert.equal(await stealLock(lock, staleText, () => true), false);
      assert.equal(existsSync(lock), false);
    });

    test("removes the lock it judged, when it is still that lock and still stale", async () => {
      const lock = join(dir, "locks", "recheck-steals");
      writeFileSync(lock, staleText);
      assert.equal(await stealLock(lock, staleText, () => true), true);
      assert.equal(existsSync(lock), false);
      assert.equal(existsSync(`${lock}.steal`), false);
    });

    test("a stale lock it cannot remove is not stolen", async () => {
      // As with another user's lock in a shared tmp (EPERM on unlink): a
      // steal reported as done would send the waiter straight back round,
      // spinning past its deadline instead of timing out.
      const lock = join(dir, "locks", "recheck-unremovable");
      writeFileSync(lock, staleText);
      const stole = await stealLock(lock, staleText, () => {
        // Swapped, after the re-read, for something unlink refuses.
        rmSync(lock);
        mkdirSync(join(lock, "inside"), { recursive: true });
        return true;
      });
      assert.equal(stole, false);
      assert.equal(existsSync(`${lock}.steal`), false, "left its guard behind");
      rmSync(lock, { recursive: true, force: true });
    });

    test("withFileLock times out on an unremovable stale lock instead of spinning", {
      skip: process.platform === "win32" || process.getuid?.() === 0,
    }, async () => {
      const lockDir = mkdtempSync(join(dir, "locked-stale-"));
      const lock = join(lockDir, "stale");
      writeFileSync(lock, staleText);
      chmodSync(lockDir, 0o555);
      try {
        await assert.rejects(
          withFileLock(lock, async () => "unreachable", { acquireTimeoutMs: 150, hungMs: 1000 }),
          (error) => error.code === FILE_LOCK_TIMEOUT,
        );
      } finally {
        chmodSync(lockDir, 0o700);
        rmSync(lockDir, { recursive: true, force: true });
      }
    });

    test("writes this process's pid and machine identity into the steal guard", async () => {
      const lock = join(dir, "locks", "recheck-guard-content");
      writeFileSync(lock, staleText);
      let guardText = "";
      const stole = await stealLock(lock, staleText, () => {
        guardText = readFileSync(`${lock}.steal`, "utf8");
        return true;
      });
      assert.equal(stole, true);
      assert.equal(guardText, `${process.pid} - ${lockHost()}`);
      assert.equal(existsSync(`${lock}.steal`), false);
    });

    test("clears a dead stealer's guard on this machine, never another machine's", async () => {
      const dead = spawnSync(
        process.execPath,
        ["-e", "process.stdout.write(String(process.pid))"],
        {
          encoding: "utf8",
        },
      ).stdout;
      const lock = join(dir, "locks", "guard-host");
      writeFileSync(lock, staleText);
      writeFileSync(`${lock}.steal`, `${dead} - other-pc`);
      assert.equal(await stealLock(lock, staleText, () => true), false);
      assert.equal(existsSync(`${lock}.steal`), true, "removed a guard another machine holds");
      writeFileSync(`${lock}.steal`, `${dead} - h:${encodeURIComponent(hostname())}`);
      assert.equal(await stealLock(lock, staleText, () => true), false);
      assert.equal(existsSync(`${lock}.steal`), true, "removed a host-name guard by its pid");
      if (lockHost().startsWith("m:")) {
        writeFileSync(`${lock}.steal`, `${dead} - ${lockHost()}`);
        assert.equal(await stealLock(lock, staleText, () => true), false);
        assert.equal(existsSync(`${lock}.steal`), false, "kept a dead local stealer's guard");
        assert.equal(await stealLock(lock, staleText, () => true), true);
      }
      rmSync(lock, { force: true });
    });

    test("two waiters that judged the same lock stale take it one after the other", async () => {
      // The slow one arrives after the fast one has already put its own lock
      // in place: only the first steal may remove anything.
      const lock = join(dir, "locks", "recheck-two");
      writeFileSync(lock, staleText);
      assert.equal(await stealLock(lock, staleText, () => true), true);
      writeFileSync(lock, freshText);
      assert.equal(await stealLock(lock, staleText, () => true), false);
      assert.equal(readFileSync(lock, "utf8"), freshText);
    });
  });

  test("a release never deletes a lock another process took over", async () => {
    const lock = join(dir, "locks", "taken-over");
    await withFileLock(lock, async () => {
      rmSync(lock);
      writeFileSync(lock, "999999999");
    });
    assert.equal(readFileSync(lock, "utf8"), "999999999");
    rmSync(lock);
  });
});

describe("decodeWindowsToolOutput", () => {
  test("decodes CP932 whoami and icacls bytes split inside multibyte characters", () => {
    // CP932: "host\田中太郎","S-1-5-21-111-222-333-1001"\r\n. The first
    // chunk ends after the first byte of 田.
    const whoami = [
      "22686f73745c93",
      "63928691be9859222c22532d312d352d32312d3131312d3232322d3333332d31303031220d0a",
    ].map((hex) => Buffer.from(hex, "hex"));
    // CP932: C:\Users\田中太郎\aiand-秘密-キー plus an owner and another
    // principal. It, too, is split between the two bytes of its first 田.
    const icacls = [
      "433a5c55736572735c93",
      "63928691be98595c6169616e642d94e996a72d834c815b20484f53545c9363928691be98593a284f4929284349292846290d0a202020204255494c54494e5c55736572733a284f4929284349292846290d0a0d0a5375636365737366756c6c792070726f63657373656420312066696c65733b204661696c65642070726f63657373696e6720302066696c65730d0a",
    ].map((hex) => Buffer.from(hex, "hex"));

    const whoamiText = decodeWindowsToolOutput(whoami);
    const icaclsText = decodeWindowsToolOutput(icacls);
    assert.equal(whoamiText, '"host\\田中太郎","S-1-5-21-111-222-333-1001"\r\n');
    assert.equal(
      icaclsText,
      "C:\\Users\\田中太郎\\aiand-秘密-キー HOST\\田中太郎:(OI)(CI)(F)\r\n" +
        "    BUILTIN\\Users:(OI)(CI)(F)\r\n\r\n" +
        "Successfully processed 1 files; Failed processing 0 files\r\n",
    );
    assert.ok(!whoamiText.includes("\uFFFD"));
    assert.ok(!icaclsText.includes("\uFFFD"));
  });

  test("preserves valid UTF-8 and ASCII tool output", () => {
    const utf8 = Buffer.from('"host\\太郎","S-1-5-32-545"\r\nC:\\Users\\田中\\カギ\r\n');
    const split = utf8.indexOf(Buffer.from("田")) + 1;
    assert.equal(
      decodeWindowsToolOutput([utf8.subarray(0, split), utf8.subarray(split)]),
      utf8.toString("utf8"),
    );
    assert.equal(
      decodeWindowsToolOutput([Buffer.from("host\\me\r\n"), Buffer.from("plain ASCII")]),
      "host\\me\r\nplain ASCII",
    );
  });
});

// Windows ignores 0600/0700, so key-holding paths get an owner-only DACL.
// The tools are stubbed under a fake SystemRoot: the CLI spawns them by
// absolute path, never through PATH (a cloned repo could plant one).
describe("restrictToOwner", () => {
  const SID = "S-1-5-21-111-222-333-1001";
  let root;
  let log;
  const calls = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  before(() => {
    root = mkdtempSync(join(dir, "sysroot-"));
    log = join(root, "calls.log");
    plantWindowsTools(root, {
      "System32/whoami.exe": `
import { appendFileSync } from "node:fs";
appendFileSync(process.env.AIAND_TEST_TOOL_LOG, JSON.stringify({ tool: "whoami", argv: process.argv.slice(2), leaked: Object.keys(process.env).filter((k) => /^AIAND_(API_KEY|SECRET_STORE_MASTER_KEY)$/.test(k)) }) + "\\n");
process.stdout.write('"host\\\\me","${SID}"\\r\\n');
`,
      "System32/icacls.exe": `
import { appendFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const st = statSync(process.argv[2]);
appendFileSync(process.env.AIAND_TEST_TOOL_LOG, JSON.stringify({ tool: "icacls", argv: process.argv.slice(2), size: st.isDirectory() ? "dir" : st.size, entries: st.isDirectory() ? readdirSync(process.argv[2]).length : undefined, leaked: Object.keys(process.env).filter((k) => /^AIAND_(API_KEY|SECRET_STORE_MASTER_KEY)$/.test(k)), noCwd: process.env.NoDefaultCurrentDirectoryInExePath }) + "\\n");
const [path, ...rest] = process.argv.slice(2);
if (process.env.AIAND_TEST_ACL_PLANT && rest.includes("/inheritance:r")) writeFileSync(join(path, "planted.json"), "x");
if (rest.length === 0) {
  // A listing: the user's own entry, then whatever the scenario adds.
  const own = process.env.AIAND_TEST_ACL_OWN ?? "host\\\\me";
  const names = [own, ...(process.env.AIAND_TEST_ACL_EXTRA ?? "").split(",").filter(Boolean)];
  process.stdout.write(names.map((n, i) => (i === 0 ? path + " " : "    ") + n + ":(OI)(CI)(F)").join("\\r\\n") + "\\r\\n\\r\\nSuccessfully processed 1 files; Failed processing 0 files\\r\\n");
  process.exit(0);
}
process.exit(path.includes("icacls-fails") || (path.includes("remove-fails") && rest.includes("/remove")) ? 5 : 0);
`,
    });
  });
  // A real Windows host has already cached its own SID by now, so each scenario starts clean.
  const onWindows = (fn) =>
    withEnv({ SystemRoot: root, AIAND_TEST_TOOL_LOG: log }, () =>
      asWin32(() => {
        resetOwnerRestriction();
        return fn();
      }),
    );

  test("is a no-op off Windows", { skip: process.platform === "win32" }, async () => {
    writeFileSync(log, "");
    const file = join(dir, "posix.txt");
    writeFileSync(file, "x");
    await withEnv({ SystemRoot: root, AIAND_TEST_TOOL_LOG: log }, () => restrictToOwner(file));
    assert.deepEqual(calls(), []);
  });

  test("grants the current user's SID alone, inheritable on a dir", async () => {
    writeFileSync(log, "");
    const target = mkdtempSync(join(dir, "acl-dir-"));
    const file = join(target, "f.txt");
    writeFileSync(file, "x");
    await onWindows(async () => {
      await restrictToOwner(target);
      await restrictToOwner(target);
      await restrictToOwner(file);
    });
    const icacls = calls().filter((c) => c.tool === "icacls" && c.argv.includes("/inheritance:r"));
    assert.deepEqual(icacls[0].argv, [target, "/inheritance:r", "/grant:r", `*${SID}:(OI)(CI)F`]);
    assert.deepEqual(icacls[1].argv, [file, "/inheritance:r", "/grant:r", `*${SID}:F`]);
    assert.equal(icacls.length, 2, "a dir already restricted this process is not re-spawned");
  });

  test("removes every other entry, explicit ones included, and keeps the user's own", async () => {
    writeFileSync(log, "");
    const target = mkdtempSync(join(dir, "acl-others-"));
    await withEnv(
      { AIAND_TEST_ACL_EXTRA: "NT AUTHORITY\\SYSTEM,BUILTIN\\Administrators,S-1-5-32-545" },
      () => onWindows(() => restrictToOwner(target, { dir: true })),
    );
    const removal = calls().find((c) => c.tool === "icacls" && c.argv.includes("/remove"));
    assert.deepEqual(removal.argv, [
      target,
      "/remove",
      "NT AUTHORITY\\SYSTEM",
      "/remove",
      "BUILTIN\\Administrators",
      "/remove",
      "*S-1-5-32-545",
    ]);
  });

  test("accepts a CP932 owner and non-ASCII path without removing the owner", async () => {
    const windowsPath = "C:\\Users\\田中太郎\\aiand-秘密-キー";
    const principal = "host\\田中太郎";
    const cp932Root = mkdtempSync(join(dir, "sysroot-cp932-"));
    const cp932Log = join(cp932Root, "calls.log");
    const readCalls = () =>
      readFileSync(cp932Log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    const emit = (hex, split) => `
const bytes = Buffer.from(${JSON.stringify(hex)}, "hex");
process.stdout.write(bytes.subarray(0, ${split}));
setImmediate(() => process.stdout.write(bytes.subarray(${split})));
`;
    plantWindowsTools(cp932Root, {
      "System32/whoami.exe": `
import { appendFileSync } from "node:fs";
appendFileSync(process.env.AIAND_TEST_TOOL_LOG, JSON.stringify({ tool: "whoami", argv: process.argv.slice(2) }) + "\\n");
${emit("22686f73745c9363928691be9859222c22532d312d352d32312d3131312d3232322d3333332d31303031220d0a", 7)}
`,
      "System32/icacls.exe": `
import { appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
appendFileSync(process.env.AIAND_TEST_TOOL_LOG, JSON.stringify({ tool: "icacls", argv }) + "\\n");
if (argv.length === 1) {
${emit("433a5c55736572735c9363928691be98595c6169616e642d94e996a72d834c815b20484f53545c9363928691be98593a284f4929284349292846290d0a202020204255494c54494e5c55736572733a284f4929284349292846290d0a0d0a5375636365737366756c6c792070726f63657373656420312066696c65733b204661696c65642070726f63657373696e6720302066696c65730d0a", 10)}
}
`,
    });

    const result = await withEnv({ SystemRoot: cp932Root, AIAND_TEST_TOOL_LOG: cp932Log }, () =>
      asWin32(async () => {
        resetOwnerRestriction();
        const ok = await restrictToOwner(windowsPath, { dir: true });
        return { ok, failed: ownerRestrictionFailedFor([windowsPath]) };
      }),
    );

    assert.deepEqual(result, { ok: true, failed: false });
    const seen = readCalls();
    const grant = seen.find((call) => call.argv.includes("/grant:r"));
    assert.deepEqual(grant.argv, [windowsPath, "/inheritance:r", "/grant:r", `*${SID}:(OI)(CI)F`]);
    const removal = seen.find((call) => call.argv.includes("/remove"));
    assert.deepEqual(removal.argv, [windowsPath, "/remove", "BUILTIN\\Users"]);
    assert.ok(!removal.argv.some((arg) => arg.toLowerCase().includes(principal)));
  });

  test("a listing that shows the user by SID, in any case, is left alone", async () => {
    writeFileSync(log, "");
    const target = mkdtempSync(join(dir, "acl-own-sid-"));
    await withEnv({ AIAND_TEST_ACL_OWN: SID.toLowerCase() }, () =>
      onWindows(() => restrictToOwner(target, { dir: true })),
    );
    assert.ok(!calls().some((c) => c.argv?.includes("/remove")), "nothing to remove");
  });

  test("an ACL already owner-only costs no removal call", async () => {
    writeFileSync(log, "");
    const target = mkdtempSync(join(dir, "acl-clean-"));
    await onWindows(() => restrictToOwner(target, { dir: true }));
    assert.ok(!calls().some((c) => c.argv?.includes("/remove")));
  });

  test("a removal that fails is recorded against that path only", async () => {
    const target = mkdtempSync(join(dir, "remove-fails-"));
    const other = mkdtempSync(join(dir, "acl-fine-"));
    const failed = await withEnv({ AIAND_TEST_ACL_EXTRA: "BUILTIN\\Users" }, () =>
      onWindows(async () => {
        const ok = await restrictToOwner(target, { dir: true });
        await restrictToOwner(other, { dir: true });
        return {
          ok,
          target: ownerRestrictionFailedFor([target]),
          other: ownerRestrictionFailedFor([other]),
        };
      }),
    );
    assert.deepEqual(failed, { ok: false, target: true, other: false });
  });

  test("a temp file that fails is recorded under the file it becomes, not its temp name", async () => {
    const target = join(mkdtempSync(join(dir, "icacls-fails-")), "secret.json");
    const seen = await onWindows(async () => {
      await writeFileAtomic(target, "data", { mode: PRIVATE_FILE_MODE });
      return {
        final: ownerRestrictionFailedFor([target]),
        unrelated: ownerRestrictionFailedFor([join(dir, "never-written.json")]),
      };
    });
    assert.deepEqual(seen, { final: true, unrelated: false });
  });

  test("a private temp dir refuses an entry planted while it still had the inherited ACL", async () => {
    await assert.rejects(
      withEnv({ AIAND_TEST_ACL_PLANT: "1" }, () =>
        onWindows(() => makePrivateTempDir("aiand-planted-")),
      ),
      /was not private/,
    );
    const left = readdirSync(tmpdir()).filter((name) => name.startsWith("aiand-planted-"));
    assert.deepEqual(left, [], "the dir is removed");
  });

  test("a private temp dir that cannot be restricted is refused and removed", async () => {
    // The stub icacls fails for a path containing "icacls-fails".
    await assert.rejects(
      onWindows(() => makePrivateTempDir("aiand-icacls-fails-")),
      (error) =>
        error.name === "CliError" && /was not private; nothing was written/.test(error.message),
    );
    const left = readdirSync(tmpdir()).filter((name) => name.startsWith("aiand-icacls-fails-"));
    assert.deepEqual(left, [], "the dir is removed");
  });

  test("a private temp dir that stays empty is handed back", async () => {
    const made = await onWindows(() => makePrivateTempDir("aiand-private-"));
    try {
      assert.deepEqual(readdirSync(made), []);
    } finally {
      rmSync(made, { recursive: true, force: true });
    }
  });

  test("icacls and whoami start without the CLI's own secrets, and never search the cwd", async () => {
    writeFileSync(log, "");
    const target = mkdtempSync(join(dir, "acl-env-"));
    await withEnv(
      { AIAND_API_KEY: "sk-test-not-real", AIAND_SECRET_STORE_MASTER_KEY: "ab".repeat(32) },
      () => onWindows(() => restrictToOwner(target, { dir: true })),
    );
    // whoami runs once per process, so an earlier test may have used it already.
    const seen = calls();
    assert.ok(seen.some((c) => c.tool === "icacls"));
    for (const call of seen) assert.deepEqual(call.leaked, [], `${call.tool} inherited a secret`);
    assert.equal(seen.find((c) => c.tool === "icacls").noCwd, "1");
  });

  test("writeFileAtomic restricts a private file before its first byte", async () => {
    writeFileSync(log, "");
    const target = join(mkdtempSync(join(dir, "acl-write-")), "secret.json");
    await onWindows(() => writeFileAtomic(target, "sk-test-not-real", { mode: PRIVATE_FILE_MODE }));
    const icacls = calls().filter((c) => c.tool === "icacls" && c.argv.includes("/inheritance:r"));
    assert.equal(icacls.length, 1);
    assert.match(icacls[0].argv[0], /\.tmp$/, "the temp file, before rename");
    assert.equal(icacls[0].size, 0, "nothing written yet when the ACL lands");
    assert.equal(readFileSync(target, "utf8"), "sk-test-not-real");
  });

  test("writeFileAtomic leaves a non-private file's ACL alone", async () => {
    writeFileSync(log, "");
    const target = join(mkdtempSync(join(dir, "acl-public-")), "plain.json");
    await onWindows(() => writeFileAtomic(target, "{}", { mode: 0o644 }));
    assert.deepEqual(calls(), []);
  });

  test("writeFileAtomic restricts the config dir it writes into", async () => {
    writeFileSync(log, "");
    await onWindows(() => writeFileAtomic(join(configDir(), "x.json"), "{}", { mode: 0o644 }));
    const icacls = calls().filter((c) => c.tool === "icacls");
    assert.deepEqual(icacls[0]?.argv[0], configDir());
    assert.equal(icacls[0]?.size, "dir");
  });

  test("a session overlay dir is restricted before the key is written into it", async () => {
    writeFileSync(log, "");
    const overlay = await onWindows(() => createSessionOverlay("aiand-acl-test-", { key: "sk-x" }));
    try {
      const icacls = calls().filter((c) => c.tool === "icacls");
      assert.equal(icacls[0]?.argv[0], overlay.dir);
      assert.equal(icacls[0]?.argv.at(-1), `*${SID}:(OI)(CI)F`);
    } finally {
      await overlay.cleanup();
    }
  });

  test("makeOverlayDir restricts the dir while it is empty, then its marker file", async () => {
    writeFileSync(log, "");
    const overlayDir = await onWindows(() => makeOverlayDir("aiand-acl-marker-"));
    try {
      const icacls = calls().filter(
        (c) => c.tool === "icacls" && c.argv.includes("/inheritance:r"),
      );
      assert.equal(icacls[0]?.argv[0], overlayDir);
      assert.equal(icacls[0]?.argv.at(-1), `*${SID}:(OI)(CI)F`);
      assert.equal(icacls[0]?.entries, 0, "nothing inside yet when the ACL lands");
      assert.equal(icacls[1]?.argv[0], join(overlayDir, ".aiand-overlay"));
      assert.equal(icacls[1]?.argv.at(-1), `*${SID}:F`);
      assert.equal(icacls.length, 2);
    } finally {
      rmSync(overlayDir, { recursive: true, force: true });
    }
  });

  test("ensureOverlayKey and reused settingsOverlay restrict locks, empty key/temp files, and recreated dirs", async () => {
    writeFileSync(log, "");
    const cfg = mkdtempSync(join(dir, "acl-overlay-cfg-"));
    const makeText = (p) => JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "sk-win-test" }, p });
    try {
      await withEnv({ AIAND_CONFIG_DIR: cfg }, () =>
        onWindows(async () => {
          await ensureOverlayKey();
          const keyCalls = calls().filter(
            (c) => c.tool === "icacls" && c.argv.includes("/inheritance:r"),
          );
          const locksDir = join(cfg, "locks");
          const keyFile = join(locksDir, "overlay-key");
          assert.equal(keyCalls[0]?.argv[0], locksDir);
          assert.equal(keyCalls[0]?.size, "dir");
          assert.ok(
            keyCalls[1]?.argv[0].startsWith(`${keyFile}.`),
            `expected temp key file under ${keyFile}, got ${keyCalls[1]?.argv[0]}`,
          );
          assert.equal(
            keyCalls[1]?.size,
            0,
            "overlay-key temp file restricted before bytes are written",
          );
          assert.equal(existsSync(keyFile), true, "overlay-key atomically renamed into place");

          // Launch 1 creates shared dir, launch 2 recreates it after cleanup — icacls MUST re-run.
          const first = await settingsOverlay(makeText);
          const sharedDir = dirname(first.file);
          const firstTemp = calls().find(
            (c) =>
              c.tool === "icacls" &&
              c.argv.includes("/inheritance:r") &&
              c.argv[0].startsWith(`${first.file}.`),
          );
          assert.equal(
            firstTemp?.size,
            0,
            "settings temp file restricted before bytes are written",
          );
          await first.leave();
          assert.equal(existsSync(sharedDir), false);

          const beforeSecond = calls().length;
          const second = await settingsOverlay(makeText);
          assert.equal(dirname(second.file), sharedDir);
          const secondDirGrants = calls()
            .slice(beforeSecond)
            .filter(
              (c) =>
                c.tool === "icacls" && c.argv.includes("/inheritance:r") && c.argv[0] === sharedDir,
            );
          assert.equal(
            secondDirGrants.length,
            1,
            "recreating a cached deterministic dir must re-apply icacls",
          );
          await second.leave();

          // Deleting and recreating cfg/locks in the same process must re-apply icacls too.
          rmSync(locksDir, { recursive: true, force: true });
          const beforeRecreateLocks = calls().length;
          await ensureOverlayKey();
          const recreatedLocksGrants = calls()
            .slice(beforeRecreateLocks)
            .filter(
              (c) =>
                c.tool === "icacls" && c.argv.includes("/inheritance:r") && c.argv[0] === locksDir,
            );
          assert.equal(
            recreatedLocksGrants.length,
            1,
            "recreating a cached locks dir must re-apply icacls",
          );
        }),
      );
    } finally {
      rmSync(cfg, { recursive: true, force: true });
    }
  });

  test("makePrivateTempDir is the only temp dir in src, so none skips the owner-only ACL", () => {
    const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
    const sites = [];
    const walk = (current) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const path = join(current, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (path.endsWith(".ts") && /mkdtemp(Sync)?\(/.test(readFileSync(path, "utf8"))) {
          sites.push(relative(srcRoot, path).replaceAll("\\", "/"));
        }
      }
    };
    walk(srcRoot);
    assert.deepEqual(sites, ["fsutil.ts"]);
  });

  test("an icacls failure never fails the write; AIAND_DEBUG=1 names it", async () => {
    const target = join(mkdtempSync(join(dir, "icacls-fails-")), "secret.json");
    const { stderr } = await captureStderr(() =>
      withEnv({ AIAND_DEBUG: "1" }, () =>
        onWindows(() => writeFileAtomic(target, "data", { mode: PRIVATE_FILE_MODE })),
      ),
    );
    assert.equal(readFileSync(target, "utf8"), "data");
    assert.match(stderr, /could not restrict .* to its owner: icacls exited 5/);
  });

  test("whoami, the first tool a fresh process runs, starts without the CLI's secrets", () => {
    const fresh = mkdtempSync(join(dir, "sysroot-whoami-env-"));
    const freshLog = join(fresh, "calls.log");
    const record = `
import { appendFileSync } from "node:fs";
appendFileSync(process.env.AIAND_TEST_TOOL_LOG, JSON.stringify({ tool: process.argv[1].endsWith("whoami.exe.mjs") ? "whoami" : "icacls", env: Object.keys(process.env).filter((k) => /^AIAND_(API_KEY|SECRET_STORE_MASTER_KEY)$/.test(k)) }) + "\\n");
`;
    plantWindowsTools(fresh, {
      "System32/whoami.exe": `${record}process.stdout.write('"h\\\\m","${SID}"');`,
      "System32/icacls.exe": record,
    });
    const fsutilUrl = new URL("../dist/fsutil.js", import.meta.url).href;
    const script = `
      Object.defineProperty(process, "platform", { value: "win32" });
      const { restrictToOwner } = await import(${JSON.stringify(fsutilUrl)});
      await restrictToOwner(${JSON.stringify(fresh)}, { dir: true });
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env: {
        ...process.env,
        ...systemRootEnv(fresh),
        AIAND_TEST_TOOL_LOG: freshLog,
        AIAND_API_KEY: "sk-test-not-real",
        AIAND_SECRET_STORE_MASTER_KEY: "ab".repeat(32),
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const seen = readFileSync(freshLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      seen.map((c) => c.tool),
      ["whoami", "icacls", "icacls"],
    );
    for (const call of seen) assert.deepEqual(call.env, [], `${call.tool} inherited a secret`);
  });

  test("falls back to DOMAIN\\user when whoami cannot name the SID", () => {
    // The principal is cached per process, so this runs in a fresh one.
    const bare = mkdtempSync(join(dir, "sysroot-nowhoami-"));
    plantWindowsTools(bare, {
      "System32/icacls.exe": `
import { appendFileSync } from "node:fs";
appendFileSync(process.env.AIAND_TEST_TOOL_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
`,
    });
    const bareLog = join(bare, "calls.log");
    const fsutilUrl = new URL("../dist/fsutil.js", import.meta.url).href;
    const script = `
      Object.defineProperty(process, "platform", { value: "win32" });
      const { restrictToOwner } = await import(${JSON.stringify(fsutilUrl)});
      await restrictToOwner(${JSON.stringify(bare)}, { dir: true });
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env: {
        ...process.env,
        ...systemRootEnv(bare),
        AIAND_TEST_TOOL_LOG: bareLog,
        USERNAME: "me",
        USERDOMAIN: "HOST",
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const [grant, listing] = readFileSync(bareLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(grant, [bare, "/inheritance:r", "/grant:r", "HOST\\me:(OI)(CI)F"]);
    assert.deepEqual(listing, [bare], "then the ACL is listed to find what else is on it");
  });
});

async function captureStderr(fn) {
  const write = process.stderr.write;
  let stderr = "";
  process.stderr.write = (chunk, ...rest) => {
    if (typeof chunk === "string" && !/[\x00-\x08]/.test(chunk)) {
      stderr += chunk;
      return true;
    }
    return write.call(process.stderr, chunk, ...rest);
  };
  try {
    await fn();
  } finally {
    process.stderr.write = write;
  }
  return { stderr };
}
