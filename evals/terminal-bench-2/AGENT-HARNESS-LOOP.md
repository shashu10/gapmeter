# Fresh-agent assignment: improve Gapmeter with Terminal-Bench 2

Use this file as the complete assignment for a fresh coding-agent chat. Do not
load the previous long chat. Read this file, inspect the current repository,
and continue from the rolling checkpoint at the bottom.

Your goal is to improve the **generic Gapmeter agent harness**, measure each
change on one pinned Terminal-Bench 2 task with Anthropic Haiku, and progress to
harder tasks when the current task passes its promotion gate.

This assignment authorizes at most **three billed Haiku trials per fresh-agent
session**, one at a time. Each trial must retain the committed `$0.15` Gapmeter
cap. It does not authorize raising limits, changing models, enabling network,
uploading results, pushing Git commits, or running concurrent/retried trials.

## Definition of done for one fresh-agent session

Complete as much of this loop as the three-trial ceiling permits:

1. Preflight the repository, Docker, Harbor, secret handling, tests, and Linux
   artifacts.
2. Run exactly one pinned Haiku trial on the current task.
3. Use the fast analyzer before opening any raw evidence.
4. Diagnose the result and, when justified, implement one generic harness
   improvement with deterministic regression coverage.
5. Commit the focused change, rebuild from a clean tree, and run one new trial.
6. When a task passes every promotion gate, move to the next ladder task while
   preserving the model, dataset, policy, and resource envelope.
7. Update the bounded rolling checkpoint in this file before ending the chat.

A single passing `k=1` trial is permission to advance this exploratory tuning
ladder. It is not a pass-rate estimate, benchmark result, or leaderboard claim.

## Fixed experiment boundary

Run commands from:

```text
/Users/snk/Workstation/agent-kernel/oss/gapmeter
```

Keep these inputs fixed:

- Harbor `0.20.0`.
- Model-free benchmark config
  `evals/terminal-bench-2/harbor-regex-log.json`.
- Dataset
  `terminal-bench/terminal-bench-2@sha256:c6fc2e2382c1dbae99b2d5ecd2f4f4a60c3c01e0d84642d69b4afd92e99d078b`.
- Model `anthropic/claude-haiku-4-5-20251001`, selected by engine profile
  `claude-haiku`.
- Run preset `smoke`.
- One attempt, one concurrent trial, no retries: `-k 1 -n 1
  --max-retries 0`.
- Sixteen turns, 4,096 maximum output tokens per response, `$0.15` estimated
  run-cost cap, and agent network disabled.

Do not silently change any of these. If evidence suggests a larger resource
envelope or another model is required, record that as the next proposed
experiment and stop for user approval.

## Benchmark-integrity rules

- Never print, read into chat, commit, or copy `.env` or the Anthropic key.
- Never inspect cached task `solution/` directories, task test source, oracle
  workspaces/trajectories, or verifier source. The fast analyzer's concise
  post-run assertion is sufficient for ordinary diagnosis.
- Never edit a task, verifier, Harbor result, retained workspace, dataset lock,
  or oracle evidence to obtain a pass.
- Never encode a benchmark task name, expected filename, expected answer,
  regex, hidden case, or verifier-specific fact in generic prompt or policy
  code.
- Do not treat a task-specific reasoning mistake as automatic justification for
  changing the harness. A harness change needs a reusable hypothesis and a
  non-task-specific regression test.
- Never add retries, concurrency, Harbor's confirmation-bypass `--yes`, uploads,
  host access/mounts, agent network, or a higher turn/token/USD limit. The
  unrelated `npx --yes bun` package-resolution form used below is expected.
- Preserve every timestamped job directory, including failures. Never reuse a
  prior `--jobs-dir`.
- Do not commit `.env`, `jobs/`, `dist/`, replay data, traces, or provider
  output. Do not push or upload unless the user separately asks.
- Keep the worktree clean for billed runs. Commit scoped source, tests, and the
  rolling checkpoint before rebuilding. Do not absorb unrelated user changes.

## 1. Start from the rolling checkpoint

Read the YAML checkpoint and recent-experiments table at the bottom of this
file. Then inspect only the compact repository state needed to resume:

```sh
pwd -P
git status --short
git log --oneline -8
```

This file always starts a **new** agent session. Generate a new
`session.session_id`/`started_utc` and reset only
`session.billed_trials_used` and `session.recorded_cost_usd` to zero in memory.
Do not reset them again during the same chat. Preserve the rung, latest result,
promoted-rung evidence, and recent-experiments table. Persist the new session
values at the next checkpoint update.

If the worktree contains unrelated changes, preserve them. If they prevent a
clean benchmark build, update the checkpoint to `blocked` and ask the user how
to proceed rather than committing or reverting their work.

For deeper command rationale, consult the
[Terminal-Bench command cookbook](README.md) and
[benchmarking guide](../../docs/benchmarking.md). Do not ingest retained traces
or the full historical chat by default.

## 2. Preflight before any billed trial

Check the secret without printing it:

```sh
test -f .env
git check-ignore -q .env
rg --quiet '^ANTHROPIC_API_KEY=.+$' .env
! rg --quiet '^ANTHROPIC_API_KEY=replace-with-your-anthropic-api-key$' .env
```

Then verify the environment and current code:

```sh
docker info
test "$(harbor --version)" = "0.20.0"
npx --yes bun run check
npx --yes bun run test:harbor
npx --yes bun run build:linux
npx --yes bun run verify:linux
npx --yes bun run validate:harbor
git status --short
```

The final status must be clean. `dist/` is ignored. Stop on a failed check; do
not spend money to diagnose a failure that local verification already exposes.

## 3. Select exactly one task

For the current `regex-log` rung, the committed model-free benchmark already
pins the dataset and task. Set only a fresh job directory before every attempt:

```sh
GAPMETER_STAMP="$(date +%Y%m%d-%H%M%S)"
GAPMETER_JOB_DIR="./jobs/terminal-bench-2/regex-log-gapmeter-haiku-v2-${GAPMETER_STAMP}"
```

The historical `regex-log-gapmeter-haiku-runtime-fix` directory is retained
evidence. Its command shape was correct, but never reuse that jobs directory.

Before billing the current rung, resolve the composed command without loading
`.env`. The filtered JSON must show the pinned task, Haiku engine, and smoke
envelope:

```sh
env -u ANTHROPIC_API_KEY npx --yes bun run eval:harbor -- \
  --engine claude-haiku \
  --preset smoke \
  --execution-profile contained \
  --jobs-dir "$GAPMETER_JOB_DIR" \
  --print-config |
  jq -e '
    del(.agents[].env)
    | select(.n_concurrent_trials == 1)
    | select(.datasets | length == 1)
    | select(.datasets[0].name == "terminal-bench/terminal-bench-2")
    | select(.datasets[0].ref == "sha256:c6fc2e2382c1dbae99b2d5ecd2f4f4a60c3c01e0d84642d69b4afd92e99d078b")
    | select(.datasets[0].task_names == ["terminal-bench/regex-log"])
    | select(.agents | length == 1)
    | select(.agents[0].model_name == "anthropic/claude-haiku-4-5-20251001")
    | select(.agents[0].kwargs.engine_id == "claude-haiku")
    | select(.agents[0].kwargs.max_turns == 16)
    | select(.agents[0].kwargs.max_tokens == 4096)
    | select(.agents[0].kwargs.max_usd == 0.15)
    | select(.agents[0].kwargs.allow_network == false)
  '
```

### Later rungs only

When the checkpoint advances beyond `regex-log`, copy `rung.task` into the
placeholder below before **every** oracle or billed attempt and rerun the entire
assignment block. This refreshes the slug, timestamp, and unique job directory:

```sh
GAPMETER_DATASET='terminal-bench/terminal-bench-2@sha256:c6fc2e2382c1dbae99b2d5ecd2f4f4a60c3c01e0d84642d69b4afd92e99d078b'
GAPMETER_TASK='<copy exact rung.task here>'
test "$GAPMETER_TASK" != '<copy exact rung.task here>'
GAPMETER_TASK_SLUG="${GAPMETER_TASK##*/}"
GAPMETER_STAMP="$(date +%Y%m%d-%H%M%S)"
GAPMETER_JOB_DIR="./jobs/terminal-bench-2/${GAPMETER_TASK_SLUG}-gapmeter-haiku-${GAPMETER_STAMP}"
GAPMETER_DATASET_REF="${GAPMETER_DATASET##*@}"
```

When advancing or retrying a later rung, rerun all six assignments rather than
changing only `GAPMETER_TASK` in an old shell. Keep the pinned dataset digest.

Before billing a later rung, resolve the command without loading `.env`. The
filtered JSON must show exactly one task and the pinned Haiku model:

```sh
env -u ANTHROPIC_API_KEY npx --yes bun run eval:harbor -- \
  --engine claude-haiku \
  --preset smoke \
  --execution-profile contained \
  --task "$GAPMETER_TASK" \
  --jobs-dir "$GAPMETER_JOB_DIR" \
  --print-config |
  jq -e \
    --arg task "$GAPMETER_TASK" \
    --arg ref "$GAPMETER_DATASET_REF" '
    del(.agents[].env)
    | select(.n_concurrent_trials == 1)
    | select(.datasets | length == 1)
    | select(.datasets[0].name == "terminal-bench/terminal-bench-2")
    | select(.datasets[0].ref == $ref)
    | select(.datasets[0].task_names == [$task])
    | select(.agents | length == 1)
    | select(.agents[0].model_name == "anthropic/claude-haiku-4-5-20251001")
    | select(.agents[0].kwargs.engine_id == "claude-haiku")
    | select(.agents[0].kwargs.max_turns == 16)
    | select(.agents[0].kwargs.max_tokens == 4096)
    | select(.agents[0].kwargs.max_usd == 0.15)
    | select(.agents[0].kwargs.allow_network == false)
  '
```

The runner's `--task` option changes only the one selected task while retaining
the model-free benchmark's pinned dataset and digest. Never add `.env` to a
`--print-config` command.

## 4. Confirm oracle evidence for a new task

The current `regex-log` task has passing oracle evidence from the exact pinned
dataset. Verify it with the fast analyzer; do not open oracle trajectories or
solutions:

```sh
npx --yes bun run --silent analyze:harbor \
  ./jobs/terminal-bench-2/regex-log-oracle
```

It must report `regex-log` reward `1` with no exception.

The historical five-task oracle job at `jobs/2026-07-19__18-51-05` used the
different `terminal-bench/terminal-bench-2-1` snapshot. All five task package
digests differ from this campaign's pinned dataset. It is not oracle evidence
for promotion here and must not be reused as such.

When first entering **every later rung**, run one exact-name oracle trial from
the pinned dataset before spending on Haiku:

```sh
GAPMETER_ORACLE_DIR="./jobs/terminal-bench-2/${GAPMETER_TASK_SLUG}-oracle-${GAPMETER_STAMP}"

harbor run \
  --dataset "$GAPMETER_DATASET" \
  --agent oracle \
  --include-task-name "$GAPMETER_TASK" \
  --n-tasks 1 \
  -k 1 \
  -n 1 \
  --max-retries 0 \
  --jobs-dir "$GAPMETER_ORACLE_DIR"

npx --yes bun run --silent analyze:harbor "$GAPMETER_ORACLE_DIR"
```

Stop unless the raw numeric reward is exactly `1` and the exception is absent.
Store the exact oracle job path in `rung.oracle_job`. Oracle execution does not
use the Anthropic key.

## 5. Run one billed Haiku trial

For the current pinned `regex-log` rung, compose the fixed Haiku smoke run after
preflight succeeds:

```sh
npx --yes bun run eval:harbor -- \
  --engine claude-haiku \
  --preset smoke \
  --execution-profile contained \
  --jobs-dir "$GAPMETER_JOB_DIR"
```

For a later ladder rung, use the explicit task override after the Section 3
`--print-config` gate succeeds:

```sh
npx --yes bun run eval:harbor -- \
  --engine claude-haiku \
  --preset smoke \
  --execution-profile contained \
  --task "$GAPMETER_TASK" \
  --jobs-dir "$GAPMETER_JOB_DIR"
```

The runner loads the ignored `.env` file by default and materializes the exact
resolved Harbor config inside the fresh jobs directory. This is the only billed
step. Do not launch another billed trial until this one has been analyzed and
either promoted or connected to a tested, generic change.

## 6. Fast-analyze first

Save both compact analyzer forms inside the ignored job directory:

```sh
npx --yes bun run --silent analyze:harbor "$GAPMETER_JOB_DIR" |
  tee "$GAPMETER_JOB_DIR/fast-analysis.txt"

npx --yes bun run --silent analyze:harbor \
  "$GAPMETER_JOB_DIR" \
  --json > "$GAPMETER_JOB_DIR/fast-analysis.json"
```

If the rolling checkpoint's `rung.previous_same_task_job` names a prior job for
the **same task**, copy that exact path below and save a comparison:

```sh
GAPMETER_PRIOR_JOB_DIR='./jobs/terminal-bench-2/regex-log-gapmeter-haiku-progress-fix'
test -d "$GAPMETER_PRIOR_JOB_DIR"

npx --yes bun run --silent analyze:harbor \
  "$GAPMETER_JOB_DIR" \
  --compare "$GAPMETER_PRIOR_JOB_DIR" |
  tee "$GAPMETER_JOB_DIR/fast-comparison.txt"
```

That is the concrete comparison for the current checkpoint. After promotion,
replace it with the new rung's `previous_same_task_job`. Equivalently, with
literal directories the compact comparison command is:

```sh
npx --yes bun run --silent analyze:harbor \
  ./jobs/terminal-bench-2/NEW-RUN \
  --compare ./jobs/terminal-bench-2/PREVIOUS-RUN
```

Do not compare different tasks. The analyzer intentionally exits successfully
for a verifier failure, so its shell exit status is not a pass gate.

Harbor's terminal summary—such as one trial, zero exceptions, and mean
`0.000`—establishes that the verifier returned reward `0` without an
infrastructure exception. It does not explain the failure. The fast analyzer
reads the retained job and supplies the verifier excerpt, Gapmeter stop reason,
workspace mutations, orchestration phases, tool errors, and context signals.
Only inspect the fuller retained evidence when those fields are insufficient.

Read the brief in this order:

1. Raw reward and exception.
2. Artifact completeness and provenance warnings.
3. Agent status, stop reason, turns, cost, and tokens.
4. Verifier failure excerpt.
5. Workspace mutations and orchestration phases.
6. No-progress, final-response, tool-error, and context signals.

Open raw trace or verifier output only for an analyzer integrity warning, an
infrastructure exception, or a failure that the brief cannot explain. Never
open benchmark solution or test source.

## 7. Classify before changing code

Use one of these diagnoses:

- **Infrastructure/adapter failure:** exception, incomplete artifacts, missing
  runtime, wrong binary, installation failure, or nonzero adapter exit before a
  valid agent result. Inspect `evals/harbor/agent.py`, packaging, runtime setup,
  or provider adapters.
- **Harness-control failure:** empty workspace, excessive no-progress turns,
  final response truncation, malformed tool calls, context loss, unsafe tool
  rejection, or a completion/finalization failure. Inspect
  `src/kernel/agent.ts`, `src/policies/orchestration.ts`,
  `src/run/prompt.ts`, `src/run/execute.ts`, context assembly, or tools.
- **Task/model capability failure:** healthy artifacts and control flow, but the
  model's deliverable is semantically wrong. Look for a reusable acceptance,
  validation, feedback, or tool-observability gap. If none exists, record the
  capability failure; do not teach the harness the benchmark answer.
- **Pass:** raw reward `1`, no exception. Continue to replay and the promotion
  gate before advancing.

State one evidence-backed hypothesis before editing. Change the smallest generic
seam that tests that hypothesis. Do not bundle unrelated speculative policies.

## 8. Implement and verify a generic fix

For a justified fix:

1. Add a deterministic, benchmark-neutral regression test that fails before the
   fix and passes after it.
2. Implement the smallest general change.
3. Run focused tests while iterating.
4. Run `npx --yes bun run check` and `npx --yes bun run test:harbor`; source and
   test edits may still be intentionally uncommitted at this point.
5. Update the rolling checkpoint and recent-experiments table.
6. Commit only the intended source, tests, and compact checkpoint update in
   coherent, separately scoped commits where appropriate. Never commit retained
   job artifacts.
7. Require `git status --short` to be empty.
8. Run `build:linux`, `verify:linux`, and `validate:harbor` from that clean
   commit so the next trial records clean provenance.

Do not launch a blind stochastic retry. Every failed-task rerun must correspond
to a new generic hypothesis and verified change, unless the prior failure was a
clearly transient infrastructure exception.

## 9. Replay every retained trace

Extract the trace path from the JSON brief and replay into a fresh directory:

```sh
GAPMETER_TRACE_PATH="$(
  jq -r '.brief.trials[0].evidence.trace' \
    "$GAPMETER_JOB_DIR/fast-analysis.json"
)"
GAPMETER_REPLAY_DIR="$(mktemp -d /tmp/gapmeter-replay.XXXXXX)"

npx --yes bun src/cli.ts replay \
  "$GAPMETER_TRACE_PATH" \
  --data-dir "$GAPMETER_REPLAY_DIR" \
  --json > "$GAPMETER_JOB_DIR/replay.json" || true

jq -e '
  .verified == true
  and .liveProviderCalls == 0
  and .liveToolCalls == 0
' "$GAPMETER_JOB_DIR/replay.json"
```

The replay CLI preserves the recorded terminal status, so a faithfully replayed
failed or aborted source run may return a nonzero process exit. Judge replay
integrity by the three JSON fields above. Any missing/invalid replay JSON or
`verified: false` is a real failure and must not be ignored.

## 10. Promotion gate

Use the machine-readable brief as the authoritative gate:

```sh
jq -e '
  .brief.summary.trials == 1
  and .brief.summary.passed == 1
  and .brief.summary.exceptions == 0
  and .brief.trials[0].outcome.rawReward == 1
  and .brief.trials[0].outcome.exceptionType == null
  and .brief.trials[0].run.status == "completed"
  and .brief.trials[0].run.artifactsComplete == true
  and (.brief.trials[0].warnings | length == 0)
' "$GAPMETER_JOB_DIR/fast-analysis.json"

jq -e '
  .verified == true
  and .liveProviderCalls == 0
  and .liveToolCalls == 0
' "$GAPMETER_JOB_DIR/replay.json"
```

Advance only when both commands succeed and:

- local tests and Harbor validation pass;
- the build provenance is clean;
- the pass required no task-specific policy or benchmark mutation; and
- the rolling checkpoint contains the exact job, result, trace, replay, commit,
  cost, and next task.

## 11. Frozen exploratory ladder

The order uses difficulty and expert-time metadata verified against the pinned
task versions in this campaign's dataset. It is a pragmatic progression, not a
universal difficulty claim. Only the first rung currently has exact pinned
oracle evidence; run and record a new pinned oracle when entering each later
rung.

| Rung | Task | Metadata | Expert estimate | Pinned oracle | Purpose |
|---:|---|---|---:|---|---|
| 1 | `terminal-bench/regex-log` | medium | 45 min | passed | Current one-file correctness/finalization gate |
| 2 | `terminal-bench/pypi-server` | medium | 60 min | required | Multi-step packaging and local service workflow |
| 3 | `terminal-bench/schemelike-metacircular-eval` | medium | 300 min | required | Large implementation and broad validation surface |
| 4 | `terminal-bench/torch-tensor-parallelism` | hard | 240 min | required | Distributed systems and gradient correctness |
| 5 | `terminal-bench/write-compressor` | hard | 1,440 min | required | Long-horizon reverse engineering |

`terminal-bench/kv-store-grpc` is an optional easier confirmation task (medium,
15-minute expert estimate), not the next harder rung after `regex-log`.

After promotion, change `GAPMETER_TASK`, create a new timestamped directory,
run and record the new rung's exact pinned oracle, and repeat the same
fixed-envelope loop. Do not compare analyzer deltas across different tasks.

## 12. Stop conditions and final report

Stop the fresh-agent session, update the checkpoint, and report to the user when
any of these occurs:

- three billed trials have run, or recorded trial cost reaches approximately
  `$0.45` in this session;
- the same failure repeats without a new generic hypothesis;
- the only apparent fix is task-specific or verifier-aware;
- Docker, Harbor, the key, or an external service is unavailable;
- clean build provenance is impossible because of unrelated user changes;
- the next experiment requires more turns, tokens, money, network, another
  model, uploads, or pushes; or
- deterministic replay fails.

The final response must state:

- task(s) attempted and exact job directories;
- reward, exception, turns, cost, key signals, and replay status for each;
- fast comparison result for same-task reruns;
- diagnosis and generic hypothesis;
- files and commits changed;
- local verification commands/results;
- current ladder rung and exact next action; and
- that one-attempt results are exploratory, not a pass-rate claim.

## Rolling checkpoint — replace before every handoff

Keep this block small. Replace values; do not append raw messages, tool
arguments, traces, or verbose verifier output. Paths should remain relative to
the repository when possible. Update it after a trial, fix, replay failure,
preflight block, promotion, or any other terminal state—and always before ending
the chat even if no billed trial ran.

Use one of these explicit statuses: `ready_to_run`, `needs_analysis`,
`needs_fix`, `ready_to_promote`, or `blocked`. `candidate` contains only changes
made since `latest` (at most three commits); clear it after the corresponding
trial unless another fix is already pending. `promoted_rungs` is bounded by the
five-rung ladder and is never pruned.

```yaml
schema: 1
updated_utc: "2026-07-20T18:49:13Z"
status: ready_to_run
last_completed_step: "A bounded empty-final-response retry was implemented, replay/resume tested, and packaged from a clean commit; no additional billed trial was launched."

session:
  session_id: "e47b09ca-51f6-4387-bfeb-405d176fe9b3"
  started_utc: "2026-07-20T18:21:50Z"
  billed_trial_ceiling: 3
  estimated_ceiling_usd: 0.45
  billed_trials_used: 1
  recorded_cost_usd: 0.888126

rung:
  number: 1
  task: "terminal-bench/regex-log"
  dataset_ref: "terminal-bench/terminal-bench-2@sha256:c6fc2e2382c1dbae99b2d5ecd2f4f4a60c3c01e0d84642d69b4afd92e99d078b"
  benchmark: "evals/terminal-bench-2/harbor-regex-log.json"
  engine: "claude-haiku"
  preset: "smoke"
  oracle_job: "jobs/terminal-bench-2/regex-log-oracle"
  oracle_task_digest: "sha256:72f5f52d6b523a00380cb088fcf0ba83a2e2f7b478fdad6515598ab43584e337"
  previous_same_task_job: "jobs/terminal-bench-2/regex-log-gapmeter-haiku-v3-20260720-114728"
  promotion_job: null

promoted_rungs: []

latest:
  job: "jobs/terminal-bench-2/regex-log-gapmeter-sonnet-max-20260720-122109"
  result: "jobs/terminal-bench-2/regex-log-gapmeter-sonnet-max-20260720-122109/gapmeter-tb2-regex-log-sonnet-success/regex-log__oWDxev6/result.json"
  trace: "jobs/terminal-bench-2/regex-log-gapmeter-sonnet-max-20260720-122109/gapmeter-tb2-regex-log-sonnet-success/regex-log__oWDxev6/agent/gapmeter/traces/01KY0C6KBD5YQQS0XYNE0NJNNG.jsonl"
  fast_analysis_json: "jobs/terminal-bench-2/regex-log-gapmeter-sonnet-max-20260720-122109/fast-analysis.json"
  fast_comparison_txt: "jobs/terminal-bench-2/regex-log-gapmeter-sonnet-max-20260720-122109/fast-comparison.txt"
  replay_json: "jobs/terminal-bench-2/regex-log-gapmeter-sonnet-max-20260720-122109/replay.json"
  raw_reward: 1
  exception: null
  verifier: "1/1"
  agent_status: aborted
  stop_reason: "Model returned no non-whitespace text during the reserved completion turn"
  turns: "9/128"
  cost_usd: 0.888126
  signals:
    - agent_aborted
    - post_mutation_no_progress
  warnings: []
  build_commit: "d69c9923eb45e08b3de44a790f7233c8ca7534ec"
  build_tree: "c59748b2df5e09982eff4475b494e5df7a9d6d5d"
  binary_sha256: "7465a83820f5282fe83f098a7f24ef32d4941911571589adf0b72f655b930da6"
  build_dirty: false
  replay:
    verified: true
    live_provider_calls: 0
    live_tool_calls: 0

candidate:
  hypothesis: "A provider may end a reserved tool-free completion with only an empty text block after valid signed thinking. Retry one empty reserved completion with explicit non-empty-response feedback before treating it as a terminal harness failure."
  code_commits:
    - "02b3346"
  validation: "133 core tests and 21 Harbor tests pass. Empty-then-text completes, two empties abort once bounded, the retry survives safe resume, final max_tokens cannot reopen tools, and the original 98-event Sonnet trace still replays exactly with zero live calls. Linux x64 sha256 fd1c5d02392360aa369270ff4be3b72258f1abe8e98c22a8ff474cabfc05d453."

next_action: "Start a fresh campaign session, reset only its in-memory billed usage, preflight the composed claude-haiku + smoke config, and run one pinned regex-log trial to test the candidate under the fixed $0.15 envelope before promotion."
```

## Recent experiments — keep at most 10 rows

When adding an eleventh row, remove the oldest from this working copy; Git
history and retained job directories preserve it.

| UTC | Rung/task | Harness | Job | Reward | Exception | Turns | Cost | Signals | Replay | Decision |
|---|---|---|---|---:|---|---:|---:|---|---|---|
| 2026-07-20T04:09:16Z | 1 / `regex-log` | `0943489` + dirty | `jobs/terminal-bench-2/regex-log-gapmeter-haiku-progress-fix` | 0 | none | 16/16 | $0.144952 | turn limit, post-mutation no-progress, truncated final tool call | verified, 0 live calls | v2 fixes landed; run clean trial |
| 2026-07-20T05:46:01Z | 1 / `regex-log` | `77b9721` clean | `jobs/terminal-bench-2/regex-log-gapmeter-haiku-v2-20260719-234415` | 0 | none | 5/16 | $0.032892 | missing requested deliverable; auxiliary test only | verified, 0 live calls | deliverable-audit fix landed; rerun |
| 2026-07-20T05:53:08Z | 1 / `regex-log` | `f8f7767` clean | `jobs/terminal-bench-2/regex-log-gapmeter-haiku-deliverable-audit-20260719-235046` | 0 | none | 6/16 | $0.044001 | requested file present; semantic mismatch | verified, 0 live calls | capability failure; stop before blind retry |
| 2026-07-20T17:50:01Z | 1 / `regex-log` | `0b1f6f0` clean | `jobs/terminal-bench-2/regex-log-gapmeter-haiku-v3-20260720-114728` | 0 | none | 11/16 | $0.087311 | recovery worked; print-only validation passed visibly wrong output; empty final rejected | verified, 0 live calls | implement assertive validation; session ceiling reached |
| 2026-07-20T18:01:53Z | 1 / `regex-log` | `eb67b6f` clean | `jobs/terminal-bench-2/regex-log-gapmeter-sonnet-success-20260720-120114` | 0 | `NonZeroAgentExitCodeError` | 1/32 | $0.000000 | non-streaming 32,768-token request lost its socket after 60.6s | n/a | add SSE accumulation before another large-output request |
| 2026-07-20T18:21:50Z | 1 / `regex-log` | `d69c992` clean | `jobs/terminal-bench-2/regex-log-gapmeter-sonnet-max-20260720-122109` | 1 | none | 9/128 | $0.888126 | verifier pass; streaming stable; empty reserved completion left agent aborted | verified, 0 live calls | working baseline established; add bounded empty-completion retry before promotion |
