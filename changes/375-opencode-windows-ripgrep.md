### Changed

- On Windows, `aiand opencode` (including `aiand code`) and `aiand run-agent opencode` now refuse to launch when neither `PATH` nor OpenCode's existing cache provides `rg.exe`, and explain how to install ripgrep before rerunning the command. The OpenCode plugin dependency and other OpenCode downloads are unchanged.
