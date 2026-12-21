### Added

- Each GitHub release carries CycloneDX bills of materials: `aiand-cli-<version>.sbom.cdx.json` for what you install (it lists no components, since the CLI has no runtime dependencies) and `aiand-cli-<version>.toolchain.sbom.cdx.json` for the build toolchain. Both are listed in `SHA256SUMS`.
