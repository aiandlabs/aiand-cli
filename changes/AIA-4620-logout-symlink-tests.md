### Fixed

- Make `logout --all` directory-symlink test fixtures privilege-aware on Windows, skipping only when a preflight probe is denied instead of failing before the logout assertions run.
