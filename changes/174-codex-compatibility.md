### Fixed

- Codex profiles and one-session launches write `features.statsig_gates = false` only for recognized Codex 0.174.0-alpha.6+ builds, keeping the pinned 0.165.0 release (and unreadable version probes) compatible with `--strict-config` while retaining metrics-export and credential-filter settings. CI now exercises the installer-pinned Codex binary, and the trusted-project smoke uses a canonicalized real Git repository and a valid provider definition. (#174, thanks @willbohn)
