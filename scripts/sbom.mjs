#!/usr/bin/env node
/**
 * Write the release's CycloneDX bills of materials:
 *
 *   node scripts/sbom.mjs <out-dir>
 *
 * writes `aiand-cli-<version>.sbom.cdx.json` (what a user installs) and
 * `aiand-cli-<version>.toolchain.sbom.cdx.json` (the build and lint
 * toolchain), and prints their names. Both come from `npm sbom
 * --package-lock-only`, so no package code runs and nothing is installed:
 * publish.yml runs this in the job that holds the publish credential.
 *
 * The runtime document must list no components. The CLI ships with zero
 * runtime dependencies (check:dist enforces it), and a release whose bill of
 * materials says otherwise stops here rather than shipping a document that
 * disagrees with the package.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// The version becomes part of two file names, and publish.yml copies and
// attaches whatever those names point at, so only a plain x.y.z[-pre] is taken.
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;

/**
 * A value from package.json, the lockfile or npm, fit to quote in a message
 * that reaches a terminal or the Actions log: printable ASCII only (anything
 * else as \u{…}), no workflow-command markers or key-shaped text, at most
 * 120 characters.
 */
export function shown(value) {
  // "::" and "##[" as release.mjs's releaseErrorValue writes them, so no
  // quoted value reads as a GitHub Actions workflow command in the log.
  // Key-shaped text is redacted first, wherever it sits (no word boundary
  // needed): a quoted value must never carry a key into the log.
  const text = String(value)
    .replace(/sk-[A-Za-z0-9_-]+/g, "sk-[redacted]")
    .replace(/[0-9a-fA-F]{64,}/g, "[redacted]")
    .replace(/[^\x20-\x7e]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`)
    .replaceAll("::", "\\u003a\\u003a")
    .replaceAll("##[", "\\u0023\\u0023\\u005b");
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

/** The two documents a release carries, by file name. */
export function sbomNames(version) {
  if (typeof version !== "string" || !VERSION.test(version)) {
    throw new Error(`package.json version "${shown(version)}" is not x.y.z`);
  }
  return {
    runtime: `aiand-cli-${version}.sbom.cdx.json`,
    toolchain: `aiand-cli-${version}.toolchain.sbom.cdx.json`,
  };
}

/**
 * Check one `npm sbom` document against package.json and return it with the
 * root component named after the package. With `--package-lock-only`, npm
 * names the root after the checkout's directory; its bom-ref and purl are
 * already right, and are checked here rather than rewritten.
 */
export function finishSbom(raw, pkg, { runtime }) {
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    throw new Error("npm sbom did not print JSON");
  }
  if (doc?.bomFormat !== "CycloneDX" || typeof doc.specVersion !== "string") {
    throw new Error("npm sbom did not print a CycloneDX document");
  }
  const root = doc.metadata?.component;
  if (!root || typeof root !== "object") throw new Error("the document names no root component");
  const ref = `${pkg.name}@${pkg.version}`;
  // purl spec: a scope's leading "@" is percent-encoded, the "/" after it is not.
  const purlName = pkg.name.startsWith("@") ? `%40${pkg.name.slice(1)}` : pkg.name;
  const purl = `pkg:npm/${purlName}@${pkg.version}`;
  if (root["bom-ref"] !== ref) {
    throw new Error(`the root component is ${shown(root["bom-ref"])}, expected ${shown(ref)}`);
  }
  if (root.version !== pkg.version) {
    throw new Error(
      `the root component's version is ${shown(root.version)}, expected ${shown(pkg.version)}`,
    );
  }
  if (root.purl !== purl)
    throw new Error(`the root component's purl is ${shown(root.purl)}, expected ${shown(purl)}`);
  root.name = pkg.name;
  // Absent means none; anything else that is not an array is refused, so a
  // components object can never pass for an empty list.
  if (doc.components !== undefined && !Array.isArray(doc.components)) {
    throw new Error("the document's components are not a list");
  }
  const components = doc.components ?? [];
  if (runtime && components.length > 0) {
    const names = shown(components.map((c) => c?.["bom-ref"] ?? c?.name).join(", "));
    throw new Error(
      `the runtime bill of materials lists ${components.length} components (${names}); the CLI ships none`,
    );
  }
  if (!runtime && components.length === 0) {
    throw new Error("the toolchain bill of materials lists no components");
  }
  for (const c of components) {
    if (typeof c?.purl !== "string" || !c.purl.startsWith("pkg:npm/")) {
      throw new Error(`component ${shown(c?.["bom-ref"] ?? "?")} has no npm purl`);
    }
    if (!Array.isArray(c.hashes) || c.hashes.length === 0) {
      throw new Error(`component ${shown(c["bom-ref"])} has no hash`);
    }
  }
  // The documents are release assets people read in a terminal, and their
  // strings come from the lockfile. Escaping everything past printable ASCII
  // as \uXXXX keeps the JSON identical to any parser while no bidi override,
  // C1 control or line separator reaches a terminal raw (JSON.stringify
  // escapes only C0).
  return `${JSON.stringify(doc, null, 2).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )}\n`;
}

/** npm's own entry script: npm_execpath under `npm run`, else the copy beside this Node. */
export function npmCli(env = process.env, execPath = process.execPath, exists = existsSync) {
  const candidates = [
    env.npm_execpath,
    join(dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const path of candidates) {
    if (path && isAbsolute(path) && basename(path) === "npm-cli.js" && exists(path)) return path;
  }
  throw new Error(`no npm-cli.js beside ${execPath}`);
}

function npmSbom(cwd, omitDev) {
  const args = [
    "sbom",
    "--package-lock-only",
    "--sbom-format",
    "cyclonedx",
    "--sbom-type",
    "application",
  ];
  if (omitDev) args.push("--omit", "dev");
  // The npm that ships with (or was installed over) this Node, run by this
  // Node: never a bare `npm` from PATH or a shell, which on Windows also
  // searches the current directory (the checkout, in publish.yml).
  const r = spawnSync(process.execPath, [npmCli(), ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) {
    throw new Error(
      `npm ${args.join(" ")} exited ${r.status ?? r.signal}: ${shown((r.stderr ?? "").trim())}`,
    );
  }
  return r.stdout;
}

/**
 * Refuse a path with a symlink (or junction) anywhere along it, the rule
 * prebuiltReleaseManifest holds the release staging directory to. A link in
 * a parent moves the files as surely as one at the end.
 */
function refuseLinks(path) {
  const full = resolve(path);
  let at = full;
  const chain = [];
  while (dirname(at) !== at) {
    chain.unshift(at);
    at = dirname(at);
  }
  for (const part of chain) {
    const stat = lstatSync(part, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      throw new Error(
        `${shown(part)} is a symlink; write the documents under a path with no links`,
      );
    }
  }
}

/** Write both documents for the package in `cwd` into `outDir`; return their names. */
export function writeSboms(cwd, outDir, run = npmSbom) {
  const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  const names = sbomNames(pkg.version);
  // publish.yml copies whatever lands here onto the release, so the
  // directory must be a real one (not a link to somewhere else) and each file
  // is created fresh ("wx" fails on anything already there, links included).
  refuseLinks(outDir);
  mkdirSync(outDir, { recursive: true });
  if (!lstatSync(outDir).isDirectory()) throw new Error(`${outDir} is not a directory`);
  const runtime = finishSbom(run(cwd, true), pkg, { runtime: true });
  const toolchain = finishSbom(run(cwd, false), pkg, { runtime: false });
  writeFileSync(join(outDir, names.runtime), runtime, { flag: "wx" });
  writeFileSync(join(outDir, names.toolchain), toolchain, { flag: "wx" });
  return [names.runtime, names.toolchain];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outDir = process.argv[2];
  if (!outDir) {
    console.error("usage: node scripts/sbom.mjs <out-dir>");
    process.exit(2);
  }
  try {
    for (const name of writeSboms(process.cwd(), resolve(outDir))) console.log(name);
  } catch (err) {
    console.error(`sbom: ${shown(err.message)}`);
    process.exit(1);
  }
}
