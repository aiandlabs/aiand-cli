# Support Policy

**English** | [日本語](SUPPORT.ja.md)

## Release channels

`@aiand/cli` publishes two channels; see [docs/release-channels.md](docs/release-channels.md)
for install, update, and verification details.

| Channel | npm dist-tag | Branch | Intended use |
| --- | --- | --- | --- |
| stable | `latest` | `release/<major>.x` | Production and enterprise deployments |
| next | `next` | `main` | Previews and upcoming fixes before release |

## Support window

Each major release line (`release/<major>.x`, starting with `release/1.x`)
receives bug fixes and security fixes for **6 months after the next major
version is released**.

- During a line's support window, fixes land on `main` first and are backported
  to `release/<major>.x`.
- When a newer major version becomes `latest`, fixes for the previous supported
  major publish under the npm dist-tag `latest-<major>` (for example,
  `latest-1`) so `npm install -g @aiand/cli` never downgrades users.
- Pre-1.0 releases (`0.x`) do not receive backports; upgrade to `1.x`.

## Compatibility promise

Within a major version (`1.x`), the documented CLI surface is frozen:

- commands and subcommands
- documented flags and environment variables
- `--json` output fields and shapes
- documented exit codes
- configuration and credential file locations

New commands, flags, `--json` fields, and exit codes may be added in minor
releases. Removing or changing existing behavior requires a new major version.

## Supported platforms and runtimes

- **Operating systems:** macOS, Linux, and Windows (including arm64 and x64
  native packages where published).
- **Node.js:** Node 22.21 or newer for npm and source installs (prebuilt
  installers and enterprise packages bundle their own runtime), tracking
  upstream active LTS and Current releases.
- **Coding agents:** versions covered by the repository's automated
  compatibility and contract checks.

When an upstream coding-agent update breaks CLI integration, the maintainers
target a fix on the `next` channel within **2 working days** and on `latest`
within **5 working days**.

## Getting help

- **CLI bugs and feature requests:** open an issue at
  [github.com/aiandlabs/aiand-cli/issues](https://github.com/aiandlabs/aiand-cli/issues).
  Include `aiand --version`, your OS, and the relevant output (with credentials
  redacted).
- **Security vulnerabilities:** report privately through
  [GitHub Security Advisories](https://github.com/aiandlabs/aiand-cli/security/advisories/new).
  Do not open a public issue; see [SECURITY.md](SECURITY.md).
- **Account, billing, and API gateway support:** use the ai& console at
  [console.aiand.com](https://console.aiand.com) or the documentation at
  [docs.aiand.com](https://docs.aiand.com).
