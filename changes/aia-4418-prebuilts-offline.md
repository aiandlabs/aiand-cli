### Fixed

- Build, digest-verify, and publish all 6 standalone SEA prebuilt executables (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64`) in release `SHA256SUMS` and GitHub Releases, including Windows ARM64 prebuilt selection in `install.sh` and `install.ps1`.
- Every offline bundle now holds its platform's prebuilt executable, and there is a `win32-arm64` bundle, so air-gapped `--from` installs work without Node.
- Align `install.sh` and `install.ps1` minimum Node version checks with `package.json` (`22.21.0`), including the Windows application control messages, and set `NODE_USE_ENV_PROXY=1` when spawning `fetch-release.cjs` so corporate HTTP/HTTPS proxies work during installation. The helper bypasses the proxy for the hosts Node itself would (`no_proxy` when it is set, otherwise `NO_PROXY`, split at commas and whitespace) plus the loopback names (`[::1]` included).
- On Node older than 22.21, a release without this machine's prebuilt now stops with a message saying to install Node 22.21 or newer, instead of a `SHA256SUMS` format error.
