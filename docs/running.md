# Running a coding task

The `run` command is the first user-facing Gapmeter harness. It connects one
model profile to the five built-in tools, operates inside one dedicated Git
workspace, checkpoints every completed turn and mutation, and writes a replayable
trace outside the project.

## Set up Anthropic

From the Gapmeter repository, install dependencies and verify the local build:

```sh
npx --yes bun install --frozen-lockfile
npx --yes bun run check
```

Set the Anthropic key in the shell environment. Do not paste it into a task,
source file, Git commit, or Gapmeter configuration:

```sh
export ANTHROPIC_API_KEY="your-key-here"
```

## Run the tiny Haiku factorial smoke test

This is the cheapest, quickest live check that the model, tool loop, workspace,
Git checkpoints, and trace all work together:

```sh
npx --yes bun src/cli.ts run \
  --engine claude-haiku \
  --workspace ../factorial-smoke \
  --init \
  --max-turns 6 \
  --max-tokens 1024 \
  --max-usd 0.05 \
  "Create factorial.py with a recursive factorial(n) and no dependencies. It must handle 0 and 1, assert that factorial(0) == 1, factorial(1) == 1, and factorial(5) == 120, then print exactly: Factorial of 5 is: 120. Run python3 factorial.py and only finish after it succeeds."
```

After Gapmeter finishes, verify it yourself:

```sh
python3 ../factorial-smoke/factorial.py
```

Expected output:

```text
Factorial of 5 is: 120
```

This invokes the live Anthropic API and is billable. The `$0.05` limit is
checked after each response, so one response can cross it. If Haiku reaches the
output-token limit, retry with `--max-tokens 2048`.

## Build a Snake game with Claude

For the larger Sonnet test, run:

```sh
npx --yes bun src/cli.ts run \
  --engine claude-sonnet \
  --workspace ../snake-game \
  --init \
  --max-usd 1 \
  "Build a polished, playable Snake game using only HTML, CSS, and JavaScript. Add keyboard controls, score, restart, and a short README. Test the files before finishing."
```

`--init` is required only when the selected workspace is missing or empty. It
creates a dedicated Git repository on `main`; Gapmeter refuses to treat a
populated subdirectory of some larger repository as the workspace.

The default shell policy blocks obvious network commands. A standalone browser
game and the factorial test need no downloads, so leave `--allow-network` off.

## What you will see

Progress is printed as turns and tool names. At the end, Gapmeter prints the
model's summary, estimated cost, workspace path, and trace path. Open
`../snake-game/index.html` in a browser to play the result.

Inspect the trace with:

```sh
npx --yes bun src/cli.ts trace /path/printed/by/the/run.jsonl
```

Run data defaults to `GAPMETER_DATA_DIR`, then
`$XDG_STATE_HOME/gapmeter`, then `~/.local/state/gapmeter`. The data directory
must be outside the agent workspace so traces and blobs cannot enter Git
checkpoints.

## Limits and safety

- The default estimated cost cap is `$1`. It is checked after each provider
  response, so one response can cross the cap before the run stops.
- Every runnable model profile must include pricing so the cap cannot silently
  degrade into `$0` accounting.
- API usage is billed by the provider. Gapmeter does not use subscription chat
  allowances.
- The workspace jail and shell checks are containment-lite, not an OS sandbox.
- The model can read files inside the selected workspace and those contents may
  be sent to the provider. Start with a fresh directory containing no secrets.
- `--allow-network` only relaxes lexical shell checks; it is not a reliable
  network sandbox or firewall.
- Ctrl-C records the run as aborted. It is not currently a pause/resume action.

When finished, remove the key from the current shell if desired:

```sh
unset ANTHROPIC_API_KEY
```

## Useful variations

```sh
# Machine-readable final summary
npx --yes bun src/cli.ts run --workspace ../snake-game --engine claude-sonnet --json "Improve mobile controls"

# Use a canonical agent specification
npx --yes bun src/cli.ts run --workspace ../snake-game --engine claude-sonnet --spec ./spec.yaml "Improve accessibility"

# See all options
npx --yes bun src/cli.ts run --help
```
