# Decisions

- 2026-07-19: Use `gapmeter` as the public working name; it describes the measurement purpose and has a cleaner collision profile than the other candidates.
- 2026-07-19: Keep planning/source documents outside this repository so the open-source history contains only the product and its own documentation.
- 2026-07-19: Define deterministic replay equality over the semantic event projection (`seq`, `type`, `payload`, `cost`, `sideEffect`), excluding generated identity and wall-clock metadata.
- 2026-07-19: A trace plus its content-addressed blobs is sufficient for logical replay; exact workspace replay additionally requires immutable Git checkpoint commits.
- 2026-07-19: Add `run.pause` to schema version 1 because the v0.1 server contract exposes pause and all session state must remain trace-derived.
- 2026-07-19: Delegate task execution and scoring to Harbor v0.20.0 through a `BaseInstalledAgent` shim; do not reimplement Terminal-Bench task manifests, verifier execution, or matrix resume logic.
