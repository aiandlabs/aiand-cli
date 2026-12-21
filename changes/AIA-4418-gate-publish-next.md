### Changed

- A push to `main` publishes to npm `next` only once the repository variable `PUBLISH_NEXT` is `true`. Until npm's trusted publisher for the `next` environment is set up, the Publish workflow skips its jobs on `main` instead of failing at `npm publish` with `ENEEDAUTH` on every merge. Tag releases are unchanged.
