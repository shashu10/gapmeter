# Gapmeter

Gapmeter is a trace-first agent kernel built to measure how much harness policy
changes model performance. Its primary artifact is a reproducible
`harness configuration × model` matrix—not another consumer coding-agent UI.

The v0.1 kernel is intentionally small: append-only traces, deterministic
replay, compatible Anthropic and OpenAI engines, workspace-jailed tools, and
explicit tool/context/budget policy contracts.

## Status

The first local-kernel vertical slice is working:

- schema-versioned, append-only JSONL traces with content-addressed blobs;
- crash-tail repair, trace-derived completed-turn resume into a new worktree,
  and isolated Git checkpoints;
- semantic replay that runs the orchestration code with recorded model/tool
  outcomes and fails at the first divergence;
- raw-fetch Anthropic Messages and OpenAI Chat Completions adapters;
- TOML-only model profiles with dated pricing provenance;
- five workspace-jailed tools (`bash`, `read_file`, `write_file`, `edit_file`,
  `grep`);
- tested tool-recovery, context, and budget policy modules plus no-op contracts;
- one canonical YAML agent spec compiled into model prompts and instruction
  files;
- a local `run` command that connects a profile, the real tool loop, isolated
  Git checkpoints, cost limits, and replayable traces.

The narrow Harbor integration is working: a generic runner composes a static
Terminal-Bench task, any checked-in engine profile, and a reusable budget
preset; it retains the resolved configuration and replay evidence for each
trial. The headless session server, matrix reports, and published benchmark
rows remain under construction. No benchmark claims are published yet. See the
evidence-gated [roadmap](docs/roadmap.md) for the build order and acceptance
criteria.

## Development

Gapmeter targets Bun and strict TypeScript:

```sh
bun install
bun run check
```

If Bun is not installed globally, the same checks can be run with `npx bun`.

Useful commands:

```sh
npx bun src/cli.ts doctor
npx bun src/cli.ts run --workspace ../snake-game --init \
  "Build a playable Snake game using HTML, CSS, and JavaScript."
npx bun run build:linux
npx bun run eval:harbor -- --list-engines --list-presets
npx bun run --silent analyze:harbor path/to/harbor/jobs-directory
npx bun src/cli.ts trace path/to/run.jsonl
npx bun src/cli.ts replay path/to/run.jsonl --data-dir /tmp/gapmeter-replay
npx bun src/cli.ts compile-spec spec.yaml --out generated-instructions
```

The run command reads provider credentials from environment variables only.
For the low-cost Haiku factorial smoke test, complete Anthropic walkthrough,
and safety boundaries, see
[docs/running.md](docs/running.md).

To run and analyze the pinned Harbor/Terminal-Bench smoke, use the
[copy-paste command cookbook](evals/terminal-bench-2/README.md). The longer
[benchmarking guide](docs/benchmarking.md) explains its evidence and security
boundaries. One task validates the plumbing; it is not a benchmark result or a
model-performance claim.

The checked-in adapter tests use mock HTTP responses and never require provider
keys. Live credentials are read only from the environment variable named by a
model profile.

The pinned Harbor run uses Gapmeter's default context and workspace-progress
policies. It remains one hardened integration smoke—not a baseline-versus-policy
comparison or a published benchmark row.

The v0.1 workspace jail is containment-lite, not an operating-system sandbox.
Do not run untrusted shell tasks directly on a host; benchmark execution belongs
inside Harbor containers. See [docs/security.md](docs/security.md).

## Repository shape

```text
src/kernel/       trace, blobs, replay, checkpoints, run loop
src/run/          local run service and Git workspace preparation
src/engines/      compatible provider adapters and TOML registry
src/tools/        the five jailed tools
src/policies/     policy implementations and no-op matrix baselines
src/speccompiler/ canonical-spec renditions
profiles/         one-file model additions
evals/            pinned benchmark metadata and Harbor integration
tests/            replay, conformance, security, and policy suites
```

## License

MIT
