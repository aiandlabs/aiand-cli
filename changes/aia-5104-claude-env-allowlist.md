### Changed

- Managed `requireClaudeSandbox: true` now filters the inherited environment to an operational allowlist for one-session Claude Code launches through `aiand claude` and `aiand run-agent claude` (including the `claude-code` alias), while preserving adapter-supplied routing and authentication, proxy/CA settings, and `CLAUDE_CONFIG_DIR`. This does not provide an isolated home or a host-wide filesystem/network boundary; descendants can still create variables and read absolute paths where the existing sandbox permits it.
