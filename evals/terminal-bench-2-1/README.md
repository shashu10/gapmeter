# Terminal-Bench 2.1

Gapmeter's default Harbor benchmark is one immutable Terminal-Bench 2.1 task:

- dataset: `terminal-bench/terminal-bench-2-1`
- dataset digest: `sha256:7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a`
- task: `terminal-bench/schemelike-metacircular-eval`
- attempts and concurrency: one
- retries: zero

The checked-in benchmark contains no model, run-budget, or agent-network
settings. Select those independently at run time:

```sh
npx --yes bun run eval:harbor -- \
  --engine claude-sonnet \
  --preset success-responsive \
  --execution-profile contained \
  --analyze
```

`--analyze` prints the compact Harbor brief after the run. For current traces, its
`deliverables` line distinguishes the explicitly requested output path from
auxiliary files and records whether fail-loud validation succeeded after the
latest requested-output change. Its recovery line identifies rejected
non-assertive validation or incomplete completion text. Re-analyze an existing
job without another model call:

```sh
npx --yes bun run --silent analyze:harbor ./jobs/terminal-bench-2-1/RUN
```

The default `terminal-bench` prompt fragment is composed into this run. Remove
it without changing the benchmark with `--no-prompt-fragments`.

`success-responsive` preserves the high 128-turn and $1,000 run ceilings while
limiting each model response to 16,384 output tokens. Change only `--engine` to
compare another configured model under the same task and run envelope.

`contained` is a checked-in execution profile that denies network-oriented
commands through Gapmeter policy. It is not Docker egress isolation. Select
`networked` explicitly for tasks that need downloads; that profile is marked
noncanonical.

Deprecated eval-runner flags remain compatible during migration:
`--allow-network` maps to `--execution-profile networked`, while
`--no-allow-network` maps to `contained`. The runner warns on either alias and
rejects a conflicting explicit profile.

## Run with Grok 4.5

Create an API key in the xAI console, add it only to the ignored `.env` file,
and keep the static task and run envelope unchanged:

```dotenv
XAI_API_KEY=your-real-key
```

```sh
npx --yes bun run eval:harbor -- \
  --engine grok-4.5 \
  --preset success-responsive \
  --execution-profile contained \
  --analyze
```

The `grok-4.5` profile uses xAI's Chat Completions compatibility endpoint,
high reasoning effort, and paid list prices of $2/M input, $0.30/M cached
input, and $6/M output. Gapmeter counts xAI's separately reported reasoning
tokens as billable output. Although Grok supports a 500k context window, this
profile deliberately caps assembled context below 200k: xAI doubles all token
rates at that threshold, and Gapmeter's current profile pricing is flat.

Verify composition without contacting xAI:

```sh
npx --yes bun run eval:harbor -- \
  --engine grok-4.5 \
  --preset success-responsive \
  --execution-profile contained \
  --print-config
```

Use a different task from the same pinned 2.1 dataset without editing tracked
configuration:

```sh
npx --yes bun run eval:harbor -- \
  --engine claude-haiku \
  --preset success \
  --execution-profile contained \
  --task terminal-bench/regex-log \
  --analyze
```

Tasks that download large Python wheels during verification can opt into a
persistent host cache without changing the static task or engine profile:

```sh
npx --yes bun run eval:harbor -- \
  --engine grok-4.5 \
  --preset success-responsive \
  --execution-profile networked \
  --task terminal-bench/torch-tensor-parallelism \
  --cache-dependencies \
  --analyze
```

The default host directory is
`~/.cache/harbor/gapmeter-uv-shared-local`. The resolved config records bind
mounts for uv packages and uv-managed Python installations; the latter uses the
sibling `~/.cache/harbor/gapmeter-uv-shared-local-python`. Both are outside Git.
They are writable by benchmark code, so run provenance labels them
`shared-writable-local-noncanonical`. Keep secrets out of them, never treat a
cached result as canonical, and delete both when a clean cache is required.

Every live run writes both `resolved-harbor-config.json` and
`resolved-run-provenance.json`. The latter records the execution profile,
Gapmeter network-policy boundary, shared-cache mode, and whether the selected
execution/cache environment is canonical.

The prior Terminal-Bench 2.0 configuration and results remain under
`evals/terminal-bench-2` and `jobs/terminal-bench-2` for historical comparisons.
