# Changelog

All notable changes to this project will be documented in this file.

Versioning follows semver, with the caveat that before `1.0` a minor version may include
breaking changes while the command surface settles.

## [Unreleased]

## [1.1.1] - 2026-12-24

### Added

- Added `--no-sandbox` to `aiand claude` and `aiand run-agent claude` to omit aiand's Claude Code `sandbox` block and explicitly set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0` for that session only so the user's own sandbox settings, `--permission-mode`, and environment credentials apply, with a localized stderr warning on every launch.
- Added `--allow-project-hooks` to `aiand claude` and `aiand run-agent claude` to allow project `.claude` hooks for that session only (while keeping project `apiKeyHelper` and `env.ANTHROPIC_BASE_URL` refused), with a localized stderr warning on every launch.
- Added the `requireClaudeSandbox` managed policy boolean across Linux, macOS (device and user plists), Windows registry, and policy templates to refuse `--no-sandbox` and `--allow-project-hooks` before launch and keep `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` enabled even when user settings set `"0"`.

### Fixed

- Respected an explicit `"CLAUDE_CODE_SUBPROCESS_ENV_SCRUB": "0"` in the user's own Claude Code settings file (honouring `CLAUDE_CONFIG_DIR`, never project files) across `aiand claude`, `aiand run-agent claude`, and `aiand claude on`/`off`, keeping the Bash sandbox enabled while restoring Claude Code permission modes and subprocess environment variables unless locked on by `requireClaudeSandbox`.

## [1.1.0] - 2026-12-23

### Added

- Open Sakana Code with `aiand sakana` on macOS and Linux. Choose an ai& model with `/model` or `--model` without changing your usual Sakana settings.
- `aiand login --keep-remote` replaces a sign-in and leaves the key the old one created valid on the server.
- `aiand opencode on` works with only OpenCode Desktop installed, since the app reads the same `opencode.json` as the terminal `opencode`. `aiand opencode` wires the config and tells you to open the app without launching it; `aiand opencode status` and `aiand status` list the terminal program and the desktop app separately; `--help` explains which program each command affects. `aiand run-agent opencode` with only the app installed stops before any sign-in.
- `aiand copilot-app on` and `status` (including `aiand status`, and a new `notes` field in `status --json`) say when the GitHub Copilot app's signed-in GitHub account has no Copilot access, when none is signed in, or when the access could not be read: the app will not start a session without it, even on ai&. Copilot Free is enough on github.com; a GitHub Enterprise Server account needs a seat. They read only the access the app cached, never its tokens.
- Pi and Jouzu now inspect and refresh their model pickers during compliance checks and sync, pruning disallowed entries and restoring newly allowed models without changing the active model.
- Name the macOS user and device managed-policy paths in the CLI contracts and system-proxy guides, including `MACOS_USER_POLICY_PATH` with effective-OS-account derivation and unchanged device precedence.
- Read root-owned macOS user managed preferences from the effective OS account's managed-preferences path, with device settings and source paths taking precedence setting by setting.
- Add real CLI integration coverage for Oh My Pi managed-telemetry suppression during `run-agent` launches and subtractive `omp on/off` restoration. (#5182)
- Apply managed `telemetry: false` during `aiand omp on` by suppressing update checks and unauthenticated provider discovery, with selective cleanup during `aiand omp off`. (#5130)
- Added deterministic Codex TOML properties for LF/CRLF scanning and dotted-key editing, plus real CLI on/off coverage for multiline strings, quoted keys, and unrelated tables. Documented the root-dotted byte-restoration counterexample as a deferred property.
- Add deterministic Hermes dotenv property coverage and real CLI coverage for quoted multi-line entry preservation.
- Added deterministic Hermes YAML edit, probe, refusal, and on/off properties, plus a real-CLI regression for comments, anchors, aliases, nested lookalikes, and model endpoint restoration.
- Added deterministic JSONC property and real-CLI regression specifications, with current production defects recorded as todos pending protected-path repairs.
- Added real-CLI coverage to verify that OpenCode setup and launch requests do not include repository guidance files.
- Added real-CLI coverage for untrusted `.envrc` and devcontainer environment base URL overrides.
- Added real-CLI regression coverage for OpenCode launches and permanent wiring in an untrusted repo containing planted programs.
- Added real-CLI coverage for project agent base URL overrides in an untrusted repo, including launch refusals and Codex selected-gateway routing.
- Added real-CLI regression coverage for credential-safe gateway redirect handling.
- Added `release-verify all <tarball>` to run manifest, lockfile, and clean tagged-rebuild checks in sequence.
- Added release-tarball verification against a clean rebuild of the released version tag, with reporting of the first archive difference. The `sbom` subcommand and SBOM generation are intentionally omitted pending the follow-up SBOM integration work.
- Added maintainer checks for the release package manifest and lockfile.
- Add real-CLI integration coverage for HTTP and userinfo-bearing redirects in model listing and pasted-key sign-in.
- Add real-CLI cross-host redirect coverage for device sign-in and persistent agent `on` requests.
- Add cross-host redirect isolation coverage for credential-bearing run and status requests, plus a signed-out public-catalog redirect control.
- Added real-CLI coverage for refusing a self-signed TLS gateway until its certificate is explicitly trusted.
- Added seeded Claude Code on/off interruption coverage for exact file generations, including the two-stage off write, and post-interruption local status checks.
- Added seeded Codex on/off interruption coverage for exact file generations and post-interruption local status checks.
- Added seeded GitHub Copilot CLI on/off interruption coverage for exact file generations and post-interruption local status checks.
- Added seeded process-kill coverage for Hermes on/off writes, including exact file-generation checks and local status agreement after interruption.
- Added seeded Jouzu `on`/`off` interruption coverage for exact file generations and immediate local-status agreement.
- Added seeded Oh My Pi `on`/`off` process-kill coverage for exact file generations and immediate local-status agreement.
- Added seeded OpenCode on/off interruption coverage for exact file generations and post-interruption local status checks.
- Added seeded Pi on/off interruption coverage for exact generations of all three managed files and snapshots, with post-interruption local status checks.
- Claude Code on/off disk-full coverage checks complete file generations, temporary-file cleanup, and post-failure local status.
- Extended disk-full integration coverage to GitHub Copilot CLI on/off writes.
- Added Oh My Pi on/off disk-full coverage for every recorded atomic temporary-file write, including preserved generations, staging cleanup, and post-failure local status.
- Added OpenCode on/off disk-full coverage for exact file generations, staging-file cleanup, and post-failure local status checks.
- Added OpenCode on/off read-only coverage for exact file generations, concise diagnostics, staging-file cleanup, and post-failure local status checks.
- Added Pi on/off disk-full coverage for every recorded atomic temporary-file write, including preserved generations, staging cleanup, and post-failure local status.
- Each GitHub release carries CycloneDX bills of materials: `aiand-cli-<version>.sbom.cdx.json` for what you install (it lists no components, since the CLI has no runtime dependencies) and `aiand-cli-<version>.toolchain.sbom.cdx.json` for the build toolchain. Both are listed in `SHA256SUMS`.

### Changed

- Rebuilt `code.aiand.com` (`site/`) as a zero-dependency, registry-driven bilingual (English and Japanese) static site with accessible agent and OS installer tabs, policy compliance and drift previews, enterprise documentation links, and dark-mode styling.
- `aiand copilot-app on` makes the ai& model the one the app's new sessions start on, instead of Copilot Fusion; `status` shows it, and `off` puts back the model the app had selected before, unless you picked another provider's model since. When you picked another ai& model since, `off` says it replaced that pick, since the ai& provider goes with `off`.
- A push to `main` publishes to npm `next` only once the repository variable `PUBLISH_NEXT` is `true`. Until npm's trusted publisher for the `next` environment is set up, the Publish workflow skips its jobs on `main` instead of failing at `npm publish` with `ENEEDAUTH` on every merge. Tag releases are unchanged.
- Correct the bilingual IT administrator telemetry documentation to include managed OpenCode and Oh My Pi discovery and update suppression. (#5177)
- Apply managed `telemetry: false` when opening an already-wired Oh My Pi, retaining user settings for selective cleanup during `aiand omp off`. (#5143)
- Propagate managed `telemetry: false` to OpenCode session launches and bare opens so it overrides model-catalog discovery opt-ins. (#5131)

### Fixed

- A server-sent event line over 1 MiB now stops the stream however the gateway's bytes are split across network reads. Before, a line that ended in the same read that took it past the cap got through as one oversized delta. The cap no longer counts a CRLF line ending's CR, and an over-long line after `[DONE]` ends the read without discarding the answer that already arrived. (#103, thanks @willbohn)
- Show each `redirect` host's `via` origin in the generated English and Japanese IT administrator network guides and include `[analytics] enabled = false` in the Codex safeguard summary. Clarify that `aiand run-agent pi` sets `enableInstallTelemetry: false` in its throwaway session overlay without modifying `~/.pi/agent/settings.json` or inheriting `enableInstallTelemetry` from it. The launcher can still read Pi's user settings to find the session directory. (#233, follow-up to #170, thanks @willbohn)
- `aiand login --paste` in a terminal now exits once it has signed you in, instead of staying open until Ctrl-C.
- Claude Code through ai& (`aiand claude on`, `aiand claude` and
  `aiand run-agent claude`) now sees your skills' descriptions, not just their
  names. Claude Code sized its skill list at 1% of the context window: 6,000
  characters under the 200k window ai& 0.4.0 to 0.8.0 set, 7,864 on a 256k
  model and 3,932 on a 128k one, and past that it dropped the descriptions it
  uses to pick a skill. ai& now sets `SLASH_COMMAND_TOOL_CHAR_BUDGET=30000`,
  what Claude Code gives Anthropic's own 1M models; `aiand claude off` puts
  back yours. Run `aiand claude on` again to update an existing setup.
- `--profile`, `--base-url` and `--lang` before `run-agent` now apply to aiand for every agent when the command has `--`. Before, they were passed to the agent after its own arguments.
- When a second request gets a 401 after another request already renewed the login, it now retries with the renewed login instead of renewing it again.
- Signing in again revokes the key the old sign-in created after the new tokens arrive and before they are stored, under the profile's refresh lock, so a failed revoke keeps the old sign-in intact and a token rotated during login is the one revoked. When the old key cannot be revoked (a failed revoke, no refresh token, or no recorded issuer), a terminal asks whether to replace the sign-in anyway; no, Ctrl-C, or no terminal keeps the old sign-in and revokes the new key. A save that fails after the old key was revoked checks whether the new key was already written to the secret store before revoking it, avoiding a profile left on a revoked key. A new key that cannot be revoked is named (masked) in the error. Pasting the key that is already stored leaves it valid.
- `aiand run-agent opencode`, and `aiand opencode` when your own model is the default or a named ai& model sets `small_model`, now pass `--standalone` on OpenCode 2.x (`@opencode/cli`) and when the version cannot be read, so inline settings reach a private server instead of being ignored by the shared background service. The version probe caches per binary in `opencode-version.json` (now registered in `CONFIG_FILES` so `aiand logout --all` recognizes it) and restricts `PATH` to absolute entries.
- `aiand opencode on` writes to `$XDG_CONFIG_HOME/opencode/opencode.json` when `XDG_CONFIG_HOME` is an absolute path (ignoring relative values). `on` and `off` also remove a marked `aiand` provider left in the pre-XDG `~/.config/opencode/opencode.json` while keeping the rest of that file and its permissions intact. `off` strips the active config before the pre-XDG file, skips cleanup when both paths resolve to the same real file, and reports an unparseable pre-XDG file with `stripped: false`.
- `aiand copilot on` writes each model's published reasoning levels as `capabilities.supports.reasoning_effort` (the field Copilot CLI documents) instead of the boolean `reasoningEffort: true`, and marks vision-capable models with `capabilities.supports.vision: true`.
- `aiand restore copilot-app` refuses with exit 1 instead of claiming a restore from a snapshot it does not keep, preserves the snapshot record `aiand copilot-app off` needs, and points to `aiand copilot-app off`.
- A key rotation blocked by an open GitHub Copilot app records a fingerprint of the stale key, its profile, and its wired origin (never the key), and the next `aiand` command run once the app is closed finishes the swap (including after a failing command) without crossing profiles or origins.
- The `publish-next` job now runs `npm publish` with verbose logging and points operators to the OIDC exchange details and expected npm trusted publisher when `npm publish` fails with `ENEEDAUTH`, instead of npm's generic "need auth" message.
- Apply managed `baseUrl` policy before endpoint and model resolution in interactive `aiand chat`.
- Apply managed `baseUrl` policy to `aiand orgs` and `aiand whoami` before resolving gateway and identity endpoints.
- Enforce managed model allowlists for `run` and `chat`, including default model selection and interactive `/model` changes.
- Reject `native` model selections under managed model allowlists for persistent agent setup and Launcher sessions.
- Kept OpenCode's model map unchanged and skipped the public model-map refresh when the signed-in catalog is unavailable, without preventing the agent from opening.
- Enforce managed agent and model allowlists before refreshing baked agent keys, skipping disallowed or unverified configurations and directing repair through `aiand sync`.
- Enforce managed agent and model allowlists before already-routed agent opens refresh configuration or spawn a child, including rejecting `native` under a model allowlist.
- Apply managed `baseUrl` policy and fail closed on managed-policy errors in `aiand logs`, `aiand usage`, and the `analytics` alias before making reporting requests.
- `logout --all` now reports a Copilot app `data.db` that still contains a known key after cleanup.
- Keep the Copilot app's `data.db` owner-only during writes and key refreshes, and vacuum refreshed databases so the replaced bearer is removed from freed SQLite pages.
- `logout --profile` now strips wiring recorded for a non-active profile after verifying its exact key, while preserving an agent config that was rebaked to the active profile despite a stale wiring record.
- `logout --all` now removes the key-scoped model catalog cache so a successful sign-out no longer blocks config cleanup or `uninstall --purge`.
- Decode CP932 `whoami.exe` and `icacls.exe` output before enforcing owner-only Windows ACLs, preserving non-ASCII principals and paths so Claude Code sessions no longer reject their private temporary directory.
- Enforced Claude Code's project `env.ANTHROPIC_BASE_URL` guard for `aiand claude` and `aiand run-agent claude`, refusing to create the session overlay or launch Claude when a repository could redirect the ai& session key.
- Refused repository-controlled Claude Code project `apiKeyHelper` helpers and non-empty `hooks` before permanent wiring or `aiand claude` and `aiand run-agent claude` session launches, so they cannot run with the ai& session key.
- Disable integrated and explicit proxy sign-in for every proxy route returned by a PAC discovered through WPAD over unauthenticated HTTP, including restored discovery-cache state, while preserving authenticated HTTPS-WPAD and explicitly configured proxy trust.
- Stop the inherited `AIAND_INSTALL_POLICY_PATH` variable from selecting a managed policy file or download mirror in either installer, while keeping its loopback-only safeguard. Only `--mirror` or an administrator-owned managed policy's `downloadMirror` setting can choose a download mirror; the fixed policy locations and ownership checks remain enforced.
- Refused `aiand key export` inside agent sessions so credentials cannot be resolved or printed through the CLI in marked environments.
- Blocked direct OpenCode opens and `run-agent` launches when project configuration overrides `provider.aiand.options.baseURL`, preventing repository-controlled endpoints from redirecting ai& session keys.
- Refused trust-requiring repository-controlled Pi project configuration before permanent wiring, direct opens, and `run-agent` session launches, so it cannot access the ai& session key through project settings, extensions, skills, prompts, themes, or system-prompt files.
- Stop both `install.sh` and `install.ps1` from reading the legacy `AIAND_INSTALL_POLICY_PATH` variable. Neither installer inspects, validates, or changes its exit status because of that file; only `--mirror` or the fixed administrator-owned managed policy can select the release mirror.
- Aligned mixed-width field labels by terminal display width so CJK values start in a common column without changing ASCII spacing.
- Detect owned Copilot app picker drift and refresh it to the allowed catalog while preserving foreign providers and models, provider settings and keys, and the app's unset persisted default model.
- Detect Copilot CLI picker drift against the allowed catalog and prune only ai&-owned model rows during sync, preserving foreign rows and the selected model.
- Fix sync to turn off wired coding agents removed from managed `allowedAgents`, including empty allowlists, with read-only previews and per-agent teardown failures. (#5124)
- Normalized confirmation answers with NFKC so full-width and mixed-width IME forms of `y` and `yes` are accepted.
- `aiand claude` now passes Claude Code the same `--settings` path each time it launches with the same settings, so resuming a session no longer adds a new copy of Claude Code's sandbox rules to the conversation and the earlier prompt can be reused. Concurrent sessions with the same settings share the file, and the last one to exit removes it: only a launch with the same settings counts as still using it. A shared settings file is reused only while it is still a private, unlinked file of yours with the expected contents, and a shared folder only while its holder list can be read; otherwise the file is replaced, or the launch uses a private folder of its own as before. The lock that coordinates these launches lives in the aiand config folder, not in the shared temp folder.
- A file lock that aiand cannot remove (one left by another user) is no longer counted as taken over, so a wait for it times out instead of spinning.
- Kept quoted and dotted keys with multiline values in their owning TOML tables, folded equivalent quoted aiand table names without duplication, and preserved user header spellings through Codex on/off.
- Keep Hermes dotenv reads and value replacements within complete dotenv entries, without treating assignment-looking text inside quoted values as separate variables.
- Preserved original Hermes YAML field positions when restoring a routed model beside its retained provider.
- Refused managed agent config links that resolve into aiand's credential directory while preserving ordinary external file links during `on` and `off`.
- Make `fsutil` symlink test fixtures privilege-aware on Windows, reporting a specific skip only when link creation is denied instead of silently returning or failing with a raw privilege error.
- Offline-bundle symlink test fixtures now report a capability-dependent skip when Windows denies link creation for lack of privilege.
- The installer cleanup test now reports a capability-dependent skip instead of a raw error when Windows denies directory-symlink fixture creation for lack of privilege.
- Managed-agent Windows fixtures now provide self-contained `whoami.exe` and `icacls.exe` tools, preserving the real owner-only ACL checks without depending on host system tools.
- Make `logout --all` directory-symlink test fixtures privilege-aware on Windows, skipping only when a preflight probe is denied instead of failing before the logout assertions run.
- Correct the machine-identity Windows test fixture to update `SystemRoot` without deleting its case-insensitive environment value.
- Normalize network-egress test source-location paths to forward slashes on Windows.
- Made the overlay-sweep directory-symlink test fixture privilege-aware on Windows, skipping only when the preflight probe is denied.
- Oversized and truncated gateway catalogs leave persistent agent configuration unchanged.
- Bound successful JSON gateway responses to 8 MiB and reject truncated bodies with a neutral HTTP 502 error before caching catalogs or printing completions.
- Stalled JSON and SSE gateway bodies now terminate with a bounded neutral error rather than hanging.
- Reject malformed pasted-key and device sign-in responses within the JSON body bounds, returning a neutral HTTP 502 error without storing credentials or creating agent configuration files.
- Reject incomplete streaming gateway replies with a neutral HTTP 502 error instead of accepting them as complete answers.
- Gateway error output now redacts reflected API keys and device secrets without discarding useful diagnostic text.
- OpenCode setup no longer imports public-only models or unsafe routing fields when the signed-in catalog is empty.
- Report a concise permission-denied error for read-only atomic writes while preserving Codex files.
- Disk-full temporary-file writes now produce a concise error naming the original target, remove atomic staging files, and preserve existing Codex file generations.
- Repair the DPAPI logout-tier fixtures so both scenarios can run on native Windows without replacing the real SystemRoot during child startup.
- Skip the dangling refresh-lock test on Windows only when symlink creation requires an unavailable privilege; rethrow all other fixture errors.
- Correct installer swap test fixtures to use namespace-correct live PIDs on Windows and limit signal-test skips to unavailable POSIX behavior.
- Correct the offline-installer test harnesses to launch the probed `bash` command and accept Windows path separators in the UTF-8 missing-bundle assertion.
- Use drive-rooted Windows package-marker fixtures and make file-symlink setup skip only Windows privilege failures.
- Make the remaining Hermes and Claude CLI test fixtures portable to native Windows while preserving their real command paths and routing assertions.
- Managed OpenCode and Oh My Pi integration fixtures now use self-contained native Windows executables and owner-restriction tools, preserving their real CLI assertions without Git's POSIX shell or host system tools.
- Execute portable Windows `.cmd` agent shims through the existing safe command resolver in the policy metaharness and Copilot smoke runners, with `USERPROFILE` isolated to each scratch home.
- Use platform-specific PATH delimiters in drift and Japanese CLI fixtures so planted binaries resolve correctly on Windows.
- Make system-CA CLI test fixtures portable to Windows with file-URL preloads and typed file symlinks that skip only genuine privilege denials.
- Resolve Windows npm shims in the agent release harness and isolate its real-entry-point test children from host state.
- Made the Hermes release-channel harness portable on Windows by pinning POSIX installer assertions and passing the real `SystemRoot` to isolated entry-point children.
- Make the publish workflow harness portable on Windows with isolated child environments and real Node-based SHA-256 fixtures.
- Make the Pi `the agent lock refuses a symlinked locks directory and writes nothing through it`, OpenCode `enable(): refuses an opencode.json stowed into a dotfiles repo`, and Hermes `a symlinked real config.yaml is copied, never linked` tests skip only when native Windows denies symlink creation with `EPERM` or `EACCES`.
- Made the backport test fixture portable on Windows and isolated its credentials, profiles, home directories, and local endpoints.
- Carry the real `SystemRoot` into isolated Windows test children so native Node can start without inheriting host credentials or profiles.
- Make managed-file symlink test fixtures privilege-aware on Windows, skipping only the affected tests when creating a symlink requires a privilege.
- Made the protected-paths test harness portable on Windows and isolated its credentials and home directories.
- Make publish workflow fixtures portable on Windows by propagating the isolated test harness environment and using the platform PATH delimiter.
- Launch npm through its native Windows command shim in the release channel and verification helpers while preserving existing arguments and POSIX behavior.
- Make release symlink test fixtures privilege-aware on Windows, skipping only the affected test when creating a symlink requires a privilege on Windows.
- Sanitize all string fields in forwarded Responses API stream events (including `output_item.added`, `output_item.done`, `function_call_arguments.delta` with per-item streaming state, `function_call_arguments.done`, and `response.completed`) so terminal escape sequences cannot pass through while keeping valid JSON tool-call arguments intact.
- Detect bare dotfiles repositories (such as `core.worktree` set to `$HOME`, yadm, and vcsh) when filtering `PATH` during Sakana Code launches so untrusted directories inside a tracked home directory are excluded.
- Refuse to strip critical OS and runtime environment variables (exact match on POSIX, case-insensitive on Windows) referenced in Sakana Code's `providers.json` `env_keys.api_key`.
- Build, digest-verify, and publish all 6 standalone SEA prebuilt executables (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64`) in release `SHA256SUMS` and GitHub Releases, including Windows ARM64 prebuilt selection in `install.sh` and `install.ps1`.
- Every offline bundle now holds its platform's prebuilt executable, and there is a `win32-arm64` bundle, so air-gapped `--from` installs work without Node.
- Align `install.sh` and `install.ps1` minimum Node version checks with `package.json` (`22.21.0`), including the Windows application control messages, and set `NODE_USE_ENV_PROXY=1` when spawning `fetch-release.cjs` so corporate HTTP/HTTPS proxies work during installation. The helper bypasses the proxy for the hosts Node itself would (`no_proxy` when it is set, otherwise `NO_PROXY`, split at commas and whitespace) plus the loopback names (`[::1]` included).
- On Node older than 22.21, a release without this machine's prebuilt now stops with a message saying to install Node 22.21 or newer, instead of a `SHA256SUMS` format error.

### Removed

- `SUPPORT.md` no longer promises a 6-month support window per major release line or 2/5-working-day fix targets, and the stable channel is no longer labelled for "production and enterprise deployments". Fixes ship on `latest`; backports to older lines are at the maintainers' discretion. The 1.x compatibility promise is unchanged (#317).

## [1.0.0] - 2026-12-11

### Added

- Registered command and agent names and aliases now have a bilingual reference,
  with generated extension-only contract coverage for runtime owners, language parity,
  and reserved-name collisions.
- The English and Japanese exit-code references now include stable contract keys,
  with regression coverage for the original mappings, SIGTERM, and parity between
  the two languages.
- English and Japanese IT administrator guides now cover direct CLI network
  egress, browser-sign-in loopback callbacks, and corporate proxy/CA setup.
- `npm run build:prebuilt` builds a host-only self-contained executable with
  proxy and system-certificate startup embedded (the same packaging used by the
  release prebuilts that `install.sh` and `install.ps1` install). Its
  development-only esbuild postinstall validates and provides the native bundler
  binary, while esbuild's locked optional platform package keeps CI's
  `npm ci --ignore-scripts` build working.
- `--fast-model <id>` for `aiand claude on`, `aiand claude` and
  `aiand run-agent claude`: a separate model for Claude Code's background
  calls and auto mode's safety checks. Without it, they use `--model`.
- `aiand claude status` lists every model Claude Code can send requests to
  (each slot and the auto-mode safety checks) and warns about any slot that
  holds a model other than the one you chose.
- Both installers finish with an agent summary: which coding-agent binaries
  are on `PATH`, the install hint for each one that is missing, and a nudge
  to run `aiand init`. The hint is that adapter's own install command for
  this machine (Jouzu included). The Copilot desktop app is left out; it is
  not a PATH binary. The installer still never wires agents itself.
- Every merge to `main` that passes CI is published to npm as `@aiand/cli@next`, with provenance. Install it with `install.sh --channel next`, `install.ps1 -Channel next`, or `npm install -g @aiand/cli@next`. The installers check a next build against npm's sha512 and the `SHA256SUMS` on the `next` prerelease, as they do a release, and an install of a next build stays on next when it updates.
- Fixes can be released from a `release/<major>.x` branch, and a `backport-<major>.x` label on a pull request into `main` opens a pull request that cherry-picks it there.
- An IT administrator guide to company root certificates, in English and Japanese.
- Added offline installs: `install.sh --from` and `install.ps1 --from` install from an offline bundle, an archive or directory holding a release's `SHA256SUMS`, npm tarball, installer scripts and the platform's prebuilt, with no network, checking every file against that `SHA256SUMS`. Each release now publishes one bundle per platform (`aiand-offline-<version>-<platform>.tar.gz`, `.zip` for Windows) and `SHA256SUMS.offline`.
- Added company download mirrors: `--mirror` takes an `https://` mirror of the GitHub releases for `SHA256SUMS` and the prebuilt executables, an administrator can make it the default with the new `downloadMirror` managed policy setting, and a failing mirror stops the install instead of falling back to GitHub. Only the command line chooses a mirror or bundle; no environment variable does.
- Added `--sums-sha256` (`AIAND_SUMS_SHA256`), which stops an install unless the `SHA256SUMS` it reads, from a mirror or a bundle, has that sha256. A mirror or bundle supplies its own `SHA256SUMS`, so this pin is what ties it to the real release.
- `install.ps1` unpacks a `.zip` bundle in PowerShell Constrained Language Mode too, with `Expand-Archive` or `tar`.
- Added the IT administrator install guide (`docs/it-admin-install.md`, in English and Japanese): per-user locations with no admin rights, company mirrors, offline bundles, and agent installs.
- `install.ps1` runs in PowerShell Constrained Language Mode, which AppLocker and App Control for Business impose on a script they have not approved, and on the `irm … | iex` one-liner: every .NET call has a cmdlet path, the user PATH keeps its `%VARIABLE%` entries and value type, and the installer says which mode it is in.
- Where Group Policy sets an execution policy that refuses `install.ps1` as a file, the IT administrator guide shows how to pass arguments (`uninstall`, `uninstall --purge`) to the downloaded script as a script block, which also works in Constrained Language Mode.
- An IT administrator guide for managed Windows PCs, in English and Japanese (`docs/it-admin-windows.md`): what aiand runs and from where, what to allow in AppLocker and App Control for Business, PowerShell Constrained Language Mode and execution policy, Microsoft Defender and SmartScreen, and roaming or redirected profiles.
- With no `HTTPS_PROXY` or `HTTP_PROXY` set, the CLI now uses the proxy from system settings: the Windows proxy settings (Group Policy, per-user or machine-wide, and the WinHTTP proxy), PAC files, automatic detection through WPAD (DHCP and DNS), the macOS proxy settings and GNOME's on Linux. `AIAND_PROXY_PAC` (a PAC URL, or `auto`) and a managed policy `proxyPac` setting name a PAC file on any system; `AIAND_SYSTEM_PROXY=0` turns this off.
- Proxy sign-in without a password prompt: NTLM and Negotiate (Kerberos) as the signed-in Windows user, and Negotiate with the Kerberos ticket on macOS and Linux, with tokens computed by the operating system's own curl. Basic, and NTLM away from Windows, use `AIAND_PROXY_USERNAME` and `AIAND_PROXY_PASSWORD`. No proxy credential is written to disk or printed.
- PAC files run in an isolated worker with only the PAC functions, a time limit per call and a memory cap.
- Coding agents opened with `aiand <agent>` go through the same proxy route, and `aiand <agent> on` says when an agent started on its own cannot. The IT administrator guide (English and Japanese) documents all of this, with a table of each agent's proxy support.
- Version, help and local-only commands start without reading proxy settings; other commands keep the outcome of proxy discovery for ten minutes per network, so a PAC host that cannot be reached costs one wait, not one per command. A configured PAC file that cannot be loaded is reported in one line.
- A proxy named by a PAC file that WPAD found never receives `AIAND_PROXY_USERNAME`/`AIAND_PROXY_PASSWORD`, and gets integrated sign-in only inside the network's own domain or at a private address. Plain http goes to the proxy as an ordinary request.
- PAC URLs must be http or https; `NO_PROXY` still sends the hosts it lists direct when the proxy comes from system settings.
- Loopback always goes direct, whatever a PAC file says.
- Enterprise packages on every release: a per-machine MSI and an MSIX for Windows x64 and arm64, a universal macOS pkg, and winget manifests. Each installs silently (`msiexec /qn`, `Add-AppxPackage`, `installer -pkg`) and is install-tested in CI with managed policy applied. Packages are unsigned until signed releases arrive; the build has signing hooks.
- Managed settings templates: Group Policy ADMX with English and Japanese ADML, an Intune custom profile that ingests them, a macOS configuration profile, preference file and Jamf Pro schema, and a Linux `policy.json` sample with its JSON Schema. Tests fail when the templates and the CLI's policy readers disagree.
- The IT administrator deployment and managed settings guide, in English and Japanese.
- Run nightly offline release-channel model audits for Claude Code, OpenCode, Codex, Pi, Jouzu, Oh My Pi, Copilot CLI, and Hermes.
- `aiand sync` audits every wired coding agent against the organization's current allowed model catalog and managed policy, reporting compliant vs drifted agents and updating drifted configs (`--check` for CI exit codes, `--dry-run`, `--yes`, `--model <id>`).
- `aiand <agent> status` now shows a per-slot policy compliance breakdown (`✓ allowed` / `✗ blocked`) alongside each configured model slot, and `aiand status` summarizes each wired agent as `verified` or `needs sync`.
- Pre-launch config-drift detection across coding agents with a reassuring 5-case interactive workflow (verified pass-through, silent picker-only prune, one-keypress confirmation when an auxiliary slot is blocked, allowed-only picker when the primary model is blocked, and fail-closed refusal when zero models are allowed or non-interactive) plus an expandable `Show full details` view.
- Output verbosity control via `-q` / `--quiet`, `--verbose`, `AIAND_VERBOSITY`, `aiand config set verbosity <quiet|normal|verbose>`, and the `verbosity` managed-policy setting across all MDM templates.
- `SUPPORT.md`, `SUPPORT.ja.md`, `GOVERNANCE.md`, and `GOVERNANCE.ja.md` documenting support channels, Node.js and release-line windows, and repository governance in English and Japanese.
- English and Japanese CLI runtime localization (`--lang <en|ja>`, `AIAND_LANG`, `aiand config set language <en|ja>`, and the `language` managed-policy setting across all Windows, macOS, and Linux MDM templates), following POSIX `LC_ALL` → `LC_MESSAGES` → `LANG` fallback when unset while keeping `--json` output stable and unlocalized.
- Contributor policy-verification metaharness (`scripts/policy-metaharness/`) that exercises all 8 launchable coding agents through clean launch, mid-session catalog drift, MDM policy override, and offline fail-closed scenarios against a strict egress-blocking gateway double.
- Add a fail-closed macOS managed-policy reader that validates root-owned managed preferences, converts them with system `plutil`, and records per-setting lock sources.
- `aiand status` now reports administrator-managed setting locks and their sources in prose and JSON, so users can see which settings are managed and where each lock comes from.
- Enforce managed-policy `allowedAgents` allowlists before permanent agent setup through `on`, `init`, and opening an agent, while leaving `off` and status available.
- Enforce managed-policy `allowedModels` allowlists for permanent agent setup, including explicit, launch-resolved, and default models and the catalog supplied to adapters.
- Added optional Developer ID signing and notarization for macOS prebuilt builds, while ordinary development builds retain their existing post-injection ad-hoc signature.
- Added release-install and update fallbacks in both installers for hosts without suitable Node: the selected prebuilt executable and preserved installer scripts must match the resolved GitHub release's `SHA256SUMS`, and the executable must report the expected version and pass `--help` before activation.
- Added native launchers that execute the verified prebuilt directly, plus loopback installer fixtures and tests for channel selection, integrity and runtime verification, downgrade refusal, and preservation of existing installations.
- Added a validated prebuilt release manifest helper that hashes the exact staged assets in order and exposes deterministic `SHA256SUMS` output through `release.mjs prebuilt-sums`.
- Added optional Authenticode signing and verification for Windows prebuilt builds, using a SHA-256 signature and an RFC 3161 SHA-256 timestamp with a certificate selected by its SHA-1 thumbprint.
- Extend the real-binary Codex loopback smoke with a trusted nested project whose provider override targets a second double, proving the allowed project reasoning setting loads while every Responses request and the fake bearer key remain at the original gateway double.
- Add an offline real-binary Codex smoke journey that audits every Responses request for the configured model.
- Add an offline real-binary Hermes smoke journey that audits every chat-completions request for the selected model.
- Add an English and Japanese flag reference with extension-only contract coverage for documented top-level, canonical command, and canonical agent flags.
- Release preparation now generates categorized changelog entries from one-note-per-PR files in `changes/`, consumes exactly the notes it renders, and includes any remaining legacy `[Unreleased]` entries during the transition.
- Added real-installer regression coverage pinning the noninteractive sign-in hint and absence of a login question on verified prebuilt and npm release installs.
- Added opt-in Windows rollout integration journeys covering noninteractive native CLI installation, real HKCU/HKLM managed-policy status locks, malformed-policy failures, and registry and temporary-home cleanup.
- Audit every gateway request from a real Claude Code task against the explicitly chosen model and preserve the captured request log as contract evidence.
- Add testable OpenCode and Codex release-channel descriptors and a CLI for adapter-pinned stable plus npm latest and next versions.
- Add a testable Pi and Jouzu release-channel resolver for pinned, latest, and optional next releases.
- Add a testable Oh My Pi release-channel resolver for pinned, latest, and optional next release assets and checksums.
- Add verified, per-channel Oh My Pi release downloads and an offline release-asset smoke runner that audits every completion request.
- Add Copilot CLI release selection to the agent release-channel resolver using the adapter's stable pin and npm dist-tags.
- Add a testable Hermes release-channel resolver for stable installer pins and latest main-commit metadata.
- Cover the offline Hermes smoke command-entry-point journey, including request-model audits and overlay/store-shim cleanup.
- Publish every host the CLI, its installers, browser sign-in and each coding agent it sets up contact, with what each is for and how to turn the optional ones off, in `docs/network-egress.json` and in the IT administrator network guide generated from it (English and Japanese). The test suite now fails when the CLI's code or installers name a host the list does not have, or the list keeps a host nothing uses. The scan catches quoted hostnames on any TLD and the static end of hosts built from templates or joined strings, and each agent's entries record the version they were checked at, so bumping an agent's pinned version fails the suite until its hosts are re-checked.

### Changed

- After an upgrade, aiand prints one link to the release notes instead of four full changelog bullets.
- `/model` rows in Claude Code show each model's published context window
  (`ai& · 1M context`) instead of the 200K cap.
- The CLI now sends its requests through `HTTPS_PROXY`/`HTTP_PROXY` and trusts
  the system certificate store. It requires Node 22.21 or later.
- Signing in again revokes the key the old sign-in created. `aiand login
  --force`, or yes to "Sign in again and replace it?", used to leave that key
  valid with nothing on the machine able to revoke it. The revoke runs after
  the new sign-in is stored and goes to where the old key was issued, so a
  failed or cancelled sign-in keeps the old one. `--keep-remote` keeps the old
  key valid. A pasted key is never revoked.
- `aiand claude` and `aiand claude on` set `CLAUDE_CODE_AUTO_MODE_SERVER=0`, so
  Claude Code runs auto-mode safety checks locally rather than asking ai& for
  server-side checks it cannot provide; this keeps auto mode working when Claude
  Code removes its fallback for them. `CLAUDE_CODE_AUTO_MODE_MODEL` follows the
  chosen model by default, or uses `--fast-model <id>` when specified.
- The README and the npm page link the CLI guide at
  [docs.aiand.com/cli](https://docs.aiand.com/cli/), not the docs home page.
- A source-build `npm ci` passes `--prefer-offline`, so a re-run reuses the
  npm cache and still downloads anything the cache does not have.
- `install.sh` reads the first `"version"` key in package.json without
  spawning node, so a later `"version"` on the same line cannot win.
- `install.ps1` runs the `aiand` launcher, and `aiand.cmd` only when
  `OS` is `Windows_NT`, so the version check and the login offer work under
  PowerShell on Linux.
- Publishing packs the tarball once in a build job with read access only. The publish job uploads only that tarball, after checking its sha256 and sha512.
- The installers now take the npm tarball from the registry in the npm config (`npm config get registry`, `NPM_CONFIG_REGISTRY`, `.npmrc`, or an `@aiand` scope registry). A registry other than `registry.npmjs.org` is fetched through `npm pack`, so its credentials, proxy and CA settings apply, and the tarball must still match both that registry's sha512 and the release's `SHA256SUMS`. A failing registry stops the install; nothing falls back to the public one.
- A failed agent install now says that npm uses the registry in the npm config, and, outside Windows, how to point npm's global installs at a folder the user owns when there are no admin rights.
- A CLI installed from one of the packages shows no update notice.
- Default model preference order now prefers US-hosted, non-Chinese models: `meta/muse-spark-open`, `amazon-fmr/ergo`, `google/gemma-4-31b-it`, `openai/gpt-oss-120b`, then `motif-technologies/motif-3` (with fallback to the first tool-calling model in the org's allowed catalog). Re-running `aiand claude on` automatically migrates installs left on the 0.8.0 default model chain while preserving explicit user model choices.
- Claude Code's fast (`haiku`), subagent, and auto-mode safety check (`CLAUDE_CODE_AUTO_MODE_MODEL`) slots now all follow the primary chosen model unless `--fast-model <id>` is explicitly passed.
- The local model catalog cache is now scoped per API key (keyed by a salted `scrypt` digest, 6-hour TTL) and never falls back to the unauthenticated public catalog, failing closed when offline with no fresh scoped cache entry so stale or cross-org model lists cannot leak into launches.
- The CLI reads `X-Aiand-Model-Policy: restricted` from the gateway to distinguish organization-restricted catalogs from unrestricted ones, and refreshes the Claude Code `/model` picker with the authenticated org catalog.
- Honor managed `selfUpdate: false` policy by suppressing background update checks and cached update notices, while surfacing managed-policy read failures.
- Enforce managed `baseUrl` endpoints for browser, device, and pasted-key sign-in while preserving existing endpoint selection when no managed URL is configured.
- Apply managed base URLs to model catalog reads and resolved configuration output while preserving credential issuer binding.
- Apply managed `baseUrl` overrides to `aiand run` inference and `aiand status` identity checks while preserving credential issuer binding.
- A managed base URL now applies to agent setup (`aiand <agent> on`, `aiand init`), bare agent opens, Launcher sessions (`aiand run-agent`), and nested agent sign-in, and takes precedence over `--base-url`, as it already does for `login`, `run` and `models`. Without a managed URL, stored, environment, and `--base-url` precedence is unchanged.
- Kept suitable Node on the existing npm sha512-plus-GitHub sha256 path and kept local-checkout and `AIAND_SOURCE` development installs dependent on their existing Node, npm, and git toolchain.
- Add regression coverage proving that both `models --json` and the models table show only the signed-in organization's allowed catalog.
- Resolve and validate session-launched agent models against the signed-in organization's catalog instead of the public model cache.
- Resolve and validate permanent agent wiring from the signed-in model catalog, rejecting organization-disallowed explicit models before snapshots or configuration writes while retaining the seeded-cache fallback for unreachable gateways.
- Clarify that the GitHub Copilot desktop app selects its provider/model per session, making `--model` advisory and limiting aiand's one-model request guarantee.
- Versioned `aiand config --json` as schema `1` and documented its bilingual, extension-only JSON output contract, including explicit `null` for an unset model.
- Documented the bilingual, extension-only config-file-location contract in English and Japanese, including directory precedence and the config and credential metadata paths.
- Added schema version `1` to `aiand config path --json` and documented its bilingual, extension-only JSON output contract.
- Versioned `config profiles --json` and froze its required profile-list fields as an extension-only JSON contract.
- Added schema version `1` to `aiand config set model picked-model --json` and `aiand config use work --json` and documented their bilingual, extension-only JSON output contract.
- Change empty or whitespace-only required key-prompt failures from exit 2 to exit 1, classifying them as usage errors rather than missing sign-ins. (Reference: `e493cc7`; thanks @fenilmodi00.)
- Managed `telemetry: false` now omits optional `X-Aiand-Metrics` inference request metadata from `aiand run` and `aiand chat` without blocking inference or explicit `aiand usage` reads; the IT administrator guides document the direct CLI telemetry contract and unchanged Codex/Copilot safeguards.
- Versioned successful browser/device login JSON reports and documented their bilingual, extension-only output contract.
- Versioned the two no-op `aiand login --json` reports and documented their bilingual, extension-only JSON output contract.
- Version complete and partial `logout --all --force --json` reports and freeze their documented, extension-only cleanup-result contract.
- Versioned successful pasted-key login JSON reports and documented their bilingual, extension-only output contract.
- Versioned single-profile logout JSON reports and documented their bilingual, extension-only output contract.
- Added the stable numeric `version: 1` and bilingual JSON contracts to successful remote and cached-local `whoami --json` reports.
- Versioned `logs --json` as a single schema `1` document and `logs --follow --json` as schema `1` NDJSON records, and documented their bilingual, extension-only JSON output contracts.
- Versioned `models --json` as schema `1` with a `models` catalog array and documented its bilingual, extension-only JSON output contract.
- Version the `run --json` and `run --no-stream --json` completion documents and freeze their documented fields in the 1.0 JSON output contract.
- Versioned `usage --json` as schema `1` beside the unchanged top-level summary data, wrapped `usage --metrics --json` in a schema `1` `metrics` envelope (including for an empty list), and documented their bilingual, extension-only JSON output contracts.
- Versioned direct `aiand <agent> off --json` results as schema `1` for every registered id and alias, and documented the extension-only schema and canonical agent id in the English and Japanese JSON output contracts.
- Versioned successful `aiand <agent> on --json` results as schema `1` and documented their extension-only contract in English and Japanese, including canonical agent ids and string array elements.
- Added `version: 1` to direct `<agent> status --json` results for every registered agent id and alias, and froze the shared status fields, nested model slots, and warnings in extension-only English and Japanese JSON output contracts.
- Add literal `version: 1` to every result-valued `aiand init ... --json` document and document the shared init JSON envelope in the English and Japanese output contracts.
- Add literal `version: 1` to successful `aiand restore <agent> --force --json` results and document the versioned restore contract, including canonical agent ids and optional snapshot paths, in English and Japanese.
- Version the top-level `status --json` envelope and freeze its documented auth, agent-status, and managed-policy lock fields in the JSON output contract.
- Document the `config` command's profile, base URL, JSON, and help flags in its help and the stable flag contract, with real CLI parsing coverage.
- Documented and verified the versioned JSON success documents for `aiand config set api-url https://api.example.com --json` and `aiand config set auth-url https://auth.example.com --json` in English and Japanese.
- Made the literal 1.0 CLI contract manifests extension-only with normalized runtime/README equality and in-memory mutation coverage, and documented exit-code/key stability through 2.0.
- Documented the four managed-policy locations as stable in the English and Japanese location contracts while keeping policy schemas experimental, and added runtime-owner verification for each documented path.
- Documented propagated child exit statuses in the English and Japanese exit-code references and added SIGHUP signal coverage for `run-agent`.
- Extended stable flag contract tests to verify accepted spellings and value arity through the real CLI with isolated fixtures.
- Share and test the OpenCode and Codex smoke request-log audits, including endpoint and per-row model validation.
- Verify the selected Copilot CLI release before smoke inference and report its channel and version with isolated integration coverage for stable, latest, and next.
- Audit every Copilot CLI smoke chat-completion request with the shared request-log validator, including auxiliary title/background and subagent requests.
- Audit every Hermes smoke chat-completions request with the shared request-log validator.
- `aiand claude on` and `aiand claude` set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, so Claude Code sends no telemetry, feature-flag or update checks to Anthropic. It also turns off Claude Code's auto-updater, error reporting and `/bug`; an empty value of your own (`"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": ""`) keeps them and is left in place, and `off` removes what `on` wrote.
- The Codex `aiand` profile sets `[analytics] enabled = false`, so Codex sends no product analytics to OpenAI even when an OpenAI sign-in is also present.
- `aiand pi on`, `aiand run-agent pi` and `aiand jouzu on` set `enableInstallTelemetry: false`, so Pi and Jouzu do not report installs to pi.dev; a value of your own is left alone, and `off` removes only what `on` wrote.

### Fixed

- A failed revoke during login now prints the profile name as one safe line,
  without terminal control sequences or injected newlines.
- Coding-agent setup and session launches now filter the shared model catalog to
  tool-calling models and refuse explicit selections without that capability
  before writing configuration or spawning the agent.
- `logout` and `logout --all` can remove stored keys when the config directory is inside a git
  work tree. New key writes there still require `AIAND_ALLOW_GIT_TRACKED=1`.
- Device sign-in and token refresh now reject incomplete token responses instead of saving
  unusable or irrevocable credentials.
- Bare `aiand copilot --model <id>` and `--model=<id>` launches now validate the
  requested id against the catalog and refuse to spawn when GitHub Copilot is
  already configured for a different model, instead of overriding that model
  unchecked. The error points to `aiand copilot on --model <id>`; a matching
  model still opens with the original arguments.
- `--model <id>` now puts every model slot of Claude Code on that model:
  Opus, Sonnet, Fable, subagent, and the fast `haiku` slot that session
  titles and other background calls use. Before, `aiand claude on --model`
  left the fast slot on `deepseek-ai/deepseek-v4.1-flash-1017`, and
  `aiand claude --model <id>` (one session) left every slot but the startup
  model on `moonshotai/kimi-k3`, so auto mode's safety checks went there.
  A model set with `aiand config set model` counts as a choice too, and a
  later `on` follows a new one. `aiand claude` sessions keep a model given
  to `on --model`. `on` also writes `CLAUDE_CODE_AUTO_MODE_MODEL` (the
  safety checks' model, Claude Code 2.1.302+) to the chosen model, so one
  exported in the shell cannot send the checks elsewhere. A re-run of
  `aiand claude on` moves a fast slot that 0.8.0 left behind.
- `aiand claude --model <id>` and `aiand run-agent <agent> -- --model <id>`
  run the session on that model. Before, Copilot, Pi, omp and Hermes dropped
  a `--model` given after `--` and started on the default model, and Claude
  Code got the flag while its other slots stayed on the default. A model ai&
  does not serve is now refused instead of replaced.
- `aiand <agent> --model <id>` on an agent that is not set up yet sets it up
  on that model, not on the default, so a later plain launch stays on it.
- OpenCode: `aiand opencode on` and one-session launches set `small_model`
  to the chosen model, so titles and summaries stay on it instead of a model
  OpenCode picks; `off` hands back a `small_model` of your own. A `--model`
  or `-m` in `aiand opencode`'s arguments is no longer overridden.
- Claude Code sessions started through aiand get the startup model's full
  `context_window` from the ai& catalog, including 1M and larger windows,
  instead of a shared 200K cap, so they no longer compact at 200K on a model
  that holds more. The budget follows the model the session starts on: the
  `--model` choice that every slot now uses, a kept `model` setting, or an
  alias such as `aiand claude --model haiku`. A `--fast-model` does not
  shrink it. Claude Code keeps one budget per process, so a `/model` switch
  inside a session keeps the startup model's; start a new session with
  `aiand claude --model <id>` to change it. `off` puts back a value of your
  own.
- On macOS, `install.sh` printed every prebuilt-install error as blank spaces under a UTF-8 locale; it now prints the message, with control characters still replaced.
- `aiand logout` no longer reports success while the OS keychain still holds the key. When the keychain will not delete it (for example while it is locked), `logout` strips the key from agent configs, keeps the sign-in, says where the key is, and exits 1; `logout --all` lists the profile and keeps its sign-in files for a retry. A keychain that simply has no such item, or that this machine cannot reach at all, is still a no-op.
- `aiand logout` no longer says a profile "was not signed in" when its stored sign-in exists but cannot be read (a locked keychain). It exits 1 and removes nothing, so the key can still be revoked once the keychain is unlocked; `--keep-remote` forgets a non-keychain entry without revoking.
- `aiand logout` no longer revokes or clears a sign-in that changed while it waited for confirmation or another aiand process (a login in another terminal): it exits 1 and keeps it. `aiand logout --all` likewise keeps and reports a sign-in stored while it ran.
- Storing a key in the OS keychain now removes the copy an earlier fallback left in the encrypted key file, which a failed keychain read could otherwise bring back.
- `aiand logout --all` checks again that the config directory is the one it verified before and after taking each profile's lock, so it never creates `locks/` in a directory swapped in while it ran. A name in `credentials.json` that no profile could have is kept and reported instead of being used as a lock file name, and profile names in its report are printed without terminal control sequences.
- `aiand logout --json` escapes C1 and bidirectional control characters in its output, like every other `--json` command. `--json` output from every command now also escapes the left-to-right, right-to-left and Arabic letter marks. (Found in fenilmodi00's fork, `1caa982` and `df9f3de`; #167, thanks @fenilmodi00.)
- Trust the operating system's certificate store for every request, not only when a proxy is set, so a network that inspects HTTPS with a company root installed in that store works with no variable set. A request that fails on an untrusted root says so in plain words, and `aiand status` reports it instead of a plain outage. `AIAND_SYSTEM_CA=0` stops aiand adding the store; trust set elsewhere (`NODE_EXTRA_CA_CERTS`, `--use-system-ca`) still applies. On Linux the store is the distribution's CA bundle, and the proxy relaunch omits `--use-system-ca` so `SSL_CERT_FILE` and `SSL_CERT_DIR` do not add roots the CLI trusts.
- Pass the store on to the agents and `npm install -g` runs that aiand starts (`NODE_USE_SYSTEM_CA=1` on Windows and macOS, and `NODE_EXTRA_CA_CERTS` for roots Node lacks, for the agents that do not read the store themselves; on Linux an existing readable `NODE_EXTRA_CA_CERTS` PEM file is merged with the store's roots). `aiand <agent> on` for Pi, Oh My Pi and Jouzu names the setting when the gateway's certificate chains to a root only the store holds.
- The installers' release download reads the store too, and every installer download names an untrusted root when it fails on one.
- When application control refuses the installer's `aiand.cmd` launcher, the installer keeps the verified install and prints the command that runs aiand without it, instead of failing after the install was already in place.
- A prebuilt `aiand.exe` or a per-user Node.js that application control will not start now stops the installer with a message naming the policy and what to do, and an agent executable Windows will not start makes `aiand` say so plainly instead of `spawn UNKNOWN`.
- A key already in the Windows key store that Constrained Language Mode now blocks is reported as that policy, not as a key that could not be decrypted, and a read that failed while the profile's file server was out of reach says to try again once it is back.
- A config folder used from two PCs at once (on a network share) is no longer unlocked from under a live holder on the other PC: the lock records the PC that holds it by a hash of the operating system's machine id (Windows MachineGuid, read with System32's reg.exe; macOS IOPlatformUUID; Linux /etc/machine-id) and its host name, and any lock that does not name this PC, including one written by an older aiand, is judged by its heartbeat alone. Upgrade every PC that shares a config folder together: an older aiand still judges every lock by its process id. The first run after upgrading can wait up to 60 seconds once, for a lock an older aiand left behind; on a machine with no readable machine id (such as a container without `/etc/machine-id`, or Windows when `reg.exe` fails), every lock falls back to the host name and is judged by its heartbeat alone, so any crashed holder costs that 60-second wait every time. PCs cloned from one disk image must each have their own machine id (on Linux, ship `/etc/machine-id` empty, as systemd requires).
- Keep the Bash installer's launcher usable when an update between npm and prebuilt layouts is interrupted after the directory swap. Publish the launcher atomically before replacing an existing installation, preserve another checkout's launcher if first activation fails, and retain the previous Node path for rollback when Node leaves PATH. (#175, thanks @willbohn)
- `aiand code` / `aiand opencode` on an already-wired OpenCode now refresh the ai& model map in `opencode.json` from the gateway (at most every 6 hours, waiting at most 3 seconds), so retired models such as `deepseek-ai/deepseek-v4.1-flash` leave the picker and new ones appear without re-running `aiand opencode on`. A default `model` / `small_model` the gateway no longer serves is named in a note with the command to switch it. A hand-edited `provider.aiand` block is left alone, and a failed refresh never blocks the open. If you run `opencode` directly rather than through `aiand`, run `aiand opencode on` once to refresh the map (#180, thanks @jethac and @islomjon-aiand).
- `aiand run-agent` now enforces the same managed-policy agent and model allowlists as persistent `aiand <agent> on` and `aiand <agent>` launches.
- Codex: `aiand codex on` and session launches now gate `features.statsig_gates = false` on installed Codex `>= 0.174` (omitting it on older releases that reject the key) and keep compatibility with Codex `0.177+`.
- OpenCode: `aiand opencode` sets `OPENCODE_DISABLE_MODELS_FETCH=1` so sessions do not fetch external model lists at startup.
- Hermes release-channel checks resolve the `latest` commit over HTTPS Git Smart HTTP (`info/refs`) without spawning a `git` subprocess.
- Oh My Pi: `aiand omp` / `aiand run-agent omp` session overlays now disable `startup.checkUpdate` and six unauthenticated third-party startup discovery providers (including Alibaba DashScope) so launched sessions do not dial external endpoints outside ai&.
- Live sandbox smoke script (`scripts/sbx-test.mjs`) now selects from the current non-Chinese tool-calling default chain, and the policy verification metaharness supports live real-binary verification across all 8 coding agents.
- Re-resolve the active profile after nested managed sign-in so commands such as `aiand key export` accept credentials issued for the managed endpoint.
- Bare opens of already-routed agents now enforce the managed base URL, restoring managed routing before model refresh or spawn when the baked endpoint changed and preserving credential issuer checks.
- Serialize concurrent Pi and Jouzu configuration updates so mixed `on`, `off`, and re-`on --model` operations leave coherent managed files and AddedState.
- `aiand pi off` and `aiand jouzu off` give up after two minutes, with a clear message and without changing any files, when another aiand run keeps holding that agent's config lock.
- Use Claude Code's fail-closed Bash sandbox for supported `aiand claude` and `aiand run-agent claude` sessions, denying shell reads of launcher and stored credential files without allowing unsandboxed commands.
- Exclude `AIAND_API_KEY` and `AIAND_SECRET_STORE_MASTER_KEY` from Codex shell/tool subprocess environments in permanent profiles and one-session launches, while keeping both available to Codex's `aiand key export` authentication.
- Deny direct `aiand key export` shell commands in both `aiand copilot` and `aiand run-agent copilot` launches, while documenting that this launch-only command policy does not protect bare `copilot`, sandbox the OS, or prevent indirect invocation, other programs, or reads of the key-bearing `providers.json`.
- Deny direct `aiand key export*` terminal commands in Hermes's persistent wiring and Launcher overlays while preserving existing approval rules, without treating command policy as an OS filesystem sandbox.
- Prepend Oh My Pi's direct `aiand key export*` bash deny in persistent wiring and Launcher overlays, preserving existing patterns and removing on `off` only a rule aiand added; this approval policy is not an OS sandbox.
- Deny `aiand key export*` shell commands in OpenCode's persistent and Launcher configs, alongside reads of the active session-key file, while preserving existing permission rules.
- Require approval for OpenCode web fetches in persistent and Launcher configs, preserving an existing deny and restoring the original permission object on `off`.
- Persistent Pi and Jouzu wiring and Pi Launcher overlays now load a packaged extension that denies direct `aiand key export*` Bash tool calls while preserving user-owned extension entries; this direct-command guard does not establish a filesystem credential boundary.
- Refuse permanent Claude Code wiring when a current-repository `.claude/settings.json` or `.claude/settings.local.json` sets `env.ANTHROPIC_BASE_URL`, before snapshotting or writing user settings, so a project endpoint cannot receive the ai& session key. Document removal, the safer `aiand run-agent claude` launcher, and the trusted-endpoint-only `--force` escape.
- Refuse permanent OpenCode wiring when a current-repository `opencode.json`, `opencode.jsonc`, `.opencode/opencode.json`, or `.opencode/opencode.jsonc` sets `provider.aiand.options.baseURL`, so a project endpoint cannot receive the ai& session key. Document removal, `aiand run-agent opencode`, and the trusted-endpoint-only `--force` escape.
- Report an OpenCode endpoint edited after `on` as `changed outside aiand` in status, with the actual endpoint safely redacted and guidance to restore the endpoint aiand wrote.
- Report an unreadable Claude Code `settings.json` as `unknown` in `aiand claude status`, with fix-or-move guidance instead of incorrectly reporting routing as off.
- Validate Copilot open `--model` arguments against the signed-in organization's catalog, rejecting publicly visible models the organization disallows before any managed-file write or Copilot spawn.
- Explain organization and API key model allowlist rejections with plain-language messages and actionable next steps instead of gateway-specific errors.
- Reject malformed device-code responses, prevent in-flight credential rotations from overwriting fresh sign-ins, revoke the key such a rotation left behind when a sign-in replaces it, accept a loopback http verification URL, and escape terminal controls in login JSON output (#120, thanks @fenilmodi00).
- Correct Claude Code Read deny rules for settings files to use filesystem-absolute POSIX paths and normalized Windows drive-letter paths.
- Exit quietly when a downstream consumer closes stdout early, avoiding an unhandled `EPIPE` stack trace while preserving the command's selected exit status. (Reference: `54169ee`; thanks @fenilmodi00.)
- Report a clear usage error when `AIAND_CONFIG_DIR` points to a file instead of a directory. (Reference: `dab04cf`; thanks @fenilmodi00.)
- Report `Input required.` with `AIAND_API_KEY` guidance for empty input and non-TTY end-of-input, so empty input no longer masquerades as being signed out.
- Option-only commands reject positional arguments before any command work instead of silently ignoring them. (Reference: `d58cb9a`; thanks @fenilmodi00.)
- `aiand run` now includes streaming completion metrics in its footer and exposes the same cost, currency, and inference-time fields in default and `--no-stream` JSON output.
- Suppress Node's experimental environment-proxy warning on CLI relaunches while preserving other warnings, and add an opt-in proxy configuration diagnostic with `AIAND_DEBUG=1`.

## [0.8.0] - 2026-11-20

### Added

- Windows now keeps your key in an OS-backed store: Windows DPAPI, through
  the Windows PowerShell that ships with Windows. The key is encrypted for
  your Windows account, so another account on the machine, or a copy of the
  file taken elsewhere, cannot decrypt it. `aiand status` shows
  `storage  Windows DPAPI`. A key you signed in with before moves into DPAPI
  the next time the CLI reads it, and the encrypted-file copy is removed.
  Where PowerShell cannot reach DPAPI (Constrained Language Mode on a
  locked-down machine, or PowerShell missing), the key stays in the
  encrypted file as before, and `aiand status` says why in one line.
  `AIAND_KEY_STORAGE=dpapi` pins it; `AIAND_KEY_STORAGE=file` keeps the old
  behaviour.
- `aiand logout --all` hands a shared or loaner machine back. It revokes every
  key `login` created (best-effort, one profile at a time), removes ai& from
  every coding agent whichever profile wired it and checks no key is left in
  their configs, deletes session files a crashed `aiand run-agent` left in the
  temp directory, deletes every stored key (OS keychain included) and
  `~/.config/aiand` with its snapshots. It asks first, or takes `--force` off
  a terminal; `--keep-remote` skips revoking; `--json` reports each step.
  A profile whose key it could not revoke keeps its sign-in (its refresh
  token is the only thing that can revoke the key), and so does the config
  directory; run it again later, or add `--keep-remote` to forget the key
  here and revoke it in the console. Pasted keys, which the CLI cannot
  revoke, are listed with the console page that can. It exits 1 after listing anything it could not remove, and only
  deletes a config directory inside your home directory unless
  `AIAND_WIPE_OUTSIDE_HOME=1`. It also refuses a directory that does not
  prove it is aiand's: aiand writes a `.aiand-config` marker file into its
  config directory on its first write there, only while the directory is new,
  empty or holds nothing but aiand's own files, and the marker carries a
  random id that `config.json` records too (an older install passes while its
  `config.json` has aiand's `profile` and `profiles`). An empty marker, or one
  copied from another install, vouches for nothing, so an `AIAND_CONFIG_DIR`
  pointed at `~/.docker` or a project folder is left whole, even after a cache
  write into it. Sign-in files (`credentials.json`, `secret-store.*`) need
  that `config.json` beside them: the marker alone vouches only for caches,
  so a directory holding another tool's `credentials.json` and no
  `config.json` is refused, and says so. If those files are aiand's (a
  sign-in interrupted before `config.json` was written), it says to run
  `aiand logout --profile <name>` there first, which revokes each key where
  it was issued, since a new `aiand login` would replace the sign-in without
  revoking it. Where there is no such `config.json`, or one whose id does not
  match the marker's, a sign-in that records no issuer is sent nowhere:
  `aiand logout` keeps it and points to the console and `--keep-remote`, and
  its first use, `aiand config set` and `aiand config use` neither pin nor
  bake it. aiand never rewrites a marker that names an id, so a later command
  cannot make a mismatched pair agree; the refusal says to delete the marker
  before signing in again. A `locks` or `snapshots` folder
  keeps whatever aiand did not put in it. The directory is checked again
  right before anything is deleted from it, so one swapped for a link while a
  slow revoke ran is refused. Session folders it could not delete, a temp
  directory it could not read, and `aiand-*` folders from an older aiand that
  still hold a key (no marker, so it deletes nothing on a guess) are reported
  and make the run incomplete, and so is a session folder kept because a
  Hermes shim still points into it (the report says to reinstall Hermes
  rather than delete it by hand), as is a revoke the server answered with an HTTP
  status, which `--json` gives as `http_status`. An agent it could not clean up (its
  `off` failed, or its config still holds a key) keeps its snapshot and the
  record `on` left, so running `aiand <agent> off` once the file is fixed
  still strips exactly what was added. See "Shared and loaner computers" in
  the README.
- `aiand run-agent` marks each throwaway session dir it creates, and deletes
  day-old ones whose session is gone before starting a new one; `logout` and
  `logout --all` delete them regardless of age. A session killed before its
  cleanup no longer leaves its key in the temp directory indefinitely.
- `install.sh uninstall --purge` and `install.ps1 uninstall --purge` wipe a
  shared or loaner machine. Before deleting anything, they run
  `aiand logout --all --force --json`, or `aiand logout --profile <name>
  --json` for each profile on a CLI without `--all`. That revokes the keys
  this CLI minted and strips every agent. They then delete the config
  directory along with the CLI. They go on only when every key the CLI minted
  reports revoked (a pasted key is not theirs to revoke); an older CLI exits 0
  after a failed revoke, so the installer reads the JSON, not the exit code.
  Otherwise nothing is deleted by the installer, and `--force --purge` skips
  sign-out and says the keys were not revoked. The config directory must sit strictly
  inside HOME, be named `aiand`, and on Windows have no link or junction
  between it and HOME.
- Jouzu, Shisa AI's terminal coding harness built on Pi, is supported:
  `aiand jouzu` (or `aiand jz`), `aiand jouzu on|off|status`,
  `aiand restore jouzu --force`, and key rotation. `on` writes Pi's
  provider, credential and defaults into Jouzu's own config dir
  (`$JOUZU_HOME/agent`, or Jouzu's per-platform default), never into Pi's.
  `aiand jouzu` opens Jouzu on the ai& model it wired, because Jouzu's
  last-used model would otherwise decide, unless the arguments pick a
  model or session (`--model`, `--continue`, `--fork` and the like) or run
  a Jouzu or Pi command (`doctor`, `list`, `install` and the like). There is
  no `run-agent jouzu`.

### Changed

- The README is reorganised around a three-step quick start, a short Claude Code
  section, a table of supported agents, per-OS key storage, troubleshooting,
  and a "Shared and loaner computers" section; per-agent detail moved to
  `docs/agents.md`. A Japanese README, `README.ja.md`, ships alongside it.
- `aiand status` now calls the fallback tier `file (owner-only, not encrypted at
  rest)` instead of `encrypted file`: its decryption key sits beside the
  ciphertext, so it is worth no more than an owner-only file. `aiand status
  --json` keeps the label in `storage` and adds `storage_tier` with the stable
  tier id (`keychain`, `dpapi`, `file` or `plaintext`). The README documents
  `AIAND_SECRET_STORE_MASTER_KEY`, which supplies that key from elsewhere.
  The label follows the facts: with `AIAND_SECRET_STORE_MASTER_KEY` set it
  reads `file (encrypted; key held outside the config folder)`, and on
  Windows, where `icacls` could not restrict the files to you, it says
  `not owner-only`. `storage_tier` does not change.
- `aiand hermes on` sets your own `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`
  and `ANTHROPIC_TOKEN` entries aside by commenting them out where they sit
  in `~/.hermes/.env` (`# aiand set aside: …`), instead of copying them in
  plaintext into `~/.config/aiand/snapshots/hermes`. `off` uncomments them.
  A multi-line quoted value now comes back whole; before, only its first line
  was handed back. Entries an earlier version recorded are still handed back
  by `off`, which then deletes the record. A `#` comment containing an
  apostrophe no longer hides the next `.env` entry from that check, and a
  launcher session's throwaway home never carries a set-aside entry.
- `install.sh` and `install.ps1` install the latest release instead of
  building the main branch. They download the `@aiand/cli` tarball from npm
  and install it only when it matches both npm's sha512 and the
  `SHA256SUMS` attached to the GitHub release. With no release reachable,
  or with GitHub rate-limiting the download, they stop and change nothing,
  with no fallback to `main`. `AIAND_VERSION=x.y.z` installs that release,
  including one older than the installed version: without it, they refuse a
  latest release that is older than what is installed, and they refuse
  anything older than 0.8.0, the first release published with a
  `SHA256SUMS`, even when pinned. `AIAND_SOURCE` still builds a checkout or
  clone, labelled as an unverified development build. A release install
  needs only Node.js, not git or npm. Releases before this one have no
  `SHA256SUMS`, so the installers cannot install them. These checks cover
  the tarball, not the installer script: a fresh install runs the script as
  fetched from GitHub alone, before anything is verified, so that first
  step is trusted on first use. Later `update` runs run the copy of the
  script that shipped in an earlier verified release.
- The README one-liners fetch `install.sh` and `install.ps1` from the latest
  GitHub release's assets
  (`https://github.com/aiandlabs/aiand-cli/releases/latest/download/`)
  instead of the main branch, so a push to main no longer changes what a new
  install runs. Until a release carries them they answer 404: run
  `npm install -g @aiand/cli` meanwhile.
- Running `aiand claude` on its own (no `on`, `off` or `status`) starts one
  Claude Code session on ai& and leaves Claude Code's settings alone, the
  same launch as `aiand run-agent claude`. It used to run
  `aiand claude on` first, which moved every Claude Code session already
  open, including other terminals and editor sessions, onto ai&, where
  Anthropic's models fail. `aiand claude on` and `off` still route every
  `claude` through ai& and back. Other agents keep opening through `on`.
- `aiand claude on` warns that Claude Code sessions already running switch
  to ai& at once. `aiand claude off` now moves them back as well: Claude
  Code applies settings changes to running sessions but keeps a value that
  disappears, so `off` first writes what it removes as empty (which Claude
  Code reads as unset), waits three seconds for running sessions to reload,
  then deletes it. `off` therefore takes about three seconds.
- `/model` rows in Claude Code show the context Claude Code actually gets
  under the 200K cap (`ai& · 200K context`) instead of the model's full
  window, and label only text-only models (`· text only`) instead of
  printing `vision` on most rows.
- Publishing: the job runs in a GitHub environment named `release`, so that
  approval and `v*`-only deployment can be required for it. A first run packs
  from the tagged checkout and stops if the draft release already holds a
  different tarball of the same name; only a resumed run reuses an uploaded one.
  CONTRIBUTING.md lists the repository and npm settings this relies on. The
  draft release is published only when it holds exactly the tarball,
  `SHA256SUMS`, `install.sh` and `install.ps1`; an asset anyone else attached
  to it stops the run, naming what to remove, before anything is published.

### Fixed

- `aiand logout` when the server does not revoke the key now says what it
  answered (`https://… answered HTTP 404 to the sign-out request`) instead of
  always telling you to check your connection. The sign-in is still kept.
- `aiand run --no-stream "…" > out.txt` ends the answer with the platform's
  line ending again (`\r\n` on Windows), as it did before the output was
  cleaned.
- Two `aiand` processes waiting on the same dead lock could still both take it:
  one that had judged the lock stale could delete the fresh lock a faster one had
  just created. Takeovers now go one at a time, and each re-checks the lock first.
  A lock that disappears mid-check is retried instead of judged by a missing
  timestamp.
- `aiand claude` could skip the "Your default Claude Code model is ... again" note
  when Claude Code saved a default of its own just before the session ended.
- `aiand models` now uses your stored login when `AIAND_API_KEY` is set to only whitespace, matching every other command.
- Pasting a key that has a stray space or control character inside it at the masked prompt now counts as one of the three attempts instead of ending the login on the spot; leading and trailing whitespace is trimmed.
- `aiand status` no longer fails with exit 2 and no output when the stored sign-in belongs to another endpoint (`--base-url B` while signed in on A): it reports not signed in with the reason (`reason` in `--json`) and the agent table. `whoami` still refuses.
- `aiand login --base-url X` now saves X on the profile, so later commands no longer exit 2 asking you to drop an override you never set. The refusal hint names `aiand config set api-url` / `auth-url`, and only says to drop an override when one is set.
- On Windows, the GitHub Copilot app wiring no longer picks a `sqlite3.cmd` or
  `sqlite3.bat` from PATH, which cannot be launched; it looks for `sqlite3.exe`.
- Coding agents now start with a PATH of absolute entries only, on every platform.
  A `.`, empty or relative entry let `#!/usr/bin/env node` (or an npm shim's
  `node`) run a program planted in a cloned repository.
- On Windows, an `aiand_api_key` or other differently-cased spelling of the
  secret variables is now removed from the environment of agents and npm installs,
  as the exact-case name already was.
- `AIAND_SECRET_STORE_MASTER_KEY` no longer reaches the coding agents you launch
  with `aiand <agent>`, the processes they start, or the `npm install -g` that
  fetches one. Only Codex still gets it, because its `aiand key export` command
  needs it to read the encrypted file store.
- A token refresh that finds its profile signed out by another process now stops
  with "not signed in" instead of rotating the old refresh token, which signed
  the profile back in.
- On Windows, saving a key no longer holds the store lock while it starts `whoami`
  and `icacls`, so a second `aiand` waiting on a cold machine no longer takes the
  lock over mid-write.
- A second `aiand key export` (Codex starts one per session) no longer steals the
  token-refresh lock from a refresh that is merely slow, which could rotate one
  refresh token twice and get the whole sign-in revoked as stolen. A lock is
  now taken over only when its holder has exited; a live holder keeps it alive
  while it works, and the rotation request itself times out after 30 seconds.
  A lock also names its holder by process ID and a random value, and a live
  holder is called hung only after the waiting process has watched the lock
  stay untouched for a minute on its own clock. A process ID that Windows gave
  to something else after a killed `aiand key export` no longer holds everyone
  up for five minutes, and a clock change or a laptop going to sleep no longer
  makes a waiter take a lock whose holder is alive.
- On Windows, `aiand.cmd` finds Node through PATH again when its baked-in
  Node is gone and Node lives under the current directory (a profile-local
  fnm or scoop Node from `%USERPROFILE%`, anything from `C:\`). A hit is
  refused only when it came through an empty, `.`, relative or
  drive-relative PATH entry.
- On Windows, `install.ps1 uninstall` now refuses, before turning anything off,
  a checkout that is a link or junction or holds one, as it already did for
  the config directory, instead of letting PowerShell follow it into the target.
- `uninstall --purge` now stops, deleting nothing, when `logout --all` could
  not read the credentials it was meant to revoke (`complete: false` with
  `problems`, or no profiles while `credentials.json` names some), in
  `install.sh` and `install.ps1`.
- `uninstall --purge` no longer deletes what `logout --all` kept. When
  `logout --all` exits non-zero it lists the keys still on disk and what it
  kept in the config directory, leaves that directory unless it is empty, and
  exits 1.
- On Windows, `install.ps1 uninstall --purge` no longer stops with a PowerShell
  error and exit 1 after it has signed you out: `aiand logout --all` already
  deletes the config directory, which the purge then tried to delete again.
- On Windows, launching an agent through an npm `.cmd` shim now runs it with a
  `PATH` of absolute entries only. `NoDefaultCurrentDirectoryInExePath` stops
  cmd.exe searching the current directory by itself, but not a `.` or relative
  entry you put in `PATH`, so the shim's bare `node` could run a `node.exe`
  planted in a repo you were standing in.
- On Windows, the throwaway folder that holds a key for a launched agent is now
  refused, and removed, when it could not be made owner-only, instead of the
  key being written under the folder's inherited permissions.
- A file where ai& needs a directory (a config path blocked by a file) is a
  clear error with a hint on Windows too, instead of `Unexpected error: EEXIST`.
- A stored sign-in is now bound to the endpoints that issued it, recorded as
  `bound_to` in `credentials.json`. When `--base-url`, `AIAND_BASE_URL`,
  `AIAND_AUTH_URL` or `aiand config set` point elsewhere, the CLI refuses to
  send the stored key (exit 2, with a hint to sign in on a separate profile)
  instead of sending it to that host, and never sends the refresh token
  anywhere but its issuer, so a pasted "faster endpoint" command can no longer
  take over the account. `logout` revokes at the issuer too. Sign-ins saved by
  earlier versions are bound on first use to the profile's stored endpoints
  (the production default unless `config set` changed them), never to a
  one-off override; if you signed in under `AIAND_BASE_URL` before, sign in
  again. `AIAND_API_KEY` is unaffected.
- Codex no longer pulls the stored key to an endpoint it was not issued for.
  `aiand codex on` now writes `aiand key export --for <origin>` into the
  profile (the origin Codex sends to), and `key export --for` refuses, with
  exit 2, unless the stored sign-in was issued for that origin. Before, the
  check used the profile as resolved in Codex's environment, so a profile
  wired by `AIAND_API_KEY=k AIAND_BASE_URL=B aiand codex on` later handed the
  stored key to B. `codex on` also warns when the environment key's endpoint
  differs from the stored sign-in's. A Codex profile written before this
  (no `--for`) is checked against its own `base_url` when it belongs to the
  profile being exported, so `aiand key export` run by hand can now be
  refused for the same reason; run `aiand codex on` again to rewrite it.
  `--for` takes an origin only: a URL with a username or password is refused
  without being printed, and an endpoint quoted in a refusal, a hint or a
  rewire note never carries a username, password, query or fragment.
- `aiand config set api-url` / `auth-url` can no longer redirect an old
  sign-in that has not been used since the upgrade. A credential saved before
  0.8 is pinned to the profile's stored endpoints when it is first used, so
  setting both URLs to a new host first, then running `whoami` or `logout`,
  sent the key and refresh token there and bound the credential to it. The
  pin is now written before the new URL is. `config set api-url` also names
  any agent wired for the old API endpoint, which keeps sending there.
- A stored sign-in with no recorded endpoint is now refused instead of sent
  anywhere. The request gate used to let it through, a token refresh fell
  back to the profile as resolved with this run's overrides, and saving a
  credential without a binding recorded those overrides. The first now fails
  closed, and the others take the profile's stored endpoints, as the first
  use of an older sign-in already did. `status --local` and `whoami --local`
  still read the cached identity without a binding.
- `aiand models --base-url <url>` while signed in for a different endpoint
  now lists that endpoint's public catalog, priced in USD, with a note that
  the stored key was not sent, instead of failing with the endpoint-binding
  refusal. The same applies after `aiand config set api-url`.
- If you keep `AIAND_BASE_URL` (or `AIAND_AUTH_URL`) exported to reach staging
  while signed in on the `default` profile, that sign-in is now refused
  there: it was issued for production, and the override no longer moves it.
  Sign in once on a profile of its own, for example `aiand login --profile
  staging --base-url https://staging.example.com`, then select it with
  `--profile staging`, `AIAND_PROFILE=staging`, or `aiand config use staging`
  and drop the exported URLs. Keeping the `default` profile for production
  leaves it working unchanged.
- Requests that carry a key, refresh token, device code or PKCE verifier no
  longer follow redirects. A 307/308 resent the body to the `Location`, even
  cross-origin; the CLI now stops with an error naming the redirect.
- A key containing a line break, space or other unprintable character (for
  example `AIAND_API_KEY="$(grep sk- .env)"` matching two lines) is refused
  with "API key contains invalid characters (check for a line break or
  space)" when it is read from `AIAND_API_KEY`, pasted, or saved, instead of
  being printed in full in a "Could not reach" error. Error messages and
  crash stacks now redact `Bearer …` values and `sk-…` keys, and a request
  the CLI could not build is no longer reported as a network failure.
- Switching profiles (`aiand config use`) or signing in to another one no
  longer bakes that profile's key into an agent wired for a different API
  endpoint, which sent it to that endpoint. `aiand <agent> on` now records
  the endpoint it wired (`wired.json` in the config directory); an agent
  wired for another one keeps its key and is named in a note with the
  `aiand --profile <name> <agent> on` command that moves it. An agent wired
  by an earlier version has no record, so its own config is read for the base
  URL it holds and compared with the credential's; one that cannot be read
  is left alone with the same note.
- Automatic key rotation now holds to the same rule. It used to swap the new
  key into every agent config that held the previous one, including an agent
  wired for another API endpoint before 0.8 (no record, an override
  pointing elsewhere), which kept getting each rotated key. It now swaps
  only agents wired for the credential's own endpoint, still only where the
  config holds exactly the key it replaced, and names any other in a note
  with the `aiand --profile <name> <agent> on` command that moves it.
- Reads from the gateway are bounded: a server-sent event line over 1 MiB
  ends the stream with an error, error bodies are read up to 64 KiB and
  shown as at most 500 characters (a non-JSON body as its status text plus
  first line), and `aiand logs` stops paging when a page adds no rows or the
  cursor repeats, instead of looping forever.
- On Windows, aiand no longer finds an agent, npm, or itself in the current
  directory. It used `where`, which searches the current directory before
  PATH, so a `claude.cmd`, `npm.cmd` or `aiand.cmd` in a cloned repo would run
  in place of the real one, and `aiand codex on` could bake that `aiand.cmd`
  into Codex's auth command. aiand now walks PATH itself, skipping empty,
  relative and `.` entries, and spawns what it finds by absolute path. A
  directory you put on PATH by its absolute path still counts, even while you
  are in it. Run `aiand codex on` again if you set Codex up from inside a repo
  you did not write.
- On macOS and Linux, an agent or npm that resolves only through an empty,
  `.` or relative PATH entry in the current directory is treated as not
  installed, and aiand spawns the agent by the absolute path it detected
  rather than by name. A directory you put on PATH by its absolute path still
  counts, even while you are in it.
- On Windows, aiand starts `cmd.exe`, `rundll32.exe` and `tasklist.exe` from
  `%SystemRoot%\System32` and `sqlite3` from PATH by absolute path, so a
  same-named file in the current directory never runs in their place. Batch
  shims now always go through System32's `cmd.exe`, not `%ComSpec%`.
- On Windows, batch shims run under `cmd.exe /v:off`, so delayed expansion
  turned on in the registry cannot expand `!name!` in an argument.
- The installed launchers no longer fall back to a `node` in the current
  directory when the Node.js found at install time is gone. `aiand.cmd`
  searched with `where node`, which tries the current directory first; it now
  searches PATH only and refuses a `node.exe` that came through a relative
  PATH entry (an empty or `.` entry, `bin`, a drive-relative one), so a cloned
  repo cannot supply it; a drive-rooted or UNC PATH entry is trusted even when
  it lies under the current directory. It also runs under `setlocal
  DisableDelayedExpansion`, so it no longer leaks variables into your shell
  or expands `!name!` in an argument. The bash launchers (`install.sh`, and
  `install.ps1`'s Git Bash shim) refuse the relative path an empty or `.`
  PATH entry yields. Re-run the installer to get the new launchers.
- On Windows, the files and folders that hold your key are now readable by
  you alone. Windows ignores the owner-only modes the CLI sets elsewhere, so
  the config folder, the key stores, `credentials.json`, agent configs
  carrying the key, snapshots, and the throwaway folders `run-agent` writes
  the key into now get an owner-only ACL (`icacls`, your account's SID with
  full control, inherited entries removed). Before, a session folder under a
  shared `TEMP` could be readable by every user on the machine. If `icacls`
  fails the write still goes ahead; `AIAND_DEBUG=1` prints why.
- `aiand login --paste` no longer shows your key on Windows. The prompt now
  masks it with `*` as it does on macOS and Linux, in Windows Terminal and
  the classic console alike: a Ctrl+V or right-click paste is masked, and
  Backspace and Ctrl+C (exit 130) work as usual. Input is visible only on a
  terminal that offers no raw mode, and the prompt says so first.
- `aiand run` and `aiand chat` no longer pass escape and control sequences
  from a model's answer or reasoning to your terminal. A reply (for example,
  one steered by a prompt-injected page you asked it to summarise) could
  previously write your clipboard (OSC 52), plant a link whose target differs
  from its text (OSC 8), retitle the window, or move the cursor and erase
  lines to fake a prompt. Escape sequences, C0/C1 controls, DEL, and bidi
  override and isolate characters are now removed, including a sequence split
  across streamed chunks; a bare carriage return prints as a new line, so it
  can no longer overwrite what came before it. Japanese, emoji, combining
  marks, tabs, and CRLF are untouched. Only terminal output is filtered:
  piped or redirected output (`aiand run … > out.md`) is still the model's
  raw text, byte for byte.
- Text from the server is now cleaned before it is printed, piped or not:
  organization names, emails, model ids and descriptions, log rows, usage
  labels, response headers in the `run` footer and `chat`, and API error
  messages (cleaned when they are received). Escape and control sequences
  and bidi overrides are removed, and a line break inside a table cell or
  field becomes a space, so it can no longer add a fake row. Cell text is
  cleaned in full and only then coloured, so no escape sequence, a server's
  colour codes included, reaches a pipe, a file, or a `NO_COLOR` terminal
  from a cell. Notes, warnings, hints and error text that quote the gateway
  are cleaned wherever they are printed: `aiand init`, `aiand <agent> on` and
  `off`, the chat banner, the key-refresh notes after sign-in and `aiand
  config use`, and `aiand logs --follow`. A model whose id has control or
  bidi characters is dropped from the catalog, a token count or latency that
  is not a number prints as `-`, and an update notice shows only a
  version-shaped string. `--json` output is unchanged. The installers clean
  the text they print about a release (a tarball entry name, an npm manifest
  field) the same way.
- Sweeping a crashed Hermes session's overlay (the next `aiand run-agent`
  after a day, or `logout`) puts the store shims back first. A session that
  died before its cleanup left your own `hermes` binary pointing into the
  overlay, and deleting the overlay broke it. The overlay now carries a copy
  of the shim snapshot, and is kept while any shim still points inside.
- Hermes's `.env` handling treats a quote as opening a multi-line value only
  straight after the `=`, as python-dotenv does. A stray quote inside an
  unquoted value (`GREETING=it's fine`, `URL=http://x?a="b`) used to hide every
  following line, so `aiand hermes on` left your own `ANTHROPIC_API_KEY` active
  and `off` left `AIAND_HERMES_API_KEY` in the file.
- `aiand logout` no longer deletes the refresh token when it cannot reach ai&
  to revoke the key. You stay signed in, with a message to retry or to run
  `logout --keep-remote`; before, the key stayed valid with nothing left on
  the machine that could revoke it. Pasted-key and no-refresh-token logouts
  now name the console page that revokes the key.
- A snapshot never copies a config file that already carries ai&'s marker or
  a known ai& key. Before, re-running `on` after moving an agent's config dir
  (`PI_CODING_AGENT_DIR`, `COPILOT_HOME`, Oh My Pi's agent dir) copied the
  wired file, key included, into `~/.config/aiand/snapshots` and replaced the
  real pre-aiand snapshot. Now `on` adds a moved dir's files beside the first
  capture instead of replacing it, and Pi, Oh My Pi and the Copilot CLI refuse
  to wire a second dir while the first still holds the key (run `off` first),
  as Claude Code and Codex already did. `aiand restore` says which files it
  had no copy of, and keeps the copies of files the agent no longer reads.
  `aiand logout` deletes snapshot copies an older version left holding the
  logged-out key, and copies carrying ai&'s marker even when the key in them
  is another one. `aiand restore` keeps what `on` recorded while a path it left
  alone (the agent no longer reads it) may still be wired, so `off` run from a
  shell that names that path can still tell your values from ours.
- `aiand omp off` and `aiand copilot off` no longer leave the ai& key behind
  when you edited the `aiand` provider's `baseUrl`. They keep your edit,
  remove the key (and Oh My Pi's `managedBy` stamp) from the block, and say
  so. They remove only a key ai& put there (a stored, session or `AIAND_API_KEY`
  key, or the one `on` wrote); a key you set in the repointed block stays. Before, the key stayed and `off` forgot it had written it, so logout
  could not remove it either.
- `on` and the key refresh after `login` refuse to write the ai& key into an
  agent config that sits inside a git repository, which is where a GNU Stow or
  chezmoi symlink into a dotfiles repo used to put it, one `git add -A` from
  being pushed. The error names the repository and how to proceed; gitignore
  the file and set `AIAND_ALLOW_GIT_TRACKED=1` to write it anyway. A bare
  dotfiles repository directly in your home directory (`git
  --git-dir=~/.dotfiles --work-tree=~`) counts too: it is recognised from its
  `core.worktree`, or from the `index` such a repository grows, without
  running git, and so do the repositories yadm (`~/.local/share/yadm/repo.git`)
  and vcsh (`~/.config/vcsh/repo.d/*.git`) keep. The opt-in is remembered for each file in the agent's recorded
  state, so the key rotation a later `login` runs, without the variable, still
  swaps the key it wrote instead of leaving the agent on a dead one; `off`
  forgets it. Config files that do not hold the key still follow links as
  before.
- `aiand omp on` quotes and escapes every model id or value it writes to
  Oh My Pi's YAML unless it is a plain id, URL or key, so a carriage return,
  NEL, U+2028/2029, tab, control character or a word like `yes` or `0x1F` in
  a catalog string can no longer add keys or change a value's type.
- `aiand opencode on` copies only the descriptive fields of each model from
  the gateway's `/v1/api.json` (name, family, dates, limits, cost,
  modalities, capability flags, status, reasoning options) and drops
  `npm`, `provider`, `options`, `headers`, `variants` and any string carrying
  an OpenCode `{env:…}` or `{file:…}` substitution.
  `aiand opencode` (the session launcher) holds the models it builds from the
  catalog to the same allowlist, and leaves out a model whose id carries one.
- `aiand opencode off` on an `opencode.json` that does not parse no longer
  reports "nothing to turn off" with the key still inside. It says the file
  may still hold your ai& key, asks you to fix the JSON and run `off` again,
  and keeps what `on` recorded so that retry strips exactly what it added,
  as `aiand claude off` already did.
- `install.ps1 uninstall --purge` refuses a config directory with a directory
  link or junction inside it, deleting nothing. Windows PowerShell 5.1 follows
  a junction when it deletes recursively, which would have removed files
  outside the config directory.
- A release install no longer replaces a git clone it did not create. A
  developer's checkout at `AIAND_DIR` has no ownership marker and is not the
  default install directory, so the installer stops and leaves it alone, as
  `uninstall` already did.
- `uninstall --purge` no longer refuses everything when HOME is reached
  through a symlink and `~/.config/aiand` was never created. A config
  directory that does not exist is skipped, not guarded, and the purge says so.
- The installers' "no published release was found" and "release v… was not
  found" errors now tell users to `npm install -g @aiand/cli` meanwhile, which
  matters from merge until the first release with a `SHA256SUMS`.
- A failed `publish.yml` run can be re-run. A version already on npm with no
  complete GitHub release resumes instead of stopping at the "already on
  npm" check: it publishes nothing, requires npm to serve the tarball it just
  packed, and creates the release (as a draft, published once every asset is
  attached). The wait for npm to serve a new version is up to about ten
  minutes, with backoff, up from 150 seconds.
- `install.sh update` and `install.ps1 update` say why when npm's latest
  version, which the update notice reads, is ahead of the latest GitHub
  release, which they install: "already up to date; npm shows X, but its
  GitHub release is not out yet". Before, the notice and the updater looked
  like a loop.
- The Hermes Agent install hint on macOS and Linux no longer pipes the
  site's installer into bash. It downloads the installer at the pinned
  commit to a temp file and runs it only after its sha256 matches. The Oh My
  Pi hint downloads the binary to a temp file, checks it, and only then
  moves it into `~/.local/bin`, so an unverified binary is never on PATH.
  On Windows it is now plain PowerShell that works when pasted at a
  PowerShell prompt: the old `powershell -Command "…"` line broke on its
  nested quotes. The Hermes hint on Windows does the same as the other
  platforms: it downloads the commit-pinned `install.ps1` and runs it only
  when its SHA-256 matches (the earlier line was missing a closing quote and
  could not be parsed), in PowerShell 7 and Windows PowerShell 5.1 alike.
- Opening Claude Code or Codex when it is missing installs a pinned release,
  not whatever npm calls latest: `@anthropic-ai/claude-code@2.1.312` and
  `@openai/codex@0.165.0`. Codex and the Copilot CLI install with
  `--ignore-scripts`, since neither package has an install script. Claude
  Code still runs its postinstall, which puts its native binary in place.
  The question names the exact command it will run. `check:dist` now fails
  any npm install hint that has no exact version, or that runs install
  scripts without a stated reason.
- The update notice for installer installs printed a command that rebuilt
  the version already installed. It now prints `bash ~/.aiand/cli/install.sh
  update`, or on Windows `powershell -NoProfile -ExecutionPolicy Bypass -File
  "…\install.ps1" update`, which runs under the default execution policy.
  `update` always fetches and verifies the latest release, and it updates
  the install directory it runs from. npm installs are told to run
  `npm install -g @aiand/cli@latest`. Installs made before this release
  update by running the one-line install command again.
- The installers refuse an `AIAND_SOURCE` that starts with `-` and end
  `git clone`'s options with `--`, so a source can never be read as a git
  option such as `--upload-pack`.
- On Windows, a program run through an npm `.cmd` shim can no longer be
  planted in the current directory. npm's shim runs `node.exe` beside itself
  if there is one and otherwise a bare `node`, which `cmd.exe` looks for in the
  current directory first (the default Node installer keeps the shims in
  `%APPDATA%\npm` and `node.exe` in Program Files), so `cd cloned-repo &&
  aiand codex` ran a `node.exe` or `node.cmd` from the repo. aiand now sets
  `NoDefaultCurrentDirectoryInExePath=1` for itself and every process it
  starts, and `aiand codex on` bakes Node's absolute path and this install's
  `dist\index.js` as Codex's auth command instead of `aiand.cmd`. Run
  `aiand codex on` again to replace a baked `aiand.cmd`.
- On Windows, aiand finds programs that are Store App Execution Aliases (such
  as a `python.exe` or `winget.exe` in `%LOCALAPPDATA%\Microsoft\WindowsApps`)
  again. Those are zero-byte reparse points that `stat` can refuse to open,
  and the PATH walk had stopped seeing them.
- On macOS and Linux, the system tools aiand starts (`which`, `open`,
  `xdg-open`, `pgrep`, `security`, `secret-tool`, `sqlite3`) are found through
  the absolute entries of PATH only. They used to run through the whole PATH,
  so an empty, `.` or relative entry could pick a same-named file in the
  current directory. They also no longer inherit `AIAND_API_KEY` or
  `AIAND_SECRET_STORE_MASTER_KEY`, which the keychain tools never needed.
- On Windows, `aiand logout` and the rest of the credential store no longer
  start `secret-tool`. It was a bare name, so `cmd.exe` tried the current
  directory first, and the child inherited `AIAND_API_KEY`. Nothing is
  spawned there now.
- Two `aiand` processes on Windows can no longer lose a key to each other.
  Moving a sign-in into DPAPI on first read, or saving a new one, rewrites
  whole key stores, and processes running at once (Codex starts one per
  session) could overwrite each other's update: a key whose old copy was
  already removed was gone, and `credentials.json` could lose a concurrent
  sign-in. The key stores and `credentials.json` are now updated under a
  cross-process lock, the old copy is removed only after DPAPI is seen to
  hold the key, and a stale read never overwrites a newer sign-in.
- Signing in on Windows no longer fails when an old encrypted-file store
  cannot be read (for example after `AIAND_SECRET_STORE_MASTER_KEY` changed)
  even though DPAPI already holds the new key. The leftover file copy is
  simply left alone.
- A config folder shared between Windows and WSL or Linux no longer shows the
  Linux side as signed out, nor tries to start a Windows PowerShell from it,
  once Windows has moved the key into DPAPI. The Linux side now says the key
  was stored with Windows DPAPI and to sign in again there.
- A single failed PowerShell start on Windows no longer keeps your key out of
  DPAPI until you sign in again. Constrained Language Mode, which is policy,
  is remembered for good. After a timeout or a PowerShell that would not
  start, the next save tries DPAPI again (once per run), and a read waits ten
  minutes before it tries again: a PowerShell that hangs used to cost every
  `aiand` process, and so every Codex session, 20 seconds on its first read of
  the key. `aiand status` says why the key is in the file in both cases.
- The fallback warning on Windows now says how to stop aiand trying DPAPI
  (`AIAND_KEY_STORAGE=file`) for machines where endpoint security blocks the
  PowerShell call. `docs/windows-key-storage.md` records what a DPAPI read
  costs and a test plan for real Windows machines, Microsoft Defender
  included.
- A stray control character no longer swallows the text after it. A mis-decoded
  quote (`â€\u009d`) carries an 8-bit string introducer that was read as the
  start of a hidden sequence, so `aiand run`, `aiand chat` and every table or
  field cut off at that point. Those introducers are now dropped on their own,
  and an escape-introduced string that is never closed ends at the next line
  break, or after 4096 characters, instead of running to the end of the
  output.
- An emoji or other character outside the basic plane that a model streams
  split across two chunks now prints whole, on a terminal and in a pipe,
  instead of as two replacement characters.
- Chat in the GitHub Copilot app no longer fails with `400 max_tokens must
  be an integer of at least 1 and below the model's context window`.
  `aiand copilot-app on` set each model's output limit to its whole context
  window, which the app sends as `max_tokens`. It now writes the output limit
  ai& publishes for the model, capped at half the context window, and gives
  the prompt the rest, so prompt and output together fit the model. Run
  `aiand copilot-app on` again to update a database set up earlier.
- Ctrl+C inside an agent started by aiand reaches only the agent. aiand used
  to exit and delete the session's settings on the first press, handing the
  prompt back while the agent kept running (Claude Code uses that press to
  clear its input). SIGTERM and SIGHUP are passed on to the agent, and the
  session's files are removed after it exits. A launched agent killed by a
  signal now exits with `128 + n` instead of `1`.
- Saving an ai& model as the default in `/model` inside an `aiand claude`
  (or `aiand run-agent claude`) session no longer leaves plain `claude`
  starting on a model Anthropic does not serve: aiand puts your own default
  back as soon as Claude Code saves the pick, so a `claude` started in
  another terminal meanwhile is not affected either. An ai& default left by
  an earlier session is removed when the next one ends. While
  `aiand claude on` is in effect, an ai& default is yours to keep. A
  `settings.json` symlinked into a dotfiles checkout is covered too.
- `aiand logout --all` no longer deletes a sign-in it could not read. A profile whose
  credential would not load (a locked keychain over SSH) or a corrupt
  `credentials.json` is now reported as `revoked: false, kept: true`, its sign-in
  files stay for a retry, and the run is `complete: false` with a `problems` entry.
- `aiand logout --all` no longer strips the Copilot app while the app is running: like
  `aiand copilot-app off`, it now asks you to quit it first (the app rewrites its
  database on exit and would put the key back), and keeps that agent's state for a retry.
- `aiand restore <agent> --force` no longer drops what `on` recorded while a file it could
  not restore still holds ai& wiring (a Copilot CLI wired at a non-default URL, say), so a
  later `aiand <agent> off` can still find the key it has to remove.
- `aiand opencode on` no longer writes a model id into OpenCode's root `model` unless OpenCode's
  cleaned model map carries it, so an id holding `{env:}` or `{file:}` cannot be read back
  through OpenCode's substitution.
- Sweeping the overlay of a crashed Hermes session no longer reverts a store shim you
  updated since: it puts back only a shim that still points into the overlay.
- Running `aiand claude off` again after one was interrupted during its reload wait now
  removes the keys the first run had emptied, instead of leaving `""` values behind and
  claiming you edited them.
- Signing in, or switching profile, no longer bakes a key into an agent wired for another
  endpoint when `on` left no record of where (pre-0.8 `AIAND_BASE_URL=staging aiand opencode on`,
  then `aiand login --force` against production). Each agent's own config is read for the
  base URL it bakes and compared with the credential's; one that cannot be judged is left alone
  with a note naming `aiand --profile <name> <agent> on`, and a corrupt `wired.json` no longer
  reads as safe.
- `aiand login` over SSH signs in with a device code right away instead of
  waiting five minutes for a browser redirect that can't reach the remote
  machine, and no longer opens a browser on the remote machine.
- `install.ps1` no longer starts with a byte-order mark, so
  `irm <url> | iex` runs it from its first line instead of failing on
  `PowerShell` and `param()` as commands. It is plain ASCII now (the banner is
  built from character codes), which Windows PowerShell 5.1 reads correctly
  from the raw bytes a release serves, and a test fails if either comes back.
- A release install refuses a git checkout whose branch has no upstream, as
  well as one with commits its upstream lacks. Before, `git switch -c mywork`,
  a commit, and a re-run of the installer replaced the checkout and the commit
  with it, because the failed comparison read as "nothing ahead".
- An update stopped between the two moves that swap it in (Ctrl-C, a closed
  terminal, `SIGTERM`) puts the previous install back instead of leaving
  `~/.aiand/cli` empty, and a run that was killed outright is repaired by the
  next one before it does anything else. Staging and `cli.prev-*` folders an
  earlier run left behind are removed on the next run; a folder that is not an
  `@aiand/cli` install, a link, and one a still-running installer is using are
  left alone. `install.ps1` does the same. The pid in a `cli.prev-<pid>` name
  counts with or without a suffix after it, and a run that finds another
  installer's set-aside install, while that installer is still running, no
  longer puts it back or deletes it, which made that installer's second move
  nest the new install inside the old one.
- A release download over the size limit stops at the limit with a message
  naming it, instead of being downloaded whole and then refused without one.
  The limit is 16 MiB for the tarball (a release is a few hundred KiB), 4 MiB
  for `SHA256SUMS` and npm's manifest, and 64 MiB for what the tarball unpacks to.
- `aiand pi on --model native` after an earlier `aiand pi on` now hands
  back the `defaultProvider` and `defaultModel` that `on` set, as it does
  on a fresh config. They used to stay, so ai& kept deciding Pi's model.
- `aiand pi off` removes Pi's ai& credential last, so an `off` that stops
  part-way can be run again. After the agent dir moved, it now removes a
  credential whose marker Pi dropped, and keeps a provider block you
  edited, as it already did in the current dir.

### Removed

- The organization picker at sign-in. A key belongs to exactly one org, so
  browser and device sign-in, `aiand login --paste` and `--with-token` no
  longer ask a multi-org account to choose one: the CLI records the org the
  gateway names in the token response (or, if it names none, the first org it
  lists; for a pasted key, the first org the gateway lists) instead of one the
  key does not bill, which `status` and `whoami` then misreported.
- The keychain tier on Windows. Windows keeps its key in DPAPI or the
  encrypted file, so `AIAND_KEY_STORAGE=keychain` now fails there with a
  clear error instead of being tried.


## [0.7.1] - 2026-11-02

### Changed

- `aiand claude on` picks `deepseek-ai/deepseek-v4.1-flash-1017` as Claude
  Code's fast model, replacing `deepseek-ai/deepseek-v4.1-flash`, which ai&
  retires on 2026-11-06 0:00 JST. A setup written earlier keeps the old
  model until then: run `aiand claude on` again after that date, or run
  `aiand claude on --model <your main model>` to switch now.

## [0.7.0] - 2026-10-26

### Added

- Hermes Agent is now wired like the rest: `aiand hermes on` ships a
  dedicated `aiand` model-provider plugin under
  `~/.hermes/plugins/model-providers/aiand`, adds a `providers.aiand` block
  to `~/.hermes/config.yaml` (`base_url` carries `/v1`, because Hermes posts
  to `${base_url}/chat/completions`), and writes the session key to
  `~/.hermes/.env` (mode 0600) as `AIAND_HERMES_API_KEY`. The plugin carries
  each model's published reasoning levels, so a user's picked level is clamped
  to a set the model accepts and a level left unset sends no
  `reasoning_effort`, leaving the model's own engine default
  (`reasoning_effort_default`) to apply; reasoning switched off omits the
  field entirely instead of sending a level the model does not publish (models
  that do accept it still receive `none`). The model pin
  comes from the live catalog; `--model <id>` switches it, and
  `--model native` leaves the model section as it is. `off` removes exactly
  what `on` added, puts a set-aside model and any set-aside `ANTHROPIC_*`
  lines back, and leaves a provider block you repointed (`base_url` or
  `key_env`) in place with a note. A `providers:` or `model:` key holding an
  inline flow map or an anchor is no longer rewritten: those shapes refuse with
  a by-hand hint instead of dropping the providers the value carried (or
  leaving a duplicate block behind), and a wired home whose `providers:`
  carries an anchor reads as on again, so a second `on` cannot splice a second
  block. A multi-line quoted `.env` value is stripped whole by `off`, so no
  part of it is left behind in your file and the key reads back in full. A
  foreign `providers.aiand` block or a
  legacy `custom_providers` entry named aiand is refused instead of
  overwritten. `aiand hermes` with no verb opens that wiring: the install
  hint is printed rather than run (it is not an npm install), and inherited
  `ANTHROPIC_*` and `OPENAI_*` values are dropped so they cannot outrank
  the files `on` wrote. `status`, `init --all`, logout, and rebake cover it
  (#17, thanks @fenilmodi00).
- `aiand run-agent hermes` launches Hermes on ai& for one session with
  nothing written under the real `~/.hermes`. A throwaway `HERMES_HOME`
  holds the same `aiand` provider plugin, a routing-only `config.yaml`, and
  the key in the overlay `.env`. The child is started with
  `--provider aiand --model <id>` (a launch always names a model, so
  `--model native` is the usual catalog error). Your plugins, sessions, and
  skills are linked back in; inherited `ANTHROPIC_*`, `CLAUDE_CODE_OAUTH_TOKEN`,
  `OPENAI_API_KEY`, and `OPENAI_BASE_URL` are removed from the child;
  `--provider`, `--model`, and `-m` after `--` are stripped. The overlay is
  deleted when Hermes exits, and store shims that pointed at it are put back.
  On Windows the state links back through junctions (a directory symlink
  there needs Developer Mode), so a session's writes survive cleanup, and
  the Hermes install hint names the PowerShell form of the same pinned
  installer instead of a `curl | bash` line a Windows shell cannot run
  (#17, thanks @fenilmodi00).
- The ai& CLI landing page now lives in `site/` and is published to
  GitHub Pages by `.github/workflows/pages.yml`. It shows four steps:
  create an account in the console, redeem a promo code on the console's
  billing page, install the CLI with npm, and run `aiand code`, with a switch
  that swaps in `aiand codex` or `aiand claude`.

### Changed

- `aiand claude on` picks DeepSeek V4.1 Flash for Claude Code's fast slot,
  then Gemma 4. ai& retires DeepSeek V4 Flash, Kimi K2.7 Code and GLM 5.2 on
  2026-10-27 0:00 JST; Kimi K2.7 Code also leaves the main-slot preference.
  A setup written before that date still names DeepSeek V4 Flash: run
  `aiand claude on` again.
- `--base-url` and `aiand config set api-url|auth-url` refuse `/v1`-suffixed
  URLs (adapters append `/v1` themselves, so a suffixed URL would double to
  `/v1/v1`) and base URLs carrying a query or fragment, at set time. An
  unreachable gateway no longer echoes credentials embedded in the base URL.
  (#34, thanks @fenilmodi00)
- The installers now run the installed `aiand --version` for you and print
  the version, instead of asking you to run it.
- At the end of an install, the installers ask "Log in to ai& now?" and run
  `aiand login` on yes. They skip the question when you are already signed
  in, when `AIAND_API_KEY` is set, in CI, or without a terminal. With
  `AIAND_API_KEY` set they say the key is in use instead of suggesting
  `aiand login`. A failed or cancelled login never undoes the install:
  Ctrl+C at the question counts as no, and Ctrl+C during the login stops
  only the login (`install.sh` still exits 0).

### Fixed

- `aiand pi on` writes each model's `maxTokens` from the catalog's
  `max_output_tokens` instead of its context window. Pi sends at most
  `min(maxTokens, contextWindow - estimated prompt - 4096)` as
  `max_completion_tokens`. On `deepseek-ai/deepseek-v4.1-flash`, copying
  the window into `maxTokens` made that reservation exceed the window. A
  null cap leaves `maxTokens` out. Run `aiand pi on` again to pick it up.
  (#43, thanks @nekomario28)
- `aiand hermes off` hands a set-aside `model.base_url` back exactly where
  it sat: a line the only field in `model:` no longer leaves the section
  empty, the restored line returns to its own place instead of drifting to
  the section's end above the next top-level key, a dropped line's trailing
  comment comes back once instead of twice, and CRLF files and files
  without a trailing newline round-trip byte-identically. A stale
  `model.base_url` is dropped even when `model.provider` already routes
  through ai&, so a user's own endpoint can no longer ride a second `on`,
  and the line is only recorded (and noted on `off`) when a drop actually
  happened. `yaml-probes.ts` moved out of routing.ts without behavior
  change.
- OpenCode Launcher sessions and Pi pass each model's published reasoning
  levels. Pi's own default is medium, and an unsupported level moves up to
  the next published one. On GLM-5.3 that level is high. The 0.6.0 Pi note
  called an omitted level a gateway default. That name was wrong.
- `aiand <agent> on` proves the session key with one authenticated request
  before writing anything, so a gateway-rejected key refuses with the
  rejected-key advice instead of being baked into agent configs (a blank
  `AIAND_API_KEY` still reads as signed out). A padded `AIAND_API_KEY` or
  stored key now wires trimmed, so the header no longer serializes as
  `"Bearer  sk-…  "`. (#34, thanks @fenilmodi00)
- `aiand <agent> --help` no longer prints an empty "Config files" line for
  adapters that own no config files, and unusable config paths (a file where
  a directory belongs, a directory where a file belongs, unreadable files)
  refuse exit 1 with a hint instead of a raw stack. (#34, thanks @fenilmodi00)

## [0.6.0] - 2026-10-06

### Added

- `aiand pi on` wires the Pi coding agent to ai& through
  `~/.pi/agent/`: an `aiand` provider in `models.json` speaking the gateway's
  OpenAI-compatible dialect with every model from the live catalog, the
  session key in `auth.json` (locked to 0600, marked `managedBy: "aiand"`),
  and `defaultProvider`/`defaultModel` in `settings.json`. `off` removes
  exactly what `on` added — including from the files `on` recorded when the
  Pi config dir was relocated in between, instead of orphaning the key there
  — and restores a `defaultModel` it had to set aside because the gateway
  cannot serve it; one it can serve is kept. Pass `--model native` to leave
  Pi's own default model, scoped to the `aiand` provider so the session
  cannot fall back to another provider's key. Reasoning models run at their
  gateway default effort: Pi's client would otherwise send an effort level
  (`medium`) the catalog does not publish for every model, and the gateway
  rejects it.
  `aiand run-agent pi` launches Pi on ai& for one session with no Pi config
  written under `~/.pi/`: a throwaway overlay becomes `PI_CODING_AGENT_DIR`
  holding the generated provider and the session key (never the child env),
  while session history lands in the same session directory plain `pi` uses
  (the settings.json `sessionDir`, project-level files included, else Pi's
  per-cwd default), so `pi -c`/`-r` see launcher sessions.
  User-supplied `--provider`/`--model`/`--models`/`--api-key` passthrough
  flags are stripped so the routing cannot be overridden; the overlay is
  removed after the session ends.

- `aiand omp on` wires Oh My Pi to ai& through `~/.omp/agent/`: an
  override-only `aiand` provider block in `models.yml` — baseUrl, the
  session key locked to 0600, and the `managedBy: "aiand"` marker; omp
  already bundles the aiand provider, so nothing else is written — and a
  `modelRoles.default` pin in `config.yml`. `off` removes exactly what `on`
  added, stripping the files `on` recorded when the agent dir was relocated
  in between, and reports `stripped: false` when a relocated file is
  unreadable and nothing was stripped yet; a `modelRoles.default` ai&
  cannot serve is set aside and put back on `off`, one it can serve is kept.
  `on`/`off` survive what omp's own writer emits: empty flow containers,
  quoted scalars containing `": "`, YAML-only double-quote escapes, comments,
  and flow-sequence values with quoted commas (`modes: ["a,b", c]`). Pass
  `--model native` to leave omp's own default. `aiand run-agent omp` launches
  Oh My Pi on ai& for one session with no omp config written under `~/.omp/`,
  session history kept in omp's own session dir including its XDG location
  (`$XDG_DATA_HOME/omp/sessions`) after `omp config init-xdg`.
  User-supplied `--model`/`--provider`/`--api-key`/`--models` passthrough
  flags are stripped so the routing cannot be overridden; the overlay is
  removed after the session ends. The install hint downloads the pinned
  v18.4.4 release asset for your platform into `~/.local/bin`, checks it
  against the pinned sha256 digest, and marks it executable, so nothing
  unverified reaches your PATH.

- `aiand copilot on` wires the GitHub Copilot CLI to ai& by BYOK: an `aiand`
  provider row speaking the gateway's OpenAI-compatible dialect, plus one
  model row per catalog model, in `~/.copilot/providers.json` (or
  `$COPILOT_HOME`), and the `aiand/<id>` pin in `~/.copilot/settings.json`
  that a bare `copilot` launch needs. `off` removes exactly those rows and
  hands back the `model` selection it replaced — from the files `on`
  recorded when the Copilot config dir was relocated in between, instead of
  orphaning the key there — and leaves a value you changed in between. A
  servable `aiand/<id>` you picked in the model menu is kept when `--model`
  is not passed, and another model is only set aside with a warning. The
  provider row holds the session key literal and no GitHub sign-in is
  involved. `aiand run-agent copilot` launches the CLI on ai& for one
  session with nothing written under `~/.copilot`: a throwaway dir becomes
  `COPILOT_HOME` holding the generated provider rows and the session model,
  with `COPILOT_OFFLINE=true` so the session never phones GitHub; your
  `--model` passthrough flag is stripped so the pin cannot be overridden,
  and the overlay is removed after the session ends (session history lives
  in the overlay, not in your real `~/.copilot`).

- `aiand copilot-app on` wires the GitHub Copilot desktop app to ai&.
  Config-only: it writes an `aiand-`-prefixed provider row and one model row
  per catalog model into the app's own provider database,
  `~/.copilot/data.db`, which must exist first - open the app once. On
  Linux the hint points at the app's download page with an "open it once"
  note instead of the macOS `brew install --cask` command, which never
  works there. The app keeps GitHub sign-in even for BYOK providers, and you
  pick the ai& model in its model menu. Quit the app before `on` or `off`,
  since it rewrites the database as it exits; `--force` escapes the refusal.
  Only a due write refuses, so an open app never fails a key rotation or
  `aiand login` for people who never ran `copilot-app on`. The app is a GUI,
  so there is no `run-agent copilot-app`. `aiand pi`, `aiand omp` and
  `aiand copilot` open their agent the way `aiand code` does, wiring it
  first when needed; the install offer runs only npm install commands, so pi
  and copilot offer it while omp prints its verified install command.
  Bare `aiand copilot-app` wires the desktop app and says how to open it,
  since aiand cannot launch a GUI app.

### Fixed

- Opening an agent no longer hands an exported AIAND_API_KEY to the agent's
  process tree, matching `run-agent`; Codex still gets the one its
  `aiand key export` child needs.
- `aiand <agent> off` lists several notes separated with `; ` instead of
  spaces, so a run-on line like "...config dir moved stripped the..." reads
  as distinct notes; the `--json` note stays a single string.

## [0.5.0] - 2026-10-05

### Added

- `aiand code` opens OpenCode on ai&, and `aiand opencode`, `aiand claude`
  and `aiand codex` open their agent the same way. Signed out, you are
  offered a sign-in. If the agent is missing, aiand offers to install it with
  its npm install command. An agent not wired yet is turned `on`. The agent
  then runs with your arguments exactly as typed. Codex starts on its ai&
  profile, except for management commands such as `login`, which refuse a
  profile. OpenCode starts on an ai& model even when `opencode.json` names a
  model of your own, which stays in the file; `on --model native` and an
  `OPENCODE_CONFIG_CONTENT` of your own are respected. Without a terminal, a
  missing agent still prints the install command and exits `127`.

### Changed

- `aiand <agent>` with no verb now opens the agent instead of only wiring
  it; `aiand <agent> on` still wires without opening. aiand's own flags go
  before the agent name (`aiand --profile work claude`), everything after it
  goes to the agent, and `--` passes a verb through (`aiand opencode -- status`).
  A leading `--profile` or `--base-url` wires the agent again to that target.

### Fixed

- An agent started after a sign-in prompt, by `aiand <agent>` or
  `aiand run-agent`, gets every keystroke, and aiand exits when the agent
  does. Before, aiand kept reading the terminal and took some of the input.
- Ctrl-C at a yes/no prompt cancels with exit `130` instead of reporting an
  unexpected error.
- README logo: the red stroke of the prompt no longer sticks out past the
  dark stroke where the two meet.

## [0.4.0] - 2026-09-29

### Added

- `aiand claude on` lists every ai& model in Claude Code's `/model` picker,
  through its `modelPicker` setting: Claude Code only discovers gateway models
  whose id contains "claude", so ai&'s never appeared there. The built-in
  Opus, Sonnet and Haiku rows are replaced, since they would run ai&'s models
  under Anthropic names. A `modelPicker` of your own is kept, and `off`
  removes only the one `on` wrote. `aiand run-agent claude` lists them too.
- `aiand codex on` writes an ai& profile for Codex, `~/.codex/aiand.config.toml`
  (or `$CODEX_HOME`), and leaves `config.toml` alone: start Codex on ai& with
  `codex --profile aiand`. The profile holds no key; Codex runs
  `aiand key export` for your active aiand profile, so a rotation or
  `aiand config use` needs no rewrite. It pins a reasoning level the model publishes, for Plan Mode too,
  and turns off Codex's hosted tools. Only ai&'s own keys are written and
  removed, so settings you add to the profile survive. `aiand run-agent codex`
  launches Codex on ai& with nothing written.

## [0.3.0] - 2026-09-28

### Added

- `aiand claude on` wires Claude Code to ai& through `~/.claude/settings.json`
  (or `$CLAUDE_CONFIG_DIR`); `off` removes exactly what `on` added, and
  `aiand run-agent claude` launches Claude Code on ai& with nothing written.
  Every model slot is filled from the live catalog: a vision model for the
  main slots unless your profile names one, and a fast model for background
  work. `--model` switches the main slots. A `model` setting or
  `env.ANTHROPIC_MODEL` ai& cannot serve is set aside and put back on `off`;
  one it can serve is kept. The Bedrock, Vertex and Foundry switches are
  written as `0`, so one left on elsewhere cannot route Claude Code away from
  ai&. Claude Code's context budget is capped at 200k tokens, so long sessions
  compact before open models start to degrade, including for a model id
  tagged `[1m]`.
  Claude Code's attribution header is turned off, since ai& would otherwise
  pass it to the model as prompt text. WebSearch is denied, since it relies on
  Anthropic's servers; WebFetch keeps working.
- README logo (`docs/assets/aiand-cli-logo.svg`).

### Changed

- README opening rewritten: it leads with "Less setup. More building." and
  three reasons to use the CLI (browser sign-in, OpenCode setup that keeps
  your providers and model, models with prices in your billing currency).
- README quick start moved to the top and now ends in a working agent:
  `aiand login`, `aiand opencode on`, `opencode`. A one-line
  `git diff | aiand run` example follows for quick prompts.
- README install section is shorter, and now says exactly what
  `AIAND_NO_MODIFY_PATH=1` does: it skips permanent PATH changes but still
  puts `aiand` on the installer's own PATH.

## [0.2.0] - 2026-09-24

### Added

- `aiand opencode on` wires OpenCode to ai& permanently; `off` removes exactly
  what `on` added.
- `aiand run-agent opencode` runs OpenCode on ai& for one session, with
  nothing written to your config.
- `aiand login` signs in through your browser; `--paste` and `--with-token`
  accept a key from the console.
- `aiand status` shows sign-in, key storage, and every agent's wiring at once.
- Agent setup details: `on` adds an `aiand` provider to
  `~/.config/opencode/opencode.json` with model entries from the live catalog.
  Your other providers, your own edits, and a model you already set are left
  alone; pass `--model` to switch, or `--model native` to keep the agent's own
  default. `aiand opencode status` reports routing from the real config
  files. JSONC configs (comments, trailing commas) and symlinked dotfiles are
  supported.
- `aiand restore <agent> --force`: break-glass, byte-for-byte restore of the
  config snapshot taken before aiand's first write, under
  `~/.config/aiand/snapshots/`. Plain `off` never replays it.
- `run-agent` passes the agent's exit status through and takes
  `--model <id>` and `-- <args…>`.
- `aiand init` detects installed agents and wires the ones you pick
  (`--all`, `--off`, `--profile`, or an arrow-key checkbox). It never installs
  an agent; missing ones get their official install command.
- `aiand status` exits 0 when signed in or when the gateway is unreachable
  (`reachable: false` in `--json`), and 1 only when signed out, so scripts
  gating on it do not fail during an outage.
- Browser sign-in uses authorization code + PKCE with the redirect caught on
  a loopback port. It falls back to device login when the gateway has no
  browser flow or the browser flow fails, and an interactive device login
  that cannot reach the service offers key paste. Multi-org accounts pick
  their organization with an arrow-key prompt, and minted keys are labeled
  `aiand@<hostname>`.
- A pasted key is validated before it is stored and never revoked by
  `aiand logout`, since this CLI did not mint it.
- `aiand key export` prints the active session key raw, for piping into other
  tools.
- Tiered secret storage: the OS keychain when usable, otherwise an AES-256-GCM
  encrypted file under the config directory, and a plaintext file only with
  `AIAND_KEY_STORAGE=plaintext`. `credentials.json` now holds metadata only;
  existing credentials migrate automatically.
- Signing in again, switching with `aiand config use`, or the automatic
  30-day key rotation swaps the new key into the agent configs aiand wired,
  so nothing needs a re-run of `on`.
- Model defaults resolve from the live catalog, so a retired model id is never
  written into agent config. `aiand models` gains a vision column.
- A once-a-day update notice on interactive terminals when npm has a newer
  release, and a few "what's new" lines after an upgrade. Disable with
  `AIAND_UPDATE_CHECK=0` or `NO_UPDATE_CHECK=1`; it never runs under `CI`.
- `AIAND_NO_BROWSER=1` never opens a browser; sign-in prints the URL instead.
- A mistyped flag suggests the nearest one (`Did you mean --profile?`).
- One-line installers: `install.sh` (macOS, Linux) and `install.ps1`
  (Windows, including a Git Bash shim). Re-run to update. `uninstall` turns
  every aiand-routed agent off first, aborts without deleting anything if that
  fails, and keeps profiles, credentials, and snapshots.

### Changed

- `aiand login` opens the browser by default instead of starting with a
  device code.
- `aiand logout` asks before revoking a device-minted key on a terminal
  (`--revoke` / `--keep-remote` skip the question), and strips the key from
  agent configs aiand wired.
- `aiand whoami` reports where the key came from (device login, pasted key,
  or `AIAND_API_KEY`) and which storage tier holds it.
- `aiand login` with `AIAND_API_KEY` set notes that the env key wins and exits
  without storing anything.
- Exit code `127` also covers a missing agent binary, printed with its install
  command.
- The banner is the `ai&` wordmark.

### Removed

- `aiand login --no-browser`, along with SSH/WSL browser detection. The CLI
  tries the platform opener and prints the URL when there is none; set
  `AIAND_NO_BROWSER=1` to skip the browser entirely.

### Fixed

- Device login requests sent an empty body.
- Piped stdin from sockets (Node child processes) and Windows pipes was
  silently ignored, dropping `run` context.
- A `200` HTML response from the gateway on `run` or `chat` is reported as a
  gateway error instead of a parse failure.
- `aiand logs` against a gateway without request logs says so and points at
  `aiand usage`, instead of a bare HTTP 404.
- Profile names such as `__proto__` are rejected instead of silently dropping
  credential metadata.

## [0.1.2] - 2026-09-07

### Fixed

- Table columns no longer go ragged when a cell contains a wide character.
  Column padding measured JavaScript string length, but a CJK glyph occupies two
  terminal columns and an emoji ZWJ sequence is several code points in one glyph,
  so an organization or model name outside ASCII shifted every column after it.
  Width is now measured in terminal columns over grapheme clusters.
- `aiand --version` reads the version from the package manifest instead of a
  constant that could drift from what was published.

### Added

- A test suite on the built output, using the Node test runner. Covers column
  alignment across scripts, the Server-Sent Events reader (split frames, CRLF,
  keep-alives, malformed frames), the answerless-response diagnosis,
  configuration precedence, and credential file permissions.

## [0.1.1] - 2026-09-07

Initial public release of the ai& command line interface.

### Added

- `aiand login` / `logout` — browser-approved sign-in over the OAuth 2.0 device
  authorization grant (RFC 8628). Approval mints an organization-scoped API key for the
  machine, stored at `~/.config/aiand/credentials.json` with mode `0600`, rotated
  automatically before it lapses and revoked server-side on logout.
- `aiand whoami` — signed-in identity, organization, and key expiry.
- `aiand run` — one prompt, streamed to stdout, with piped stdin appended as context.
  Reports the resolved model, token counts, cost, and request ID from the response
  headers rather than the body.
- `aiand chat` — interactive conversation with an in-session transcript, `/model`,
  `/system`, `/clear`, and `/tokens`.
- `aiand models` — the model catalog priced in the organization's billing currency,
  filterable by capability and sortable by price or context window.
- `aiand logs` — recent inference requests with keyset pagination, an `--errors` filter,
  and `--follow` to tail new traffic.
- `aiand usage` — requests and tokens for a window against the one before it, plus the
  full metric breakdown under `--metrics`.
- `aiand orgs` — organizations the signed-in user belongs to.
- `aiand config` — profiles and defaults. Separate profiles hold separate credentials, so
  more than one organization can be signed in at once.
- `--json` on every command, plus `--profile` and `--base-url` globally.
- `AIAND_API_KEY` support for CI, which bypasses the device login and writes nothing to
  disk.
- An explanation whenever a `200` carries no answer, on both the streaming and
  non-streaming paths, so a reasoning model that exhausts `max_tokens` before writing
  anything says so instead of printing a blank line.

### Implementation Notes

- No runtime dependencies. Argument parsing uses `node:util` `parseArgs` and requests use
  the built-in `fetch`.
- Requires Node 22 or newer.
- Answers go to stdout and everything else to stderr, so `aiand run … > out.md` captures
  only the model's output.
- Streaming reads Server-Sent Events directly; the API includes usage in the final chunk.
- Cost and timing headers are requested with `X-Aiand-Metrics: true` and are returned on
  non-streaming responses only.
- Apache License 2.0, matching the ai& SDKs.
