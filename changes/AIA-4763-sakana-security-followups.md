### Fixed

- Sanitize all string fields in forwarded Responses API stream events (including `output_item.added`, `output_item.done`, `function_call_arguments.delta` with per-item streaming state, `function_call_arguments.done`, and `response.completed`) so terminal escape sequences cannot pass through while keeping valid JSON tool-call arguments intact.
- Detect bare dotfiles repositories (such as `core.worktree` set to `$HOME`, yadm, and vcsh) when filtering `PATH` during Sakana Code launches so untrusted directories inside a tracked home directory are excluded.
- Refuse to strip critical OS and runtime environment variables (exact match on POSIX, case-insensitive on Windows) referenced in Sakana Code's `providers.json` `env_keys.api_key`.
