#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { inject } from "postject";
import { nodeSupportsEnvProxy } from "../dist/cli/proxy.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const MACOS_ENTITLEMENTS = join(ROOT, "packaging", "macos", "entitlements.plist");

function isOutsidePath(rel) {
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function isAbsoluteExternalPath(value, root = ROOT) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed === "") return false;
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed);
  if (!isWinAbs && !isAbsolute(trimmed)) return false;
  if (!isWinAbs) {
    const resolvedRoot = resolve(root);
    const resolvedVal = resolve(trimmed);
    if (!isOutsidePath(relative(resolvedRoot, resolvedVal))) return false;
    if (existsSync(resolvedVal) && existsSync(resolvedRoot)) {
      if (!isOutsidePath(relative(realpathSync(resolvedRoot), realpathSync(resolvedVal)))) {
        return false;
      }
    }
  } else {
    const resolvedWinRoot = /^[A-Za-z]:[\\/]/.test(root) ? root : resolve(root);
    const normRoot = win32.normalize(resolvedWinRoot).toLowerCase().replace(/\\+$/, "");
    const normVal = win32.normalize(trimmed).toLowerCase().replace(/\\+$/, "");
    if (normVal === normRoot || normVal.startsWith(`${normRoot}\\`)) return false;
  }
  return true;
}

export function resolveMacOSEntitlements(env = process.env) {
  const raw = env.AIAND_MACOS_ENTITLEMENTS;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed !== "" && isAbsoluteExternalPath(trimmed)) {
      return trimmed;
    }
  }
  return MACOS_ENTITLEMENTS;
}
const SEA_SENTINEL = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
const NODE_BUILTINS = builtinModules.flatMap((name) =>
  name.startsWith("node:") ? [name] : [name, `node:${name}`],
);

/** The configuration consumed by Node's --experimental-sea-config. */
export function seaConfiguration(
  main,
  output,
  packageJson,
  { piGuard = join(ROOT, "dist", "agents", "pi", "guard.js"), platform = process.platform } = {},
) {
  // On Linux, --use-system-ca reads SSL_CERT_FILE and SSL_CERT_DIR; the CLI
  // merges the distribution CA bundle itself in cli/system-ca.ts instead.
  const execArgv =
    platform === "linux" ? ["--use-env-proxy"] : ["--use-env-proxy", "--use-system-ca"];
  return {
    main,
    output,
    assets: {
      "package.json": packageJson,
      "pi-guard.mjs": piGuard,
    },
    disableExperimentalSEAWarning: true,
    useCodeCache: false,
    useSnapshot: false,
    execArgv,
    execArgvExtension: "none",
  };
}

const MACOS_SIGNING_ENV = [
  ["identity", "AIAND_MACOS_SIGNING_IDENTITY"],
  ["notaryKeyPath", "AIAND_MACOS_NOTARY_KEY_PATH"],
  ["notaryKeyId", "AIAND_MACOS_NOTARY_KEY_ID"],
  ["notaryIssuer", "AIAND_MACOS_NOTARY_ISSUER"],
];

export function macOSSigningFromEnv(env) {
  const values = Object.fromEntries(MACOS_SIGNING_ENV.map(([field, name]) => [field, env[name]]));
  if (Object.values(values).every((value) => value === undefined)) return null;

  const invalid = MACOS_SIGNING_ENV.filter(
    ([field]) => typeof values[field] !== "string" || values[field].trim() === "",
  ).map(([, name]) => name);
  if (invalid.length > 0) {
    throw new Error(
      `Incomplete macOS signing configuration: missing or empty ${invalid.join(", ")}.`,
    );
  }
  if (env.AIAND_MACOS_ENTITLEMENTS !== undefined) {
    const entitlements = env.AIAND_MACOS_ENTITLEMENTS.trim();
    if (entitlements === "") {
      throw new Error("Incomplete macOS signing configuration: empty AIAND_MACOS_ENTITLEMENTS.");
    }
    if (isAbsoluteExternalPath(entitlements)) {
      return { ...values, entitlements };
    }
  }
  return values;
}

const WINDOWS_SIGNING_COMMON_ENV = [["timestampUrl", "AIAND_WINDOWS_SIGNING_TIMESTAMP_URL"]];
const WINDOWS_SIGNING_CERT_ENV = [["certificateSha1", "AIAND_WINDOWS_SIGNING_CERTIFICATE_SHA1"]];
const WINDOWS_SIGNING_TRUSTED_ENV = [
  ["dlibPath", "AIAND_WINDOWS_SIGNING_DLIB"],
  ["metadataPath", "AIAND_WINDOWS_SIGNING_METADATA_FILE"],
];

export function windowsSigningFromEnv(env) {
  const allEntries = [
    ...WINDOWS_SIGNING_CERT_ENV,
    ...WINDOWS_SIGNING_TRUSTED_ENV,
    ...WINDOWS_SIGNING_COMMON_ENV,
  ];
  if (allEntries.every(([, name]) => env[name] === undefined)) return null;

  const hasCert = WINDOWS_SIGNING_CERT_ENV.some(([, name]) => env[name] !== undefined);
  const hasTrusted = WINDOWS_SIGNING_TRUSTED_ENV.some(([, name]) => env[name] !== undefined);
  if (hasCert && hasTrusted) {
    throw new Error(
      "Ambiguous Windows signing configuration: set either AIAND_WINDOWS_SIGNING_CERTIFICATE_SHA1 or AIAND_WINDOWS_SIGNING_DLIB + AIAND_WINDOWS_SIGNING_METADATA_FILE, not both.",
    );
  }

  const required = hasTrusted
    ? [...WINDOWS_SIGNING_TRUSTED_ENV, ...WINDOWS_SIGNING_COMMON_ENV]
    : [...WINDOWS_SIGNING_CERT_ENV, ...WINDOWS_SIGNING_COMMON_ENV];
  const values = Object.fromEntries(required.map(([field, name]) => [field, env[name]]));
  const invalid = required
    .filter(([field]) => typeof values[field] !== "string" || values[field].trim() === "")
    .map(([, name]) => name);
  if (invalid.length > 0) {
    throw new Error(
      `Incomplete Windows signing configuration: missing or empty ${invalid.join(", ")}.`,
    );
  }
  if (hasTrusted) {
    for (const [field, name] of WINDOWS_SIGNING_TRUSTED_ENV) {
      if (!isAbsoluteExternalPath(values[field])) {
        throw new Error(
          `Invalid Windows signing configuration: ${name} must be an absolute path outside the repository.`,
        );
      }
    }
  }
  return values;
}

function codesign(...args) {
  execFileSync("codesign", args, { stdio: "inherit" });
}

const WINDOWS_KITS_ROOT = "C:\\Program Files (x86)\\Windows Kits\\10\\bin";

export function findWindowsKitTool(tool) {
  const versions = existsSync(WINDOWS_KITS_ROOT)
    ? readdirSync(WINDOWS_KITS_ROOT)
        .filter((name) => /^10\.\d+\.\d+\.\d+$/.test(name))
        .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    : [];
  const host = process.arch === "arm64" ? "arm64" : "x64";
  for (const version of versions.reverse()) {
    for (const arch of [host, "x64", "x86"]) {
      const candidate = join(WINDOWS_KITS_ROOT, version, arch, tool);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function runWindowsSignTool(args, exec = execFileSync, { platform = process.platform } = {}) {
  const command = "signtool";
  try {
    exec(command, args, { stdio: "inherit" });
    return command;
  } catch (error) {
    if (
      platform === "win32" &&
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      const sdkTool = findWindowsKitTool("signtool.exe");
      if (sdkTool !== null) {
        exec(sdkTool, args, { stdio: "inherit" });
        return sdkTool;
      }
    }
    throw error;
  }
}

/**
 * Strip the upstream Node.js Authenticode signature from a copied Windows
 * binary before postject modifies its PE sections, avoiding a corrupt
 * Authenticode header on unsigned or re-signed outputs.
 */
export function removeWindowsSignature(
  artifact,
  exec = execFileSync,
  { required = false, env = process.env, platform = process.platform } = {},
) {
  try {
    runWindowsSignTool(["remove", "/s", artifact], exec, { env, platform });
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      if (required) throw error;
      return false;
    }
    throw error;
  }
}

export async function signMacOSPrebuilt(
  artifact,
  { identity, notaryKeyPath, notaryKeyId, notaryIssuer, entitlements = MACOS_ENTITLEMENTS },
  exec = execFileSync,
) {
  const zip = `${artifact}.notary.zip`;
  const run = (command, args) => exec(command, args, { stdio: "inherit" });
  try {
    run("codesign", [
      "--sign",
      identity,
      "--options",
      "runtime",
      "--timestamp",
      "--entitlements",
      entitlements,
      artifact,
    ]);
    run("ditto", ["-c", "-k", "--keepParent", artifact, zip]);
    run("xcrun", [
      "notarytool",
      "submit",
      zip,
      "--key",
      notaryKeyPath,
      "--key-id",
      notaryKeyId,
      "--issuer",
      notaryIssuer,
      "--wait",
    ]);
    // Bare Mach-O binaries cannot be stapled (xcrun stapler fails with error 73
    // outside .pkg/.dmg/.app containers); .pkg stapling happens in build-packages.mjs.
    run("codesign", ["--verify", "--strict", artifact]);
    run("spctl", ["--assess", "--type", "execute", artifact]);
  } finally {
    await rm(zip, { force: true });
  }
}

export function signWindowsPrebuilt(
  artifact,
  { certificateSha1, dlibPath, metadataPath, timestampUrl },
  exec = execFileSync,
  { env = process.env, platform = process.platform } = {},
) {
  const hasSha1 = typeof certificateSha1 === "string" && certificateSha1.trim() !== "";
  const hasDlib = typeof dlibPath === "string" && dlibPath.trim() !== "";
  const hasMetadata = typeof metadataPath === "string" && metadataPath.trim() !== "";
  if (hasSha1 && (hasDlib || hasMetadata)) {
    throw new Error(
      "Windows signing configuration cannot combine certificateSha1 with dlibPath/metadataPath.",
    );
  }
  if (!hasSha1 && !(hasDlib && hasMetadata)) {
    throw new Error(
      "Windows signing configuration needs either certificateSha1 or both dlibPath and metadataPath.",
    );
  }
  const methodArgs = hasSha1
    ? ["/sha1", certificateSha1]
    : ["/dlib", dlibPath, "/dmdf", metadataPath];
  const tool = runWindowsSignTool(
    ["sign", "/fd", "SHA256", ...methodArgs, "/tr", timestampUrl, "/td", "SHA256", artifact],
    exec,
    { env, platform },
  );
  exec(tool, ["verify", "/pa", "/all", "/v", artifact], { stdio: "inherit" });
}

/**
 * Build one host-platform executable. The SEA runtime and preparation blob
 * both come from process.execPath's Node installation.
 */
export async function buildPrebuilt(
  outputDir = join(ROOT, ".scratch", "prebuilt"),
  macOSSigning = null,
  windowsSigning = null,
) {
  if (windowsSigning !== null && process.platform !== "win32") {
    throw new Error("Signed Windows prebuilt builds are only supported on Windows.");
  }
  if (macOSSigning !== null && process.platform !== "darwin") {
    throw new Error("Signed and notarized prebuilt builds are only supported on macOS.");
  }
  if (!nodeSupportsEnvProxy(process.version)) {
    throw new Error(
      `The prebuilt executable requires Node 22.21 or later; got ${process.version}.`,
    );
  }

  const directory = resolve(outputDir);
  const filename = `aiand-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`;
  const artifact = join(directory, filename);
  const bundle = join(directory, `${filename}.bundle.cjs`);
  const configuration = join(directory, `${filename}.sea.json`);
  const blob = join(directory, `${filename}.sea.blob`);

  await mkdir(directory, { recursive: true });
  try {
    await build({
      entryPoints: [join(ROOT, "dist", "index.js")],
      outfile: bundle,
      bundle: true,
      platform: "node",
      target: "node22",
      format: "cjs",
      external: NODE_BUILTINS,
      banner: {
        js: 'const { pathToFileURL } = require("node:url");\nconst importMetaUrl = pathToFileURL(__filename).href;',
      },
      define: { "import.meta.url": "importMetaUrl" },
    });

    await writeFile(
      configuration,
      JSON.stringify(
        seaConfiguration(bundle, blob, join(ROOT, "package.json"), {
          piGuard: join(ROOT, "dist", "agents", "pi", "guard.js"),
          platform: process.platform,
        }),
      ),
    );
    // Generate with the same Node executable that is copied below, so the SEA
    // blob format and the injected runtime cannot drift apart.
    execFileSync(process.execPath, ["--experimental-sea-config", configuration], {
      stdio: "inherit",
    });

    await copyFile(process.execPath, artifact);
    await chmod(artifact, 0o755);
    if (process.platform === "darwin") codesign("--remove-signature", artifact);
    if (process.platform === "win32") {
      removeWindowsSignature(artifact, execFileSync, { required: windowsSigning !== null });
    }

    await inject(artifact, "NODE_SEA_BLOB", await readFile(blob), {
      sentinelFuse: SEA_SENTINEL,
      ...(process.platform === "darwin" ? { machoSegmentName: "NODE_SEA" } : {}),
    });
    if (process.platform === "darwin") {
      if (macOSSigning === null) {
        // Ad-hoc signing is only for local execution of development artifacts.
        codesign("--sign", "-", artifact);
      } else {
        await signMacOSPrebuilt(artifact, macOSSigning);
      }
    }
    if (process.platform === "win32" && windowsSigning !== null) {
      signWindowsPrebuilt(artifact, windowsSigning);
    }

    return artifact;
  } finally {
    await Promise.all([bundle, configuration, blob].map((path) => rm(path, { force: true })));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  buildPrebuilt(
    process.argv[2],
    macOSSigningFromEnv(process.env),
    windowsSigningFromEnv(process.env),
  )
    .then((artifact) => console.log(artifact))
    .catch((error) => {
      console.error(`build-prebuilt: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
