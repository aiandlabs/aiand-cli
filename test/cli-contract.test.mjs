import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { constants, homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { AGENTS, findAgent } from "../dist/agents/registry.js";
import { agentHelp } from "../dist/commands/agent.js";
import { COMMANDS, findCommand } from "../dist/commands/index.js";
import { configDir, configPath, credentialsPath } from "../dist/config.js";
import {
  LINUX_POLICY_PATH,
  MACOS_POLICY_PATH,
  MACOS_USER_POLICY_PATH,
  readMacOSPolicy,
  WINDOWS_MACHINE_POLICY_KEY,
  WINDOWS_USER_POLICY_KEY,
} from "../dist/policy.js";
import {
  BIN,
  CLOSED_URL,
  catalogModel,
  cliEnv,
  FAKE_API_KEY,
  harnessEnv,
  hermeticPath,
  plantStub,
  runCli,
  seedCatalogCache,
  waitFor,
  withEnv,
  withMockGateway,
  withTestEnv,
} from "./helpers.mjs";

const { EXIT } = await import("../dist/cli/errors.js");
const { VERSION } = await import("../dist/api/client.js");

/**
 * @template T
 * @param {string} label
 * @param {readonly T[]} manifest
 * @param {ReadonlyArray<readonly [string, readonly T[]]>} inventories
 * @param {(rows: readonly T[]) => T[]} normalize
 */
function assertStableRows(label, manifest, inventories, normalize) {
  const expected = normalize(manifest);
  for (const [name, rows] of inventories) {
    assert.deepEqual(normalize(rows), expected, `${label}: ${name} differs from the 1.0 manifest`);
  }
}

/**
 * @param {ReadonlyArray<{ key: string, code: number }>} rows
 * @returns {Array<{ key: string, code: number }>}
 */
function normalizeExits(rows) {
  return rows.map(({ key, code }) => ({ key, code })).sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * @param {URL} url
 * @param {string} heading
 * @returns {Array<{ key: string, code: number }>}
 */
function readExitContract(url, heading) {
  const lines = readFileSync(url, "utf8").split(/\r?\n/);
  const start = lines.indexOf(`## ${heading}`);
  if (start === -1) throw new Error(`Missing exit-code section ${heading} in ${url}`);

  const nextSection = lines.slice(start + 1).findIndex((line) => /^##(?!#)\s/.test(line));
  const end = nextSection === -1 ? lines.length : start + 1 + nextSection;
  const section = lines.slice(start + 1, end);
  const tableStart = section.findIndex((line) => line.trimStart().startsWith("|"));
  let tableEnd = tableStart;
  while (tableEnd !== -1 && tableEnd < section.length) {
    if (!section[tableEnd].trimStart().startsWith("|")) break;
    tableEnd += 1;
  }

  const rows = [];
  const keys = new Set();
  const codes = new Set();
  for (const line of section.slice(tableStart + 2, tableEnd)) {
    const cells = line
      .trim()
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());
    const codeCell = /^`([^`]*)`$/.exec(cells[0] ?? "")?.[1];
    const key = /^`([^`]*)`$/.exec(cells.at(-1) ?? "")?.[1];
    if (codeCell === undefined || !key) {
      throw new Error(`Malformed exit-code contract row in ${url}: ${line}`);
    }
    if (!/^\d+$/.test(codeCell)) {
      throw new Error(`Malformed numeric exit code in ${url}: ${codeCell}`);
    }
    const code = Number(codeCell);
    if (!Number.isSafeInteger(code)) {
      throw new Error(`Malformed numeric exit code in ${url}: ${codeCell}`);
    }
    if (keys.has(key)) throw new Error(`Duplicate exit contract key ${key} in ${url}`);
    if (codes.has(code)) throw new Error(`Duplicate exit contract code ${code} in ${url}`);
    keys.add(key);
    codes.add(code);
    rows.push({ key, code });
  }
  if (rows.length === 0) throw new Error(`No exit-code contract rows in ${url}`);
  return rows;
}

/**
 * @param {URL} url
 * @param {string} heading
 * @returns {Array<{ kind: "command" | "agent", name: string, aliases: string[] }>}
 */
function readDispatchContract(url, heading) {
  const lines = readFileSync(url, "utf8").split(/\r?\n/);
  const start = lines.indexOf(`### ${heading}`);
  if (start === -1) throw new Error(`Missing dispatch contract subsection ${heading} in ${url}`);

  const nextSection = lines.slice(start + 1).findIndex((line) => /^#{1,3}(?!#)\s/.test(line));
  const end = nextSection === -1 ? lines.length : start + 1 + nextSection;
  const section = lines.slice(start + 1, end);
  const tableStart = section.findIndex((line) => line.trimStart().startsWith("|"));
  if (tableStart === -1) throw new Error(`No dispatch contract table in ${heading} in ${url}`);
  let tableEnd = tableStart;
  while (tableEnd < section.length && section[tableEnd].trimStart().startsWith("|")) {
    tableEnd += 1;
  }
  const table = section.slice(tableStart, tableEnd);
  if (table.length < 3) throw new Error(`Malformed dispatch contract table in ${url}`);

  const cellsFor = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) {
      throw new Error(`Malformed dispatch contract row in ${url}: ${line}`);
    }
    return trimmed
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());
  };

  const header = cellsFor(table[0]);
  const kindColumn = header.indexOf("Kind");
  const nameColumn = header.indexOf("Name");
  const aliasesColumn = header.indexOf("Aliases");
  if (header.length !== 4 || kindColumn === -1 || nameColumn === -1 || aliasesColumn === -1) {
    throw new Error(`Malformed dispatch contract header in ${url}: ${table[0]}`);
  }
  const separator = cellsFor(table[1]);
  if (separator.length !== header.length || separator.some((cell) => !/^:?-{3,}:?$/.test(cell))) {
    throw new Error(`Malformed dispatch contract separator in ${url}: ${table[1]}`);
  }

  const rows = [];
  const names = new Set();
  for (const line of table.slice(2)) {
    const cells = cellsFor(line);
    const kind = cells[kindColumn];
    const name = /^`([^`]+)`$/.exec(cells[nameColumn] ?? "")?.[1];
    if (cells.length !== header.length || (kind !== "command" && kind !== "agent") || !name) {
      throw new Error(`Malformed dispatch contract row in ${url}: ${line}`);
    }
    if (names.has(name)) throw new Error(`Duplicate dispatch contract name ${name} in ${url}`);

    const aliasesCell = cells[aliasesColumn];
    const aliases =
      aliasesCell === "" || aliasesCell === "-"
        ? []
        : aliasesCell.split(",").map((cell) => {
            const alias = /^`([^`]+)`$/.exec(cell)?.[1];
            if (!alias) throw new Error(`Malformed dispatch contract alias in ${url}: ${line}`);
            return alias;
          });
    if (new Set(aliases).size !== aliases.length) {
      throw new Error(`Duplicate dispatch contract alias in ${url}: ${line}`);
    }
    names.add(name);
    rows.push({ kind, name, aliases: aliases.sort() });
  }
  if (rows.length === 0) throw new Error(`No dispatch contract rows in ${url}`);
  return rows;
}

/**
 * @param {ReadonlyArray<{ kind: "command" | "agent", name: string, aliases: string[] }>} rows
 * @returns {Array<{ kind: "command" | "agent", name: string, aliases: string[] }>}
 */
function normalizeDispatch(rows) {
  return rows
    .map(({ kind, name, aliases }) => ({ kind, name, aliases: [...aliases].sort() }))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}

/**
 * @returns {Array<{ kind: "command" | "agent", name: string, aliases: string[] }>}
 */
function runtimeDispatchContract() {
  return normalizeDispatch([
    ...COMMANDS.map((command) => ({
      kind: "command",
      name: command.name,
      aliases: command.aliases ?? [],
    })),
    ...AGENTS.map((agent) => ({
      kind: "agent",
      name: agent.id,
      aliases: agent.aliases ?? [],
    })),
  ]);
}

const english = readExitContract(new URL("../README.md", import.meta.url), "Exit codes");
const japanese = readExitContract(new URL("../README.ja.md", import.meta.url), "終了コード");
// Literal 1.0 manifest: append new pairs; never rewrite or reorder enrolled rows.
const stableExitManifest = [
  { key: "OK", code: 0 },
  { key: "ERROR", code: 1 },
  { key: "NOT_SIGNED_IN", code: 2 },
  { key: "LOGIN_DENIED", code: 3 },
  { key: "BUG", code: 70 },
  { key: "NOT_FOUND", code: 127 },
  { key: "INTERRUPTED", code: 130 },
  { key: "SIGTERM", code: 143 },
];

for (const { key, code } of english) {
  test(`exit contract ${key} is ${code}`, () => {
    if (key === "SIGTERM") {
      assert.equal(code, 128 + constants.signals.SIGTERM);
      return;
    }
    assert.equal(Object.hasOwn(EXIT, key), true, `EXIT has its own ${key} property`);
    assert.equal(EXIT[key], code);
  });
}

test("stable exit-code manifest matches runtime and both READMEs", () => {
  assertStableRows(
    "exit codes",
    stableExitManifest,
    [
      ["English", english],
      ["Japanese", japanese],
      [
        "runtime",
        [
          ...Object.entries(EXIT).map(([key, code]) => ({ key, code })),
          { key: "SIGTERM", code: 128 + constants.signals.SIGTERM },
        ],
      ],
    ],
    normalizeExits,
  );
});

const englishDispatch = readDispatchContract(
  new URL("../README.md", import.meta.url),
  "Command and agent name contract",
);
const japaneseDispatch = readDispatchContract(
  new URL("../README.ja.md", import.meta.url),
  "コマンド名とエージェント名のコントラクト",
);

// Literal 1.0 manifest: append owners and extend an existing owner's aliases in place.
const stableDispatchManifest = [
  { kind: "command", name: "login", aliases: [] },
  { kind: "command", name: "logout", aliases: [] },
  { kind: "command", name: "whoami", aliases: [] },
  { kind: "command", name: "run", aliases: ["ask"] },
  { kind: "command", name: "chat", aliases: [] },
  { kind: "command", name: "models", aliases: ["ls-models"] },
  { kind: "command", name: "logs", aliases: [] },
  { kind: "command", name: "usage", aliases: ["analytics"] },
  { kind: "command", name: "orgs", aliases: [] },
  { kind: "command", name: "config", aliases: [] },
  { kind: "command", name: "init", aliases: [] },
  { kind: "command", name: "restore", aliases: [] },
  { kind: "command", name: "status", aliases: [] },
  { kind: "command", name: "run-agent", aliases: [] },
  { kind: "command", name: "key", aliases: [] },
  { kind: "agent", name: "opencode", aliases: ["code"] },
  { kind: "agent", name: "claude", aliases: ["claude-code"] },
  { kind: "agent", name: "codex", aliases: [] },
  { kind: "agent", name: "pi", aliases: [] },
  { kind: "agent", name: "omp", aliases: ["oh-my-pi"] },
  { kind: "agent", name: "copilot", aliases: [] },
  { kind: "agent", name: "copilot-app", aliases: [] },
  { kind: "agent", name: "hermes", aliases: ["hermes-agent"] },
  { kind: "agent", name: "jouzu", aliases: ["jz"] },
  { kind: "agent", name: "sakana", aliases: [] },
  { kind: "command", name: "sync", aliases: [] },
  { kind: "agent", name: "openwebui", aliases: [] },
];

for (const { kind, name, aliases } of englishDispatch) {
  test(`dispatch contract ${kind}:${name} resolves to its runtime owner`, () => {
    const expected =
      kind === "command"
        ? COMMANDS.find((command) => command.name === name)
        : AGENTS.find((agent) => agent.id === name);
    assert.ok(expected, `${kind} ${name} is registered`);

    for (const dispatchName of [name, ...aliases]) {
      const owner = kind === "command" ? findCommand(dispatchName) : findAgent(dispatchName);
      assert.equal(owner, expected, `${dispatchName} resolves to the documented ${kind} ${name}`);
      assert.equal(kind === "command" ? owner?.name : owner?.id, name);
    }
  });
}

test("stable dispatch manifest matches runtime and both READMEs", () => {
  assertStableRows(
    "dispatch",
    stableDispatchManifest,
    [
      ["English", englishDispatch],
      ["Japanese", japaneseDispatch],
      ["runtime", runtimeDispatchContract()],
    ],
    normalizeDispatch,
  );
});

test("command and agent names and aliases have one dispatch owner", () => {
  const owners = new Map([
    ["help", "top-level help"],
    ["banner", "top-level banner"],
  ]);
  for (const command of COMMANDS) {
    for (const name of [command.name, ...(command.aliases ?? [])]) {
      assert.ok(!owners.has(name), `${name} is already owned by ${owners.get(name)}`);
      owners.set(name, `command:${command.name}`);
    }
  }
  for (const agent of AGENTS) {
    for (const name of [agent.id, ...(agent.aliases ?? [])]) {
      assert.ok(!owners.has(name), `${name} is already owned by ${owners.get(name)}`);
      owners.set(name, `agent:${agent.id}`);
    }
  }
});

/** @typedef {{ owner: string, long: string, short: string | null, takesValue: boolean }} FlagRow */

/**
 * @param {URL} url
 * @param {string} heading
 * @returns {FlagRow[]}
 */
function readFlagContract(url, heading) {
  const lines = readFileSync(url, "utf8").split(/\r?\n/);
  const start = lines.indexOf(`### ${heading}`);
  if (start === -1) throw new Error(`Missing flag contract subsection ${heading} in ${url}`);

  const nextSection = lines.slice(start + 1).findIndex((line) => /^#{1,3}(?!#)\s/.test(line));
  const end = nextSection === -1 ? lines.length : start + 1 + nextSection;
  const section = lines.slice(start + 1, end);
  const tableStart = section.findIndex((line) => line.trimStart().startsWith("|"));
  if (tableStart === -1) throw new Error(`No flag contract table in ${heading} in ${url}`);
  let tableEnd = tableStart;
  while (tableEnd < section.length && section[tableEnd].trimStart().startsWith("|")) {
    tableEnd += 1;
  }
  const table = section.slice(tableStart, tableEnd);
  if (table.length < 3) throw new Error(`Malformed flag contract table in ${url}`);

  const cellsFor = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) {
      throw new Error(`Malformed flag contract row in ${url}: ${line}`);
    }
    return trimmed
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());
  };

  const header = cellsFor(table[0]);
  const expectedColumns = ["Owner", "Long flag", "Short flag", "Takes value"];
  if (
    header.length !== expectedColumns.length + 1 ||
    expectedColumns.some((column, index) => header[index] !== column) ||
    header.at(-1) === ""
  ) {
    throw new Error(`Malformed flag contract header in ${url}: ${table[0]}`);
  }
  const separator = cellsFor(table[1]);
  if (separator.length !== header.length || separator.some((cell) => !/^:?-{3,}:?$/.test(cell))) {
    throw new Error(`Malformed flag contract separator in ${url}: ${table[1]}`);
  }

  const rows = [];
  const longFlags = new Set();
  const shortFlags = new Set();
  for (const line of table.slice(2)) {
    const cells = cellsFor(line);
    const [owner, longCell, shortCell, takesValueCell, description] = cells;
    const long = /^`(--[a-z0-9]+(?:-[a-z0-9]+)*)`$/.exec(longCell ?? "")?.[1];
    const short =
      shortCell === "-" ? null : (/^`(-[a-z0-9])`$/i.exec(shortCell ?? "")?.[1] ?? undefined);
    if (
      cells.length !== header.length ||
      !/^(?:top-level|(?:command|agent):[a-z0-9]+(?:-[a-z0-9]+)*)$/.test(owner ?? "") ||
      long === undefined ||
      short === undefined ||
      description === ""
    ) {
      throw new Error(`Malformed flag contract row in ${url}: ${line}`);
    }
    if (takesValueCell !== "yes" && takesValueCell !== "no") {
      throw new Error(`Malformed takes-value cell in ${url}: ${line}`);
    }

    const longKey = `${owner} ${long}`;
    if (longFlags.has(longKey)) throw new Error(`Duplicate flag contract row ${longKey} in ${url}`);
    longFlags.add(longKey);
    if (short !== null) {
      const shortKey = `${owner} ${short}`;
      if (shortFlags.has(shortKey)) {
        throw new Error(`Duplicate flag contract short alias ${shortKey} in ${url}`);
      }
      shortFlags.add(shortKey);
    }
    rows.push({ owner, long, short, takesValue: takesValueCell === "yes" });
  }
  if (rows.length === 0) throw new Error(`No flag contract rows in ${url}`);
  return rows;
}

/**
 * @param {string} owner
 * @param {string} help
 * @param {string} [heading="Options"]
 * @returns {FlagRow[]}
 */
function readHelpFlags(owner, help, heading = "Options") {
  const lines = stripVTControlCharacters(help).split(/\r?\n/);
  const start = lines.indexOf(heading);
  if (start === -1) return [];

  const rows = [];
  const longFlags = new Set();
  const shortFlags = new Set();
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") break;
    const option =
      /^\s+(?:(-[a-z0-9]),\s+)?(--[a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+(<[^>]+>))?(?:\s+|$)/i.exec(line);
    if (!option) {
      if (/^\s+(?:-\S+,\s+)?--/.test(line)) {
        throw new Error(`Malformed help flag for ${owner}: ${line}`);
      }
      continue;
    }
    const [, short = null, long, value] = option;
    if (longFlags.has(long)) throw new Error(`Duplicate help flag ${owner} ${long}`);
    longFlags.add(long);
    if (short !== null) {
      if (shortFlags.has(short)) throw new Error(`Duplicate help short alias ${owner} ${short}`);
      shortFlags.add(short);
    }
    rows.push({ owner, long, short, takesValue: value !== undefined });
  }
  return rows;
}

/**
 * @param {ReadonlyArray<FlagRow>} rows
 * @returns {FlagRow[]}
 */
function normalizeFlags(rows) {
  return rows
    .map(({ owner, long, short, takesValue }) => ({ owner, long, short, takesValue }))
    .sort((a, b) => a.owner.localeCompare(b.owner) || a.long.localeCompare(b.long));
}

/** @returns {Promise<FlagRow[]>} */
async function runtimeFlagContract() {
  const topLevel = await runCli(["--help"], { env: cliEnv() });
  assert.equal(topLevel.code, 0, `top-level help exits successfully: ${topLevel.stderr}`);
  return [
    ...readHelpFlags("top-level", `${topLevel.stdout}\n${topLevel.stderr}`, "Global options"),
    ...COMMANDS.flatMap((command) => readHelpFlags(`command:${command.name}`, command.help)),
    ...AGENTS.flatMap((agent) => readHelpFlags(`agent:${agent.id}`, agentHelp(agent))),
  ];
}

const sandbox = withTestEnv("aiand-cli-contract-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "config");
});

const englishFlags = readFlagContract(new URL("../README.md", import.meta.url), "Flag contract");
const japaneseFlags = readFlagContract(
  new URL("../README.ja.md", import.meta.url),
  "フラグのコントラクト",
);

// Literal 1.0 manifest: append rows in help and both references; never rewrite enrolled rows.
const stableFlagManifest = [
  { owner: "top-level", long: "--profile", short: null, takesValue: true },
  { owner: "top-level", long: "--base-url", short: null, takesValue: true },
  { owner: "top-level", long: "--lang", short: null, takesValue: true },
  { owner: "top-level", long: "--json", short: null, takesValue: false },
  { owner: "top-level", long: "--help", short: "-h", takesValue: false },
  { owner: "top-level", long: "--version", short: "-v", takesValue: false },
  { owner: "command:login", long: "--base-url", short: null, takesValue: true },
  { owner: "command:login", long: "--profile", short: null, takesValue: true },
  { owner: "command:login", long: "--force", short: null, takesValue: false },
  { owner: "command:login", long: "--keep-remote", short: null, takesValue: false },
  { owner: "command:login", long: "--paste", short: null, takesValue: false },
  { owner: "command:login", long: "--with-token", short: null, takesValue: false },
  { owner: "command:logout", long: "--profile", short: null, takesValue: true },
  { owner: "command:logout", long: "--keep-remote", short: null, takesValue: false },
  { owner: "command:logout", long: "--revoke", short: null, takesValue: false },
  { owner: "command:logout", long: "--all", short: null, takesValue: false },
  { owner: "command:logout", long: "--force", short: null, takesValue: false },
  { owner: "command:whoami", long: "--json", short: null, takesValue: false },
  { owner: "command:whoami", long: "--local", short: null, takesValue: false },
  { owner: "command:whoami", long: "--profile", short: null, takesValue: true },
  { owner: "command:run", long: "--model", short: "-m", takesValue: true },
  { owner: "command:run", long: "--system", short: null, takesValue: true },
  { owner: "command:run", long: "--max-tokens", short: null, takesValue: true },
  { owner: "command:run", long: "--temperature", short: null, takesValue: true },
  { owner: "command:run", long: "--top-p", short: null, takesValue: true },
  { owner: "command:run", long: "--reasoning-effort", short: null, takesValue: true },
  { owner: "command:run", long: "--stop", short: null, takesValue: true },
  { owner: "command:run", long: "--show-reasoning", short: null, takesValue: false },
  { owner: "command:run", long: "--no-stream", short: null, takesValue: false },
  { owner: "command:run", long: "--json", short: null, takesValue: false },
  { owner: "command:run", long: "--quiet", short: "-q", takesValue: false },
  { owner: "command:chat", long: "--model", short: "-m", takesValue: true },
  { owner: "command:chat", long: "--system", short: null, takesValue: true },
  { owner: "command:chat", long: "--max-tokens", short: null, takesValue: true },
  { owner: "command:chat", long: "--temperature", short: null, takesValue: true },
  { owner: "command:chat", long: "--reasoning-effort", short: null, takesValue: true },
  { owner: "command:chat", long: "--show-reasoning", short: null, takesValue: false },
  { owner: "command:models", long: "--search", short: null, takesValue: true },
  { owner: "command:models", long: "--capability", short: null, takesValue: true },
  { owner: "command:models", long: "--sort", short: null, takesValue: true },
  { owner: "command:models", long: "--long", short: null, takesValue: false },
  { owner: "command:models", long: "--json", short: null, takesValue: false },
  { owner: "command:logs", long: "--range", short: null, takesValue: true },
  { owner: "command:logs", long: "--errors", short: null, takesValue: false },
  { owner: "command:logs", long: "--limit", short: null, takesValue: true },
  { owner: "command:logs", long: "--follow", short: null, takesValue: false },
  { owner: "command:logs", long: "--interval", short: null, takesValue: true },
  { owner: "command:logs", long: "--json", short: null, takesValue: false },
  { owner: "command:usage", long: "--range", short: null, takesValue: true },
  { owner: "command:usage", long: "--metrics", short: null, takesValue: false },
  { owner: "command:usage", long: "--json", short: null, takesValue: false },
  { owner: "command:orgs", long: "--json", short: null, takesValue: false },
  { owner: "command:init", long: "--all", short: null, takesValue: false },
  { owner: "command:init", long: "--off", short: null, takesValue: false },
  { owner: "command:init", long: "--force", short: null, takesValue: false },
  { owner: "command:init", long: "--json", short: null, takesValue: false },
  { owner: "command:init", long: "--profile", short: null, takesValue: true },
  { owner: "command:restore", long: "--force", short: null, takesValue: false },
  { owner: "command:restore", long: "--json", short: null, takesValue: false },
  { owner: "command:restore", long: "--help", short: "-h", takesValue: false },
  { owner: "command:status", long: "--json", short: null, takesValue: false },
  { owner: "command:status", long: "--local", short: null, takesValue: false },
  { owner: "command:status", long: "--profile", short: null, takesValue: true },
  { owner: "command:run-agent", long: "--model", short: null, takesValue: true },
  { owner: "command:run-agent", long: "--fast-model", short: null, takesValue: true },
  { owner: "command:run-agent", long: "--profile", short: null, takesValue: true },
  { owner: "command:run-agent", long: "--base-url", short: null, takesValue: true },
  { owner: "command:run-agent", long: "--help", short: "-h", takesValue: false },
  { owner: "command:key", long: "--profile", short: null, takesValue: true },
  { owner: "command:key", long: "--base-url", short: null, takesValue: true },
  { owner: "command:key", long: "--for", short: null, takesValue: true },
  { owner: "command:key", long: "--help", short: "-h", takesValue: false },
  { owner: "agent:opencode", long: "--model", short: null, takesValue: true },
  { owner: "agent:opencode", long: "--force", short: null, takesValue: false },
  { owner: "agent:opencode", long: "--json", short: null, takesValue: false },
  { owner: "agent:opencode", long: "--profile", short: null, takesValue: true },
  { owner: "agent:opencode", long: "--base-url", short: null, takesValue: true },
  { owner: "agent:opencode", long: "--help", short: "-h", takesValue: false },
  { owner: "agent:claude", long: "--model", short: null, takesValue: true },
  { owner: "agent:claude", long: "--fast-model", short: null, takesValue: true },
  { owner: "agent:claude", long: "--force", short: null, takesValue: false },
  { owner: "agent:claude", long: "--json", short: null, takesValue: false },
  { owner: "agent:claude", long: "--profile", short: null, takesValue: true },
  { owner: "agent:claude", long: "--base-url", short: null, takesValue: true },
  { owner: "agent:claude", long: "--help", short: "-h", takesValue: false },
  { owner: "agent:codex", long: "--model", short: null, takesValue: true },
  { owner: "agent:codex", long: "--force", short: null, takesValue: false },
  { owner: "agent:codex", long: "--json", short: null, takesValue: false },
  { owner: "agent:codex", long: "--profile", short: null, takesValue: true },
  { owner: "agent:codex", long: "--base-url", short: null, takesValue: true },
  { owner: "agent:codex", long: "--help", short: "-h", takesValue: false },
  { owner: "agent:pi", long: "--model", short: null, takesValue: true },
  { owner: "agent:pi", long: "--force", short: null, takesValue: false },
  { owner: "agent:pi", long: "--json", short: null, takesValue: false },
  { owner: "agent:pi", long: "--profile", short: null, takesValue: true },
  { owner: "agent:pi", long: "--base-url", short: null, takesValue: true },
  { owner: "agent:pi", long: "--help", short: "-h", takesValue: false },
  { owner: "agent:omp", long: "--model", short: null, takesValue: true },
  { owner: "agent:omp", long: "--force", short: null, takesValue: false },
  { owner: "agent:omp", long: "--json", short: null, takesValue: false },
  { owner: "agent:omp", long: "--profile", short: null, takesValue: true },
  { owner: "agent:omp", long: "--base-url", short: null, takesValue: true },
  { owner: "agent:omp", long: "--help", short: "-h", takesValue: false },
  { owner: "agent:copilot", long: "--model", short: null, takesValue: true },
  { owner: "agent:copilot", long: "--force", short: null, takesValue: false },
  { owner: "agent:copilot", long: "--json", short: null, takesValue: false },
  { owner: "agent:copilot", long: "--profile", short: null, takesValue: true },
  { owner: "agent:copilot", long: "--base-url", short: null, takesValue: true },
  { owner: "agent:copilot", long: "--help", short: "-h", takesValue: false },
  { owner: "agent:copilot-app", long: "--model", short: null, takesValue: true },
  { owner: "agent:copilot-app", long: "--force", short: null, takesValue: false },
  { owner: "agent:copilot-app", long: "--json", short: null, takesValue: false },
  { owner: "agent:copilot-app", long: "--profile", short: null, takesValue: true },
  { owner: "agent:copilot-app", long: "--base-url", short: null, takesValue: true },
  { owner: "agent:copilot-app", long: "--help", short: "-h", takesValue: false },
  { owner: "agent:hermes", long: "--model", short: null, takesValue: true },
  { owner: "agent:hermes", long: "--force", short: null, takesValue: false },
  { owner: "agent:hermes", long: "--json", short: null, takesValue: false },
  { owner: "agent:hermes", long: "--profile", short: null, takesValue: true },
  { owner: "agent:hermes", long: "--base-url", short: null, takesValue: true },
  { owner: "agent:hermes", long: "--help", short: "-h", takesValue: false },
  { owner: "agent:jouzu", long: "--model", short: null, takesValue: true },
  { owner: "agent:jouzu", long: "--force", short: null, takesValue: false },
  { owner: "agent:jouzu", long: "--json", short: null, takesValue: false },
  { owner: "agent:jouzu", long: "--profile", short: null, takesValue: true },
  { owner: "agent:jouzu", long: "--base-url", short: null, takesValue: true },
  { owner: "agent:jouzu", long: "--help", short: "-h", takesValue: false },
  { owner: "agent:sakana", long: "--model", short: null, takesValue: true },
  { owner: "agent:sakana", long: "--json", short: null, takesValue: false },
  { owner: "agent:sakana", long: "--profile", short: null, takesValue: true },
  { owner: "agent:sakana", long: "--base-url", short: null, takesValue: true },
  { owner: "agent:sakana", long: "--help", short: "-h", takesValue: false },
  // #5086 Config command flags are stable and exercised by the probes below.
  { owner: "command:config", long: "--profile", short: null, takesValue: true },
  { owner: "command:config", long: "--base-url", short: null, takesValue: true },
  { owner: "command:config", long: "--json", short: null, takesValue: false },
  { owner: "command:config", long: "--help", short: "-h", takesValue: false },
  { owner: "command:status", long: "--verbose", short: null, takesValue: false },
  { owner: "command:status", long: "--quiet", short: "-q", takesValue: false },
  { owner: "command:status", long: "--help", short: "-h", takesValue: false },
  { owner: "command:sync", long: "--model", short: null, takesValue: true },
  { owner: "command:sync", long: "--yes", short: null, takesValue: false },
  { owner: "command:sync", long: "--dry-run", short: null, takesValue: false },
  { owner: "command:sync", long: "--check", short: null, takesValue: false },
  { owner: "command:sync", long: "--force", short: null, takesValue: false },
  { owner: "command:sync", long: "--verbose", short: null, takesValue: false },
  { owner: "command:sync", long: "--quiet", short: "-q", takesValue: false },
  { owner: "command:sync", long: "--json", short: null, takesValue: false },
  { owner: "command:sync", long: "--profile", short: null, takesValue: true },
  { owner: "command:sync", long: "--base-url", short: null, takesValue: true },
  { owner: "command:sync", long: "--help", short: "-h", takesValue: false },
  { owner: "agent:opencode", long: "--verbose", short: null, takesValue: false },
  { owner: "agent:opencode", long: "--quiet", short: "-q", takesValue: false },
  { owner: "agent:claude", long: "--verbose", short: null, takesValue: false },
  { owner: "agent:claude", long: "--quiet", short: "-q", takesValue: false },
  { owner: "agent:codex", long: "--verbose", short: null, takesValue: false },
  { owner: "agent:codex", long: "--quiet", short: "-q", takesValue: false },
  { owner: "agent:pi", long: "--verbose", short: null, takesValue: false },
  { owner: "agent:pi", long: "--quiet", short: "-q", takesValue: false },
  { owner: "agent:omp", long: "--verbose", short: null, takesValue: false },
  { owner: "agent:omp", long: "--quiet", short: "-q", takesValue: false },
  { owner: "agent:copilot", long: "--verbose", short: null, takesValue: false },
  { owner: "agent:copilot", long: "--quiet", short: "-q", takesValue: false },
  { owner: "agent:copilot-app", long: "--verbose", short: null, takesValue: false },
  { owner: "agent:copilot-app", long: "--quiet", short: "-q", takesValue: false },
  { owner: "agent:hermes", long: "--verbose", short: null, takesValue: false },
  { owner: "agent:hermes", long: "--quiet", short: "-q", takesValue: false },
  { owner: "agent:jouzu", long: "--verbose", short: null, takesValue: false },
  { owner: "agent:jouzu", long: "--quiet", short: "-q", takesValue: false },
  { owner: "agent:openwebui", long: "--model", short: null, takesValue: true },
  { owner: "agent:openwebui", long: "--force", short: null, takesValue: false },
  { owner: "agent:openwebui", long: "--verbose", short: null, takesValue: false },
  { owner: "agent:openwebui", long: "--quiet", short: "-q", takesValue: false },
  { owner: "agent:openwebui", long: "--json", short: null, takesValue: false },
  { owner: "agent:openwebui", long: "--profile", short: null, takesValue: true },
  { owner: "agent:openwebui", long: "--base-url", short: null, takesValue: true },
  { owner: "agent:openwebui", long: "--help", short: "-h", takesValue: false },
];

test("stable flag manifest matches runtime and both READMEs", async () => {
  assertStableRows(
    "flags",
    stableFlagManifest,
    [
      ["English", englishFlags],
      ["Japanese", japaneseFlags],
      ["runtime", await runtimeFlagContract()],
    ],
    normalizeFlags,
  );
});

/**
 * Build a real dist/index.js invocation for one stable flag.
 *
 * @param {FlagRow} row
 * @param {"long" | "short" | "invalid"} mode
 * @returns {string[]}
 */
function flagProbeArgs(row, mode) {
  const flag = mode === "short" ? row.short : row.long;
  assert.ok(flag, `${row.owner} ${row.long} has a ${mode} spelling`);
  const fixture =
    row.long === "--base-url" ? CLOSED_URL : row.long === "--lang" ? "en" : "flag-probe-fixture";
  const valid = row.takesValue
    ? mode === "short"
      ? [flag, fixture]
      : [`${flag}=${fixture}`]
    : [flag];
  const invalid = row.takesValue ? flag : `${flag}=flag-probe-fixture`;

  // These flags belong to top-level dispatch, which handles help/version before
  // looking up a command. Leading globals still go through splitLeadingGlobals.
  if (row.owner === "top-level") {
    if (mode === "invalid") return [invalid];
    if (row.long === "--help" || row.long === "--version") return [flag];
    return [...valid, "--help"];
  }

  const separator = row.owner.indexOf(":");
  const kind = row.owner.slice(0, separator);
  const name = row.owner.slice(separator + 1);
  if (name === "run-agent") {
    // splitInvocation deliberately passes --help=<value> through instead of
    // treating it as help. An unknown agent fails before detect/sign-in/launch.
    if (mode === "invalid" && row.long === "--help") {
      return [name, "flag-probe-not-an-agent", invalid];
    }
    if (mode === "invalid") return [name, "--help", invalid];
    if (row.long === "--help") return [name, flag];
    return [name, "--help", ...valid];
  }

  // Direct agents only use their strict parser when the first argument is help
  // or a verb. Put help first so every later token is parsed before its return.
  if (kind === "agent" || kind === "command") {
    if (mode === "invalid") return [name, "--help", invalid];
    if (row.long === "--help") return [name, flag];
    return [name, "--help", ...valid];
  }
  throw new Error(`Unknown flag owner ${row.owner}`);
}

/** Return the usage block printed by the flag owner's real help path. */
function flagUsage(owner) {
  if (owner === "top-level") {
    return "Usage\n  aiand <command> [options]\n  aiand <agent> [args…]\n  aiand <agent> on|off|status [options]";
  }

  const separator = owner.indexOf(":");
  const kind = owner.slice(0, separator);
  const name = owner.slice(separator + 1);
  const command = kind === "command" ? findCommand(name) : undefined;
  const agent = kind === "agent" ? findAgent(name) : undefined;
  assert.ok(command || agent, `${owner} has a runtime help owner`);
  const lines = stripVTControlCharacters(command?.help ?? agentHelp(agent)).split("\n");
  const start = lines.indexOf("Usage");
  assert.notEqual(start, -1, `${owner} help has a usage block`);
  const remainder = lines.slice(start + 1);
  const end = remainder.indexOf("");
  return lines.slice(start, end === -1 ? lines.length : start + 1 + end).join("\n");
}

/** Run one parser probe with a fresh, fully isolated home and endpoint fixture. */
async function runFlagProbe(row, mode) {
  const dir = mkdtempSync(join(sandbox.dir, "flag-probe-"));
  const rawEnv = {
    ...harnessEnv(),
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: join(dir, "xdg-config"),
    XDG_DATA_HOME: join(dir, "xdg-data"),
    AIAND_HOME: join(dir, "home"),
    AIAND_CONFIG_DIR: join(dir, "config"),
    AIAND_API_KEY: undefined,
    AIAND_PROFILE: undefined,
    AIAND_BASE_URL: CLOSED_URL,
    AIAND_AUTH_URL: CLOSED_URL,
    AIAND_ALLOW_KEY_TO: CLOSED_URL,
    AIAND_NO_BROWSER: "1",
    AIAND_UPDATE_CHECK: "0",
    NO_UPDATE_CHECK: "1",
    CI: "1",
    NO_COLOR: "1",
    PATH: hermeticPath(),
  };
  const env = Object.fromEntries(Object.entries(rawEnv).filter(([, value]) => value !== undefined));
  return runCli(flagProbeArgs(row, mode), { env, stdin: "ignore" });
}

/** Check that a failed parse prints neither the owner's help nor a bug stack. */
function assertFlagFailure(row, result, flag) {
  const expectedCode = row.owner === "top-level" && !row.takesValue ? EXIT.NOT_FOUND : EXIT.ERROR;
  assert.equal(result.code, expectedCode, `${flag}: ${result.stdout}${result.stderr}`);
  assert.equal(result.stdout, "", `${flag} does not print help`);
  const output = stripVTControlCharacters(`${result.stdout}${result.stderr}`);
  assert.ok(!output.includes(flagUsage(row.owner)), `${flag} does not print the owner's usage`);
  if (!row.takesValue) assert.doesNotMatch(output, /(?:^|\n)Usage(?::|\n)/);
  assert.doesNotMatch(output, /Unexpected error|\n\s+at /);
}

// #5083 Every documented stable row is enrolled in these real-entry-point probes.
for (const row of englishFlags) {
  test(`stable flag parsing ${row.owner} ${row.long}`, async () => {
    for (const mode of row.short === null ? ["long"] : ["long", "short"]) {
      const result = await runFlagProbe(row, mode);
      assert.equal(result.code, 0, `${mode}: ${result.stdout}${result.stderr}`);
      assert.equal(result.stderr, "", `${mode} prints no warnings`);
      if (row.owner === "top-level" && row.long === "--version") {
        assert.equal(result.stdout, `${VERSION}\n`);
        continue;
      }
      const output = stripVTControlCharacters(result.stdout);
      assert.ok(output.includes(flagUsage(row.owner)), `${mode} prints the owner's usage text`);
    }
  });

  test(`stable flag value arity ${row.owner} ${row.long}`, async () => {
    const flags = row.takesValue && row.short !== null ? [row.long, row.short] : [row.long];
    for (const flag of flags) {
      const probeRow = flag === row.long ? row : { ...row, long: flag, short: null };
      const result = await runFlagProbe(probeRow, "invalid");
      assertFlagFailure(row, result, flag);
      if (row.takesValue || (row.owner !== "command:run-agent" && row.owner !== "top-level")) {
        assert.ok(result.stderr.includes(flag), `${flag} is named in the parser error`);
      }
    }
  });
}

/** @typedef {{ key: string, path: string }} PathRow */

/**
 * @param {URL} url
 * @param {string} heading
 * @returns {PathRow[]}
 */
function readPathContract(url, heading) {
  const lines = readFileSync(url, "utf8").split(/\r?\n/);
  const start = lines.indexOf(`### ${heading}`);
  if (start === -1) throw new Error(`Missing path contract subsection ${heading} in ${url}`);

  const nextSection = lines.slice(start + 1).findIndex((line) => /^#{1,3}(?!#)\s/.test(line));
  const end = nextSection === -1 ? lines.length : start + 1 + nextSection;
  const section = lines.slice(start + 1, end);
  const tableStart = section.findIndex((line) => line.trimStart().startsWith("|"));
  if (tableStart === -1) throw new Error(`No path contract table in ${heading} in ${url}`);
  let tableEnd = tableStart;
  while (tableEnd < section.length && section[tableEnd].trimStart().startsWith("|")) {
    tableEnd += 1;
  }
  const table = section.slice(tableStart, tableEnd);
  if (table.length < 3) throw new Error(`Malformed path contract table in ${url}`);

  const cellsFor = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) {
      throw new Error(`Malformed path contract row in ${url}: ${line}`);
    }
    return trimmed
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());
  };

  const expectedColumns = ["Contract key", "Path", "Description"];
  const header = cellsFor(table[0]);
  if (header.length !== 3 || expectedColumns.some((column, index) => header[index] !== column)) {
    throw new Error(`Malformed path contract header in ${url}: ${table[0]}`);
  }
  const separator = cellsFor(table[1]);
  if (separator.length !== 3 || separator.some((cell) => !/^:?-{3,}:?$/.test(cell))) {
    throw new Error(`Malformed path contract separator in ${url}: ${table[1]}`);
  }

  const rows = [];
  const keys = new Set();
  for (const line of table.slice(2)) {
    const cells = cellsFor(line);
    const key = /^`([^`]+)`$/.exec(cells[0] ?? "")?.[1];
    const path = /^`([^`]+)`$/.exec(cells[1] ?? "")?.[1];
    if (cells.length !== 3 || key === undefined || path === undefined) {
      throw new Error(`Malformed path contract row in ${url}: ${line}`);
    }
    if (keys.has(key)) throw new Error(`Duplicate path contract key ${key} in ${url}`);
    keys.add(key);
    rows.push({ key, path });
  }
  if (rows.length === 0) throw new Error(`No path contract rows in ${url}`);
  return rows;
}

/**
 * @param {ReadonlyArray<PathRow>} rows
 * @returns {PathRow[]}
 */
function normalizePaths(rows) {
  return rows.map(({ key, path }) => ({ key, path })).sort((a, b) => a.key.localeCompare(b.key));
}

const englishPaths = readPathContract(
  new URL("../README.md", import.meta.url),
  "Config file location contract",
);
const japanesePaths = readPathContract(
  new URL("../README.ja.md", import.meta.url),
  "設定ファイルの場所のコントラクト",
);

// Literal 1.0 manifest: append new locations; never rewrite or reorder enrolled rows.
const stablePathManifest = [
  { key: "config-dir.override", path: "$AIAND_CONFIG_DIR" },
  { key: "config-dir.xdg", path: "$XDG_CONFIG_HOME/aiand" },
  { key: "config-dir.home", path: "~/.config/aiand" },
  { key: "config-file", path: "<config-dir>/config.json" },
  { key: "credentials-file", path: "<config-dir>/credentials.json" },
  { key: "managed-policy.linux", path: "/etc/aiand/policy.json" },
  {
    key: "managed-policy.macos",
    path: "/Library/Managed Preferences/com.aiand.cli.plist",
  },
  { key: "managed-policy.windows-user", path: "HKCU\\Software\\Policies\\aiand\\cli" },
  { key: "managed-policy.windows-machine", path: "HKLM\\Software\\Policies\\aiand\\cli" },
  {
    key: "managed-policy.macos-user",
    path: "/Library/Managed Preferences/<username>/com.aiand.cli.plist",
  },
];

/** @param {string} key */
function documentedPath(key) {
  const row = englishPaths.find((candidate) => candidate.key === key);
  assert.ok(row, `English path contract contains ${key}`);
  return row.path;
}

/** @type {Record<string, { path: string, check: () => void | Promise<void> }>} */
const pathOwners = {
  "config-dir.override": {
    path: "$AIAND_CONFIG_DIR",
    check: async () => {
      const home = join(sandbox.dir, "directory-home");
      const override = join(sandbox.dir, "directory-override");
      const xdg = join(sandbox.dir, "directory-xdg");
      await withEnv(
        { AIAND_CONFIG_DIR: override, XDG_CONFIG_HOME: xdg, HOME: home, USERPROFILE: home },
        () => {
          assert.equal(documentedPath("config-dir.override"), "$AIAND_CONFIG_DIR");
          assert.equal(configDir(), override);
        },
      );
    },
  },
  "config-dir.xdg": {
    path: "$XDG_CONFIG_HOME/aiand",
    check: async () => {
      const home = join(sandbox.dir, "directory-home");
      const xdg = join(sandbox.dir, "directory-xdg");
      await withEnv(
        { AIAND_CONFIG_DIR: undefined, XDG_CONFIG_HOME: xdg, HOME: home, USERPROFILE: home },
        () => {
          const documented = documentedPath("config-dir.xdg");
          const prefix = "$XDG_CONFIG_HOME/";
          assert.ok(documented.startsWith(prefix), "XDG row uses the documented variable");
          assert.equal(configDir(), join(xdg, ...documented.slice(prefix.length).split("/")));
        },
      );
    },
  },
  "config-dir.home": {
    path: "~/.config/aiand",
    check: async () => {
      const home = join(sandbox.dir, "directory-home");
      await withEnv(
        {
          AIAND_CONFIG_DIR: undefined,
          XDG_CONFIG_HOME: undefined,
          HOME: home,
          USERPROFILE: home,
        },
        () => {
          assert.equal(documentedPath("config-dir.home"), "~/.config/aiand");
          assert.equal(configDir(), join(homedir(), ".config", "aiand"));
        },
      );
    },
  },
  "config-file": {
    path: "<config-dir>/config.json",
    check: async () => {
      const override = join(sandbox.dir, "config-file-override");
      await withEnv({ AIAND_CONFIG_DIR: override }, () => {
        const prefix = "<config-dir>/";
        const documented = documentedPath("config-file");
        assert.ok(documented.startsWith(prefix), "config-file is beneath <config-dir>");
        assert.equal(configPath(), join(override, documented.slice(prefix.length)));
      });
    },
  },
  "credentials-file": {
    path: "<config-dir>/credentials.json",
    check: async () => {
      const override = join(sandbox.dir, "credentials-file-override");
      await withEnv({ AIAND_CONFIG_DIR: override }, () => {
        const prefix = "<config-dir>/";
        const documented = documentedPath("credentials-file");
        assert.ok(documented.startsWith(prefix), "credentials-file is beneath <config-dir>");
        assert.equal(credentialsPath(), join(override, documented.slice(prefix.length)));
      });
    },
  },
  "managed-policy.linux": {
    path: LINUX_POLICY_PATH,
    check: () => assert.equal(documentedPath("managed-policy.linux"), LINUX_POLICY_PATH),
  },
  "managed-policy.macos": {
    path: MACOS_POLICY_PATH,
    check: () => assert.equal(documentedPath("managed-policy.macos"), MACOS_POLICY_PATH),
  },
  "managed-policy.windows-user": {
    path: WINDOWS_USER_POLICY_KEY,
    check: () =>
      assert.equal(documentedPath("managed-policy.windows-user"), WINDOWS_USER_POLICY_KEY),
  },
  "managed-policy.windows-machine": {
    path: WINDOWS_MACHINE_POLICY_KEY,
    check: () =>
      assert.equal(documentedPath("managed-policy.windows-machine"), WINDOWS_MACHINE_POLICY_KEY),
  },
  "managed-policy.macos-user": {
    path: MACOS_USER_POLICY_PATH,
    check: async () => {
      const effectiveUserPath = "/Library/Managed Preferences/alice/com.aiand.cli.plist";
      assert.equal(
        MACOS_USER_POLICY_PATH,
        "/Library/Managed Preferences/<username>/com.aiand.cli.plist",
      );
      const inspected = [];
      const loaded = await readMacOSPolicy({
        userInfo: () => ({ username: "alice" }),
        fileSystem: {
          lstat(path) {
            assert.ok(
              path === effectiveUserPath || path === MACOS_POLICY_PATH,
              `hermetic filesystem received an unexpected path: ${path}`,
            );
            inspected.push(path);
            throw Object.assign(new Error("not found"), { code: "ENOENT" });
          },
        },
        run: async () => assert.fail("plutil must not run for absent policy files"),
      });
      assert.deepEqual(loaded, { settings: {}, sources: {} });
      assert.deepEqual(inspected, [effectiveUserPath, MACOS_POLICY_PATH]);
    },
  },
};

test("stable path manifest matches runtime owners and both READMEs", () => {
  assertStableRows(
    "paths",
    stablePathManifest,
    [
      ["English", englishPaths],
      ["Japanese", japanesePaths],
      ["runtime owners", Object.entries(pathOwners).map(([key, { path }]) => ({ key, path }))],
    ],
    normalizePaths,
  );
});

for (const { key } of englishPaths) {
  test(`path contract ${key} matches its runtime owner`, async () => {
    const owner = pathOwners[key];
    assert.ok(owner, `${key} has a runtime owner`);
    assert.equal(documentedPath(key), owner.path);
    await owner.check();
  });
}

test("file-valued AIAND_CONFIG_DIR is a usage error", async () => {
  const path = join(sandbox.dir, "file-config-dir");
  writeFileSync(path, "not a directory");

  const result = await runCli(["config", "path"], {
    env: cliEnv({ AIAND_CONFIG_DIR: path }),
  });
  assert.equal(result.code, EXIT.ERROR);
  assert.equal(
    result.stderr,
    `Config dir is not a directory: ${path}\n` +
      "Point AIAND_CONFIG_DIR at a directory or unset it.\n",
  );
  assert.doesNotMatch(result.stderr, /Unexpected error|ENOTDIR|\n\s+at /);
});

test("config path --json reports the documented config and credential paths", async () => {
  const override = join(sandbox.dir, "json-override");
  await withEnv({ AIAND_CONFIG_DIR: override }, async () => {
    const result = await runCli(["config", "path", "--json"], {
      env: cliEnv({ AIAND_CONFIG_DIR: override }),
    });
    assert.equal(result.code, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.version, 1);
    assert.equal(output.config, configPath());
    assert.equal(output.credentials, credentialsPath());
  });
});

/** @typedef {{ invocation: string, field: string, type: string }} JsonRow */

/**
 * @param {URL} url
 * @param {string} heading
 * @returns {JsonRow[]}
 */
function readJsonContract(url, heading) {
  const lines = readFileSync(url, "utf8").split(/\r?\n/);
  const start = lines.indexOf(`### ${heading}`);
  if (start === -1) throw new Error(`Missing JSON output contract subsection ${heading} in ${url}`);

  const nextSection = lines.slice(start + 1).findIndex((line) => /^#{1,3}(?!#)\s/.test(line));
  const end = nextSection === -1 ? lines.length : start + 1 + nextSection;
  const section = lines.slice(start + 1, end);
  const tableStart = section.findIndex((line) => line.trimStart().startsWith("|"));
  if (tableStart === -1) throw new Error(`No JSON output contract table in ${heading} in ${url}`);
  let tableEnd = tableStart;
  while (tableEnd < section.length && section[tableEnd].trimStart().startsWith("|")) {
    tableEnd += 1;
  }
  const table = section.slice(tableStart, tableEnd);
  if (table.length < 3) throw new Error(`Malformed JSON output contract table in ${url}`);

  const cellsFor = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) {
      throw new Error(`Malformed JSON output contract row in ${url}: ${line}`);
    }
    return trimmed
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());
  };

  const expectedColumns = ["Invocation", "Field", "Type", "Description"];
  const header = cellsFor(table[0]);
  if (header.length !== 4 || expectedColumns.some((column, index) => header[index] !== column)) {
    throw new Error(`Malformed JSON output contract header in ${url}: ${table[0]}`);
  }
  const separator = cellsFor(table[1]);
  if (separator.length !== 4 || separator.some((cell) => !/^:?-{3,}:?$/.test(cell))) {
    throw new Error(`Malformed JSON output contract separator in ${url}: ${table[1]}`);
  }

  const rows = [];
  const fields = new Set();
  for (const line of table.slice(2)) {
    const cells = cellsFor(line);
    const invocation = /^`([^`]+)`$/.exec(cells[0] ?? "")?.[1];
    const field = /^`([^`]+)`$/.exec(cells[1] ?? "")?.[1];
    const type = /^`([^`]+)`$/.exec(cells[2] ?? "")?.[1];
    if (
      cells.length !== 4 ||
      invocation === undefined ||
      field === undefined ||
      (type !== "1" &&
        type !== "string" &&
        type !== "nullable string" &&
        type !== "optional string" &&
        type !== "optional boolean" &&
        type !== "optional number" &&
        type !== "number" &&
        type !== "nullable number" &&
        type !== "array" &&
        type !== "optional array" &&
        type !== "nullable array" &&
        type !== "boolean" &&
        type !== "object" &&
        type !== "nullable object") ||
      cells[3] === ""
    ) {
      throw new Error(`Malformed JSON output contract row in ${url}: ${line}`);
    }
    const key = `${invocation}\0${field}`;
    if (fields.has(key)) {
      throw new Error(`Duplicate JSON output contract field ${invocation} ${field} in ${url}`);
    }
    fields.add(key);
    rows.push({ invocation, field, type });
  }
  if (rows.length === 0) throw new Error(`No JSON output contract rows in ${url}`);
  return rows;
}

/**
 * @param {ReadonlyArray<JsonRow>} rows
 * @returns {JsonRow[]}
 */
function normalizeJson(rows) {
  return rows
    .map(({ invocation, field, type }) => ({ invocation, field, type }))
    .sort(
      (a, b) =>
        a.invocation.localeCompare(b.invocation) ||
        a.field.localeCompare(b.field) ||
        a.type.localeCompare(b.type),
    );
}

const englishJson = readJsonContract(
  new URL("../README.md", import.meta.url),
  "JSON output contract",
);
const japaneseJson = readJsonContract(
  new URL("../README.ja.md", import.meta.url),
  "JSON 出力コントラクト",
);

// Literal 1.0 manifest: append rows in both references; never rewrite or reorder enrolled rows.
const stableJsonManifest = [
  { invocation: "config --json", field: "version", type: "1" },
  { invocation: "config --json", field: "name", type: "string" },
  { invocation: "config --json", field: "apiUrl", type: "string" },
  { invocation: "config --json", field: "authUrl", type: "string" },
  { invocation: "config --json", field: "model", type: "nullable string" },
  { invocation: "config --json", field: "signed_in", type: "boolean" },
  { invocation: "config --json", field: "config_path", type: "string" },
  { invocation: "config path --json", field: "version", type: "1" },
  { invocation: "config path --json", field: "config", type: "string" },
  { invocation: "config path --json", field: "credentials", type: "string" },
  { invocation: "config set model picked-model --json", field: "version", type: "1" },
  { invocation: "config set model picked-model --json", field: "profile", type: "string" },
  { invocation: "config set model picked-model --json", field: "key", type: "string" },
  { invocation: "config set model picked-model --json", field: "value", type: "string" },
  { invocation: "config use work --json", field: "version", type: "1" },
  { invocation: "config use work --json", field: "profile", type: "string" },
  { invocation: "config profiles --json", field: "version", type: "1" },
  { invocation: "config profiles --json", field: "profiles", type: "array" },
  { invocation: "config profiles --json", field: "profiles[].name", type: "string" },
  { invocation: "config profiles --json", field: "profiles[].active", type: "boolean" },
  { invocation: "config profiles --json", field: "profiles[].signed_in", type: "boolean" },
  { invocation: "usage --json", field: "version", type: "1" },
  { invocation: "usage --json", field: "current.requests", type: "number" },
  { invocation: "usage --json", field: "current.input_tokens", type: "number" },
  { invocation: "usage --json", field: "current.output_tokens", type: "number" },
  { invocation: "usage --json", field: "previous.requests", type: "number" },
  { invocation: "usage --json", field: "previous.input_tokens", type: "number" },
  { invocation: "usage --json", field: "previous.output_tokens", type: "number" },
  { invocation: "usage --json", field: "timeseries", type: "array" },
  { invocation: "usage --json", field: "timeseries[].timestamp", type: "string" },
  { invocation: "usage --json", field: "timeseries[].tokens", type: "number" },
  { invocation: "usage --metrics --json", field: "version", type: "1" },
  { invocation: "usage --metrics --json", field: "metrics", type: "array" },
  { invocation: "usage --metrics --json", field: "metrics[].metric_name", type: "string" },
  { invocation: "usage --metrics --json", field: "metrics[].unit", type: "string" },
  { invocation: "usage --metrics --json", field: "metrics[].aggregation", type: "string" },
  { invocation: "usage --metrics --json", field: "metrics[].timeseries", type: "array" },
  {
    invocation: "usage --metrics --json",
    field: "metrics[].timeseries[].timestamp",
    type: "string",
  },
  {
    invocation: "usage --metrics --json",
    field: "metrics[].timeseries[].value",
    type: "number",
  },
  { invocation: "usage --metrics --json", field: "metrics[].summary", type: "array" },
  {
    invocation: "usage --metrics --json",
    field: "metrics[].summary[].display_name",
    type: "string",
  },
  {
    invocation: "usage --metrics --json",
    field: "metrics[].summary[].value",
    type: "number",
  },
  { invocation: "usage --metrics --json", field: "metrics[].info", type: "nullable string" },
  { invocation: "models --json", field: "version", type: "1" },
  { invocation: "models --json", field: "models", type: "array" },
  { invocation: "models --json", field: "models[].id", type: "string" },
  { invocation: "models --json", field: "models[].name", type: "string" },
  { invocation: "models --json", field: "models[].object", type: "string" },
  { invocation: "models --json", field: "models[].created", type: "number" },
  { invocation: "models --json", field: "models[].owned_by", type: "string" },
  { invocation: "models --json", field: "models[].provider", type: "string" },
  { invocation: "models --json", field: "models[].context_window", type: "number" },
  { invocation: "models --json", field: "models[].max_output_tokens", type: "nullable number" },
  { invocation: "models --json", field: "models[].capabilities", type: "array" },
  { invocation: "models --json", field: "models[].reasoning_efforts", type: "nullable array" },
  {
    invocation: "models --json",
    field: "models[].reasoning_effort_default",
    type: "nullable string",
  },
  { invocation: "models --json", field: "models[].description", type: "nullable string" },
  { invocation: "models --json", field: "models[].currency", type: "string" },
  { invocation: "models --json", field: "models[].input_per_1m", type: "string" },
  { invocation: "models --json", field: "models[].output_per_1m", type: "string" },
  {
    invocation: "models --json",
    field: "models[].cached_input_per_1m",
    type: "nullable string",
  },
  { invocation: "logs --json", field: "version", type: "1" },
  { invocation: "logs --json", field: "logs", type: "array" },
  { invocation: "logs --json", field: "logs[].id", type: "string" },
  { invocation: "logs --json", field: "logs[].model", type: "string" },
  { invocation: "logs --json", field: "logs[].api_key", type: "string" },
  { invocation: "logs --json", field: "logs[].status_code", type: "number" },
  { invocation: "logs --json", field: "logs[].ttft_ms", type: "nullable number" },
  { invocation: "logs --json", field: "logs[].latency_ms", type: "nullable number" },
  { invocation: "logs --json", field: "logs[].input_tokens", type: "nullable number" },
  { invocation: "logs --json", field: "logs[].output_tokens", type: "nullable number" },
  { invocation: "logs --json", field: "logs[].cached_tokens", type: "nullable number" },
  { invocation: "logs --json", field: "logs[].cost", type: "nullable string" },
  { invocation: "logs --json", field: "logs[].currency", type: "nullable string" },
  { invocation: "logs --json", field: "logs[].created_at", type: "string" },
  { invocation: "logs --follow --json", field: "version", type: "1" },
  { invocation: "logs --follow --json", field: "id", type: "string" },
  { invocation: "logs --follow --json", field: "model", type: "string" },
  { invocation: "logs --follow --json", field: "api_key", type: "string" },
  { invocation: "logs --follow --json", field: "status_code", type: "number" },
  { invocation: "logs --follow --json", field: "ttft_ms", type: "nullable number" },
  { invocation: "logs --follow --json", field: "latency_ms", type: "nullable number" },
  { invocation: "logs --follow --json", field: "input_tokens", type: "nullable number" },
  { invocation: "logs --follow --json", field: "output_tokens", type: "nullable number" },
  { invocation: "logs --follow --json", field: "cached_tokens", type: "nullable number" },
  { invocation: "logs --follow --json", field: "cost", type: "nullable string" },
  { invocation: "logs --follow --json", field: "currency", type: "nullable string" },
  { invocation: "logs --follow --json", field: "created_at", type: "string" },
  { invocation: "run --json", field: "version", type: "1" },
  { invocation: "run --json", field: "id", type: "string" },
  { invocation: "run --json", field: "object", type: "string" },
  { invocation: "run --json", field: "created", type: "number" },
  { invocation: "run --json", field: "model", type: "string" },
  { invocation: "run --json", field: "choices", type: "array" },
  { invocation: "run --json", field: "choices[].index", type: "number" },
  { invocation: "run --json", field: "choices[].message.role", type: "string" },
  { invocation: "run --json", field: "choices[].message.content", type: "string" },
  {
    invocation: "run --json",
    field: "choices[].message.reasoning_content",
    type: "string",
  },
  { invocation: "run --json", field: "choices[].finish_reason", type: "string" },
  { invocation: "run --json", field: "usage.prompt_tokens", type: "number" },
  { invocation: "run --json", field: "usage.completion_tokens", type: "number" },
  { invocation: "run --json", field: "usage.total_tokens", type: "number" },
  {
    invocation: "run --json",
    field: "usage.prompt_tokens_details.cached_tokens",
    type: "number",
  },
  { invocation: "run --json", field: "cost", type: "number" },
  { invocation: "run --json", field: "currency", type: "string" },
  { invocation: "run --json", field: "inference_ms", type: "number" },
  { invocation: "run --no-stream --json", field: "version", type: "1" },
  { invocation: "run --no-stream --json", field: "id", type: "string" },
  { invocation: "run --no-stream --json", field: "object", type: "string" },
  { invocation: "run --no-stream --json", field: "created", type: "number" },
  { invocation: "run --no-stream --json", field: "model", type: "string" },
  { invocation: "run --no-stream --json", field: "choices", type: "array" },
  { invocation: "run --no-stream --json", field: "choices[].index", type: "number" },
  { invocation: "run --no-stream --json", field: "choices[].message.role", type: "string" },
  { invocation: "run --no-stream --json", field: "choices[].message.content", type: "string" },
  {
    invocation: "run --no-stream --json",
    field: "choices[].message.reasoning_content",
    type: "string",
  },
  {
    invocation: "run --no-stream --json",
    field: "choices[].finish_reason",
    type: "string",
  },
  { invocation: "run --no-stream --json", field: "usage.prompt_tokens", type: "number" },
  {
    invocation: "run --no-stream --json",
    field: "usage.completion_tokens",
    type: "number",
  },
  { invocation: "run --no-stream --json", field: "usage.total_tokens", type: "number" },
  {
    invocation: "run --no-stream --json",
    field: "usage.prompt_tokens_details.cached_tokens",
    type: "number",
  },
  { invocation: "run --no-stream --json", field: "cost", type: "number" },
  { invocation: "run --no-stream --json", field: "currency", type: "string" },
  { invocation: "run --no-stream --json", field: "inference_ms", type: "number" },
  { invocation: "whoami --json", field: "version", type: "1" },
  { invocation: "whoami --json", field: "profile", type: "string" },
  { invocation: "whoami --json", field: "api_url", type: "string" },
  { invocation: "whoami --json", field: "auth_url", type: "string" },
  { invocation: "whoami --json", field: "user", type: "nullable object" },
  { invocation: "whoami --json", field: "user.id", type: "string" },
  { invocation: "whoami --json", field: "user.email", type: "string" },
  { invocation: "whoami --json", field: "org", type: "nullable object" },
  { invocation: "whoami --json", field: "org.id", type: "string" },
  { invocation: "whoami --json", field: "org.name", type: "string" },
  { invocation: "whoami --json", field: "organizations", type: "array" },
  { invocation: "whoami --json", field: "organizations[].id", type: "string" },
  { invocation: "whoami --json", field: "organizations[].name", type: "string" },
  { invocation: "whoami --json", field: "key", type: "string" },
  { invocation: "whoami --json", field: "key_expires_at", type: "nullable string" },
  { invocation: "whoami --json", field: "source", type: "string" },
  { invocation: "whoami --json", field: "storage", type: "nullable string" },
  { invocation: "whoami --local --json", field: "version", type: "1" },
  { invocation: "whoami --local --json", field: "profile", type: "string" },
  { invocation: "whoami --local --json", field: "api_url", type: "string" },
  { invocation: "whoami --local --json", field: "auth_url", type: "string" },
  { invocation: "whoami --local --json", field: "user", type: "nullable object" },
  { invocation: "whoami --local --json", field: "user.id", type: "string" },
  { invocation: "whoami --local --json", field: "user.email", type: "string" },
  { invocation: "whoami --local --json", field: "org", type: "nullable object" },
  { invocation: "whoami --local --json", field: "org.id", type: "string" },
  { invocation: "whoami --local --json", field: "org.name", type: "string" },
  { invocation: "whoami --local --json", field: "organizations", type: "array" },
  { invocation: "whoami --local --json", field: "organizations[].id", type: "string" },
  { invocation: "whoami --local --json", field: "organizations[].name", type: "string" },
  { invocation: "whoami --local --json", field: "key", type: "string" },
  { invocation: "whoami --local --json", field: "key_expires_at", type: "nullable string" },
  { invocation: "whoami --local --json", field: "source", type: "string" },
  { invocation: "whoami --local --json", field: "storage", type: "nullable string" },
  { invocation: "login --json", field: "version", type: "1" },
  { invocation: "login --json", field: "profile", type: "string" },
  { invocation: "login --json", field: "source", type: "string" },
  { invocation: "login --force --json", field: "version", type: "1" },
  { invocation: "login --force --json", field: "profile", type: "string" },
  { invocation: "login --force --json", field: "user", type: "object" },
  { invocation: "login --force --json", field: "user.id", type: "string" },
  { invocation: "login --force --json", field: "user.email", type: "string" },
  { invocation: "login --force --json", field: "org", type: "nullable object" },
  { invocation: "login --force --json", field: "org.id", type: "string" },
  { invocation: "login --force --json", field: "org.name", type: "string" },
  { invocation: "login --force --json", field: "key", type: "string" },
  { invocation: "login --with-token --json", field: "version", type: "1" },
  { invocation: "login --with-token --json", field: "profile", type: "string" },
  { invocation: "login --with-token --json", field: "source", type: "string" },
  { invocation: "login --with-token --json", field: "storage", type: "string" },
  { invocation: "<agent> on --json", field: "version", type: "1" },
  { invocation: "<agent> on --json", field: "agent", type: "string" },
  { invocation: "<agent> on --json", field: "state", type: "string" },
  { invocation: "<agent> on --json", field: "model", type: "string" },
  { invocation: "<agent> on --json", field: "files", type: "array" },
  { invocation: "<agent> on --json", field: "files[]", type: "string" },
  { invocation: "<agent> on --json", field: "warnings", type: "array" },
  { invocation: "<agent> on --json", field: "warnings[]", type: "string" },
  {
    invocation: "config set api-url https://api.example.com --json",
    field: "version",
    type: "1",
  },
  {
    invocation: "config set api-url https://api.example.com --json",
    field: "profile",
    type: "string",
  },
  {
    invocation: "config set api-url https://api.example.com --json",
    field: "key",
    type: "string",
  },
  {
    invocation: "config set api-url https://api.example.com --json",
    field: "value",
    type: "string",
  },
  {
    invocation: "config set auth-url https://auth.example.com --json",
    field: "version",
    type: "1",
  },
  {
    invocation: "config set auth-url https://auth.example.com --json",
    field: "profile",
    type: "string",
  },
  {
    invocation: "config set auth-url https://auth.example.com --json",
    field: "key",
    type: "string",
  },
  {
    invocation: "config set auth-url https://auth.example.com --json",
    field: "value",
    type: "string",
  },
  { invocation: "<agent> off --json", field: "version", type: "1" },
  { invocation: "<agent> off --json", field: "agent", type: "string" },
  { invocation: "<agent> off --json", field: "state", type: "string" },
  { invocation: "<agent> off --json", field: "note", type: "optional string" },
  { invocation: "<agent> off --json", field: "warnings", type: "optional array" },
  { invocation: "<agent> off --json", field: "warnings[]", type: "optional string" },
  { invocation: "<agent> status --json", field: "version", type: "1" },
  { invocation: "<agent> status --json", field: "agent", type: "string" },
  { invocation: "<agent> status --json", field: "installed", type: "boolean" },
  { invocation: "<agent> status --json", field: "binary", type: "nullable string" },
  { invocation: "<agent> status --json", field: "state", type: "string" },
  { invocation: "<agent> status --json", field: "model", type: "nullable string" },
  { invocation: "<agent> status --json", field: "error", type: "optional string" },
  { invocation: "<agent> status --json", field: "hint", type: "optional string" },
  { invocation: "<agent> status --json", field: "baseUrl", type: "optional string" },
  { invocation: "<agent> status --json", field: "slots", type: "optional array" },
  { invocation: "<agent> status --json", field: "warnings", type: "optional array" },
  { invocation: "<agent> status --json", field: "slots[].key", type: "string" },
  { invocation: "<agent> status --json", field: "slots[].label", type: "string" },
  { invocation: "<agent> status --json", field: "slots[].model", type: "nullable string" },
  { invocation: "<agent> status --json", field: "warnings[]", type: "optional string" },
  { invocation: "<agent> status --json", field: "notes", type: "optional array" },
  { invocation: "<agent> status --json", field: "notes[]", type: "optional string" },
  { invocation: "status --json", field: "version", type: "1" },
  { invocation: "status --json", field: "auth", type: "object" },
  { invocation: "status --json", field: "agents", type: "array" },
  { invocation: "status --json", field: "locks", type: "object" },
  { invocation: "status --json", field: "auth.signed_in", type: "boolean" },
  { invocation: "status --json", field: "auth.reachable", type: "boolean" },
  { invocation: "status --json", field: "auth.profile", type: "string" },
  { invocation: "status --json", field: "auth.email", type: "nullable string" },
  { invocation: "status --json", field: "auth.org", type: "nullable string" },
  { invocation: "status --json", field: "auth.key", type: "nullable string" },
  { invocation: "status --json", field: "auth.source", type: "nullable string" },
  { invocation: "status --json", field: "auth.storage", type: "nullable string" },
  { invocation: "status --json", field: "auth.storage_tier", type: "nullable string" },
  { invocation: "status --json", field: "auth.storage_notice", type: "nullable string" },
  { invocation: "status --json", field: "auth.reason", type: "nullable string" },
  { invocation: "status --json", field: "agents[].version", type: "1" },
  { invocation: "status --json", field: "agents[].agent", type: "string" },
  { invocation: "status --json", field: "agents[].installed", type: "boolean" },
  { invocation: "status --json", field: "agents[].binary", type: "nullable string" },
  { invocation: "status --json", field: "agents[].state", type: "string" },
  { invocation: "status --json", field: "agents[].model", type: "nullable string" },
  { invocation: "status --json", field: "agents[].error", type: "optional string" },
  { invocation: "status --json", field: "agents[].hint", type: "optional string" },
  { invocation: "status --json", field: "agents[].baseUrl", type: "optional string" },
  { invocation: "status --json", field: "agents[].slots", type: "optional array" },
  { invocation: "status --json", field: "agents[].warnings", type: "optional array" },
  { invocation: "status --json", field: "agents[].slots[].key", type: "string" },
  { invocation: "status --json", field: "agents[].slots[].label", type: "string" },
  { invocation: "status --json", field: "agents[].slots[].model", type: "nullable string" },
  { invocation: "status --json", field: "agents[].warnings[]", type: "optional string" },
  { invocation: "status --json", field: "agents[].notes", type: "optional array" },
  { invocation: "status --json", field: "agents[].notes[]", type: "optional string" },
  { invocation: "status --json", field: "locks.baseUrl", type: "optional string" },
  { invocation: "status --json", field: "locks.allowedModels", type: "optional string" },
  { invocation: "status --json", field: "locks.allowedAgents", type: "optional string" },
  { invocation: "status --json", field: "locks.telemetry", type: "optional string" },
  { invocation: "status --json", field: "locks.selfUpdate", type: "optional string" },
  { invocation: "init opencode codex --json", field: "version", type: "1" },
  { invocation: "init opencode codex --json", field: "agents", type: "array" },
  { invocation: "init opencode codex --json", field: "message", type: "optional string" },
  { invocation: "init opencode codex --json", field: "detected", type: "optional array" },
  { invocation: "init opencode codex --json", field: "detected[]", type: "optional string" },
  { invocation: "init opencode codex --json", field: "agents[].agent", type: "string" },
  { invocation: "init opencode codex --json", field: "agents[].state", type: "string" },
  { invocation: "init opencode codex --json", field: "agents[].note", type: "optional string" },
  { invocation: "init opencode codex --json", field: "agents[].model", type: "optional string" },
  { invocation: "init opencode codex --json", field: "agents[].failed", type: "optional boolean" },
  { invocation: "init opencode codex --json", field: "agents[].hint", type: "optional string" },
  {
    invocation: "init opencode codex --json",
    field: "agents[].exit_code",
    type: "optional number",
  },
  { invocation: "init opencode codex --json", field: "agents[].warnings", type: "optional array" },
  {
    invocation: "init opencode codex --json",
    field: "agents[].warnings[]",
    type: "optional string",
  },
  { invocation: "restore opencode --force --json", field: "version", type: "1" },
  { invocation: "restore opencode --force --json", field: "agent", type: "string" },
  { invocation: "restore opencode --force --json", field: "state", type: "string" },
  {
    invocation: "restore opencode --force --json",
    field: "not_captured",
    type: "optional array",
  },
  {
    invocation: "restore opencode --force --json",
    field: "not_captured[]",
    type: "optional string",
  },
  { invocation: "restore opencode --force --json", field: "kept", type: "optional array" },
  { invocation: "restore opencode --force --json", field: "kept[]", type: "optional string" },
  { invocation: "logout --profile default --json", field: "version", type: "1" },
  { invocation: "logout --profile default --json", field: "profile", type: "string" },
  { invocation: "logout --profile default --json", field: "revoked", type: "boolean" },
  { invocation: "logout --profile default --json", field: "source", type: "string" },
  { invocation: "logout --json", field: "version", type: "1" },
  { invocation: "logout --json", field: "profile", type: "string" },
  { invocation: "logout --json", field: "revoked", type: "boolean" },
  { invocation: "logout --json", field: "signed_in", type: "boolean" },
  { invocation: "logout --json", field: "note", type: "optional string" },
  { invocation: "logout --all --force --json", field: "version", type: "1" },
  { invocation: "logout --all --force --json", field: "complete", type: "boolean" },
  { invocation: "logout --all --force --json", field: "profiles", type: "array" },
  {
    invocation: "logout --all --force --json",
    field: "profiles[].profile",
    type: "string",
  },
  { invocation: "logout --all --force --json", field: "profiles[].source", type: "string" },
  {
    invocation: "logout --all --force --json",
    field: "profiles[].revoked",
    type: "boolean",
  },
  {
    invocation: "logout --all --force --json",
    field: "profiles[].kept",
    type: "optional boolean",
  },
  {
    invocation: "logout --all --force --json",
    field: "profiles[].error",
    type: "optional string",
  },
  {
    invocation: "logout --all --force --json",
    field: "profiles[].http_status",
    type: "optional number",
  },
  {
    invocation: "logout --all --force --json",
    field: "console_url",
    type: "optional string",
  },
  { invocation: "logout --all --force --json", field: "agents", type: "array" },
  { invocation: "logout --all --force --json", field: "agents[].agent", type: "string" },
  {
    invocation: "logout --all --force --json",
    field: "agents[].stripped",
    type: "boolean",
  },
  {
    invocation: "logout --all --force --json",
    field: "agents[].error",
    type: "optional string",
  },
  {
    invocation: "logout --all --force --json",
    field: "agents[].notes",
    type: "optional array",
  },
  {
    invocation: "logout --all --force --json",
    field: "agents[].notes[]",
    type: "optional string",
  },
  {
    invocation: "logout --all --force --json",
    field: "keys_left_on_disk",
    type: "array",
  },
  {
    invocation: "logout --all --force --json",
    field: "keys_left_on_disk[]",
    type: "string",
  },
  { invocation: "logout --all --force --json", field: "overlays", type: "object" },
  { invocation: "logout --all --force --json", field: "overlays.removed", type: "number" },
  { invocation: "logout --all --force --json", field: "overlays.in_use", type: "array" },
  {
    invocation: "logout --all --force --json",
    field: "overlays.in_use[]",
    type: "string",
  },
  {
    invocation: "logout --all --force --json",
    field: "overlays.unmarked_with_key",
    type: "array",
  },
  {
    invocation: "logout --all --force --json",
    field: "overlays.unmarked_with_key[]",
    type: "string",
  },
  { invocation: "logout --all --force --json", field: "overlays.failed", type: "array" },
  {
    invocation: "logout --all --force --json",
    field: "overlays.failed[].dir",
    type: "string",
  },
  {
    invocation: "logout --all --force --json",
    field: "overlays.failed[].reason",
    type: "string",
  },
  { invocation: "logout --all --force --json", field: "config_dir", type: "object" },
  { invocation: "logout --all --force --json", field: "config_dir.path", type: "string" },
  {
    invocation: "logout --all --force --json",
    field: "config_dir.removed",
    type: "boolean",
  },
  { invocation: "logout --all --force --json", field: "config_dir.left", type: "array" },
  {
    invocation: "logout --all --force --json",
    field: "config_dir.left[]",
    type: "string",
  },
  { invocation: "logout --all --force --json", field: "config_dir.kept", type: "array" },
  {
    invocation: "logout --all --force --json",
    field: "config_dir.kept[]",
    type: "string",
  },
  { invocation: "logout --all --force --json", field: "problems", type: "array" },
  { invocation: "logout --all --force --json", field: "problems[]", type: "string" },
];

async function runFollowJsonContract(env) {
  const child = spawn(process.execPath, [BIN, "logs", "--follow", "--json", "--interval", "1"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let code;
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const closed = new Promise((resolve) => {
    child.once("close", (exitCode) => {
      code = exitCode;
      resolve(exitCode);
    });
  });
  try {
    await waitFor(() => stdout.includes("\n") || code !== undefined);
    if (code === undefined) child.kill("SIGINT");
    const exitCode = await closed;
    return {
      code: exitCode ?? 1,
      stdout: stdout.replaceAll("\r\n", "\n"),
      stderr: stderr.replaceAll("\r\n", "\n"),
    };
  } finally {
    child.kill("SIGKILL");
  }
}

/**
 * @param {string} invocation
 * @returns {Promise<Record<string, unknown>>}
 */
async function jsonContractDocument(invocation) {
  const whoamiRemoteJson = invocation === "whoami --json";
  const whoamiLocalJson = invocation === "whoami --local --json";
  const whoamiLocalKey = "sk-test-contract-whoami-local-pasted-key";
  const whoamiExpiresAt = 1893456000;
  const agentOn = invocation === "<agent> on --json";
  const runJson = invocation === "run --json" || invocation === "run --no-stream --json";
  const logsJson = invocation === "logs --json";
  const logsFollowJson = invocation === "logs --follow --json";
  const usageJson = invocation === "usage --json" || invocation === "usage --metrics --json";
  const usageSummaryJson = invocation === "usage --json";
  const usageMetricsJson = invocation === "usage --metrics --json";
  const agentOff = invocation === "<agent> off --json";
  const agentStatus = invocation === "<agent> status --json";
  const topLevelStatus = invocation === "status --json";
  const initJson = invocation === "init opencode codex --json";
  const restoreJson = invocation === "restore opencode --force --json";
  const override = mkdtempSync(join(sandbox.dir, "json-contract-"));
  const deviceLoginJson = invocation === "login --force --json";
  const pastedKeyLogin = invocation === "login --with-token --json";
  const successfulLogoutJson = invocation === "logout --profile default --json";
  const signedOutLogoutJson = invocation === "logout --json";
  const logoutAllJson = invocation === "logout --all --force --json";
  let result;
  if (whoamiRemoteJson) {
    await withMockGateway(async ({ url }) => {
      const home = join(override, "home");
      result = await runCli(invocation.split(/\s+/), {
        env: cliEnv({
          HOME: home,
          USERPROFILE: home,
          AIAND_HOME: home,
          AIAND_CONFIG_DIR: override,
          AIAND_PROFILE: undefined,
          AIAND_API_KEY: FAKE_API_KEY,
          AIAND_AUTH_URL: `${url}/stub/two-orgs`,
          AIAND_ALLOW_KEY_TO: url,
          AIAND_BASE_URL: `${url}/stub/two-orgs`,
        }),
        stdin: "ignore",
      });
    });
  } else if (whoamiLocalJson) {
    const home = join(override, "home");
    const config = join(override, "config");
    mkdirSync(home, { recursive: true });
    mkdirSync(config, { recursive: true });
    writeFileSync(
      join(config, "credentials.json"),
      JSON.stringify({
        default: {
          origin: "paste",
          storage: "plaintext",
          bound_to: { api_url: CLOSED_URL, auth_url: CLOSED_URL },
          expires_at: whoamiExpiresAt,
          user: { id: "u1", email: "cached@example.com" },
          org: { id: "org_2", name: "Cached Org" },
        },
      }),
    );
    writeFileSync(
      join(config, "credentials-plaintext.json"),
      JSON.stringify({ default: JSON.stringify({ access_token: whoamiLocalKey }) }),
    );
    result = await runCli(invocation.split(/\s+/), {
      env: cliEnv({
        HOME: home,
        USERPROFILE: home,
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: config,
        AIAND_PROFILE: undefined,
        AIAND_API_KEY: undefined,
        AIAND_KEY_STORAGE: "plaintext",
        AIAND_ALLOW_KEY_TO: CLOSED_URL,
        AIAND_BASE_URL: CLOSED_URL,
        AIAND_AUTH_URL: CLOSED_URL,
      }),
      stdin: "ignore",
    });
  } else if (logsJson || logsFollowJson) {
    await withMockGateway(async ({ url }) => {
      const env = cliEnv({
        AIAND_CONFIG_DIR: override,
        AIAND_HOME: join(override, "home"),
        AIAND_PROFILE: undefined,
        AIAND_API_KEY: FAKE_API_KEY,
        AIAND_AUTH_URL: undefined,
        AIAND_ALLOW_KEY_TO: url,
        AIAND_BASE_URL: `${url}/stub/${logsFollowJson ? "logs-follow-json" : "logs-json"}`,
      });
      result = logsFollowJson
        ? await runFollowJsonContract(env)
        : await runCli(["logs", "--json"], { env, stdin: "ignore" });
    });
  } else if (usageJson) {
    await withMockGateway(async ({ url }) => {
      result = await runCli(invocation.split(/\s+/), {
        env: cliEnv({
          AIAND_CONFIG_DIR: override,
          AIAND_HOME: join(override, "home"),
          AIAND_PROFILE: undefined,
          AIAND_API_KEY: FAKE_API_KEY,
          AIAND_AUTH_URL: undefined,
          AIAND_ALLOW_KEY_TO: url,
          AIAND_BASE_URL: `${url}/stub/usage-json`,
        }),
        stdin: "ignore",
      });
    });
  } else if (invocation === "models --json") {
    await withMockGateway(async ({ url }) => {
      result = await runCli(invocation.split(/\s+/), {
        env: cliEnv({
          AIAND_CONFIG_DIR: override,
          AIAND_HOME: join(override, "home"),
          AIAND_PROFILE: undefined,
          AIAND_API_KEY: undefined,
          AIAND_AUTH_URL: undefined,
          AIAND_BASE_URL: `${url}/stub/vision-catalog`,
        }),
      });
    });
  } else if (runJson) {
    await withMockGateway(async ({ url }) => {
      result = await runCli(
        ["run", "-m", "m/run-metrics", ...invocation.split(/\s+/).slice(1), "hi"],
        {
          env: cliEnv({
            AIAND_CONFIG_DIR: override,
            AIAND_HOME: join(override, "home"),
            AIAND_PROFILE: undefined,
            AIAND_API_KEY: FAKE_API_KEY,
            AIAND_AUTH_URL: undefined,
            AIAND_ALLOW_KEY_TO: url,
            AIAND_BASE_URL: `${url}/stub/run-metrics`,
          }),
          stdin: "ignore",
        },
      );
    });
  } else if (deviceLoginJson) {
    await withMockGateway(async ({ url }) => {
      result = await runCli(invocation.split(/\s+/), {
        env: cliEnv({
          AIAND_CONFIG_DIR: override,
          AIAND_HOME: join(override, "home"),
          AIAND_PROFILE: undefined,
          AIAND_API_KEY: undefined,
          AIAND_KEY_STORAGE: "plaintext",
          AIAND_BASE_URL: url,
          AIAND_AUTH_URL: url,
        }),
        stdin: "ignore",
      });
    });
  } else if (pastedKeyLogin) {
    await withMockGateway(async ({ url }) => {
      result = await runCli(invocation.split(/\s+/), {
        env: cliEnv({
          AIAND_CONFIG_DIR: override,
          AIAND_HOME: join(override, "home"),
          AIAND_PROFILE: undefined,
          AIAND_API_KEY: undefined,
          AIAND_KEY_STORAGE: "plaintext",
          AIAND_BASE_URL: url,
          AIAND_AUTH_URL: url,
        }),
        input: "sk-test-contract-pasted-key\n",
      });
    });
  } else if (logoutAllJson) {
    const home = join(override, "home");
    const config = join(home, ".config", "aiand");
    mkdirSync(config, { recursive: true });
    writeFileSync(
      join(config, "config.json"),
      JSON.stringify({ profile: "default", profiles: { default: {} } }),
    );
    writeFileSync(
      join(config, "credentials.json"),
      JSON.stringify({
        default: {
          origin: "paste",
          storage: "plaintext",
          bound_to: { api_url: CLOSED_URL, auth_url: CLOSED_URL },
        },
      }),
    );
    writeFileSync(
      join(config, "credentials-plaintext.json"),
      JSON.stringify({
        default: JSON.stringify({ access_token: "sk-test-contract-logout-all-pasted-key" }),
      }),
    );
    result = await runCli(invocation.split(/\s+/), {
      env: cliEnv({
        HOME: home,
        USERPROFILE: home,
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: config,
        AIAND_PROFILE: undefined,
        AIAND_API_KEY: undefined,
        AIAND_KEY_STORAGE: "plaintext",
        AIAND_ALLOW_KEY_TO: CLOSED_URL,
        AIAND_BASE_URL: CLOSED_URL,
        AIAND_AUTH_URL: CLOSED_URL,
      }),
      stdin: "ignore",
    });
  } else if (successfulLogoutJson || signedOutLogoutJson) {
    const home = join(override, "home");
    const config = join(override, "config");
    mkdirSync(home, { recursive: true });
    if (successfulLogoutJson) {
      mkdirSync(config, { recursive: true });
      writeFileSync(
        join(config, "config.json"),
        JSON.stringify({ profile: "default", profiles: { default: {} } }),
      );
      writeFileSync(
        join(config, "credentials.json"),
        JSON.stringify({
          default: {
            origin: "paste",
            storage: "plaintext",
            bound_to: { api_url: CLOSED_URL, auth_url: CLOSED_URL },
          },
        }),
      );
      writeFileSync(
        join(config, "credentials-plaintext.json"),
        JSON.stringify({
          default: JSON.stringify({ access_token: "sk-test-contract-logout-pasted-key" }),
        }),
      );
    }
    result = await runCli(invocation.split(/\s+/), {
      env: cliEnv({
        HOME: home,
        USERPROFILE: home,
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: config,
        AIAND_PROFILE: undefined,
        AIAND_API_KEY: undefined,
        AIAND_KEY_STORAGE: "plaintext",
        AIAND_ALLOW_KEY_TO: CLOSED_URL,
        AIAND_BASE_URL: CLOSED_URL,
        AIAND_AUTH_URL: CLOSED_URL,
      }),
      stdin: "ignore",
    });
  } else {
    let args = invocation.split(/\s+/);
    let env = cliEnv({
      AIAND_HOME: join(override, "home"),
      AIAND_CONFIG_DIR: override,
      AIAND_PROFILE: undefined,
      AIAND_API_KEY: invocation === "login --json" ? "sk-test-contract-key" : undefined,
    });

    if (restoreJson) {
      const home = join(override, "home");
      const config = join(override, "config");
      const managed = join(home, ".config", "opencode", "opencode.json");
      const unmanaged = join(home, "legacy", "opencode.json");
      mkdirSync(join(home, ".config", "opencode"), { recursive: true });
      mkdirSync(join(config, "snapshots", "opencode"), { recursive: true });
      writeFileSync(managed, '{"provider":{"aiand":{"options":{"x-aiand":true}}}}\n');
      writeFileSync(
        join(config, "snapshots", "opencode", "latest.json"),
        `${JSON.stringify(
          {
            createdAt: "2026-01-01T00:00:00.000Z",
            files: [
              { path: managed, existed: true, wired: true },
              { path: unmanaged, existed: false },
            ],
          },
          null,
          2,
        )}\n`,
      );
      env = cliEnv({
        HOME: home,
        USERPROFILE: home,
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: config,
        AIAND_PROFILE: undefined,
        AIAND_API_KEY: undefined,
        AIAND_ALLOW_KEY_TO: CLOSED_URL,
        AIAND_BASE_URL: CLOSED_URL,
        AIAND_AUTH_URL: CLOSED_URL,
      });
    } else if (agentOn || agentOff || agentStatus || topLevelStatus || initJson) {
      const agent = agentOn || initJson ? "opencode" : "claude";
      const home = join(override, "home");
      const config = join(override, "config");
      const bin = join(override, "bin");
      plantStub(bin, agent);
      seedCatalogCache(
        config,
        agentStatus || topLevelStatus
          ? {
              models: [
                catalogModel("meta/muse-spark-open", {
                  context_window: 1048576,
                  capabilities: ["tool_calling", "vision"],
                }),
                catalogModel("amazon-fmr/ergo", {
                  context_window: 262144,
                }),
              ],
            }
          : {},
      );
      args = initJson ? invocation.split(/\s+/) : [agent, "on", "--json"];
      env = cliEnv({
        HOME: home,
        USERPROFILE: home,
        AIAND_HOME: home,
        AIAND_CONFIG_DIR: config,
        AIAND_PROFILE: undefined,
        AIAND_API_KEY: FAKE_API_KEY,
        AIAND_ALLOW_KEY_TO: CLOSED_URL,
        AIAND_BASE_URL: CLOSED_URL,
        AIAND_AUTH_URL: CLOSED_URL,
        CLAUDE_CONFIG_DIR: undefined,
        COPILOT_HOME: join(override, "copilot-home"),
        PATH: hermeticPath(bin, "/usr/bin"),
      });
      if (agentOff || agentStatus || topLevelStatus) {
        const on = await runCli(args, { env });
        assert.equal(on.code, 0, on.stderr);
        if (agentStatus || topLevelStatus) {
          // Simulate a hand-edited fast slot so the status JSON contract
          // exercises its optional warnings array.
          const settingsPath = join(home, ".claude", "settings.json");
          const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
          settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = "amazon-fmr/ergo";
          writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
        }
        args = topLevelStatus
          ? ["status", "--json", "--local"]
          : [agent, agentOff ? "off" : "status", "--json"];
      }
    }

    result = await runCli(args, { env });
  }
  assert.equal(result.code, initJson ? 127 : 0, result.stderr);
  if (runJson || logsJson || logsFollowJson || usageJson) assert.equal(result.stderr, "");
  const output = JSON.parse(result.stdout);
  assert.ok(
    output !== null && typeof output === "object" && !Array.isArray(output),
    `${invocation} returns a JSON object`,
  );
  if (whoamiRemoteJson || whoamiLocalJson) {
    assert.equal(output.version, 1);
    assert.equal(output.profile, "default");
    assert.equal(output.source, whoamiRemoteJson ? "AIAND_API_KEY" : "pasted-key");
    assert.equal(output.storage, whoamiRemoteJson ? null : "plaintext");
    assert.equal(
      output.key_expires_at,
      whoamiRemoteJson ? null : new Date(whoamiExpiresAt * 1000).toISOString(),
    );
    assert.equal(output.user.id, "u1");
    assert.equal(output.user.email, whoamiRemoteJson ? "happy@example.com" : "cached@example.com");
    assert.equal(output.org.id, whoamiRemoteJson ? "org_1" : "org_2");
    assert.equal(output.org.name, whoamiRemoteJson ? "First Org" : "Cached Org");
    assert.deepEqual(
      output.organizations.map(({ id, name }) => ({ id, name })),
      whoamiRemoteJson
        ? [
            { id: "org_1", name: "First Org" },
            { id: "org_2", name: "Second Org" },
          ]
        : [{ id: "org_2", name: "Cached Org" }],
      `${invocation} uses a nonempty organization fixture`,
    );
    const unmaskedKey = whoamiRemoteJson ? FAKE_API_KEY : whoamiLocalKey;
    assert.equal(result.stdout.includes(unmaskedKey), false, `${invocation} masks the fixture key`);
  }
  if (runJson) {
    assert.ok(
      Array.isArray(output.choices) && output.choices.length > 0,
      `${invocation} uses a nonempty choices fixture`,
    );
  }
  if (invocation === "models --json") {
    assert.ok(Array.isArray(output.models), `${invocation} models is an array`);
    assert.equal(output.models.length, 2, `${invocation} uses a populated catalog fixture`);
  }
  if (usageSummaryJson) {
    assert.ok(
      Array.isArray(output.timeseries) && output.timeseries.length > 0,
      `${invocation} uses a populated timeseries fixture`,
    );
    assert.equal(output.gateway_extra, "experimental", `${invocation} permits additive fields`);
  }
  if (usageMetricsJson) {
    assert.ok(
      Array.isArray(output.metrics) && output.metrics.length > 0,
      `${invocation} uses a populated metrics fixture`,
    );
    for (const metric of output.metrics) {
      assert.ok(
        Array.isArray(metric.timeseries) && metric.timeseries.length > 0,
        `${invocation} ${metric.metric_name} has a populated timeseries fixture`,
      );
      assert.ok(
        Array.isArray(metric.summary) && metric.summary.length > 0,
        `${invocation} ${metric.metric_name} has a populated summary fixture`,
      );
    }
    assert.deepEqual(
      output.metrics.map((metric) => metric.gateway_extra),
      ["experimental", { retained: true }],
      `${invocation} permits additive fields`,
    );
  }
  if (logsJson) {
    assert.ok(Array.isArray(output.logs), `${invocation} logs is an array`);
    assert.equal(output.logs.length, 2, `${invocation} uses a populated logs fixture`);
  }
  if (logsFollowJson) {
    assert.equal(output.id, "log-contract-follow", `${invocation} returns the fresh entry`);
    assert.equal(output.gateway_extra, "experimental", `${invocation} permits additive fields`);
  }
  if (deviceLoginJson) {
    assert.equal(output.version, 1);
    assert.equal(output.profile, "default");
    assert.equal(output.user.id, "u1");
    assert.equal(output.user.email, "happy@example.com");
    assert.equal(output.org.id, "org_1");
    assert.equal(output.org.name, "Happy Org");
    assert.equal(output.key, "sk-new-...oken");
    assert.equal(Object.hasOwn(output, "source"), false);
  }
  if (successfulLogoutJson) {
    assert.equal(output.version, 1);
    assert.equal(output.profile, "default");
    assert.equal(output.revoked, false);
    assert.equal(output.source, "pasted-key");
  }
  if (logoutAllJson) {
    assert.equal(output.version, 1);
    assert.equal(output.complete, true);
    assert.ok(Array.isArray(output.profiles), `${invocation} profiles is an array`);
    assert.deepEqual(
      output.profiles.map((profile) => [profile.profile, profile.source, profile.revoked]),
      [["default", "pasted-key", false]],
      `${invocation} uses a populated pasted-key profile fixture`,
    );
    assert.equal(output.console_url, "https://console.aiand.com/api-keys");
  }
  if (signedOutLogoutJson) {
    assert.equal(output.version, 1);
    assert.equal(output.profile, "default");
    assert.equal(output.revoked, false);
    assert.equal(output.signed_in, false);
    assert.equal(Object.hasOwn(output, "note"), false);
  }
  if (initJson) {
    assert.equal(output.version, 1);
    assert.ok(Array.isArray(output.agents), `${invocation} agents is an array`);
    assert.equal(output.agents.length, 2);
    const [opencode, codex] = output.agents;
    assert.equal(opencode.agent, "opencode");
    assert.equal(opencode.state, "on");
    assert.equal(typeof opencode.model, "string");
    assert.ok(Array.isArray(opencode.warnings) && opencode.warnings.length > 0);
    assert.equal(codex.agent, "codex");
    assert.equal(codex.state, "off");
    assert.equal(typeof codex.note, "string");
    assert.match(codex.note, /is not installed/);
    assert.equal(codex.failed, true);
    assert.equal(typeof codex.hint, "string");
    assert.equal(codex.exit_code, 127);
  }
  if (restoreJson) {
    assert.equal(output.version, 1);
    assert.equal(output.agent, "opencode");
    assert.equal(output.state, "restored");
    assert.deepEqual(output.not_captured, [
      join(override, "home", ".config", "opencode", "opencode.json"),
    ]);
    assert.deepEqual(output.kept, [join(override, "home", "legacy", "opencode.json")]);
  }
  if (agentOn) {
    assert.equal(output.version, 1);
    assert.equal(output.agent, "opencode");
    assert.equal(output.state, "on");
    for (const field of ["files", "warnings"]) {
      assert.ok(Array.isArray(output[field]) && output[field].length > 0, `${field} is nonempty`);
    }
  }
  if (agentOff) {
    assert.equal(output.version, 1);
    assert.equal(output.agent, "claude");
    assert.equal(output.state, "off");
    assert.ok(
      Array.isArray(output.warnings) && output.warnings.length > 0,
      "Claude off warnings are nonempty",
    );
    for (const warning of output.warnings) {
      assert.equal(typeof warning, "string", "Claude off warnings contain only strings");
    }
  }
  if (agentStatus) {
    assert.equal(output.version, 1);
    assert.equal(output.agent, "claude");
    assert.equal(output.installed, true);
    assert.equal(typeof output.binary, "string");
    assert.equal(output.state, "on");
    assert.equal(output.model, "meta/muse-spark-open");
    for (const field of ["slots", "warnings"]) {
      assert.ok(
        Array.isArray(output[field]) && output[field].length > 0,
        `Claude status ${field} is nonempty`,
      );
    }
  }
  if (topLevelStatus) {
    assert.equal(output.version, 1);
    assert.equal(output.auth.signed_in, true);
    assert.equal(output.auth.reachable, true);
    assert.ok(Array.isArray(output.agents) && output.agents.length > 0);
    assert.ok(output.agents.every((agent) => agent.version === 1));
    const claude = output.agents.find((agent) => agent.agent === "claude");
    assert.ok(claude, "the registry includes Claude");
    assert.equal(claude.state, "on");
    for (const field of ["slots", "warnings"]) {
      assert.ok(
        Array.isArray(claude[field]) && claude[field].length > 0,
        `top-level Claude status ${field} is nonempty`,
      );
    }
    assert.ok(
      output.agents.some((agent) => agent.agent !== "claude" && !Object.hasOwn(agent, "slots")),
      "another registry entry omits the optional slots parent",
    );
  }
  return output;
}

/**
 * @param {Record<string, unknown>} output
 * @param {JsonRow} row
 * @param {string} invocation
 * @param {Set<string>} optionalArrayParents
 * @param {string} prefix
 * @param {Set<string>} nullableObjects
 */
function assertJsonField(
  output,
  row,
  invocation,
  optionalArrayParents = new Set(),
  prefix = "",
  nullableObjects = new Set(),
) {
  const optional = row.type.startsWith("optional ");
  const type = optional ? row.type.slice("optional ".length) : row.type;
  const segments = row.field.split(".");
  const segment = /^([A-Za-z_][A-Za-z0-9_]*)(\[\])?$/.exec(segments[0] ?? "");
  if (!segment) {
    throw new Error(`Unsupported documented field path ${row.field} for ${invocation}`);
  }
  const [, field, arrayMarker] = segment;
  const currentPath = `${prefix}${field}${arrayMarker ? "[]" : ""}`;
  if (!Object.hasOwn(output, field)) {
    assert.ok(
      optional || optionalArrayParents.has(currentPath),
      `${invocation} includes ${currentPath}`,
    );
    return;
  }
  const value = output[field];
  const remainingPath = segments.slice(1).join(".");

  if (arrayMarker) {
    assert.ok(Array.isArray(value), `${invocation} ${currentPath} is an array`);
    for (const [index, element] of value.entries()) {
      const elementInvocation = `${invocation} ${field}[${index}]`;
      if (remainingPath) {
        assert.ok(
          element !== null && typeof element === "object" && !Array.isArray(element),
          `${elementInvocation} is an object`,
        );
        assertJsonField(
          element,
          { ...row, field: remainingPath },
          elementInvocation,
          optionalArrayParents,
          `${currentPath}.`,
          nullableObjects,
        );
      } else {
        assertJsonField(
          { value: element },
          { ...row, field: "value" },
          elementInvocation,
          optionalArrayParents,
          "",
          nullableObjects,
        );
      }
    }
    return;
  }

  if (remainingPath) {
    if (value === null && nullableObjects.has(currentPath)) return;
    assert.ok(
      value !== null && typeof value === "object" && !Array.isArray(value),
      `${invocation} ${currentPath} is an object`,
    );
    assertJsonField(
      value,
      { ...row, field: remainingPath },
      `${invocation} ${field}`,
      optionalArrayParents,
      `${currentPath}.`,
      nullableObjects,
    );
    return;
  }

  switch (type) {
    case "1":
      assert.equal(value, 1, `${invocation} ${row.field} is literal 1`);
      break;
    case "string":
      assert.equal(typeof value, "string", `${invocation} ${row.field} is a string`);
      break;
    case "nullable string":
      assert.ok(
        value === null || typeof value === "string",
        `${invocation} ${row.field} is a nullable string`,
      );
      break;
    case "number":
      assert.equal(typeof value, "number", `${invocation} ${row.field} is a number`);
      break;
    case "nullable number":
      assert.ok(
        value === null || typeof value === "number",
        `${invocation} ${row.field} is a nullable number`,
      );
      break;
    case "boolean":
      assert.equal(typeof value, "boolean", `${invocation} ${row.field} is a boolean`);
      break;
    case "object":
      assert.ok(
        value !== null && typeof value === "object" && !Array.isArray(value),
        `${invocation} ${row.field} is an object`,
      );
      break;
    case "nullable object":
      assert.ok(
        value === null || (typeof value === "object" && !Array.isArray(value)),
        `${invocation} ${row.field} is a nullable object`,
      );
      break;
    case "array":
      assert.ok(Array.isArray(value), `${invocation} ${row.field} is an array`);
      break;
    case "nullable array":
      assert.ok(
        value === null || Array.isArray(value),
        `${invocation} ${row.field} is a nullable array`,
      );
      break;
    default:
      throw new Error(`Unsupported documented type ${row.type} for ${invocation} ${row.field}`);
  }
}

for (const invocation of new Set(englishJson.map((row) => row.invocation))) {
  test(`JSON output ${invocation} matches its reference`, {
    skip:
      process.platform === "win32" &&
      invocation === "logs --follow --json" &&
      "Windows has no SIGINT to send a child: kill() ends it outright",
  }, async () => {
    const output = await jsonContractDocument(invocation);
    const rows = englishJson.filter((candidate) => candidate.invocation === invocation);
    const optionalArrayParents = new Set(
      rows.filter((row) => row.type === "optional array").map((row) => `${row.field}[]`),
    );
    const nullableObjects = new Set(
      rows.filter((row) => row.type === "nullable object").map((row) => row.field),
    );
    for (const row of rows) {
      assertJsonField(output, row, invocation, optionalArrayParents, "", nullableObjects);
    }
  });
}

test("JSON output logout --all --force --json reference permits extensions and omitted optional fields", () => {
  const invocation = "logout --all --force --json";
  const rows = englishJson.filter((candidate) => candidate.invocation === invocation);
  const optionalArrayParents = new Set(
    rows.filter((row) => row.type === "optional array").map((row) => `${row.field}[]`),
  );
  const check = (output) => {
    for (const row of rows) {
      assertJsonField(output, row, invocation, optionalArrayParents);
    }
  };

  check({
    version: 1,
    complete: false,
    profiles: [
      {
        profile: "work",
        source: "device-login",
        revoked: false,
        kept: true,
        error: "The issuer answered HTTP 500",
        http_status: 500,
        experimental_profile_field: true,
      },
      { profile: "mine", source: "pasted-key", revoked: false },
    ],
    console_url: "https://console.aiand.com/api-keys",
    agents: [
      {
        agent: "opencode",
        stripped: false,
        error: "Could not strip settings",
        notes: ["Restore the saved settings"],
        experimental_agent_field: { retained: true },
      },
    ],
    keys_left_on_disk: ["/fixture/agent/settings.json"],
    overlays: {
      removed: 2,
      in_use: ["/fixture/overlays/live"],
      unmarked_with_key: ["/fixture/overlays/legacy"],
      failed: [
        {
          dir: "/fixture/overlays/failed",
          reason: "Permission denied",
          experimental_failed_overlay_field: true,
        },
      ],
      experimental_overlay_field: [],
    },
    config_dir: {
      path: "~/.config/aiand",
      removed: false,
      left: ["other-file"],
      kept: ["credentials.json"],
      experimental_config_dir_field: null,
    },
    problems: ["Could not finish cleanup"],
    experimental_top_level_field: { retained: true },
  });

  check({
    version: 1,
    complete: true,
    profiles: [{ profile: "default", source: "device-login", revoked: true }],
    agents: [{ agent: "opencode", stripped: true }],
    keys_left_on_disk: [],
    overlays: { removed: 0, in_use: [], unmarked_with_key: [], failed: [] },
    config_dir: { path: "~/.config/aiand", removed: true, left: [], kept: [] },
    problems: [],
  });
});

test("JSON output whoami --local --json reference permits extensions and nullable identity fields", () => {
  const invocation = "whoami --local --json";
  const rows = englishJson.filter((candidate) => candidate.invocation === invocation);
  const nullableObjects = new Set(
    rows.filter((row) => row.type === "nullable object").map((row) => row.field),
  );
  const check = (output) => {
    for (const row of rows) {
      assertJsonField(output, row, invocation, new Set(), "", nullableObjects);
    }
  };
  const extended = {
    version: 1,
    profile: "default",
    api_url: "http://127.0.0.1:9",
    auth_url: "http://127.0.0.1:9",
    user: { id: "u1", email: "cached@example.com", experimental_user_field: true },
    org: { id: "org_2", name: "Cached Org", experimental_org_field: { retained: true } },
    organizations: [
      { id: "org_2", name: "Cached Org", experimental_organization_field: ["retained"] },
    ],
    key: "sk-test-...-key",
    key_expires_at: "2030-01-01T00:00:00.000Z",
    source: "pasted-key",
    storage: "plaintext",
    experimental_top_level_field: { retained: true },
  };
  check(extended);
  check({
    ...extended,
    user: null,
    org: null,
    organizations: [],
    key_expires_at: null,
    source: "AIAND_API_KEY",
    storage: null,
  });

  const missingProfile = structuredClone(extended);
  delete missingProfile.profile;
  assert.throws(() => check(missingProfile), /includes profile/);
  assert.throws(() => check({ ...extended, version: 2 }), /version is literal 1/);
  assert.throws(
    () => check({ ...extended, user: { email: "cached@example.com", user_id: "u1" } }),
    /user includes user\.id/,
  );
  assert.throws(
    () => check({ ...extended, organizations: [{ id: "org_2", name: 2 }] }),
    /name is a string/,
  );
});

test("JSON output login --force --json reference permits extensions and a null org", () => {
  const invocation = "login --force --json";
  const rows = englishJson.filter((candidate) => candidate.invocation === invocation);
  const nullableObjects = new Set(
    rows.filter((row) => row.type === "nullable object").map((row) => row.field),
  );
  const output = {
    version: 1,
    profile: "default",
    user: { id: "u1", email: "happy@example.com", experimental_user_field: true },
    org: null,
    key: "sk-new-...oken",
    experimental_top_level_field: { retained: true },
  };
  for (const row of rows) {
    assertJsonField(output, row, invocation, new Set(), "", nullableObjects);
  }
});

test("JSON output logout --json reference permits extensions and an omitted note", () => {
  const invocation = "logout --json";
  const rows = englishJson.filter((candidate) => candidate.invocation === invocation);
  const output = {
    version: 1,
    profile: "default",
    revoked: false,
    signed_in: false,
    experimental_top_level_field: { retained: true },
  };
  for (const row of rows) {
    assertJsonField(output, row, invocation);
  }
});

test("stable JSON manifest matches both READMEs", () => {
  assertStableRows(
    "JSON fields",
    stableJsonManifest,
    [
      ["English", englishJson],
      ["Japanese", japaneseJson],
    ],
    normalizeJson,
  );
});

const stableContractMutations = [
  {
    family: "command",
    hasRuntime: true,
    normalize: normalizeDispatch,
    base: [{ kind: "command", name: "status", aliases: [] }],
    addition: { kind: "command", name: "audit", aliases: [] },
    changed: { kind: "agent", name: "audit", aliases: [] },
  },
  {
    family: "alias",
    hasRuntime: true,
    normalize: normalizeDispatch,
    base: [{ kind: "command", name: "status", aliases: [] }],
    addition: { kind: "command", name: "status", aliases: ["st"] },
    changed: { kind: "command", name: "status", aliases: ["stat"] },
  },
  {
    family: "flag",
    hasRuntime: true,
    normalize: normalizeFlags,
    base: [{ owner: "command:status", long: "--json", short: null, takesValue: false }],
    addition: { owner: "command:status", long: "--verbose", short: null, takesValue: false },
    changed: { owner: "command:status", long: "--verbose", short: null, takesValue: true },
  },
  {
    family: "exit code",
    hasRuntime: true,
    normalize: normalizeExits,
    base: [{ key: "OK", code: 0 }],
    addition: { key: "AUDIT_FAILED", code: 42 },
    changed: { key: "AUDIT_FAILED", code: 43 },
  },
  {
    family: "path",
    hasRuntime: true,
    normalize: normalizePaths,
    base: [{ key: "config-file", path: "<config-dir>/config.json" }],
    addition: { key: "audit-file", path: "<config-dir>/audit.json" },
    changed: { key: "audit-file", path: "<config-dir>/renamed-audit.json" },
  },
  {
    family: "JSON field",
    hasRuntime: false,
    normalize: normalizeJson,
    base: [{ invocation: "status --json", field: "version", type: "1" }],
    addition: { invocation: "status --json", field: "audit", type: "string" },
    changed: { invocation: "status --json", field: "audit", type: "number" },
  },
];

for (const { family, hasRuntime, normalize, base, addition, changed } of stableContractMutations) {
  const inventoryNames = ["English", "Japanese", ...(hasRuntime ? ["runtime"] : [])];
  const surface = (addedRow) => (family === "alias" ? [addedRow] : [...base, addedRow]);
  const inventories = (rows) => inventoryNames.map((name) => [name, structuredClone(rows)]);
  const enrolled = surface(addition);

  test(`stable contract mutation ${family} accepts a coordinated addition`, () => {
    assertStableRows(family, enrolled, inventories(enrolled), normalize);
  });

  test(`stable contract mutation ${family} requires manifest enrollment`, () => {
    assert.throws(
      () => assertStableRows(family, base, inventories(enrolled), normalize),
      /differs from the 1\.0 manifest/,
    );
  });

  test(`stable contract mutation ${family} rejects coordinated removal of an enrolled addition`, () => {
    assert.throws(
      () => assertStableRows(family, enrolled, inventories(base), normalize),
      /differs from the 1\.0 manifest/,
    );
  });

  test(`stable contract mutation ${family} rejects a coordinated change to an enrolled row`, () => {
    assert.throws(
      () => assertStableRows(family, enrolled, inventories(surface(changed)), normalize),
      /differs from the 1\.0 manifest/,
    );
  });
}
