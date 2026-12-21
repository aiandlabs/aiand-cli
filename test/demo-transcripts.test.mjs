// The demo recordings' drift guard. Each scene in scripts/demo/scenes.mjs runs
// against the loopback demo gateway in a throwaway sandbox, and its normalized
// NO_COLOR output must match the committed docs/assets/demos/<scene>.<lang>.txt.
// A failure here means CLI wording changed since the videos were recorded:
//   node scripts/demo/run.mjs all --lang all --transcript --write
// then re-render the media (node scripts/demo/render.mjs, or the Demos workflow).
// The tapes VHS types from are generated from the same scenes and must be current.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";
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
});
