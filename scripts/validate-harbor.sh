#!/usr/bin/env bash

set -euo pipefail

readonly repository_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "${repository_root}"

# Harbor resolves import-path agents in its own Python interpreter. An
# installed console script does not necessarily add the caller's CWD to
# sys.path, so expose exactly this checkout for the validation process.
PYTHONPATH="${repository_root}" harbor run \
  -c evals/terminal-bench-2/harbor-haiku-smoke.json \
  --print-config >/dev/null
