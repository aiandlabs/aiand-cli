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
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// The version becomes part of two file names, and publish.yml copies and
// attaches whatever those names point at, so only a plain x.y.z[-pre] is taken.
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;

/** The two documents a release carries, by file name. */
export function sbomNames(version) {
  if (typeof version !== "string" || !VERSION.test(version)) {
    throw new Error(`package.json version ${JSON.stringify(version)} is not x.y.z`);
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
    throw new Error(`the root component is ${root["bom-ref"]}, expected ${ref}`);
  }
  if (root.version !== pkg.version) {
    throw new Error(`the root component's version is ${root.version}, expected ${pkg.version}`);
  }
  if (root.purl !== purl)
    throw new Error(`the root component's purl is ${root.purl}, expected ${purl}`);
  root.name = pkg.name;
  const components = Array.isArray(doc.components) ? doc.components : [];
  if (runtime && components.length > 0) {
    const names = components.map((c) => c?.["bom-ref"] ?? c?.name).join(", ");
    throw new Error(
      `the runtime bill of materials lists ${components.length} components (${names}); the CLI ships none`,
    );
  }
  if (!runtime && components.length === 0) {
    throw new Error("the toolchain bill of materials lists no components");
  }
  for (const c of components) {
    if (typeof c?.purl !== "string" || !c.purl.startsWith("pkg:npm/")) {
      throw new Error(`component ${c?.["bom-ref"] ?? "?"} has no npm purl`);
    }
    if (!Array.isArray(c.hashes) || c.hashes.length === 0) {
      throw new Error(`component ${c["bom-ref"]} has no hash`);
    }
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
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
  const npm = process.env.npm_execpath
    ? { cmd: process.execPath, args: [process.env.npm_execpath, ...args] }
    : { cmd: process.platform === "win32" ? "npm.cmd" : "npm", args };
  const r = spawnSync(npm.cmd, npm.args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === "win32" && !process.env.npm_execpath,
  });
  if (r.status !== 0) {
    throw new Error(
      `npm ${args.join(" ")} exited ${r.status ?? r.signal}: ${(r.stderr ?? "").trim()}`,
    );
  }
  return r.stdout;
}

/** Write both documents for the package in `cwd` into `outDir`; return their names. */
export function writeSboms(cwd, outDir, run = npmSbom) {
  const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  const names = sbomNames(pkg.version);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, names.runtime), finishSbom(run(cwd, true), pkg, { runtime: true }));
  writeFileSync(
    join(outDir, names.toolchain),
    finishSbom(run(cwd, false), pkg, { runtime: false }),
  );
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
    console.error(`sbom: ${err.message}`);
    process.exit(1);
  }
}
