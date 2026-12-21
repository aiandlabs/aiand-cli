### Added

- `aiand opencode on` works with only OpenCode Desktop installed, since the app reads the same `opencode.json` as the terminal `opencode`. `aiand opencode` wires the config and tells you to open the app without launching it; `aiand opencode status` and `aiand status` list the terminal program and the desktop app separately; `--help` explains which program each command affects. `aiand run-agent opencode` with only the app installed stops before any sign-in.

### Fixed

- `aiand run-agent opencode`, and `aiand opencode` when your own model is the default or a named ai& model sets `small_model`, now pass `--standalone` on OpenCode 2.x (`@opencode/cli`) and when the version cannot be read, so inline settings reach a private server instead of being ignored by the shared background service. The version probe caches per binary in `opencode-version.json` (now registered in `CONFIG_FILES` so `aiand logout --all` recognizes it) and restricts `PATH` to absolute entries.
- `aiand opencode on` writes to `$XDG_CONFIG_HOME/opencode/opencode.json` when `XDG_CONFIG_HOME` is an absolute path (ignoring relative values). `on` and `off` also remove a marked `aiand` provider left in the pre-XDG `~/.config/opencode/opencode.json` while keeping the rest of that file and its permissions intact. `off` strips the active config before the pre-XDG file, skips cleanup when both paths resolve to the same real file, and reports an unparseable pre-XDG file with `stripped: false`.
