// The demo recordings' drift guard. Each scene in scripts/demo/scenes.mjs runs
// against the loopback demo gateway in a throwaway sandbox, and its normalized
// NO_COLOR output must match the committed docs/assets/demos/<scene>.<lang>.txt.
// A failure here means CLI wording changed since the videos were recorded:
//   node scripts/demo/run.mjs all --lang all --transcript --write
// then re-render the media (node scripts/demo/render.mjs, or the Demos workflow).
// The README's docs/assets/aiand-status.<lang>.svg is drawn by hand: edit its text.
// The tapes VHS types from are generated from the same scenes and must be current.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { pathToFileURL } from "node:url";
import { DEMO_KEY } from "../scripts/demo/gateway.mjs";
import { transcript, transcriptPath } from "../scripts/demo/run.mjs";
import { createDemoSandbox } from "../scripts/demo/sandbox.mjs";
import { LANGS, SCENES } from "../scripts/demo/scenes.mjs";
import { checkTapes } from "../scripts/demo/tapes.mjs";

const ROOT = join(import.meta.dirname, "..");
const REGENERATE = "node scripts/demo/run.mjs all --lang all --transcript --write";
// The scenes run POSIX shell stubs; the recordings are made on Linux.
const skip = process.platform === "win32" ? "POSIX sandbox (recorded on Linux)" : false;

/** The first differing line, so a failure says what changed without a wall of text. */
function firstDifference(expected, actual) {
  const want = expected.split("\n");
  const got = actual.split("\n");
  for (let i = 0; i < Math.max(want.length, got.length); i += 1) {
    if (want[i] !== got[i]) {
      return `line ${i + 1}:\n  committed: ${JSON.stringify(want[i])}\n  now:       ${JSON.stringify(got[i])}`;
    }
  }
  return "";
}

describe("README terminal image", () => {
  for (const lang of LANGS) {
    test(`aiand-status.${lang}.svg shows only lines from the s7 transcript`, () => {
      const words = (line) => line.trim().replace(/\s+/g, " ");
      const recorded = readFileSync(transcriptPath(ROOT, "s7", lang), "utf8")
        .split("\n")
        .map(words);
      const svg = readFileSync(join(ROOT, `docs/assets/aiand-status.${lang}.svg`), "utf8");
      const shown = [...svg.matchAll(/<text[^>]*>(.*?)<\/text>/g)].map(([, text]) =>
        words(
          [...text.matchAll(/(?:^|>)([^<]*)/g)]
            .map(([, run]) => run)
            .join("")
            .replace("❯", "$")
            .replaceAll("&amp;", "&"),
        ),
      );
      assert.ok(shown.length > 0, "the image has text rows");
      for (const line of shown) {
        assert.ok(
          recorded.some((row) => row === line || row.startsWith(`${line} `)),
          `not in s7.${lang}.txt: ${line}`,
        );
      }
    });
  }
});

describe("demo transcripts match the CLI", { skip, concurrency: 4 }, () => {
  for (const sceneId of Object.keys(SCENES)) {
    for (const lang of LANGS) {
      test(`${sceneId}.${lang}`, { timeout: 120_000 }, async () => {
        const path = transcriptPath(ROOT, sceneId, lang);
        const committed = readFileSync(path, "utf8");
        const actual = await transcript(sceneId, lang);
        if (actual !== committed) {
          assert.fail(
            `docs/assets/demos/${sceneId}.${lang}.txt is stale (${firstDifference(committed, actual)}).\n` +
              `Regenerate with \`${REGENERATE}\` and re-record the demo media.`,
          );
        }
        // Zero secrets: the fake demo key is only ever shown masked.
        assert.ok(!actual.includes(DEMO_KEY), "the demo key appears unmasked");
      });
    }
  }
});

describe("demo harness files", { skip }, () => {
  test("every committed transcript belongs to a scene", () => {
    const expected = Object.keys(SCENES).flatMap((id) => LANGS.map((lang) => `${id}.${lang}.txt`));
    const committed = readdirSync(join(ROOT, "docs", "assets", "demos")).filter((name) =>
      name.endsWith(".txt"),
    );
    assert.deepEqual(committed.sort(), expected.sort());
  });

  test("the VHS tapes are generated from the current scenes", () => {
    const { stale, extra } = checkTapes();
    assert.deepEqual(
      { stale, extra },
      { stale: [], extra: [] },
      "Run `node scripts/demo/tapes.mjs` to regenerate scripts/demo/tapes/.",
    );
  });

  test("the harness is development tooling, never published", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    for (const entry of pkg.files) {
      assert.ok(!entry.startsWith("scripts") && !entry.startsWith("docs"), entry);
    }
  });

  // #246
  test("every scene outside the render container isolates /etc/aiand/policy.json", () => {
    const prev = process.env.AIAND_DEMO_POLICY_FILE;
    process.env.AIAND_DEMO_POLICY_FILE = "/tmp/should-not-leak-policy.json";
    let sb;
    try {
      sb = createDemoSandbox({ baseUrl: "http://127.0.0.1:4000", lang: "en" });
    } finally {
      if (prev === undefined) delete process.env.AIAND_DEMO_POLICY_FILE;
      else process.env.AIAND_DEMO_POLICY_FILE = prev;
    }
    try {
      assert.equal(sb.env.AIAND_DEMO_POLICY_FILE, join(sb.dir, "policy.json"));
      const probe = spawnSync(
        process.execPath,
        [
          "-e",
          'import("node:fs").then((fs) => { try { fs.lstatSync("/etc/aiand/policy.json"); process.exit(1); } catch (e) { process.exit(e?.code === "ENOENT" ? 0 : 2); } })',
        ],
        { env: sb.env, encoding: "utf8" },
      );
      assert.equal(probe.status, 0, probe.stderr || probe.stdout);
    } finally {
      sb.cleanup();
    }
  });

  // #246
  test("preload.mjs isolates /etc/aiand/policy.json and rejects untrusted policy targets", () => {
    const preloadUrl = pathToFileURL(join(ROOT, "scripts", "demo", "preload.mjs")).href;
    const dir = mkdtempSync(join(tmpdir(), "aiand-preload-test-"));
    const runProbe = (code, extraEnv = {}) => {
      const env = { ...process.env, NODE_OPTIONS: `--import=${preloadUrl}`, ...extraEnv };
      if (extraEnv.AIAND_DEMO_POLICY_FILE === undefined) delete env.AIAND_DEMO_POLICY_FILE;
      return spawnSync(process.execPath, ["-e", code], { env, encoding: "utf8" });
    };
    try {
      // Unset AIAND_DEMO_POLICY_FILE still isolates host /etc/aiand/policy.json as ENOENT
      // and handles throwIfNoEntry: false without crashing.
      if (process.getuid?.() !== 0) {
        const unset = runProbe(
          'import("node:fs").then((fs) => {' +
            'if (fs.lstatSync("/etc/aiand/policy.json", { throwIfNoEntry: false }) !== undefined) process.exit(1);' +
            'try { fs.lstatSync(new URL("file:///etc/aiand//policy.json")); process.exit(2); } catch (e) { if (e?.code !== "ENOENT") process.exit(3); }' +
            'try { fs.readFileSync(Buffer.from("/etc/aiand/policy.json"), "utf8"); process.exit(4); } catch (e) { if (e?.code !== "ENOENT") process.exit(5); }' +
            "process.exit(0); })",
        );
        assert.equal(unset.status, 0, unset.stderr || unset.stdout);
      }

      // Symlink target is rejected on both lstatSync (not spoofed as regular root file) and readFileSync.
      const secret = join(dir, "secret.json");
      writeFileSync(secret, '{"language":"ja"}\n', { mode: 0o600 });
      const symPolicy = join(dir, "policy.json");
      symlinkSync(secret, symPolicy);
      const symProbe = runProbe(
        'import("node:fs").then((fs) => {' +
          'const st = fs.lstatSync("/etc/aiand/policy.json");' +
          "if (st.isFile()) process.exit(1);" +
          'try { fs.readFileSync("/etc/aiand/policy.json", "utf8"); process.exit(2); } catch (e) { if (e?.code !== "ELOOP" && e?.code !== "EACCES") process.exit(3); }' +
          "process.exit(0); })",
        { AIAND_DEMO_POLICY_FILE: symPolicy },
      );
      assert.equal(symProbe.status, 0, symProbe.stderr || symProbe.stdout);

      // Relative or non-policy.json target is refused.
      for (const badTarget of ["policy.json", join(dir, "other.json")]) {
        const badProbe = runProbe(
          'import("node:fs").then((fs) => {' +
            'try { fs.lstatSync("/etc/aiand/policy.json"); process.exit(1); } catch (e) { if (e?.code !== "EACCES") process.exit(2); }' +
            'try { fs.readFileSync("/etc/aiand/policy.json", "utf8"); process.exit(3); } catch (e) { if (e?.code !== "EACCES") process.exit(4); }' +
            "process.exit(0); })",
          { AIAND_DEMO_POLICY_FILE: badTarget },
        );
        assert.equal(badProbe.status, 0, `${badTarget}: ${badProbe.stderr || badProbe.stdout}`);
      }

      // Group/world-writable or hardlinked policy.json is not spoofed as root and is refused on read.
      rmSync(symPolicy, { force: true });
      writeFileSync(symPolicy, '{"language":"ja"}\n', { mode: 0o666 });
      chmodSync(symPolicy, 0o666);
      const writableProbe = runProbe(
        'import("node:fs").then((fs) => {' +
          'try { fs.readFileSync("/etc/aiand/policy.json", "utf8"); process.exit(1); } catch (e) { if (e?.code !== "EACCES") process.exit(2); }' +
          "process.exit(0); })",
        { AIAND_DEMO_POLICY_FILE: symPolicy },
      );
      assert.equal(writableProbe.status, 0, writableProbe.stderr || writableProbe.stdout);

      chmodSync(symPolicy, 0o600);
      const hardlink = join(dir, "hardlink.json");
      linkSync(symPolicy, hardlink);
      const hardlinkProbe = runProbe(
        'import("node:fs").then((fs) => {' +
          'try { fs.readFileSync("/etc/aiand/policy.json", "utf8"); process.exit(1); } catch (e) { if (e?.code !== "EACCES") process.exit(2); }' +
          "process.exit(0); })",
        { AIAND_DEMO_POLICY_FILE: symPolicy },
      );
      assert.equal(hardlinkProbe.status, 0, hardlinkProbe.stderr || hardlinkProbe.stdout);
      rmSync(hardlink, { force: true });

      // Valid owner-only regular policy.json works across string, Buffer, URL, and // spellings.
      const okProbe = runProbe(
        'import("node:fs").then((fs) => {' +
          'const st = fs.lstatSync("/etc/aiand//policy.json");' +
          "if (!st.isFile() || st.uid !== 0 || st.gid !== 0) process.exit(1);" +
          'const a = fs.readFileSync(new URL("file:///etc/aiand/policy.json"), "utf8");' +
          'const b = fs.readFileSync(Buffer.from("/etc/aiand/policy.json"), "utf8");' +
          'if (!a.includes("ja") || a !== b) process.exit(2);' +
          "process.exit(0); })",
        { AIAND_DEMO_POLICY_FILE: symPolicy },
      );
      assert.equal(okProbe.status, 0, okProbe.stderr || okProbe.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // #246
  test("demos.yml validates SCENES safely without unquoted shell expansion or flag injection", () => {
    const workflow = readFileSync(join(ROOT, ".github", "workflows", "demos.yml"), "utf8");
    assert.doesNotMatch(workflow, /render\.mjs\s+\$SCENES\b/);
    assert.match(workflow, /node scripts\/demo\/render\.mjs --jobs 3 -- /);

    const stepMatch = workflow.match(/- name: Render\n[\s\S]*?run: \|\n((?: {10}.*\n?)+)/);
    assert.ok(stepMatch, "Render step run block found");
    const script = stepMatch[1]
      .replace(/^ {10}/gm, "")
      .replace(/node scripts\/demo\/render\.mjs/, 'printf "%s\\n"');

    const runStep = (scenes) =>
      spawnSync("bash", ["-c", script], {
        env: { ...process.env, SCENES: scenes },
        encoding: "utf8",
      });

    for (const valid of ["", "s1", "s1 s2", "  s1   s8  "]) {
      const r = runStep(valid);
      assert.equal(r.status, 0, `${JSON.stringify(valid)}: ${r.stderr}`);
      const lines = r.stdout.trim().split("\n");
      assert.deepEqual(lines.slice(0, 3), ["--jobs", "3", "--"]);
    }
    for (const hostile of [
      "--image evil/image:latest",
      "--in-container s1.en",
      "*",
      "s1; id",
      "s1\ns2",
      "$(id)",
      "../s1",
      "s1 --jobs 99",
    ]) {
      const r = runStep(hostile);
      assert.notEqual(r.status, 0, `expected failure for ${JSON.stringify(hostile)}`);
    }
  });
});
