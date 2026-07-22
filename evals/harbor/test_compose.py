from __future__ import annotations

from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime
import io
import json
import tempfile
import tomllib
import unittest
from unittest.mock import patch
from pathlib import Path
from typing import Any

from harbor.models.job.config import JobConfig

from evals.harbor.compose import (
    DEFAULT_BENCHMARK,
    DEFAULT_EXECUTION_PROFILES_DIRECTORY,
    DEFAULT_PROMPTS_DIRECTORY,
    DEFAULT_PRESETS_DIRECTORY,
    DEFAULT_PROFILES_DIRECTORY,
    DEPENDENCY_CACHE_DISABLED,
    DEPENDENCY_CACHE_CONTAINER_PATH,
    DEPENDENCY_CACHE_SHARED_WRITABLE_LOCAL,
    DEPENDENCY_PYTHON_CONTAINER_PATH,
    dependency_python_cache_path,
    list_engine_profiles,
    list_execution_profiles,
    list_prompt_fragments,
    list_run_envelopes,
    load_engine_profile,
    load_execution_profile,
    load_prompt_fragment,
    load_run_envelope,
    resolve_run,
)
from evals.harbor.run import (
    DEFAULT_DEPENDENCY_CACHE_DIRECTORY,
    _env_file_has_credential,
    main as run_main,
)


DATASET_NAME = "terminal-bench/terminal-bench-2-1"
DATASET_DIGEST = "sha256:7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a"
TASK_NAME = "terminal-bench/schemelike-metacircular-eval"


def _read_json(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise AssertionError(f"Expected a JSON object in {path}")
    return value


def _read_toml(path: Path) -> dict[str, Any]:
    with path.open("rb") as source:
        return tomllib.load(source)


class StaticBenchmarkTests(unittest.TestCase):
    def test_benchmark_pins_only_the_task_and_execution_contract(self) -> None:
        raw = _read_json(DEFAULT_BENCHMARK)
        config = JobConfig.model_validate(raw)

        self.assertEqual(config.n_attempts, 1)
        self.assertEqual(config.n_concurrent_trials, 1)
        self.assertEqual(config.retry.max_retries, 0)
        self.assertEqual(raw["environment"], {"type": "docker", "delete": True})
        self.assertEqual(config.agents, [])
        self.assertNotIn("job_name", raw)
        self.assertNotIn("jobs_dir", raw)
        self.assertEqual(len(config.datasets), 1)
        self.assertEqual(config.datasets[0].name, DATASET_NAME)
        self.assertEqual(config.datasets[0].ref, DATASET_DIGEST)
        self.assertEqual(config.datasets[0].task_names, [TASK_NAME])
        self.assertEqual(config.datasets[0].n_tasks, 1)

        serialized = json.dumps(raw, sort_keys=True)
        for run_specific_key in (
            "model_name",
            "engine_id",
            "max_turns",
            "max_tokens",
            "max_usd",
            "api_key_env",
        ):
            self.assertNotIn(f'"{run_specific_key}"', serialized)


class CompositionMatrixTests(unittest.TestCase):
    def test_every_profile_composes_with_every_preset(self) -> None:
        profiles = list_engine_profiles()
        envelopes = list_run_envelopes()
        executions = list_execution_profiles()
        self.assertEqual(
            len(profiles),
            len(list(DEFAULT_PROFILES_DIRECTORY.glob("*.toml"))),
        )
        self.assertEqual(
            len(envelopes),
            len(list(DEFAULT_PRESETS_DIRECTORY.glob("*.json"))),
        )
        self.assertEqual(
            len(executions),
            len(list(DEFAULT_EXECUTION_PROFILES_DIRECTORY.glob("*.json"))),
        )
        self.assertGreater(len(profiles), 0)
        self.assertGreater(len(envelopes), 0)
        self.assertGreater(len(executions), 0)

        for profile in profiles:
            raw_profile = _read_toml(profile.path)
            for envelope in envelopes:
                raw_preset = _read_json(envelope.path)
                self.assertNotIn("allow_network", raw_preset)
                for execution in executions:
                    raw_execution = _read_json(execution.path)
                    with self.subTest(
                        engine=profile.id,
                        preset=envelope.name,
                        execution=execution.name,
                    ):
                        resolved = resolve_run(
                            engine_id=profile.id,
                            preset=envelope.name,
                            execution_profile=execution.name,
                            now=datetime(2026, 7, 20, 12, 34, 56),
                        )
                        config = JobConfig.model_validate(resolved.config)

                        self.assertEqual(len(config.agents), 1)
                        agent = config.agents[0]
                        self.assertEqual(
                            agent.import_path,
                            "evals.harbor.agent:GapmeterAgent",
                        )
                        self.assertEqual(
                            agent.model_name,
                            f'{raw_profile["provider"]}/{raw_profile["model"]}',
                        )
                        expected_tokens = (
                            raw_profile["default_max_tokens"]
                            if raw_preset["max_tokens"] == "profile"
                            else raw_preset["max_tokens"]
                        )
                        self.assertEqual(
                            agent.kwargs,
                            {
                                "engine_id": raw_profile["id"],
                                "max_turns": raw_preset["max_turns"],
                                "max_tokens": expected_tokens,
                                "max_usd": raw_preset["max_usd"],
                                "allow_network": raw_execution["allow_network"],
                            },
                        )
                        key_name = raw_profile["api_key_env"]
                        self.assertEqual(agent.env, {key_name: f"${{{key_name}}}"})
                        self.assertEqual(config.datasets[0].ref, DATASET_DIGEST)
                        self.assertEqual(config.datasets[0].task_names, [TASK_NAME])
                        self.assertIn(execution.name, config.job_name)
                        self.assertIn(execution.name, str(config.jobs_dir))
                        self.assertEqual(
                            resolved.provenance["execution"]["profile"],
                            execution.name,
                        )
                        self.assertEqual(
                            resolved.provenance["execution"]["agent_network"][
                                "allow_network"
                            ],
                            raw_execution["allow_network"],
                        )

    def test_terminal_bench_prompt_is_an_explicit_composable_agent_dimension(self) -> None:
        fragment = load_prompt_fragment("terminal-bench")
        resolved = resolve_run(
            engine_id="claude-haiku",
            preset="smoke",
            prompt_fragments=("terminal-bench",),
        )
        config = JobConfig.model_validate(resolved.config)
        configured = config.agents[0].kwargs["system_prompt_fragments"]

        self.assertEqual(resolved.prompt_fragments, (fragment,))
        self.assertEqual(
            configured,
            [
                {
                    "name": "terminal-bench",
                    "content": fragment.content,
                    "sha256": fragment.sha256,
                }
            ],
        )
        self.assertIn("do not create scratch files in `/tmp`", fragment.content)
        self.assertIn("Do not run `git status`", fragment.content)
        self.assertIn("not a production deployment", fragment.content)
        self.assertIn("create at most one", fragment.content)
        self.assertIn("do not accumulate `test_v2`", fragment.content)
        self.assertEqual(len(fragment.sha256), 64)

        without_fragment = resolve_run(engine_id="claude-haiku", preset="smoke")
        plain_agent = JobConfig.model_validate(without_fragment.config).agents[0]
        self.assertNotIn("system_prompt_fragments", plain_agent.kwargs)

    def test_prompt_catalog_matches_the_prompt_directory(self) -> None:
        self.assertEqual(
            len(list_prompt_fragments()),
            len(list(DEFAULT_PROMPTS_DIRECTORY.glob("*.md"))),
        )

    def test_explicit_run_values_override_the_preset_and_profile_default(self) -> None:
        profile = list_engine_profiles()[0]
        selected_jobs_dir = Path("jobs/custom/override-trial")
        resolved = resolve_run(
            engine_id=profile.id,
            preset="success",
            execution_profile="networked",
            jobs_dir=selected_jobs_dir,
            max_turns=7,
            max_tokens=777,
            max_usd=3.25,
        )
        config = JobConfig.model_validate(resolved.config)
        agent = config.agents[0]

        self.assertEqual(resolved.jobs_dir, selected_jobs_dir)
        self.assertEqual(config.jobs_dir, selected_jobs_dir)
        self.assertEqual(
            agent.kwargs,
            {
                "engine_id": profile.id,
                "max_turns": 7,
                "max_tokens": 777,
                "max_usd": 3.25,
                "allow_network": True,
            },
        )
        self.assertEqual(resolved.execution.name, "networked")
        self.assertFalse(resolved.provenance["canonical_environment"])

    def test_dependency_cache_is_an_opt_in_environment_dimension(self) -> None:
        with tempfile.TemporaryDirectory(prefix="gapmeter-cache-compose-test-") as temporary:
            cache_dir = Path(temporary) / "uv-cache"
            resolved = resolve_run(
                engine_id="grok-4.5",
                preset="success-responsive",
                dependency_cache_dir=cache_dir,
            )
            config = JobConfig.model_validate(resolved.config)

        self.assertEqual(
            config.environment.env,
            {
                "UV_CACHE_DIR": DEPENDENCY_CACHE_CONTAINER_PATH,
                "UV_PYTHON_INSTALL_DIR": DEPENDENCY_PYTHON_CONTAINER_PATH,
            },
        )
        self.assertEqual(
            config.environment.mounts,
            [
                {
                    "type": "bind",
                    "source": str(cache_dir.resolve()),
                    "target": DEPENDENCY_CACHE_CONTAINER_PATH,
                    "bind": {"create_host_path": False},
                },
                {
                    "type": "bind",
                    "source": str(dependency_python_cache_path(cache_dir.resolve())),
                    "target": DEPENDENCY_PYTHON_CONTAINER_PATH,
                    "bind": {"create_host_path": False},
                },
            ],
        )
        self.assertNotIn("UV_CACHE_DIR", config.agents[0].env)
        self.assertEqual(
            resolved.provenance["dependency_cache"]["mode"],
            DEPENDENCY_CACHE_SHARED_WRITABLE_LOCAL,
        )
        self.assertFalse(resolved.provenance["dependency_cache"]["canonical"])
        self.assertTrue(resolved.provenance["dependency_cache"]["writable"])
        self.assertFalse(resolved.provenance["canonical_environment"])
        self.assertIn("local-cache", config.job_name)
        self.assertIn("local-cache", str(config.jobs_dir))

    def test_default_execution_and_cache_are_canonical_and_explicit(self) -> None:
        resolved = resolve_run(engine_id="claude-haiku", preset="smoke")

        self.assertEqual(resolved.execution.name, "contained")
        self.assertEqual(
            resolved.provenance["execution"]["agent_network"],
            {
                "allow_network": False,
                "mode": "command-policy-deny",
                "enforcement": "gapmeter-command-policy",
                "container_egress": {
                    "status": "unknown-to-gapmeter",
                    "policy_source": "harbor-task-environment",
                    "controlled_by_gapmeter": False,
                },
            },
        )
        self.assertEqual(
            resolved.provenance["dependency_cache"]["mode"],
            DEPENDENCY_CACHE_DISABLED,
        )
        self.assertTrue(resolved.provenance["canonical_environment"])

    def test_default_shared_cache_name_does_not_claim_a_container_architecture(self) -> None:
        self.assertEqual(
            DEFAULT_DEPENDENCY_CACHE_DIRECTORY.name,
            "gapmeter-uv-shared-local",
        )
        self.assertNotIn("amd64", str(DEFAULT_DEPENDENCY_CACHE_DIRECTORY))
        self.assertNotIn("arm64", str(DEFAULT_DEPENDENCY_CACHE_DIRECTORY))

    def test_task_override_retains_the_pinned_dataset(self) -> None:
        profile = list_engine_profiles()[0]
        resolved = resolve_run(
            engine_id=profile.id,
            preset="smoke",
            task_name="terminal-bench/a-harder-task",
            now=datetime(2026, 7, 20, 12, 34, 56),
        )
        config = JobConfig.model_validate(resolved.config)

        self.assertEqual(config.datasets[0].ref, DATASET_DIGEST)
        self.assertEqual(config.datasets[0].task_names, ["terminal-bench/a-harder-task"])
        self.assertIn("a-harder-task", config.job_name)
        self.assertIn("a-harder-task", str(config.jobs_dir))

    def test_credential_preflight_accepts_only_a_selected_real_value(self) -> None:
        with tempfile.TemporaryDirectory(prefix="gapmeter-env-test-") as temporary:
            path = Path(temporary) / ".env"
            path.write_text(
                "\n".join(
                    [
                        "ANTHROPIC_API_KEY=replace-with-your-anthropic-api-key",
                        "export MOONSHOT_API_KEY='real-test-value'",
                        "",
                    ]
                ),
                encoding="utf-8",
            )

            self.assertFalse(_env_file_has_credential(path, "ANTHROPIC_API_KEY"))
            self.assertTrue(_env_file_has_credential(path, "MOONSHOT_API_KEY"))
            self.assertFalse(_env_file_has_credential(path, "ZAI_API_KEY"))

    def test_runner_persists_the_resolved_config_and_launches_harbor_without_a_shell(self) -> None:
        with tempfile.TemporaryDirectory(prefix="gapmeter-runner-test-") as temporary:
            root = Path(temporary)
            jobs_dir = root / "jobs"
            env_file = root / ".env"
            env_file.write_text("ANTHROPIC_API_KEY=test-value\n", encoding="utf-8")
            output = io.StringIO()

            with (
                patch("evals.harbor.run.shutil.which", return_value="/test/bin/harbor"),
                patch("evals.harbor.run.subprocess.run") as execute,
            ):
                execute.return_value.returncode = 0
                with redirect_stdout(output):
                    status = run_main(
                        [
                            "--engine",
                            "claude-sonnet",
                            "--preset",
                            "success",
                            "--execution-profile",
                            "networked",
                            "--jobs-dir",
                            str(jobs_dir),
                            "--env-file",
                            str(env_file),
                        ]
                    )

            self.assertEqual(status, 0)
            resolved_path = jobs_dir / "resolved-harbor-config.json"
            resolved = _read_json(resolved_path)
            provenance = _read_json(jobs_dir / "resolved-run-provenance.json")
            self.assertEqual(
                resolved["agents"][0]["model_name"],
                "anthropic/claude-sonnet-5",
            )
            self.assertEqual(
                [
                    fragment["name"]
                    for fragment in resolved["agents"][0]["kwargs"]["system_prompt_fragments"]
                ],
                ["terminal-bench"],
            )
            self.assertTrue(resolved["agents"][0]["kwargs"]["allow_network"])
            self.assertEqual(provenance["execution"]["profile"], "networked")
            self.assertEqual(
                provenance["dependency_cache"]["mode"],
                DEPENDENCY_CACHE_DISABLED,
            )
            self.assertFalse(provenance["canonical_environment"])
            self.assertEqual(provenance["jobs_dir"], str(jobs_dir.resolve()))
            self.assertIn("execution  networked", output.getvalue())
            self.assertIn("provenance ", output.getvalue())
            command = execute.call_args.args[0]
            self.assertEqual(
                command,
                [
                    "/test/bin/harbor",
                    "run",
                    "-c",
                    str(resolved_path.resolve()),
                    "--env-file",
                    str(env_file),
                ],
            )

    def test_runner_maps_deprecated_network_flags_to_execution_profiles(self) -> None:
        cases = (
            ("--allow-network", "networked", True),
            ("--no-allow-network", "contained", False),
        )
        for flag, expected_profile, expected_network in cases:
            with (
                self.subTest(flag=flag),
                tempfile.TemporaryDirectory(
                    prefix="gapmeter-runner-network-alias-test-"
                ) as temporary,
            ):
                root = Path(temporary)
                jobs_dir = root / "jobs"
                env_file = root / ".env"
                env_file.write_text(
                    "ANTHROPIC_API_KEY=test-value\n",
                    encoding="utf-8",
                )
                warnings = io.StringIO()

                with (
                    patch(
                        "evals.harbor.run.shutil.which",
                        return_value="/test/bin/harbor",
                    ),
                    patch("evals.harbor.run.subprocess.run") as execute,
                    redirect_stderr(warnings),
                    redirect_stdout(io.StringIO()),
                ):
                    execute.return_value.returncode = 0
                    status = run_main(
                        [
                            "--engine",
                            "claude-haiku",
                            "--preset",
                            "smoke",
                            flag,
                            "--jobs-dir",
                            str(jobs_dir),
                            "--env-file",
                            str(env_file),
                        ]
                    )

                self.assertEqual(status, 0)
                config = _read_json(jobs_dir / "resolved-harbor-config.json")
                provenance = _read_json(jobs_dir / "resolved-run-provenance.json")
                self.assertEqual(
                    config["agents"][0]["kwargs"]["allow_network"],
                    expected_network,
                )
                self.assertEqual(
                    provenance["execution"]["profile"],
                    expected_profile,
                )
                self.assertIn("deprecated", warnings.getvalue())
                self.assertIn(
                    f"--execution-profile {expected_profile}",
                    warnings.getvalue(),
                )

    def test_runner_rejects_conflicting_network_alias_and_execution_profile(self) -> None:
        conflicts = (
            ("contained", "--allow-network"),
            ("networked", "--no-allow-network"),
        )
        for profile, flag in conflicts:
            with (
                self.subTest(profile=profile, flag=flag),
                patch("evals.harbor.run.shutil.which") as locate_harbor,
                redirect_stderr(io.StringIO()),
                redirect_stdout(io.StringIO()),
                self.assertRaises(SystemExit),
            ):
                run_main(
                    [
                        "--engine",
                        "claude-haiku",
                        "--execution-profile",
                        profile,
                        flag,
                        "--print-config",
                    ]
                )

            locate_harbor.assert_not_called()

    def test_runner_creates_and_records_the_selected_dependency_cache(self) -> None:
        with tempfile.TemporaryDirectory(prefix="gapmeter-runner-cache-test-") as temporary:
            root = Path(temporary)
            jobs_dir = root / "jobs"
            cache_dir = root / "cache" / "uv"
            env_file = root / ".env"
            env_file.write_text("XAI_API_KEY=test-value\n", encoding="utf-8")
            output = io.StringIO()

            with (
                patch("evals.harbor.run.shutil.which", return_value="/test/bin/harbor"),
                patch("evals.harbor.run.subprocess.run") as execute,
            ):
                execute.return_value.returncode = 0
                with redirect_stdout(output):
                    status = run_main(
                        [
                            "--engine",
                            "grok-4.5",
                            "--preset",
                            "success-responsive",
                            "--jobs-dir",
                            str(jobs_dir),
                            "--env-file",
                            str(env_file),
                            "--cache-dependencies",
                            str(cache_dir),
                        ]
                    )

            self.assertEqual(status, 0)
            self.assertTrue(cache_dir.is_dir())
            self.assertTrue(dependency_python_cache_path(cache_dir).is_dir())
            resolved = _read_json(jobs_dir / "resolved-harbor-config.json")
            provenance = _read_json(jobs_dir / "resolved-run-provenance.json")
            self.assertEqual(
                resolved["environment"]["env"],
                {
                    "UV_CACHE_DIR": DEPENDENCY_CACHE_CONTAINER_PATH,
                    "UV_PYTHON_INSTALL_DIR": DEPENDENCY_PYTHON_CONTAINER_PATH,
                },
            )
            self.assertEqual(
                resolved["environment"]["mounts"],
                [
                    {
                        "type": "bind",
                        "source": str(cache_dir.resolve()),
                        "target": DEPENDENCY_CACHE_CONTAINER_PATH,
                        "bind": {"create_host_path": False},
                    },
                    {
                        "type": "bind",
                        "source": str(
                            dependency_python_cache_path(cache_dir.resolve())
                        ),
                        "target": DEPENDENCY_PYTHON_CONTAINER_PATH,
                        "bind": {"create_host_path": False},
                    }
                ],
            )
            self.assertEqual(
                provenance["dependency_cache"]["mode"],
                DEPENDENCY_CACHE_SHARED_WRITABLE_LOCAL,
            )
            self.assertFalse(provenance["dependency_cache"]["canonical"])
            self.assertFalse(provenance["canonical_environment"])
            self.assertIn(
                DEPENDENCY_CACHE_SHARED_WRITABLE_LOCAL,
                output.getvalue(),
            )

    def test_runner_rejects_a_dependency_cache_path_that_is_a_file(self) -> None:
        with tempfile.TemporaryDirectory(prefix="gapmeter-runner-cache-file-test-") as temporary:
            root = Path(temporary)
            cache_path = root / "not-a-directory"
            cache_path.write_text("occupied\n", encoding="utf-8")
            env_file = root / ".env"
            env_file.write_text("XAI_API_KEY=test-value\n", encoding="utf-8")

            with (
                patch("evals.harbor.run.shutil.which", return_value="/test/bin/harbor"),
                patch("evals.harbor.run.subprocess.run") as execute,
                redirect_stderr(io.StringIO()),
                redirect_stdout(io.StringIO()),
                self.assertRaises(SystemExit),
            ):
                run_main(
                    [
                        "--engine",
                        "grok-4.5",
                        "--env-file",
                        str(env_file),
                        "--jobs-dir",
                        str(root / "jobs"),
                        "--cache-dependencies",
                        str(cache_path),
                    ]
                )

            execute.assert_not_called()

    def test_runner_rejects_dependency_cache_overlap_with_jobs(self) -> None:
        with tempfile.TemporaryDirectory(prefix="gapmeter-runner-cache-overlap-") as temporary:
            root = Path(temporary)
            jobs_dir = root / "jobs"
            env_file = root / ".env"
            env_file.write_text("XAI_API_KEY=test-value\n", encoding="utf-8")

            for name, cache_path in (
                ("equal", jobs_dir),
                ("cache-inside-jobs", jobs_dir / "cache"),
                ("jobs-inside-cache", root),
            ):
                with (
                    self.subTest(case=name),
                    patch("evals.harbor.run.shutil.which", return_value="/test/bin/harbor"),
                    patch("evals.harbor.run.subprocess.run") as execute,
                    redirect_stderr(io.StringIO()),
                    redirect_stdout(io.StringIO()),
                    self.assertRaises(SystemExit),
                ):
                    run_main(
                        [
                            "--engine",
                            "grok-4.5",
                            "--env-file",
                            str(env_file),
                            "--jobs-dir",
                            str(jobs_dir),
                            "--cache-dependencies",
                            str(cache_path),
                        ]
                    )

                execute.assert_not_called()
                self.assertFalse(jobs_dir.exists())

    def test_runner_can_remove_terminal_bench_prompt_fragments(self) -> None:
        with tempfile.TemporaryDirectory(prefix="gapmeter-runner-no-prompt-test-") as temporary:
            root = Path(temporary)
            jobs_dir = root / "jobs"
            env_file = root / ".env"
            env_file.write_text("ANTHROPIC_API_KEY=test-value\n", encoding="utf-8")

            with (
                patch("evals.harbor.run.shutil.which", return_value="/test/bin/harbor"),
                patch("evals.harbor.run.subprocess.run") as execute,
            ):
                execute.return_value.returncode = 0
                with redirect_stdout(io.StringIO()):
                    status = run_main(
                        [
                            "--engine",
                            "claude-haiku",
                            "--preset",
                            "smoke",
                            "--jobs-dir",
                            str(jobs_dir),
                            "--env-file",
                            str(env_file),
                            "--no-prompt-fragments",
                        ]
                    )

            self.assertEqual(status, 0)
            resolved = _read_json(jobs_dir / "resolved-harbor-config.json")
            self.assertNotIn(
                "system_prompt_fragments",
                resolved["agents"][0]["kwargs"],
            )


class InvalidCompositionInputTests(unittest.TestCase):
    def test_rejects_unsafe_or_missing_composition_names(self) -> None:
        with self.assertRaisesRegex(ValueError, "engine id contains unsupported"):
            load_engine_profile("../secret")
        with self.assertRaisesRegex(ValueError, "Could not read engine profile"):
            load_engine_profile("not-installed")
        with self.assertRaisesRegex(ValueError, "preset contains unsupported"):
            load_run_envelope("../success")
        with self.assertRaisesRegex(ValueError, "Could not read run preset"):
            load_run_envelope("not-installed")
        with self.assertRaisesRegex(ValueError, "execution profile name contains unsupported"):
            load_execution_profile("../networked")
        with self.assertRaisesRegex(ValueError, "Could not read execution profile"):
            load_execution_profile("not-installed")
        with self.assertRaisesRegex(ValueError, "prompt fragment name contains unsupported"):
            load_prompt_fragment("../secret")
        with self.assertRaisesRegex(ValueError, "Could not read prompt fragment"):
            load_prompt_fragment("not-installed")

    def test_rejects_duplicate_prompt_fragments(self) -> None:
        with self.assertRaisesRegex(ValueError, "prompt fragment names must be unique"):
            resolve_run(
                engine_id="claude-haiku",
                preset="smoke",
                prompt_fragments=("terminal-bench", "terminal-bench"),
            )

    def test_rejects_invalid_run_overrides(self) -> None:
        engine_id = list_engine_profiles()[0].id
        invalid_cases: tuple[tuple[str, dict[str, Any], str], ...] = (
            ("turns", {"max_turns": 0}, "max_turns must be a positive integer"),
            ("tokens", {"max_tokens": 0}, "max_tokens must be a positive integer"),
            ("usd", {"max_usd": -0.01}, "max_usd must be a finite non-negative number"),
        )
        for name, overrides, message in invalid_cases:
            with self.subTest(case=name), self.assertRaisesRegex(ValueError, message):
                resolve_run(engine_id=engine_id, preset="smoke", **overrides)

    def test_rejects_a_benchmark_that_selects_an_agent(self) -> None:
        engine_id = list_engine_profiles()[0].id
        with tempfile.TemporaryDirectory(prefix="gapmeter-benchmark-test-") as temporary:
            path = Path(temporary) / "benchmark.json"
            raw = _read_json(DEFAULT_BENCHMARK)
            raw["agents"] = [{"name": "oracle"}]
            path.write_text(json.dumps(raw), encoding="utf-8")

            with self.assertRaisesRegex(ValueError, "agents must be an empty list"):
                resolve_run(
                    engine_id=engine_id,
                    preset="smoke",
                    benchmark_path=path,
                )

    def test_rejects_malformed_profile_preset_and_execution_files(self) -> None:
        with tempfile.TemporaryDirectory(prefix="gapmeter-compose-test-") as temporary:
            root = Path(temporary)
            profiles = root / "profiles"
            presets = root / "presets"
            executions = root / "executions"
            profiles.mkdir()
            presets.mkdir()
            executions.mkdir()

            (profiles / "bad.toml").write_text(
                "\n".join(
                    [
                        'id = "bad"',
                        'provider = "bad"',
                        'adapter = "openai"',
                        'model = "model"',
                        'api_key_env = "INVALID-NAME"',
                        "default_max_tokens = 1",
                        "",
                    ]
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "not a valid environment variable"):
                load_engine_profile("bad", profiles)

            (presets / "bad.json").write_text(
                json.dumps(
                    {
                        "schema_version": 2,
                        "name": "bad",
                        "max_turns": 1,
                        "max_tokens": "profile",
                        "max_usd": 0,
                        "allow_network": False,
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "must not define allow_network"):
                load_run_envelope("bad", presets)

            (executions / "bad.json").write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "name": "bad",
                        "allow_network": "false",
                        "canonical": False,
                        "description": "bad execution profile",
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "allow_network must be true or false"):
                load_execution_profile("bad", executions)

            (executions / "networked-canonical.json").write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "name": "networked-canonical",
                        "allow_network": True,
                        "canonical": True,
                        "description": "invalid canonical network profile",
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(
                ValueError,
                "allow_network=true must set canonical=false",
            ):
                load_execution_profile("networked-canonical", executions)


if __name__ == "__main__":
    unittest.main()
