# Terminal-Bench 2 integration smoke

This runbook exercises Gapmeter through Harbor on one pinned Terminal-Bench 2
task. Its purpose is to prove the integration boundary: dataset resolution,
container startup, agent installation, live model execution, Harbor verification,
artifact retention, and offline replay.

One attempt on one deliberately selected task is plumbing evidence, not a
benchmark result, leaderboard submission, pass-rate estimate, or model-quality
claim. The fixed slice metadata lives in
[`smoke.json`](../evals/terminal-bench-2/smoke.json), and the directly runnable
Harbor configuration lives in
[`harbor-haiku-smoke.json`](../evals/terminal-bench-2/harbor-haiku-smoke.json).

## Pinned inputs

- Harbor `0.20.0`.
- Dataset `terminal-bench/terminal-bench-2`, revision `1`, pinned to the exact
  digest below.
- Dataset digest
  `sha256:c6fc2e2382c1dbae99b2d5ecd2f4f4a60c3c01e0d84642d69b4afd92e99d078b`.
- Task `terminal-bench/regex-log`.
- One attempt (`-k 1`) and one concurrent trial (`-n 1`).
- Gapmeter profile `claude-haiku`, resolving exactly to
  `anthropic/claude-haiku-4-5-20251001`.
- Sixteen turns, 4,096 maximum output tokens per response, a `$0.15` estimated
  run-cost cap, no retries, and Gapmeter's network tool allowance disabled.
- Default orchestration `git_tree_validation_finalization_v2`, with one bounded
  validation request after the latest workspace mutation and a 512-token,
  tool-free final-response reserve.

Do not silently move this smoke to a newer Harbor or dataset revision. Change
the metadata file and this runbook together, retain the new lock, and review the
result as a different experiment.

## Prerequisites

You need Docker running, `uv`, Python 3.12 or newer, and Bun. This machine's
`uv` default interpreter is Python 3.11, so select the installed Python 3.13
explicitly when installing Harbor. From the Gapmeter repository:

```sh
docker info
uv --version
python3 --version
npx --yes bun install --frozen-lockfile
npx --yes bun run check
uv tool install --python 3.13 "harbor==0.20.0"
harbor --version
```

`harbor --version` must report `0.20.0`. Start Docker Desktop first if
`docker info` cannot reach the daemon.

The host Python above runs Harbor itself. It is not inherited by benchmark
containers. During agent setup, the Gapmeter adapter provisions and verifies a
small container runtime baseline (`python3`, Git, tar, and SHA-256 tooling)
using the task image's supported package manager, then records the resolved
versions in `runtime.json`. This does not install packages globally on the Mac.

Build and verify the Linux executable before the custom-agent run:

```sh
npx --yes bun run build:linux
npx --yes bun run verify:linux
uv run --python 3.13 --with "harbor==0.20.0" \
  python -m unittest discover -s evals/harbor -p 'test_*.py'
npx --yes bun run validate:harbor
```

The build writes `gapmeter` and `manifest.json` under both `dist/linux-x64/`
and `dist/linux-arm64/`. The Harbor adapter reads `uname -m` inside each task
container and uploads the matching verified artifact; this works with both
x86-64 workers and Apple Silicon's default ARM64 containers. Both `dist/` and
Harbor's `jobs/` output are intentionally ignored. A dirty build is fine for
local integration work because the manifest records it, but it must not be used
for a published benchmark row.

## Provider secret

The oracle run does not need an Anthropic key. The Gapmeter run does. Copy the
safe example and replace its placeholder using your editor:

```sh
cp .env.example .env
chmod 600 .env
```

`.env` and `.env.*` are ignored. Confirm that before adding a real key:

```sh
git check-ignore .env
```

Never put the key in `smoke.json`, a model profile, a Harbor job committed to
Git, a task prompt, or a Git bundle. The committed Harbor config contains only
the literal placeholder `${ANTHROPIC_API_KEY}`. `--env-file .env` resolves it at
runtime and Harbor scopes the value to the agent environment; neither the
resolved Gapmeter configuration nor retained traces should contain it.

## 1. Prove the task with Harbor's oracle

Use a dedicated jobs parent so the oracle and billed Gapmeter run cannot be
confused:

```sh
harbor run \
  -d terminal-bench/terminal-bench-2@sha256:c6fc2e2382c1dbae99b2d5ecd2f4f4a60c3c01e0d84642d69b4afd92e99d078b \
  -a oracle \
  --include-task-name terminal-bench/regex-log \
  -k 1 \
  -n 1 \
  --max-retries 0 \
  --jobs-dir ./jobs/terminal-bench-2/regex-log-oracle
```

Inspect the created job's singular `result.json`. Stop if the oracle's raw
reward is not numeric `1`; a failing oracle means the dataset, container, or
verifier path is not ready for an agent comparison.

## 2. Run Gapmeter once

The runnable job config pins the custom installed-agent import path, task,
model, limits, secret placeholder, attempts, concurrency, retries, and jobs
directory. Run Harbor from the repository root and set `PYTHONPATH` to that
exact checkout so the installed Harbor interpreter can import the local
`evals` package. This value is for the host-side import only and is not a
provider secret. The repeated CLI limits and jobs directory are deliberate
operator-visible checks against an accidental config edit:

```sh
PYTHONPATH="$(pwd -P)" harbor run \
  -c evals/terminal-bench-2/harbor-haiku-smoke.json \
  --env-file .env \
  -k 1 \
  -n 1 \
  --max-retries 0 \
  --jobs-dir ./jobs/terminal-bench-2/regex-log-gapmeter-haiku
```

The run is billable. Keep `-k 1 -n 1` for the integration smoke. Do not add
retries or more tasks until the one trial's raw output and replay evidence have
been inspected.

## 3. Inspect and replay the evidence

Keep the entire Harbor job directory. It must contain or collect all of the
following before the G4 smoke acceptance check can pass:

- job and trial `result.json` files;
- the generated `lock.json`;
- the Gapmeter summary and native `gapmeter/traces/<run-id>.jsonl`;
- the matching content-addressed `gapmeter/blobs/` directory;
- the Linux executable's build manifest;
- the container runtime manifest recording the provisioned Python and Git
  versions; and
- the task workspace Git bundle plus initial/final workspace archives.

For scoring, preserve Harbor's raw reward and apply only this mapping:

```text
passed = rawReward === 1
```

Any other reward is not a pass. Agent exit status, a confident final message,
or the presence of output files cannot override Harbor's verifier reward.

Inspect either a job or trial result without rewriting it:

```sh
python3 -m evals.harbor.inspect_result \
  /path/to/harbor/job-or-trial/result.json
```

For the normal harness-tuning loop, use the compact failure brief instead. It
accepts the directory passed to Harbor's `--jobs-dir`, the generated job or
trial directory, or a `result.json` path:

```sh
npx --yes bun run --silent analyze:harbor \
  ./jobs/terminal-bench-2/regex-log-gapmeter-haiku
```

The default output is intentionally one screen: authoritative reward and
exception state, the Gapmeter stop reason and accounting, verifier test counts
and its concise assertion, workspace mutations, orchestration phases,
no-progress streaks, terminal tool errors, and context compression. It reads
the structured CTRF verifier report and trace events; it does not print model
messages, tool arguments, blob bodies, or package-install logs.

Compare a new run with the prior run without manually diffing either trace:

```sh
npx --yes bun run --silent analyze:harbor \
  ./jobs/terminal-bench-2/regex-log-gapmeter-haiku-new \
  --compare ./jobs/terminal-bench-2/regex-log-gapmeter-haiku-old
```

Add `--json` when feeding the report to another script. A failed verifier is
reported as data and does not make the inspection command fail. Reserve full
trace or verifier-output inspection for cases where the brief reports an
integrity warning, an infrastructure exception, or an unexplained regression.

After extracting the Gapmeter data directory so `traces/` and `blobs/` are
siblings, replay the retained trace into a fresh local directory:

```sh
npx --yes bun src/cli.ts replay \
  /path/to/extracted-gapmeter-data/traces/RUN_ID.jsonl \
  --data-dir /tmp/gapmeter-regex-log-replay \
  --json
```

Acceptance requires semantic equality and zero live provider and real tool
calls. Replay does not load `.env`; if you also exported the key separately,
unset it before replay to make the provider-free boundary obvious.

Only after this smoke passes should the project freeze a representative task
list and build a baseline-versus-policy matrix. Negative results remain part of
the evidence and must not be removed from the retained job.

## Diagnostic zero and the generic harness response

The first run after container-runtime provisioning produced a useful negative
result: Harbor reported one trial, zero exceptions, and raw reward `0`. Python
and Git were available in the task container, and the model successfully ran
multiple Python experiments, so this was no longer an adapter or dependency
failure. The agent left the final workspace empty and never created the required
`regex.txt`. Post-response accounting reached `$0.151723` against the `$0.15`
cap, Gapmeter stopped before executing the next proposed tool call, and the
verifier assigned zero because `/app/regex.txt` did not exist.

That run exposed a general failure mode: an agent can spend its bounded run on
scratch-only investigation without producing a persistent deliverable. The
first workspace-progress policy fixed that failure, but the next paid trial
showed a second generic problem: after creating a draft, the agent could keep
making successful no-change probes, exhaust the turn reserve, and use its final
response to request another tool instead of finishing. Orchestration v2 handles
both failures without containing the `regex-log` answer, its expected filename,
or benchmark-specific verifier knowledge:

- Gapmeter takes a baseline Git checkpoint and records each checkpoint's Git
  tree fingerprint. A successful tool call counts as progress only when the
  workspace tree actually changes; tool success and model prose are not treated
  as proof of a deliverable.
- The default system prompt requires the agent to derive an acceptance checklist
  from every explicit task requirement and validate each item against the final
  workspace. It calls for relevant positive, negative, and boundary cases and
  both relative orders whenever the task does not constrain order.
- After two consecutive no-progress turns or 25% of the USD budget, the default
  orchestration policy enters `draft_required`. If the tree still matches the
  baseline, it offers a direct-write tool and requires the model to create the
  smallest viable requested deliverable. A forced draft takes precedence over a
  response-only reserve when no persistent artifact exists.
- Once the tree changes, `git_tree_validation_finalization_v2` treats the latest
  mutation as the validation boundary. The default
  `validationTurnsAfterMutation: 1` permits one bounded validation request or
  inspection. The following finalization request may apply only a known critical
  correction, not open another exploratory branch; a correction is a new
  mutation and therefore resets the one-request validation allowance.
- After bounded validation and correction/finalization are consumed, or on the
  literal last turn when an artifact exists, the policy enters `final_response`.
  It offers an empty tool list, sets tool choice to `none`, caps the response at
  `finalResponseMaxTokens: 512`, and asks only for a concise completion summary.
  Text returned early during `validate` or `finalize` is deferred to this
  separate response-only request. A provider tool call—or a tool-call stop
  signal with no parsed call—at this boundary is a controlled abort, not an
  executable tool request or a successful completion.
- A text-only completion is rejected while the Git tree still matches the
  baseline. The model receives explicit corrective feedback; three unsuccessful
  finalization interventions cause a controlled halt instead of unbounded
  scratch work.
- Context assembly treats every assistant tool-call message and its matching
  tool-result message as one atomic exchange. It never retains one half without
  the other. Older failed branches can be replaced by deterministic hashed
  summaries while the original instruction, system prompt, and recent exchanges
  remain available; the workspace is identified as the source of truth.
- Quoted here-document bodies are treated as literal input data by the
  containment lexer, preventing Python strings such as `\\ttest` from being
  misclassified as foreign absolute paths. Surrounding shell commands and
  unquoted here-documents remain subject to containment checks.

The resolved context and orchestration strategies, thresholds, and limits are
stored in `run.start.resolvedConfig`. Git tree fingerprints, per-turn progress,
context evictions, compactions, and per-request orchestration decisions are also
trace events. V2 requests additionally record the phase, tool mode, remaining
validation allowance, and whether the final response is reserved.

Offline replay always reloads the recorded strategy; it does not substitute the
current default. A trace recorded with `git_tree_finalization_v1` runs through
the exact legacy policy branch and omits v2-only decision fields, preserving
semantic event equality. A v2 trace replays the validation and response-reserve
decisions above. Replaying a v1 trace proves that historical run is reproducible;
it does not retrofit or measure v2 behavior. Measuring v2 requires a fresh
Harbor trial, while replay itself still makes no provider or real tool calls.

These safeguards have automated local coverage, but no paid Harbor trial has
been run with orchestration v2 yet. Therefore the latest diagnostic raw reward
remains `0`, and G4 must not be described as passing until a fresh v2 trial and
its offline replay are inspected.
