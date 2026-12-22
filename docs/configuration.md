# Configuring aiand

**English** | [日本語](configuration.ja.md)

## Configuration

```bash
aiand config                                     # current settings
aiand config set model amazon-fmr/ergo
aiand config set verbosity quiet                 # quiet, normal, or verbose
aiand config set language ja                     # en or ja
aiand config profiles                            # list profiles
aiand config use work                            # switch profile
aiand config path                                # where the files are
```

Settings live in `~/.config/aiand/config.json` (or under `$XDG_CONFIG_HOME`).
Credentials are kept in a separate file, so the config is safe to share.

Profiles keep separate sign-ins, so `--profile work` and `--profile personal`
can use different organizations at the same time.

Flags win over environment variables, which win over the stored profile.

A stored sign-in only works against the endpoints it was issued by. If
`--base-url`, `AIAND_BASE_URL`, `AIAND_AUTH_URL` or `aiand config set` point
somewhere else, the CLI refuses to send the stored key (exit 2) rather than hand
it, or its refresh token, to that host. Sign in for the other endpoint on its
own profile: `aiand login --profile staging --base-url <url>`. `AIAND_API_KEY` is
not stored, so it goes wherever you point it.

| Variable | Effect |
| --- | --- |
| `AIAND_API_KEY` | Use this key; no login, nothing stored |
| `AIAND_PROFILE` | Profile to use |
| `AIAND_BASE_URL` | API endpoint (default `https://api.aiand.com`) |
| `AIAND_AUTH_URL` | Sign-in endpoint, if different from the API |
| `AIAND_CONFIG_DIR` | Where config and credentials live |
| `AIAND_HOME` | Home directory to find agent configs in (for example your Windows home from WSL) |
| `AIAND_KEY_STORAGE` | `keychain` (macOS and Linux only), `dpapi` (Windows only), `file`, or `plaintext` |
| `AIAND_SECRET_STORE_MASTER_KEY` | Supplies the file tier's key from outside the config folder, instead of `secret-store.key` beside the ciphertext. Exactly 64 hex characters (a 32-byte AES-256 key, for example `openssl rand -hex 32`); anything else is an error. Keep it set for every run: without it, or with a different value, the stored key cannot be decrypted |
| `AIAND_NO_BROWSER=1` | Never open a browser; print the sign-in link instead |
| `AIAND_ALLOW_GIT_TRACKED=1` | Let `on` write the key into an agent config that sits inside a git repository (a Stow or chezmoi link into your dotfiles); refused otherwise, gitignored or not. Gitignore the file and set this variable |
| `AIAND_WIPE_OUTSIDE_HOME=1` | Let `logout --all` delete an `AIAND_CONFIG_DIR` outside your home directory |
| `AIAND_UPDATE_CHECK=0` or `NO_UPDATE_CHECK=1` | Turn off the update notice (it is also off when `CI` is set) |
| `AIAND_DEBUG=1` | Show details that are normally hidden, such as why a file could not be restricted to your account |
| `AIAND_LANG` | Display language override (`en` or `ja`); see [language.md](language.md) |
| `AIAND_VERBOSITY` | Compliance and drift output verbosity (`quiet`, `normal`, or `verbose`); see [models-and-policy.md](models-and-policy.md) |
| `AIAND_SYSTEM_CA=0` | Stop the CLI from adding the OS certificate store itself and passing it to launched agents |
| `NO_COLOR` | Turn off color |

The installers read their own variables (`AIAND_VERSION`, `AIAND_DIR`,
`AIAND_NO_MODIFY_PATH`): see the top of `install.sh` and `install.ps1`.

### Config file location contract

The directory rows below are in precedence order. A non-empty `AIAND_CONFIG_DIR`
is used verbatim; otherwise a non-empty `XDG_CONFIG_HOME` selects
`$XDG_CONFIG_HOME/aiand`; otherwise the OS home directory selects
`~/.config/aiand` (Windows: `%USERPROFILE%\.config\aiand`). `<config-dir>` means
the selected directory, and `~` means the OS home directory.

| Contract key | Path | Description |
| --- | --- | --- |
| `config-dir.override` | `$AIAND_CONFIG_DIR` | Explicit override, used verbatim when non-empty |
| `config-dir.xdg` | `$XDG_CONFIG_HOME/aiand` | XDG config directory plus `aiand` |
| `config-dir.home` | `~/.config/aiand` | Home-directory fallback |
| `config-file` | `<config-dir>/config.json` | Stored settings |
| `credentials-file` | `<config-dir>/credentials.json` | Credential metadata |
| `managed-policy.linux` | `/etc/aiand/policy.json` | Linux system managed policy |
| `managed-policy.macos` | `/Library/Managed Preferences/com.aiand.cli.plist` | macOS system managed policy |
| `managed-policy.windows-user` | `HKCU\Software\Policies\aiand\cli` | Windows per-user managed policy |
| `managed-policy.windows-machine` | `HKLM\Software\Policies\aiand\cli` | Windows per-machine managed policy |
| `managed-policy.macos-user` | `/Library/Managed Preferences/<username>/com.aiand.cli.plist` | macOS user-scope managed policy; `<username>` is the effective OS account name, not an environment variable or home-directory basename; device policy at the unchanged `managed-policy.macos` path wins setting by setting on overlaps |

`credentials.json` contains credential metadata, not a promise about where the
selected storage tier keeps secret material.

Every key/path pair above is stable until 2.0. New rows may be added, but
removing a row or changing an existing key or path requires a new major version.
Descriptions are documentation, not contract keys. Unlisted cache, lock,
temporary, storage-tier, and other internal filenames are experimental
implementation details and are not covered by this contract. This contract does
not freeze per-agent managed files or installer paths. Managed-policy setting
names, value shapes, and precedence are experimental and outside this location
contract; this contract does not stabilize the managed-policy schema.

## Behind a corporate proxy

Every host the CLI, its installers and each coding agent it sets up contact,
with what each is for and how to turn the optional ones off, is in the
[IT administrator network and proxy guide](it-admin-network.md), along with
browser-sign-in loopback callbacks and proxy relaunch behavior. The same list is
machine-readable in [`docs/network-egress.json`](network-egress.json). For
AppLocker, App Control for Business, PowerShell Constrained Language Mode and
redirected profiles, see the
[IT administrator guide for managed Windows PCs](it-admin-windows.md).

The CLI sends its requests through `HTTPS_PROXY` or `HTTP_PROXY` when either is
set. It honours `NO_PROXY`.

When neither is set, the CLI uses the proxy your system settings name: the
Windows proxy settings (including a PAC file from Group Policy, and automatic
detection through WPAD), the macOS proxy settings, or GNOME's on Linux. Set
`AIAND_PROXY_PAC` to a PAC URL (or `auto` for WPAD) on any other system. A
proxy that asks for your Windows sign-in (NTLM or Kerberos) gets it without a
password prompt; on macOS and Linux a Kerberos ticket is used. Proxies named by
a PAC discovered through WPAD over unauthenticated HTTP get no automatic
sign-in; sign-in behavior for explicitly configured proxies and PAC files is
unchanged. For a proxy that wants a user name and password, set
`AIAND_PROXY_USERNAME` and
`AIAND_PROXY_PASSWORD`. `AIAND_SYSTEM_PROXY=0` turns this off. Open a coding
agent with `aiand <agent>` on such a network, so its requests go the same way.

It trusts certificates installed in the operating system's certificate store,
with or without a proxy. A network that inspects HTTPS with a company
certificate works when that certificate is installed there.

If the company certificate is not in the system store, set
`NODE_EXTRA_CA_CERTS` to a PEM file that contains it.

Coding agents the CLI opens read the same proxy variables and are given the
store as well. The [IT administrator guide](it-admin-network.md) has each
agent's support for each kind of proxy; which agents trust the store when
started directly, and what the installers need, is in the
[company root certificate guide](it-admin-certificates.md).

Node 22.21 or later is required.
