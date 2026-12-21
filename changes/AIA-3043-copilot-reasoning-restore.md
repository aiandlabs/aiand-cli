### Fixed

- `aiand copilot on` writes each model's published reasoning levels as `capabilities.supports.reasoning_effort` (the field Copilot CLI documents) instead of the boolean `reasoningEffort: true`, and marks vision-capable models with `capabilities.supports.vision: true`.
- `aiand restore copilot-app` refuses with exit 1 instead of claiming a restore from a snapshot it does not keep, preserves the snapshot record `aiand copilot-app off` needs, and points to `aiand copilot-app off`.
- A key rotation blocked by an open GitHub Copilot app records a fingerprint of the stale key, its profile, and its wired origin (never the key), and the next `aiand` command run once the app is closed finishes the swap (including after a failing command) without crossing profiles or origins.
