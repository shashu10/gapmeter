# Terminal-Bench 2 command cookbook

This is the copy-paste runbook for Gapmeter's pinned, one-task Terminal-Bench 2
integration test. Run every command from the Gapmeter repository root—the
directory containing `package.json`.

The generic runner composes five independent checked-in inputs plus an optional
local dependency-cache mode:

| Input | Selects | Default source |
|---|---|---|
| Benchmark | Dataset digest, task, attempts, concurrency, retries, and container | [`harbor-regex-log.json`](harbor-regex-log.json) |
| Engine | Provider, exact model, API-key variable, pricing, and model limits | `profiles/<engine>.toml` |
| Budget preset | Turn, output-token, and USD limits | `evals/harbor/presets/<preset>.json` |
| Execution profile | Gapmeter agent network-command capability and canonical status | `evals/harbor/execution-profiles/<profile>.json` |
| Prompt fragments | Optional benchmark-specific system guidance | `evals/harbor/prompts/<name>.md` |

In short:

```text
benchmark × engine × budget × execution × prompts × cache mode → resolved config + provenance → one trial → fast analysis
```

The benchmark file is deliberately model-free: its `agents` list is empty.
Choose a model with `--engine`, a resource envelope with `--preset`, and an
agent capability boundary with `--execution-profile`; do not create a copied
Harbor config for each combination.

For this pinned Terminal-Bench configuration, the runner adds
[`terminal-bench.md`](../harbor/prompts/terminal-bench.md) by default. This is
an eval-only system-prompt fragment: it keeps scratch work in `/app`, skips Git
and irrelevant environment probes, prioritizes the named deliverable, limits
testing to one focused inline check or at most one reusable test file, omits
unrequested production scaffolding, and requires a completed rather than
future-tense final response. It is not part of Gapmeter's default production
prompt.

For the full evidence, security, and interpretation rules, see the
[benchmarking guide](../../docs/benchmarking.md). To hand the iterative
run-analyze-fix-promote loop to a fresh coding-agent task, use the
[fresh-agent harness assignment](AGENT-HARNESS-LOOP.md).

## 1. One-time setup

Docker Desktop must be running. Install the repository dependencies and the
pinned Harbor release:

```sh
docker info
npx --yes bun install --frozen-lockfile
uv tool install --python 3.13 "harbor==0.20.0"
harbor --version
```

`harbor --version` should report `0.20.0`.

Create the ignored provider-secret file:

```sh
cp .env.example .env
chmod 600 .env
git check-ignore .env
```

Open `.env` in your editor and replace the placeholder for every provider you
intend to run. You only need the key used by the selected engine. For example:

```dotenv
ANTHROPIC_API_KEY=your-real-key
XAI_API_KEY=your-real-key
MOONSHOT_API_KEY=your-real-key
```

The checked-in example also has safe placeholders for `ZAI_API_KEY` and
`DEEPSEEK_API_KEY`. You only need to fill the provider key selected by
`--engine`. Never put a real key in an engine profile, benchmark, preset, task
prompt, trace, resolved config, or commit.

## 2. Build and verify Gapmeter

Run this after changing the harness and before a billable trial:

```sh
npx --yes bun run check
npx --yes bun run test:harbor
npx --yes bun run build:linux
npx --yes bun run verify:linux
npx --yes bun run validate:harbor
```

`build:linux` creates x86-64 and ARM64 Linux executables. Harbor selects the
artifact matching the task container, including ARM64 containers on Apple
Silicon. `validate:harbor` resolves a Haiku smoke configuration and asks Harbor
to print-validate it; it does not start a trial or call a provider.

## 3. See the available engines, budgets, and execution profiles

```sh
npx --yes bun run eval:harbor -- \
  --list-engines --list-presets --list-execution-profiles --list-prompts
```

The two built-in presets are:

| Preset | Turns | Output tokens per response | USD stop threshold |
|---|---:|---:|---:|
| `smoke` | 16 | 4,096 | $0.15 |
| `success` | 128 | Engine profile default | $1,000 |

The default `contained` execution profile denies network-oriented commands
through Gapmeter policy; it does not provide Docker egress isolation. The
explicit `networked` profile enables those commands and marks the run
noncanonical.

`success` is intentionally permissive and potentially expensive. The USD value
is a stop threshold checked after each provider response, not a prepaid budget
or an exact hard cap; one response can cross it. Start with `smoke` when testing
plumbing. Use `success` only when capability is more important than cost and you
have explicitly accepted that exposure.

Preview the fully resolved configuration without running a task:

```sh
npx --yes bun run eval:harbor -- \
  --engine claude-haiku \
  --preset smoke \
  --execution-profile contained \
  --print-config
```

`--print-config` is non-billable. It validates the composed configuration but
does not require the selected provider key to be real. The resolved agent
configuration records each prompt fragment's name, exact content, and SHA-256
digest so a run remains reproducible.

## 4. Prove the pinned task with the oracle

The oracle does not use a provider key. Run it once after changing the dataset
digest or task, or when checking a new Harbor installation:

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

Analyze the oracle result:

```sh
npx --yes bun run --silent analyze:harbor \
  ./jobs/terminal-bench-2/regex-log-oracle
```

Stop if the oracle does not report raw reward `1`.

## 5. Run and analyze one Gapmeter trial

For a success-first Sonnet baseline:

```sh
npx --yes bun run eval:harbor -- \
  --engine claude-sonnet \
  --preset success \
  --execution-profile contained \
  --analyze
```

This is the billable step. The runner prints the benchmark, exact provider and
model, limits, selected key variable, fresh jobs directory, resolved config
path, and Harbor command before launch. It automatically chooses a timestamped
jobs directory and runs the local fast analyzer after Harbor exits.

To run the same pinned benchmark and limits with Kimi K3, change only the
engine:

```sh
npx --yes bun run eval:harbor -- \
  --engine kimi-k3 \
  --preset success \
  --execution-profile contained \
  --analyze
```

The second command reads `MOONSHOT_API_KEY`; it does not use the Anthropic key.
The benchmark task and preset remain identical, making this a clean engine
comparison.

For a cheap Haiku plumbing run instead:

```sh
npx --yes bun run eval:harbor -- \
  --engine claude-haiku \
  --preset smoke \
  --execution-profile contained \
  --analyze
```

Every live invocation writes ignored `resolved-harbor-config.json` and
`resolved-run-provenance.json` artifacts inside its jobs directory. Together
they record exactly what ran, the network-policy boundary, cache mode, and
execution-environment status. They contain only the API-key environment
placeholder and must never contain the secret value. Do not reuse a non-empty
jobs directory.

The default command above uses the `terminal-bench` prompt fragment. To run the
same task with only Gapmeter's general production guidance, remove all eval
fragments without editing any tracked file:

```sh
npx --yes bun run eval:harbor -- \
  --engine claude-sonnet \
  --preset success \
  --execution-profile contained \
  --no-prompt-fragments \
  --analyze
```

To compose one or more named fragments explicitly, repeat
`--prompt-fragment`. Explicit names replace the Terminal-Bench default:

```sh
npx --yes bun run eval:harbor -- \
  --engine claude-sonnet \
  --preset success \
  --execution-profile contained \
  --prompt-fragment terminal-bench \
  --analyze
```

Selecting a different `--benchmark` file applies no prompt fragments by
default. Local `gapmeter run` and production integrations also remain
unchanged unless they explicitly pass `--system-prompt-fragment <path>`.

## 6. Override one dimension without editing tracked files

The preset should normally remain intact. For a deliberate experiment, the
runner accepts:

```sh
npx --yes bun run eval:harbor -- \
  --engine claude-sonnet \
  --preset success \
  --execution-profile contained \
  --max-turns 64 \
  --max-tokens profile \
  --max-usd 100 \
  --task terminal-bench/regex-log \
  --jobs-dir ./jobs/terminal-bench-2/my-fresh-run \
  --analyze
```

- `--max-tokens` accepts a positive integer or `profile`.
- `--execution-profile` selects a checked-in capability boundary independently
  from the budget preset.
- `--task` changes the one selected task while retaining the pinned dataset.
- `--jobs-dir` must be new or empty.
- `--env-file` selects an alternative ignored secret file; it defaults to
  `.env`.
- `--benchmark` selects a different static, model-free benchmark file.
- `--prompt-fragment NAME` composes a tracked eval prompt fragment; repeat it
  for an ordered stack.
- `--no-prompt-fragments` removes all benchmark-specific prompt guidance.
- `--print-config` resolves and validates without starting a trial.

For migration only, deprecated `--allow-network` and `--no-allow-network` map
to `--execution-profile networked` and `--execution-profile contained`. The
runner emits a warning, and rejects a legacy flag paired with a conflicting
explicit profile.

Record overrides when comparing results. A benchmark, engine, or preset change
creates a different experiment even if the task name is unchanged.

## 7. Compare two runs

`--analyze` prints the deterministic one-screen brief for the new run. To
compare it with an earlier run, use their jobs directories:

```sh
npx --yes bun run --silent analyze:harbor \
  ./jobs/terminal-bench-2/NEW-RUN \
  --compare ./jobs/terminal-bench-2/PREVIOUS-RUN
```

The brief reports the authoritative Harbor reward and exception, verifier
failure excerpt, Gapmeter termination and cost, workspace changes,
orchestration phases, no-progress streaks, terminal tool errors, and context
compression. New v4 traces also report turns where print-only validation
evidence or an explicitly unfinished completion response was rejected. It is
local and makes no provider calls.

Add `--json` for scripts:

```sh
npx --yes bun run --silent analyze:harbor \
  ./jobs/terminal-bench-2/NEW-RUN \
  --json > /tmp/gapmeter-harbor-brief.json
```

## 8. Inspect, replay, and retain evidence

Terminal-Bench passes only when the raw numeric reward is exactly `1`. Agent
exit status, a confident final response, or the existence of an output file
cannot override the verifier.

Use Harbor's viewer for the full job UI:

```sh
harbor view ./jobs/terminal-bench-2/NEW-RUN
```

Get the retained trace path from the analyzer and replay it without live model
or tool calls:

```sh
GAPMETER_TRACE_PATH="$(
  npx --yes bun run --silent analyze:harbor \
    ./jobs/terminal-bench-2/NEW-RUN \
    --json | jq -r '.brief.trials[0].evidence.trace'
)"
GAPMETER_REPLAY_DIR="/tmp/gapmeter-replay-$(date +%Y%m%d-%H%M%S)"

npx --yes bun src/cli.ts replay \
  "$GAPMETER_TRACE_PATH" \
  --data-dir "$GAPMETER_REPLAY_DIR" \
  --json
```

A valid replay reports `verified: true`, `liveProviderCalls: 0`, and
`liveToolCalls: 0`. Replay does not load `.env` and spends no provider credits.

Keep the whole job directory while evaluating a result. `jobs/`, `.env`,
`dist/`, and generated replay data are intentionally excluded from Git.

## Optional: cheap local factorial smoke

This checks the local agent loop without Docker or Harbor. Load the ignored key
into the shell, then run Haiku directly:

```sh
set -a
source .env
set +a

npx --yes bun src/cli.ts run \
  --engine claude-haiku \
  --workspace ../factorial-smoke \
  --init \
  --max-turns 6 \
  --max-tokens 1024 \
  --max-usd 0.05 \
  "Create factorial.py with a recursive factorial(n) and no dependencies. It must handle 0 and 1, assert that factorial(0) == 1, factorial(1) == 1, and factorial(5) == 120, then print exactly: Factorial of 5 is: 120. Run python3 factorial.py and only finish after it succeeds."

unset ANTHROPIC_API_KEY
```

Run the generated program yourself:

```sh
python3 ../factorial-smoke/factorial.py
```

Expected output:

```text
Factorial of 5 is: 120
```
