### Added

- Added `--no-sandbox` to `aiand claude` and `aiand run-agent claude` to omit aiand's Claude Code `sandbox` block for that session only so the user's own sandbox settings apply, with a warning on stderr on every launch (English and Japanese).
- Added the `requireClaudeSandbox` managed policy boolean across Linux, macOS (device and user plists), Windows registry, and policy templates to refuse `--no-sandbox` before launch.
