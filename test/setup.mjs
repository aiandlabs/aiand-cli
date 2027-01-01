// Preloaded by `npm test` (node --import) in the runner process before any
// test file spawns, so every test file and every CLI subprocess inherits it.
// Keeps a test run off the developer's machine:
// - Every AIAND_* variable from the developer's shell cleared (AIAND_TEST_*
//   kept, since this file sets them for the test processes it spawns): a
//   developer's AIAND_PROFILE, AIAND_BASE_URL or AIAND_KEY_STORAGE would
//   otherwise change what a test sees. Tests set the ones they need. An
//   AIAND_API_KEY moves to AIAND_TEST_LIVE_API_KEY for test/e2e-live.test.mjs.
// - AIAND_NO_BROWSER=1: device/browser sign-in never launches a real browser.
// - AIAND_SYSTEM_PROXY=0: the machine's own proxy settings stay out of a run.
// - AIAND_CLAUDE_RELOAD_MS=0: `aiand claude off` skips its wait for running sessions.
// - SSH_* cleared: a run from an SSH shell still exercises browser sign-in.
// - CLAUDECODE / OPENCODE cleared: an outer agent session must not make test CLI
//   children refuse `key export` as if an agent had called them.
// - Stub `security` / `secret-tool` first on PATH, exiting 1: the keychain
//   probe and the logout sweep (deleteSecret clears every tier) never reach
//   the real login keychain. Tests that exercise the keychain plant their own
//   stub ahead of this one; hermetic PATHs are built with hermeticPath() in
//   test/helpers.mjs, which always includes AIAND_TEST_STUB_BIN.
// - On Windows that directory also has an inert rg.exe file, representing a
//   machine where ripgrep is already provisioned; preflight never executes it.
// - No PowerShell stub: the DPAPI tier spawns powershell.exe by absolute
//   path under SystemRoot and only on win32. Tests drive it with a fake
//   SystemRoot (plantWindowsTools in test/helpers.mjs; on Windows its .exe
//   stubs are copies of the launcher this file compiles, test/win-stub-launcher.mjs);
//   on a real Windows run DPAPI writes only into the test's own AIAND_CONFIG_DIR.
// - CLAUDE_CONFIG_DIR unset: the Claude Code adapter honours it, so a
//   developer's own setting would point tests at their real settings.json.
// - CODEX_HOME unset: the same for the Codex adapter and its profile file.
// - HERMES_HOME unset: the Hermes adapter honours it, so a developer's own
//   setting would point tests at their real ~/.hermes instead of the temp home.
// - PI_CODING_AGENT_DIR / PI_CODING_AGENT_SESSION_DIR unset: the Pi adapter
//   honours them, so a developer's own setting would point tests at their
//   real Pi config and session history.
// - JOUZU_HOME unset: the Jouzu adapter honours it, so a developer's own
//   setting would point tests at their real Jouzu config.
// - PI_CONFIG_DIR / XDG_DATA_HOME unset: the OMP adapter honours them
//   (config-root rename, XDG-migrated session dir), same reason.
// - COPILOT_HOME / COPILOT_PROVIDERS_CONFIG / COPILOT_MODEL /
//   COPILOT_OFFLINE unset: the Copilot CLI and app adapters honour them,
//   so a developer's own setting would point tests at their real ~/.copilot.
// - FORCE_COLOR unset: it overrides NO_COLOR and forces ANSI on non-TTY
//   streams, flipping the color and table assertions.
// - test/net-guard.mjs: fetch to anything but loopback fails like an offline
//   machine. It is imported here for the test file's own process (NODE_OPTIONS
//   is set too late to reach it: `node --test` runs this file inside each test
//   file's process) and put on NODE_OPTIONS for the CLI children it spawns.
// - test/fake-systemroot.mjs on NODE_OPTIONS: lets a child see a fake
//   SystemRoot on Windows, where node cannot start with one.
// - TMPDIR/TMP/TEMP point at one fresh dir per run: logout and the launcher
//   sweep stale session overlays out of os.tmpdir(), and a test run must
//   only ever sweep its own.
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildLauncher } from "./win-stub-launcher.mjs";

if (!process.env.AIAND_TEST_TMPDIR) {
  // Use the physical root so that a custom link into the test scratch
  // directory cannot trigger a fallback to the system temp directory.
  // This also expands 8.3 short paths on Windows.
  const root = realpathSync.native(tmpdir());
  const scratch = mkdtempSync(join(root, "aiand-test-tmp-"));
  process.env.AIAND_TEST_TMPDIR = scratch;
  process.env.TMPDIR = scratch;
  process.env.TMP = scratch;
  process.env.TEMP = scratch;
  process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
}

if (!process.env.AIAND_TEST_STUB_BIN) {
  const bin = mkdtempSync(join(tmpdir(), "aiand-test-stubs-"));
  // security/secret-tool exit 1 so keychain tiers never reach the real login
  // keychain. pgrep exits 1 and tasklist prints nothing: both are "the app is
  // not running", so no test ever probes the host for a live Copilot app
  // process. Tests that want it running plant a matching stub ahead of this.
  for (const tool of ["security", "secret-tool", "pgrep"]) {
    writeFileSync(join(bin, tool), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, tool), 0o755);
  }
  writeFileSync(join(bin, "tasklist"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "tasklist"), 0o755);
  if (process.platform === "win32") {
    // A shebang file named `tasklist` is invisible to spawn on Windows
    // (PATHEXT); mirror them as .cmd so the real tasklist never runs.
    writeFileSync(join(bin, "pgrep.cmd"), "@echo off\r\nexit /b 1\r\n");
    writeFileSync(join(bin, "tasklist.cmd"), "@echo off\r\nexit /b 0\r\n");
    writeFileSync(join(bin, "rg.exe"), "provisioned test fixture; never executed\r\n");
    // The launcher plantWindowsTools copies in place of a System32 .exe.
    const launcher = buildLauncher(bin);
    if (launcher) process.env.AIAND_TEST_EXE_LAUNCHER = launcher;
  }
  process.env.AIAND_TEST_STUB_BIN = bin;
  process.env.PATH = process.env.PATH ? `${bin}${delimiter}${process.env.PATH}` : bin;
  process.on("exit", () => rmSync(bin, { recursive: true, force: true }));
}
// The live e2e reads the key as AIAND_TEST_LIVE_API_KEY, which the CLI ignores.
if (process.env.AIAND_API_KEY && !process.env.AIAND_TEST_LIVE_API_KEY) {
  process.env.AIAND_TEST_LIVE_API_KEY = process.env.AIAND_API_KEY;
}
// Windows keeps a variable's original casing, and its lookups ignore case.
for (const name of Object.keys(process.env)) {
  const upper = name.toUpperCase();
  if (upper.startsWith("AIAND_") && !upper.startsWith("AIAND_TEST_")) delete process.env[name];
}
process.env.AIAND_NO_BROWSER = "1";
process.env.AIAND_LANG = "en";
// The developer's own proxy settings (scutil, the registry, gsettings) must
// not route a test's requests; the system-proxy tests turn this back on.
process.env.AIAND_SYSTEM_PROXY = "0";
process.env.AIAND_CLAUDE_RELOAD_MS = "0";
delete process.env.CLAUDECODE;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;
delete process.env.HERMES_HOME;
delete process.env.JOUZU_HOME;
delete process.env.SAKANA_HOME;
delete process.env.SAKANA_API_KEY;
delete process.env.PI_CODING_AGENT_DIR;
delete process.env.PI_CODING_AGENT_SESSION_DIR;
delete process.env.PI_CONFIG_DIR;
delete process.env.XDG_DATA_HOME;
delete process.env.COPILOT_HOME;
delete process.env.COPILOT_PROVIDERS_CONFIG;
delete process.env.COPILOT_MODEL;
delete process.env.COPILOT_OFFLINE;
delete process.env.OPENCODE;
delete process.env.FORCE_COLOR;
for (const name of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]) delete process.env[name];

await import("./net-guard.mjs");

for (const preload of ["net-guard.mjs", "fake-systemroot.mjs"]) {
  const guard = `--import=${pathToFileURL(join(import.meta.dirname, preload)).href}`;
  if (!(process.env.NODE_OPTIONS ?? "").includes(guard)) {
    process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, guard].filter(Boolean).join(" ");
  }
}
