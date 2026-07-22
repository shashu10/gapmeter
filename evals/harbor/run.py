"""Resolve and run a Gapmeter Harbor experiment without editing tracked configs."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
from typing import Sequence

from evals.harbor.compose import (
    DEFAULT_BENCHMARK,
    DEPENDENCY_CACHE_SHARED_WRITABLE_LOCAL,
    DEPENDENCY_CACHE_CONTAINER_PATH,
    DEPENDENCY_PYTHON_CONTAINER_PATH,
    REPOSITORY_ROOT,
    dependency_python_cache_path,
    list_engine_profiles,
    list_execution_profiles,
    list_prompt_fragments,
    list_run_envelopes,
    resolve_run,
)


DEFAULT_DEPENDENCY_CACHE_DIRECTORY = (
    Path.home() / ".cache/harbor/gapmeter-uv-shared-local"
)


def _token_limit(value: str) -> int | str:
    if value == "profile":
        return value
    try:
        parsed = int(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError("must be a positive integer or 'profile'") from error
    if parsed < 1:
        raise argparse.ArgumentTypeError("must be a positive integer or 'profile'")
    return parsed


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Compose a static benchmark, engine profile, budget preset, execution "
            "profile, and optional prompt fragments, then launch one Harbor job."
        )
    )
    parser.add_argument("--engine", help="profile id from profiles/*.toml")
    parser.add_argument("--preset", default="smoke", help="run preset (default: smoke)")
    parser.add_argument(
        "--execution-profile",
        default=None,
        help="execution profile (default: contained)",
    )
    parser.add_argument(
        "--allow-network",
        action=argparse.BooleanOptionalAction,
        default=None,
        help=(
            "deprecated compatibility alias: --allow-network selects networked; "
            "--no-allow-network selects contained"
        ),
    )
    parser.add_argument(
        "--benchmark",
        type=Path,
        default=DEFAULT_BENCHMARK,
        help="static model-free Harbor benchmark config",
    )
    parser.add_argument(
        "--task",
        help="override the benchmark's one task while retaining its pinned dataset",
    )
    parser.add_argument("--jobs-dir", type=Path, help="unique result parent (default: timestamped)")
    parser.add_argument("--env-file", type=Path, default=Path(".env"))
    parser.add_argument("--max-turns", type=int, help="override the selected preset")
    parser.add_argument(
        "--max-tokens",
        type=_token_limit,
        help="override with an integer or the selected engine profile's default",
    )
    parser.add_argument("--max-usd", type=float, help="override the selected preset")
    parser.add_argument(
        "--cache-dependencies",
        nargs="?",
        const=DEFAULT_DEPENDENCY_CACHE_DIRECTORY,
        type=Path,
        metavar="HOST_DIR",
        help=(
            "use LOCAL/NONCANONICAL writable uv state shared across Docker trials; "
            "optionally provide the host directory "
            f"(default: {DEFAULT_DEPENDENCY_CACHE_DIRECTORY})"
        ),
    )
    prompt_group = parser.add_mutually_exclusive_group()
    prompt_group.add_argument(
        "--prompt-fragment",
        action="append",
        dest="prompt_fragments",
        metavar="NAME",
        help=(
            "append evals/harbor/prompts/NAME.md; repeat to compose several; "
            "explicit values replace the Terminal-Bench default"
        ),
    )
    prompt_group.add_argument(
        "--no-prompt-fragments",
        action="store_true",
        help="disable all benchmark-specific system-prompt guidance",
    )
    parser.add_argument(
        "--analyze",
        action="store_true",
        help="run the local fast analyzer after Harbor exits",
    )
    parser.add_argument(
        "--print-config",
        action="store_true",
        help="ask Harbor to print the resolved config and exit without running",
    )
    parser.add_argument("--list-engines", action="store_true")
    parser.add_argument("--list-presets", action="store_true")
    parser.add_argument("--list-execution-profiles", action="store_true")
    parser.add_argument("--list-prompts", action="store_true")
    return parser


def _resolve_execution_profile_selection(
    explicit_profile: str | None,
    legacy_allow_network: bool | None,
) -> str:
    if legacy_allow_network is None:
        return explicit_profile or "contained"
    legacy_profile = "networked" if legacy_allow_network else "contained"
    if explicit_profile is not None and explicit_profile != legacy_profile:
        legacy_flag = "--allow-network" if legacy_allow_network else "--no-allow-network"
        raise ValueError(
            f"{legacy_flag} conflicts with --execution-profile {explicit_profile}"
        )
    return explicit_profile or legacy_profile


def _print_catalog(
    *,
    engines: bool,
    presets: bool,
    executions: bool,
    prompts: bool,
) -> None:
    sections: list[list[str]] = []
    if engines:
        section = ["ENGINE\tPROVIDER/MODEL\tDEFAULT OUTPUT TOKENS\tAPI KEY"]
        for profile in list_engine_profiles():
            section.append(
                f"{profile.id}\t{profile.harbor_model}\t"
                f"{profile.default_max_tokens}\t{profile.api_key_env}"
            )
        sections.append(section)
    if presets:
        section = ["PRESET\tMAX TURNS\tMAX TOKENS\tMAX USD"]
        for envelope in list_run_envelopes():
            section.append(
                f"{envelope.name}\t{envelope.max_turns}\t{envelope.max_tokens}\t"
                f"{envelope.max_usd:g}"
            )
        sections.append(section)
    if executions:
        section = ["EXECUTION\tAGENT NETWORK\tCANONICAL\tDESCRIPTION"]
        for execution in list_execution_profiles():
            section.append(
                f"{execution.name}\t"
                f"{'enabled' if execution.allow_network else 'command-policy-deny'}\t"
                f"{str(execution.canonical).lower()}\t{execution.description}"
            )
        sections.append(section)
    if prompts:
        section = ["PROMPT FRAGMENT\tSHA256"]
        for fragment in list_prompt_fragments():
            section.append(f"{fragment.name}\t{fragment.sha256}")
        sections.append(section)
    print("\n\n".join("\n".join(section) for section in sections))


def _display_path(path: Path) -> str:
    try:
        return str(path.resolve().relative_to(REPOSITORY_ROOT))
    except ValueError:
        return str(path.resolve())


def _write_config(path: Path, config: dict[str, object]) -> None:
    path.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")


def _env_file_has_credential(path: Path, name: str) -> bool:
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeError):
        return False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("export "):
            stripped = stripped.removeprefix("export ").lstrip()
        key, separator, raw_value = stripped.partition("=")
        if separator and key.strip() == name:
            value = raw_value.strip().strip("'\"")
            return bool(value) and not value.startswith("replace-with-your-")
    return False


def _paths_overlap(left: Path, right: Path) -> bool:
    return left == right or left.is_relative_to(right) or right.is_relative_to(left)


def _validate_dependency_cache_paths(
    parser: argparse.ArgumentParser,
    *,
    cache_paths: tuple[Path, ...],
    jobs_dir: Path,
) -> None:
    repository = REPOSITORY_ROOT.resolve()
    home = Path.home().resolve()
    for cache_path in cache_paths:
        if _paths_overlap(cache_path, jobs_dir):
            parser.error("dependency cache must not overlap the jobs directory")
        if _paths_overlap(cache_path, repository):
            parser.error("dependency cache must not overlap the repository")
        if cache_path == home or home.is_relative_to(cache_path):
            parser.error("dependency cache must not be the home directory or its ancestor")


def main(argv: Sequence[str] | None = None) -> int:
    parser = _parser()
    args = parser.parse_args(argv)
    if (
        args.list_engines
        or args.list_presets
        or args.list_execution_profiles
        or args.list_prompts
    ):
        _print_catalog(
            engines=args.list_engines,
            presets=args.list_presets,
            executions=args.list_execution_profiles,
            prompts=args.list_prompts,
        )
        return 0
    if not args.engine:
        parser.error(
            "--engine is required unless listing engines, presets, executions, or prompts"
        )
    try:
        selected_execution_profile = _resolve_execution_profile_selection(
            args.execution_profile,
            args.allow_network,
        )
    except ValueError as error:
        parser.error(str(error))
    if args.allow_network is not None:
        legacy_flag = "--allow-network" if args.allow_network else "--no-allow-network"
        print(
            f"warning: {legacy_flag} is deprecated for Harbor evals; use "
            f"--execution-profile {selected_execution_profile}",
            file=sys.stderr,
        )

    if args.no_prompt_fragments:
        selected_prompt_fragments: tuple[str, ...] = ()
    elif args.prompt_fragments is not None:
        selected_prompt_fragments = tuple(args.prompt_fragments)
    elif args.benchmark.resolve() == DEFAULT_BENCHMARK.resolve():
        selected_prompt_fragments = ("terminal-bench",)
    else:
        selected_prompt_fragments = ()

    try:
        resolved = resolve_run(
            engine_id=args.engine,
            preset=args.preset,
            execution_profile=selected_execution_profile,
            benchmark_path=args.benchmark,
            jobs_dir=args.jobs_dir,
            max_turns=args.max_turns,
            max_tokens=args.max_tokens,
            max_usd=args.max_usd,
            dependency_cache_dir=args.cache_dependencies,
            task_name=args.task,
            prompt_fragments=selected_prompt_fragments,
        )
    except ValueError as error:
        parser.error(str(error))

    harbor = shutil.which("harbor")
    if harbor is None:
        parser.error("harbor is not installed or is not on PATH")
    environment = os.environ.copy()
    existing_pythonpath = environment.get("PYTHONPATH")
    environment["PYTHONPATH"] = (
        f"{REPOSITORY_ROOT}{os.pathsep}{existing_pythonpath}"
        if existing_pythonpath
        else str(REPOSITORY_ROOT)
    )

    if args.print_config:
        with tempfile.TemporaryDirectory(prefix="gapmeter-harbor-config-") as temporary:
            config_path = Path(temporary) / "resolved.json"
            _write_config(config_path, resolved.config)
            command = [harbor, "run", "-c", str(config_path), "--print-config"]
            return subprocess.run(command, cwd=REPOSITORY_ROOT, env=environment).returncode

    env_file = args.env_file
    if not env_file.is_absolute():
        env_file = REPOSITORY_ROOT / env_file
    if not env_file.is_file():
        parser.error(f"environment file does not exist: {env_file}")
    if not _env_file_has_credential(env_file, resolved.profile.api_key_env):
        parser.error(
            f"{env_file} does not contain a non-placeholder "
            f"{resolved.profile.api_key_env} value"
        )

    jobs_dir = resolved.jobs_dir
    if not jobs_dir.is_absolute():
        jobs_dir = REPOSITORY_ROOT / jobs_dir
    jobs_dir = jobs_dir.resolve()
    if jobs_dir.exists() and any(jobs_dir.iterdir()):
        parser.error(f"jobs directory is not empty; choose a fresh path: {jobs_dir}")
    dependency_cache_dir: Path | None = args.cache_dependencies
    dependency_python_cache_dir: Path | None = None
    if dependency_cache_dir is not None:
        dependency_cache_dir = dependency_cache_dir.expanduser().resolve()
        dependency_python_cache_dir = dependency_python_cache_path(
            dependency_cache_dir
        )
        _validate_dependency_cache_paths(
            parser,
            cache_paths=(dependency_cache_dir, dependency_python_cache_dir),
            jobs_dir=jobs_dir,
        )
        try:
            dependency_cache_dir.mkdir(parents=True, exist_ok=True)
            dependency_python_cache_dir.mkdir(parents=True, exist_ok=True)
        except OSError as error:
            parser.error(f"could not prepare dependency cache: {error}")
    jobs_dir.mkdir(parents=True, exist_ok=True)
    config_path = jobs_dir / "resolved-harbor-config.json"
    provenance_path = jobs_dir / "resolved-run-provenance.json"
    config = dict(resolved.config)
    config["jobs_dir"] = str(jobs_dir)
    _write_config(config_path, config)
    provenance = {
        **resolved.provenance,
        "jobs_dir": str(jobs_dir),
        "resolved_config_path": str(config_path),
    }
    _write_config(provenance_path, provenance)

    command = [harbor, "run", "-c", str(config_path), "--env-file", str(env_file)]
    print(f"benchmark  {_display_path(resolved.benchmark_path)}")
    print(f"engine     {resolved.profile.id} ({resolved.profile.harbor_model})")
    print(f"preset     {resolved.envelope.name}")
    print(
        f"execution  {resolved.execution.name} · agent network "
        f"{'enabled' if resolved.execution.allow_network else 'command-policy-deny'} · "
        f"canonical {str(resolved.execution.canonical).lower()}"
    )
    print(
        "prompts    "
        + (", ".join(fragment.name for fragment in resolved.prompt_fragments) or "none")
    )
    limits = config["agents"][0]["kwargs"]  # type: ignore[index]
    print(
        "limits     "
        f"{limits['max_turns']} turns · {limits['max_tokens']} max tokens/response · "
        f"${limits['max_usd']:g} stop threshold"
    )
    print(f"api key    {resolved.profile.api_key_env} from {_display_path(env_file)}")
    print(
        "cache      "
        + (
            f"{DEPENDENCY_CACHE_SHARED_WRITABLE_LOCAL} · "
            f"{dependency_cache_dir} -> {DEPENDENCY_CACHE_CONTAINER_PATH}; "
            f"{dependency_python_cache_dir} -> "
            f"{DEPENDENCY_PYTHON_CONTAINER_PATH}"
            if dependency_cache_dir is not None
            else "disabled · canonical"
        )
    )
    print(f"jobs       {_display_path(jobs_dir)}")
    print(f"config     {_display_path(config_path)}")
    print(f"provenance {_display_path(provenance_path)}")
    print(f"command    PYTHONPATH={shlex.quote(str(REPOSITORY_ROOT))} {shlex.join(command)}")
    sys.stdout.flush()

    completed = subprocess.run(command, cwd=REPOSITORY_ROOT, env=environment)
    analysis_status = 0
    if args.analyze:
        print("\nFast analysis\n")
        analysis_status = subprocess.run(
            [sys.executable, "-m", "evals.harbor.failure_brief", str(jobs_dir)],
            cwd=REPOSITORY_ROOT,
            env=environment,
        ).returncode
    return completed.returncode or analysis_status


if __name__ == "__main__":
    raise SystemExit(main())
