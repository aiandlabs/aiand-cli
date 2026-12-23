### Changed

- `npm test` now runs through `scripts/run-tests.mjs`, which caps local `--test-concurrency` at `min(4, floor(cpus / 2))` outside CI (overridable via `AIAND_TEST_CONCURRENCY=<n|auto>` or `--test-concurrency`), forwards targeted file paths (`npm test -- test/args.test.mjs`) through `test/setup.mjs`, and leaves CI's uncapped concurrency and coverage floors unchanged.

### Added

- `npm run test:unit` runs the in-process unit test subset (`scripts/run-tests.mjs --unit`) for fast, low-CPU local iteration without spawning CLI or gateway subprocesses.
