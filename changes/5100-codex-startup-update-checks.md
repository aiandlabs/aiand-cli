### Changed

- When managed policy explicitly sets `telemetry: false`, `aiand codex on`, runtime `aiand codex` opens, and `aiand run-agent codex` supply Codex's `check_for_update_on_startup = false`; absent or `true` policy adds no such setting. Managed launches preserve unrelated config arguments while applying the update setting once, including when supplied on the command line. Only the startup update lookup is affected: normal Responses inference, resume/history, explicit user integrations, and independent account or plugin traffic are not otherwise blocked.
