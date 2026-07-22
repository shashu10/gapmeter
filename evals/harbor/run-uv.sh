#!/usr/bin/env bash

# Keep model-invoked uv state separate from Harbor's verifier dependency cache.
# The launcher exposes this wrapper on PATH only for network-enabled trials.
set -euo pipefail

readonly uv_real="/installed-agent/libexec/uv-real"
readonly agent_logs="/logs/agent"

if [[ ! -x "${uv_real}" ]]; then
  printf 'gapmeter-harbor: the staged uv executable is missing or not executable\n' >&2
  exit 69
fi

export UV_CACHE_DIR="${agent_logs}/uv-cache"
export UV_PYTHON_INSTALL_DIR="${agent_logs}/uv-python"

exec "${uv_real}" "$@"
