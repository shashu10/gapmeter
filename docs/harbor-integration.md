# Harbor integration contract

Gapmeter treats Harbor as the benchmark authority. The eval layer will package
the Bun kernel as a Linux executable and invoke it through a small Python
`BaseInstalledAgent` adapter inside each task environment.

## Pinned baseline

- Harbor: `0.20.0`
- Dataset: `terminal-bench/terminal-bench-2@1`
- Resolved dataset digest: `sha256:c6fc2e2382c1dbae99b2d5ecd2f4f4a60c3c01e0d84642d69b4afd92e99d078b`

Published jobs retain Harbor's generated `lock.json`; this is the authoritative
record of the task inputs used by a matrix run.

## Boundary

The adapter will:

1. Upload the appropriate Linux Gapmeter executable and resolved configuration.
2. Execute the kernel in the container's existing work directory.
3. Write the native trace and a token/cost summary beneath `/logs/agent`.
4. Populate Harbor's `AgentContext` from that summary after the run.

Harbor will:

1. Resolve task packages and provision their environments.
2. Pass the task instruction to the adapter.
3. Execute the task verifier.
4. Read `/logs/verifier/reward.json` or its `reward.txt` fallback.
5. Own concurrency, retry/resume, job locks, and raw trial results.

Gapmeter reports ingest each trial's `results.json`, preserving the raw reward
and deriving a Terminal-Bench pass only when the reward equals `1`.

## Non-contracts

- Harbor does not POST task work to Gapmeter's `/runs` endpoint.
- A task is not reduced to a local `TBTask` object or a verifier shell command.
- A Harbor workspace is not assumed to be a host path or Git worktree.
- A verifier's process exit code is not its reward.

## Primary references

- [Harbor v0.20.0](https://github.com/harbor-framework/harbor/releases/tag/v0.20.0)
- [Terminal-Bench 2 run guide](https://www.tbench.ai/docs/run-terminal-bench-2-0)
- [Harbor task format](https://www.harborframework.com/docs/tasks)
- [Harbor agent interface](https://www.harborframework.com/docs/agents)
- [Terminal-Bench 2 dataset](https://hub.harborframework.com/datasets/terminal-bench/terminal-bench-2)
