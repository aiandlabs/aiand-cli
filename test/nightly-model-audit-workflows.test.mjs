import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const readWorkflow = (name) => readFileSync(join(ROOT, ".github", "workflows", name), "utf8");

const NIGHTLY_WORKFLOWS = [
  "claude-contract.yml",
  "opencode-codex-nightly.yml",
  "pi-jouzu-model-audit.yml",
  "omp-nightly.yml",
  "copilot-nightly.yml",
  "hermes-nightly.yml",
];

describe("nightly model audit workflows", () => {
  test("every nightly workflow uses read-only permissions, SHA-pinned actions, fail-fast false, and no live key", () => {
    for (const file of NIGHTLY_WORKFLOWS) {
      const text = readWorkflow(file);
      assert.match(text, /^\s*schedule:\s*$/m, `${file} must have a schedule trigger`);
      assert.match(text, /cron:\s*["'][^"']+\s+\*\s+\*\s+\*["']/, `${file} must run nightly`);
      assert.match(text, /^\s*workflow_dispatch:\s*$/m, `${file} must allow manual dispatch`);
      assert.match(text, /permissions:\s*\n\s*contents:\s*read/, `${file} must be contents: read`);
      assert.match(text, /fail-fast:\s*false/, `${file} must set fail-fast: false`);
      assert.doesNotMatch(text, /AIAND_API_KEY/, `${file} must stay offline without AIAND_API_KEY`);
      assert.doesNotMatch(text, /^\s*environment:\s*live\b/m, `${file} must not use live env`);
      assert.doesNotMatch(text, /continue-on-error/, `${file} must not mask failures`);

      const usesLines = text.match(/^\s*-?\s*uses:\s*\S+/gm) ?? [];
      assert.ok(usesLines.length >= 2, `${file} must pin checkout and setup-node`);
      for (const line of usesLines) {
        assert.match(line, /@[0-9a-f]{40}\b/, `${file} has unpinned action: ${line.trim()}`);
      }
    }
  });

  test("claude-contract.yml resolves channels via channels.mjs and records resolved.json", () => {
    const text = readWorkflow("claude-contract.yml");
    assert.match(text, /npm run build[\s\S]*node\s+scripts\/claude-contract\/channels\.mjs/);
    assert.match(text, /contract-out\/resolved\.json/);
    assert.match(text, /node\s+\/src\/scripts\/claude-contract\/run\.mjs/);
    assert.doesNotMatch(text, /@anthropic-ai\/claude-code@stable/);
  });

  test("opencode-codex, pi-jouzu, omp, and copilot workflows wire their resolvers and offline smokes", () => {
    const opencodeCodex = readWorkflow("opencode-codex-nightly.yml");
    assert.match(opencodeCodex, /agent:\s*\[opencode,\s*codex\]/);
    assert.match(opencodeCodex, /channel:\s*\[stable,\s*latest,\s*next\]/);
    assert.match(opencodeCodex, /node\s+scripts\/release-channels\.mjs/);
    assert.match(
      opencodeCodex,
      /import\s+\{\s*isExactSemver\s*\}\s+from\s+"\.\/scripts\/release-channels\.mjs"/,
    );
    assert.match(opencodeCodex, /if \[ "\$AGENT" != "opencode" \]; then[\s\S]*--ignore-scripts/);
    assert.match(
      opencodeCodex,
      /NPM_CONFIG_MIN_RELEASE_AGE=0\s+npm\s+install\s+"\$\{install_args\[@\]\}"/,
    );
    assert.match(opencodeCodex, /node\s+"scripts\/\$\{AGENT\}-smoke\.mjs"/);

    const piJouzu = readWorkflow("pi-jouzu-model-audit.yml");
    assert.match(piJouzu, /JOUZU_NO_UPDATE:\s*"1"/);
    assert.match(piJouzu, /agent:\s*\[pi,\s*jouzu\]/);
    assert.match(piJouzu, /channel:\s*\[stable,\s*latest,\s*next\]/);
    assert.match(piJouzu, /node\s+scripts\/agent-release-channels\.mjs/);
    assert.match(piJouzu, /NPM_CONFIG_MIN_RELEASE_AGE=0\s+npm\s+install\s+-g\s+--ignore-scripts/);
    assert.match(piJouzu, /node\s+"scripts\/\$\{AGENT\}-smoke\.mjs"/);

    const omp = readWorkflow("omp-nightly.yml");
    assert.match(omp, /channel:\s*\[stable,\s*latest,\s*next\]/);
    assert.match(omp, /node\s+scripts\/omp-release-smoke\.mjs/);

    const copilot = readWorkflow("copilot-nightly.yml");
    assert.match(copilot, /channel:\s*\[stable,\s*latest,\s*next\]/);
    assert.match(copilot, /node\s+scripts\/agent-release-channels\.mjs\s+copilot/);
    assert.match(copilot, /NPM_CONFIG_MIN_RELEASE_AGE=0\s+npm\s+install\s+-g\s+--ignore-scripts/);
    assert.match(copilot, /node\s+scripts\/copilot-smoke\.mjs\s+"\$CHANNEL"\s+"\$VERSION"/);
  });
});
