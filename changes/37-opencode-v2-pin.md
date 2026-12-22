### Changed

- aiand now offers to install OpenCode 2 (`@opencode/cli@2.3.2`). `aiand opencode on` warns when it detects OpenCode 1.x.
- aiand runs npm installs for missing agents in a private temporary directory. If you use a registry mirror, set it in your user or global npm config. The project's `.npmrc` no longer applies.

### Fixed

- OpenCode 2's `serve` and `pair` commands no longer get a flag they reject. Commands that can start the shared service, such as `pair`, no longer pass it settings meant for one session.
