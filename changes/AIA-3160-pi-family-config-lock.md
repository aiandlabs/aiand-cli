### Fixed

- Serialize concurrent Pi and Jouzu configuration updates so mixed `on`, `off`, and re-`on --model` operations leave coherent managed files and AddedState.
- `aiand pi off` and `aiand jouzu off` give up after two minutes, with a clear message and without changing any files, when another aiand run keeps holding that agent's config lock.
