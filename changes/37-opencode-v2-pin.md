### Changed

- aiand now offers to install OpenCode 2 (`@opencode/cli@2.3.2`). `aiand opencode on` warns when it detects OpenCode 1.x.
- aiand installs missing agents from a private temporary directory. Relative paths for npm config files, certificates, the install prefix, cache and logs still work in environment variables. Use absolute paths inside `.npmrc`.

### Fixed

- OpenCode 2's `serve` and `pair` now use the saved config. `aiand run-agent` explains this and rejects `--model` for those commands. `acp` keeps its session model and key.
