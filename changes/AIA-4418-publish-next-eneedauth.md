### Fixed

- The `publish-next` job now runs `npm publish` with verbose logging and points operators to the OIDC exchange details and expected npm trusted publisher when `npm publish` fails with `ENEEDAUTH`, instead of npm's generic "need auth" message.
