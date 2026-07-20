#!/usr/bin/env bash

# Install the small, model-facing command baseline Gapmeter promises inside a
# Harbor task container. Host tools are intentionally irrelevant: every trial
# receives a fresh container and must be provisioned there.
set -euo pipefail

missing_packages=()
command -v git >/dev/null 2>&1 || missing_packages+=(git)
command -v python3 >/dev/null 2>&1 || missing_packages+=(python3)
command -v tar >/dev/null 2>&1 || missing_packages+=(tar)
command -v sha256sum >/dev/null 2>&1 || missing_packages+=(coreutils)

if (( ${#missing_packages[@]} > 0 )); then
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y --no-install-recommends "${missing_packages[@]}"
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache "${missing_packages[@]}"
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y "${missing_packages[@]}"
  elif command -v microdnf >/dev/null 2>&1; then
    microdnf install -y "${missing_packages[@]}"
  elif command -v yum >/dev/null 2>&1; then
    yum install -y "${missing_packages[@]}"
  elif command -v zypper >/dev/null 2>&1; then
    zypper --non-interactive install "${missing_packages[@]}"
  else
    printf 'gapmeter-harbor: no supported package manager can install: %s\n' \
      "${missing_packages[*]}" >&2
    exit 69
  fi
fi

for required_command in git python3 tar sha256sum; do
  if ! command -v "${required_command}" >/dev/null 2>&1; then
    printf 'gapmeter-harbor: required runtime command is unavailable: %s\n' \
      "${required_command}" >&2
    exit 69
  fi
done

python3 - <<'PY' >/logs/agent/runtime.json
import json
import platform
import subprocess
import sys

json.dump(
    {
        "schemaVersion": 1,
        "architecture": platform.machine(),
        "git": subprocess.check_output(["git", "--version"], text=True).strip(),
        "python": platform.python_version(),
        "pythonExecutable": sys.executable,
        "system": platform.system(),
    },
    sys.stdout,
    sort_keys=True,
)
sys.stdout.write("\n")
PY
chmod 0644 /logs/agent/runtime.json
