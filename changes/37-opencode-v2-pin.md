### Changed

- aiand now offers to install OpenCode 2 (`@opencode/cli@2.3.2`). `aiand opencode on` warns when it detects OpenCode 1.x.
- aiand installs missing agents from a private temporary directory. You can still set relative paths for npm config files, certificates and the install prefix in your environment. Use absolute paths inside `.npmrc`.

### Fixed

- OpenCode 2's `serve` and `pair` now use the saved config. `aiand run-agent` explains this and rejects `--model` for those commands. `acp` keeps its session model and key.
