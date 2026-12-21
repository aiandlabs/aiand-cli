### Fixed

- Stop the inherited `AIAND_INSTALL_POLICY_PATH` variable from selecting a managed policy file or download mirror in either installer, while keeping its loopback-only safeguard. Only `--mirror` or an administrator-owned managed policy's `downloadMirror` setting can choose a download mirror; the fixed policy locations and ownership checks remain enforced.
