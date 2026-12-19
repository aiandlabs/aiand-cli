### Fixed

- Keep the Copilot app's `data.db` owner-only during writes and key refreshes, and vacuum refreshed databases so the replaced bearer is removed from freed SQLite pages.
