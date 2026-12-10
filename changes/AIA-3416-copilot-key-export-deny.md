### Fixed

- Deny direct `aiand key export` shell commands in both `aiand copilot` and `aiand run-agent copilot` launches, while documenting that this launch-only command policy does not protect bare `copilot`, sandbox the OS, or prevent indirect invocation, other programs, or reads of the key-bearing `providers.json`.
