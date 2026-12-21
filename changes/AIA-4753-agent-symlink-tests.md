### Fixed

- Make the Pi `the agent lock refuses a symlinked locks directory and writes nothing through it`, OpenCode `enable(): refuses an opencode.json stowed into a dotfiles repo`, and Hermes `a symlinked real config.yaml is copied, never linked` tests skip only when native Windows denies symlink creation with `EPERM` or `EACCES`.
