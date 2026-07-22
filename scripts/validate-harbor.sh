#!/usr/bin/env bash

set -euo pipefail

readonly repository_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "${repository_root}"

# Resolve the model-free benchmark, engine profile, bounded preset, contained
# execution profile, and default Terminal-Bench prompt fragment through the
# same runner used for live trials.
# --print-config asks Harbor to validate the result without creating a job or
# contacting the provider.
python3 -m evals.harbor.run \
  --engine claude-haiku \
  --preset smoke \
  --execution-profile contained \
  --print-config >/dev/null
