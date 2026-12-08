### Changed

- A managed base URL now applies to agent setup (`aiand <agent> on`, `aiand init`), bare agent opens, Launcher sessions (`aiand run-agent`), and nested agent sign-in, and takes precedence over `--base-url`, as it already does for `login`, `run` and `models`. Without a managed URL, stored, environment, and `--base-url` precedence is unchanged.
