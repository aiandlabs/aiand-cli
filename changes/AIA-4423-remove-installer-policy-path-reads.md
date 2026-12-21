### Fixed

- Keep both installers' validation of the legacy `AIAND_INSTALL_POLICY_PATH` mirror loopback-only, refusing a non-loopback `downloadMirror` before any release request. The file cannot select the release mirror; only `--mirror` or the fixed administrator-owned managed policy can do so.
