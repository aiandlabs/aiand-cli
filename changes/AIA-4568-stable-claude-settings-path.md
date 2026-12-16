### Fixed

- `aiand claude` now passes Claude Code the same `--settings` path each time it launches with the same settings, so resuming a session no longer adds a new copy of Claude Code's sandbox rules to the conversation and the earlier prompt can be reused. Concurrent sessions with the same settings share the file, and the last one to exit removes it.
