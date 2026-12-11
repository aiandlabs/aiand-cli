### Added

- English and Japanese CLI runtime localization (`--lang <en|ja>`, `AIAND_LANG`, `aiand config set language <en|ja>`, and the `language` managed-policy setting across all Windows, macOS, and Linux MDM templates), following POSIX `LC_ALL` → `LC_MESSAGES` → `LANG` fallback when unset while keeping `--json` output stable and unlocalized.
