import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";
import { AGENTS } from "../dist/agents/registry.js";

const ROOT = join(import.meta.dirname, "..");
const DOCS_DIR = join(ROOT, "docs");

const ROOT_BILINGUAL_PAIRS = [
  ["README.md", "README.ja.md"],
  ["SUPPORT.md", "SUPPORT.ja.md"],
  ["GOVERNANCE.md", "GOVERNANCE.ja.md"],
];

function topLevelDocFiles() {
  return readdirSync(DOCS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();
}

function parseMarkdown(relativePath) {
  const lines = readFileSync(join(ROOT, relativePath), "utf8").split(/\r?\n/);
  const headings = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
  const fences = [];
  let inFence = false;
  let lang = "";
  let current = [];

  for (const line of lines) {
    const fence = /^\s*```(\S*)/.exec(line);
    if (fence) {
      if (!inFence) {
        inFence = true;
        lang = fence[1] || "";
        current = [];
      } else {
        inFence = false;
        fences.push({ lang, lines: current });
      }
      continue;
    }
    if (inFence) {
      current.push(line);
      continue;
    }
    const heading = /^(#{1,6})\s/.exec(line);
    if (heading) headings[heading[1].length] += 1;
  }

  return { headings, fences };
}

function normalizeCodeBlock(lines) {
  return lines
    .map((line) =>
      line
        .replace(/\s+#.*$/, "")
        .replace(/^\s*#.*$/, "")
        .replace(/<[^>]+>/g, "<placeholder>")
        .trim(),
    )
    .filter(Boolean);
}

function extractSection(content, heading) {
  const lines = content.split(/\r?\n/);
  const start = lines.indexOf(heading);
  assert.notEqual(start, -1, `missing heading "${heading}"`);
  const next = lines.slice(start + 1).findIndex((line) => /^##\s/.test(line));
  const end = next === -1 ? lines.length : start + 1 + next;
  return lines.slice(start + 1, end).join("\n");
}

describe("English / Japanese documentation parity", () => {
  const docFiles = topLevelDocFiles();
  const englishDocs = docFiles.filter((name) => !name.endsWith(".ja.md"));
  const japaneseDocs = docFiles.filter((name) => name.endsWith(".ja.md"));

  test("every top-level docs/*.md has a matching .ja.md twin and vice versa", () => {
    const expectedJa = englishDocs.map((name) => name.replace(/\.md$/, ".ja.md"));
    assert.deepEqual(japaneseDocs, expectedJa);
  });

  const allPairs = [
    ...ROOT_BILINGUAL_PAIRS,
    ...englishDocs.map((name) => [`docs/${name}`, `docs/${name.replace(/\.md$/, ".ja.md")}`]),
  ];

  for (const [enPath, jaPath] of allPairs) {
    test(`${enPath} and ${jaPath} have matching headings and fenced code blocks`, () => {
      const en = parseMarkdown(enPath);
      const ja = parseMarkdown(jaPath);

      assert.deepEqual(
        ja.headings,
        en.headings,
        `heading count mismatch between ${enPath} and ${jaPath}`,
      );
      assert.deepEqual(
        ja.fences.map((f) => f.lang),
        en.fences.map((f) => f.lang),
        `fenced code block languages differ between ${enPath} and ${jaPath}`,
      );

      for (let i = 0; i < en.fences.length; i += 1) {
        const lang = en.fences[i].lang;
        // Skip prose/terminal sample blocks whose localized output legitimately differs.
        if (lang === "" || lang === "text") continue;
        assert.deepEqual(
          normalizeCodeBlock(ja.fences[i].lines),
          normalizeCodeBlock(en.fences[i].lines),
          `fenced code block #${i} (${lang}) differs between ${enPath} and ${jaPath}`,
        );
      }
    });
  }
});

describe("Registered agents documentation coverage", () => {
  const registeredIds = AGENTS.map((agent) => agent.id);
  const validAgentTokens = new Set([
    ...registeredIds,
    ...AGENTS.flatMap((agent) => agent.aliases ?? []),
  ]);

  test("every registered agent appears in README.md and README.ja.md supported-agents tables", () => {
    const enTable = extractSection(
      readFileSync(join(ROOT, "README.md"), "utf8"),
      "## Supported agents",
    );
    const jaTable = extractSection(
      readFileSync(join(ROOT, "README.ja.md"), "utf8"),
      "## 対応エージェント",
    );

    for (const id of registeredIds) {
      assert.ok(
        enTable.includes(`\`aiand ${id}\``),
        `README.md Supported agents table is missing registered agent "${id}"`,
      );
      assert.ok(
        jaTable.includes(`\`aiand ${id}\``),
        `README.ja.md 対応エージェント table is missing registered agent "${id}"`,
      );
    }
  });

  test("every registered agent is documented in docs/agents.md and docs/agents.ja.md", () => {
    const enAgents = readFileSync(join(ROOT, "docs/agents.md"), "utf8");
    const jaAgents = readFileSync(join(ROOT, "docs/agents.ja.md"), "utf8");

    for (const id of registeredIds) {
      assert.ok(
        enAgents.includes(`aiand ${id}`),
        `docs/agents.md is missing registered agent "${id}"`,
      );
      assert.ok(
        jaAgents.includes(`aiand ${id}`),
        `docs/agents.ja.md is missing registered agent "${id}"`,
      );
    }
  });

  test("docs do not reference unregistered agent ids in on/off/status or run-agent commands", () => {
    const files = [
      "README.md",
      "README.ja.md",
      ...topLevelDocFiles().map((name) => `docs/${name}`),
    ];
    const agentCommandPattern =
      /\baiand\s+(?:run-agent\s+([a-z][a-z0-9-]*)|([a-z][a-z0-9-]*)\s+(?:on|off|status))\b/g;

    for (const rel of files) {
      const content = readFileSync(join(ROOT, rel), "utf8");
      for (const match of content.matchAll(agentCommandPattern)) {
        const token = match[1] ?? match[2];
        if (token === "agent") continue;
        assert.ok(
          validAgentTokens.has(token),
          `${rel} references unregistered agent "${token}" in "${match[0]}"`,
        );
      }
    }
  });
});
