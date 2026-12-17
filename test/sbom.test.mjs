// scripts/sbom.mjs, which publish.yml runs to attach the release's bills of
// materials. The npm call is stubbed with fixed documents, except for the one
// test that runs the real `npm sbom` against this checkout's lockfile.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { finishSbom, npmCli, sbomNames, shown, writeSboms } from "../scripts/sbom.mjs";

// Real path: on macOS tmpdir() is under /var, itself a link, and writeSboms
// refuses any link along its output path.
const TMP = realpathSync(tmpdir());

const PKG = { name: "@aiand/cli", version: "1.2.3" };

function doc({ name = "checkout-dir", components = [], ...root } = {}) {
  return JSON.stringify({
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    metadata: {
      component: {
        "bom-ref": "@aiand/cli@1.2.3",
        name,
        version: "1.2.3",
        purl: "pkg:npm/%40aiand/cli@1.2.3",
        ...root,
      },
    },
    components,
  });
}

const TOOL = {
  "bom-ref": "typescript@7.0.2",
  name: "typescript",
  version: "7.0.2",
  purl: "pkg:npm/typescript@7.0.2",
  hashes: [{ alg: "SHA-512", content: "ab".repeat(64) }],
};

test("the root component is named after the package, not the checkout directory", () => {
  const out = JSON.parse(finishSbom(doc(), PKG, { runtime: true }));
  assert.equal(out.metadata.component.name, "@aiand/cli");
  assert.equal(out.metadata.component["bom-ref"], "@aiand/cli@1.2.3");
});

test("a runtime document that lists any component stops the release", () => {
  assert.throws(
    () => finishSbom(doc({ components: [TOOL] }), PKG, { runtime: true }),
    /runtime bill of materials lists 1 components \(typescript@7\.0\.2\)/,
  );
});

test("a toolchain document with no components is refused", () => {
  assert.throws(() => finishSbom(doc(), PKG, { runtime: false }), /lists no components/);
});

test("a component without a hash or an npm purl is refused", () => {
  assert.throws(
    () => finishSbom(doc({ components: [{ ...TOOL, hashes: [] }] }), PKG, { runtime: false }),
    /typescript@7\.0\.2 has no hash/,
  );
  assert.throws(
    () =>
      finishSbom(doc({ components: [{ ...TOOL, purl: "pkg:github/x/y@1" }] }), PKG, {
        runtime: false,
      }),
    /has no npm purl/,
  );
});

test("a document for another version or package is refused", () => {
  assert.throws(
    () => finishSbom(doc({ version: "1.2.4" }), PKG, { runtime: true }),
    /version is 1\.2\.4/,
  );
  assert.throws(
    () => finishSbom(doc({ "bom-ref": "other@1.2.3" }), PKG, { runtime: true }),
    /root component is other@1\.2\.3/,
  );
  assert.throws(
    () => finishSbom(doc({ purl: "pkg:npm/other@1.2.3" }), PKG, { runtime: true }),
    /purl is pkg:npm\/other@1\.2\.3/,
  );
});

test("output that is not a CycloneDX document is refused", () => {
  assert.throws(() => finishSbom("npm ERR!", PKG, { runtime: true }), /did not print JSON/);
  assert.throws(
    () => finishSbom(JSON.stringify({ spdxVersion: "SPDX-2.3" }), PKG, { runtime: true }),
    /not print a CycloneDX document/,
  );
});

test("writeSboms writes both documents under the release names", () => {
  const dir = mkdtempSync(join(TMP, "aiand-sbom-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify(PKG));
    const calls = [];
    const names = writeSboms(dir, join(dir, "out"), (_cwd, omitDev) => {
      calls.push(omitDev);
      return doc({ components: omitDev ? [] : [TOOL] });
    });
    assert.deepEqual(names, [sbomNames("1.2.3").runtime, sbomNames("1.2.3").toolchain]);
    assert.deepEqual(calls, [true, false]);
    const toolchain = JSON.parse(readFileSync(join(dir, "out", names[1]), "utf8"));
    assert.equal(toolchain.components.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the real npm sbom of this checkout passes: no runtime components, a hashed toolchain", () => {
  const dir = mkdtempSync(join(TMP, "aiand-sbom-real-"));
  try {
    const root = join(import.meta.dirname, "..");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const names = writeSboms(root, dir);
    const runtime = JSON.parse(readFileSync(join(dir, names[0]), "utf8"));
    assert.equal(runtime.metadata.component.name, pkg.name);
    assert.deepEqual(runtime.components ?? [], []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a version that is not x.y.z never becomes a file name", () => {
  for (const version of ["1.2.3/../../evil", "../1.2.3", "1.2.3\\..\\x", "1.2", "", 7]) {
    assert.throws(() => sbomNames(version), /is not x\.y\.z/, String(version));
  }
  assert.equal(sbomNames("1.2.3-rc.1").runtime, "aiand-cli-1.2.3-rc.1.sbom.cdx.json");
});

test("writeSboms writes nothing when package.json's version is not x.y.z", () => {
  const dir = mkdtempSync(join(TMP, "aiand-sbom-version-"));
  try {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ ...PKG, version: "1.2.3/../../evil" }),
    );
    assert.throws(() => writeSboms(dir, join(dir, "out"), () => doc()), /is not x\.y\.z/);
    assert.deepEqual(readdirSync(dir), ["package.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("npm is found beside this Node or from npm_execpath, never by name on PATH", () => {
  const node = join("/opt", "node", "bin", "node");
  const beside = join("/opt", "node", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  const all = () => true;
  assert.equal(
    npmCli({}, node, (p) => p === beside),
    beside,
  );
  assert.equal(npmCli({ npm_execpath: "/x/npm-cli.js" }, node, all), "/x/npm-cli.js");
  // A relative npm_execpath, or one that is not npm's entry script, is passed over.
  assert.equal(
    npmCli({ npm_execpath: "npm-cli.js" }, node, (p) => p !== "npm-cli.js"),
    join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js"),
  );
  assert.equal(
    npmCli({ npm_execpath: "/x/npm" }, node, (p) => p === beside),
    beside,
  );
  assert.throws(() => npmCli({ PATH: "." }, node, () => false), /no npm-cli\.js beside/);
});

test("writeSboms refuses an output directory that is a symlink", {
  skip:
    process.platform === "win32" && "creating a symlink needs Developer Mode or admin on Windows",
}, () => {
  const dir = mkdtempSync(join(TMP, "aiand-sbom-link-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify(PKG));
    mkdirSync(join(dir, "target"));
    symlinkSync(join(dir, "target"), join(dir, "link"));
    assert.throws(() => writeSboms(dir, join(dir, "link"), () => doc()), /is a symlink/);
    assert.deepEqual(readdirSync(join(dir, "target")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeSboms never overwrites a file already in the output directory", () => {
  const dir = mkdtempSync(join(TMP, "aiand-sbom-exists-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify(PKG));
    mkdirSync(join(dir, "out"));
    writeFileSync(join(dir, "out", sbomNames("1.2.3").runtime), "planted");
    assert.throws(
      () =>
        writeSboms(dir, join(dir, "out"), (_c, omitDev) =>
          doc({ components: omitDev ? [] : [TOOL] }),
        ),
      /EEXIST/,
    );
    assert.equal(readFileSync(join(dir, "out", sbomNames("1.2.3").runtime), "utf8"), "planted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("values from the document are quoted as printable ASCII only", () => {
  const hostile = [
    "evil\u001b]0;x\u0007@1",
    "evil\u009b2J@1",
    "evil\u202e@1",
    "evil\u007f\u2028@1",
  ];
  for (const ref of hostile) {
    const component = { ...TOOL, "bom-ref": ref };
    for (const [components, runtime] of [
      [[component], true],
      [[{ ...component, purl: "pkg:github/x/y@1" }], false],
      [[{ ...component, hashes: [] }], false],
    ]) {
      assert.throws(
        () => finishSbom(doc({ components }), PKG, { runtime }),
        (err) => /^[\x20-\x7e…]*$/u.test(err.message),
      );
    }
    assert.throws(
      () => finishSbom(doc({ "bom-ref": ref }), PKG, { runtime: true }),
      (err) => /^[\x20-\x7e…]*$/u.test(err.message),
    );
  }
  assert.throws(
    () => sbomNames("1.2.3\u001b[2J"),
    (err) => !err.message.includes("\u001b"),
  );
  assert.equal(shown("a\u001bb"), "a\\u{1b}b");
  assert.equal(shown("x".repeat(200)).length, 121);
});

test("writeSboms refuses an output path with a symlink in a parent", {
  skip:
    process.platform === "win32" && "creating a symlink needs Developer Mode or admin on Windows",
}, () => {
  const dir = mkdtempSync(join(TMP, "aiand-sbom-parent-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify(PKG));
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "link"));
    assert.throws(() => writeSboms(dir, join(dir, "link", "b", "c"), () => doc()), /is a symlink/);
    assert.deepEqual(readdirSync(join(dir, "real")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the written documents are printable ASCII, and parse back to the same values", () => {
  const strange = {
    ...TOOL,
    "bom-ref": "evil\u202e@1",
    purl: "pkg:npm/evil\u202e\u009b\u2028@1",
    name: "名前😀",
  };
  const out = finishSbom(doc({ components: [strange] }), PKG, { runtime: false });
  assert.match(out, /^[\x09\x0a\x20-\x7e]*$/);
  const back = JSON.parse(out).components[0];
  assert.equal(back.purl, strange.purl);
  assert.equal(back.name, strange.name);
});

test("quoted values never carry a workflow-command marker", () => {
  for (const payload of [
    "::error::x",
    "::add-mask::y",
    "::stop-commands::t",
    "##[group]z",
    "a:::b",
  ]) {
    const out = shown(payload);
    assert.ok(!out.includes("::") && !out.includes("##["), out);
  }
  assert.throws(
    () => finishSbom(doc({ "bom-ref": "::error::spoofed" }), PKG, { runtime: true }),
    (err) => !err.message.includes("::"),
  );
});

test("components that are present but not a list are refused", () => {
  for (const components of [{ 0: TOOL, length: 1 }, "x", 1, null]) {
    const raw = JSON.stringify({ ...JSON.parse(doc()), components });
    assert.throws(() => finishSbom(raw, PKG, { runtime: true }), /components are not a list/);
  }
  const absent = JSON.parse(doc());
  delete absent.components;
  assert.doesNotThrow(() => finishSbom(JSON.stringify(absent), PKG, { runtime: true }));
});

test("key-shaped text in a quoted value is redacted", () => {
  const key = `sk-${"A1b2".repeat(8)}`;
  const token = "ab12".repeat(16);
  for (const value of [
    key,
    `pkg:npm/evil@${key}`,
    token,
    `x ${token} y`,
    `prefix${token}suffix`,
    `prefix${key}suffix`,
  ]) {
    const out = shown(value);
    assert.ok(!out.includes(key) && !out.includes(token), out);
  }
  assert.throws(
    () => finishSbom(doc({ purl: `pkg:npm/evil@${key}` }), PKG, { runtime: true }),
    (err) => !err.message.includes(key),
  );
});
