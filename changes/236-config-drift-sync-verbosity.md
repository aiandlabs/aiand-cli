### Added

- `aiand sync` audits every wired coding agent against the organization's current allowed model catalog and managed policy, reporting compliant vs drifted agents and updating drifted configs (`--check` for CI exit codes, `--dry-run`, `--yes`, `--model <id>`).
- `aiand <agent> status` now shows a per-slot policy compliance breakdown (`✓ allowed` / `✗ blocked`) alongside each configured model slot, and `aiand status` summarizes each wired agent as `verified` or `needs sync`.
- Pre-launch config-drift detection across coding agents with a reassuring 5-case interactive workflow (auto-switchable default, auto-switchable managed policy, single-action update, primary model blocked with interactive allowed-model picker, and non-TTY/offline refusal) plus an expandable `Show full details` view.
- Output verbosity control via `-q` / `--quiet`, `--verbose`, `AIAND_VERBOSITY`, `aiand config set verbosity <quiet|normal|verbose>`, and the `verbosity` managed-policy setting across all MDM templates.

### Changed

- The local model catalog cache is now scoped per API key (keyed by a salted `scrypt` digest) and fails closed when offline or when a restricted organization catalog cannot be refreshed, preventing stale or cross-org model lists from leaking into launches.
- The CLI reads `X-Aiand-Model-Policy: restricted` from the gateway to distinguish organization-restricted catalogs from unrestricted ones, and refreshes the Claude Code `/model` picker with the authenticated org catalog.
