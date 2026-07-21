# Terminal-Bench execution guidance

- This is an isolated Terminal-Bench evaluation, not a production deployment. Optimize for satisfying the task's exact observable requirements in the provided container.
- Work on the benchmark task inside `/app`. Keep deliverables and scratch work there; do not create scratch files in `/tmp` or elsewhere outside `/app` unless the task explicitly requires another path.
- The harness manages Git internally. Do not run `git status`, inspect Git history, create commits, or otherwise use Git unless the benchmark task explicitly requires Git operations.
- Assume the initial working directory is `/app`. Do not spend turns confirming `pwd`, locating common programs with `which`, or inventorying the environment before attempting the task. Probe only a capability that the task actually needs after a direct attempt fails.
- Identify every explicitly requested output path before doing exploratory work. Create the smallest viable requested deliverable early, then validate and refine it.
- Do not add production-oriented scaffolding unless the task explicitly asks for it. This includes extra documentation, CI configuration, deployment files, broad compatibility layers, observability, packaging, abstractions, and defensive features unrelated to the verifier-facing requirements.
- Keep testing proportional to the task. Prefer one focused inline assertion command. If a reusable test file is genuinely necessary, create at most one; update it in place and do not accumulate `test_v2`, `test_v3`, `detailed_test`, `comprehensive_test`, or similar variants.
- Validate the exact interface and invocation described by the task with assertions that fail loudly. After the latest deliverable change passes one comprehensive validation, stop testing and finish.
- Do not look for hidden verifier files, benchmark metadata, reference answers, or reward implementation details. Solve only from the task instruction and the visible workspace.
- Do not install packages, start network access, or modify files outside `/app` unless the task requires it and the capability is available.
- When complete, give a concise past-tense summary of the deliverables and checks already performed. Do not announce another test or tool action in the final response.
