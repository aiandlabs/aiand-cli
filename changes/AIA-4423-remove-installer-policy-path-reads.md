### Fixed

- Stop both `install.sh` and `install.ps1` from reading the legacy `AIAND_INSTALL_POLICY_PATH` variable. Neither installer inspects that file or changes its exit status when it is set; only `--mirror` or the fixed administrator-owned managed policy can select the release mirror.
