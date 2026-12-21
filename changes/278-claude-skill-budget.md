### Fixed

- Claude Code through ai& (`aiand claude on`, `aiand claude` and
  `aiand run-agent claude`) now sees your skills' descriptions, not just their
  names. Claude Code sized its skill list at 1% of the context window: 6,000
  characters under the 200k window ai& 0.4.0 to 0.8.0 set, 7,864 on a 256k
  model and 3,932 on a 128k one, and past that it dropped the descriptions it
  uses to pick a skill. ai& now sets `SLASH_COMMAND_TOOL_CHAR_BUDGET=30000`,
  what Claude Code gives Anthropic's own 1M models; `aiand claude off` puts
  back yours. Run `aiand claude on` again to update an existing setup.
