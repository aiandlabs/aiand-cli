### Fixed

- Decode CP932 `whoami.exe` and `icacls.exe` output before enforcing owner-only Windows ACLs, preserving non-ASCII principals and paths so Claude Code sessions no longer reject their private temporary directory.
