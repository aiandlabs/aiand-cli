### Changed

- aiand now offers to install OpenCode 2 (`@opencode/cli@2.3.2`). `aiand opencode on` warns when it detects OpenCode 1.x.
- aiand runs npm installs for missing agents in a private temporary directory. If you use a registry mirror, set it in your user or global npm config. The project's `.npmrc` no longer applies.

### Fixed

- OpenCode 2's `serve` and `pair` commands now run without `--standalone`, which both reject. aiand keeps temporary session settings out of these commands.
