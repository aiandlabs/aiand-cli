### Added

- Open Sakana Code with `aiand sakana` on macOS and Linux. Choose an ai& model with `/model` or `--model` without changing your usual Sakana settings.

### Fixed

- `--profile`, `--base-url` and `--lang` before `run-agent` now apply to aiand for every agent when the command has `--`. Before, they were passed to the agent after its own arguments.
- When a second request gets a 401 after another request already renewed the login, it now retries with the renewed login instead of renewing it again.
