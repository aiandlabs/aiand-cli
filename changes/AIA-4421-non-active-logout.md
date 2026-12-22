### Fixed

- `logout --profile` now strips wiring recorded for a non-active profile after verifying its exact key, while preserving an agent config that was rebaked to the active profile despite a stale wiring record.
