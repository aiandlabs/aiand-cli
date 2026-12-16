import { readFileSync } from "node:fs";
import { join } from "node:path";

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
const USAGE = "usage: node scripts/release-verify.mjs <manifest|lockfile>";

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
  if (args.length !== 1 || !["manifest", "lockfile"].includes(args[0])) {
    throw new Error(USAGE);
  }

  if (args[0] === "manifest") checkManifest(readJson("package.json"));
  else checkLockfile(readJson("package-lock.json"));
} catch (error) {
  const raw = error instanceof Error ? error.message : String(error);
  const message = raw.replace(/[\r\n\u2028\u2029]+/g, " ").trim() || "unknown error";
  process.stderr.write(`release-verify: ${message}\n`);
  process.exitCode = 1;
}
