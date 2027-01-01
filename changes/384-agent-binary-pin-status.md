### Added
- Oh My Pi status JSON now inspects the selected executable locally and reports version and SHA-256 comparisons with the pinned release. Missing executables, unreadable files, failed or timed-out probes, oversized output, and unrecognized versions produce `null` observations and match results instead of rejecting or changing the selected executable.
