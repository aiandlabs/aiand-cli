### Fixed

- Oh My Pi: `aiand omp` / `aiand run-agent omp` session overlays now disable `startup.checkUpdate` and six unauthenticated third-party startup discovery providers (including Alibaba DashScope) so launched sessions do not dial external endpoints outside ai&.
- Live sandbox smoke script (`scripts/sbx-test.mjs`) now selects from the current non-Chinese tool-calling default chain, and the policy verification metaharness supports live real-binary verification across all 8 coding agents.
