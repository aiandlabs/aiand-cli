### Fixed

- `aiand code` / `aiand opencode` on an already-wired OpenCode now refresh the ai& model list in `opencode.json` from the gateway (at most every 6 hours), so retired models such as `deepseek-ai/deepseek-v4.1-flash` leave the picker and new ones appear without re-running `aiand opencode on`. A hand-edited `provider.aiand` block is left alone, the gateway gets at most 3 seconds, and a failed refresh never blocks the launch (#180, thanks @jethac).
