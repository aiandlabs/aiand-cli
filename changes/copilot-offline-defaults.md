### Fixed

- `aiand copilot` now forces `COPILOT_OFFLINE=true` when it launches Copilot, matching `aiand run-agent copilot` and overriding inherited false, other non-empty, or empty values. This changes only the managed launch environment; a plain `copilot` after `aiand copilot on` still requires the user to set the variable, and neither command is an OS or network sandbox or a guarantee against other child-process connection attempts.
