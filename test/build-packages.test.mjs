// scripts/build-packages.mjs and the files under packaging/: the parts that
// do not need WiX, makeappx or a Mac to check. The CI packages workflow
// builds and installs the real packages.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  PACKAGE_MARKER as CLI_MARKER,
  installPackage,
  MACOS_PACKAGE_BIN_DIR,
} from "../dist/housekeeping/package-install.js";
import {
  artifactName,
  fillTemplate,
  MACOS_INSTALL_DIR,
  MSI_UPGRADE_CODES,
  macOSInstallerIdentity,
  main,
  msiVersion,
  msixPublisher,
  msixVersion,
  PACKAGE_MARKER,
  packageMarker,
  renderAppxManifest,
  renderDistribution,
  UNSIGNED_MSIX_PUBLISHER,
  WINDOWS_ARCHES,
  wingetManifests,
} from "../scripts/build-packages.mjs";
import { child, findAll, parseXml } from "./xml.mjs";

const ROOT = join(import.meta.dirname, "..");
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const packaging = (path) => readFileSync(join(ROOT, "packaging", path), "utf8");

test("MSI and MSIX versions: three numeric fields within each format's limits", () => {
  assert.equal(msiVersion("0.8.0"), "0.8.0");
  assert.equal(msiVersion("255.255.65535"), "255.255.65535");
  for (const bad of ["256.0.0", "1.256.0", "1.0.65536", "1.2.3-next.1", "1.2", "v1.2.3"]) {
    assert.throws(() => msiVersion(bad), /MSI/, bad);
  }
  assert.equal(msixVersion("0.8.0"), "0.8.0.0");
  for (const bad of ["1.2.65536", "1.2.3-next.1", "1.2.3.4"]) {
    assert.throws(() => msixVersion(bad), /MSIX/, bad);
  }
  assert.doesNotThrow(() => msiVersion(VERSION), "package.json's version builds an MSI");
});

test("templates are filled completely or not at all", () => {
  assert.equal(fillTemplate("a {{X}} b {{X}}", { X: "1" }), "a 1 b 1");
  assert.throws(() => fillTemplate("a {{X}} {{Y}}", { X: "1" }), /\{\{Y\}\} was not filled/);
  assert.throws(() => fillTemplate("a", { X: "1" }), /no \{\{X\}\}/);
});

test("the package marker is the one the CLI looks for, and the CLI reads it back", () => {
  assert.equal(PACKAGE_MARKER, CLI_MARKER);
  assert.equal(MACOS_PACKAGE_BIN_DIR, `${MACOS_INSTALL_DIR}/bin`);
  const regularRoot = () => ({ isFile: () => true, uid: 0 });
  for (const [kind, platform, execPath, expectedMarker] of [
    [
      "msi",
      "win32",
      "C:\\Program Files\\aiand\\aiand.exe",
      `C:\\Program Files\\aiand\\${CLI_MARKER}`,
    ],
    [
      "msix",
      "win32",
      "C:\\Program Files\\WindowsApps\\aiand.cli_1.0.0_x64\\aiand.exe",
      `C:\\Program Files\\WindowsApps\\aiand.cli_1.0.0_x64\\${CLI_MARKER}`,
    ],
    ["pkg", "darwin", `${MACOS_PACKAGE_BIN_DIR}/aiand`, join(MACOS_PACKAGE_BIN_DIR, CLI_MARKER)],
  ]) {
    const marker = packageMarker(kind, "1.2.3");
    assert.equal(
      installPackage({
        sea: true,
        platform,
        execPath,
        env: {},
        realpath: (path) => path,
        lstat: regularRoot,
        readFile: (path) => {
          assert.equal(path, expectedMarker);
          return marker;
        },
      }),
      kind,
    );
  }
});

test("the CLI ignores a missing, unreadable or unknown package marker", () => {
  const regularRoot = () => ({ isFile: () => true, uid: 0 });
  const missing = () => {
    throw Object.assign(new Error("absent"), { code: "ENOENT" });
  };
  assert.equal(
    installPackage({
      sea: true,
      platform: "win32",
      execPath: "/opt/aiand/aiand.exe",
      realpath: (path) => path,
      lstat: regularRoot,
      readFile: missing,
    }),
    undefined,
  );
  for (const raw of ["not json", "null", '{"package":"deb"}']) {
    assert.equal(
      installPackage({
        sea: true,
        platform: "win32",
        execPath: "/opt/aiand/aiand.exe",
        realpath: (path) => path,
        lstat: regularRoot,
        readFile: () => raw,
      }),
      undefined,
    );
  }
  assert.equal(
    installPackage({
      sea: true,
      platform: "win32",
      execPath: join(tmpdir(), "no-such-dir", "aiand.exe"),
    }),
    undefined,
  );
});

test("artifact names carry the version, platform and architecture", () => {
  assert.equal(artifactName("msi", "x64", "1.2.3"), "aiand-1.2.3-win32-x64.msi");
  assert.equal(artifactName("msix", "arm64", "1.2.3"), "aiand-1.2.3-win32-arm64.msix");
  assert.equal(artifactName("pkg", undefined, "1.2.3"), "aiand-1.2.3-darwin.pkg");
  assert.equal(artifactName("policy-zip", undefined, "1.2.3"), "aiand-policy-templates-1.2.3.zip");
  assert.equal(artifactName("winget", undefined, "1.2.3"), "aiand-winget-1.2.3.zip");
  assert.throws(() => artifactName("deb"), /unknown package kind/);
});

test("the WiX source installs per machine, with a fixed UpgradeCode per architecture", () => {
  const wxs = parseXml(packaging("windows/aiand.wxs"));
  const pkg = child(wxs, "Package");
  assert.equal(pkg.attributes.Scope, "perMachine");
  assert.equal(pkg.attributes.Version, "$(var.Version)");
  const defines = [...packaging("windows/aiand.wxs").matchAll(/UpgradeCode = "([0-9A-F-]+)"/g)].map(
    (match) => `{${match[1]}}`,
  );
  assert.deepEqual(defines, [MSI_UPGRADE_CODES.arm64, MSI_UPGRADE_CODES.x64]);
  assert.ok(child(pkg, "MajorUpgrade").attributes.DowngradeErrorMessage);

  const files = findAll(pkg, "File").map((file) => file.attributes.Source);
  assert.deepEqual(files.sort(), [
    "$(var.SourceDir)\\LICENSE.txt",
    `$(var.SourceDir)\\${PACKAGE_MARKER}`,
    "$(var.SourceDir)\\aiand.exe",
  ]);
  const registration = findAll(pkg, "RegistryValue").filter((v) => v.attributes.Name === "Version");
  assert.equal(registration.length, 1, "one detection value");
  assert.equal(registration[0].attributes.Value, "$(var.Version)");
  const path = findAll(pkg, "Environment")[0];
  assert.deepEqual(
    { Name: path.attributes.Name, Part: path.attributes.Part, System: path.attributes.System },
    { Name: "PATH", Part: "last", System: "yes" },
  );
  const pathComponent = findAll(pkg, "Component").find((c) => findAll(c, "Environment").length);
  assert.equal(pathComponent.attributes.Condition, "ADDTOPATH = 1");
});

test("the WiX source persists ADDTOPATH in the registry and restores it across upgrades", () => {
  const wxs = parseXml(packaging("windows/aiand.wxs"));
  const pkg = child(wxs, "Package");

  const properties = findAll(pkg, "Property");
  const addToPath = properties.find((p) => p.attributes.Id === "ADDTOPATH");
  assert.equal(addToPath.attributes.Secure, "yes");
  assert.equal(
    addToPath.attributes.Value,
    undefined,
    "ADDTOPATH must not hardcode Value so SetProperty can distinguish CLI override from unset",
  );

  const saved = properties.find((p) => p.attributes.Id === "SAVED_ADDTOPATH");
  assert.equal(saved.attributes.Secure, "yes");
  const search = child(saved, "RegistrySearch");
  assert.deepEqual(
    {
      Root: search.attributes.Root,
      Key: search.attributes.Key,
      Name: search.attributes.Name,
      Type: search.attributes.Type,
      Bitness: search.attributes.Bitness,
    },
    {
      Root: "HKLM",
      Key: "Software\\aiand\\cli",
      Name: "AddToPath",
      Type: "raw",
      Bitness: "always64",
    },
  );

  const registration = findAll(pkg, "Component").find((c) => c.attributes.Id === "Registration");
  const persisted = findAll(registration, "RegistryValue").find(
    (v) => v.attributes.Name === "AddToPath",
  );
  assert.deepEqual(
    { Type: persisted.attributes.Type, Value: persisted.attributes.Value },
    { Type: "string", Value: "[ADDTOPATH]" },
  );

  const setProps = findAll(pkg, "SetProperty");
  const restore = setProps.find((s) => s.attributes.Action === "RestoreAddToPath");
  const fallback = setProps.find((s) => s.attributes.Action === "DefaultAddToPath");
  assert.deepEqual(
    {
      Id: restore.attributes.Id,
      Value: restore.attributes.Value,
      After: restore.attributes.After,
      Sequence: restore.attributes.Sequence,
      Condition: restore.attributes.Condition,
    },
    {
      Id: "ADDTOPATH",
      Value: "[SAVED_ADDTOPATH]",
      After: "AppSearch",
      Sequence: "both",
      Condition: "NOT ADDTOPATH AND SAVED_ADDTOPATH",
    },
  );
  assert.deepEqual(
    {
      Id: fallback.attributes.Id,
      Value: fallback.attributes.Value,
      After: fallback.attributes.After,
      Sequence: fallback.attributes.Sequence,
      Condition: fallback.attributes.Condition,
    },
    {
      Id: "ADDTOPATH",
      Value: "1",
      After: "RestoreAddToPath",
      Sequence: "both",
      Condition: "NOT ADDTOPATH",
    },
  );
});

test("the MSIX manifest: unsigned publisher by default, console alias, no write virtualization", () => {
  for (const arch of WINDOWS_ARCHES) {
    const manifest = parseXml(
      renderAppxManifest({ version: "1.2.3", arch, publisher: UNSIGNED_MSIX_PUBLISHER }),
    );
    const identity = child(manifest, "Identity").attributes;
    assert.deepEqual(identity, {
      Name: "aiand.cli",
      Publisher: UNSIGNED_MSIX_PUBLISHER,
      Version: "1.2.3.0",
      ProcessorArchitecture: arch,
    });
    // makeappx refuses a console alias on an app that is not multi-instance.
    const application = findAll(manifest, "Application")[0];
    assert.equal(application.attributes["desktop4:SupportsMultipleInstances"], "true");
    const alias = findAll(manifest, "uap5:AppExecutionAlias")[0];
    assert.equal(alias.attributes["desktop4:Subsystem"], "console");
    assert.equal(child(alias, "uap5:ExecutionAlias").attributes.Alias, "aiand.exe");
    const properties = child(manifest, "Properties");
    assert.equal(child(properties, "desktop6:FileSystemWriteVirtualization").text, "disabled");
    assert.equal(child(properties, "desktop6:RegistryWriteVirtualization").text, "disabled");
    const capabilities = findAll(manifest, "rescap:Capability").map((c) => c.attributes.Name);
    assert.deepEqual(capabilities.sort(), ["runFullTrust", "unvirtualizedResources"]);
    const assets = [
      child(properties, "Logo").text,
      ...Object.entries(findAll(manifest, "uap:VisualElements")[0].attributes)
        .filter(([name]) => name.endsWith("Logo"))
        .map(([, value]) => value),
    ];
    for (const asset of assets) {
      assert.ok(
        existsSync(join(ROOT, "packaging", "windows", "msix", ...asset.split("\\"))),
        asset,
      );
    }
  }
  assert.throws(() => renderAppxManifest({ arch: "x86", publisher: "CN=x" }), /architecture/);
  const escaped = renderAppxManifest({ arch: "x64", publisher: 'CN="a&b"' });
  assert.equal(child(parseXml(escaped), "Identity").attributes.Publisher, 'CN="a&b"');
});

test("signing settings: unsigned by default, complete when asked for", () => {
  assert.equal(msixPublisher({}, null), UNSIGNED_MSIX_PUBLISHER);
  assert.throws(() => msixPublisher({}, { certificateSha1: "x" }), /AIAND_MSIX_PUBLISHER/);
  assert.equal(msixPublisher({ AIAND_MSIX_PUBLISHER: " CN=ai " }, {}), "CN=ai");

  assert.equal(macOSInstallerIdentity({}, null), null);
  assert.throws(
    () =>
      macOSInstallerIdentity({ AIAND_MACOS_INSTALLER_IDENTITY: "Developer ID Installer: x" }, null),
    /without AIAND_MACOS_SIGNING_IDENTITY/,
  );
  assert.throws(
    () => macOSInstallerIdentity({}, { identity: "x" }),
    /AIAND_MACOS_INSTALLER_IDENTITY/,
  );
  assert.equal(
    macOSInstallerIdentity({ AIAND_MACOS_INSTALLER_IDENTITY: "Developer ID Installer: x" }, {}),
    "Developer ID Installer: x",
  );
});

test("the macOS distribution names the architectures, version and component", () => {
  const distribution = parseXml(
    renderDistribution({ version: "1.2.3", arches: ["arm64", "x64"], component: "c.pkg" }),
  );
  const options = child(distribution, "options").attributes;
  assert.equal(options.hostArchitectures, "arm64,x86_64");
  assert.equal(options.customize, "never");
  assert.equal(child(distribution, "domains").attributes.enable_currentUserHome, "false");
  const ref = findAll(distribution, "pkg-ref").find((r) => r.text === "c.pkg");
  assert.equal(ref.attributes.version, "1.2.3");
  assert.equal(MACOS_INSTALL_DIR, "/usr/local/aiand");
});

test("the macOS scripts parse, fail on errors, avoid symlink writes, and agree on where the CLI lives", () => {
  for (const script of ["macos/scripts/postinstall", "macos/uninstall.sh"]) {
    const result = spawnSync("sh", ["-n", join(ROOT, "packaging", script)], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const body = packaging(script);
    assert.ok(body.includes(`${MACOS_INSTALL_DIR}/bin/aiand`), script);
    assert.match(body, /^set -eu$/m, `${script} must enable set -eu`);
  }
  const postinstall = packaging("macos/scripts/postinstall");
  assert.match(postinstall, /\[ -L "\$paths_d" \]/, "postinstall refuses a symlinked paths.d");
  assert.match(
    postinstall,
    /\[ -L "\$paths_file" \]/,
    "postinstall refuses a symlinked paths.d/aiand",
  );
  assert.match(postinstall, /\/usr\/bin\/mktemp/, "postinstall writes paths.d entry via mktemp");
  assert.doesNotMatch(
    postinstall.trimEnd(),
    /\nexit 0$/,
    "postinstall must not mask ln failures with a trailing exit 0",
  );
});

test("winget manifests point at the release's MSIs with their digests", () => {
  const dir = mkdtempSync(join(tmpdir(), "aiand-winget-"));
  try {
    const msis = WINDOWS_ARCHES.map((arch) => {
      const path = join(dir, artifactName("msi", arch, "1.2.3"));
      writeFileSync(path, `msi for ${arch}`);
      return { arch, path };
    });
    const manifests = wingetManifests({ version: "1.2.3", msis });
    assert.deepEqual(Object.keys(manifests).sort(), [
      "aiand.cli.installer.yaml",
      "aiand.cli.locale.en-US.yaml",
      "aiand.cli.locale.ja-JP.yaml",
      "aiand.cli.yaml",
    ]);
    const installer = manifests["aiand.cli.installer.yaml"];
    for (const { arch, path } of msis) {
      const digest = createHash("sha256").update(readFileSync(path)).digest("hex").toUpperCase();
      assert.ok(installer.includes(`InstallerSha256: ${digest}`), arch);
      assert.ok(
        installer.includes(
          `InstallerUrl: https://github.com/aiandlabs/aiand-cli/releases/download/v1.2.3/aiand-1.2.3-win32-${arch}.msi`,
        ),
      );
      assert.ok(installer.includes(`UpgradeCode: "${MSI_UPGRADE_CODES[arch]}"`));
    }
    assert.match(installer, /^Scope: machine$/m);
    for (const manifest of Object.values(manifests)) {
      assert.match(manifest, /^PackageVersion: 1\.2\.3$/m);
      assert.match(manifest, /^ManifestVersion: 1\.9\.0$/m);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("build-packages refuses unknown commands and architectures before building", async () => {
  const out = mkdtempSync(join(tmpdir(), "aiand-packages-"));
  try {
    await assert.rejects(main(["deb", "--out", out]), /usage/);
    await assert.rejects(main(["msix", "--arch", "x86", "--out", out]), /--arch/);
    await assert.rejects(main(["msi", "--arch", "x86", "--out", out]), /--arch/);
    await assert.rejects(main(["pkg", "--out", out]), /at least one --binary/);
    await assert.rejects(
      main(["winget", "--msi", join(out, "x.msi"), "--out", out]),
      /not an aiand/,
    );
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
