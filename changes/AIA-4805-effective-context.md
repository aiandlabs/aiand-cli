### Added

- Every agent ai& wires now compacts long sessions before a model's
  `effective_context_window` when the gateway's catalog publishes one below
  the model's context window: Claude Code's context budget
  (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`), Codex's `model_auto_compact_token_limit`
  (90% of it), OpenCode's `limit.input`, Pi's and Jouzu's `contextWindow`,
  Oh My Pi's `modelOverrides.<id>.contextWindow`, the Copilot CLI's and app's
  prompt budgets, and the Hermes plugin's context length. A model that
  publishes none, `amazon-fmr/ergo` included, keeps its full window; ai& sets
  no per-model limit of its own. The model picker still shows the published
  window. Run `aiand <agent> on` again to update an existing setup.
