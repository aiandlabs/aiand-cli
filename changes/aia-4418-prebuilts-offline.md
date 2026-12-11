### Fixed

- Build, digest-verify, and publish all 6 standalone SEA prebuilt executables (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64`) in release `SHA256SUMS` and GitHub Releases, including Windows ARM64 prebuilt selection in `install.sh` and `install.ps1`.
- Require every platform's prebuilt executable in offline bundles (`scripts/offline-bundle.mjs`) so air-gapped `--from` installs work without Node.
- Align `install.sh` and `install.ps1` minimum Node version checks with `package.json` (`22.21.0`) and set `NODE_USE_ENV_PROXY=1` when spawning `fetch-release.cjs` so corporate HTTP/HTTPS proxies work during installation.
