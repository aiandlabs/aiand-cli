#!/usr/bin/env node
// Builds the enterprise packages from prebuilt executables
// (scripts/build-prebuilt.mjs):
//
//   msi    --binary aiand-win32-x64.exe --arch x64|arm64     WiX 5, on Windows
//   msix   --binary aiand-win32-x64.exe --arch x64|arm64     makeappx, on Windows
//   pkg    --binary aiand-darwin-arm64 --binary aiand-darwin-x64
//                                                            pkgbuild + productbuild, on macOS
//   winget --msi <x64.msi> --msi <arm64.msi>                 winget manifests for a release
//   policy-zip                                               packaging/policy + the deploy guides
//
// Every command takes --out <dir> (default .scratch/packages) and prints the
// path it wrote. The version is package.json's.
//
// Signing is optional and off by default. With the same variables as
// build-prebuilt.mjs set, packages are signed too:
//   Windows: AIAND_WINDOWS_SIGNING_TIMESTAMP_URL with either
//            AIAND_WINDOWS_SIGNING_CERTIFICATE_SHA1 or
//            AIAND_WINDOWS_SIGNING_DLIB + AIAND_WINDOWS_SIGNING_METADATA_FILE
//            (MSI and MSIX; an MSIX also needs AIAND_MSIX_PUBLISHER, the certificate subject)
//   macOS:   AIAND_MACOS_SIGNING_IDENTITY and the AIAND_MACOS_NOTARY_* variables, plus
//            AIAND_MACOS_INSTALLER_IDENTITY (a "Developer ID Installer" identity), and
//            optionally AIAND_MACOS_ENTITLEMENTS (defaults to packaging/macos/entitlements.plist)
// Without them, packages are unsigned: an MSIX then carries the unsigned
// publisher (Add-AppxPackage -AllowUnsigned), and a pkg is not notarized.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  macOSSigningFromEnv,
  resolveMacOSEntitlements,
  signWindowsPrebuilt,
  windowsSigningFromEnv,
} from "./build-prebuilt.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGING = join(ROOT, "packaging");
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const RELEASES = "https://github.com/aiandlabs/aiand-cli/releases/download";

/** The publisher Windows accepts for an unsigned MSIX (`Add-AppxPackage -AllowUnsigned`). */
export const UNSIGNED_MSIX_PUBLISHER =
  "CN=aiand, O=aiand, OID.2.25.311729368913984317654407730594956997722=1";
/** The MSI UpgradeCodes in packaging/windows/aiand.wxs, one per architecture. */
export const MSI_UPGRADE_CODES = {
  x64: "{6F1C3B8E-2D4A-4F59-8C77-0A9E5B3D2C10}",
  arm64: "{B2E5A6D1-6E6B-4C7E-9F0C-3E5D2A8C41A2}",
};
export const WINDOWS_ARCHES = Object.keys(MSI_UPGRADE_CODES);
export const MACOS_INSTALL_DIR = "/usr/local/aiand";
export const MACOS_ARCHES = { arm64: "arm64", x64: "x86_64" };
/** Written beside the executable: the CLI then leaves updates to the package. */
export const PACKAGE_MARKER = "aiand-package.json";

/** MSI ProductVersion: three numeric fields, the first two under 256. */
export function msiVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (match === null || Number(match[1]) > 255 || Number(match[2]) > 255) {
    throw new Error(
      `An MSI needs a major.minor.patch version under 256.256.65536; got ${version}.`,
    );
  }
  if (Number(match[3]) > 65535)
    throw new Error(`An MSI patch version must be under 65536; got ${version}.`);
  return version;
}

/** MSIX Version: four fields, the last 0 (the Store reserves it). */
export function msixVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (match === null || match.slice(1).some((part) => Number(part) > 65535)) {
    throw new Error(`An MSIX needs a major.minor.patch version, each under 65536; got ${version}.`);
  }
  return `${version}.0`;
}

export function packageMarker(kind, version = VERSION) {
  return `${JSON.stringify({ package: kind, version })}\n`;
}

export function artifactName(kind, arch, version = VERSION) {
  switch (kind) {
    case "msi":
    case "msix":
      return `aiand-${version}-win32-${arch}.${kind}`;
    case "pkg":
      return `aiand-${version}-darwin.pkg`;
    case "policy-zip":
      return `aiand-policy-templates-${version}.zip`;
    case "winget":
      return `aiand-winget-${version}.zip`;
    default:
      throw new Error(`unknown package kind ${kind}`);
  }
}

/** Replace every {{NAME}}; a placeholder left over, or a value never used, is a build error. */
export function fillTemplate(template, values) {
  let filled = template;
  for (const [name, value] of Object.entries(values)) {
    const placeholder = `{{${name}}}`;
    if (!filled.includes(placeholder)) throw new Error(`template has no ${placeholder}`);
    filled = filled.replaceAll(placeholder, value);
  }
  const left = /\{\{[A-Z]+\}\}/.exec(filled);
  if (left) throw new Error(`template placeholder ${left[0]} was not filled`);
  return filled;
}

function xmlAttribute(value) {
  return String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

export function renderAppxManifest({ version = VERSION, arch, publisher }) {
  if (!WINDOWS_ARCHES.includes(arch)) throw new Error(`unknown Windows architecture ${arch}`);
  const template = readFileSync(join(PACKAGING, "windows", "msix", "AppxManifest.xml"), "utf8");
  return fillTemplate(template, {
    VERSION: msixVersion(version),
    ARCH: arch,
    PUBLISHER: xmlAttribute(publisher),
  });
}

const SAFE_PKG_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SAFE_COMPONENT_NAME = /^[A-Za-z0-9._-]+$/;

export function renderDistribution({ version = VERSION, arches, component }) {
  if (!SAFE_PKG_VERSION.test(version)) {
    throw new Error(`A macOS package needs a semantic version; got ${version}.`);
  }
  if (typeof component !== "string" || !SAFE_COMPONENT_NAME.test(component)) {
    throw new Error(`Invalid macOS component package name: ${component}.`);
  }
  const template = readFileSync(join(PACKAGING, "macos", "distribution.xml"), "utf8");
  return fillTemplate(template, {
    VERSION: xmlAttribute(version),
    ARCHITECTURES: arches.map((arch) => MACOS_ARCHES[arch]).join(","),
    COMPONENT: xmlAttribute(component),
  });
}

/** The publisher an MSIX is built with: the certificate subject when signing, else the unsigned one. */
export function msixPublisher(env, signing) {
  if (signing === null) return UNSIGNED_MSIX_PUBLISHER;
  const publisher = env.AIAND_MSIX_PUBLISHER?.trim();
  if (!publisher) {
    throw new Error("A signed MSIX needs AIAND_MSIX_PUBLISHER, the signing certificate's subject.");
  }
  return publisher;
}

export function macOSInstallerIdentity(env, signing) {
  const identity = env.AIAND_MACOS_INSTALLER_IDENTITY?.trim();
  if (signing === null) {
    if (identity) {
      throw new Error(
        "AIAND_MACOS_INSTALLER_IDENTITY is set without AIAND_MACOS_SIGNING_IDENTITY and the notary variables.",
      );
    }
    return null;
  }
  if (!identity) {
    throw new Error("A signed pkg needs AIAND_MACOS_INSTALLER_IDENTITY (Developer ID Installer).");
  }
  return identity;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** winget's multi-file manifest for one release: version, installer, and en-US / ja-JP locales. */
export function wingetManifests({ version = VERSION, msis }) {
  const id = "aiand.cli";
  const manifestVersion = "1.9.0";
  const header = (type) =>
    `# yaml-language-server: $schema=https://aka.ms/winget-manifest.${type}.${manifestVersion}.schema.json\n`;
  const installers = msis
    .map(({ arch, path }) =>
      [
        `  - Architecture: ${arch}`,
        `    InstallerUrl: ${RELEASES}/v${version}/${basename(path)}`,
        `    InstallerSha256: ${sha256(path).toUpperCase()}`,
        "    AppsAndFeaturesEntries:",
        `      - UpgradeCode: "${MSI_UPGRADE_CODES[arch]}"`,
      ].join("\n"),
    )
    .join("\n");
  const common = [
    "Publisher: ai&",
    "PublisherUrl: https://aiand.com",
    "PublisherSupportUrl: https://github.com/aiandlabs/aiand-cli/issues",
    "PackageName: ai& CLI",
    "PackageUrl: https://github.com/aiandlabs/aiand-cli",
    "License: Apache-2.0",
    "LicenseUrl: https://github.com/aiandlabs/aiand-cli/blob/main/LICENSE",
    `ReleaseNotesUrl: https://github.com/aiandlabs/aiand-cli/releases/tag/v${version}`,
  ];
  return {
    [`${id}.yaml`]: [
      header("version"),
      `PackageIdentifier: ${id}`,
      `PackageVersion: ${version}`,
      "DefaultLocale: en-US",
      "ManifestType: version",
      `ManifestVersion: ${manifestVersion}`,
      "",
    ].join("\n"),
    [`${id}.installer.yaml`]: [
      header("installer"),
      `PackageIdentifier: ${id}`,
      `PackageVersion: ${version}`,
      "InstallerType: wix",
      "Scope: machine",
      "ElevationRequirement: elevatesSelf",
      "UpgradeBehavior: install",
      "Commands:",
      "  - aiand",
      "Installers:",
      installers,
      "ManifestType: installer",
      `ManifestVersion: ${manifestVersion}`,
      "",
    ].join("\n"),
    [`${id}.locale.en-US.yaml`]: [
      header("defaultLocale"),
      `PackageIdentifier: ${id}`,
      `PackageVersion: ${version}`,
      "PackageLocale: en-US",
      ...common,
      "ShortDescription: Command line interface for the ai& API, and setup for coding agents.",
      "Moniker: aiand",
      "Tags:",
      "  - cli",
      "  - llm",
      "  - coding-agent",
      "ManifestType: defaultLocale",
      `ManifestVersion: ${manifestVersion}`,
      "",
    ].join("\n"),
    [`${id}.locale.ja-JP.yaml`]: [
      header("locale"),
      `PackageIdentifier: ${id}`,
      `PackageVersion: ${version}`,
      "PackageLocale: ja-JP",
      ...common,
      "ShortDescription: ai& API のコマンドラインインターフェイスと、コーディングエージェントの設定ツールです。",
      "ManifestType: locale",
      `ManifestVersion: ${manifestVersion}`,
      "",
    ].join("\n"),
  };
}

function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: "inherit", ...options });
}

function stage(prefix) {
  return mkdtempSync(join(tmpdir(), `aiand-${prefix}-`));
}

function requireFile(path, what) {
  if (!path || !existsSync(path)) throw new Error(`${what} not found: ${path ?? "(none given)"}`);
  return resolve(path);
}

function findMakeAppx(env) {
  if (env.MAKEAPPX) return env.MAKEAPPX;
  const kits = join(
    env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
    "Windows Kits",
    "10",
    "bin",
  );
  const versions = existsSync(kits)
    ? readdirSync(kits)
        .filter((name) => /^10\.\d+\.\d+\.\d+$/.test(name))
        .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    : [];
  const host = process.arch === "arm64" ? "arm64" : "x64";
  for (const version of versions.reverse()) {
    for (const arch of [host, "x64", "x86"]) {
      const candidate = join(kits, version, arch, "makeappx.exe");
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error("makeappx.exe not found: install the Windows SDK or set MAKEAPPX.");
}

function buildMsi({ binary, arch, out, env }) {
  if (!WINDOWS_ARCHES.includes(arch))
    throw new Error(`--arch must be one of ${WINDOWS_ARCHES.join(", ")}`);
  const signing = windowsSigningFromEnv(env);
  const dir = stage("msi");
  try {
    copyFileSync(requireFile(binary, "--binary"), join(dir, "aiand.exe"));
    writeFileSync(join(dir, PACKAGE_MARKER), packageMarker("msi"));
    copyFileSync(join(ROOT, "LICENSE"), join(dir, "LICENSE.txt"));
    const artifact = join(out, artifactName("msi", arch));
    run(env.AIAND_WIX ?? "wix", [
      "build",
      join(PACKAGING, "windows", "aiand.wxs"),
      "-arch",
      arch,
      "-d",
      `Version=${msiVersion(VERSION)}`,
      "-d",
      `SourceDir=${dir}`,
      "-pdbtype",
      "none",
      "-o",
      artifact,
    ]);
    if (signing !== null) signWindowsPrebuilt(artifact, signing, undefined, { env });
    return artifact;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function buildMsix({ binary, arch, out, env }) {
  const signing = windowsSigningFromEnv(env);
  const dir = stage("msix");
  try {
    copyFileSync(requireFile(binary, "--binary"), join(dir, "aiand.exe"));
    writeFileSync(join(dir, PACKAGE_MARKER), packageMarker("msix"));
    copyFileSync(join(ROOT, "LICENSE"), join(dir, "LICENSE.txt"));
    cpSync(join(PACKAGING, "windows", "msix", "Assets"), join(dir, "Assets"), { recursive: true });
    writeFileSync(
      join(dir, "AppxManifest.xml"),
      renderAppxManifest({ arch, publisher: msixPublisher(env, signing) }),
    );
    const artifact = join(out, artifactName("msix", arch));
    run(findMakeAppx(env), ["pack", "/o", "/d", dir, "/p", artifact]);
    if (signing !== null) signWindowsPrebuilt(artifact, signing, undefined, { env });
    return artifact;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function binaryArch(path) {
  const info = execFileSync("lipo", ["-archs", path], { encoding: "utf8" }).trim().split(/\s+/);
  if (info.length !== 1)
    throw new Error(`${path} is already a universal binary (${info.join(" ")})`);
  const arch = Object.entries(MACOS_ARCHES).find(([, machine]) => machine === info[0])?.[0];
  if (!arch)
    throw new Error(`${path} is ${info[0]}, not one of ${Object.values(MACOS_ARCHES).join(", ")}`);
  return arch;
}

async function buildPkg({ binaries, out, env }) {
  const signing = macOSSigningFromEnv(env);
  const installerIdentity = macOSInstallerIdentity(env, signing);
  if (binaries.length === 0) throw new Error("pkg needs at least one --binary");
  const arches = binaries.map((path) => binaryArch(requireFile(path, "--binary")));
  if (new Set(arches).size !== arches.length)
    throw new Error("two --binary files share an architecture");

  const dir = stage("pkg");
  try {
    const root = join(dir, "root");
    // The payload is /usr/local/aiand alone, so installing never rewrites the
    // ownership or modes of shared directories; postinstall adds the PATH entry.
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const executable = join(bin, "aiand");
    if (binaries.length === 1) copyFileSync(binaries[0], executable);
    else run("lipo", ["-create", ...binaries, "-output", executable]);
    chmodSync(executable, 0o755);
    if (signing === null) {
      // lipo keeps each slice's ad-hoc signature; re-sign the whole file so it verifies as one.
      run("codesign", ["--force", "--sign", "-", executable]);
    } else {
      run("codesign", [
        "--force",
        "--sign",
        signing.identity,
        "--options",
        "runtime",
        "--timestamp",
        // The hardened runtime refuses V8's run-time code generation unless
        // the entitlements plist grants it.
        "--entitlements",
        signing.entitlements ?? resolveMacOSEntitlements(env),
        executable,
      ]);
    }
    writeFileSync(join(bin, PACKAGE_MARKER), packageMarker("pkg"));
    copyFileSync(join(PACKAGING, "macos", "uninstall.sh"), join(root, "uninstall.sh"));
    chmodSync(join(root, "uninstall.sh"), 0o755);
    copyFileSync(join(ROOT, "LICENSE"), join(root, "LICENSE"));

    const component = "aiand-component.pkg";
    run("pkgbuild", [
      "--root",
      root,
      "--identifier",
      "com.aiand.cli",
      "--version",
      VERSION,
      "--install-location",
      MACOS_INSTALL_DIR,
      "--scripts",
      join(PACKAGING, "macos", "scripts"),
      "--ownership",
      "recommended",
      join(dir, component),
    ]);
    const distribution = join(dir, "distribution.xml");
    writeFileSync(distribution, renderDistribution({ arches, component }));
    const artifact = join(out, artifactName("pkg"));
    run("productbuild", [
      "--distribution",
      distribution,
      "--package-path",
      dir,
      ...(installerIdentity ? ["--sign", installerIdentity, "--timestamp"] : []),
      artifact,
    ]);
    if (signing !== null) {
      run("xcrun", [
        "notarytool",
        "submit",
        artifact,
        "--key",
        signing.notaryKeyPath,
        "--key-id",
        signing.notaryKeyId,
        "--issuer",
        signing.notaryIssuer,
        "--wait",
      ]);
      run("xcrun", ["stapler", "staple", artifact]);
      run("pkgutil", ["--check-signature", artifact]);
      run("spctl", ["--assess", "--type", "install", artifact]);
    }
    return artifact;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function zip(directory, artifact) {
  rmSync(artifact, { force: true });
  if (process.platform === "win32") {
    run("powershell", [
      "-NoProfile",
      "-Command",
      `Compress-Archive -Path '${join(directory, "*")}' -DestinationPath '${artifact}'`,
    ]);
  } else {
    run("zip", ["-q", "-r", "-X", artifact, "."], { cwd: directory });
  }
  return artifact;
}

function buildPolicyZip({ out }) {
  const dir = stage("policy");
  try {
    cpSync(join(PACKAGING, "policy"), dir, { recursive: true });
    for (const guide of ["it-admin-deploy.md", "it-admin-deploy.ja.md"]) {
      copyFileSync(join(ROOT, "docs", guide), join(dir, guide));
    }
    return zip(dir, join(out, artifactName("policy-zip")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function buildWinget({ msis, out }) {
  const entries = msis.map((path) => {
    const arch = /-win32-(x64|arm64)\.msi$/.exec(path)?.[1];
    if (!arch) throw new Error(`${path} is not an aiand-<version>-win32-<arch>.msi`);
    return { arch, path: requireFile(path, "--msi") };
  });
  const dir = stage("winget");
  try {
    for (const [name, contents] of Object.entries(wingetManifests({ msis: entries }))) {
      writeFileSync(join(dir, name), contents);
    }
    return zip(dir, join(out, artifactName("winget")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function main(argv, env = process.env) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      binary: { type: "string", multiple: true, default: [] },
      msi: { type: "string", multiple: true, default: [] },
      arch: { type: "string" },
      out: { type: "string", default: join(ROOT, ".scratch", "packages") },
    },
  });
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  switch (command) {
    case "msi":
      return buildMsi({ binary: values.binary[0], arch: values.arch, out, env });
    case "msix":
      if (!WINDOWS_ARCHES.includes(values.arch)) {
        throw new Error(`--arch must be one of ${WINDOWS_ARCHES.join(", ")}`);
      }
      return buildMsix({ binary: values.binary[0], arch: values.arch, out, env });
    case "pkg":
      return buildPkg({ binaries: values.binary.map((path) => resolve(path)), out, env });
    case "winget":
      return buildWinget({ msis: values.msi, out });
    case "policy-zip":
      return buildPolicyZip({ out });
    default:
      throw new Error("usage: build-packages.mjs msi|msix|pkg|winget|policy-zip [options]");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2))
    .then((artifact) => console.log(artifact))
    .catch((error) => {
      console.error(`build-packages: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
