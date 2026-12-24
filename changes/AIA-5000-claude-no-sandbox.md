### Added

- Added `--no-sandbox` to `aiand claude` and `aiand run-agent claude` to omit aiand's Claude Code `sandbox` block and explicitly set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0` for that session only so the user's own sandbox settings, `--permission-mode`, and environment credentials apply, with a localized stderr warning on every launch.
- Added `--allow-project-hooks` to `aiand claude` and `aiand run-agent claude` to allow project `.claude` hooks for that session only (while keeping project `apiKeyHelper` and `env.ANTHROPIC_BASE_URL` refused), with a localized stderr warning on every launch.
- Added the `requireClaudeSandbox` managed policy boolean across Linux, macOS (device and user plists), Windows registry, and policy templates to refuse `--no-sandbox` and `--allow-project-hooks` before launch and keep `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` enabled even when user settings set `"0"`.

### Fixed

- Respected an explicit `"CLAUDE_CODE_SUBPROCESS_ENV_SCRUB": "0"` in the user's own Claude Code settings file (honouring `CLAUDE_CONFIG_DIR`, never project files) across `aiand claude`, `aiand run-agent claude`, and `aiand claude on`/`off`, keeping the Bash sandbox enabled while restoring Claude Code permission modes and subprocess environment variables unless locked on by `requireClaudeSandbox`.
