# Decisions

- 2026-07-19: Use `gapmeter` as the public working name; it describes the measurement purpose and has a cleaner collision profile than the other candidates.
- 2026-07-19: Keep planning/source documents outside this repository so the open-source history contains only the product and its own documentation.
- 2026-07-19: Define deterministic replay equality over the semantic event projection (`seq`, `type`, `payload`, `cost`, `sideEffect`), excluding generated identity and wall-clock metadata.
- 2026-07-19: A trace plus its content-addressed blobs is sufficient for logical replay; exact workspace replay additionally requires immutable Git checkpoint commits.
- 2026-07-19: Add `run.pause` to schema version 1 because the v0.1 server contract exposes pause and all session state must remain trace-derived.
- 2026-07-19: Delegate task execution and scoring to Harbor v0.20.0 through a `BaseInstalledAgent` shim; do not reimplement Terminal-Bench task manifests, verifier execution, or matrix resume logic.
- 2026-07-19: Pull a narrow G4 Harbor integration spike ahead of G3 headless run control because Harbor invokes the installed agent directly rather than `/runs`; return to G3 after one pinned task retains its raw reward and replays locally.
- 2026-07-19: Measure persistent task progress with checkpoint Git-tree fingerprints, not successful tool exits or model completion text. For file-producing runs, reject text-only completion while the workspace still matches its baseline.
- 2026-07-19: Use a generic workspace-progress orchestration policy: after a no-progress or budget threshold, require a direct-write draft; reserve the end of the turn and USD budgets for bounded validation and finalization. Tool progress roles drive this behavior, so no benchmark task, filename, or expected answer is hardcoded.
- 2026-07-19: Compact model history only as atomic assistant-call/tool-result exchanges. Preserve the task and recent exchanges, summarize stale failed branches deterministically, and record every context decision and policy configuration so offline replay follows the same path.
- 2026-07-19: Treat quoted here-document bodies as literal data during containment-lite inspection while continuing to inspect surrounding commands and expansion-capable unquoted here-documents. The Harbor container remains the security boundary.
