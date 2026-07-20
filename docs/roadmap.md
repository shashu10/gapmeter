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

### G3 — Headless run control (queued after the integration spike)

- Local session API for start, inspect, pause, resume, and branch.
- Trace-derived status only; no shadow session database.
- Safe worktree restore for counterfactual branches.
- Extend recovery beyond completed-turn checkpoints with explicit handling for
  interrupted model requests and partially observed tool calls.

Acceptance: a paused run survives process restart, and every state transition
is represented in the trace.

### G4 — Harbor evaluation bridge (integration spike in progress)

- Linux executable packaging and a Harbor `BaseInstalledAgent` shim.
- Pinned Terminal-Bench 2 inputs, raw reward preservation, retry/resume, and
  matrix execution.
- Resolved configuration, prompt rendition, pricing, and dataset locks retained
  with each run.
- Generic run hardening is complete: task-container runtime provisioning,
  Git-tree progress tracking, forced direct-write drafts, a text-only completion
  gate, atomic context compaction, and replay of the recorded policy settings.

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

The narrow G4 spike deliberately moves ahead of G3. Harbor invokes an installed
agent directly and does not depend on Gapmeter's future `/runs` endpoint, so a
one-task evaluation can validate the benchmark boundary without prematurely
designing the headless session API.

1. [x] Package the Bun entry point for Linux and implement the Harbor shim.
2. [x] Run the pinned oracle and a diagnostic Gapmeter attempt with one worker.
   The oracle passed; Gapmeter produced raw reward `0` with no Harbor exception
   because scratch-only work left the workspace empty.
3. [x] Implement the generic response: Git-tree progress detection, forced
   direct-write drafting, completion gating, atomic context compaction, and
   deterministic recording/replay of those policy decisions.
4. [ ] Run a fresh paid one-task smoke with the hardened binary, retain its raw
   reward and bundle, and verify replay with no provider or real tool calls.
5. [ ] Return to G3 and add the headless session boundary without duplicating
   run state.
6. [ ] Add the first matrix/report path only after the one-task smoke gate
   passes.
