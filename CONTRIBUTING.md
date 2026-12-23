# Contributing

Node 22.21+, TypeScript, plain `tsc`, zero runtime dependencies. Domain
vocabulary lives in [CONTEXT.md](CONTEXT.md); use its terms in code, docs,
and commit messages.

## Discuss changes before opening a PR

For a small, self-contained fix, open a PR with the user impact and a focused
regression test. Check open issues and PRs first, and link any related work.
If there is an active PR for the same behavior, add your evidence there so
the maintainers can coordinate the changes.

For changes that touch sign-in, agent wiring, release and installer behavior,
or CI, start with an issue so maintainers can agree on scope and rollout.
If two fixes are independently useful, send separate PRs. In the PR
description, list the checks you ran and name other open PRs that overlap or
need to land first. Store any video or log evidence with its test conditions
and use synthetic data or redact credentials before sharing it.

If you suspect a security issue, report it through [SECURITY.md](SECURITY.md)
before opening a public issue or PR.

## Build from source

```bash
npm ci
npm run build
node dist/index.js --help    # or `npm link` to put `aiand` on PATH
```

The installers install verified npm releases
([ADR 1](docs/adr/0001-installers-verify-npm-release.md)), but they can
build from a checkout for development. Run one from inside a checkout
(`bash install.sh`), or point `AIAND_SOURCE` at a local path or
`https://github.com/aiandlabs/aiand-cli` (other remotes are refused), e.g.
`AIAND_SOURCE=$PWD bash install.sh`. Such a build is unverified, and the
installer labels it that way.

To run the CLI against a local gateway, point a profile at it. Base URLs must
be `https`, except `http` on loopback:

```bash
aiand config set api-url http://127.0.0.1:8080
aiand config set auth-url http://127.0.0.1:8080
```

## Checks

```bash
npm ci
npm run lint                        # tsc build + biome check + knip (unused code/deps)
npm run fix                         # apply Biome's safe fixes and formatting
npm test                            # builds, then full node:test suite (capped local concurrency)
npm run test:unit                   # builds, then runs in-process unit tests only (~24s locally)
npm test -- test/args.test.mjs      # run one test file through test/setup.mjs
npm run test:coverage               # full suite, fails below the coverage floor
npm run check:dist                  # asserts on the built binary
npm run check:public                # repository hygiene checks
node scripts/e2e.mjs                # agent-adapter and uninstall changes
node scripts/sakana-smoke.mjs       # with Sakana Code on PATH, test both shell modes against a local gateway
node scripts/install-behavior.mjs   # install.sh / install.ps1 changes
node scripts/policy-metaharness/run.mjs  # 4-phase policy metaharness across the 8 agents with persistent CLI setup
```

### Writing Japanese strings (`msg(en, ja)`)

User-facing terminal copy uses `msg(en, ja)` from `src/cli/i18n.ts` so English
and Japanese stay in sync with zero runtime dependencies:

- Keep commands, agent IDs, aliases, flags, config paths, exit codes, and all
  `--json` keys and enum values in English across locales.
- Provide concise, natural Japanese alongside every new user-facing notice,
  prompt, or help block.
- Keep `docs/*.md` and `docs/*.ja.md` in structural parity (matching heading
  counts per level and fenced code blocks); `test/docs-parity.test.mjs`
  enforces this in CI.

`npm test` preloads `test/setup.mjs`, which keeps the run off your machine:
no browser opens, the OS keychain is stubbed out, and `fetch` to anything but
loopback fails as if offline. Run test files through
`npm test -- <file>` (or `node --import ./test/setup.mjs --test <file>`), not bare
`node --test`. Outside CI, `scripts/run-tests.mjs` caps `--test-concurrency` at
`min(4, floor(cpus / 2))` so subprocess-heavy tests do not peg every core; set
`AIAND_TEST_CONCURRENCY=auto` (or a number) or pass `--test-concurrency` to
override. Use `npm run test:unit` for quick local iteration (in-process unit
tests without CLI/gateway subprocesses; `npm test` and `npm run test:coverage`
always run the full suite).

## Live gateway runs

Two scripts talk to the real gateway with a real key and spend a few cents of
credit per run. Both keep every bit of state in a fresh temp directory and
stub the OS keychain, so they are safe on a workstation.

- `test/e2e-live.test.mjs` runs inside `npm test` when `AIAND_API_KEY` is set
  and `opencode` is on PATH: `aiand opencode on`, then a real `opencode run`.
- `scripts/sbx-test.mjs` is the full command matrix: pasted-key sign-in,
  `whoami`, `status`, `run`, `models`, `logs`, `usage`, `orgs`, `config`,
  logout, `on`/`status`/`off` for every agent, `restore --force`, `init`, and
  the `run-agent` launcher.

```bash
npm run build
export AIAND_API_KEY=sk-…
node scripts/sbx-test.mjs dist/index.js   # full live matrix
node scripts/sbx-test.mjs --smoke         # offline subset, no key or network
node scripts/sbx-test.mjs --plan          # list the checks and exit
```

To run the matrix in a throwaway box instead, copy `dist`, `package.json`,
`CHANGELOG.md`, and `scripts/sbx-test.mjs` in and run the same command, for
example `docker run --rm -e AIAND_API_KEY -v "$PWD:/work" -w /work node:22-slim
node scripts/sbx-test.mjs dist/index.js`. `scripts/contree-e2e.sh` does the
same in a ConTree microVM.

## CI

The coverage floor (`--test-coverage-*` in `package.json`'s `test:coverage`)
sits just under the current numbers, measured without `AIAND_API_KEY`. Raise it
when coverage goes up; never lower it to land a change.

- `build`: lint, `npm run test:coverage`, `scripts/e2e.mjs`, `scripts/pi-smoke.mjs`
  (a real pinned Pi validating the config aiand generates and a headless
  `--print` round-trip through the loopback double — the schema-drift
  tripwire for Pi's pre-1.0 models.json), `scripts/omp-smoke.mjs` (the same
  round-trip for Oh My Pi's YAML), `scripts/copilot-smoke.mjs` (a real pinned
  Copilot CLI accepting the providers.json `on` generates and a headless `-p`
  round-trip, including provider-qualified selection of a slashed catalog
  id), the offline `sbx-test.mjs --smoke`, `check:dist`, and `check:public`.
  This job holds no key.
- `live-opencode`: `test/e2e-live.test.mjs`, a real pinned OpenCode routed
  through the gateway with the `AIAND_API_KEY` secret. It runs on pushes to
  main and on pull requests from branches of this repository.
- `live`: the full `sbx-test.mjs` matrix against the real gateway, on the same
  events. Fork pull requests get no secrets and skip it.
- `installer` / `installer-windows`: a real install into an isolated home on
  Ubuntu and Windows, `scripts/install-behavior.mjs`, and uninstall.
- `packages` (`windows` x64/arm64, `macos`): builds and install-tests the MSI,
  MSIX, macOS pkg, winget manifests, and policy templates with managed policy
  applied.
- Policy verification metaharness (`scripts/policy-metaharness/run.mjs`):
  verifies clean launch, config drift, managed policy, and offline fail-closed
  behavior across the 8 coding agents with persistent CLI setup against a strict egress double
  (also supports `--live-binaries` against real agent binaries).
- Nightly real-binary compatibility audits (`claude-contract.yml`,
  `opencode-codex-nightly.yml`, `copilot-nightly.yml`, `omp-nightly.yml`,
  `pi-jouzu-model-audit.yml`, `hermes-nightly.yml`): verify `stable`, `latest`,
  and `next` upstream agent releases against `aiand`.
- `npm audit` (daily, not per PR): advisories and registry signatures for the
  installed toolchain.

A job that holds the key runs no third-party install code that it doesn't
need, and ci.yml says, at each such step, why the code that does run there
is acceptable. Keep it that way when adding a step.

Within a job there is no boundary between a step and the next. On a hosted
runner, code that runs in one step (the Hermes installer and the packages it
pulls, the pinned `opencode-ai`) has passwordless sudo, a writable tool
cache and readable `/proc/*/environ`, so no arrangement of step file commands
(`GITHUB_ENV`, `GITHUB_PATH`, `BASH_ENV`) or step-level `env:` keeps a later
step's key from it. What bounds the damage is what the job holds: the
`AIAND_API_KEY` secret is a CI-only key with low credit that is cheap to
revoke, no other secret is in a job that holds it, and `GITHUB_TOKEN` is
read-only. Keep those three true, and don't describe a step arrangement as
protecting the key.

Security reports go through GitHub Security Advisories; see `SECURITY.md`.

## Credit

Every outside contribution gets credit: code, bug reports, testing, and ideas
all count. You're listed in [THANKS.md](THANKS.md) after your first merged PR,
and release-note entries for your work end with `(#<pr>, thanks @<handle>)` in
the note text, so the generated changelog retains your credit.

Maintainers: add first-time contributors to THANKS.md when merging. Keep them
as commit authors; if you rework their change, add a `Co-authored-by:`
trailer, and credit a bug report with `Reported-by:`.

## Releasing

A pushed `v<version>` tag publishes a release to npm's `latest`. Every merge to
main that passes CI publishes a build to npm's `next`
([release channels](docs/release-channels.md)). Each ordinary PR adds one `changes/<issue-or-pr>-<slug>.md` note and does not edit
`CHANGELOG.md`. Use one or more `### Added`, `### Changed`, `### Fixed`, and
`### Removed` headings with at least one `- ` release-note entry and no other
headings. Released sections are never edited.

```bash
npm run release -- prepare patch   # or minor, major, x.y.z
# review and merge the release/v<version> PR, wait for CI on main
npm run release -- tag
```

`prepare` runs from an up-to-date main (or `release/<major>.x`, below): it bumps `package.json`, generates and
dates `[<version>] - <date>` from the notes plus the legacy `[Unreleased]` body
during the transition, leaves a fresh empty `[Unreleased]` above it, and
consumes exactly the note files it read. Released sections remain immutable.
It then runs the checks and opens a release PR containing both the generated
section and the consumed-note deletions. `tag` refuses unless the branch is
clean, at its origin, and has a successful CI run, then pushes the tag.

`publish.yml` has a build job and a publish job. The build job checks the same
things again (tag matches `package.json`, commit on main or the matching
`release/<major>.x` with a successful CI run, no complete GitHub release yet),
runs the checks, and packs the tarball once. It has read access only and no
publish credential. The publish job waits for the `release` environment's
approval, downloads that tarball, and stops unless its sha256 and sha512 match
what the build job reported. It then publishes exactly that tarball to npm,
waits until npm serves the same sha512, and creates the GitHub release with
that version's changelog section as its notes and `SHA256SUMS`, `install.sh`,
`install.ps1`, the prebuilt executables, the Windows MSI/MSIX and macOS pkg
installers, `aiand-policy-templates-<version>.zip`, `aiand-winget-<version>.zip`,
and the per-platform offline bundles (`SHA256SUMS.offline`) as assets. The
installers refuse a release with no `SHA256SUMS`, so don't create or edit a
release by hand.

If a run dies after `npm publish` (npm slow to serve the version, or the
release step failing), re-run the workflow. A version already on npm with no
complete GitHub release resumes: it publishes nothing, requires npm to serve
the very tarball the first run packed (sha512), waits up to about ten minutes
for that, and creates the release. Those bytes are not re-packed: the first run
uploads the tarball to the draft release, tagged with its commit, before it
publishes, and a resume downloads it from there. Only a resume reuses it: a
first run always takes the build job's tarball, and if the draft release
already holds a tarball of that name it has to be byte-identical to it, or the
run stops and says so. (Delete the asset from the draft release, after
finding out who attached it, to go on.) The release is published only when the
draft holds the validated release manifest (tarball, `SHA256SUMS`, `install.sh`,
`install.ps1`, prebuilt executables, enterprise packages, policy/winget zips,
and offline bundles);
any other asset on it stops the run before anything is published, and the
error names what to remove with `gh release delete-asset`. The workflow also pins an exact
Node version, so a later run packs on the same toolchain; bump it deliberately.
A tag moved after the publish stops the run. It stops, as before, once the release exists
with its `SHA256SUMS`.

### Builds of main (`next`)

Each push to main runs the same build job, which first waits (up to an hour)
for CI to pass on that commit, then sets the version to
`<next patch>-next.<commit time>.g<short sha>` in the copy it packs
(`node scripts/release.mjs next-version`; nothing is committed). The
`publish-next` job checks the tarball the same way, publishes it with
`--tag next` and provenance, and waits until npm serves it (holding only
`contents: read` + `id-token: write`, never `contents: write`). Once npm
serves those bytes, a separate `publish-next-manifest` job (with no OIDC
token and no `npm install`) points the rolling `next` prerelease on GitHub
at it: one `SHA256SUMS` naming that tarball, which `install.sh --channel next`
checks against npm. A re-run of an
older commit never moves `next` backwards.

Builds of main publish only while the repository variable `PUBLISH_NEXT` is
`true` (see Settings outside the repository); otherwise a push to main skips
the Publish workflow's jobs.

`publish-next` runs in the GitHub environment `next`, which has no required
reviewers. Main already takes a reviewed pull request, so a second approval on
every merge would add a click but no review. What keeps a branch from
publishing is that `next` accepts deployments from `main` only, and npm's
trusted publisher for it names that environment.

### Maintenance branches and backports

Fixes for an older major version are released from `release/<major>.x`, for
example `release/1.x`. Run `prepare` and `tag` there as on main: `prepare`
opens the release PR against that branch, and a branch only releases its own
major. When npm's `latest` is already a newer major, the release goes out as
`latest-<major>` and is not marked as the latest GitHub release.

To bring a change on main to `release/1.x`, add the `backport-1.x` label to its
PR, before or after it merges. `backport.yml` cherry-picks the merge commit
(or the squashed commit, or each rebased commit) onto a new branch
`backport/1.x/pr-<number>` and opens a PR into `release/1.x`. It never checks
out or runs PR code. For a rebase or a squash it compares patches with the PR's
commits, and when the commits on main match neither, it picks nothing and
comments on the original PR. On a conflict it comments there too, with the
steps to do it by hand. A PR the bot opens starts no workflows, because it was
opened with `GITHUB_TOKEN`: close and reopen it to start CI.

### Settings outside the repository

The publish job runs in the GitHub environment `release`, and the `next` job in
the environment `next`. The installers'
two-party check (npm and the GitHub release,
[ADR 1](docs/adr/0001-installers-verify-npm-release.md)) only holds when these
are set, and none of them can be set from a file in this repository. Someone
with admin rights sets them once:

- [ ] GitHub, Settings, Environments, `release`: required reviewers (not only
      the person who pushes the tag); deployment branches and tags: selected
      tags, pattern `v*`, no branches.
- [ ] GitHub, Settings, Environments, `next`: no required reviewers;
      deployment branches and tags: selected branches, `main` only, no tags.
- [ ] npm, `@aiand/cli`, Settings, Trusted Publisher: repository
      `aiandlabs/aiand-cli`, workflow `publish.yml`, environment `release`.
      Allow direct publishing with `npm publish` on it, as for `next` below:
      the stable job runs `npm publish`, and an entry made without that
      choice allows only `npm stage publish`. Then, under Publishing access, choose "Require two-factor
      authentication and disallow tokens", and delete the `NPM_TOKEN` secret.
- [ ] npm, `@aiand/cli`, a second Trusted Publisher: repository
      `aiandlabs/aiand-cli`, workflow `publish.yml`, environment `next`.
      Allow direct publishing with `npm publish` on it: an entry made now
      allows only `npm stage publish` unless that is chosen, and
      `publish-next` runs `npm publish --tag next`. Without this entry npm
      mints no credential for `publish-next` and the job fails with
      `ENEEDAUTH`. An owner of the package can list the entries with
      `npm trust list @aiand/cli` (npm 11.15 or newer, 2FA on the account).
      Add it last, after the `next` environment and the `main` branch rule.
- [ ] GitHub, Settings, Secrets and variables, Actions, Variables: set
      `PUBLISH_NEXT` to `true` once the `next` environment, the `main` branch
      rule, and npm's `next` trusted publisher above are all in place. Until
      then a push to `main` skips the whole Publish workflow rather than
      failing at `npm publish` with `ENEEDAUTH`; tags publish as before.
- [ ] GitHub, Settings, Rules: `release/1.x` protected like `main` (add
      `refs/heads/release/*.x` to the `main` ruleset's branches or create a
      dedicated ruleset for `release/*.x`). Leave the `next` tag out of every
      tag ruleset: `publish-next-manifest` moves it.
- [ ] GitHub, Issues, Labels: a `backport-1.x` label.
- [ ] GitHub, Settings, Rules, Rulesets: a tag ruleset on `v*` that restricts
      creation, update, and deletion to the release maintainers and blocks
      force pushes.
- [ ] A branch rule on `main` that requires a pull request with an approving
      review from someone other than its author, and CI passing. Set it before
      the `next` environment: every commit on `main` is published to `next`,
      so this review is the only one a `next` build gets.

Until they are set, anyone with write access to the repository can publish by
pushing a commit and a tag, and the installers cannot tell the result from a
real release.

The README one-liners fetch `install.sh` and `install.ps1` from the latest
release's assets, and update notices read npm's latest version while
`install.sh update` installs the latest GitHub release. Both agree once the
release exists, so don't leave a gap between the `npm publish` and the
release.

Release checklist for a change to `install.sh`, `install.ps1`, or the release
helper embedded in them:

- Cut a release immediately after merging. The one-liners fetch the
  installers from the latest release's assets, and an installer installs only
  a release that carries a `SHA256SUMS`. Between the merge and that release a
  one-liner runs the previous script, or, before any release carries the new
  assets (0.8.0 is the first), answers 404 or "no published release was
  found". The installer's message and the README point at
  `npm install -g @aiand/cli` meanwhile.
- Don't merge one you can't release the same day.
