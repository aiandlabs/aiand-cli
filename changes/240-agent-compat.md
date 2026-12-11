### Fixed

- Codex: `aiand codex on` and session launches now gate `features.statsig_gates = false` on installed Codex `>= 0.174` (omitting it on older releases that reject the key) and keep compatibility with Codex `0.177+`.
- OpenCode: `aiand opencode` sets `OPENCODE_DISABLE_MODELS_FETCH=1` so sessions do not fetch external model lists at startup.
- Hermes release-channel checks resolve the `latest` commit over HTTPS Git Smart HTTP (`info/refs`) without spawning a `git` subprocess.
