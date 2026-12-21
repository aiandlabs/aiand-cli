### Fixed

- Show each `redirect` host's `via` origin in the generated English and Japanese IT administrator network guides and include `[analytics] enabled = false` in the Codex safeguard summary. Clarify that `aiand run-agent pi` sets `enableInstallTelemetry: false` in its throwaway session overlay without modifying `~/.pi/agent/settings.json` or inheriting `enableInstallTelemetry` from it. The launcher can still read Pi's user settings to find the session directory. (#233, follow-up to #170, thanks @willbohn)
