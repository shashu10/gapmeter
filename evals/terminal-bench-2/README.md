# Terminal-Bench 2 command cookbook

This is the copy-paste runbook for Gapmeter's pinned one-task
Terminal-Bench 2 smoke test. Run every command from the Gapmeter repository
root—the directory containing `package.json`.

To hand the full run-analyze-fix-promote loop to a fresh coding-agent chat, use
the [fresh-agent harness assignment](AGENT-HARNESS-LOOP.md). It includes the
spending boundary, benchmark-integrity rules, progression ladder, and bounded
rolling checkpoint needed to resume without the previous chat context.

The smoke uses:

- Harbor `0.20.0`;
- `terminal-bench/terminal-bench-2` at the digest pinned in
  [`harbor-haiku-smoke.json`](harbor-haiku-smoke.json);
- task `terminal-bench/regex-log`;
- Anthropic Haiku with 16 turns and a `$0.15` Gapmeter cost cap; and
- one attempt, one concurrent trial, and no retries.

For the rationale, evidence requirements, and security boundaries, read the
full [benchmarking guide](../../docs/benchmarking.md).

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

Create the local provider-secret file:

```sh
cp .env.example .env
chmod 600 .env
git check-ignore .env
```

Open `.env` in your editor and replace the placeholder:

```dotenv
ANTHROPIC_API_KEY=your-real-key
```

`.env` is ignored by Git. Do not add the key to a model profile, benchmark
configuration, task prompt, trace, or commit.

## 2. Build and verify Gapmeter

Run this after changing the harness and before starting a billed Harbor trial:

```sh
npx --yes bun run check
npx --yes bun run test:harbor
npx --yes bun run build:linux
npx --yes bun run verify:linux
npx --yes bun run validate:harbor
```

`build:linux` creates both x86-64 and ARM64 Linux executables. Harbor selects
the executable matching the task container, including ARM64 containers on
Apple Silicon.

## 3. Prove the task with the oracle

The oracle does not use the Anthropic key. Run it once when changing the pinned
dataset or task, or when checking a new Harbor installation:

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

Stop if the oracle does not report reward `1`.

## 4. Run one Gapmeter trial

Use a new directory name for every harness variant so results are never mixed.
This example creates a timestamped directory and keeps its path in the current
shell session:

```sh
GAPMETER_JOB_DIR="./jobs/terminal-bench-2/regex-log-gapmeter-haiku-$(date +%Y%m%d-%H%M%S)"

PYTHONPATH="$(pwd -P)" harbor run \
  -c evals/terminal-bench-2/harbor-haiku-smoke.json \
  --env-file .env \
  -k 1 \
  -n 1 \
  --max-retries 0 \
  --jobs-dir "$GAPMETER_JOB_DIR"
```

This is the billable step. The committed configuration supplies the model,
task, turn limit, token limit, and cost cap. `PYTHONPATH` lets Harbor import the
adapter from this checkout; it is unrelated to the provider key.

### Success-first Sonnet run

When establishing a working baseline matters more than minimizing cost, use
the pinned Sonnet configuration. It still runs exactly one task once with no
retry, but allows 128 turns, Anthropic's 128,000-token maximum output in every
phase, the provider's `max` effort setting, and a $1,000 run-cost stop threshold.
The threshold is a safety fuse, not expected spend, and is checked after each
provider response. Anthropic defines token/context limits, but not
Gapmeter turn or dollar maxima; 128 turns and $1,000 are deliberately high,
finite safety fuses for this single-trial preset. The profile exposes Sonnet's
1,000,000-token context window; Gapmeter reserves 128,000 tokens for output and
additional headroom for the system prompt and tool schemas.

```sh
GAPMETER_JOB_DIR="./jobs/terminal-bench-2/regex-log-gapmeter-sonnet-success-$(date +%Y%m%d-%H%M%S)"

PYTHONPATH="$(pwd -P)" harbor run \
  -c evals/terminal-bench-2/harbor-sonnet-success.json \
  --env-file .env \
  -k 1 \
  -n 1 \
  --max-retries 0 \
  --jobs-dir "$GAPMETER_JOB_DIR"
```

## 5. Fast analysis

Print the one-screen deterministic brief:

```sh
npx --yes bun run --silent analyze:harbor "$GAPMETER_JOB_DIR"
```

The brief reports the authoritative Harbor reward and exception, verifier
failure excerpt, Gapmeter termination and cost, workspace changes,
orchestration phases, no-progress streaks, terminal tool errors, and context
compression. It runs locally, makes no model calls, and does not need the API
key.

If opening a new terminal, set `GAPMETER_JOB_DIR` to the directory used by the
run first:

```sh
GAPMETER_JOB_DIR="./jobs/terminal-bench-2/your-run-directory"
npx --yes bun run --silent analyze:harbor "$GAPMETER_JOB_DIR"
```

## 6. Compare two harness runs

Point the command at the new run and use `--compare` for the earlier baseline:

```sh
npx --yes bun run --silent analyze:harbor \
  ./jobs/terminal-bench-2/regex-log-gapmeter-haiku-new \
  --compare ./jobs/terminal-bench-2/regex-log-gapmeter-haiku-previous
```

The comparison matches trials by their pinned task identity and reports only
changed metrics, including reward, exception, stop reason, turns, cost, tokens,
tool calls, workspace progress, no-progress streaks, and context size.

## 7. Machine-readable analysis

Add `--json` when another script or `jq` will consume the result:

```sh
npx --yes bun run --silent analyze:harbor \
  "$GAPMETER_JOB_DIR" \
  --json > /tmp/gapmeter-harbor-brief.json

jq '.brief.summary, .brief.trials[0].signals' \
  /tmp/gapmeter-harbor-brief.json
```

JSON comparison uses both flags:

```sh
npx --yes bun run --silent analyze:harbor \
  ./jobs/terminal-bench-2/regex-log-gapmeter-haiku-new \
  --compare ./jobs/terminal-bench-2/regex-log-gapmeter-haiku-previous \
  --json > /tmp/gapmeter-harbor-comparison.json
```

## 8. Raw reward inspection

Use the smaller scoring-contract inspector when only the untouched raw reward
and exact pass mapping are needed:

```sh
python3 -m evals.harbor.inspect_result \
  "$GAPMETER_JOB_DIR/gapmeter-tb2-regex-log-haiku-smoke"
```

Terminal-Bench passes only when the raw numeric reward is exactly `1`.

## 9. Deterministic replay

Get the retained trace path from the brief, then replay it into a fresh data
directory:

```sh
GAPMETER_TRACE_PATH="$(
  npx --yes bun run --silent analyze:harbor "$GAPMETER_JOB_DIR" --json |
    jq -r '.brief.trials[0].evidence.trace'
)"
GAPMETER_REPLAY_DIR="/tmp/gapmeter-replay-$(date +%Y%m%d-%H%M%S)"

npx --yes bun src/cli.ts replay \
  "$GAPMETER_TRACE_PATH" \
  --data-dir "$GAPMETER_REPLAY_DIR" \
  --json
```

A valid replay reports `verified: true`, `liveProviderCalls: 0`, and
`liveToolCalls: 0`. Replay does not load `.env` and does not spend provider
credits.

## 10. Open the Harbor results

Use Harbor's viewer for the full job UI:

```sh
harbor view "$GAPMETER_JOB_DIR"
```

Keep the entire job directory. `jobs/`, `.env`, `dist/`, and generated replay
data are intentionally excluded from the Gapmeter Git repository.

## Optional: cheap local factorial smoke

This checks the local agent loop without Docker or Harbor. Unlike Harbor,
Gapmeter's local `run` command reads the key from the shell environment, so
load the ignored `.env` file first:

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
