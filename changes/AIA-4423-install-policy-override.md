### Fixed

- Ignore the inherited `AIAND_INSTALL_POLICY_PATH` variable in both installers so only `--mirror` or an administrator-owned managed policy's `downloadMirror` setting can choose a download mirror; the fixed policy locations and ownership checks remain enforced.
