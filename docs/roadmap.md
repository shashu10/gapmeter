# Roadmap

Gapmeter is being built as a sequence of evidence gates. A gate closes only
when its acceptance checks are automated and reproducible; feature count is not
a substitute for measurement confidence.

## v0.1 scope

The first release proves one vertical slice: a model can run a tool-using task,
produce a complete trace, replay without live provider or tool calls, restore a
workspace from immutable checkpoints, and report a benchmark result with its
resolved configuration and cost.

Streaming, browser tools, MCP, vector retrieval, background workers, nested
planners, and a consumer UI remain outside v0.1.

## Gates

### G0 — Repository and trace substrate (complete)

- Bun and strict TypeScript project with CI.
- Schema-versioned append-only JSONL events and content-addressed blobs.
- Torn-tail recovery, trace-derived run state, and isolated Git checkpoints.
- Canonical YAML agent spec compiler.

Acceptance: concurrent event writes remain ordered, blobs verify by SHA-256,
and checkpoints do not modify the user's branch or index.

### G1 — Minimal comparable harness (complete)

- Anthropic Messages and OpenAI Chat Completions compatibility adapters.
- Five tools only: `bash`, `read_file`, `write_file`, `edit_file`, and `grep`.
- TOML-only model profiles with dated pricing sources.
- Swappable tool, context, budget, generation, memory, orchestration, and output
  policy contracts, including no-op baselines.

Acceptance: adapter-conformance and workspace-jail tests pass without live
credentials.

### G2 — Real loop and deterministic replay (complete)

- Multi-turn model/tool runner with validation, idempotency, cost recording,
  and checkpoints around workspace mutations.
- Semantic replay through the real orchestration path with recorded model,
  tool, error, cancellation, and checkpoint outcomes.
- Immediate divergence at the first changed semantic event.

Acceptance: replay performs zero live provider/tool calls and reproduces
`seq`, `type`, `payload`, `cost`, and `sideEffect` for the full trace.

### G3 — Headless run control (next)

- Local session API for start, inspect, pause, resume, and branch.
- Trace-derived status only; no shadow session database.
- Safe worktree restore for counterfactual branches.
- Extend recovery beyond completed-turn checkpoints with explicit handling for
  interrupted model requests and partially observed tool calls.

Acceptance: a paused run survives process restart, and every state transition
is represented in the trace.

### G4 — Harbor evaluation bridge

- Linux executable packaging and a Harbor `BaseInstalledAgent` shim.
- Pinned Terminal-Bench 2 inputs, raw reward preservation, retry/resume, and
  matrix execution.
- Resolved configuration, prompt rendition, pricing, and dataset locks retained
  with each run.

Acceptance: one task runs end to end in Harbor and can be replayed locally from
its retained artifacts.

### G5 — Measurement report and first published row

- Model-by-policy matrix aggregation with pass rate, token use, cost, duration,
  and failure classes.
- Trace links and provenance for every aggregate.
- A small, reproducible published benchmark row before expanding the matrix.

Acceptance: a clean checkout can regenerate the report from pinned raw trials,
and no claim lacks a traceable configuration and dataset identity.

## Immediate build order

1. Add the G3 headless session boundary without duplicating run state.
2. Package the Bun entry point for Linux and implement the Harbor shim.
3. Run one smoke task, replay it, and retain the raw artifacts.
4. Add the first matrix/report path only after the smoke gate passes.
