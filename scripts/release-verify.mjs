import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const ALLOWED_PACKAGE_FILES = new Set([
  "dist",
  "install.sh",
  "install.ps1",
  "README.md",
  "README.ja.md",
  "CHANGELOG.md",
  "LICENSE",
]);
const FORBIDDEN_LIFECYCLE_HOOKS = ["preinstall", "install", "postinstall", "prepare"];
const NPM_REGISTRY_PREFIX = "https://registry.npmjs.org/";
const USAGE =
  "usage: node scripts/release-verify.mjs <manifest|lockfile> | node scripts/release-verify.mjs all <tarball> | node scripts/release-verify.mjs rebuild [--here] <tarball>";

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32" && command === "npm",
  });
  const label = args.length > 0 ? `${command} ${args[0]}` : command;
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  if (result.status !== 0) {
    const status = result.status === null ? `signal ${result.signal}` : `status ${result.status}`;
    throw new Error(`${label} exited with ${status}`);
  }
  return result.stdout;
}

function packCheckout(sourceDirectory, packDirectory) {
  run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], sourceDirectory);
  mkdirSync(packDirectory, { recursive: true });
  run("npm", ["pack", "--pack-destination", packDirectory], sourceDirectory);
  const tarballs = readdirSync(packDirectory, { withFileTypes: true }).filter(
    (entry) => entry.isFile() && entry.name.endsWith(".tgz"),
  );
  if (tarballs.length !== 1) {
    throw new Error(`npm pack produced ${tarballs.length} tarballs instead of one`);
  }
  return join(packDirectory, tarballs[0].name);
}

function tarString(header, start, end) {
  const nul = header.indexOf(0, start);
  return header.toString("utf8", start, nul === -1 || nul >= end ? end : nul);
}

function tarNumber(header, start, end, field) {
  if ((header[start] & 0x80) !== 0) {
    if ((header[start] & 0x40) !== 0) throw new Error(`negative ${field} is not supported`);
    let value = header[start] & 0x7f;
    for (let index = start + 1; index < end; index += 1) value = value * 256 + header[index];
    if (!Number.isSafeInteger(value)) throw new Error(`${field} is too large`);
    return value;
  }

  const text = tarString(header, start, end).trim();
  if (text.length === 0) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error(`invalid ${field}`);
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value)) throw new Error(`${field} is too large`);
  return value;
}

function verifyTarChecksum(header) {
  const expected = tarNumber(header, 148, 156, "checksum");
  let unsigned = 0;
  let signed = 0;
  for (let index = 0; index < 512; index += 1) {
    const checksumField = index >= 148 && index < 156;
    unsigned += checksumField ? 0x20 : header[index];
    signed += checksumField ? 0x20 : header.readInt8(index);
  }
  if (expected !== unsigned && expected !== signed) throw new Error("invalid header checksum");
}

function paxRecords(bytes) {
  const records = new Map();
  for (let offset = 0; offset < bytes.length; ) {
    const space = bytes.indexOf(0x20, offset);
    if (space === -1) throw new Error("invalid PAX record length");
    const lengthText = bytes.toString("ascii", offset, space);
    if (!/^[1-9][0-9]*$/.test(lengthText)) throw new Error("invalid PAX record length");
    const length = Number(lengthText);
    const end = offset + length;
    if (!Number.isSafeInteger(end) || end > bytes.length || bytes[end - 1] !== 0x0a) {
      throw new Error("truncated PAX record");
    }
    const record = bytes.toString("utf8", space + 1, end - 1);
    const equals = record.indexOf("=");
    if (equals <= 0) throw new Error("invalid PAX record");
    records.set(record.slice(0, equals), record.slice(equals + 1));
    offset = end;
  }
  return records;
}

function mergePax(base, changes) {
  const merged = new Map(base);
  for (const [key, value] of changes) {
    if (value.length === 0) merged.delete(key);
    else merged.set(key, value);
  }
  return merged;
}

function paxSize(value) {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error("invalid PAX size");
  const size = Number(value);
  if (!Number.isSafeInteger(size)) throw new Error("PAX size is too large");
  return size;
}

function longTarString(bytes) {
  const nul = bytes.indexOf(0);
  return bytes.toString("utf8", 0, nul === -1 ? bytes.length : nul).replace(/\n$/, "");
}

function tarballEntries(filename) {
  try {
    const archive = gunzipSync(readFileSync(filename));
    const entries = new Map();
    let globalPax = new Map();
    let localPax = new Map();
    let gnuPath;
    let gnuLink;
    let offset = 0;
    let ended = false;

    while (offset < archive.length) {
      if (offset + 512 > archive.length) throw new Error("truncated tar header");
      const header = archive.subarray(offset, offset + 512);
      offset += 512;
      if (header.every((byte) => byte === 0)) {
        ended = true;
        break;
      }
      verifyTarChecksum(header);

      const flag = header[156];
      const type = flag === 0 ? "0" : String.fromCharCode(flag);
      const metadataHeader = ["x", "g", "L", "K"].includes(type);
      const pax = metadataHeader ? new Map() : mergePax(globalPax, localPax);
      let size = tarNumber(header, 124, 136, "entry size");
      if (!metadataHeader && pax.has("size")) size = paxSize(pax.get("size"));
      const paddedSize = Math.ceil(size / 512) * 512;
      if (offset + paddedSize > archive.length) throw new Error("truncated tar entry");
      const bytes = Buffer.from(archive.subarray(offset, offset + size));
      offset += paddedSize;

      if (type === "x") {
        localPax = mergePax(localPax, paxRecords(bytes));
        continue;
      }
      if (type === "g") {
        globalPax = mergePax(globalPax, paxRecords(bytes));
        continue;
      }
      if (type === "L") {
        gnuPath = longTarString(bytes);
        continue;
      }
      if (type === "K") {
        gnuLink = longTarString(bytes);
        continue;
      }

      const name = tarString(header, 0, 100);
      const prefix = tarString(header, 345, 500);
      const path = gnuPath ?? pax.get("path") ?? (prefix ? `${prefix}/${name}` : name);
      const linkTarget = gnuLink ?? pax.get("linkpath") ?? tarString(header, 157, 257);
      const mode = tarNumber(header, 100, 108, "entry mode");
      localPax = new Map();
      gnuPath = undefined;
      gnuLink = undefined;
      if (path.length === 0) throw new Error("empty tar entry path");
      entries.set(path, { type, mode, linkTarget, bytes });
    }

    if (!ended) throw new Error("missing tar end marker");
    if (archive.subarray(offset).some((byte) => byte !== 0)) {
      throw new Error("non-zero data after tar end marker");
    }
    return entries;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${filename}: malformed tarball: ${message}`);
  }
}

function firstTarballDifference(suppliedFile, rebuiltFile) {
  const supplied = tarballEntries(suppliedFile);
  const rebuilt = tarballEntries(rebuiltFile);
  const paths = [...new Set([...supplied.keys(), ...rebuilt.keys()])].sort();
  for (const path of paths) {
    const expected = supplied.get(path);
    const actual = rebuilt.get(path);
    if (
      expected === undefined ||
      actual === undefined ||
      expected.type !== actual.type ||
      expected.mode !== actual.mode ||
      expected.linkTarget !== actual.linkTarget ||
      !expected.bytes.equals(actual.bytes)
    ) {
      return path;
    }
  }
  return null;
}

function checkRebuild(tarball, { here = false } = {}) {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "release-verify-"));
  try {
    let sourceDirectory = process.cwd();
    if (!here) {
      const pkg = readJson("package.json");
      const repository = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
      if (typeof pkg.version !== "string" || pkg.version.length === 0) {
        throw new Error("package.json: version must be a non-empty string");
      }
      if (typeof repository !== "string" || repository.length === 0) {
        throw new Error("package.json: repository must name a Git URL");
      }
      sourceDirectory = join(temporaryDirectory, "checkout");
      run(
        "git",
        [
          "clone",
          "--depth",
          "1",
          "--branch",
          `v${pkg.version}`,
          repository.startsWith("git+") ? repository.slice(4) : repository,
          sourceDirectory,
        ],
        temporaryDirectory,
      );
    }

    const rebuilt = packCheckout(sourceDirectory, join(temporaryDirectory, "pack"));
    const difference = firstTarballDifference(tarball, rebuilt);
    if (difference !== null) throw new Error(`rebuild differs at ${difference}`);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function checkManifest(pkg) {
  const dependencies = Object.keys(pkg.dependencies ?? {});
  if (dependencies.length > 0) {
    throw new Error(`dependencies.${dependencies[0]}: runtime dependencies are not allowed`);
  }

  const scripts = pkg.scripts ?? {};
  for (const hook of FORBIDDEN_LIFECYCLE_HOOKS) {
    if (Object.hasOwn(scripts, hook)) {
      throw new Error(`scripts.${hook}: install-time lifecycle hooks are not allowed`);
    }
  }

  if (!Array.isArray(pkg.files)) {
    throw new Error("files: must be an array");
  }
  for (const entry of pkg.files) {
    if (!ALLOWED_PACKAGE_FILES.has(entry)) {
      throw new Error(`files: ${String(entry)} is not in the publish allowlist`);
    }
  }

  return undefined;
}

function checkLockfile(lock) {
  function visit(value, path) {
    if (value === null || typeof value !== "object") return;

    const location = path || "<root>";
    if (Object.hasOwn(value, "resolved")) {
      if (typeof value.resolved !== "string" || !value.resolved.startsWith(NPM_REGISTRY_PREFIX)) {
        throw new Error(`${location}.resolved: expected an ${NPM_REGISTRY_PREFIX} artifact URL`);
      }
      if (typeof value.integrity !== "string" || value.integrity.length === 0) {
        throw new Error(`${location}.integrity: expected a non-empty integrity string`);
      }
    }

    for (const [key, child] of Object.entries(value)) {
      visit(child, path ? `${path}/${key}` : key);
    }
  }

  visit(lock, "");
  return undefined;
}

function checkAll(tarball) {
  checkManifest(readJson("package.json"));
  checkLockfile(readJson("package-lock.json"));
  checkRebuild(tarball);
  return undefined;
}

function readJson(filename) {
  try {
    return JSON.parse(readFileSync(join(process.cwd(), filename), "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${filename}: ${message}`);
  }
}

try {
  const args = process.argv.slice(2);
  if (args[0] === "rebuild") {
    const here = args[1] === "--here";
    const argumentCount = here ? 3 : 2;
    if (args.length !== argumentCount) throw new Error(USAGE);
    checkRebuild(args[argumentCount - 1], { here });
  } else if (args[0] === "all") {
    if (args.length !== 2) throw new Error(USAGE);
    checkAll(args[1]);
  } else {
    if (args.length !== 1 || !["manifest", "lockfile"].includes(args[0])) {
      throw new Error(USAGE);
    }
    if (args[0] === "manifest") checkManifest(readJson("package.json"));
    else checkLockfile(readJson("package-lock.json"));
  }
} catch (error) {
  const raw = error instanceof Error ? error.message : String(error);
  const message = raw.replace(/[\r\n\u2028\u2029]+/g, " ").trim() || "unknown error";
  process.stderr.write(`release-verify: ${message}\n`);
  process.exitCode = 1;
}
