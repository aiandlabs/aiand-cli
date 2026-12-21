### Added

- `aiand copilot-app on` and `status` (including `aiand status`, and a new `notes` field in `status --json`) say when the GitHub Copilot app's signed-in GitHub account has no Copilot access, when none is signed in, or when the access could not be read: the app will not start a session without it, even on ai&. Copilot Free is enough on github.com; a GitHub Enterprise Server account needs a seat. They read only the access the app cached, never its tokens.

### Changed

- `aiand copilot-app on` makes the ai& model the one the app's new sessions start on, instead of Copilot Fusion; `status` shows it, and `off` puts back the model the app had selected before, unless you picked another provider's model since. When you picked another ai& model since, `off` says it replaced that pick, since the ai& provider goes with `off`.
