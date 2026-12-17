### Fixed

- Completely ignore the legacy `AIAND_INSTALL_POLICY_PATH` variable in both installers, without opening or validating the file it names. Only `--mirror` or the fixed administrator-owned managed policy's `downloadMirror` can select the release mirror.
