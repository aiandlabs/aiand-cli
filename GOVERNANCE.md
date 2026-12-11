# Governance

**English** | [日本語](GOVERNANCE.ja.md)

`@aiand/cli` is an open-source project maintained by ai& Labs (`aiandlabs`)
under the Apache-2.0 license.

## Roles

- **Maintainers** set project direction, triage issues and pull requests,
  decide backports to `release/<major>.x`, coordinate security advisories, and
  cut releases.
- **Code Owners** review changes to security-sensitive and release-critical
  paths listed in [`.github/CODEOWNERS`](.github/CODEOWNERS), including
  authentication and credential storage (`src/auth/`, `src/secrets.ts`,
  `src/config.ts`, `src/config-files.ts`), installers (`install.sh`,
  `install.ps1`), package manifests (`package.json`, `package-lock.json`),
  release tooling (`scripts/release.mjs`), and CI workflows (`.github/`).
- **Contributors** are anyone who submits issues, pull requests,
  documentation, or testing feedback. See [CONTRIBUTING.md](CONTRIBUTING.md)
  and [THANKS.md](THANKS.md).

## Decision making and review gates

- All changes to `main` and `release/*` land through pull requests; direct
  pushes and force-pushes are disabled on protected branches.
- Required CI checks (lint, tests, coverage floor, installer checks, and
  protected-path verification) must pass before merge.
- Changes matching [`.github/CODEOWNERS`](.github/CODEOWNERS) require
  code-owner review before merge.
- If a merged change breaks `main`, the default action is to revert rather
  than fix forward.

## Releases and backports

- **Stable releases (`latest`):** prepared via `scripts/release.mjs`, merged
  through a release pull request, tagged (`v<version>`), and published from
  `.github/workflows/publish.yml` with npm provenance. Publishing to `latest`
  requires approval from a second maintainer in the repository's `release`
  environment.
- **Next channel (`next`):** built automatically from `main` after CI passes;
  see [docs/release-channels.md](docs/release-channels.md).
- **Backports:** fixes for a supported major release line land on `main` first.
  A maintainer marks eligible pull requests with `backport-<major>.x` (for
  example, `backport-1.x`), which opens an automated backport pull request
  against `release/<major>.x` subject to the same CI checks.

## Security response

Vulnerability reports are handled privately by maintainers through GitHub
Security Advisories in accordance with [SECURITY.md](SECURITY.md). Coordinated
fixes ship on the latest supported release lines per [SUPPORT.md](SUPPORT.md).
