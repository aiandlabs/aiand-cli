### Fixed

- Make `fsutil` symlink test fixtures privilege-aware on Windows, reporting a specific skip only when link creation is denied instead of silently returning or failing with a raw privilege error.
