// The Group Policy, Intune, configuration-profile and Linux templates under
// packaging/policy must describe exactly the settings the CLI's readers
// accept, in the shape each reader accepts. Each template is parsed here on
// its own terms and pushed through the real reader, so a setting added to,
// renamed in or retyped in src/policy.ts without the templates (or the other
// way round) fails.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  LINUX_POLICY_PATH,
  MACOS_POLICY_PATH,
  MANAGED_POLICY_SETTINGS,
  readLinuxPolicy,
  readMacOSPolicy,
  readWindowsPolicy,
  WINDOWS_MACHINE_POLICY_KEY,
  WINDOWS_USER_POLICY_KEY,
} from "../dist/policy.js";
import {
  POLICY_SETTINGS,
  POLICY_TEMPLATE_DIR,
  renderPolicyTemplates,
} from "../scripts/policy-templates.mjs";
import { child, findAll, parseXml, plistValue } from "./xml.mjs";

const read = (path) => readFileSync(join(POLICY_TEMPLATE_DIR, path), "utf8");
const READER_SETTINGS = Object.keys(MANAGED_POLICY_SETTINGS).sort();
const EXAMPLES = Object.fromEntries(
  POLICY_SETTINGS.map((setting) => [setting.name, setting.example]),
);
const DOMAIN = MACOS_POLICY_PATH.slice(MACOS_POLICY_PATH.lastIndexOf("/") + 1, -".plist".length);

test("the committed templates are what scripts/policy-templates.mjs renders", () => {
  for (const [path, contents] of Object.entries(renderPolicyTemplates())) {
    assert.equal(
      read(path),
      contents,
      `packaging/policy/${path} is stale: run npm run build && node scripts/policy-templates.mjs`,
    );
  }
});

test("the template table names every reader setting with the reader's shape", () => {
  assert.deepEqual(
    Object.fromEntries(POLICY_SETTINGS.map((setting) => [setting.name, setting.kind])),
    MANAGED_POLICY_SETTINGS,
  );
});

test("deployable policy examples keep the agent list understood before Sakana", () => {
  assert.deepEqual(EXAMPLES.allowedAgents, [
    "opencode",
    "claude",
    "codex",
    "pi",
    "omp",
    "copilot",
    "copilot-app",
    "hermes",
    "jouzu",
  ]);
  for (const locale of ["en-US", "ja-JP"]) {
    assert.match(read(`windows/${locale}/aiand.adml`), /\bsakana\b/);
  }
});

// --- Windows: ADMX, ADML, and what Group Policy writes ------------------------

const admx = parseXml(read("windows/aiand.admx"));
const admxPolicies = findAll(admx, "policy");

function admxShape(policy) {
  const elements = child(policy, "elements")?.children ?? [];
  if (elements.length === 0) {
    const enabled = child(child(policy, "enabledValue"), "decimal")?.attributes.value;
    const disabled = child(child(policy, "disabledValue"), "decimal")?.attributes.value;
    assert.equal(enabled, "1", `${policy.attributes.name} Enabled writes 1`);
    assert.equal(disabled, "0", `${policy.attributes.name} Disabled writes 0`);
    return { kind: "boolean", valueName: policy.attributes.valueName };
  }
  assert.equal(elements.length, 1, `${policy.attributes.name} has one element`);
  const [element] = elements;
  const kind = { text: "text", multiText: "list" }[element.name];
  assert.ok(
    kind,
    `${policy.attributes.name} uses <${element.name}>, which no reader shape matches`,
  );
  assert.equal(element.attributes.key, undefined, "elements write to the policy's own key");
  return { kind, valueName: element.attributes.valueName, id: element.attributes.id };
}

test("the ADMX has one policy per reader setting, in the policy key of both hives", () => {
  const shapes = Object.fromEntries(
    admxPolicies.map((policy) => [admxShape(policy).valueName, admxShape(policy).kind]),
  );
  assert.deepEqual(shapes, MANAGED_POLICY_SETTINGS);
  for (const policy of admxPolicies) {
    assert.equal(
      policy.attributes.class,
      "Both",
      `${policy.attributes.name} applies to machine and user`,
    );
    assert.equal(`HKLM\\${policy.attributes.key}`, WINDOWS_MACHINE_POLICY_KEY);
    assert.equal(`HKCU\\${policy.attributes.key}`, WINDOWS_USER_POLICY_KEY);
  }
});

test("every ADMX string and presentation resolves in the en-US and ja-JP ADML", () => {
  const admxText = read("windows/aiand.admx");
  const strings = new Set([...admxText.matchAll(/\$\(string\.([^)]+)\)/g)].map((m) => m[1]));
  const presentations = new Set(
    [...admxText.matchAll(/\$\(presentation\.([^)]+)\)/g)].map((m) => m[1]),
  );
  const ids = [];
  for (const locale of ["en-US", "ja-JP"]) {
    const adml = parseXml(read(`windows/${locale}/aiand.adml`));
    const stringIds = findAll(adml, "string").map((string) => string.attributes.id);
    ids.push(stringIds.sort());
    for (const id of strings)
      assert.ok(stringIds.includes(id), `${locale} ADML lacks string ${id}`);
    for (const string of findAll(adml, "string")) {
      assert.ok(string.text.trim().length > 0, `${locale} string ${string.attributes.id} is empty`);
    }
    const presentationIds = findAll(adml, "presentation").map((p) => p.attributes.id);
    assert.deepEqual(presentationIds.sort(), [...presentations].sort(), `${locale} presentations`);
    for (const presentation of findAll(adml, "presentation")) {
      const policy = admxPolicies.find((p) => p.attributes.name === presentation.attributes.id);
      const control = presentation.children[0];
      const element = child(policy, "elements").children[0];
      assert.equal(control.attributes.refId, element.attributes.id);
      assert.equal(control.name, element.name === "text" ? "textBox" : "multiTextBox");
    }
  }
  assert.deepEqual(ids[0], ids[1], "both ADML files define the same strings");
});

test("ADMX categories form one tree and every policy sits in it", () => {
  const categories = Object.fromEntries(
    findAll(child(admx, "categories"), "category").map((category) => [
      category.attributes.name,
      child(category, "parentCategory")?.attributes.ref ?? null,
    ]),
  );
  for (const [name, parent] of Object.entries(categories)) {
    if (parent !== null) assert.ok(parent in categories, `${name}'s parent ${parent} is defined`);
  }
  for (const policy of admxPolicies) {
    assert.ok(child(policy, "parentCategory").attributes.ref in categories);
  }
});

/**
 * What the Group Policy registry extension writes for a policy: an element's
 * value when Enabled (text: REG_SZ, multiText: REG_MULTI_SZ), a policy's
 * enabledValue/disabledValue as REG_DWORD, and nothing for a Disabled element
 * policy. Derived from the ADMX alone.
 */
function groupPolicyWrites(states) {
  const values = [];
  for (const policy of admxPolicies) {
    const state = states[policy.attributes.name];
    if (state === undefined) continue;
    const element = child(policy, "elements")?.children[0];
    if (element === undefined) {
      const which = state.enabled ? "enabledValue" : "disabledValue";
      const data = Number(child(child(policy, which), "decimal").attributes.value);
      values.push([policy.attributes.valueName, "REG_DWORD", `0x${data.toString(16)}`]);
    } else if (state.enabled) {
      const type = element.name === "text" ? "REG_SZ" : "REG_MULTI_SZ";
      const data = element.name === "text" ? state.value : state.value.join("\\0");
      values.push([element.attributes.valueName, type, data]);
    }
  }
  return values;
}

function regQuery(key, values) {
  const hive = key.startsWith("HKLM\\")
    ? `HKEY_LOCAL_MACHINE${key.slice(4)}`
    : `HKEY_CURRENT_USER${key.slice(4)}`;
  return [
    "",
    hive,
    ...values.map(([name, type, data]) => `    ${name}    ${type}    ${data}`),
    "",
    "",
  ].join("\r\n");
}

async function readThroughRegistry(hives) {
  return readWindowsPolicy({
    env: { SystemRoot: "C:\\Windows" },
    run: async (_command, args) => {
      const values = hives[args[1]];
      return values === undefined
        ? { code: 1, stdout: "" }
        : { code: 0, stdout: regQuery(args[1], values) };
    },
  });
}

function enabledWithExamples() {
  return Object.fromEntries(
    POLICY_SETTINGS.map((setting) => [
      setting.name,
      setting.kind === "boolean"
        ? { enabled: setting.example }
        : { enabled: true, value: setting.example },
    ]),
  );
}

test("what Group Policy writes from the ADMX is what the Windows reader reads", async () => {
  const writes = groupPolicyWrites(enabledWithExamples());
  const machine = await readThroughRegistry({ [WINDOWS_MACHINE_POLICY_KEY]: writes });
  assert.deepEqual(machine.settings, EXAMPLES);
  assert.deepEqual(Object.keys(machine.sources).sort(), READER_SETTINGS);
  for (const source of Object.values(machine.sources))
    assert.equal(source, WINDOWS_MACHINE_POLICY_KEY);

  const user = await readThroughRegistry({ [WINDOWS_USER_POLICY_KEY]: writes });
  assert.deepEqual(user.settings, EXAMPLES);
  for (const source of Object.values(user.sources)) assert.equal(source, WINDOWS_USER_POLICY_KEY);
});

test("Enabled and Disabled booleans, and an empty list, read as the ADMX describes", async () => {
  const booleans = POLICY_SETTINGS.filter((setting) => setting.kind === "boolean");
  for (const enabled of [true, false]) {
    const states = Object.fromEntries(booleans.map((setting) => [setting.name, { enabled }]));
    const policy = await readThroughRegistry({
      [WINDOWS_MACHINE_POLICY_KEY]: groupPolicyWrites(states),
    });
    for (const setting of booleans) assert.equal(policy.settings[setting.name], enabled);
  }

  const lists = POLICY_SETTINGS.filter((setting) => setting.kind === "list");
  const states = Object.fromEntries(lists.map((s) => [s.name, { enabled: true, value: [] }]));
  const empty = await readThroughRegistry({
    [WINDOWS_MACHINE_POLICY_KEY]: groupPolicyWrites(states),
  });
  for (const setting of lists) assert.deepEqual(empty.settings[setting.name], []);

  const disabled = Object.fromEntries(
    POLICY_SETTINGS.filter((s) => s.kind !== "boolean").map((s) => [s.name, { enabled: false }]),
  );
  const none = await readThroughRegistry({
    [WINDOWS_MACHINE_POLICY_KEY]: groupPolicyWrites(disabled),
  });
  assert.deepEqual(none.settings, {}, "a Disabled text or list policy writes nothing");
});

// --- Intune: ADMX ingestion through a custom profile -----------------------------

test("the Intune profile ingests this ADMX and sets each policy by its CSP path", async () => {
  const profile = JSON.parse(read("windows/intune-custom-profile.json"));
  assert.equal(profile["@odata.type"], "#microsoft.graph.windows10CustomConfiguration");
  const [install, ...settings] = profile.omaSettings;
  const target = findAll(admx, "target")[0].attributes;
  const ingestion =
    /^\.\/Device\/Vendor\/MSFT\/Policy\/ConfigOperations\/ADMXInstall\/([^/]+)\/Policy\/([^/]+)$/.exec(
      install.omaUri,
    );
  assert.ok(ingestion, install.omaUri);
  assert.equal(install.value, read("windows/aiand.admx"), "the profile carries the shipped ADMX");

  const categoryParent = Object.fromEntries(
    findAll(child(admx, "categories"), "category").map((c) => [
      c.attributes.name,
      child(c, "parentCategory")?.attributes.ref,
    ]),
  );
  const states = {};
  for (const setting of settings) {
    const name = setting.omaUri.slice(setting.omaUri.lastIndexOf("/") + 1);
    const policy = admxPolicies.find((p) => p.attributes.name === name);
    assert.ok(policy, `${setting.omaUri} names no ADMX policy`);
    const path = [];
    for (let c = child(policy, "parentCategory").attributes.ref; c; c = categoryParent[c])
      path.unshift(c);
    assert.equal(
      setting.omaUri,
      `./Device/Vendor/MSFT/Policy/Config/${ingestion[1]}~Policy~${path.join("~")}/${name}`,
    );
    assert.ok(target.prefix.length > 0);
    const data = parseXml(`<syncml>${setting.value}</syncml>`);
    const enabled = data.children[0].name === "enabled";
    const element = child(policy, "elements")?.children[0];
    if (element === undefined) {
      states[name] = { enabled };
      assert.equal(data.children.length, 1);
    } else {
      const item = child(data, "data");
      assert.equal(item.attributes.id, element.attributes.id);
      states[name] = {
        enabled,
        value:
          element.name === "multiText"
            ? item.attributes.value.split("\uF000")
            : item.attributes.value,
      };
    }
  }
  assert.deepEqual(Object.keys(states).sort(), READER_SETTINGS);
  const policy = await readThroughRegistry({
    [WINDOWS_MACHINE_POLICY_KEY]: groupPolicyWrites(states),
  });
  assert.deepEqual(policy.settings, EXAMPLES);
});

// --- macOS: configuration profile, preference file, Jamf schema --------------------

async function readThroughManagedPreferences(settings) {
  return readMacOSPolicy({
    userInfo: () => ({ username: "alice" }),
    fileSystem: {
      lstat: (path) => {
        if (path !== MACOS_POLICY_PATH) {
          throw Object.assign(new Error("not found"), { code: "ENOENT" });
        }
        return { isFile: () => true, uid: 0 };
      },
    },
    run: async (_command, args) => {
      assert.equal(args.at(-1), MACOS_POLICY_PATH);
      return { code: 0, stdout: JSON.stringify(settings) };
    },
  });
}

test("the configuration profile delivers every setting to the domain the macOS reader reads", async () => {
  const profile = plistValue(parseXml(read(`macos/${DOMAIN}.mobileconfig`)));
  assert.equal(profile.PayloadType, "Configuration");
  assert.equal(
    profile.PayloadScope,
    "System",
    "machine scope lands in /Library/Managed Preferences",
  );
  assert.equal(profile.PayloadContent.length, 1);
  const [payload] = profile.PayloadContent;
  assert.equal(payload.PayloadType, DOMAIN);
  const uuids = [profile.PayloadUUID, payload.PayloadUUID];
  for (const uuid of uuids)
    assert.match(uuid, /^[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/);
  assert.notEqual(uuids[0], uuids[1]);

  // macOS writes the payload's keys, less the Payload* ones, to the managed preferences.
  const delivered = Object.fromEntries(
    Object.entries(payload).filter(([key]) => !key.startsWith("Payload")),
  );
  const policy = await readThroughManagedPreferences(delivered);
  assert.deepEqual(policy.settings, EXAMPLES);
  assert.deepEqual(Object.keys(policy.sources).sort(), READER_SETTINGS);
  for (const source of Object.values(policy.sources)) assert.equal(source, MACOS_POLICY_PATH);
});

test("the preference file holds the same settings", async () => {
  const preferences = plistValue(parseXml(read(`macos/${DOMAIN}.plist`)));
  const policy = await readThroughManagedPreferences(preferences);
  assert.deepEqual(policy.settings, EXAMPLES);
});

test("plutil accepts the profile and the preference file", {
  skip: process.platform !== "darwin",
}, () => {
  for (const file of [`macos/${DOMAIN}.mobileconfig`, `macos/${DOMAIN}.plist`]) {
    const result = spawnSync("/usr/bin/plutil", ["-lint", join(POLICY_TEMPLATE_DIR, file)], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
});

const JSON_TYPES = { text: "string", list: "array", boolean: "boolean" };

test("the Jamf Pro schema describes every setting for the reader's domain", () => {
  const schema = JSON.parse(read(`macos/${DOMAIN}.jamf.json`));
  assert.equal(schema.__preferencedomain, DOMAIN);
  assert.deepEqual(Object.keys(schema.properties).sort(), READER_SETTINGS);
  for (const [name, kind] of Object.entries(MANAGED_POLICY_SETTINGS)) {
    assert.equal(schema.properties[name].type, JSON_TYPES[kind], name);
    if (kind === "list") assert.equal(schema.properties[name].items.type, "string");
    assert.ok(schema.properties[name].title && schema.properties[name].description, name);
  }
});

// --- Linux: policy.json and its schema ---------------------------------------------

test("the Linux sample is accepted by the Linux reader, and its schema matches", () => {
  const contents = read("linux/policy.json");
  const policy = readLinuxPolicy({
    fileSystem: { lstat: () => ({ isFile: () => true, uid: 0 }), readFile: () => contents },
  });
  assert.deepEqual(policy.settings, EXAMPLES);
  for (const source of Object.values(policy.sources)) assert.equal(source, LINUX_POLICY_PATH);

  const schema = JSON.parse(read("linux/policy.schema.json"));
  assert.equal(schema.additionalProperties, false, "the reader refuses unknown settings");
  assert.deepEqual(Object.keys(schema.properties).sort(), READER_SETTINGS);
  const pattern = (property) => new RegExp(property.pattern ?? property.items.pattern);
  for (const [name, kind] of Object.entries(MANAGED_POLICY_SETTINGS)) {
    assert.equal(schema.properties[name].type, JSON_TYPES[kind], name);
    if (kind === "boolean") continue;
    // The schema's string rule must refuse what the reader refuses.
    for (const bad of ["", " padded", "padded ", " "])
      assert.doesNotMatch(bad, pattern(schema.properties[name]));
    assert.match("https://api.example", pattern(schema.properties[name]));
  }
});

// --- The guides name every setting --------------------------------------------------

test("the deployment guides (EN and JA) document every setting", () => {
  for (const guide of ["it-admin-deploy.md", "it-admin-deploy.ja.md"]) {
    const text = readFileSync(new URL(`../docs/${guide}`, import.meta.url), "utf8");
    for (const name of READER_SETTINGS) {
      assert.ok(text.includes(`\`${name}\``), `docs/${guide} does not document ${name}`);
    }
  }
});
