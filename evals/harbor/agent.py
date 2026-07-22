"""Harbor v0.20 installed-agent bridge for the Gapmeter Linux executable."""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shlex
import tomllib
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from harbor.agents.installed.base import (
    AgentAuthenticationError,
    BaseInstalledAgent,
    NonZeroAgentExitCodeError,
)
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext


_REPOSITORY_ROOT = Path(__file__).resolve().parents[2]
_DEFAULT_ARTIFACTS_DIRECTORY = Path("dist")
_DEFAULT_PROFILES = Path("profiles")
_LAUNCHER = Path(__file__).with_name("run-gapmeter.sh")
_UV_LAUNCHER = Path(__file__).with_name("run-uv.sh")
_RUNTIME_INSTALLER = Path(__file__).with_name("install-runtime.sh")
_PINNED_UV_VERSION = "0.9.28"
_UV_RELEASE_BASE = f"https://github.com/astral-sh/uv/releases/download/{_PINNED_UV_VERSION}"
_ENGINE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
_ENVIRONMENT_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_NORMAL_EXIT_CODES = frozenset({0, 3})
_SUPPORTED_BUILDS = {
    "x86_64": (
        "linux-x64",
        "bun-linux-x64",
        "x86_64-unknown-linux-gnu",
        "66ad1822dd9cf96694b95c24f25bc05cff417a65351464da01682a91796d1f2b",
    ),
    "aarch64": (
        "linux-arm64",
        "bun-linux-arm64",
        "aarch64-unknown-linux-gnu",
        "382c342735ff29f8ba4574d88e39bca798bcbac50bff6742710ca9cd8143e7d2",
    ),
}
_CONTAINER_ARCHITECTURES = {
    "x86_64": "x86_64",
    "amd64": "x86_64",
    "aarch64": "aarch64",
    "arm64": "aarch64",
}


@dataclass(frozen=True)
class _LinuxArtifact:
    architecture: str
    binary_path: Path
    manifest_path: Path
    manifest: dict[str, Any]
    uv_binary_path: Path
    uv_manifest_path: Path
    uv_manifest: dict[str, Any]


@dataclass(frozen=True)
class _SystemPromptFragment:
    name: str
    content: str
    sha256: str


def _resolve_local_path(value: str | os.PathLike[str] | None, default: Path) -> Path:
    candidate = default if value is None else Path(value).expanduser()
    if not candidate.is_absolute():
        candidate = _REPOSITORY_ROOT / candidate
    return candidate.resolve()


def _positive_integer(name: str, value: int | str) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError) as error:
        raise ValueError(f"{name} must be a positive integer") from error
    if parsed < 1 or isinstance(value, bool):
        raise ValueError(f"{name} must be a positive integer")
    return parsed


def _non_negative_float(name: str, value: float | int | str) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError) as error:
        raise ValueError(f"{name} must be a finite non-negative number") from error
    if not math.isfinite(parsed) or parsed < 0 or isinstance(value, bool):
        raise ValueError(f"{name} must be a finite non-negative number")
    return parsed


def _boolean(name: str, value: bool | str) -> bool:
    if isinstance(value, bool):
        return value
    normalized = value.strip().lower()
    if normalized in {"1", "true", "yes", "on"}:
        return True
    if normalized in {"0", "false", "no", "off"}:
        return False
    raise ValueError(f"{name} must be true or false")


def _read_json_object(path: Path, label: str) -> dict[str, Any]:
    try:
        value: Any = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f"Could not read {label}: {path}") from error
    if not isinstance(value, dict):
        raise ValueError(f"{label} must be a JSON object: {path}")
    return value


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _required_string(mapping: dict[str, Any], key: str, label: str) -> str:
    value = mapping.get(key)
    if not isinstance(value, str) or not value:
        raise ValueError(f"{label} is missing {key}")
    return value


def _load_linux_artifact(binary_path: Path, manifest_path: Path) -> _LinuxArtifact:
    uv_binary_path = binary_path.with_name("uv")
    uv_manifest_path = manifest_path.with_name("uv-manifest.json")
    for path, label in (
        (binary_path, "Linux executable"),
        (manifest_path, "Linux build manifest"),
        (uv_binary_path, "uv executable"),
        (uv_manifest_path, "uv build manifest"),
    ):
        if not path.is_file():
            raise ValueError(f"{label} does not exist: {path}")

    manifest = _read_json_object(manifest_path, "Linux build manifest")
    if manifest.get("schemaVersion") != 1:
        raise ValueError("Linux build manifest schemaVersion must equal 1")
    if manifest.get("artifact") != "gapmeter":
        raise ValueError("Linux build manifest does not describe gapmeter")
    if manifest.get("platform") != "linux" or manifest.get("libc") != "glibc":
        raise ValueError("Linux build manifest must describe a glibc Linux executable")

    architecture = manifest.get("architecture")
    if architecture not in _SUPPORTED_BUILDS:
        raise ValueError(f"Linux build manifest has unsupported architecture: {architecture!r}")
    _, expected_target, expected_uv_target, expected_uv_archive_digest = _SUPPORTED_BUILDS[
        architecture
    ]
    if manifest.get("target") != expected_target:
        raise ValueError(
            f"Linux build manifest target must be {expected_target} for {architecture}"
        )

    expected_digest = _required_string(manifest, "sha256", "Linux build manifest")
    if not re.fullmatch(r"[a-f0-9]{64}", expected_digest):
        raise ValueError("Linux build manifest has an invalid sha256")
    if _sha256(binary_path) != expected_digest:
        raise ValueError("Linux executable does not match its build manifest")

    uv_manifest = _read_json_object(uv_manifest_path, "uv build manifest")
    if uv_manifest.get("schemaVersion") != 1:
        raise ValueError("uv build manifest schemaVersion must equal 1")
    if uv_manifest.get("artifact") != "uv":
        raise ValueError("uv build manifest does not describe uv")
    if uv_manifest.get("version") != _PINNED_UV_VERSION:
        raise ValueError(f"uv build manifest version must be {_PINNED_UV_VERSION}")
    if uv_manifest.get("platform") != "linux" or uv_manifest.get("libc") != "glibc":
        raise ValueError("uv build manifest must describe a glibc Linux executable")
    if uv_manifest.get("architecture") != architecture:
        raise ValueError("uv build manifest architecture does not match Gapmeter")
    if uv_manifest.get("target") != expected_uv_target:
        raise ValueError(
            f"uv build manifest target must be {expected_uv_target} for {architecture}"
        )
    uv_source = uv_manifest.get("source")
    expected_uv_url = f"{_UV_RELEASE_BASE}/uv-{expected_uv_target}.tar.gz"
    if not isinstance(uv_source, dict) or uv_source.get("url") != expected_uv_url:
        raise ValueError("uv build manifest source URL does not match the pinned release")
    if uv_source.get("archiveSha256") != expected_uv_archive_digest:
        raise ValueError("uv build manifest archive sha256 does not match the pinned release")
    expected_uv_digest = _required_string(uv_manifest, "sha256", "uv build manifest")
    if not re.fullmatch(r"[a-f0-9]{64}", expected_uv_digest):
        raise ValueError("uv build manifest has an invalid sha256")
    if _sha256(uv_binary_path) != expected_uv_digest:
        raise ValueError("uv executable does not match its build manifest")

    return _LinuxArtifact(
        architecture=architecture,
        binary_path=binary_path,
        manifest_path=manifest_path,
        manifest=manifest,
        uv_binary_path=uv_binary_path,
        uv_manifest_path=uv_manifest_path,
        uv_manifest=uv_manifest,
    )


def _artifact_version(artifacts: dict[str, _LinuxArtifact]) -> str:
    first = artifacts[sorted(artifacts)[0]].manifest
    package_version = _required_string(first, "packageVersion", "Linux build manifest")
    git = first.get("git")
    if not isinstance(git, dict):
        raise ValueError("Linux build manifest is missing Git provenance")
    commit = _required_string(git, "commit", "Linux build manifest Git provenance")
    dirty = git.get("dirty")
    if not isinstance(dirty, bool):
        raise ValueError("Linux build manifest Git dirty status is invalid")

    provenance = (package_version, git.get("commit"), git.get("tree"), dirty)
    for artifact in artifacts.values():
        candidate_git = artifact.manifest.get("git")
        candidate = (
            artifact.manifest.get("packageVersion"),
            candidate_git.get("commit") if isinstance(candidate_git, dict) else None,
            candidate_git.get("tree") if isinstance(candidate_git, dict) else None,
            candidate_git.get("dirty") if isinstance(candidate_git, dict) else None,
        )
        if candidate != provenance:
            raise ValueError("Linux build manifests do not share the same build provenance")

    digests = "\n".join(
        line
        for architecture in sorted(artifacts)
        for line in (
            f"{architecture}:gapmeter:{artifacts[architecture].manifest['sha256']}",
            f"{architecture}:uv:{artifacts[architecture].uv_manifest['sha256']}",
        )
    )
    digest = hashlib.sha256(digests.encode("utf-8")).hexdigest()
    version = f"{package_version}+{commit[:12]}.{digest[:12]}"
    if dirty:
        version += ".dirty"
    return version


def _summary_integer(summary: dict[str, Any], key: str) -> int:
    value = summary.get(key)
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        raise ValueError(f"Gapmeter summary has invalid {key}")
    return value


def _summary_cost(summary: dict[str, Any]) -> float:
    value = summary.get("costUsd")
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        raise ValueError("Gapmeter summary has invalid costUsd")
    parsed = float(value)
    if not math.isfinite(parsed) or parsed < 0:
        raise ValueError("Gapmeter summary has invalid costUsd")
    return parsed


def _system_prompt_fragments(value: Any) -> tuple[_SystemPromptFragment, ...]:
    if value is None:
        return ()
    if not isinstance(value, list):
        raise ValueError("system_prompt_fragments must be a list")
    fragments: list[_SystemPromptFragment] = []
    names: set[str] = set()
    for raw in value:
        if not isinstance(raw, dict):
            raise ValueError("every system prompt fragment must be an object")
        name = raw.get("name")
        content = raw.get("content")
        digest = raw.get("sha256")
        if not isinstance(name, str) or not _ENGINE_ID.fullmatch(name):
            raise ValueError("system prompt fragment name contains unsupported characters")
        if name in names:
            raise ValueError("system prompt fragment names must be unique")
        if not isinstance(content, str) or not content.strip():
            raise ValueError(f"system prompt fragment {name!r} must not be empty")
        normalized = content.strip()
        expected_digest = hashlib.sha256(normalized.encode("utf-8")).hexdigest()
        if not isinstance(digest, str) or digest != expected_digest:
            raise ValueError(f"system prompt fragment {name!r} sha256 does not match its content")
        names.add(name)
        fragments.append(
            _SystemPromptFragment(name=name, content=normalized, sha256=expected_digest)
        )
    return tuple(fragments)


class GapmeterAgent(BaseInstalledAgent):
    """Install and execute a prebuilt Gapmeter binary in a Harbor task."""

    @staticmethod
    def name() -> str:
        return "gapmeter"

    def __init__(
        self,
        logs_dir: Path,
        model_name: str | None = None,
        *args: Any,
        engine_id: str = "claude-haiku",
        max_turns: int | str = 16,
        max_tokens: int | str | None = None,
        max_usd: float | int | str = 0.10,
        allow_network: bool | str = False,
        system_prompt_fragments: list[dict[str, str]] | None = None,
        binary_path: str | os.PathLike[str] | None = None,
        manifest_path: str | os.PathLike[str] | None = None,
        artifacts_directory: str | os.PathLike[str] | None = None,
        profiles_directory: str | os.PathLike[str] | None = None,
        **kwargs: Any,
    ) -> None:
        if not _ENGINE_ID.fullmatch(engine_id):
            raise ValueError("engine_id contains unsupported characters")

        self.engine_id = engine_id
        self.max_turns = _positive_integer("max_turns", max_turns)
        self.max_tokens = None if max_tokens is None else _positive_integer("max_tokens", max_tokens)
        self.max_usd = _non_negative_float("max_usd", max_usd)
        self.allow_network = _boolean("allow_network", allow_network)
        self.system_prompt_fragments = _system_prompt_fragments(system_prompt_fragments)
        if (binary_path is None) != (manifest_path is None):
            raise ValueError("binary_path and manifest_path must be provided together")
        if artifacts_directory is not None and binary_path is not None:
            raise ValueError("artifacts_directory cannot be combined with an explicit binary_path")

        self._artifacts: dict[str, _LinuxArtifact] = {}
        self._selected_artifact: _LinuxArtifact | None = None
        if binary_path is not None and manifest_path is not None:
            artifact = _load_linux_artifact(
                _resolve_local_path(binary_path, Path("dist/linux-x64/gapmeter")),
                _resolve_local_path(manifest_path, Path("dist/linux-x64/manifest.json")),
            )
            self._artifacts[artifact.architecture] = artifact
            self._selected_artifact = artifact
        else:
            artifacts_root = _resolve_local_path(
                artifacts_directory,
                _DEFAULT_ARTIFACTS_DIRECTORY,
            )
            for architecture, (directory_name, _, _, _) in _SUPPORTED_BUILDS.items():
                artifact = _load_linux_artifact(
                    artifacts_root / directory_name / "gapmeter",
                    artifacts_root / directory_name / "manifest.json",
                )
                self._artifacts[architecture] = artifact

        # These compatibility attributes become the actually installed paths
        # after architecture detection. Before then they point to a validated
        # member of the artifact set and are never uploaded speculatively.
        initial_artifact = self._selected_artifact or self._artifacts[sorted(self._artifacts)[0]]
        self.binary_path = initial_artifact.binary_path
        self.manifest_path = initial_artifact.manifest_path
        self.build_manifest = initial_artifact.manifest
        self.uv_binary_path = initial_artifact.uv_binary_path
        self.uv_manifest_path = initial_artifact.uv_manifest_path
        self.uv_manifest = initial_artifact.uv_manifest
        self.profiles_directory = _resolve_local_path(profiles_directory, _DEFAULT_PROFILES)
        self.profile_path = (self.profiles_directory / f"{engine_id}.toml").resolve()

        for path, label in (
            (self.profile_path, "engine profile"),
            (_LAUNCHER, "Harbor launcher"),
            (_UV_LAUNCHER, "Harbor uv launcher"),
            (_RUNTIME_INSTALLER, "Harbor runtime installer"),
        ):
            if not path.is_file():
                raise ValueError(f"{label} does not exist: {path}")

        try:
            with self.profile_path.open("rb") as source:
                profile: dict[str, Any] = tomllib.load(source)
        except (OSError, tomllib.TOMLDecodeError) as error:
            raise ValueError(f"Could not read engine profile: {self.profile_path}") from error
        if profile.get("id") != engine_id:
            raise ValueError(f"Engine profile id does not match engine_id {engine_id}")
        self.profile_model = _required_string(profile, "model", "engine profile")
        self.profile_provider = _required_string(profile, "provider", "engine profile")
        if not _ENGINE_ID.fullmatch(self.profile_provider):
            raise ValueError("engine profile provider contains unsupported characters")
        self.profile_adapter = _required_string(profile, "adapter", "engine profile")
        self.api_key_environment = _required_string(profile, "api_key_env", "engine profile")
        if not _ENVIRONMENT_NAME.fullmatch(self.api_key_environment):
            raise ValueError("engine profile api_key_env is not a valid environment variable name")
        self._validate_harbor_model(model_name)

        super().__init__(
            logs_dir=logs_dir,
            model_name=model_name,
            version=_artifact_version(self._artifacts),
            *args,
            **kwargs,
        )

    def _validate_harbor_model(self, model_name: str | None) -> None:
        if model_name is None:
            raise ValueError("Harbor model_name is required for benchmark provenance")
        if "/" in model_name:
            provider, selected_model = model_name.split("/", maxsplit=1)
            if provider != self.profile_provider:
                raise ValueError(
                    f"Harbor model provider {provider!r} does not match profile provider {self.profile_provider!r}"
                )
        else:
            selected_model = model_name
        if selected_model != self.profile_model:
            raise ValueError(
                f"Harbor model {selected_model!r} does not match profile model {self.profile_model!r}"
            )

    async def install(self, environment: BaseEnvironment) -> None:
        # Harbor places the provider key in its outer install/run environment
        # scope. Setup never needs that credential, so shadow it for every
        # subprocess involved in installation and restore it for run().
        with environment.scoped_exec_env({self.api_key_environment: ""}):
            await self._install_without_provider_key(environment)

    async def _install_without_provider_key(self, environment: BaseEnvironment) -> None:
        architecture_result = await environment.exec(command="uname -m")
        if architecture_result.return_code != 0:
            raise NonZeroAgentExitCodeError(
                "Could not detect the Harbor task container architecture with uname -m"
            )
        reported_architecture = (architecture_result.stdout or "").strip().lower()
        architecture = _CONTAINER_ARCHITECTURES.get(reported_architecture)
        if architecture is None:
            raise RuntimeError(
                f"Unsupported Harbor task container architecture: {reported_architecture!r}"
            )
        artifact = self._artifacts.get(architecture)
        if artifact is None:
            available = ", ".join(sorted(self._artifacts))
            raise RuntimeError(
                f"No Gapmeter executable is available for {architecture}; available: {available}"
            )
        self._selected_artifact = artifact
        self.binary_path = artifact.binary_path
        self.manifest_path = artifact.manifest_path
        self.build_manifest = artifact.manifest
        self.uv_binary_path = artifact.uv_binary_path
        self.uv_manifest_path = artifact.uv_manifest_path
        self.uv_manifest = artifact.uv_manifest

        await self.exec_as_root(
            environment,
            command=(
                "mkdir -p /installed-agent/bin /installed-agent/libexec "
                "/installed-agent/profiles /logs/agent && chmod 0777 /logs/agent"
            ),
        )
        await environment.upload_file(self.binary_path, "/installed-agent/gapmeter")
        await environment.upload_file(self.manifest_path, "/installed-agent/build-manifest.json")
        await environment.upload_file(self.uv_binary_path, "/installed-agent/libexec/uv-real")
        await environment.upload_file(self.uv_manifest_path, "/installed-agent/uv-manifest.json")
        await environment.upload_file(_UV_LAUNCHER, "/installed-agent/bin/uv")
        await environment.upload_file(_LAUNCHER, "/installed-agent/run-gapmeter.sh")
        await environment.upload_file(_RUNTIME_INSTALLER, "/installed-agent/install-runtime.sh")
        await environment.upload_file(
            self.profile_path,
            f"/installed-agent/profiles/{self.engine_id}.toml",
        )

        expected_uv_digest = shlex.quote(str(self.uv_manifest["sha256"]))
        await self.exec_as_root(
            environment,
            command=(
                f"set -euo pipefail; unset {shlex.quote(self.api_key_environment)}; "
                "export GAPMETER_UV_PATH=/installed-agent/libexec/uv-real; "
                f"export GAPMETER_UV_SHA256={expected_uv_digest}; "
                "chmod 0755 /installed-agent/libexec/uv-real; "
                "chmod 0755 /installed-agent/install-runtime.sh; "
                "/installed-agent/install-runtime.sh"
            ),
        )

        expected_digest = shlex.quote(str(self.build_manifest["sha256"]))
        expected_version = shlex.quote(
            _required_string(self.build_manifest, "packageVersion", "Linux build manifest")
        )
        expected_uv_version = shlex.quote(f"uv {_PINNED_UV_VERSION}")
        await self.exec_as_root(
            environment,
            command=(
                "set -euo pipefail; "
                "chmod 0755 /installed-agent/gapmeter /installed-agent/run-gapmeter.sh "
                "/installed-agent/bin/uv /installed-agent/libexec/uv-real; "
                f"test \"$(sha256sum /installed-agent/gapmeter | cut -d' ' -f1)\" = {expected_digest}; "
                f"test \"$(/installed-agent/gapmeter --version)\" = {expected_version}; "
                f"test \"$(sha256sum /installed-agent/libexec/uv-real | cut -d' ' -f1)\" = {expected_uv_digest}; "
                f"test \"$(/installed-agent/libexec/uv-real --version)\" = {expected_uv_version}; "
                "cp /installed-agent/build-manifest.json /logs/agent/build-manifest.json; "
                "cp /installed-agent/uv-manifest.json /logs/agent/uv-manifest.json; "
                "chmod 0644 /installed-agent/build-manifest.json "
                "/installed-agent/uv-manifest.json "
                f"/installed-agent/profiles/{shlex.quote(self.engine_id)}.toml "
                "/logs/agent/build-manifest.json /logs/agent/uv-manifest.json"
            ),
        )

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        del context  # Harbor populates it after logs have been synchronized.
        scoped_key = self.extra_env.get(self.api_key_environment)
        if not scoped_key:
            raise AgentAuthenticationError(
                f"Agent environment {self.api_key_environment} is required; use the generated JobConfig and --env-file"
            )

        self.logs_dir.mkdir(parents=True, exist_ok=True)
        local_instruction = self.logs_dir / "instruction.md"
        local_instruction.write_text(instruction, encoding="utf-8")
        local_instruction.chmod(0o600)
        await environment.upload_file(local_instruction, "/installed-agent/instruction.md")
        if self.system_prompt_fragments:
            local_prompt_fragments = self.logs_dir / "system-prompt-fragments.md"
            local_prompt_fragments.write_text(
                "\n\n".join(fragment.content for fragment in self.system_prompt_fragments) + "\n",
                encoding="utf-8",
            )
            local_prompt_fragments.chmod(0o600)
            await environment.upload_file(
                local_prompt_fragments,
                "/installed-agent/system-prompt-fragments.md",
            )
        await self.exec_as_root(
            environment,
            command=(
                "chmod 0644 /installed-agent/instruction.md"
                + (
                    " /installed-agent/system-prompt-fragments.md"
                    if self.system_prompt_fragments
                    else ""
                )
            ),
        )

        run_environment = {
            "GAPMETER_HARBOR_ENGINE": self.engine_id,
            "GAPMETER_HARBOR_MAX_TURNS": str(self.max_turns),
            "GAPMETER_HARBOR_MAX_USD": format(self.max_usd, ".17g"),
            "GAPMETER_HARBOR_ALLOW_NETWORK": "true" if self.allow_network else "false",
            "GAPMETER_HARBOR_API_KEY_ENV": self.api_key_environment,
        }
        if self.max_tokens is not None:
            run_environment["GAPMETER_HARBOR_MAX_TOKENS"] = str(self.max_tokens)

        result = await environment.exec(
            command="/installed-agent/run-gapmeter.sh",
            cwd="/app",
            env=run_environment,
        )
        self._last_return_code = result.return_code
        if result.return_code not in _NORMAL_EXIT_CODES:
            raise self._classify_exec_error("/installed-agent/run-gapmeter.sh", result)

    def populate_context_post_run(self, context: AgentContext) -> None:
        try:
            summary = _read_json_object(self.logs_dir / "summary.json", "Gapmeter summary")
            status = _read_json_object(self.logs_dir / "run-status.json", "Gapmeter run status")
        except ValueError as error:
            # Do not mask the launch/setup exception that caused an incomplete
            # log set. Harbor still receives explicit metadata that accounting
            # was unavailable instead of invented zeroes.
            self.logger.error("Could not populate Gapmeter accounting: %s", error)
            metadata = dict(context.metadata or {})
            metadata["gapmeter"] = {
                "status": "adapter_error",
                "accountingAvailable": False,
                "binarySha256": self.build_manifest["sha256"],
                "uvSha256": self.uv_manifest["sha256"],
                "uvVersion": self.uv_manifest["version"],
            }
            context.metadata = metadata
            return

        if summary.get("engine") != self.engine_id:
            raise ValueError("Gapmeter summary engine does not match the Harbor agent configuration")
        if summary.get("model") != self.profile_model:
            raise ValueError("Gapmeter summary model does not match the Harbor model provenance")

        input_tokens = _summary_integer(summary, "inputTokens")
        cache_tokens = _summary_integer(summary, "cacheReadTokens")
        context.n_input_tokens = input_tokens + cache_tokens
        context.n_cache_tokens = cache_tokens
        context.n_output_tokens = _summary_integer(summary, "outputTokens")
        context.cost_usd = _summary_cost(summary)

        gapmeter_status = summary.get("status")
        if gapmeter_status not in {"completed", "failed", "aborted"}:
            raise ValueError("Gapmeter summary has an invalid status")
        artifacts_complete = status.get("artifactsComplete")
        gapmeter_exit_code = status.get("gapmeterExitCode")
        adapter_exit_code = status.get("adapterExitCode")
        if not isinstance(artifacts_complete, bool):
            raise ValueError("Gapmeter run status has invalid artifactsComplete")
        for key, value in (
            ("gapmeterExitCode", gapmeter_exit_code),
            ("adapterExitCode", adapter_exit_code),
        ):
            if not isinstance(value, int) or isinstance(value, bool):
                raise ValueError(f"Gapmeter run status has invalid {key}")

        metadata = dict(context.metadata or {})
        metadata["gapmeter"] = {
            "runId": summary.get("runId"),
            "status": gapmeter_status,
            "reason": summary.get("reason"),
            "engine": self.engine_id,
            "model": self.profile_model,
            "turns": summary.get("turns"),
            "toolCalls": summary.get("toolCalls"),
            "tracePath": summary.get("tracePath"),
            "gapmeterExitCode": gapmeter_exit_code,
            "adapterExitCode": adapter_exit_code,
            "artifactsComplete": artifacts_complete,
            "binarySha256": self.build_manifest["sha256"],
            "uvSha256": self.uv_manifest["sha256"],
            "uvVersion": self.uv_manifest["version"],
            "buildManifest": "build-manifest.json",
            "uvManifest": "uv-manifest.json",
            "runtimeManifest": "runtime.json",
            "workspaceBundle": "workspace.bundle",
            "workspaceInitialArchive": "workspace-initial.tar.gz",
            "workspaceFinalArchive": "workspace-final.tar.gz",
        }
        context.metadata = metadata
