### Fixed

- Sakana sessions now stop instead of using provider defaults when the managed local listener cannot start or stops unexpectedly. Retry with `aiand sakana`, and resume only through `aiand sakana resume --last`.
