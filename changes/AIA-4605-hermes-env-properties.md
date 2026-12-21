### Added

- Add deterministic Hermes dotenv property coverage and real CLI coverage for quoted multi-line entry preservation.

### Fixed

- Keep Hermes dotenv reads and value replacements within complete dotenv entries, without treating assignment-looking text inside quoted values as separate variables.
