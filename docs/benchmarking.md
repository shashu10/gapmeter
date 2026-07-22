# Terminal-Bench 2.1 integration and comparison guide

This guide exercises Gapmeter through Harbor on a pinned Terminal-Bench 2.1 task.
It covers dataset resolution, container startup, agent installation, live model
execution, Harbor verification, artifact retention, fast analysis, and offline
replay.

One attempt on one deliberately selected task is integration evidence. It is
not a benchmark result, leaderboard submission, pass-rate estimate, or broad
model-quality claim. Negative results remain evidence and must not be deleted
because they are inconvenient.

## Composition model

Gapmeter does not maintain one Harbor job JSON for every model, budget, and
execution combination. The generic runner composes five versioned inputs and
one optional local-state mode:

| Dimension | Owns | Current default |
|---|---|---|
| Benchmark | Dataset and digest, task, attempts, concurrency, retries, container | [`harbor-schemelike-metacircular-eval.json`](../evals/terminal-bench-2-1/harbor-schemelike-metacircular-eval.json) |
| Engine | Vendor provenance, API adapter, exact model, endpoint, API-key variable, context/output defaults, pricing | `profiles/<engine>.toml` |
| Budget preset | Turn, output-token, and USD envelope | `evals/harbor/presets/<preset>.json` |
| Execution profile | Gapmeter agent network-command capability and canonical status | `evals/harbor/execution-profiles/<profile>.json` |
| Prompt fragments | Optional benchmark-specific system guidance | `evals/harbor/prompts/<name>.md` |
| Dependency cache | Disabled, or writable host-shared local state | `--cache-dependencies [HOST_DIR]` |

```text
benchmark × engine × budget × execution × prompts × cache mode → resolved config + provenance → Harbor job
```

The static benchmark has an empty `agents` list. At run time, the selected
engine profile supplies exactly one Gapmeter agent and its provider-key
placeholder. The budget preset supplies the operational limits. The execution
profile independently selects whether Gapmeter permits network-oriented
commands. This separation makes engine comparisons auditable: changing
`--engine claude-sonnet` to `--engine kimi-k3` does not silently change the
dataset, task, attempts, resource envelope, or execution capability.

The default `contained` execution profile sets Gapmeter's `allow_network` agent
policy to false. This is command-policy enforcement, not Docker egress
isolation; the run provenance states that boundary explicitly. The `networked`
profile enables those commands for dependency-heavy local capability work and
marks the run noncanonical.

The default Terminal-Bench runner also composes the `terminal-bench` prompt
fragment. The fragment is staged as data and appended to Gapmeter's base system
prompt; it never mutates the task instruction or the production default. Use
`--no-prompt-fragments` for a clean production-prompt control, or repeat
`--prompt-fragment NAME` to select an ordered stack explicitly. A different
`--benchmark` gets no fragment by default.

The default benchmark pins:

- Harbor `0.20.0`;
- dataset `terminal-bench/terminal-bench-2-1`;
- digest
  `sha256:7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a`;
- task `terminal-bench/schemelike-metacircular-eval`;
- one attempt, one concurrent trial, and no retries; and
- a Docker environment deleted after artifact synchronization.

Do not silently move the benchmark to another Harbor release, dataset digest,
or task. A change to any of those is a different experiment and should be
reviewed as such.

## Prerequisites and build

You need Docker, `uv`, Python 3.12 or newer, and Bun. Install Harbor with the
pinned interpreter and version:

```sh
docker info
uv --version
python3 --version
npx --yes bun install --frozen-lockfile
uv tool install --python 3.13 "harbor==0.20.0"
harbor --version
```

`harbor --version` must report `0.20.0`. Start Docker Desktop first if
`docker info` cannot reach the daemon.

Build and verify the installed-agent executable before a custom-agent run:

```sh
npx --yes bun run check
npx --yes bun run test:harbor
npx --yes bun run build:linux
npx --yes bun run verify:linux
npx --yes bun run validate:harbor
```

The build emits verified x86-64 and ARM64 Linux artifacts. The Harbor adapter
reads the task container architecture and uploads the matching executable. This
supports both x86-64 workers and Apple Silicon's default ARM64 containers; it is
unrelated to whether a local model uses CPU, Metal, or MLX.

`validate:harbor` composes the static benchmark with `claude-haiku` and the
`smoke` preset, then uses `--print-config`. It does not start Docker, execute a
benchmark task, or contact a model provider.

A build manifest records the source commit, tree, and dirty state. Dirty builds
are useful during local iteration but must not be presented as published,
reproducible benchmark rows.

## Provider secrets

The oracle does not need a model-provider key. A Gapmeter trial does. Create an
ignored local file:

```sh
cp .env.example .env
chmod 600 .env
git check-ignore .env
```

The example contains placeholders for:

- `ANTHROPIC_API_KEY` for `claude-haiku` and `claude-sonnet`;
- `XAI_API_KEY` for `grok-4.5`;
- `MOONSHOT_API_KEY` for `kimi-k2.7` and `kimi-k3`;
- `ZAI_API_KEY` for `glm-5.2`; and
- `DEEPSEEK_API_KEY` for `deepseek`.

Replace only the keys you intend to use. The runner reads the selected profile
and exposes only its named key to the Harbor agent. Never place a real key in a
profile, benchmark, preset, task prompt, command argument, resolved config,
trace, archive, Git bundle, or commit.

The generated config contains a literal `${VARIABLE_NAME}` placeholder, not the
secret. `--env-file .env` lets Harbor resolve that placeholder at runtime. The
runner defaults to `.env`; use `--env-file <path>` only for another ignored,
permission-restricted secret file.

## Catalog and non-billable preflight

List the selectable engines, budget envelopes, execution profiles, and prompt
fragments:

```sh
npx --yes bun run eval:harbor -- \
  --list-engines --list-presets --list-execution-profiles --list-prompts
```

The built-in presets currently resolve as follows:

| Preset | Max turns | Max output tokens | USD stop threshold |
|---|---:|---:|---:|
| `smoke` | 16 | 4,096 | $0.15 |
| `success` | 128 | Selected profile default | $1,000 |
| `success-responsive` | 128 | 16,384 | $1,000 |

| Execution profile | Gapmeter agent network | Canonical |
|---|---|---|
| `contained` | Command-policy deny | Yes, when shared cache is disabled |
| `networked` | Enabled | No |

Preview the exact Harbor configuration before spending money:

```sh
npx --yes bun run eval:harbor -- \
  --engine claude-haiku \
  --preset smoke \
  --execution-profile contained \
  --print-config
```

`--print-config` validates composition and Harbor's schema, then exits. It does
not create a job or make a provider call. Inspect these fields before a live
run:

- dataset name, digest, and exactly one task;
- one attempt, one concurrent trial, and zero retries;
- exact provider/model and engine profile ID;
- maximum turns, per-response output tokens, and USD stop threshold;
- execution profile and agent network policy;
- ordered prompt-fragment names, contents, and SHA-256 digests; and
- the API-key environment variable name, never its value.

## Prove the task with Harbor's oracle

Use a dedicated jobs directory so oracle evidence cannot be confused with a
billable Gapmeter run:

```sh
harbor run \
  -d terminal-bench/terminal-bench-2-1@sha256:7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a \
  -a oracle \
  --include-task-name terminal-bench/schemelike-metacircular-eval \
  -k 1 \
  -n 1 \
  --max-retries 0 \
  --jobs-dir ./jobs/terminal-bench-2-1/schemelike-metacircular-eval-oracle
```

Analyze the result locally:

```sh
npx --yes bun run --silent analyze:harbor \
  ./jobs/terminal-bench-2-1/schemelike-metacircular-eval-oracle
```

Stop if the oracle's raw reward is not numeric `1`. A failing oracle means the
dataset, container, or verifier path is not ready for an agent comparison.

## Run one reproducible Gapmeter trial

When establishing a working baseline matters more than minimizing cost, run
Sonnet with the high-cap, bounded-response `success-responsive` envelope and
analyze it immediately:

```sh
npx --yes bun run eval:harbor -- \
  --engine claude-sonnet \
  --preset success-responsive \
  --execution-profile contained \
  --analyze
```

The runner prints all resolved identities and limits before Harbor starts. It
creates a fresh timestamped jobs directory, writes
`resolved-harbor-config.json` and `resolved-run-provenance.json` inside it,
launches Harbor with the selected secret placeholder, and invokes the local
fast analyzer after Harbor exits. The job name includes the execution profile
and a `local-cache` suffix when shared cache state is enabled.

The live run is billable. `--analyze` itself is offline and non-billable; it
does not turn the preceding model run into a dry run.

For tasks whose verifier installs large Python packages with `uv`, preserve the
download cache across otherwise isolated Docker trials:

```sh
npx --yes bun run eval:harbor -- \
  --engine grok-4.5 \
  --preset success-responsive \
  --execution-profile networked \
  --task terminal-bench/torch-tensor-parallelism \
  --cache-dependencies \
  --analyze
```

The first run populates `~/.cache/harbor/gapmeter-uv-shared-local`; compatible
later runs reuse its packages at `/root/.cache/uv` and its managed Python
installations at `/root/.local/share/uv/python`. Pass a directory after
`--cache-dependencies` to use another host location; the Python installations
use its `-python` sibling. Keeping the two stores separate prevents
`uv cache clean` from deleting the managed interpreter. The architecture-neutral
name avoids incorrectly claiming the Docker worker is AMD64; uv may retain
platform-specific artifacts inside the store.

This cache avoids repeated downloads but does not expose globally installed
macOS packages to Linux and does not preserve the trial container. The absolute
mounts are recorded in the resolved Harbor config. Provenance labels the mode
`shared-writable-local-noncanonical`, sets `writable` true and `canonical`
false, and records both host sources and container targets. Treat it as
untrusted benchmark data: never publish a cached run as canonical, do not store
secrets there, and delete both directories to force a clean download after
running tasks you do not trust.

Run the exact same benchmark and preset against Kimi K3 by changing one flag:

```sh
npx --yes bun run eval:harbor -- \
  --engine kimi-k3 \
  --preset success \
  --execution-profile contained \
  --analyze
```

Use a smaller envelope for plumbing checks:

```sh
npx --yes bun run eval:harbor -- \
  --engine claude-haiku \
  --preset smoke \
  --execution-profile contained \
  --analyze
```

The `success` preset is deliberately extreme: it selects each engine profile's
configured default output limit, allows 128 turns, and stops after observed
cost crosses $1,000. This is a safety fuse, not expected spend or a strict
prepaid cap. Gapmeter receives usage only after a provider response, so one
response can cross the threshold before the run stops. Provider rate limits,
account limits, and available credit can still stop a run earlier.

`success-responsive` retains the same turn and spend ceilings but caps each
individual model response at 16,384 output tokens. Prefer it for interactive
benchmark work: it still allows large implementations while returning control
to the harness more regularly. The ceiling applies per response, not to the
whole run.

Do not increase attempts, concurrency, or retries merely because a stochastic
trial failed. First classify the result and form a specific, benchmark-neutral
harness hypothesis.

## Controlled overrides

Presets make comparisons legible, so prefer them unchanged. For a deliberate
experiment, override individual values at the command line rather than editing
a tracked benchmark:

```sh
npx --yes bun run eval:harbor -- \
  --engine claude-sonnet \
  --preset success \
  --execution-profile contained \
  --max-turns 64 \
  --max-tokens profile \
  --max-usd 100 \
  --task terminal-bench/regex-log \
  --jobs-dir ./jobs/terminal-bench-2-1/my-fresh-run \
  --analyze
```

- `--max-turns` accepts a positive integer.
- `--max-tokens` accepts a positive integer or `profile`.
- `--max-usd` accepts a finite non-negative number.
- `--execution-profile` selects a checked-in capability profile independently
  of the budget preset.
- `--task` changes the sole task while keeping the benchmark's pinned dataset.
- `--jobs-dir` must identify a new or empty directory.
- `--benchmark` selects another static, model-free Harbor benchmark.
- `--cache-dependencies [HOST_DIR]` enables writable, host-shared,
  local/noncanonical `uv` state.
- `--print-config` resolves and validates without running.

Older scripts may temporarily keep `--allow-network` or
`--no-allow-network`. The runner warns and maps them to
`--execution-profile networked` or `--execution-profile contained`,
respectively. Migrate to the profile flag; a legacy flag combined with a
conflicting explicit execution profile is rejected.

The runner refuses a non-empty jobs directory, preventing accidental mixing of
trials. Its generated `resolved-harbor-config.json` and
`resolved-run-provenance.json` are inside ignored `jobs/` and record the actual
composition, network enforcement boundary, cache mode, and aggregate execution
environment status. Preserve them with the job evidence; do not promote either
as a new source-of-truth benchmark definition.

For fair comparisons, change one dimension at a time. If an override differs,
name and report it; two runs using a preset name but different overrides do not
share the same resource envelope.

## Scoring and fast analysis

Preserve Harbor's raw reward and apply only this pass mapping:

```text
passed = rawReward === 1
```

Any other reward is not a pass. Agent exit status, a confident completion
message, or the existence of a deliverable cannot override Harbor's verifier.

`--analyze` runs the compact failure brief automatically. It can also be run
later against the parent jobs directory, generated job directory, trial
directory, or a `result.json` path:

```sh
npx --yes bun run --silent analyze:harbor \
  ./jobs/terminal-bench-2-1/NEW-RUN
```

The one-screen output includes authoritative reward and exception state,
Gapmeter stop reason and accounting, verifier test counts and concise failure,
workspace mutations, orchestration phases, no-progress streaks, terminal tool
errors, and context compression. It does not make provider calls or dump model
messages, tool arguments, blob bodies, or installation logs.

Compare two runs without manually diffing traces:

```sh
npx --yes bun run --silent analyze:harbor \
  ./jobs/terminal-bench-2-1/NEW-RUN \
  --compare ./jobs/terminal-bench-2-1/PREVIOUS-RUN
```

Add `--json` for a machine-readable report. A verifier failure is reported as
data and does not make the analyzer itself fail. Inspect full traces or verifier
output only when the brief reports an integrity warning, infrastructure
exception, or unexplained regression.

## Required retained evidence

Keep the whole Harbor job directory. It must contain or collect:

- job and trial `result.json` files;
- Harbor's generated `lock.json`;
- the runner's `resolved-harbor-config.json`;
- the runner's `resolved-run-provenance.json`;
- Gapmeter summary and native `gapmeter/traces/<run-id>.jsonl`;
- the matching content-addressed `gapmeter/blobs/` directory;
- Linux build manifest and task-container runtime manifest; and
- task workspace Git bundle plus initial and final workspace archives.

Harbor's viewer exposes the complete job UI:

```sh
harbor view ./jobs/terminal-bench-2-1/NEW-RUN
```

`jobs/`, `.env`, `dist/`, and local replay data are ignored because they may
contain prompts, source, tool output, and billed-run metadata. Ignored does not
mean disposable: retain evidence locally until the experiment has been
classified and any intended publication artifact has been explicitly scrubbed.

## Deterministic replay

Extract the trace path from the analyzer, then replay into a fresh directory:

```sh
GAPMETER_TRACE_PATH="$(
  npx --yes bun run --silent analyze:harbor \
    ./jobs/terminal-bench-2-1/NEW-RUN \
    --json | jq -r '.brief.trials[0].evidence.trace'
)"
GAPMETER_REPLAY_DIR="/tmp/gapmeter-replay-$(date +%Y%m%d-%H%M%S)"

npx --yes bun src/cli.ts replay \
  "$GAPMETER_TRACE_PATH" \
  --data-dir "$GAPMETER_REPLAY_DIR" \
  --json
```

Acceptance requires `verified: true`, `liveProviderCalls: 0`, and
`liveToolCalls: 0`. Replay does not load `.env` and spends no provider credits.
It re-executes the orchestration strategy recorded in the trace rather than
silently substituting the current default.

## Result classification

Classify a failed trial before changing code:

- **Infrastructure or adapter failure:** Harbor exception, installation
  failure, missing runtime, authentication failure, provider transport error,
  corrupt or missing artifacts, or replay mismatch.
- **Harness-control failure:** missing workspace mutation, malformed or
  truncated tool call, unbounded no-progress behavior, unsafe tool rejection,
  context loss, or completion/finalization failure.
- **Task/model capability failure:** healthy integration and control flow, but
  the verifier rejects a semantically wrong deliverable.
- **Pass:** raw reward `1`, no exception, complete evidence, and verified
  offline replay.

For a harness failure, state one evidence-backed, benchmark-neutral hypothesis,
add a deterministic regression test, make the smallest generic change, run all
non-billable checks, and only then launch another single trial. Do not encode a
benchmark answer or verifier fixture in the harness. Promote to harder tasks or
larger task lists only after the current rung passes with reproducible evidence.
