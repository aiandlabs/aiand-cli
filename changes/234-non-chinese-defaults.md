### Changed

- Default model preference order now prefers US-hosted, non-Chinese models: `meta/muse-spark-open`, `amazon-fmr/ergo`, `google/gemma-4-31b-it`, `openai/gpt-oss-120b`, then `motif-technologies/motif-3` (with fallback to the first tool-calling model in the org's allowed catalog). Re-running `aiand claude on` automatically migrates installs left on the 0.8.0 default model chain while preserving explicit user model choices.
- Claude Code's fast (`haiku`), subagent, and auto-mode safety check (`CLAUDE_CODE_AUTO_MODE_MODEL`) slots now all follow the primary chosen model unless `--fast-model <id>` is explicitly passed.

### Fixed

- `aiand run-agent` now enforces the same managed-policy agent and model allowlists as persistent `aiand <agent> on` and `aiand <agent>` launches.
