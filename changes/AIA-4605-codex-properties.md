### Added

- Added deterministic Codex TOML properties for LF/CRLF scanning and dotted-key editing, plus real CLI on/off coverage for multiline strings, quoted keys, and unrelated tables. Documented the root-dotted byte-restoration counterexample as a deferred property.

### Fixed

- Kept quoted and dotted keys with multiline values in their owning TOML tables, folded equivalent quoted aiand table names without duplication, and preserved user header spellings through Codex on/off.
