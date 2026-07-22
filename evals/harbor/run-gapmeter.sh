#!/usr/bin/env bash

# This launcher is uploaded alongside the standalone Gapmeter executable. Keep
# all user-controlled text in files or environment values; never interpolate a
# benchmark instruction into shell source.
set -uo pipefail

readonly agent_root="/installed-agent"
readonly workspace="/app"
readonly logs_root="/logs/agent"
readonly data_root="${logs_root}/gapmeter"
readonly stderr_path="${logs_root}/stderr.log"
readonly summary_path="${logs_root}/summary.json"
readonly status_path="${logs_root}/run-status.json"
readonly initial_archive_path="${logs_root}/workspace-initial.tar.gz"
readonly final_archive_path="${logs_root}/workspace-final.tar.gz"
readonly bundle_path="${logs_root}/workspace.bundle"
readonly uv_cache_root="${logs_root}/uv-cache"
readonly uv_python_root="${logs_root}/uv-python"

gapmeter_exit=70
artifacts_complete=true
run_started=false

record_error() {
  printf 'gapmeter-harbor: %s\n' "$1" >>"${stderr_path}"
}

# Git can execute repository-defined hooks and clean filters. Provider keys are
# intentionally available to Gapmeter, but no Git child (including a hook or
# filter) should inherit them.
git_safe() (
  if [[ "${GAPMETER_HARBOR_API_KEY_ENV:-}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
    unset "${GAPMETER_HARBOR_API_KEY_ENV}"
  fi
  unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN
  unset OPENAI_API_KEY ZAI_API_KEY DEEPSEEK_API_KEY
  unset MOONSHOT_API_KEY OPENROUTER_API_KEY GEMINI_API_KEY GOOGLE_API_KEY
  unset XAI_API_KEY MISTRAL_API_KEY GROQ_API_KEY GITHUB_TOKEN
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
  export GIT_CONFIG_NOSYSTEM=1
  export GIT_CONFIG_GLOBAL=/dev/null
  export GIT_TERMINAL_PROMPT=0
  command git -c core.hooksPath=/dev/null "$@"
)

finalize() {
  local trap_status=$?
  local effective_exit
  local bundle_tmp="${bundle_path}.tmp"
  local archive_tmp="${final_archive_path}.tmp"

  trap - EXIT
  set +e

  if [[ "${run_started}" != true ]]; then
    gapmeter_exit=${trap_status}
  fi

  rm -f -- "${bundle_tmp}" "${archive_tmp}"
  rm -rf -- "${uv_cache_root}" "${uv_python_root}"
  if git_safe -C "${workspace}" rev-parse --verify --quiet HEAD >/dev/null 2>&1; then
    if git_safe -C "${workspace}" bundle create "${bundle_tmp}" --all >>"${stderr_path}" 2>&1; then
      mv -f -- "${bundle_tmp}" "${bundle_path}"
    else
      artifacts_complete=false
      record_error "could not create the Git bundle"
    fi
  else
    artifacts_complete=false
    record_error "could not find a Git commit to bundle"
  fi

  if tar -C "${workspace}" --exclude='./.git' -czf "${archive_tmp}" . >>"${stderr_path}" 2>&1; then
    mv -f -- "${archive_tmp}" "${final_archive_path}"
  else
    artifacts_complete=false
    record_error "could not create the final workspace archive"
  fi

  effective_exit=${gapmeter_exit}
  if [[ "${artifacts_complete}" != true \
    && ( ${effective_exit} -eq 0 || ${effective_exit} -eq 3 ) ]]; then
    effective_exit=70
  fi

  printf '{"schemaVersion":1,"gapmeterExitCode":%d,"adapterExitCode":%d,"artifactsComplete":%s}\n' \
    "${gapmeter_exit}" "${effective_exit}" "${artifacts_complete}" >"${status_path}"

  exit "${effective_exit}"
}

trap finalize EXIT

mkdir -p -- "${workspace}" "${logs_root}" "${data_root}"
: >"${stderr_path}"
rm -f -- "${summary_path}" "${status_path}" "${bundle_path}" \
  "${initial_archive_path}" "${final_archive_path}"
rm -rf -- "${uv_cache_root}" "${uv_python_root}"

if ! command -v git >/dev/null 2>&1; then
  record_error "Git is required in the task image"
  exit 69
fi
if ! command -v tar >/dev/null 2>&1; then
  record_error "tar is required in the task image"
  exit 69
fi
if [[ ! -x "${agent_root}/gapmeter" ]]; then
  record_error "the staged Gapmeter executable is missing or not executable"
  exit 69
fi
if [[ ! -r "${agent_root}/instruction.md" ]]; then
  record_error "the staged benchmark instruction is missing or unreadable"
  exit 69
fi
if [[ ! -r "${agent_root}/profiles/${GAPMETER_HARBOR_ENGINE}.toml" ]]; then
  record_error "the selected engine profile is missing"
  exit 69
fi
if [[ ! "${GAPMETER_HARBOR_API_KEY_ENV:-}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
  record_error "the selected provider key environment name is invalid"
  exit 64
fi

# Gapmeter deliberately requires an exact Git root. Preserve an existing /app
# repository, but create a nested repository when /app merely lives beneath a
# different repository. Initializing Git changes only /app/.git.
app_root="$(cd "${workspace}" && pwd -P)"
git_root="$(git_safe -C "${workspace}" rev-parse --show-toplevel 2>/dev/null || true)"
if [[ -n "${git_root}" ]]; then
  git_root="$(cd "${git_root}" 2>/dev/null && pwd -P || true)"
fi
if [[ "${git_root}" != "${app_root}" ]]; then
  if ! git_safe -C "${workspace}" init --quiet >>"${stderr_path}" 2>&1; then
    record_error "could not initialize /app as a Git repository"
    exit 69
  fi
  if ! git_safe -C "${workspace}" symbolic-ref HEAD refs/heads/main >>"${stderr_path}" 2>&1; then
    record_error "could not select the initial Git branch"
    exit 69
  fi
fi

# Every new repository, including an empty task workspace, needs a real baseline
# commit. Gapmeter's private checkpoint refs then retain both the pristine task
# and every mutation without requiring a user or system Git configuration.
if ! git_safe -C "${workspace}" rev-parse --verify --quiet HEAD >/dev/null 2>&1; then
  if ! git_safe -C "${workspace}" add -A -- . >>"${stderr_path}" 2>&1; then
    record_error "could not stage the initial benchmark workspace"
    exit 69
  fi
  if ! git_safe -C "${workspace}" \
    -c user.name=Gapmeter \
    -c user.email=checkpoint@gapmeter.local \
    commit --quiet --allow-empty --no-verify -m 'gapmeter harbor baseline' \
    >>"${stderr_path}" 2>&1; then
    record_error "could not commit the initial benchmark workspace"
    exit 69
  fi
fi

if ! tar -C "${workspace}" --exclude='./.git' -czf "${initial_archive_path}" . \
  >>"${stderr_path}" 2>&1; then
  record_error "could not create the initial workspace archive"
  exit 70
fi

cp -- "${agent_root}/profiles/${GAPMETER_HARBOR_ENGINE}.toml" \
  "${logs_root}/profile.toml"

instruction="$(cat -- "${agent_root}/instruction.md")"
if [[ -z "${instruction//[[:space:]]/}" ]]; then
  record_error "the benchmark instruction is empty"
  exit 64
fi

command=(
  "${agent_root}/gapmeter"
  run
  --json
  --workspace "${workspace}"
  --profiles "${agent_root}/profiles"
  --data-dir "${data_root}"
  --engine "${GAPMETER_HARBOR_ENGINE}"
  --max-turns "${GAPMETER_HARBOR_MAX_TURNS}"
  --max-usd "${GAPMETER_HARBOR_MAX_USD}"
)
if [[ -n "${GAPMETER_HARBOR_MAX_TOKENS:-}" ]]; then
  command+=(--max-tokens "${GAPMETER_HARBOR_MAX_TOKENS}")
fi
if [[ "${GAPMETER_HARBOR_ALLOW_NETWORK:-false}" == true ]]; then
  if [[ ! -x "${agent_root}/bin/uv" ]]; then
    record_error "the staged uv launcher is missing or not executable"
    exit 69
  fi
  export PATH="${agent_root}/bin:${PATH}"
  command+=(--allow-network)
fi
if [[ -r "${agent_root}/system-prompt-fragments.md" ]]; then
  command+=(--system-prompt-fragment "${agent_root}/system-prompt-fragments.md")
fi
command+=(-- "${instruction}")

run_started=true
set +e
"${command[@]}" >"${summary_path}" 2>>"${stderr_path}"
gapmeter_exit=$?
set -e

if [[ ( ${gapmeter_exit} -eq 0 || ${gapmeter_exit} -eq 3 ) && ! -s "${summary_path}" ]]; then
  record_error "Gapmeter exited without writing the required JSON summary"
  gapmeter_exit=70
fi

exit "${gapmeter_exit}"
