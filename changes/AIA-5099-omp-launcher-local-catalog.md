### Changed

- `aiand run-agent omp` now gives its throwaway Launcher overlay the signed-in, policy-filtered model catalog and disables the non-aiand built-in providers before startup. Managed `telemetry: false` also sets the overlay's OTLP export preference to `false`; separately launched and persistently wired Oh My Pi configurations are not changed by this Launcher behavior.
