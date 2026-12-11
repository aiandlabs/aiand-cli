#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { inject } from "postject";
import { nodeSupportsEnvProxy } from "../dist/cli/proxy.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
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
  return values;
}

const WINDOWS_SIGNING_ENV = [
  ["certificateSha1", "AIAND_WINDOWS_SIGNING_CERTIFICATE_SHA1"],
  ["timestampUrl", "AIAND_WINDOWS_SIGNING_TIMESTAMP_URL"],
];

export function windowsSigningFromEnv(env) {
  const values = Object.fromEntries(WINDOWS_SIGNING_ENV.map(([field, name]) => [field, env[name]]));
  if (Object.values(values).every((value) => value === undefined)) return null;

  const invalid = WINDOWS_SIGNING_ENV.filter(
    ([field]) => typeof values[field] !== "string" || values[field].trim() === "",
  ).map(([, name]) => name);
  if (invalid.length > 0) {
    throw new Error(
      `Incomplete Windows signing configuration: missing or empty ${invalid.join(", ")}.`,
    );
  }
  return values;
}

function codesign(...args) {
  execFileSync("codesign", args, { stdio: "inherit" });
}

export async function signMacOSPrebuilt(
  artifact,
  { identity, notaryKeyPath, notaryKeyId, notaryIssuer },
  exec = execFileSync,
) {
  const zip = `${artifact}.notary.zip`;
  const run = (command, args) => exec(command, args, { stdio: "inherit" });
  try {
    run("codesign", ["--sign", identity, "--options", "runtime", "--timestamp", artifact]);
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
    run("xcrun", ["stapler", "staple", artifact]);
    run("codesign", ["--verify", "--strict", artifact]);
    run("spctl", ["--assess", "--type", "execute", artifact]);
  } finally {
    await rm(zip, { force: true });
  }
}

export function signWindowsPrebuilt(
  artifact,
  { certificateSha1, timestampUrl },
  exec = execFileSync,
) {
  exec(
    "signtool",
    [
      "sign",
      "/fd",
      "SHA256",
      "/sha1",
      certificateSha1,
      "/tr",
      timestampUrl,
      "/td",
      "SHA256",
      artifact,
    ],
    { stdio: "inherit" },
  );
  exec("signtool", ["verify", "/pa", "/all", "/v", artifact], { stdio: "inherit" });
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
