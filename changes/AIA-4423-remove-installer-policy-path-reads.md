### Fixed

- Stop the PowerShell installer reading the legacy `AIAND_INSTALL_POLICY_PATH` variable, while preserving the shell installer's loopback-only validation so a non-loopback `downloadMirror` fails before any release request. Neither installer lets that file select the release mirror; only `--mirror` or the fixed administrator-owned managed policy can do so.
