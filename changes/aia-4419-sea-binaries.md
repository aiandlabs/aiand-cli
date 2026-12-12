### Fixed

- Fixed packaged single-executable (`aiand`) binaries so `aiand codex on`/`status`/`off` and `aiand run-agent codex` invoke the packaged executable directly (using the `%LOCALAPPDATA%\Microsoft\WindowsApps\aiand.exe` alias on Windows MSIX) instead of passing a non-existent `index.js` or `argv[1]` argument.
- Embedded the Pi/Jouzu `aiand key export` guard extension inside packaged single-executable binaries and materialized it on demand to an owner-only `pi-guard.mjs` file in the CLI config directory (cleaned up by `aiand logout --all`).
- Omitted `--use-system-ca` from Linux single-executable startup flags so `SSL_CERT_FILE` and `SSL_CERT_DIR` cannot override Linux distribution CA bundles.
- Made `install.sh uninstall --purge` verify key revocation and clean up without requiring `node` on `PATH`, and fixed update notices on prebuilt installer installs to recommend `install.sh update` / `install.ps1 update` instead of `npm install -g`.
