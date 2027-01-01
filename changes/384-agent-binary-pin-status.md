### Added
- `aiand status` and `aiand omp status` report Oh My Pi release pin differences and unavailable observations in English and Japanese. Use `--quiet` to suppress these notices. JSON includes the pinned version and SHA-256 comparison fields.
- Status reads the selected regular file up to 512 MiB without running it. Version observations remain `null`. Missing, unreadable, oversized or non-regular files and symbolic links produce `null` digest observations and match results.
