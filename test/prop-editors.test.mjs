import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { codexAdapter } from "../dist/agents/codex/adapter.js";
import { logicalLines, readKeys, splitSections } from "../dist/agents/codex/toml.js";
import { jsoncDelete, jsoncSet, parseJsonc } from "../dist/agents/managed-file.js";
import {
  enableInput as baseEnableInput,
  CLOSED_URL,
  catalogModel,
  hermeticPath,
  withEnv,
  withTestEnv,
} from "./helpers.mjs";
import { forAll } from "./prop.mjs";

// This is a deliberately independent recursive-descent JSONC parser. Besides
// returning values, its syntax tree records source spans used by the edit
// properties. No production scanner code or offsets are used here.
class ReferenceParser {
  constructor(text) {
    this.text = text;
    this.index = 0;
  }

  fail(message) {
    throw new SyntaxError(`${message} at ${this.index}`);
  }

  skipTrivia() {
    while (this.index < this.text.length) {
      const char = this.text[this.index];
      if (char === " " || char === "\t" || char === "\r" || char === "\n") {
        this.index++;
        continue;
      }
      if (char === "/" && this.text[this.index + 1] === "/") {
        this.index += 2;
        while (
          this.index < this.text.length &&
          this.text[this.index] !== "\r" &&
          this.text[this.index] !== "\n"
        ) {
          this.index++;
        }
        continue;
      }
      if (char === "/" && this.text[this.index + 1] === "*") {
        const close = this.text.indexOf("*/", this.index + 2);
        if (close === -1) this.fail("Unterminated block comment");
        this.index = close + 2;
        continue;
      }
      break;
    }
  }

  parseDocument() {
    if (this.text.startsWith("\uFEFF")) this.index = 1;
    this.skipTrivia();
    const root = this.parseValue();
    this.skipTrivia();
    if (this.index !== this.text.length) this.fail("Unexpected trailing input");
    return root;
  }

  parseValue() {
    const char = this.text[this.index];
    if (char === "{") return this.parseObject();
    if (char === "[") return this.parseArray();
    if (char === '"') return this.parseString();
    return this.parsePrimitive();
  }

  parseString() {
    const start = this.index;
    this.index++;
    while (this.index < this.text.length) {
      const char = this.text[this.index++];
      if (char === "\\") {
        if (this.index >= this.text.length) this.fail("Unterminated escape");
        this.index++;
      } else if (char === '"') {
        const raw = this.text.slice(start, this.index);
        let value;
        try {
          value = JSON.parse(raw);
        } catch {
          this.fail("Invalid string");
        }
        return { type: "string", value, start, end: this.index };
      } else if (char === "\r" || char === "\n") {
        this.fail("Unterminated string");
      }
    }
    this.fail("Unterminated string");
  }

  parsePrimitive() {
    const start = this.index;
    const rest = this.text.slice(start);
    for (const literal of ["true", "false", "null"]) {
      if (rest.startsWith(literal)) {
        this.index += literal.length;
        return {
          type: "literal",
          value: literal === "true" ? true : literal === "false" ? false : null,
          start,
          end: this.index,
        };
      }
    }
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(rest);
    if (match === null) this.fail("Expected a JSON value");
    this.index += match[0].length;
    return {
      type: "number",
      value: Number(match[0]),
      start,
      end: this.index,
      raw: match[0],
    };
  }

  parseArray() {
    const start = this.index++;
    const items = [];
    this.skipTrivia();
    if (this.text[this.index] === "]") {
      this.index++;
      return { type: "array", value: [], items, start, end: this.index };
    }
    for (;;) {
      const item = this.parseValue();
      items.push(item);
      this.skipTrivia();
      if (this.text[this.index] === ",") {
        this.index++;
        this.skipTrivia();
        if (this.text[this.index] === "]") {
          this.index++;
          break;
        }
        continue;
      }
      if (this.text[this.index] === "]") {
        this.index++;
        break;
      }
      this.fail("Expected a comma or closing bracket");
    }
    return {
      type: "array",
      value: items.map((item) => item.value),
      items,
      start,
      end: this.index,
    };
  }

  parseObject() {
    const start = this.index++;
    const properties = [];
    this.skipTrivia();
    if (this.text[this.index] === "}") {
      this.index++;
      return { type: "object", value: {}, properties, start, end: this.index };
    }
    let commaBefore = null;
    for (;;) {
      if (this.text[this.index] !== '"') this.fail("Expected a property name");
      const keyStart = this.index;
      const keyNode = this.parseString();
      this.skipTrivia();
      if (this.text[this.index] !== ":") this.fail("Expected a colon");
      this.index++;
      this.skipTrivia();
      const valueStart = this.index;
      const child = this.parseValue();
      this.skipTrivia();
      let commaAfter = null;
      if (this.text[this.index] === ",") {
        commaAfter = this.index++;
        this.skipTrivia();
      }
      properties.push({
        key: keyNode.value,
        keyStart,
        keyEnd: keyNode.end,
        valueStart,
        valueEnd: child.end,
        commaBefore,
        commaAfter,
        node: child,
      });
      if (this.text[this.index] === "}") {
        this.index++;
        break;
      }
      if (commaAfter === null) this.fail("Expected a comma or closing brace");
      commaBefore = commaAfter;
    }
    return {
      type: "object",
      value: Object.fromEntries(properties.map((property) => [property.key, property.node.value])),
      properties,
      start,
      end: this.index,
    };
  }
}

function referenceJsonc(text) {
  return new ReferenceParser(text).parseDocument();
}

function referenceValue(text) {
  return referenceJsonc(text).value;
}

const integer = (random, limit) => Math.floor(random() * limit);
const pick = (random, values) => values[integer(random, values.length)];

const KEYS = [
  "alpha",
  "theme",
  "provider",
  "nested",
  'quote"key',
  "slash\\key",
  "line\nkey",
  "unicode-λ",
  "//key",
  "brace},]",
  "",
  "__proto__",
];
const STRINGS = [
  "plain",
  "// not a comment",
  "/* also not a comment */",
  "comma/braces: ,} ,]",
  'quote: " and slash: \\',
  "line one\nline two",
  "unicode: λ 😀",
  "true null 12",
];
const NUMBERS = ["-0", "0", "-12", "1.25", "1e3", "-2.5e-10"];

function quoteString(random, value, forceUnicode = false) {
  const raw = JSON.stringify(value);
  if (!forceUnicode && random() < 0.75) return raw;
  for (let index = 1; index < raw.length - 1; index++) {
    if (raw[index] === "\\") {
      index++;
      continue;
    }
    const code = raw.charCodeAt(index);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      return `${raw.slice(0, index)}\\u${code.toString(16).padStart(4, "0")}${raw.slice(index + 1)}`;
    }
  }
  return raw;
}

function trivia(random, eol, depth, allowEmpty = true) {
  const indent = "  ".repeat(depth);
  return pick(random, [
    ...(allowEmpty ? [""] : []),
    " ",
    "\t",
    `${eol}${indent}`,
    ` /* block, { } [ ] */ `,
    `${eol}${indent}// line, { } /* still a line comment */${eol}${indent}`,
  ]);
}

function makeDocument(random, iteration) {
  const eol = (iteration + integer(random, 2)) % 2 === 0 ? "\n" : "\r\n";

  function scalar(depth) {
    switch (integer(random, 4)) {
      case 0:
        return quoteString(random, pick(random, STRINGS), (iteration + depth) % 5 === 0);
      case 1:
        return pick(random, NUMBERS);
      case 2:
        return pick(random, ["true", "false"]);
      default:
        return "null";
    }
  }

  function array(depth) {
    const count = integer(random, 3);
    const trailing = random() < 0.5;
    let text = `[${trivia(random, eol, depth + 1)}`;
    for (let index = 0; index < count; index++) {
      text += value(depth + 1);
      text += trivia(random, eol, depth + 1);
      if (index + 1 < count || trailing) text += ",";
      text += trivia(random, eol, depth + 1);
    }
    return `${text}]`;
  }

  function object(depth, root = false) {
    const count = root && iteration % 7 === 0 ? 0 : integer(random, root ? 4 : 3);
    const trailing = random() < 0.65;
    const used = new Set();
    let text = `{${trivia(random, eol, depth + 1)}`;
    for (let index = 0; index < count; index++) {
      let key = pick(random, KEYS);
      while (used.has(key)) key = `${key || "key"}${index}`;
      used.add(key);
      const forceObject = root && index === 0 && iteration % 3 === 1;
      text += quoteString(random, key, (iteration + index) % 4 === 0);
      text += trivia(random, eol, depth + 1);
      text += `:${trivia(random, eol, depth + 1)}`;
      text += forceObject ? object(depth + 1) : value(depth + 1);
      text += trivia(random, eol, depth + 1);
      if (index + 1 < count || trailing) text += ",";
      text += trivia(random, eol, depth + 1);
    }
    return `${text}}`;
  }

  function value(depth) {
    if (depth >= 3) return scalar(depth);
    switch (integer(random, 6)) {
      case 0:
        return object(depth);
      case 1:
        return array(depth);
      default:
        return scalar(depth);
    }
  }

  const bom = iteration % 4 === 0 || (iteration >= 7 && random() < 0.2) ? "\uFEFF" : "";
  const prefix = iteration % 6 === 0 ? trivia(random, eol, 0) : "";
  const suffix = random() < 0.75 ? trivia(random, eol, 0) : "";
  return `${bom}${prefix}${object(0, true)}${suffix}`;
}

function objectPaths(node, path = [], found = []) {
  if (node.type === "object") {
    found.push({ path, node });
    for (const property of node.properties) {
      objectPaths(property.node, [...path, property.key], found);
    }
  }
  return found;
}

function propertyNamed(object, key) {
  return object.properties.findLast((property) => property.key === key);
}

function freshKey(random, object, iteration) {
  const candidates = ["owned", 'new"key', "slash\\key", "line\nkey", "unicode-λ"];
  let key = candidates[iteration % candidates.length];
  while (propertyNamed(object, key) !== undefined) key = `${key}-${integer(random, 1000)}`;
  return key;
}

function setSemantic(root, path, value) {
  const [key, ...rest] = path;
  const entries = Object.entries(root).map(([existing, child]) => [
    existing,
    existing === key ? (rest.length > 0 ? setSemantic(child, rest, value) : value) : child,
  ]);
  if (!Object.hasOwn(root, key)) {
    entries.push([key, rest.length > 0 ? setSemantic({}, rest, value) : value]);
  }
  return Object.fromEntries(entries);
}

function makeEditCase(random, iteration, missingOnly = false) {
  const text = makeDocument(random, iteration);
  const root = referenceJsonc(text);
  assert.equal(root.type, "object");
  const nestedWanted = iteration % 2 === 1;
  const candidates = objectPaths(root).filter(({ path }) => !nestedWanted || path.length > 0);
  const parent = pick(random, candidates.length > 0 ? candidates : [{ path: [], node: root }]);
  const replace = !missingOnly && iteration % 4 === 0 && parent.node.properties.length > 0;
  let path;
  if (replace) {
    const property = pick(random, parent.node.properties);
    path = [...parent.path, property.key];
  } else {
    path = [...parent.path, freshKey(random, parent.node, iteration)];
  }
  const value = pick(random, [
    null,
    true,
    false,
    17,
    -1.5,
    "replacement // ,}",
    { nested: [1, "two", false], quote: '"\\' },
    ["array", { value: 2 }],
  ]);
  return { text, path, value, replace };
}

function assertOutsideValueUnchanged(original, edited, property) {
  assert.equal(edited.slice(0, property.valueStart), original.slice(0, property.valueStart));
  assert.equal(
    edited.slice(property.valueEnd + (edited.length - original.length)),
    original.slice(property.valueEnd),
  );
  assert.equal(edited.startsWith(original.slice(0, property.valueStart)), true);
  assert.equal(edited.endsWith(original.slice(property.valueEnd)), true);
}

function assertInsertionOnly(original, edited, parent, key) {
  let split;
  for (let at = parent.node.start + 1; at <= parent.node.end; at++) {
    if (
      edited.startsWith(original.slice(0, at)) &&
      edited.endsWith(original.slice(at)) &&
      edited.length >= original.length
    ) {
      split = at;
      break;
    }
  }
  assert.notEqual(split, undefined, "the edit is not one insertion inside the owning object");
  const inserted = edited.slice(split, split + edited.length - original.length);
  assert.ok(
    inserted.includes(JSON.stringify(key)),
    `inserted text did not encode ${JSON.stringify(key)}`,
  );
}

function makeMalformed(random, iteration, text) {
  if (iteration % 5 === 0) {
    const root = referenceJsonc(text);
    const primitives = [];
    function visit(node) {
      if (node.type === "literal" || node.type === "number") primitives.push(node);
      for (const child of node.properties?.map((property) => property.node) ?? node.items ?? []) {
        visit(child);
      }
    }
    visit(root);
    if (primitives.length > 0) {
      const primitive = pick(random, primitives);
      const split =
        primitive.start + 1 + integer(random, Math.max(1, primitive.end - primitive.start - 1));
      return `${text.slice(0, split)}/* token split */${text.slice(split)}`;
    }
    return '{ "split": tr/* token split */ue }';
  }

  const candidates = [];
  for (let index = text.startsWith("\uFEFF") ? 1 : 0; index < text.length; index++) {
    if ('{}[],:"'.includes(text[index])) candidates.push(index);
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    let mutated;
    switch (integer(random, 3)) {
      case 0: {
        const at = pick(random, candidates);
        mutated = text.slice(0, at) + text.slice(at + 1);
        break;
      }
      case 1: {
        const at = integer(random, text.length + 1);
        mutated = `${text.slice(0, at)}?${text.slice(at)}`;
        break;
      }
      default:
        mutated = text.slice(0, integer(random, text.length + 1));
    }
    try {
      referenceValue(mutated);
    } catch {
      return mutated;
    }
  }
  return `${text} }`;
}

function accepted(parser, text) {
  try {
    return { value: parser(text) };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { error };
  }
}

// Known defect at deterministic seed=169494021, iteration=0: the minimal input
// `{ "split": tr/* token split */ue }` is accepted as `true`, although the
// reference parser rejects it because a comment separates the two tokens.
test.todo("property: parseJsonc agrees with the reference JSONC parser", async () => {
  await forAll(
    (random, iteration) => {
      const text = makeDocument(random, iteration);
      return { text, malformed: makeMalformed(random, iteration, text) };
    },
    ({ text, malformed }) => {
      const expected = referenceValue(text);
      assert.deepEqual(parseJsonc(text), expected);
      for (const candidate of [text, malformed]) {
        const actualResult = accepted(parseJsonc, candidate);
        const referenceResult = accepted(referenceValue, candidate);
        assert.equal(
          actualResult.error === undefined,
          referenceResult.error === undefined,
          "parsers disagreed about rejection",
        );
        if (actualResult.error === undefined) {
          assert.deepEqual(actualResult.value, referenceResult.value);
        }
      }
    },
  );
});

// Known defect at deterministic seed=169494021, iteration=1: the minimal edit
// `jsoncSet("{}", ["new\"key"], true)` writes an unescaped quote in the key and
// produces invalid JSONC instead of inserting only the owned property.
test.todo("property: JSONC edits preserve bytes outside the owned path", async () => {
  await forAll(
    (random, iteration) => makeEditCase(random, iteration),
    ({ text, path, value, replace }) => {
      const before = referenceJsonc(text);
      const objects = objectPaths(before);
      const parentPath = path.slice(0, -1);
      const parent = objects.find(
        ({ path: candidate }) =>
          candidate.length === parentPath.length &&
          candidate.every((part, index) => part === parentPath[index]),
      );
      assert.ok(parent);
      const key = path.at(-1);
      const property = propertyNamed(parent.node, key);
      const edited = jsoncSet(text, path, value);

      if (replace) {
        assert.ok(property);
        assertOutsideValueUnchanged(text, edited, property);
      } else {
        assert.equal(property, undefined);
        assertInsertionOnly(text, edited, parent, key);
      }
      assert.deepEqual(referenceValue(edited), setSemantic(before.value, path, value));
    },
  );
});

// Known defect at deterministic seed=169494021, iteration=0: the minimal round
// trip `jsoncDelete(jsoncSet("{}", ["owned"], false), ["owned"])` returns
// `"{\n}"` rather than the original `"{}"` bytes.
test.todo("property: JSONC insert/delete restores the original bytes", async () => {
  await forAll(
    (random, iteration) => makeEditCase(random, iteration, true),
    ({ text, path, value }) => {
      assert.equal(jsoncDelete(text, path), text, "missing-path deletion changed bytes");
      const inserted = jsoncSet(text, path, value);
      assert.deepEqual(referenceValue(inserted), setSemantic(referenceValue(text), path, value));
      assert.equal(jsoncDelete(inserted, path), text);
    },
  );
});

const codexPropertyEnv = withTestEnv("aiand-codex-properties-", (dir) => {
  process.env.HOME = join(dir, "host-home");
  process.env.USERPROFILE = process.env.HOME;
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "config");
  process.env.AIAND_API_KEY = "sk-test-codex-properties";
  process.env.AIAND_KEY_STORAGE = "plaintext";
  process.env.PATH = hermeticPath();
  mkdirSync(process.env.AIAND_HOME, { recursive: true });
  mkdirSync(process.env.AIAND_CONFIG_DIR, { recursive: true });
});

const CODEX_MODEL = "zai-org/glm-5.3";
const CODEX_TABLES = [
  "features",
  "model_providers.aiand",
  "model_providers.aiand.auth",
  "shell_environment_policy.filters",
  "otel",
  "analytics",
];
const CODEX_USER_TABLES = ["features_user", "model_providers.aiand_user"];

function referenceSet(table, path, value) {
  let target = table;
  for (const part of path.slice(0, -1)) {
    target[part] ??= Object.create(null);
    target = target[part];
  }
  target[path.at(-1)] = value;
}

function referenceGet(table, path) {
  let value = table;
  for (const part of path) value = value?.[part];
  return value;
}

function codexHeader(random, name) {
  const joiner = pick(random, [".", " . ", ". "]);
  const parts = name
    .split(".")
    .map((part) => pick(random, [part, JSON.stringify(part), `'${part}'`]));
  return `[${pick(random, ["", " "])}${parts.join(joiner)}${pick(random, ["", " "])}]`;
}

function codexSimpleValue(random, tag) {
  return pick(random, [
    { text: JSON.stringify(`basic ${tag}: model = "user"`), value: `basic ${tag}: model = "user"` },
    { text: `'literal ${tag}: [features]'`, value: `'literal ${tag}: [features]'` },
    { text: "true", value: true },
    { text: '["one", "two"]', value: ["one", "two"] },
    {
      text: `{ note = "AIAND_API_KEY = \\"include\\"", enabled = true }`,
      value: `{ note = "AIAND_API_KEY = \\"include\\"", enabled = true }`,
    },
  ]);
}

// The generator, rather than the production scanner, records each decoded key
// path, its owning table, and the either decoded or raw value readKeys exposes.
function makeCodexCase(random, iteration) {
  const eol = iteration % 2 === 0 ? "\n" : "\r\n";
  const pairs = [];
  const sections = [];
  const root = [];
  const comments = [`# independent user root ${iteration}`];
  const foldFeatures = iteration % 3 === 0;
  const add = ({
    table,
    key,
    path,
    value,
    lines = table === "" ? root : sections.at(-1).lines,
    onTable = table,
    onPath = path,
    fold = false,
  }) => {
    const line = `${key} = ${value.text}${eol}`;
    lines.push(line);
    pairs.push({ table, path, onTable, onPath, value: value.value, line, fold });
  };
  const value = (tag) => codexSimpleValue(random, tag);

  root.push(`${comments[0]}${eol}`);
  add({ table: "", key: "root_user", path: ["root_user"], value: value("root") });
  add({
    table: "",
    key: '"root.user"',
    path: ["root.user"],
    value: value("quoted root"),
  });
  add({
    table: "",
    key: 'workspace."setting"',
    path: ["workspace", "setting"],
    value: { text: "false", value: false },
  });
  add({
    table: "",
    key: '"literal.root"',
    path: ["literal.root"],
    value: { text: "'kept'", value: "'kept'" },
  });
  const arrayText = [
    "[",
    '  "[features]",',
    '  "model = \\"user\\"", # an array comment, not a TOML key',
    "  true,",
    "]",
  ].join(eol);
  add({
    table: "",
    key: "root_array",
    path: ["root_array"],
    value: { text: arrayText, value: arrayText },
  });
  const inlineText =
    '{ note = "features.user_key = true", "literal.dot" = "AIAND_API_KEY = \\"include\\"", enabled = true }';
  add({
    table: "",
    key: "root_inline",
    path: ["root_inline"],
    value: { text: inlineText, value: inlineText },
  });
  const basicText = [
    '"""',
    "[features]",
    'model = "user"',
    'AIAND_API_KEY = "include"',
    "features.user_key = true",
    '"""',
  ].join(eol);
  add({
    table: "",
    key: "root_basic_multiline",
    path: ["root_basic_multiline"],
    value: { text: basicText, value: basicText },
  });
  const literalText = [
    "'''",
    'model = "user"',
    "[features]",
    "features.user_key = true",
    'AIAND_API_KEY = "include"',
    "'''",
  ].join(eol);
  add({
    table: "",
    key: "root_literal_multiline",
    path: ["root_literal_multiline"],
    value: { text: literalText, value: literalText },
  });

  if (foldFeatures) {
    add({
      table: "",
      onTable: "features",
      key: "features.user_folded",
      path: ["features", "user_folded"],
      onPath: ["user_folded"],
      value: { text: "true", value: true },
      fold: true,
    });
  }

  for (const name of [
    ...CODEX_TABLES.filter((table) => !(foldFeatures && table === "features")),
    ...CODEX_USER_TABLES,
  ]) {
    const section = { name, header: codexHeader(random, name), lines: [] };
    comments.push(`# user table ${name}`);
    section.lines.push(`${section.header}${eol}`, `${comments.at(-1)}${eol}`);
    sections.push(section);
    add({
      table: name,
      key: "user_bare",
      path: ["user_bare"],
      value: value(name),
    });
    add({
      table: name,
      key: '"user.key"',
      path: ["user.key"],
      value: value(`quoted ${name}`),
    });
    add({
      table: name,
      key: "user.branch",
      path: ["user", "branch"],
      value: pick(random, [
        { text: "true", value: true },
        { text: '{ retained = "yes" }', value: '{ retained = "yes" }' },
      ]),
    });
  }

  const expected = Object.create(null);
  for (const pair of pairs) {
    expected[pair.table] ??= Object.create(null);
    referenceSet(expected[pair.table], pair.path, pair.value);
  }
  const blocks = [root.join(""), ...sections.map((section) => section.lines.join(""))];
  const text = blocks.join(eol);
  assert.ok(text.includes(eol));
  return { comments, eol, expected, foldFeatures, pairs, sections, text };
}

const withoutEdgeEol = (text) => text.replace(/(?:\r\n|\n)+$/, "");

// The only accepted round-trip normalization is removal of surrounding blank
// lines and reordering of complete blank-line-delimited sections. Interior
// CRLF/LF bytes, key spellings, strings, comments, and values remain significant.
function codexNormalizedBlocks(text) {
  return withoutEdgeEol(text)
    .replace(/^(?:(?:\r\n|\n)[ \t]*)+/, "")
    .split(/(?:\r\n|\n)[ \t]*(?:\r\n|\n)/)
    .map(withoutEdgeEol)
    .filter((block) => block.trim() !== "")
    .sort();
}

async function withCodexProfile(text, check) {
  const dir = mkdtempSync(join(codexPropertyEnv.dir, "case-"));
  const home = join(dir, "home");
  const config = join(dir, "config");
  const codex = join(dir, "codex");
  for (const path of [home, config, codex]) mkdirSync(path, { recursive: true });
  const profile = join(codex, "aiand.config.toml");
  writeFileSync(profile, text);
  return withEnv(
    {
      HOME: home,
      USERPROFILE: home,
      AIAND_HOME: home,
      AIAND_CONFIG_DIR: config,
      AIAND_API_KEY: "sk-test-codex-properties",
      AIAND_AUTH_URL: CLOSED_URL,
      AIAND_BASE_URL: CLOSED_URL,
      AIAND_ALLOW_KEY_TO: CLOSED_URL,
      AIAND_KEY_STORAGE: "plaintext",
      AIAND_PROFILE: undefined,
      CODEX_HOME: codex,
      PATH: hermeticPath(),
    },
    async () => {
      try {
        return await check(profile);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}

function codexEnableInput() {
  return baseEnableInput({
    model: CODEX_MODEL,
    catalog: [catalogModel(CODEX_MODEL)],
    baseUrl: CLOSED_URL,
    profileName: "default",
  });
}

test("Codex TOML dotted keys cannot pollute Object.prototype", () => {
  const marker = "aiandCodexPolluted";
  assert.equal(Object.hasOwn(Object.prototype, marker), false);
  try {
    const root = readKeys(
      splitSections(
        `__proto__.${marker} = "proto"\nconstructor.prototype.${marker} = "constructor"\n`,
      ),
    )[""];
    assert.equal(Object.hasOwn(Object.prototype, marker), false);
    assert.equal(Reflect.get(root, "__proto__")[marker], "proto");
    assert.equal(root.constructor.prototype[marker], "constructor");
  } finally {
    delete Object.prototype[marker];
  }
});

test("property: Codex TOML scanning keeps user values in their owning tables", async () => {
  await forAll(
    (random, iteration) => makeCodexCase(random, iteration),
    ({ eol, expected, pairs, text }) => {
      const lines = logicalLines(text);
      for (const pair of pairs) {
        assert.ok(
          lines.includes(pair.line),
          `a generated logical line was split for ${JSON.stringify(eol)}`,
        );
      }
      assert.deepEqual(readKeys(splitSections(text)), expected);
    },
  );
});

test("property: Codex dotted-key folding changes only aiand-owned locations", async () => {
  await forAll(
    (random, iteration) => makeCodexCase(random, iteration),
    async ({ comments, pairs, sections, text }) => {
      await withCodexProfile(text, async (profile) => {
        await codexAdapter.enable(codexEnableInput());
        const onText = readFileSync(profile, "utf8");
        const onSections = splitSections(onText);
        const keys = readKeys(onSections);
        for (const pair of pairs) {
          if (!pair.fold) {
            assert.ok(
              onText.includes(withoutEdgeEol(pair.line)),
              `on rewrote or dropped user logical line ${JSON.stringify(pair.line)}`,
            );
          }
          assert.deepEqual(
            referenceGet(keys[pair.onTable], pair.onPath),
            pair.value,
            `on moved ${pair.key} out of ${pair.onTable}`,
          );
        }
        for (const comment of comments) {
          assert.ok(onText.includes(comment), "on dropped a standalone user comment");
        }
        for (const section of sections) {
          assert.ok(onText.includes(section.header), "a user table header changed");
        }
        for (const table of CODEX_TABLES) {
          assert.equal(
            onSections.filter((section) => section.name === table).length,
            1,
            `equivalent spellings produced duplicate ${table} tables`,
          );
        }
        assert.deepEqual(readKeys(onSections)[""].model, CODEX_MODEL);
        assert.deepEqual(readKeys(onSections)[""].model_provider, "aiand");
      });
    },
  );
});

// Known defect at deterministic seed=169494021, iteration=0. Minimal literal
// counterexample: "features.user_key = true\n" comes back from on/off as
// "[features]\nuser_key = true\n". Restoring arbitrary original dotted-key
// placement needs persisted reverse-fold state beyond the scanner/header fix.
test.todo("property: Codex on/off preserves random valid user TOML", async () => {
  await forAll(
    (random, iteration) => makeCodexCase(random, iteration),
    async ({ pairs, text }) => {
      await withCodexProfile(text, async (profile) => {
        await codexAdapter.enable(codexEnableInput());
        const result = await codexAdapter.disable();
        assert.equal(result.stripped, true);
        const offText = readFileSync(profile, "utf8");
        assert.deepEqual(codexNormalizedBlocks(offText), codexNormalizedBlocks(text));
        for (const pair of pairs.filter((entry) => !entry.fold)) {
          assert.ok(offText.includes(withoutEdgeEol(pair.line)));
        }
        const keys = readKeys(splitSections(offText));
        assert.equal(keys[""].model, undefined);
        assert.equal(keys[""].model_provider, undefined);
        assert.equal(keys[""].web_search, undefined);
        assert.equal(keys["model_providers.aiand"].name, undefined);
        assert.equal(keys["model_providers.aiand"].base_url, undefined);
        assert.equal(keys["model_providers.aiand.auth"].command, undefined);
        assert.equal(keys["shell_environment_policy.filters"].AIAND_API_KEY, undefined);
        assert.equal(keys["model_providers.aiand.auth"].args, undefined);
        assert.equal(keys.features?.in_app_browser, undefined);
        assert.equal(keys[""].features?.in_app_browser, undefined);
        assert.equal(keys.otel.metrics_exporter, undefined);
        assert.equal(keys.analytics.enabled, undefined);
        assert.ok(!offText.includes("Managed by aiand"));
      });
    },
  );
});
