### Added

- Enterprise packages on every release: a per-machine MSI and an MSIX for Windows x64 and arm64, a universal macOS pkg, and winget manifests. Each installs silently (`msiexec /qn`, `Add-AppxPackage`, `installer -pkg`) and is install-tested in CI with managed policy applied. Packages are unsigned until signed releases arrive; the build has signing hooks.
- Managed settings templates: Group Policy ADMX with English and Japanese ADML, an Intune custom profile that ingests them, a macOS configuration profile, preference file and Jamf Pro schema, and a Linux `policy.json` sample with its JSON Schema. Tests fail when the templates and the CLI's policy readers disagree.
- The IT administrator deployment and managed settings guide, in English and Japanese.

### Changed

- A CLI installed from one of the packages, or on a machine whose managed policy sets `selfUpdate` to false, shows no update notice.
