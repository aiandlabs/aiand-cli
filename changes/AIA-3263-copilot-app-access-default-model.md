### Added

- `aiand copilot-app on` and `status` say when the GitHub Copilot app's signed-in GitHub account has no Copilot access (or none is signed in): the app will not start a session without it, even on ai&, and Copilot Free is enough. They read only the access the app cached, never its tokens.

### Changed

- `aiand copilot-app on` makes the ai& model the one the app's new sessions start on, instead of Copilot Fusion; `status` shows it, and `off` puts back the model the app had selected before, unless you picked another one since.
