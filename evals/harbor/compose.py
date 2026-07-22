"""Compose a model-independent Harbor benchmark with a Gapmeter engine profile."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime
import hashlib
import json
import math
import re
import tomllib
from pathlib import Path
from typing import Any


REPOSITORY_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_BENCHMARK = (
    REPOSITORY_ROOT
    / "evals/terminal-bench-2-1/harbor-schemelike-metacircular-eval.json"
)
DEFAULT_PRESETS_DIRECTORY = REPOSITORY_ROOT / "evals/harbor/presets"
DEFAULT_EXECUTION_PROFILES_DIRECTORY = REPOSITORY_ROOT / "evals/harbor/execution-profiles"
DEFAULT_PROMPTS_DIRECTORY = REPOSITORY_ROOT / "evals/harbor/prompts"
DEFAULT_PROFILES_DIRECTORY = REPOSITORY_ROOT / "profiles"
DEPENDENCY_CACHE_CONTAINER_PATH = "/root/.cache/uv"
DEPENDENCY_CACHE_DISABLED = "disabled"
DEPENDENCY_CACHE_SHARED_WRITABLE_LOCAL = "shared-writable-local-noncanonical"
DEPENDENCY_PYTHON_CACHE_SUFFIX = "-python"
DEPENDENCY_PYTHON_CONTAINER_PATH = "/root/.local/share/uv/python"

_SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
_ENVIRONMENT_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def dependency_python_cache_path(cache_source: Path) -> Path:
    return cache_source.with_name(cache_source.name + DEPENDENCY_PYTHON_CACHE_SUFFIX)


@dataclass(frozen=True)
class EngineProfile:
    id: str
    label: str
    provider: str
    adapter: str
    model: str
    api_key_env: str
    default_max_tokens: int
    path: Path

    @property
    def harbor_model(self) -> str:
        return f"{self.provider}/{self.model}"


@dataclass(frozen=True)
class RunEnvelope:
    name: str
    max_turns: int
    max_tokens: int | str
    max_usd: float
    path: Path


@dataclass(frozen=True)
class ExecutionProfile:
    name: str
    allow_network: bool
    canonical: bool
    description: str
    path: Path


@dataclass(frozen=True)
class PromptFragment:
    name: str
    content: str
    sha256: str
    path: Path


@dataclass(frozen=True)
class ResolvedRun:
    benchmark_path: Path
    profile: EngineProfile
    envelope: RunEnvelope
    execution: ExecutionProfile
    prompt_fragments: tuple[PromptFragment, ...]
    jobs_dir: Path
    config: dict[str, Any]
    provenance: dict[str, Any]


def _read_json_object(path: Path, label: str) -> dict[str, Any]:
    try:
        value: Any = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f"Could not read {label}: {path}") from error
    if not isinstance(value, dict):
        raise ValueError(f"{label} must be a JSON object: {path}")
    return value


def _required_string(mapping: dict[str, Any], key: str, label: str) -> str:
    value = mapping.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{label} must contain a non-empty {key}")
    return value


def _positive_integer(value: Any, label: str) -> int:
    if isinstance(value, bool):
        raise ValueError(f"{label} must be a positive integer")
    try:
        parsed = int(value)
    except (TypeError, ValueError) as error:
        raise ValueError(f"{label} must be a positive integer") from error
    if parsed < 1 or parsed != value:
        raise ValueError(f"{label} must be a positive integer")
    return parsed


def _non_negative_float(value: Any, label: str) -> float:
    if isinstance(value, bool):
        raise ValueError(f"{label} must be a finite non-negative number")
    try:
        parsed = float(value)
    except (TypeError, ValueError) as error:
        raise ValueError(f"{label} must be a finite non-negative number") from error
    if not math.isfinite(parsed) or parsed < 0:
        raise ValueError(f"{label} must be a finite non-negative number")
    return parsed


def load_engine_profile(
    engine_id: str,
    profiles_directory: Path = DEFAULT_PROFILES_DIRECTORY,
) -> EngineProfile:
    if not _SAFE_ID.fullmatch(engine_id):
        raise ValueError("engine id contains unsupported characters")
    path = (profiles_directory / f"{engine_id}.toml").resolve()
    try:
        with path.open("rb") as source:
            raw: dict[str, Any] = tomllib.load(source)
    except (OSError, tomllib.TOMLDecodeError) as error:
        raise ValueError(f"Could not read engine profile: {path}") from error

    profile_id = _required_string(raw, "id", "engine profile")
    if profile_id != engine_id:
        raise ValueError(f"engine profile id {profile_id!r} does not match {engine_id!r}")
    api_key_env = _required_string(raw, "api_key_env", "engine profile")
    if not _ENVIRONMENT_NAME.fullmatch(api_key_env):
        raise ValueError("engine profile api_key_env is not a valid environment variable name")
    provider = _required_string(raw, "provider", "engine profile")
    if not _SAFE_ID.fullmatch(provider):
        raise ValueError("engine profile provider contains unsupported characters")
    adapter = _required_string(raw, "adapter", "engine profile")
    if adapter not in {"anthropic", "openai"}:
        raise ValueError("engine profile adapter must be anthropic or openai")

    return EngineProfile(
        id=profile_id,
        label=str(raw.get("label") or profile_id),
        provider=provider,
        adapter=adapter,
        model=_required_string(raw, "model", "engine profile"),
        api_key_env=api_key_env,
        default_max_tokens=_positive_integer(
            raw.get("default_max_tokens"),
            "engine profile default_max_tokens",
        ),
        path=path,
    )


def load_run_envelope(
    preset: str,
    presets_directory: Path = DEFAULT_PRESETS_DIRECTORY,
) -> RunEnvelope:
    if not _SAFE_ID.fullmatch(preset):
        raise ValueError("preset contains unsupported characters")
    path = (presets_directory / f"{preset}.json").resolve()
    raw = _read_json_object(path, "run preset")
    if raw.get("schema_version") != 2:
        raise ValueError("run preset schema_version must equal 2")
    name = _required_string(raw, "name", "run preset")
    if name != preset:
        raise ValueError(f"run preset name {name!r} does not match {preset!r}")

    token_policy = raw.get("max_tokens")
    if token_policy != "profile":
        token_policy = _positive_integer(token_policy, "run preset max_tokens")
    if "allow_network" in raw:
        raise ValueError(
            "run preset must not define allow_network; select an execution profile"
        )

    return RunEnvelope(
        name=name,
        max_turns=_positive_integer(raw.get("max_turns"), "run preset max_turns"),
        max_tokens=token_policy,
        max_usd=_non_negative_float(raw.get("max_usd"), "run preset max_usd"),
        path=path,
    )


def load_execution_profile(
    name: str,
    execution_profiles_directory: Path = DEFAULT_EXECUTION_PROFILES_DIRECTORY,
) -> ExecutionProfile:
    if not _SAFE_ID.fullmatch(name):
        raise ValueError("execution profile name contains unsupported characters")
    path = (execution_profiles_directory / f"{name}.json").resolve()
    raw = _read_json_object(path, "execution profile")
    if raw.get("schema_version") != 1:
        raise ValueError("execution profile schema_version must equal 1")
    profile_name = _required_string(raw, "name", "execution profile")
    if profile_name != name:
        raise ValueError(
            f"execution profile name {profile_name!r} does not match {name!r}"
        )
    allow_network = raw.get("allow_network")
    if not isinstance(allow_network, bool):
        raise ValueError("execution profile allow_network must be true or false")
    canonical = raw.get("canonical")
    if not isinstance(canonical, bool):
        raise ValueError("execution profile canonical must be true or false")
    if allow_network and canonical:
        raise ValueError(
            "execution profile with allow_network=true must set canonical=false"
        )

    return ExecutionProfile(
        name=profile_name,
        allow_network=allow_network,
        canonical=canonical,
        description=_required_string(raw, "description", "execution profile"),
        path=path,
    )


def load_prompt_fragment(
    name: str,
    prompts_directory: Path = DEFAULT_PROMPTS_DIRECTORY,
) -> PromptFragment:
    if not _SAFE_ID.fullmatch(name):
        raise ValueError("prompt fragment name contains unsupported characters")
    path = (prompts_directory / f"{name}.md").resolve()
    try:
        content = path.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeError) as error:
        raise ValueError(f"Could not read prompt fragment: {path}") from error
    if not content:
        raise ValueError(f"prompt fragment must not be empty: {path}")
    return PromptFragment(
        name=name,
        content=content,
        sha256=hashlib.sha256(content.encode("utf-8")).hexdigest(),
        path=path,
    )


def list_engine_profiles(
    profiles_directory: Path = DEFAULT_PROFILES_DIRECTORY,
) -> list[EngineProfile]:
    profiles: list[EngineProfile] = []
    for path in sorted(profiles_directory.glob("*.toml")):
        profiles.append(load_engine_profile(path.stem, profiles_directory))
    return profiles


def list_run_envelopes(
    presets_directory: Path = DEFAULT_PRESETS_DIRECTORY,
) -> list[RunEnvelope]:
    envelopes: list[RunEnvelope] = []
    for path in sorted(presets_directory.glob("*.json")):
        envelopes.append(load_run_envelope(path.stem, presets_directory))
    return envelopes


def list_execution_profiles(
    execution_profiles_directory: Path = DEFAULT_EXECUTION_PROFILES_DIRECTORY,
) -> list[ExecutionProfile]:
    return [
        load_execution_profile(path.stem, execution_profiles_directory)
        for path in sorted(execution_profiles_directory.glob("*.json"))
    ]


def list_prompt_fragments(
    prompts_directory: Path = DEFAULT_PROMPTS_DIRECTORY,
) -> list[PromptFragment]:
    return [
        load_prompt_fragment(path.stem, prompts_directory)
        for path in sorted(prompts_directory.glob("*.md"))
    ]


def _default_jobs_dir(
    benchmark: dict[str, Any],
    engine_id: str,
    preset: str,
    execution_profile: str,
    dependency_cache_enabled: bool,
    now: datetime,
) -> Path:
    datasets = benchmark.get("datasets")
    if not isinstance(datasets, list) or len(datasets) != 1 or not isinstance(datasets[0], dict):
        raise ValueError("benchmark must contain exactly one dataset")
    dataset_name = _required_string(datasets[0], "name", "benchmark dataset")
    tasks = datasets[0].get("task_names")
    if not isinstance(tasks, list) or len(tasks) != 1 or not isinstance(tasks[0], str):
        raise ValueError("benchmark dataset must contain exactly one task_name")
    dataset_slug = _safe_slug(dataset_name, "benchmark dataset name")
    task_slug = _safe_slug(tasks[0], "benchmark task name")
    stamp = now.strftime("%Y%m%d-%H%M%S")
    cache_suffix = "-local-cache" if dependency_cache_enabled else ""
    return (
        Path("jobs")
        / dataset_slug
        / (
            f"{task_slug}-gapmeter-{engine_id}-{preset}-{execution_profile}"
            f"{cache_suffix}-{stamp}"
        )
    )


def _job_name(
    benchmark: dict[str, Any],
    engine_id: str,
    preset: str,
    execution_profile: str,
    dependency_cache_enabled: bool,
) -> str:
    datasets = benchmark.get("datasets")
    if not isinstance(datasets, list) or len(datasets) != 1 or not isinstance(datasets[0], dict):
        raise ValueError("benchmark must contain exactly one dataset")
    dataset_name = _required_string(datasets[0], "name", "benchmark dataset")
    tasks = datasets[0].get("task_names")
    if not isinstance(tasks, list) or len(tasks) != 1 or not isinstance(tasks[0], str):
        raise ValueError("benchmark dataset must contain exactly one task_name")
    dataset_slug = _safe_slug(dataset_name, "benchmark dataset name")
    task_slug = _safe_slug(tasks[0], "benchmark task name")
    cache_suffix = "-local-cache" if dependency_cache_enabled else ""
    return (
        f"gapmeter-{dataset_slug}-{task_slug}-{engine_id}-{preset}-"
        f"{execution_profile}{cache_suffix}"
    )


def _safe_slug(value: str, label: str) -> str:
    slug = value.rsplit("/", maxsplit=1)[-1]
    if not _SAFE_ID.fullmatch(slug):
        raise ValueError(f"{label} has an unsafe final component")
    return slug


def resolve_run(
    *,
    engine_id: str,
    preset: str,
    benchmark_path: Path = DEFAULT_BENCHMARK,
    profiles_directory: Path = DEFAULT_PROFILES_DIRECTORY,
    presets_directory: Path = DEFAULT_PRESETS_DIRECTORY,
    execution_profiles_directory: Path = DEFAULT_EXECUTION_PROFILES_DIRECTORY,
    execution_profile: str = "contained",
    prompts_directory: Path = DEFAULT_PROMPTS_DIRECTORY,
    prompt_fragments: tuple[str, ...] = (),
    jobs_dir: Path | None = None,
    max_turns: int | None = None,
    max_tokens: int | str | None = None,
    max_usd: float | None = None,
    dependency_cache_dir: Path | None = None,
    task_name: str | None = None,
    now: datetime | None = None,
) -> ResolvedRun:
    benchmark_path = benchmark_path.resolve()
    benchmark = _read_json_object(benchmark_path, "benchmark config")
    if benchmark.get("agents") != []:
        raise ValueError(
            "benchmark config agents must be an empty list; select the engine at run time"
        )
    if task_name is not None:
        if not task_name.strip() or any(character.isspace() for character in task_name):
            raise ValueError("task_name must be a non-empty name without whitespace")
        datasets = benchmark.get("datasets")
        if not isinstance(datasets, list) or len(datasets) != 1 or not isinstance(datasets[0], dict):
            raise ValueError("benchmark must contain exactly one dataset")
        datasets[0]["task_names"] = [task_name]
        datasets[0]["n_tasks"] = 1

    profile = load_engine_profile(engine_id, profiles_directory)
    envelope = load_run_envelope(preset, presets_directory)
    execution = load_execution_profile(
        execution_profile,
        execution_profiles_directory,
    )
    loaded_prompt_fragments = tuple(
        load_prompt_fragment(name, prompts_directory) for name in prompt_fragments
    )
    if len({fragment.name for fragment in loaded_prompt_fragments}) != len(loaded_prompt_fragments):
        raise ValueError("prompt fragment names must be unique")
    resolved_turns = envelope.max_turns if max_turns is None else _positive_integer(
        max_turns, "max_turns"
    )
    selected_tokens: int | str = envelope.max_tokens if max_tokens is None else max_tokens
    if selected_tokens == "profile":
        resolved_tokens = profile.default_max_tokens
    else:
        resolved_tokens = _positive_integer(selected_tokens, "max_tokens")
    resolved_usd = envelope.max_usd if max_usd is None else _non_negative_float(
        max_usd, "max_usd"
    )

    selected_jobs_dir = jobs_dir or _default_jobs_dir(
        benchmark,
        engine_id,
        preset,
        execution.name,
        dependency_cache_dir is not None,
        now or datetime.now(),
    )
    resolved = deepcopy(benchmark)
    cache_provenance: dict[str, Any] = {
        "mode": DEPENDENCY_CACHE_DISABLED,
        "canonical": True,
        "writable": False,
        "scope": "trial-local",
    }
    if dependency_cache_dir is not None:
        cache_source = dependency_cache_dir.expanduser().resolve()
        python_cache_source = dependency_python_cache_path(cache_source)
        environment = resolved.get("environment")
        if not isinstance(environment, dict):
            raise ValueError("benchmark environment must be a JSON object")
        environment_env = environment.get("env", {})
        if not isinstance(environment_env, dict):
            raise ValueError("benchmark environment env must be a JSON object")
        environment_mounts = environment.get("mounts", [])
        if not isinstance(environment_mounts, list):
            raise ValueError("benchmark environment mounts must be a JSON array")
        cache_environment = {
            "UV_CACHE_DIR": DEPENDENCY_CACHE_CONTAINER_PATH,
            "UV_PYTHON_INSTALL_DIR": DEPENDENCY_PYTHON_CONTAINER_PATH,
        }
        colliding_environment = sorted(cache_environment.keys() & environment_env.keys())
        if colliding_environment:
            raise ValueError(
                "benchmark environment already defines "
                + ", ".join(colliding_environment)
            )
        cache_targets = {
            DEPENDENCY_CACHE_CONTAINER_PATH,
            DEPENDENCY_PYTHON_CONTAINER_PATH,
        }
        if any(
            isinstance(mount, dict)
            and mount.get("target") in cache_targets
            for mount in environment_mounts
        ):
            raise ValueError("benchmark environment already uses a dependency-cache target")
        environment["env"] = {
            **environment_env,
            **cache_environment,
        }
        environment["mounts"] = [
            *environment_mounts,
            {
                "type": "bind",
                "source": str(cache_source),
                "target": DEPENDENCY_CACHE_CONTAINER_PATH,
                "bind": {"create_host_path": False},
            },
            {
                "type": "bind",
                "source": str(python_cache_source),
                "target": DEPENDENCY_PYTHON_CONTAINER_PATH,
                "bind": {"create_host_path": False},
            },
        ]
        cache_provenance = {
            "mode": DEPENDENCY_CACHE_SHARED_WRITABLE_LOCAL,
            "canonical": False,
            "writable": True,
            "scope": "host-shared-across-trials",
            "package_source": str(cache_source),
            "package_target": DEPENDENCY_CACHE_CONTAINER_PATH,
            "python_source": str(python_cache_source),
            "python_target": DEPENDENCY_PYTHON_CONTAINER_PATH,
        }
    resolved["job_name"] = _job_name(
        resolved,
        engine_id,
        preset,
        execution.name,
        dependency_cache_dir is not None,
    )
    resolved["jobs_dir"] = str(selected_jobs_dir)
    resolved["agent_timeout_multiplier"] = 4.0
    agent_kwargs: dict[str, Any] = {
        "engine_id": profile.id,
        "max_turns": resolved_turns,
        "max_tokens": resolved_tokens,
        "max_usd": resolved_usd,
        "allow_network": execution.allow_network,
    }
    if loaded_prompt_fragments:
        agent_kwargs["system_prompt_fragments"] = [
            {
                "name": fragment.name,
                "content": fragment.content,
                "sha256": fragment.sha256,
            }
            for fragment in loaded_prompt_fragments
        ]
    resolved["agents"] = [
        {
            "import_path": "evals.harbor.agent:GapmeterAgent",
            "model_name": profile.harbor_model,
            "kwargs": agent_kwargs,
            "env": {
                profile.api_key_env: f"${{{profile.api_key_env}}}",
            },
        }
    ]
    datasets = resolved["datasets"]
    dataset = datasets[0]
    provenance: dict[str, Any] = {
        "schema_version": 1,
        "canonical_environment": (
            execution.canonical and cache_provenance["canonical"]
        ),
        "benchmark": {
            "path": str(benchmark_path),
            "dataset": dataset["name"],
            "dataset_ref": dataset.get("ref"),
            "task": dataset["task_names"][0],
        },
        "engine": {
            "id": profile.id,
            "profile_path": str(profile.path),
            "provider_model": profile.harbor_model,
        },
        "budget": {
            "preset": envelope.name,
            "preset_path": str(envelope.path),
            "max_turns": resolved_turns,
            "max_tokens": resolved_tokens,
            "max_usd": resolved_usd,
        },
        "execution": {
            "profile": execution.name,
            "profile_path": str(execution.path),
            "canonical": execution.canonical,
            "description": execution.description,
            "agent_network": {
                "allow_network": execution.allow_network,
                "mode": "enabled" if execution.allow_network else "command-policy-deny",
                "enforcement": "gapmeter-command-policy",
                "container_egress": {
                    "status": "unknown-to-gapmeter",
                    "policy_source": "harbor-task-environment",
                    "controlled_by_gapmeter": False,
                },
            },
        },
        "dependency_cache": cache_provenance,
        "prompt_fragments": [
            {"name": fragment.name, "sha256": fragment.sha256}
            for fragment in loaded_prompt_fragments
        ],
    }
    return ResolvedRun(
        benchmark_path=benchmark_path,
        profile=profile,
        envelope=envelope,
        execution=execution,
        prompt_fragments=loaded_prompt_fragments,
        jobs_dir=selected_jobs_dir,
        config=resolved,
        provenance=provenance,
    )
