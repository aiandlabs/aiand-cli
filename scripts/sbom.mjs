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
 * publish.yml runs this in the credential-free build job and hands the files
 * on as an artifact.
 *
 * The runtime document must list no components. The CLI ships with zero
 * runtime dependencies (check:dist enforces it), and a release whose bill of
 * materials says otherwise stops here rather than shipping a document that
 * disagrees with the package.
 */
import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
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
  // Coerce defensively: JSON values like Object.create(null) or objects with
  // a non-callable toString or throwing Symbol.toStringTag throw under String(value).
  let raw;
  try {
    raw = typeof value === "string" ? value : String(value);
  } catch {
    try {
      raw = Object.prototype.toString.call(value);
    } catch {
      raw = "[unprintable]";
    }
  }
  // Cap raw input before regex redaction so huge npm stderr cannot stall the process,
  // while keeping far more than 120 chars so no secret near the visible prefix is split.
  const clipped = raw.length > 4096;
  const bounded = clipped ? raw.slice(0, 4096) : raw;
  // "::" and "##[" as release.mjs's releaseErrorValue writes them, so no
  // quoted value reads as a GitHub Actions workflow command in the log.
  // Key-shaped text is redacted first, wherever it sits (no word boundary
  // needed): a quoted value must never carry a key or credential into the log.
  const text = bounded
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g, "[redacted]")
    .replace(/\/\/[^\s/]+@/g, "//[redacted]@")
    .replace(/(['"])Bearer\s[^'"\r\n]+\1/gi, "$1Bearer [redacted]$1")
    .replace(/Bearer\s+(?!\[redacted\])[^\s"'\\,;}\]]+/gi, "Bearer [redacted]")
    .replace(/Basic\s+(?!\[redacted\])[A-Za-z0-9+/=_-]+/gi, "Basic [redacted]")
    .replace(/(Authorization\s*:\s*(?:token|apikey|api-key)\s+)[^\s"'\\,;}\]]+/gi, "$1[redacted]")
    .replace(/sk-[A-Za-z0-9_-]+/gi, "sk-[redacted]")
    .replace(
      /(?:gh[pousr]_[A-Za-z0-9_-]{16,}|github_pat_[A-Za-z0-9_]{16,}|npm_[A-Za-z0-9_-]{16,}|glpat-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,})/g,
      "[redacted]",
    )
    .replace(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(
      /((?:["']?(?:_authToken|authToken|_auth|password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|token)["']?)\s*[=:]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'&,;}\]]+)/gi,
      "$1[redacted]",
    )
    .replace(/[0-9a-fA-F]{64,}/g, "[redacted]")
    .replace(/[^\x20-\x7e]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`)
    .replaceAll("::", "\\u003a\\u003a")
    .replaceAll("##[", "\\u0023\\u0023\\u005b");
  return text.length > 120 || clipped ? `${text.slice(0, 120)}…` : text;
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
    if (
      !Array.isArray(c.hashes) ||
      c.hashes.length === 0 ||
      !c.hashes.every(
        (h) =>
          typeof h?.alg === "string" &&
          h.alg.length > 0 &&
          typeof h?.content === "string" &&
          h.content.length > 0,
      )
    ) {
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
  throw new Error(`no npm-cli.js beside ${shown(execPath)}`);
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

function samePath(a, b) {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function assertRealDirectory(full, expectedStat = null) {
  refuseLinks(full);
  const info = lstatSync(full);
  if (!info.isDirectory()) throw new Error(`${shown(full)} is not a directory`);
  if (!samePath(realpathSync(full), full)) {
    throw new Error(
      `${shown(full)} resolves through a link; write the documents under a path with no links`,
    );
  }
  if (expectedStat && (info.dev !== expectedStat.dev || info.ino !== expectedStat.ino)) {
    throw new Error(`${shown(full)} changed while writing the documents`);
  }
  return info;
}

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

function readRegularPackageJson(pkgPath) {
  const linfo = lstatSync(pkgPath);
  if (!linfo.isFile()) {
    throw new Error("package.json is not a regular file");
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(pkgPath, flags);
  let raw;
  try {
    const finfo = fstatSync(fd);
    if (!finfo.isFile() || finfo.dev !== linfo.dev || finfo.ino !== linfo.ino) {
      throw new Error("package.json is not a regular file");
    }
    if (finfo.size > MAX_PACKAGE_JSON_BYTES) {
      throw new Error("package.json is too large");
    }
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("package.json is not valid JSON");
  }
}

function writeFileExclusive(filePath, contents) {
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags, 0o644);
  try {
    writeFileSync(fd, contents);
  } finally {
    closeSync(fd);
  }
}

/** Write both documents for the package in `cwd` into `outDir`; return their names. */
export function writeSboms(cwd, outDir, run = npmSbom) {
  const pkg = readRegularPackageJson(join(cwd, "package.json"));
  if (!pkg || typeof pkg !== "object" || typeof pkg.name !== "string" || pkg.name.length === 0) {
    throw new Error("package.json names no package");
  }
  const names = sbomNames(pkg.version);
  // publish.yml copies whatever lands here onto the release, so the
  // directory must be a real one (not a link to somewhere else) and each file
  // is created fresh (O_EXCL + O_NOFOLLOW fails on anything already there,
  // links included).
  const full = resolve(outDir);
  refuseLinks(full);
  const existing = lstatSync(full, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) throw new Error(`${shown(full)} is not a directory`);
  if (!existing) mkdirSync(full, { recursive: true });
  const dirStat = assertRealDirectory(full);
  const runtime = finishSbom(run(cwd, true), pkg, { runtime: true });
  const toolchain = finishSbom(run(cwd, false), pkg, { runtime: false });
  // Re-check after running npm sbom so a directory swapped for a link or a
  // different directory while it ran is still refused.
  assertRealDirectory(full, dirStat);
  const runtimePath = join(full, names.runtime);
  const toolchainPath = join(full, names.toolchain);
  let runtimeWritten = false;
  try {
    writeFileExclusive(runtimePath, runtime);
    runtimeWritten = true;
    assertRealDirectory(full, dirStat);
    writeFileExclusive(toolchainPath, toolchain);
    assertRealDirectory(full, dirStat);
  } catch (err) {
    if (runtimeWritten) {
      try {
        assertRealDirectory(full, dirStat);
        unlinkSync(runtimePath);
      } catch {
        // Best-effort cleanup of the partial pair.
      }
    }
    throw err;
  }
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
