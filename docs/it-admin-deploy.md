# IT administrator deployment and managed settings guide

**English** | [日本語](it-admin-deploy.ja.md)

This guide is for IT teams that roll the `aiand` CLI out to managed machines
and fix its settings centrally. It covers the release packages (MSI and MSIX
for Windows, a pkg for macOS, winget manifests) and the managed settings
templates (Group Policy ADMX/ADML, Intune, macOS configuration profiles, Jamf
Pro, and Linux). For the CLI's network traffic, see the
[IT administrator network and proxy guide](it-admin-network.md).

## What each release ships

Every release on [GitHub Releases](https://github.com/aiandlabs/aiand-cli/releases)
carries these files, each listed with its sha256 in the release's `SHA256SUMS`:

| File | For | Installs to |
| --- | --- | --- |
| `aiand-<version>-win32-x64.msi`, `aiand-<version>-win32-arm64.msi` | Intune (Win32 or line-of-business app), Configuration Manager, Group Policy software installation, `msiexec` | `%ProgramFiles%\aiand\aiand.exe`, on the machine `PATH` |
| `aiand-<version>-win32-x64.msix`, `aiand-<version>-win32-arm64.msix` | Intune line-of-business app, `Add-AppxProvisionedPackage` | the package store; the `aiand` command through an app execution alias |
| `aiand-<version>-darwin.pkg` | Jamf Pro, Intune, other MDMs, `installer` | `/usr/local/aiand/bin/aiand` (Apple silicon and Intel in one file) |
| `aiand-policy-templates-<version>.zip` | Group Policy, Intune, Jamf Pro, other MDMs, Linux configuration management | the templates below, and this guide |
| `aiand-winget-<version>.zip` | a private winget source, or `winget install --manifest` | the winget manifests for the MSIs |

Every package holds the same prebuilt `aiand` executable, which needs no
Node.js. Users need no administrator rights to run it.

### Check a download

```powershell
(Get-FileHash .\aiand-<version>-win32-x64.msi -Algorithm SHA256).Hash
```

```bash
shasum -a 256 aiand-<version>-darwin.pkg
```

Compare the result with the line for that file in `SHA256SUMS` from the same
release.

### Signing

Packages are not code-signed yet. Signed packages will follow; until then:

- Windows SmartScreen may warn when a user opens a downloaded MSI. Silent
  installs through `msiexec`, Intune or Configuration Manager are not affected.
- App Control for Business (WDAC) allows an unsigned file only through a hash
  rule. Add a hash rule for `aiand.exe` from each release. AppLocker's default
  rules already allow everything under `%ProgramFiles%`, so the MSI install
  runs where the per-user install would be refused.
- An unsigned MSIX installs only with `Add-AppxPackage -AllowUnsigned`
  (Windows 11 24H2 and Windows Server 2025 or later) or after you sign it with
  your own certificate (below). Use the MSI elsewhere.
- macOS MDM app types that require a signed package cannot take the pkg yet.
  `sudo installer -pkg`, run by Jamf Pro policies or an MDM script, installs it.

To sign with your organisation's certificate before deploying, sign the MSI
with `signtool sign /fd SHA256 ...`. An MSIX's publisher must equal the
certificate's subject, so rebuild it with `AIAND_MSIX_PUBLISHER` set (see
`scripts/build-packages.mjs`), then sign.

## Windows: MSI

### Install

```powershell
msiexec /i aiand-<version>-win32-x64.msi /qn /norestart /l*v "%TEMP%\aiand-install.log"
```

The MSI installs for the whole machine and needs administrator rights (Intune,
Configuration Manager and Group Policy run it as SYSTEM). Public properties:

| Property | Default | Meaning |
| --- | --- | --- |
| `INSTALLFOLDER` | `%ProgramFiles%\aiand\` | Where `aiand.exe` goes. Kept on upgrade. |
| `ADDTOPATH` | `1` | `1` appends the folder to the machine `PATH`; `0` leaves `PATH` alone. Kept on upgrade. |

```powershell
msiexec /i aiand-<version>-win32-x64.msi /qn INSTALLFOLDER="D:\Tools\aiand" ADDTOPATH=0
```

A newer MSI upgrades an installed one in place. An older MSI is refused while
a newer version is installed.

### Detection rule

Use either of these in Intune (Win32 app) or Configuration Manager:

- **Registry**: `HKEY_LOCAL_MACHINE\SOFTWARE\aiand\cli`, value `Version`
  (`REG_SZ`), equals (or is at least) the package version, for example `1.0.0`.
- **MSI product code**: Intune's line-of-business app type detects the product
  code on its own. The product code changes with every version; the upgrade
  code does not (`{6F1C3B8E-2D4A-4F59-8C77-0A9E5B3D2C10}` for x64,
  `{B2E5A6D1-6E6B-4C7E-9F0C-3E5D2A8C41A2}` for arm64).

Do not detect by the file version of `aiand.exe`: it is the version of the
Node.js runtime inside it, not of the CLI.

### Uninstall

```powershell
msiexec /x aiand-<version>-win32-x64.msi /qn /norestart
```

or Settings > Apps, or the product code. Uninstalling removes the program and
its `PATH` entry. It does not remove users' sign-in or settings; run
`aiand logout --all` as each user first to remove those.

### Exit codes

`msiexec` returns the standard Windows Installer codes:

| Code | Meaning |
| --- | --- |
| `0` | Success. |
| `3010` | Success; a restart is needed to finish (not expected for this package). |
| `1641` | Success; a restart was started. |
| `1602` | Cancelled by the user. |
| `1603` | Fatal error during installation, including an attempt to install an older version over a newer one. The `/l*v` log says which. |
| `1618` | Another installation is in progress; try again later. |
| `1619` | The package could not be opened (wrong path, or a download that did not finish). |
| `1625` | Installation is forbidden by system policy. |
| `1638` | Another version of this product is already installed. |

## Windows: MSIX

The MSIX suits fleets that deploy apps as MSIX. It runs the same executable,
with these differences:

- The `aiand` command comes from an app execution alias in
  `%LOCALAPPDATA%\Microsoft\WindowsApps`, which is on each user's `PATH` by
  default.
- It installs per user. To provision it for every user of a machine:

  ```powershell
  Add-AppxProvisionedPackage -Online -PackagePath .\aiand-<version>-win32-x64.msix -SkipLicense
  ```

- File and registry writes are not virtualized, so the coding agent settings
  the CLI writes are the ones the agents read.
- The minimum is Windows 10 1809. On Windows 10 LTSC 2019 and older, and
  wherever unsigned MSIX cannot be installed, use the MSI.
- Detection: package name `aiand.cli`. Uninstall with
  `Get-AppxPackage aiand.cli | Remove-AppxPackage`, or remove it from Intune.

## Windows: winget

`aiand-winget-<version>.zip` holds manifests (`aiand.cli`) that point at the
release's MSIs. Add them to a private winget REST source, or extract the zip
and install from the folder where local manifests are allowed
(`winget settings --enable LocalManifestFiles`, an administrator setting):

```powershell
winget install --manifest .\aiand-winget-<version>
```

## macOS: pkg

### Install

```bash
sudo installer -pkg aiand-<version>-darwin.pkg -target /
```

Jamf Pro policies and MDMs that install packages run the same command. The
pkg holds one executable for Apple silicon and Intel and needs macOS 11 or
later. It installs:

| Path | What |
| --- | --- |
| `/usr/local/aiand/bin/aiand` | the CLI |
| `/etc/paths.d/aiand` | adds `/usr/local/aiand/bin` to `PATH` for login shells |
| `/usr/local/bin/aiand` | a link to the CLI, made only when nothing else is there |
| `/usr/local/aiand/uninstall.sh` | removes all of the above |

`installer` exits `0` on success and `1` on failure; the reason is in
`/var/log/install.log`.

### Detection

`pkgutil --pkg-info com.aiand.cli` prints the installed version. Jamf Pro
inventory lists the receipt `com.aiand.cli`; a smart group can match on it.

### Uninstall

```bash
sudo /usr/local/aiand/uninstall.sh
```

Users' sign-in and settings are not touched; run `aiand logout --all` as each
user first to remove those.

## Updates of a package install

A CLI installed from the MSI, MSIX or pkg does not offer updates of its own:
it leaves a file named `aiand-package.json` beside the executable, and with it
the CLI shows no update notice and never points users at the per-user
installer. Roll out a new version by deploying the new package.

## Managed settings

Managed settings are written where only administrators can write. The CLI
reads them on every run, they win over the user's own configuration, and
`aiand status` lists each locked setting with where it came from:

```text
Managed policy
SETTING        LOCKED BY
allowedAgents  HKLM\Software\Policies\aiand\cli
```

`aiand status --json` reports the same in `locks`.

### Settings

| Setting | Windows value | macOS and Linux type | What it does |
| --- | --- | --- | --- |
| `baseUrl` | `REG_SZ` | string | The ai& API endpoint for sign-in and API calls, for example `https://api.aiand.com`. Use https; leave out `/v1`. |
| `allowedModels` | `REG_MULTI_SZ` | array of strings | The model ids `aiand <agent> on` may write into a coding agent's configuration. An empty list allows none. |
| `allowedAgents` | `REG_MULTI_SZ` | array of strings | The coding agents that may be set up (`aiand <agent> on`, `aiand init`, opening an agent): `opencode`, `claude`, `codex`, `pi`, `omp`, `copilot`, `copilot-app`, `hermes`, `jouzu`, `sakana` (sessions only). An empty list blocks all setup and turns off every remaining wired agent during sync. Removing an id also makes the next `aiand sync` turn off that wired agent; explicit off and `aiand status` stay available. |
| `telemetry` | `REG_DWORD` `0` or `1` | boolean | The direct CLI has no separate automatic telemetry reporter or telemetry destination. When managed telemetry is absent or `true`, `aiand run` and `aiand chat` send optional `X-Aiand-Metrics: true` inference request metadata. A managed `telemetry: false` omits that header, without blocking inference in `aiand run` or `aiand chat`, or explicit `aiand usage` reads. A managed `telemetry: false` also sets `OPENCODE_DISABLE_MODELS_FETCH=1` for OpenCode Launcher sessions (`aiand run-agent opencode`) and already-wired bare opens (`aiand opencode`), even when discovery opt-ins are inherited. For Oh My Pi, managed `telemetry: false` makes `aiand omp on` and already-wired bare opens persist `startup.checkUpdate: false` and a `disabledProviders` list containing exactly these six managed additions: `alibaba-coding-plan`, `charm-hyper`, `commandcode`, `kilo`, `venice`, `zenmux`. Oh My Pi Launcher overlays retain those controls for every policy value, and `aiand omp off` removes only aiand-owned additions. These targeted suppressions are not a blanket block on every agent-owned connection. The unconditional Codex Statsig/OTEL shutdown (`statsig_gates = false` and `metrics_exporter = "none"`) and the Copilot launcher's `COPILOT_OFFLINE=true` safeguard remain in force when managed `telemetry` is absent, `true`, or `false`. |
| `selfUpdate` | `REG_DWORD` `0` or `1` | boolean | `0`/`false` turns update notices off; IT deploys new versions. |
| `requireClaudeSandbox` | `REG_DWORD` `0` or `1` | boolean | `1`/`true` refuses `--no-sandbox` and `--allow-project-hooks` on Claude Code session launches (`aiand claude` and `aiand run-agent claude`) before launch, naming the policy source (project hooks run outside the Bash sandbox), keeps `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` on even if the user's Claude Code settings set `"0"`, and filters the inherited environment as described below. `0`/`false` or absent allows both flags and user-level `"0"`, and does not filter the inherited environment. Launches without those flags are not blocked, including on hosts without sandbox support. Does not cover other agents, and does not add an aiand sandbox to plain `claude` after `aiand claude on`. |
| `downloadMirror` | `REG_SZ` | string | The `https://` base URL that `install.sh` and `install.ps1` download release files from (for example `https://artifactory.example.com/artifactory/github-aiand-cli/releases`), with no credentials, query or fragment. |
| `proxyPac` | `REG_SZ` | string | The PAC file URL every request is routed by (for example `https://proxy.example.com/proxy.pac`), or `auto` for WPAD. Ignored while `HTTPS_PROXY` or `HTTP_PROXY` is set. |
| `verbosity` | `REG_SZ` | string | Default detail level for model-policy notices, `aiand status`, and `aiand sync`: `quiet`, `normal`, or `verbose`. Overridden by `--verbose`/`--quiet` flags and `AIAND_VERBOSITY`. |
| `language` | `REG_SZ` | string | Default CLI display language (`en` or `ja`). Commands, flags, exit codes, and `--json` keys stay English. Overridden by `--lang` and `AIAND_LANG`. |

#### Claude Code inherited-environment filtering

With `requireClaudeSandbox: true`, one-session Claude Code launches through
`aiand claude` and `aiand run-agent claude` (including the `claude-code` alias)
inherit only an operational allowlist. The filter runs before aiand applies the
adapter's session launch values, so the temporary Claude Code settings still
supply the intended routing and authentication and `CLAUDE_CONFIG_DIR` keeps the
launcher and child on the same settings. Names match exactly on POSIX and
case-insensitively on Windows; only string-valued entries are copied.

The common allowlist is:

```text
PATH HOME USER LOGNAME SHELL LANG LC_ALL LC_MESSAGES TERM COLORTERM NO_COLOR
TMPDIR TEMP TMP TZ CLAUDE_CONFIG_DIR
HTTPS_PROXY https_proxy HTTP_PROXY http_proxy ALL_PROXY all_proxy
NO_PROXY no_proxy NODE_USE_ENV_PROXY NODE_USE_SYSTEM_CA NODE_EXTRA_CA_CERTS
AIAND_SYSTEM_CA
```

Managed sessions also keep these settings when the values meet the following conditions.

- `EDITOR`, `VISUAL` and `PAGER` accept common tool names such as `code --wait`, `vim` and `less -R`. Shell expressions and relative paths are dropped. On POSIX, the executable can also be under `/bin`, `/usr/bin` or `/usr/local/bin`.
- `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `XDG_CACHE_HOME` must be absolute. Keep them and the tool directories on `PATH` outside the project and Git work trees. The filter drops missing tool directories and on POSIX also drops world-writable ones. Administrators should supply a trusted `HOME` and `PATH`.
- On POSIX, `SSL_CERT_FILE` and `SSL_CERT_DIR` accept one system location under `/etc/ssl`, `/etc/pki`, `/usr/share/ca-certificates` or `/usr/local/share/ca-certificates`.

Windows additionally allows:

```text
USERPROFILE HOMEDRIVE HOMEPATH COMSPEC PATHEXT APPDATA LOCALAPPDATA PROGRAMDATA
SystemRoot SystemDrive WINDIR OS PROCESSOR_ARCHITECTURE
NoDefaultCurrentDirectoryInExePath
```

This is inherited-environment filtering for those one-session launches, not an
isolated home and not a host-wide filesystem or network boundary. Descendants
can create new variables and can read data by absolute path where the existing
sandbox permits it. Other agents, already-wired opens, and permanent wiring
through `aiand claude on` are unchanged, as are launches when the setting is
absent or false.

A setting that is absent is not managed. Every string must be non-empty, with
no spaces around it.

`aiand status` reports every setting above as locked as soon as it is set: the
CLI enforces all ten settings, and `install.sh` / `install.ps1` read
`downloadMirror` directly from the same administrator-owned locations.

### Upgrade clients before adding a new agent

Add `sakana` to `allowedAgents` only after every target device recognizes it.
Older clients reject the entire list if an ID is unknown, blocking setup and
launch for all agents. The sample profiles keep the previous list for this reason.

### Removing an agent from `allowedAgents`

Removing an agent id from `allowedAgents` both prevents new setup and retires existing ai& wiring on the next `aiand sync`. Sync turns the denied wired agent off automatically, before any picker pruning or model reconciliation, without requiring `--yes`, a confirmation prompt, or a model replacement. With an empty list, this applies to every wired agent. Removal is subtractive and ownership-aware: sync calls the same teardown as explicit `aiand <agent> off`, leaving unrelated user-owned settings in place rather than restoring a snapshot.

`aiand sync --check` and `aiand sync --dry-run` are read-only for this lifecycle and preview the action as `would-turn-off`. Check exits non-zero for the denied wiring; dry-run exits zero with `compliant: false`. Successful teardown during a real sync is reported as `turned-off`. If an adapter refuses or fails teardown, sync reports a visible per-agent error, continues processing other agents, and the real sync exits non-zero with `compliant: false`. `--force` forwards to the adapter's usual off guard so it can bypass an app quit guard; unforced guard refusals write nothing.

Explicit `aiand <agent> off` and `aiand <agent> status` remain available under every agent allowlist, including after an agent has been removed or the list has become empty.

### Bad policy stops the CLI

A policy the CLI cannot read, or one with an unknown setting, a value of the
wrong type, or a blank entry, stops every command with a message naming the
policy location and the setting, for example:

```text
Managed policy "HKLM\Software\Policies\aiand\cli" has an invalid "allowedAgents" setting.
```

The CLI never ignores policy it cannot understand. Fix the policy, and the
next command runs.

### Where the CLI reads them

| OS | Location | Precedence |
| --- | --- | --- |
| Windows | `HKLM\Software\Policies\aiand\cli`, then `HKCU\Software\Policies\aiand\cli` | Machine wins over user, setting by setting. |
| macOS | User: `/Library/Managed Preferences/<username>/com.aiand.cli.plist`; device: `/Library/Managed Preferences/com.aiand.cli.plist` (domain `com.aiand.cli`) | Device wins over user, setting by setting. Each file must be a regular file owned by root. |
| Linux | `/etc/aiand/policy.json` | Must be a regular file owned by root. |

In the macOS user path, `<username>` is replaced with the effective OS
account's username, not an environment variable or a home-directory basename.
The CLI reads the user plist first and the device plist second. When both
contain a setting, the device value and source path win, including an explicit
`false` or an empty list. Settings present in only one file survive with that
file's path as their source, so `aiand status` and `locks` identify the exact
plist responsible for each lock.

### Group Policy

1. From `aiand-policy-templates-<version>.zip`, copy `windows/aiand.admx`,
   `windows/en-US/aiand.adml` and `windows/ja-JP/aiand.adml` into the central
   store, keeping the language folders:
   `\\<domain>\SYSVOL\<domain>\Policies\PolicyDefinitions\`. For a single
   machine, copy them into `%SystemRoot%\PolicyDefinitions\` instead.
2. In the Group Policy Management Editor, open **Computer Configuration**
   (or **User Configuration**) > **Policies** > **Administrative Templates** >
   **ai&** > **ai& CLI**.
3. Set each policy. Lists take one entry per line, with no blank lines.

### Intune (Windows)

Either route writes the same registry values.

**Imported administrative templates.** In the Intune admin center, go to
**Devices** > **Configuration** > **Import ADMX**, and upload `aiand.admx` with
`en-US/aiand.adml`. Then create a profile from **Templates** >
**Imported Administrative templates** and set the **ai& CLI** policies.

**Custom profile (OMA-URI).** `windows/intune-custom-profile.json` is a
Microsoft Graph `windows10CustomConfiguration`. It ingests the ADMX and sets
every policy. Edit the values first (remove the settings you do not manage),
then create it with Microsoft Graph PowerShell:

```powershell
Connect-MgGraph -Scopes DeviceManagementConfiguration.ReadWrite.All
Invoke-MgGraphRequest -Method POST `
  -Uri https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations `
  -Body (Get-Content .\windows\intune-custom-profile.json -Raw) -ContentType application/json
```

Each policy's OMA-URI is
`./Device/Vendor/MSFT/Policy/Config/aiand~Policy~aiand~aiandCli/<setting>`
(`./User/...` for user scope). Its value is `<enabled/>` or `<disabled/>` for
`telemetry`, `selfUpdate` and `requireClaudeSandbox`, and `<enabled/><data id="<setting>" value="..."/>`
for the others; separate list entries with `&#xF000;`.

### Configuration Manager and scripts

Deploy the settings with Group Policy or Intune where you can. Otherwise a
Configuration Manager configuration item, or any script run as an
administrator, can write the values directly:

```powershell
reg add HKLM\Software\Policies\aiand\cli /v allowedAgents /t REG_MULTI_SZ /d "claude\0opencode" /f
reg add HKLM\Software\Policies\aiand\cli /v telemetry /t REG_DWORD /d 0 /f
reg add HKLM\Software\Policies\aiand\cli /v verbosity /t REG_SZ /d "normal" /f
reg add HKLM\Software\Policies\aiand\cli /v language /t REG_SZ /d "en" /f
```

### macOS: configuration profile

`macos/com.aiand.cli.mobileconfig` is a device-scope profile with a payload
for the `com.aiand.cli` domain. Edit it first: remove the keys you do not
manage, and replace the sample model id. Then:

- **Jamf Pro**: upload it under **Computers** > **Configuration Profiles**, or
  build the profile in **Application & Custom Settings** with **Custom Schema**,
  domain `com.aiand.cli`, and the schema `macos/com.aiand.cli.jamf.json`.
- **Intune**: **Devices** > **macOS** > **Configuration** > **Templates** >
  **Custom**, deployment channel **Device channel**, with the `.mobileconfig`.
  Or use a **Preference file** profile with `macos/com.aiand.cli.plist`.
- **Other MDMs**: any custom profile or custom settings payload for the
  `com.aiand.cli` domain, at device (computer) level.

For user-scope managed preferences, deliver the same `com.aiand.cli` domain to
the user plist above. The shipped `.mobileconfig` remains a device-scope
profile for the existing device plist; these instructions do not add a
User-scope mobileconfig.

### Linux

Write `/etc/aiand/policy.json` as root, mode `0644`, with one JSON object:

```json
{
  "baseUrl": "https://api.aiand.com",
  "allowedAgents": ["claude", "opencode"],
  "telemetry": false,
  "verbosity": "normal",
  "language": "en"
}
```

`linux/policy.schema.json` is its JSON Schema, for checking the file in
configuration management before it ships.
