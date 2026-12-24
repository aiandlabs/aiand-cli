import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { codexAdapter } from "../dist/agents/codex/adapter.js";
import { logicalLines, readKeys, splitSections } from "../dist/agents/codex/toml.js";
import { hermesAdapter } from "../dist/agents/hermes/adapter.js";
import {
  readEnvValue,
  renderHermesEnv,
  replaceEnvValue,
  restoreSetAsideEnv,
  withoutOwnedEnv,
} from "../dist/agents/hermes/env.js";
import {
  hasHermesMarker,
  hasProviderAiand,
  INVALID_CONFIG_HINT,
  modelBaseUrlSpot,
  modelFieldLineAt,
  pinHermesModel,
  pinHermesProvider,
  readModelField,
  readProviderField,
  restoreHermesModelLine,
  setHermesModelProvider,
  stripHermesProvider,
} from "../dist/agents/hermes/routing.js";
import { joinYamlLines, splitYamlLines } from "../dist/agents/hermes/yaml.js";
import { jsoncDelete, jsoncSet, parseJsonc } from "../dist/agents/managed-file.js";
import { ompAdapter } from "../dist/agents/omp/adapter.js";
import { OMP_KEY_EXPORT_DENY } from "../dist/agents/omp/approvals.js";
import { parseScalar, readYamlMapping, yamlRender } from "../dist/agents/omp/yaml.js";
import { quoteYaml } from "../dist/agents/omp/yaml-scalar.js";
import { CliError } from "../dist/cli/errors.js";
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

const HERMES_MODEL = "property/model";
const HERMES_BASE_URL = `${CLOSED_URL}/v1`;
const HERMES_USER_BASE_URL = `${CLOSED_URL}/original/v1`;

function shuffled(random, values) {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index--) {
    const other = integer(random, index + 1);
    [result[index], result[other]] = [result[other], result[index]];
  }
  return result;
}

function hermesQuoted(random, value) {
  return random() < 0.5 ? JSON.stringify(value) : `'${value.replaceAll("'", "''")}'`;
}

// This generator owns the shape description independently of yaml-probes.ts.
// Every record names its generated section, and only the three model fields
// routing temporarily sets aside are marked editable. All other lines,
// including decoys in quoted values and block scalars, remain user-owned.
function makeHermesCase(random, iteration) {
  const eol = (iteration + integer(random, 2)) % 2 === 0 ? "\n" : "\r\n";
  const unit = pick(random, ["  ", "   ", "    "]);
  const tag = `u${iteration}`;
  const makeSection = (name) => {
    const records = [];
    return {
      name,
      records,
      add(text, field) {
        const record = { text, section: name, field, owner: field ? "edit" : "user" };
        records.push(record);
        return record;
      },
    };
  };

  const root = makeSection("root");
  root.add(`_config_version: ${40 + (iteration % 10)}`);
  root.add(`# independent Hermes ${tag} # providers:`);
  root.add(`theme: ${hermesQuoted(random, `dark # model: nested ${tag}`)}`);
  root.add(`status_text: ${hermesQuoted(random, `providers: { aiand: scalar } # ${tag}`)}`);

  const middle = [];
  const hasProviders = iteration % 5 !== 0;
  const hasModel = iteration % 7 !== 0;
  const providerIndent = hasProviders ? unit : "  ";
  const providerAnchor = iteration % 3 !== 0 ? `provider_${tag}` : undefined;
  if (hasProviders) {
    const providers = makeSection("providers");
    providers.add(`providers:${iteration % 2 === 0 ? `  # providers ${tag}` : ""}`);
    providers.add(`# column-zero provider note ${tag}`);
    providers.add(
      `${providerIndent}openrouter:${providerAnchor ? ` &${providerAnchor}` : ""}  # user anchor ${tag}`,
    );
    providers.add(`${providerIndent}${unit}name: openrouter`);
    providers.add(
      `${providerIndent}${unit}endpoint_text: ${JSON.stringify(`${HERMES_USER_BASE_URL}#literal`)}  # keep ${tag}`,
    );
    providers.add(`${providerIndent}${unit}nested:`);
    providers.add(
      `${providerIndent}${unit}${unit}aiand: ${hermesQuoted(random, `nested, not owned ${tag}`)}`,
    );
    if (iteration % 2 === 0) {
      providers.add(`${providerIndent}${unit}description: |-`);
      providers.add(`${providerIndent}${unit}${unit}providers:`);
      providers.add(`${providerIndent}${unit}${unit}${unit}aiand: block scalar ${tag}`);
      providers.add(`${providerIndent}${unit}${unit}model:`);
      providers.add(`${providerIndent}${unit}${unit}${unit}default: "not a field # ${tag}"`);
    }
    if (providerAnchor) {
      providers.add(`${providerIndent}mirror: *${providerAnchor}  # user alias ${tag}`);
    } else {
      providers.add(`${providerIndent}mirror:`);
      providers.add(`${providerIndent}${unit}name: mirror-${tag}`);
    }
    providers.add(`${providerIndent}last_note: ${hermesQuoted(random, `model: &decoy # ${tag}`)}`);
    middle.push(providers);
  }

  const model = {
    present: hasModel,
    provider: undefined,
    default: undefined,
    baseUrl: undefined,
    providerLine: undefined,
    defaultLine: undefined,
    baseUrlLine: undefined,
  };
  if (hasModel) {
    const models = makeSection("model");
    models.add(`model:${iteration % 3 === 0 ? ` # model ${tag}` : ""}`);
    models.add(`# model field order ${tag}`);
    const fields = [
      {
        name: "provider",
        line: `${unit}provider: ${hermesQuoted(random, pick(random, ["auto", "openrouter", `user-${tag}`]))}${iteration % 4 === 0 ? `  # provider ${tag}` : ""}`,
        value: undefined,
      },
      {
        name: "default",
        line: `${unit}${iteration % 6 === 0 ? "model" : "default"}: ${hermesQuoted(random, `user/model-${iteration}`)}${iteration % 4 === 1 ? `  # default ${tag}` : ""}`,
        value: `user/model-${iteration}`,
      },
      {
        name: "base_url",
        line: `${unit}base_url: ${JSON.stringify(HERMES_USER_BASE_URL)}${iteration % 4 === 2 ? `  # endpoint ${tag}` : ""}`,
        value: HERMES_USER_BASE_URL,
      },
      {
        line: `${unit}temperature: 0.${iteration % 10}`,
      },
      {
        line: `${unit}note: ${hermesQuoted(random, `model: default # providers: aiand: ${tag}`)}`,
      },
      {
        lines: [
          `${unit}routing_notes:`,
          `${unit}${unit}aiand: ${hermesQuoted(random, `model nested decoy ${tag}`)}`,
        ],
      },
    ];
    if (iteration % 2 === 1) {
      fields.push({
        lines: [
          `${unit}request_notes: >-`,
          `${unit}${unit}providers:`,
          `${unit}${unit}${unit}aiand: model block scalar ${tag}`,
          `${unit}${unit}model: &not_an_anchor`,
        ],
      });
    }
    // A few omission combinations exercise insertion beside retained fields.
    const retained = fields.filter((_field, index) => {
      if (index === 1) return iteration % 13 !== 0;
      if (index === 2) return iteration % 3 !== 0;
      return true;
    });
    for (const field of shuffled(random, retained)) {
      for (const line of field.lines ?? [field.line]) models.add(line, field.name);
      if (field.name === "provider") {
        const match = /^[^:]+:\s*(.*?)(?:\s+#.*)?$/.exec(field.line);
        model.provider = hermesUnquoteReference(match?.[1] ?? "");
        model.providerLine = field.line;
      } else if (field.name === "default") {
        model.default = field.value;
        model.defaultLine = field.line;
      } else if (field.name === "base_url") {
        model.baseUrl = field.value;
        model.baseUrlLine = field.line;
      }
    }
    middle.push(models);
  }

  const settings = makeSection("settings");
  settings.add(`preferences: &preferences_${tag}`);
  settings.add(`${unit}color: ${hermesQuoted(random, `blue # aiand: ${tag}`)}`);
  settings.add(`preferences_copy: *preferences_${tag}`);
  settings.add("notes:");
  settings.add(`${unit}body: |`);
  settings.add(`${unit}${unit}providers:`);
  settings.add(`${unit}${unit}${unit}aiand: root scalar decoy ${tag}`);
  settings.add(`${unit}${unit}model:`);
  settings.add(`${unit}${unit}${unit}provider: aiand`);
  middle.push(settings);

  const tail = makeSection("tail");
  tail.add(`# final standalone comment ${tag}`);
  tail.add(`final_value: ${hermesQuoted(random, `finish # ${tag}`)}`);
  const sections = [root, ...shuffled(random, middle), tail];
  const records = sections.flatMap((section) => section.records);
  const trailingNewline = (iteration + integer(random, 2)) % 3 !== 0;
  const text = `${records.map((record) => record.text).join(eol)}${trailingNewline ? eol : ""}`;
  return {
    text,
    eol,
    trailingNewline,
    sections,
    records,
    userRecords: records.filter((record) => record.owner === "user"),
    hasProviders,
    providerAnchor,
    providerIndent,
    model,
  };
}

// The generator knows exactly how it quoted its own scalars; no production
// decoder participates in its expected values.
function hermesUnquoteReference(value) {
  const text = value.trim();
  if (text.startsWith('"')) return JSON.parse(text);
  if (text.startsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  return text;
}

function hermesLines(text) {
  return text.split(/\r\n|\n/);
}

function assertHermesLinesInOrder(actual, records, message) {
  const lines = hermesLines(actual);
  let start = 0;
  for (const record of records) {
    const at = lines.indexOf(record.text, start);
    assert.ok(at !== -1, `${message}: missing or reordered ${JSON.stringify(record)}`);
    start = at + 1;
  }
}

function assertHermesEol(actual, generated) {
  if (generated.eol === "\r\n") {
    assert.equal(actual.replaceAll("\r\n", "").includes("\n"), false, "a bare LF was introduced");
  } else {
    assert.equal(actual.includes("\r"), false, "a CR was introduced");
  }
  assert.equal(actual.endsWith("\n"), generated.trailingNewline, "final-newline presence changed");
}

function assertOneOwnedHermesBlock(text, generated, model = HERMES_MODEL) {
  const lines = hermesLines(text);
  const block = `${generated.providerIndent}aiand:`;
  assert.equal(lines.filter((line) => line === block).length, 1, "direct providers.aiand block");
  assert.equal(
    lines.filter((line) => line === `${generated.providerIndent}  managed_by: "aiand"`).length,
    1,
    "one direct ownership marker",
  );
  assert.equal(hasProviderAiand(text), true);
  assert.equal(hasHermesMarker(text), true);
  assert.equal(readProviderField(text, "base_url"), HERMES_BASE_URL);
  assert.equal(readProviderField(text, "default_model"), model);
  assert.equal(readProviderField(text, "nested"), undefined);
}

function captureHermesModelSpots(text) {
  return {
    provider: modelFieldLineAt(text, "provider"),
    default: modelFieldLineAt(text, "default"),
    base_url: modelBaseUrlSpot(text),
  };
}

function restoreHermesModelSpots(text, spots, { defaultWritten = true } = {}) {
  // Remove an inserted provider before using original body indexes. The
  // routed default follows provider, so compensate base_url's original index
  // when that default moved across it in either direction. Restore default
  // only after base_url so a base_url-only section never loses its header.
  let restored = text;
  if (spots.provider === undefined) {
    restored = restoreHermesModelLine(restored, "provider", undefined);
  }
  let baseUrlSpot = spots.base_url;
  if (defaultWritten && spots.base_url !== undefined) {
    const originalAt = spots.base_url.at;
    const defaultWasBefore = spots.default !== undefined && spots.default.at < originalAt;
    const defaultIsBefore = spots.provider === undefined || spots.provider.at < spots.base_url.at;
    const shift = Number(defaultIsBefore) - Number(defaultWasBefore);
    if (shift !== 0) baseUrlSpot = { ...spots.base_url, at: originalAt + shift };
  }
  restored = restoreHermesModelLine(restored, "base_url", baseUrlSpot);
  if (defaultWritten) {
    restored = restoreHermesModelLine(restored, "default", spots.default);
  }
  return spots.provider === undefined
    ? restored
    : restoreHermesModelLine(restored, "provider", spots.provider);
}

test("property: Hermes provider edits preserve random user YAML outside providers.aiand", async () => {
  await forAll(
    (random, iteration) => makeHermesCase(random, iteration),
    (generated) => {
      const { text } = generated;
      assert.equal(hasProviderAiand(text), false, "a user decoy became a provider block");
      assert.equal(hasHermesMarker(text), false, "a user decoy became an ownership marker");
      assert.equal(readProviderField(text, "base_url"), undefined);
      assert.equal(readProviderField(text, "default_model"), undefined);

      const routed = pinHermesProvider(text, HERMES_BASE_URL, HERMES_MODEL);
      assertOneOwnedHermesBlock(routed, generated);
      assertHermesEol(routed, generated);
      // pinHermesProvider owns no pre-existing line: every generated record,
      // model fields included, must survive literally and in original order.
      assertHermesLinesInOrder(routed, generated.records, "provider pin changed user YAML");
      assert.equal(stripHermesProvider(routed), text, "pin/strip did not restore every byte");
    },
  );
});

function makeHermesRefusalCase(random, iteration) {
  const eol = (iteration + integer(random, 2)) % 2 === 0 ? "\n" : "\r\n";
  const kinds = [
    "provider-flow-owned",
    "provider-flow-nested",
    "provider-sequence",
    "model-flow",
    "model-sequence",
    "model-default-block",
    "model-base-url-block",
    "provider-anchor-owned",
    "model-anchor",
    "model-default-continuation",
    "model-base-url-continuation",
  ];
  const kind = kinds[iteration % kinds.length];
  let body;
  let providerPresent = false;
  let marker = false;
  let providerBaseUrl;
  let providerDefault;
  let modelProvider;
  let modelDefault;
  let defaultSpot = false;
  let baseUrlSpot = false;
  switch (kind) {
    case "provider-flow-owned":
      body = [
        `providers: {aiand: {base_url: ${JSON.stringify(HERMES_BASE_URL)}, default_model: "${HERMES_MODEL}", managed_by: "aiand"}}`,
        "model:",
        "  provider: auto",
      ];
      providerPresent = true;
      modelProvider = "auto";
      break;
    case "provider-flow-nested":
      body = ['providers: {openrouter: {config: {aiand: {managed_by: "aiand"}}}}'];
      break;
    case "provider-sequence":
      body = ["providers:", '  - "aiand: managed_by: aiand"', "  - other"];
      break;
    case "model-flow":
      body = ['model: {provider: openrouter, default: "user/model"}'];
      break;
    case "model-sequence":
      body = ["model:", "  - provider: aiand", '  - default: "user/model"'];
      break;
    case "model-default-block":
      body = ["model:", "  provider: auto", "  default: |-", "    user/model", "    # scalar text"];
      modelProvider = "auto";
      defaultSpot = true;
      break;
    case "model-base-url-block":
      body = [
        "model:",
        `  provider: "auto"`,
        `  default: "user/model"`,
        `  base_url: >-`,
        `    ${HERMES_USER_BASE_URL}`,
      ];
      modelProvider = "auto";
      modelDefault = "user/model";
      defaultSpot = true;
      baseUrlSpot = true;
      break;
    case "provider-anchor-owned":
      body = [
        "providers: &route",
        "  aiand:",
        `    base_url: "${HERMES_BASE_URL}"`,
        `    default_model: "${HERMES_MODEL}"`,
        '    managed_by: "aiand"',
        "other:",
        "  <<: *route",
      ];
      providerPresent = true;
      marker = true;
      providerBaseUrl = HERMES_BASE_URL;
      providerDefault = HERMES_MODEL;
      break;
    case "model-anchor":
      body = [
        "model: &route",
        "  provider: auto",
        '  default: "user/model"',
        "other:",
        "  <<: *route",
      ];
      modelProvider = "auto";
      modelDefault = "user/model";
      defaultSpot = true;
      break;
    case "model-default-continuation":
      body = ["model:", "  default: user/model", "    continued model text", "  provider: auto"];
      modelProvider = "auto";
      defaultSpot = true;
      break;
    default:
      body = [
        "model:",
        `  base_url: ${HERMES_USER_BASE_URL}`,
        "    continued endpoint text",
        '  default: "user/model"',
        "  provider: auto",
      ];
      modelProvider = "auto";
      modelDefault = "user/model";
      defaultSpot = true;
      baseUrlSpot = true;
      break;
  }
  const lines = [
    `# refusal ${iteration}`,
    'quoted_decoy: "providers: { aiand: owned } # text"',
    ...body,
    "notes:",
    "  body: |",
    "    providers:",
    "      aiand: still scalar text",
  ];
  const trailingNewline = iteration % 4 !== 0;
  return {
    kind,
    text: `${lines.join(eol)}${trailingNewline ? eol : ""}`,
    eol,
    trailingNewline,
    providerPresent,
    marker,
    providerBaseUrl,
    providerDefault,
    modelProvider,
    modelDefault,
    defaultSpot,
    baseUrlSpot,
    unsafeProviders: kind.startsWith("provider-"),
    unsafeModel: ["model-flow", "model-sequence", "model-anchor"].includes(kind),
    multiField: kind.includes("base-url")
      ? "base_url"
      : kind.includes("default")
        ? "default"
        : undefined,
    userLines: lines,
  };
}

function assertHermesInvalid(run) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof CliError, `expected CliError, got ${error}`);
    assert.equal(error.hint, INVALID_CONFIG_HINT);
    return true;
  });
}

function assertHermesRefusalOrUnchanged(run, original) {
  try {
    assert.equal(run(), original);
  } catch (error) {
    assert.ok(error instanceof CliError, `expected CliError, got ${error}`);
    assert.equal(error.hint, INVALID_CONFIG_HINT);
  }
}

test("property: Hermes YAML probes distinguish owned blocks from user lookalikes and unsafe shapes", async () => {
  await forAll(
    (random, iteration) => makeHermesCase(random, iteration),
    (generated) => {
      const { text, model } = generated;
      assert.equal(readModelField(text, "provider"), model.provider);
      assert.equal(readModelField(text, "default"), model.default);
      assert.equal(modelFieldLineAt(text, "provider")?.line, model.providerLine);
      assert.equal(modelFieldLineAt(text, "default")?.line, model.defaultLine);
      assert.deepEqual(modelBaseUrlSpot(text), modelFieldLineAt(text, "base_url"));
      assert.equal(modelFieldLineAt(text, "base_url")?.line, model.baseUrlLine);
      assert.equal(readProviderField(text, "managed_by"), undefined);

      const spots = captureHermesModelSpots(text);
      const routed = pinHermesModel(text, HERMES_MODEL);
      assert.equal(readModelField(routed, "provider"), "aiand");
      assert.equal(readModelField(routed, "default"), HERMES_MODEL);
      assert.equal(modelBaseUrlSpot(routed), undefined);
      assert.equal(setHermesModelProvider(routed), routed, "routing a routed model changed bytes");
      assertHermesEol(routed, generated);
      assertHermesLinesInOrder(routed, generated.userRecords, "model pin changed unrelated YAML");
      assert.equal(restoreHermesModelSpots(routed, spots), text, "model edits did not round-trip");

      const providerOnly = setHermesModelProvider(text);
      assert.equal(readModelField(providerOnly, "provider"), model.present ? "aiand" : undefined);
      assert.equal(readModelField(providerOnly, "default"), model.default);
      assert.equal(modelBaseUrlSpot(providerOnly), undefined);
      assertHermesLinesInOrder(
        providerOnly,
        generated.userRecords,
        "provider-only routing changed unrelated YAML",
      );
      const providerRestored = restoreHermesModelSpots(providerOnly, spots, {
        defaultWritten: false,
      });
      assert.equal(providerRestored, text, "provider/base_url edits did not round-trip");
    },
  );

  await forAll(
    (random, iteration) => makeHermesRefusalCase(random, iteration),
    (generated) => {
      const { text, kind } = generated;
      assert.equal(hasProviderAiand(text), generated.providerPresent, kind);
      assert.equal(hasHermesMarker(text), generated.marker, kind);
      assert.equal(readProviderField(text, "base_url"), generated.providerBaseUrl, kind);
      assert.equal(readProviderField(text, "default_model"), generated.providerDefault, kind);
      assert.equal(readModelField(text, "provider"), generated.modelProvider, kind);
      assert.equal(readModelField(text, "default"), generated.modelDefault, kind);
      assert.equal(modelFieldLineAt(text, "default") !== undefined, generated.defaultSpot, kind);
      assert.equal(modelBaseUrlSpot(text) !== undefined, generated.baseUrlSpot, kind);

      if (generated.unsafeProviders) {
        assertHermesInvalid(() => pinHermesProvider(text, HERMES_BASE_URL, HERMES_MODEL));
        if (kind === "provider-anchor-owned") {
          assertHermesInvalid(() => stripHermesProvider(text));
        } else {
          assertHermesRefusalOrUnchanged(() => stripHermesProvider(text), text);
        }
      }
      if (generated.unsafeModel || generated.multiField !== undefined) {
        assertHermesInvalid(() => pinHermesModel(text, HERMES_MODEL));
      }
      if (
        (generated.unsafeModel && kind !== "model-sequence") ||
        generated.multiField === "base_url"
      ) {
        assertHermesInvalid(() => setHermesModelProvider(text));
      } else if (kind === "model-sequence") {
        assert.doesNotThrow(() => setHermesModelProvider(text));
      }
      if (generated.multiField !== undefined) {
        const captured =
          generated.multiField === "default"
            ? modelFieldLineAt(text, "default")
            : modelBaseUrlSpot(text);
        assert.ok(captured, `${kind}: the multi-line header is still a capturable spot`);
        assertHermesInvalid(() => restoreHermesModelLine(text, generated.multiField, captured));
      }
      if (generated.unsafeModel) {
        for (const field of ["provider", "default", "base_url"]) {
          assertHermesRefusalOrUnchanged(
            () => restoreHermesModelLine(text, field, modelFieldLineAt(text, field)),
            text,
          );
        }
      } else if (generated.multiField === "default") {
        // Keeping a multi-line default while only flipping the provider is
        // safe, but a refusal is also permitted; neither may lose a byte.
        try {
          const routed = setHermesModelProvider(text);
          const restored = restoreHermesModelLine(
            routed,
            "provider",
            modelFieldLineAt(text, "provider"),
          );
          assert.equal(restored, text);
        } catch (error) {
          assert.ok(error instanceof CliError, `expected CliError, got ${error}`);
          assert.equal(error.hint, INVALID_CONFIG_HINT);
        }
      }
    },
  );
});

const HERMES_DOTENV_KEY = "AIAND_HERMES_API_KEY";
const HERMES_DOTENV_BASE_URL = "AIAND_HERMES_BASE_URL";
const HERMES_DOTENV_ASIDE = "# aiand set aside: ";

function hermesDotenvPrefix(random, name) {
  return (
    pick(random, ["", " ", "\t"]) +
    pick(random, ["", "export ", "export\t"]) +
    name +
    pick(random, ["", " ", "\t", " \t"]) +
    "=" +
    pick(random, ["", " ", "\t"])
  );
}

// Each generated assignment records its header prefix, complete raw lines,
// kind, and independently known value. In particular, continuation decoys
// never become entries in this reference model.
function makeHermesDotenvEntry(random, { name, kind, form, tag, decoys = [] }) {
  const prefix = hermesDotenvPrefix(random, name);
  let lines;
  let value;
  switch (form) {
    case "bare":
      lines = [`${prefix}plain-${tag}`];
      value = `plain-${tag}`;
      break;
    case "single":
      lines = [`${prefix}'single ${tag}'`];
      value = `single ${tag}`;
      break;
    case "double":
      lines = [`${prefix}"double ${tag}"`];
      value = `double ${tag}`;
      break;
    default: {
      const quote = form === "multi-single" ? "'" : '"';
      const body = decoys.length > 0 ? decoys : [`INNER_${tag}=continuation`];
      lines = [`${prefix}${quote}before ${tag}`, ...body, `after ${tag}${quote}`];
      value = [`before ${tag}`, ...body.map((line) => line.trim()), `after ${tag}`].join("\n");
      break;
    }
  }
  return { name, kind, prefix, lines, value };
}

function makeHermesDotenvCase(random, iteration, { roundTrip = false } = {}) {
  const eol = (iteration + integer(random, 2)) % 2 === 0 ? "\n" : "\r\n";
  const trailingNewline = (iteration + integer(random, 2)) % 2 === 0;
  const tag = `case-${iteration}`;
  const entries = [];
  const trivia = (line) => entries.push({ kind: "trivia", lines: [line] });
  const assignment = (options) => makeHermesDotenvEntry(random, { tag, ...options });
  const forms = ["bare", "single", "double", "multi-single", "multi-double"];

  trivia(`# independent dotenv case ${iteration}`);
  trivia("");
  entries.push(
    assignment({
      name: "KEEP_MULTI",
      kind: "unrelated",
      form: iteration % 2 === 0 ? "multi-double" : "multi-single",
      decoys: [
        `${HERMES_DOTENV_KEY}=decoy-${iteration}`,
        `export ANTHROPIC_TOKEN = decoy-${iteration}`,
      ],
    }),
  );
  trivia("# a real assignment decoy ended with its quoted entry");

  const targetPrimary = assignment({
    name: HERMES_DOTENV_KEY,
    kind: "owned",
    form: forms[iteration % forms.length],
  });
  const targetDuplicate = assignment({
    name: HERMES_DOTENV_KEY,
    kind: "owned",
    form: forms[(iteration + 2) % forms.length],
  });
  const ownedBase = assignment({
    name: HERMES_DOTENV_BASE_URL,
    kind: "owned",
    form: forms[(iteration + 1) % forms.length],
  });
  const shadowed = [
    assignment({
      name: "ANTHROPIC_API_KEY",
      kind: "shadowed",
      form: iteration % 3 === 0 ? "multi-double" : "single",
      decoys: [`${HERMES_DOTENV_BASE_URL}=shadow-body-${iteration}`],
    }),
    assignment({
      name: "ANTHROPIC_BASE_URL",
      kind: "shadowed",
      form: "double",
    }),
    assignment({
      name: "ANTHROPIC_TOKEN",
      kind: "shadowed",
      form: iteration % 4 === 0 ? "multi-single" : "bare",
      decoys: ["ANTHROPIC_API_KEY=shadow-body"],
    }),
  ];
  const unrelated = [
    assignment({
      name: `UNRELATED_${iteration}`,
      kind: "unrelated",
      form: forms[(iteration + 3) % forms.length],
    }),
    assignment({ name: "UNCHANGED", kind: "unrelated", form: "double" }),
  ];
  // The round-trip model has no top-level aiand-owned entries. Their names
  // occur only as continuation data inside KEEP_MULTI's quoted value.
  const owned = roundTrip ? [] : [targetPrimary, targetDuplicate, ownedBase];
  entries.push(...shuffled(random, [...owned, ...shadowed, ...unrelated]));
  trivia("");
  trivia(`# trailing comment ${iteration}`);
  const live = assignment({ name: "LIVE_AFTER", kind: "unrelated", form: "bare" });
  entries.push(live);

  const routing = {
    apiKey: `sk-property-on-${iteration}`,
    baseUrl: `${CLOSED_URL}/property/${iteration}/v1`,
  };
  return {
    entries,
    eol,
    trailingNewline,
    text: `${entries.flatMap((entry) => entry.lines).join(eol)}${trailingNewline ? eol : ""}`,
    targetValue: entries.find((entry) => entry.name === HERMES_DOTENV_KEY)?.value,
    liveValue: live.value,
    replacement: `sk-replacement-$&-${iteration}`,
    routing,
  };
}

function referenceHermesDotenvReplacement(generated, name, value) {
  const lines = generated.entries.flatMap((entry) =>
    entry.name === name ? [`${entry.prefix}${JSON.stringify(value)}`] : entry.lines,
  );
  return `${lines.join(generated.eol)}${generated.trailingNewline ? generated.eol : ""}`;
}

function referenceHermesDotenvRouting(generated, setAside) {
  const droppedUserLines = [];
  const kept = [];
  for (const entry of generated.entries) {
    if (entry.kind === "owned") continue;
    if (entry.kind === "shadowed") {
      droppedUserLines.push(entry.lines[0]);
      if (setAside === "comment") {
        kept.push(...entry.lines.map((line) => HERMES_DOTENV_ASIDE + line));
      }
    } else {
      kept.push(...entry.lines);
    }
  }
  const keptText = kept.length === 0 ? "" : `${kept.join(generated.eol)}${generated.eol}`;
  return {
    droppedUserLines,
    kept,
    text:
      `${keptText}${HERMES_DOTENV_KEY}=${JSON.stringify(generated.routing.apiKey)}${generated.eol}` +
      `${HERMES_DOTENV_BASE_URL}=${JSON.stringify(generated.routing.baseUrl)}${generated.eol}`,
  };
}

test("property: Hermes .env reads and replacements stay inside real entries", async () => {
  await forAll(
    (random, iteration) => makeHermesDotenvCase(random, iteration),
    (generated) => {
      assert.equal(readEnvValue(generated.text, HERMES_DOTENV_KEY), generated.targetValue);
      assert.equal(readEnvValue(generated.text, "LIVE_AFTER"), generated.liveValue);

      const replaced = replaceEnvValue(generated.text, HERMES_DOTENV_KEY, generated.replacement);
      assert.equal(
        replaced,
        referenceHermesDotenvReplacement(generated, HERMES_DOTENV_KEY, generated.replacement),
        "a replacement changed bytes outside a real matching entry",
      );
      assert.equal(readEnvValue(replaced, HERMES_DOTENV_KEY), generated.replacement);
      assert.equal(replaceEnvValue(generated.text, "NOT_PRESENT", "unused"), generated.text);
    },
  );
});

test("property: Hermes .env routing removes only owned and shadowed entries", async () => {
  await forAll(
    (random, iteration) => makeHermesDotenvCase(random, iteration),
    (generated) => {
      const originalLines = generated.entries.flatMap((entry) => entry.lines);
      assert.deepEqual(
        withoutOwnedEnv(originalLines),
        generated.entries.flatMap((entry) => (entry.kind === "owned" ? [] : entry.lines)),
        "off removed a non-owned entry or a continuation lookalike",
      );

      for (const setAside of ["comment", "drop"]) {
        const expected = referenceHermesDotenvRouting(generated, setAside);
        const rendered = renderHermesEnv(generated.text, generated.routing, { setAside });
        assert.equal(rendered.text, expected.text, `${setAside} changed unrelated dotenv bytes`);
        assert.deepEqual(rendered.droppedUserLines, expected.droppedUserLines);
        assert.equal(readEnvValue(rendered.text, HERMES_DOTENV_KEY), generated.routing.apiKey);

        const onLines = splitYamlLines(rendered.text).lines;
        assert.deepEqual(
          withoutOwnedEnv(onLines),
          expected.kept,
          `${setAside}: owned removal consumed more than complete owned entries`,
        );
        if (setAside === "comment") {
          assert.deepEqual(
            restoreSetAsideEnv(expected.kept),
            generated.entries.flatMap((entry) => (entry.kind === "owned" ? [] : entry.lines)),
            "restore did not exactly reverse comment mode's prefixes",
          );
        }
      }
    },
  );
});

test("property: Hermes .env on/off restores random valid user bytes", async () => {
  await forAll(
    (random, iteration) => makeHermesDotenvCase(random, iteration, { roundTrip: true }),
    (generated) => {
      assert.equal(
        generated.entries.some((entry) => entry.kind === "owned"),
        false,
      );
      assert.equal(
        generated.entries
          .flatMap((entry) => entry.lines)
          .some((line) => line.startsWith(HERMES_DOTENV_ASIDE)),
        false,
      );

      const routed = renderHermesEnv(generated.text, generated.routing, { setAside: "comment" });
      const onLines = splitYamlLines(routed.text);
      const restoredLines = restoreSetAsideEnv(withoutOwnedEnv(onLines.lines));
      const restored = joinYamlLines(
        restoredLines,
        onLines.trailingNewline && restoredLines.length > 0,
        onLines.eol,
      );
      // The sole accepted normalisation for a non-empty input without a final
      // line ending is adding one final ending in the file's own EOL style.
      // Every other byte — comments, quoting, continuations, order, and
      // CRLF/LF style — remains significant.
      const expected =
        generated.text !== "" && !generated.trailingNewline
          ? `${generated.text}${generated.eol}`
          : generated.text;
      assert.equal(restored, expected, "Hermes dotenv on/off changed user bytes");
    },
  );
});

const hermesPropertyEnv = withTestEnv("aiand-hermes-yaml-properties-", () => undefined);

async function withHermesPropertyHome(text, check) {
  const dir = mkdtempSync(join(hermesPropertyEnv.dir, "case-"));
  const home = join(dir, "host-home");
  const aiandHome = join(dir, "aiand-home");
  const config = join(dir, "config");
  const hermes = join(dir, "hermes-home");
  for (const path of [home, aiandHome, config, hermes]) mkdirSync(path, { recursive: true });
  const profile = join(hermes, "config.yaml");
  writeFileSync(profile, text);
  writeFileSync(join(hermes, ".env"), "USER_KEY=keep\n# isolated user env\n");
  return withEnv(
    {
      HOME: home,
      USERPROFILE: home,
      AIAND_HOME: aiandHome,
      AIAND_CONFIG_DIR: config,
      AIAND_API_KEY: "sk-test-hermes-yaml-properties",
      AIAND_AUTH_URL: CLOSED_URL,
      AIAND_BASE_URL: CLOSED_URL,
      AIAND_ALLOW_KEY_TO: CLOSED_URL,
      AIAND_KEY_STORAGE: "plaintext",
      AIAND_PROFILE: undefined,
      HERMES_HOME: hermes,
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

function hermesPropertyEnableInput() {
  return baseEnableInput({
    apiKey: "sk-test-hermes-yaml-properties",
    model: HERMES_MODEL,
    catalog: [catalogModel(HERMES_MODEL)],
    baseUrl: CLOSED_URL,
    profileName: "default",
    pinModel: true,
  });
}

test("property: Hermes on/off restores random valid user YAML bytes", async () => {
  await forAll(
    (random, iteration) => makeHermesCase(random, iteration),
    async (generated) => {
      await withHermesPropertyHome(generated.text, async (profile) => {
        assert.deepEqual(await hermesAdapter.probe(), { active: false, model: null });
        await hermesAdapter.enable(hermesPropertyEnableInput());
        const routed = readFileSync(profile, "utf8");
        assertOneOwnedHermesBlock(routed, generated);
        assert.deepEqual(await hermesAdapter.probe(), { active: true, model: HERMES_MODEL });
        assert.equal(readModelField(routed, "provider"), "aiand");
        assert.equal(readModelField(routed, "default"), HERMES_MODEL);
        assert.equal(modelBaseUrlSpot(routed), undefined, "the user's model endpoint stayed live");
        assertHermesEol(routed, generated);
        assertHermesLinesInOrder(routed, generated.userRecords, "on changed unrelated user YAML");

        const result = await hermesAdapter.disable();
        assert.equal(result.stripped, true);
        assert.equal(
          readFileSync(profile, "utf8"),
          generated.text,
          "off changed config.yaml bytes",
        );
        assert.deepEqual(await hermesAdapter.probe(), { active: false, model: null });
      });
    },
  );
});

const OMP_SCALAR_ATOMS = [
  "",
  "plain",
  "null",
  "NULL",
  "true",
  "False",
  "yes",
  "off",
  "~",
  "0x1F",
  "- item",
  "? key",
  ": value",
  "#comment",
  "a # comment",
  "!tag",
  "&anchor",
  "*alias",
  "[flow, sequence]",
  "{flow: mapping}",
  "|block",
  ">folded",
  "%directive",
  "@reserved",
  "`reserved",
  "'single'",
  '"double"',
  "back\\slash",
  "\r",
  "\n",
  "\r\n",
  "\0",
  "\u0001",
  "\t",
  "\u001f",
  "\u007f",
  "\u0080",
  "\u0085",
  "\u009f",
  "\u2028",
  "\u2029",
  "\ufeff",
  "λ and モデル",
  "😀",
  "\ud800",
  "\udfff",
  "paired \ud83d\ude00 surrogate",
];

test("property: OMP quoteYaml round-trips arbitrary strings", async () => {
  await forAll(
    (random, iteration) => ({
      value:
        iteration < OMP_SCALAR_ATOMS.length
          ? OMP_SCALAR_ATOMS[iteration]
          : Array.from({ length: integer(random, 5) }, () => pick(random, OMP_SCALAR_ATOMS)).join(
              "",
            ),
    }),
    ({ value }) => {
      assert.equal(parseScalar(quoteYaml(value)), value);
      assert.deepEqual(readYamlMapping(yamlRender({ payload: value })), { payload: value });
    },
  );
});

const OMP_MODEL = "zai-org/glm-5.3";
const OMP_PROPERTY_KEY = "sk-test-omp-yaml-properties";
const ompPropertyEnv = withTestEnv("aiand-omp-yaml-properties-", () => undefined);

function ompQuoted(random, value) {
  return random() < 0.5 ? JSON.stringify(value) : `'${value.replaceAll("'", "''")}'`;
}

function ompDocument(lines, eol, trailingNewline) {
  return `${lines.map((line) => line.text).join(eol)}${trailingNewline ? eol : ""}`;
}

// Every original line is recorded independently. Only modelRoles.default is
// editable; comments on an aiand-created deny and any empty-map placeholders
// belong to unrelated user mappings and therefore are not expendable either.
function makeOmpOnOffCase(random, iteration) {
  const modelsEol = (iteration + integer(random, 2)) % 2 === 0 ? "\n" : "\r\n";
  const configEol = (iteration + integer(random, 2)) % 2 === 0 ? "\n" : "\r\n";
  const modelsFinalNewline = (iteration + integer(random, 2)) % 3 !== 0;
  const configFinalNewline = (iteration + integer(random, 2)) % 3 !== 0;
  const tag = `user-${iteration}`;
  const models = [];
  const config = [];
  const addModels = (...text) => {
    for (const line of text) models.push({ text: line, owner: "user" });
  };
  const addConfig = (...text) => {
    for (const line of text) config.push({ text: line, owner: "user" });
  };
  const providerKey = pick(random, [
    `openrouter-${iteration}`,
    `"open:router-${iteration}"`,
    `'other provider ${iteration}'`,
  ]);
  const providersHeader = pick(random, [
    "providers:",
    '"providers":  # user providers',
    "'providers': # user providers",
  ]);

  addModels(`# independent models.yml ${tag}`);
  addModels(providersHeader);
  addModels(`  # a comment beside ${providerKey}`);
  addModels(`  ${providerKey}:`);
  addModels(`    baseUrl: ${ompQuoted(random, `${CLOSED_URL}/user/v1#literal-${tag}`)}`);
  addModels("    apiKey: 'sk-user-openrouter'");
  addModels(`    name: ${ompQuoted(random, `on # not a boolean: ${tag}`)}`);
  addModels("    settings:");
  addModels('      "response:format": "text: useful # keep this"');
  addModels(`      aiand: ${ompQuoted(random, `nested user scalar, not owned ${tag}`)}`);
  addModels("  second:");
  addModels("    modelSettings:");
  addModels("      aliases: [\"alpha\", 'two words']");
  addModels("      emptyMap:");
  addModels("        {} # standalone empty-map placeholder");

  const roleHeader = pick(random, [
    "modelRoles:",
    '"modelRoles":  # user roles',
    "'modelRoles': # user roles",
  ]);
  const rolesAndSettings = [];
  rolesAndSettings.push(roleHeader);
  rolesAndSettings.push(`  default: user/model-${iteration}`);
  rolesAndSettings.push(`  fallback: ${ompQuoted(random, `fallback/model # ${tag}`)}`);
  rolesAndSettings.push("  \"approval:mode\": 'manual # literal'");
  rolesAndSettings.push("settings:");
  rolesAndSettings.push(`  "quoted:key-${iteration}": "yes # still a string"`);
  rolesAndSettings.push("  model:");
  rolesAndSettings.push("    temperature: 0.25");
  rolesAndSettings.push("    emptyMapPlaceholder:");
  rolesAndSettings.push("      {}");

  const hasExactDeny = iteration % 3 === 0;
  const bash = ["bash:  # user shell policy", "  patterns:  # ordered rules"];
  if (hasExactDeny) {
    bash.push(`    - match: ${ompQuoted(random, OMP_KEY_EXPORT_DENY)} # user-owned exact deny`);
    bash.push("      approval: 'deny'");
  } else if (iteration % 3 === 1) {
    bash.push(`    - match: ${JSON.stringify(OMP_KEY_EXPORT_DENY)}`);
    bash.push("      approval: deny");
    bash.push("      note: 'three keys, so this is not the exact owned rule'");
  } else {
    bash.push(`    - match: ${JSON.stringify(OMP_KEY_EXPORT_DENY)}`);
    bash.push("      approval: allow");
  }
  bash.push("    # keep this comment beside the user's broad rule");
  bash.push('    - match: "*"');
  bash.push("      approval: allow");
  bash.push("    - match: 'echo *'");
  bash.push("      approval: prompt  # preserve this approval");

  const tools = ["tools:", "  approval: prompt", "  approvalMode: manual"];
  const ordered = shuffled(random, [bash, rolesAndSettings, tools]);
  addConfig(`# independent config.yml ${tag}`);
  for (const block of ordered) {
    for (const line of block) {
      const owner = line === `  default: user/model-${iteration}` ? "default" : "user";
      config.push({ text: line, owner });
    }
  }
  addConfig(`# final config comment ${tag}`);

  return {
    modelsEol,
    configEol,
    modelsFinalNewline,
    configFinalNewline,
    modelsText: ompDocument(models, modelsEol, modelsFinalNewline),
    configText: ompDocument(config, configEol, configFinalNewline),
    modelsUserLines: models,
    configUserLines: config.filter((line) => line.owner === "user"),
    previousDefault: `user/model-${iteration}`,
    hasExactDeny,
  };
}

function assertOmpLinesInOrder(text, records, message) {
  const lines = text.split(/\r\n|\n/);
  let start = 0;
  for (const record of records) {
    const at = lines.indexOf(record.text, start);
    assert.ok(at !== -1, `${message}: missing or reordered ${JSON.stringify(record.text)}`);
    start = at + 1;
  }
}

// Existing OMP edits use LF on records they insert or rewrite, including in a
// CRLF document. The property allows only that line-ending difference while on.
function assertOmpFinalNewline(text, finalNewline, message) {
  assert.equal(text.endsWith("\n"), finalNewline, `${message}: final-newline presence`);
}

function expectedOmpConfigAfterOff(generated) {
  // Restoring the one temporarily replaced default uses LF too. Every other
  // original byte, including CRLF on all neighbouring records, must return.
  const originalDefault = `  default: ${generated.previousDefault}${generated.configEol}`;
  return generated.configText.replace(originalDefault, `  default: ${generated.previousDefault}\n`);
}

async function withOmpPropertyFiles(generated, check) {
  const dir = mkdtempSync(join(ompPropertyEnv.dir, "case-"));
  const home = join(dir, "host-home");
  const aiandHome = join(dir, "aiand-home");
  const config = join(dir, "config");
  const agent = join(dir, "agent");
  for (const path of [home, aiandHome, config, agent]) mkdirSync(path, { recursive: true });
  const modelsPath = join(agent, "models.yml");
  const configPath = join(agent, "config.yml");
  writeFileSync(modelsPath, generated.modelsText);
  writeFileSync(configPath, generated.configText);
  return withEnv(
    {
      HOME: home,
      USERPROFILE: home,
      AIAND_HOME: aiandHome,
      AIAND_CONFIG_DIR: config,
      AIAND_API_KEY: OMP_PROPERTY_KEY,
      AIAND_AUTH_URL: CLOSED_URL,
      AIAND_BASE_URL: CLOSED_URL,
      AIAND_ALLOW_KEY_TO: CLOSED_URL,
      AIAND_KEY_STORAGE: "plaintext",
      AIAND_PROFILE: undefined,
      AIAND_SECRET_STORE_MASTER_KEY: undefined,
      OMP_PROFILE: undefined,
      PI_CODING_AGENT_DIR: agent,
      PI_CODING_AGENT_SESSION_DIR: join(agent, "sessions"),
      PI_CONFIG_DIR: undefined,
      XDG_DATA_HOME: undefined,
      PATH: hermeticPath(),
    },
    async () => {
      try {
        return await check({ modelsPath, configPath });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}

function ompPropertyEnableInput() {
  return baseEnableInput({
    apiKey: OMP_PROPERTY_KEY,
    model: OMP_MODEL,
    catalog: [catalogModel(OMP_MODEL)],
    baseUrl: CLOSED_URL,
    profileName: "default",
    pinModel: true,
  });
}

function exactOmpDenies(text) {
  const config = readYamlMapping(text);
  return (config.bash?.patterns ?? []).filter(
    (rule) =>
      rule !== null &&
      typeof rule === "object" &&
      Object.keys(rule).length === 2 &&
      rule.match === OMP_KEY_EXPORT_DENY &&
      rule.approval === "deny",
  );
}

test("property: OMP on/off preserves random valid user YAML", async () => {
  await forAll(
    (random, iteration) => makeOmpOnOffCase(random, iteration),
    async (generated) => {
      await withOmpPropertyFiles(generated, async ({ modelsPath, configPath }) => {
        await ompAdapter.enable(ompPropertyEnableInput());
        const onModelsText = readFileSync(modelsPath, "utf8");
        const onConfigText = readFileSync(configPath, "utf8");
        const onModels = readYamlMapping(onModelsText);
        const onConfig = readYamlMapping(onConfigText);
        assert.deepEqual(onModels.providers.aiand, {
          baseUrl: `${CLOSED_URL}/v1`,
          apiKey: OMP_PROPERTY_KEY,
          managedBy: "aiand",
        });
        assert.equal(onConfig.modelRoles.default, `aiand/${OMP_MODEL}`);
        assert.equal(exactOmpDenies(onConfigText).length, 1);
        assert.equal(onConfig.bash.patterns[0].match, OMP_KEY_EXPORT_DENY);
        assert.equal(onConfig.bash.patterns[0].approval, "deny");
        assertOmpLinesInOrder(onModelsText, generated.modelsUserLines, "on changed models.yml");
        assertOmpLinesInOrder(onConfigText, generated.configUserLines, "on changed config.yml");
        assertOmpFinalNewline(onModelsText, generated.modelsFinalNewline, "on models.yml");
        assertOmpFinalNewline(onConfigText, generated.configFinalNewline, "on config.yml");
        if (generated.hasExactDeny) {
          assert.equal(onConfigText.includes("# user-owned exact deny"), true);
        }

        const result = await ompAdapter.disable();
        assert.equal(result.stripped, true);
        assert.equal(readFileSync(modelsPath).equals(Buffer.from(generated.modelsText)), true);
        assert.equal(
          readFileSync(configPath).equals(Buffer.from(expectedOmpConfigAfterOff(generated))),
          true,
        );
        assert.equal(
          readYamlMapping(readFileSync(configPath, "utf8")).modelRoles.default,
          generated.previousDefault,
        );
      });
    },
  );
});
