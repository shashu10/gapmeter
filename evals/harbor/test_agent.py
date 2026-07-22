from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
import subprocess
import tempfile
import unittest
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from harbor.agents.installed.base import AgentAuthenticationError, NonZeroAgentExitCodeError
from harbor.models.agent.context import AgentContext

from evals.harbor.agent import GapmeterAgent
from evals.harbor.inspect_result import inspect_document, inspect_result, resolve_result_path


@dataclass
class FakeExecResult:
    return_code: int = 0
    stdout: str = ""
    stderr: str = ""


class FakeEnvironment:
    def __init__(self, launcher_exit: int = 0, architecture: str = "x86_64") -> None:
        self.launcher_exit = launcher_exit
        self.architecture = architecture
        self.uploads: list[tuple[Path, str]] = []
        self.commands: list[dict[str, Any]] = []
        self.default_user: str | int | None = None
        self._exec_env_overlays: list[dict[str, str]] = []

    @contextmanager
    def scoped_exec_env(self, env: dict[str, str]):
        self._exec_env_overlays.append(dict(env))
        try:
            yield
        finally:
            self._exec_env_overlays.pop()

    async def upload_file(self, source_path: Path | str, target_path: str) -> None:
        self.uploads.append((Path(source_path), target_path))

    async def exec(
        self,
        command: str,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        timeout_sec: int | None = None,
        user: str | int | None = None,
    ) -> FakeExecResult:
        effective_env = dict(env or {})
        for overlay in self._exec_env_overlays:
            effective_env.update(overlay)
        self.commands.append(
            {"command": command, "cwd": cwd, "env": effective_env, "timeout_sec": timeout_sec, "user": user}
        )
        if command == "uname -m":
            return FakeExecResult(stdout=f"{self.architecture}\n")
        return FakeExecResult(
            return_code=self.launcher_exit if command == "/installed-agent/run-gapmeter.sh" else 0
        )


class AdapterFixture:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.artifacts = root / "dist"
        self.binary = self.artifacts / "linux-x64" / "gapmeter"
        self.manifest = self.artifacts / "linux-x64" / "manifest.json"
        self.uv_binary = self.artifacts / "linux-x64" / "uv"
        self.uv_manifest = self.artifacts / "linux-x64" / "uv-manifest.json"
        self.arm_binary = self.artifacts / "linux-arm64" / "gapmeter"
        self.arm_manifest = self.artifacts / "linux-arm64" / "manifest.json"
        self.arm_uv_binary = self.artifacts / "linux-arm64" / "uv"
        self.arm_uv_manifest = self.artifacts / "linux-arm64" / "uv-manifest.json"
        self.profiles = root / "profiles"
        self.profile = self.profiles / "claude-haiku.toml"
        self.logs = root / "logs"
        self._write_artifact(
            self.binary,
            self.manifest,
            content=b"fixture x86-64 linux executable",
            target="bun-linux-x64",
            architecture="x86_64",
        )
        self._write_uv_artifact(
            self.uv_binary,
            self.uv_manifest,
            content=b"fixture x86-64 uv executable",
            target="x86_64-unknown-linux-gnu",
            architecture="x86_64",
            archive_sha256="66ad1822dd9cf96694b95c24f25bc05cff417a65351464da01682a91796d1f2b",
        )
        self._write_artifact(
            self.arm_binary,
            self.arm_manifest,
            content=b"fixture aarch64 linux executable",
            target="bun-linux-arm64",
            architecture="aarch64",
        )
        self._write_uv_artifact(
            self.arm_uv_binary,
            self.arm_uv_manifest,
            content=b"fixture aarch64 uv executable",
            target="aarch64-unknown-linux-gnu",
            architecture="aarch64",
            archive_sha256="382c342735ff29f8ba4574d88e39bca798bcbac50bff6742710ca9cd8143e7d2",
        )
        self.profiles.mkdir()
        self.set_api_key_environment("ANTHROPIC_API_KEY")

    def _write_artifact(
        self,
        binary: Path,
        manifest: Path,
        *,
        content: bytes,
        target: str,
        architecture: str,
    ) -> None:
        binary.parent.mkdir(parents=True, exist_ok=True)
        binary.write_bytes(content)
        digest = hashlib.sha256(content).hexdigest()
        manifest.write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "artifact": "gapmeter",
                    "sha256": digest,
                    "target": target,
                    "platform": "linux",
                    "architecture": architecture,
                    "libc": "glibc",
                    "bunVersion": "1.3.14",
                    "packageVersion": "0.1.0",
                    "git": {"commit": "a" * 40, "tree": "b" * 40, "dirty": False},
                }
            ),
            encoding="utf-8",
        )

    def set_api_key_environment(self, name: str) -> None:
        self.profile.write_text(
            '\n'.join(
                [
                    'id = "claude-haiku"',
                    'provider = "anthropic"',
                    'adapter = "anthropic"',
                    'model = "claude-haiku-4-5-20251001"',
                    f'api_key_env = "{name}"',
                    '',
                ]
            ),
            encoding="utf-8",
        )

    def _write_uv_artifact(
        self,
        binary: Path,
        manifest: Path,
        *,
        content: bytes,
        target: str,
        architecture: str,
        archive_sha256: str,
    ) -> None:
        binary.write_bytes(content)
        digest = hashlib.sha256(content).hexdigest()
        manifest.write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "artifact": "uv",
                    "version": "0.9.28",
                    "sha256": digest,
                    "target": target,
                    "platform": "linux",
                    "architecture": architecture,
                    "libc": "glibc",
                    "source": {
                        "url": f"https://github.com/astral-sh/uv/releases/download/0.9.28/uv-{target}.tar.gz",
                        "archiveSha256": archive_sha256,
                    },
                }
            ),
            encoding="utf-8",
        )

    def agent(self, *, auto_artifacts: bool = False, **overrides: Any) -> GapmeterAgent:
        options: dict[str, Any] = {
            "logs_dir": self.logs,
            "model_name": "anthropic/claude-haiku-4-5-20251001",
            "engine_id": "claude-haiku",
            "max_turns": "16",
            "max_tokens": "4096",
            "max_usd": "0.15",
            "profiles_directory": self.profiles,
            "extra_env": {"ANTHROPIC_API_KEY": "test-secret-must-not-be-logged"},
        }
        if auto_artifacts:
            options["artifacts_directory"] = self.artifacts
        else:
            options["binary_path"] = self.binary
            options["manifest_path"] = self.manifest
        options.update(overrides)
        return GapmeterAgent(**options)


class GapmeterAgentTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="gapmeter-harbor-test-")
        self.fixture = AdapterFixture(Path(self.temporary.name))

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def test_validates_model_and_binary_provenance(self) -> None:
        agent = self.fixture.agent()
        self.assertEqual(agent.name(), "gapmeter")
        artifact_digest = hashlib.sha256(
            "\n".join(
                [
                    f"x86_64:gapmeter:{hashlib.sha256(self.fixture.binary.read_bytes()).hexdigest()}",
                    f"x86_64:uv:{hashlib.sha256(self.fixture.uv_binary.read_bytes()).hexdigest()}",
                ]
            ).encode("utf-8")
        ).hexdigest()
        self.assertEqual(agent.version(), f"0.1.0+{'a' * 12}.{artifact_digest[:12]}")

        with self.assertRaisesRegex(ValueError, "does not match profile model"):
            self.fixture.agent(model_name="anthropic/not-the-profile-model")

        original_binary = self.fixture.binary.read_bytes()
        self.fixture.binary.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "does not match its build manifest"):
            self.fixture.agent()

        self.fixture.binary.write_bytes(original_binary)
        self.fixture.uv_binary.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "uv executable does not match its build manifest"):
            self.fixture.agent()

    def test_distinguishes_provider_provenance_from_wire_adapter(self) -> None:
        self.fixture.profile.write_text(
            "\n".join(
                [
                    'id = "claude-haiku"',
                    'provider = "moonshot"',
                    'adapter = "openai"',
                    'model = "kimi-k3"',
                    'api_key_env = "ANTHROPIC_API_KEY"',
                    "",
                ]
            ),
            encoding="utf-8",
        )
        agent = self.fixture.agent(model_name="moonshot/kimi-k3")
        self.assertEqual(agent.profile_provider, "moonshot")
        self.assertEqual(agent.profile_adapter, "openai")

        with self.assertRaisesRegex(ValueError, "does not match profile provider"):
            self.fixture.agent(model_name="openai/kimi-k3")

    async def test_installs_static_artifacts_and_verifies_the_digest(self) -> None:
        agent = self.fixture.agent()
        environment = FakeEnvironment()
        with environment.scoped_exec_env(
            {"ANTHROPIC_API_KEY": "test-secret-must-not-be-logged"}
        ):
            await agent.install(environment)  # type: ignore[arg-type]

        targets = {target for _, target in environment.uploads}
        self.assertEqual(
            targets,
            {
                "/installed-agent/gapmeter",
                "/installed-agent/build-manifest.json",
                "/installed-agent/libexec/uv-real",
                "/installed-agent/uv-manifest.json",
                "/installed-agent/bin/uv",
                "/installed-agent/run-gapmeter.sh",
                "/installed-agent/install-runtime.sh",
                "/installed-agent/profiles/claude-haiku.toml",
            },
        )
        commands = "\n".join(item["command"] for item in environment.commands)
        self.assertIn("/installed-agent/install-runtime.sh", commands)
        self.assertIn("unset ANTHROPIC_API_KEY", commands)
        self.assertIn("GAPMETER_UV_PATH=/installed-agent/libexec/uv-real", commands)
        self.assertIn("GAPMETER_UV_SHA256=", commands)
        self.assertIn("sha256sum /installed-agent/gapmeter", commands)
        self.assertIn("/installed-agent/gapmeter --version", commands)
        self.assertIn("sha256sum /installed-agent/libexec/uv-real", commands)
        self.assertIn("/installed-agent/libexec/uv-real --version", commands)
        serialized = json.dumps(environment.commands)
        self.assertNotIn("test-secret-must-not-be-logged", serialized)
        self.assertTrue(
            all(
                command["env"].get("ANTHROPIC_API_KEY") == ""
                for command in environment.commands
            )
        )

    async def test_auto_selects_the_binary_matching_the_container_architecture(self) -> None:
        arm_agent = self.fixture.agent(auto_artifacts=True)
        arm_environment = FakeEnvironment(architecture="arm64")
        await arm_agent.install(arm_environment)  # type: ignore[arg-type]
        arm_upload = next(source for source, target in arm_environment.uploads if target == "/installed-agent/gapmeter")
        arm_uv_upload = next(
            source
            for source, target in arm_environment.uploads
            if target == "/installed-agent/libexec/uv-real"
        )
        self.assertEqual(arm_upload, self.fixture.arm_binary.resolve())
        self.assertEqual(arm_uv_upload, self.fixture.arm_uv_binary.resolve())
        self.assertEqual(arm_agent.build_manifest["architecture"], "aarch64")

        x64_agent = self.fixture.agent(auto_artifacts=True)
        x64_environment = FakeEnvironment(architecture="amd64")
        await x64_agent.install(x64_environment)  # type: ignore[arg-type]
        x64_upload = next(source for source, target in x64_environment.uploads if target == "/installed-agent/gapmeter")
        x64_uv_upload = next(
            source
            for source, target in x64_environment.uploads
            if target == "/installed-agent/libexec/uv-real"
        )
        self.assertEqual(x64_upload, self.fixture.binary.resolve())
        self.assertEqual(x64_uv_upload, self.fixture.uv_binary.resolve())
        self.assertEqual(x64_agent.build_manifest["architecture"], "x86_64")

    async def test_rejects_an_unsupported_container_architecture(self) -> None:
        agent = self.fixture.agent(auto_artifacts=True)
        with self.assertRaisesRegex(RuntimeError, "Unsupported Harbor task container architecture"):
            await agent.install(FakeEnvironment(architecture="riscv64"))  # type: ignore[arg-type]

    async def test_passes_instruction_by_file_and_never_puts_secret_in_command_or_explicit_env(self) -> None:
        agent = self.fixture.agent()
        environment = FakeEnvironment(launcher_exit=3)
        instruction = "--pretend-option $(touch /tmp/must-not-run)\nsecond line"
        await agent.run(instruction, environment, AgentContext())  # type: ignore[arg-type]

        uploaded_instruction = next(
            source for source, target in environment.uploads if target == "/installed-agent/instruction.md"
        )
        self.assertEqual(uploaded_instruction.read_text(encoding="utf-8"), instruction)
        launcher = environment.commands[-1]
        self.assertEqual(launcher["command"], "/installed-agent/run-gapmeter.sh")
        self.assertEqual(launcher["cwd"], "/app")
        self.assertEqual(launcher["env"]["GAPMETER_HARBOR_ENGINE"], "claude-haiku")
        self.assertEqual(launcher["env"]["GAPMETER_HARBOR_MAX_TURNS"], "16")
        self.assertEqual(launcher["env"]["GAPMETER_HARBOR_MAX_TOKENS"], "4096")
        self.assertEqual(float(launcher["env"]["GAPMETER_HARBOR_MAX_USD"]), 0.15)
        self.assertEqual(launcher["env"]["GAPMETER_HARBOR_API_KEY_ENV"], "ANTHROPIC_API_KEY")
        serialized = json.dumps(environment.commands)
        self.assertNotIn(instruction, serialized)
        self.assertNotIn("test-secret-must-not-be-logged", serialized)

    async def test_omits_the_token_override_when_the_profile_should_supply_it(self) -> None:
        agent = self.fixture.agent(max_tokens=None)
        environment = FakeEnvironment()
        await agent.run("task", environment, AgentContext())  # type: ignore[arg-type]

        launcher = environment.commands[-1]
        self.assertNotIn("GAPMETER_HARBOR_MAX_TOKENS", launcher["env"])

    async def test_stages_composed_system_prompt_fragments_as_data_not_shell_source(self) -> None:
        content = "Stay in /app.\nDo not inspect Git."
        digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
        agent = self.fixture.agent(
            system_prompt_fragments=[
                {"name": "terminal-bench", "content": content, "sha256": digest}
            ]
        )
        environment = FakeEnvironment()
        await agent.run("task", environment, AgentContext())  # type: ignore[arg-type]

        uploaded = next(
            source
            for source, target in environment.uploads
            if target == "/installed-agent/system-prompt-fragments.md"
        )
        self.assertEqual(uploaded.read_text(encoding="utf-8"), content + "\n")
        launcher = environment.commands[-1]
        self.assertNotIn(content, launcher["command"])
        self.assertNotIn(content, json.dumps(launcher["env"]))

        with self.assertRaisesRegex(ValueError, "sha256 does not match"):
            self.fixture.agent(
                system_prompt_fragments=[
                    {"name": "terminal-bench", "content": content, "sha256": "0" * 64}
                ]
            )

    async def test_rejects_launcher_infrastructure_failure(self) -> None:
        agent = self.fixture.agent()
        environment = FakeEnvironment(launcher_exit=70)
        with self.assertRaisesRegex(NonZeroAgentExitCodeError, "exit 70"):
            await agent.run("task", environment, AgentContext())  # type: ignore[arg-type]

    async def test_reports_a_missing_provider_key_as_a_harbor_agent_error(self) -> None:
        agent = self.fixture.agent(extra_env={})
        with self.assertRaisesRegex(AgentAuthenticationError, "ANTHROPIC_API_KEY is required"):
            await agent.run("task", FakeEnvironment(), AgentContext())  # type: ignore[arg-type]

    async def test_scrubs_a_profile_defined_provider_key_name_from_git_children(self) -> None:
        self.fixture.set_api_key_environment("CUSTOM_PROVIDER_TOKEN")
        agent = self.fixture.agent(
            extra_env={"CUSTOM_PROVIDER_TOKEN": "custom-secret-must-not-be-logged"}
        )
        environment = FakeEnvironment()
        await agent.run("task", environment, AgentContext())  # type: ignore[arg-type]
        launcher = environment.commands[-1]
        self.assertEqual(
            launcher["env"]["GAPMETER_HARBOR_API_KEY_ENV"],
            "CUSTOM_PROVIDER_TOKEN",
        )
        self.assertNotIn("custom-secret-must-not-be-logged", json.dumps(environment.commands))

        launcher_source = (Path(__file__).parent / "run-gapmeter.sh").read_text(encoding="utf-8")
        self.assertIn('unset "${GAPMETER_HARBOR_API_KEY_ENV}"', launcher_source)

        self.fixture.set_api_key_environment("INVALID-NAME")
        with self.assertRaisesRegex(ValueError, "valid environment variable name"):
            self.fixture.agent(extra_env={"INVALID-NAME": "secret"})

    def test_maps_gapmeter_summary_to_harbor_context(self) -> None:
        agent = self.fixture.agent()
        self.fixture.logs.mkdir()
        (self.fixture.logs / "summary.json").write_text(
            json.dumps(
                {
                    "runId": "01KTEST",
                    "status": "completed",
                    "turns": 4,
                    "engine": "claude-haiku",
                    "model": "claude-haiku-4-5-20251001",
                    "tracePath": "/logs/agent/gapmeter/traces/01KTEST.jsonl",
                    "toolCalls": 3,
                    "inputTokens": 100,
                    "cacheReadTokens": 25,
                    "outputTokens": 10,
                    "costUsd": 0.0125,
                }
            ),
            encoding="utf-8",
        )
        (self.fixture.logs / "run-status.json").write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "gapmeterExitCode": 0,
                    "adapterExitCode": 0,
                    "artifactsComplete": True,
                }
            ),
            encoding="utf-8",
        )
        context = AgentContext()
        agent.populate_context_post_run(context)

        self.assertEqual(context.n_input_tokens, 125)
        self.assertEqual(context.n_cache_tokens, 25)
        self.assertEqual(context.n_output_tokens, 10)
        self.assertEqual(context.cost_usd, 0.0125)
        self.assertEqual(context.metadata["gapmeter"]["runId"], "01KTEST")  # type: ignore[index]
        self.assertTrue(context.metadata["gapmeter"]["artifactsComplete"])  # type: ignore[index]
        self.assertEqual(context.metadata["gapmeter"]["runtimeManifest"], "runtime.json")  # type: ignore[index]
        self.assertEqual(context.metadata["gapmeter"]["uvManifest"], "uv-manifest.json")  # type: ignore[index]
        self.assertEqual(context.metadata["gapmeter"]["uvVersion"], "0.9.28")  # type: ignore[index]
        self.assertEqual(
            context.metadata["gapmeter"]["uvSha256"],  # type: ignore[index]
            hashlib.sha256(self.fixture.uv_binary.read_bytes()).hexdigest(),
        )

    def test_incomplete_failure_logs_do_not_invent_accounting_or_mask_the_launch_error(self) -> None:
        agent = self.fixture.agent()
        context = AgentContext()
        with self.assertLogs(level="ERROR") as captured:
            agent.populate_context_post_run(context)
        self.assertIn("Could not populate Gapmeter accounting", "\n".join(captured.output))
        self.assertIsNone(context.cost_usd)
        self.assertIsNone(context.n_input_tokens)
        self.assertEqual(context.metadata["gapmeter"]["status"], "adapter_error")  # type: ignore[index]
        self.assertFalse(context.metadata["gapmeter"]["accountingAvailable"])  # type: ignore[index]

    def test_launcher_scrubs_git_and_uses_an_argument_array(self) -> None:
        launcher = (Path(__file__).parent / "run-gapmeter.sh").read_text(encoding="utf-8")
        subprocess.run(["bash", "-n", Path(__file__).parent / "run-gapmeter.sh"], check=True)
        self.assertIn("unset ANTHROPIC_API_KEY", launcher)
        self.assertIn("core.hooksPath=/dev/null", launcher)
        self.assertIn("commit --quiet --allow-empty --no-verify", launcher)
        self.assertIn('command+=(-- "${instruction}")', launcher)
        self.assertIn('command+=(--system-prompt-fragment', launcher)
        self.assertIn("${effective_exit} -eq 3", launcher)
        self.assertRegex(
            launcher,
            r'(?s)if \[\[ "\$\{GAPMETER_HARBOR_ALLOW_NETWORK:-false\}" == true \]\]; then.*?export PATH="\$\{agent_root\}/bin:\$\{PATH\}".*?fi',
        )
        self.assertIn('rm -rf -- "${uv_cache_root}" "${uv_python_root}"', launcher)
        self.assertNotIn("eval ", launcher)

    def test_uv_launcher_isolated_state_and_execs_the_pinned_binary(self) -> None:
        launcher_path = Path(__file__).parent / "run-uv.sh"
        subprocess.run(["bash", "-n", launcher_path], check=True)
        launcher = launcher_path.read_text(encoding="utf-8")
        self.assertIn('readonly uv_real="/installed-agent/libexec/uv-real"', launcher)
        self.assertIn('export UV_CACHE_DIR="${agent_logs}/uv-cache"', launcher)
        self.assertIn('export UV_PYTHON_INSTALL_DIR="${agent_logs}/uv-python"', launcher)
        self.assertIn('exec "${uv_real}" "$@"', launcher)

    def test_runtime_installer_provisions_python_without_exposing_provider_keys(self) -> None:
        installer_path = Path(__file__).parent / "install-runtime.sh"
        subprocess.run(["bash", "-n", installer_path], check=True)
        installer = installer_path.read_text(encoding="utf-8")
        self.assertIn("command -v python3", installer)
        self.assertIn("missing_packages+=(python3)", installer)
        self.assertIn("apt-get install -y --no-install-recommends", installer)
        self.assertIn("apk add --no-cache", installer)
        self.assertIn("GAPMETER_UV_PATH", installer)
        self.assertIn("GAPMETER_UV_SHA256", installer)
        self.assertIn('subprocess.check_output([uv_path, "--version"]', installer)
        self.assertIn("hashlib.sha256(Path(uv_path).read_bytes())", installer)
        self.assertIn("/logs/agent/runtime.json", installer)
        self.assertNotIn("ANTHROPIC_API_KEY", installer)

    def test_empty_task_workspace_can_receive_a_fileless_baseline_commit(self) -> None:
        with tempfile.TemporaryDirectory(prefix="gapmeter-empty-harbor-workspace-") as temporary:
            workspace = Path(temporary)
            subprocess.run(
                ["git", "init", "--quiet", str(workspace)],
                check=True,
                capture_output=True,
                text=True,
            )
            subprocess.run(
                [
                    "git",
                    "-C",
                    str(workspace),
                    "-c",
                    "user.name=Gapmeter",
                    "-c",
                    "user.email=checkpoint@gapmeter.local",
                    "-c",
                    "core.hooksPath=/dev/null",
                    "commit",
                    "--quiet",
                    "--allow-empty",
                    "--no-verify",
                    "-m",
                    "gapmeter harbor baseline",
                ],
                check=True,
                capture_output=True,
                text=True,
            )
            commit = subprocess.run(
                ["git", "-C", str(workspace), "rev-parse", "--verify", "HEAD"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()
            tracked_files = subprocess.run(
                ["git", "-C", str(workspace), "ls-tree", "-r", "--name-only", "HEAD"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout

            self.assertRegex(commit, r"^[a-f0-9]{40,64}$")
            self.assertEqual(tracked_files, "")


class ResultInspectionTests(unittest.TestCase):
    def test_passes_only_exact_numeric_one(self) -> None:
        def trial(reward: Any = None, *, present: bool = True) -> dict[str, Any]:
            rewards = {"reward": reward} if present else {}
            return {"task_name": "terminal-bench/regex-log", "trial_name": "trial", "verifier_result": {"rewards": rewards}}

        records = inspect_document(
            {"trial_results": [trial(1), trial(1.0), trial(0), trial(0.5), trial(True), trial(present=False)]}
        )
        self.assertEqual([record["passed"] for record in records], [True, True, False, False, False, False])
        self.assertFalse(records[-1]["rewardPresent"])

    def test_resolves_singular_result_and_keeps_legacy_fallback(self) -> None:
        with tempfile.TemporaryDirectory(prefix="gapmeter-result-test-") as temporary:
            root = Path(temporary)
            singular = root / "result.json"
            singular.write_text(
                json.dumps(
                    {
                        "task_name": "terminal-bench/regex-log",
                        "trial_name": "one",
                        "verifier_result": {"rewards": {"reward": 0}},
                    }
                ),
                encoding="utf-8",
            )
            self.assertEqual(resolve_result_path(root), singular.resolve())
            inspected = inspect_result(root)
            self.assertEqual(inspected["trials"][0]["rawReward"], 0)  # type: ignore[index]
            self.assertFalse(inspected["trials"][0]["passed"])  # type: ignore[index]

            singular.unlink()
            legacy = root / "results.json"
            legacy.write_text("{}", encoding="utf-8")
            self.assertEqual(resolve_result_path(root), legacy.resolve())

    def test_expands_a_harbor_job_summary_into_raw_trial_results(self) -> None:
        with tempfile.TemporaryDirectory(prefix="gapmeter-job-result-test-") as temporary:
            root = Path(temporary)
            (root / "result.json").write_text(
                json.dumps({"n_total_trials": 2, "stats": {"n_completed_trials": 2}}),
                encoding="utf-8",
            )
            for name, reward in (("trial-a", 1.0), ("trial-b", 0.5)):
                trial = root / name
                trial.mkdir()
                (trial / "result.json").write_text(
                    json.dumps(
                        {
                            "task_name": "terminal-bench/regex-log",
                            "trial_name": name,
                            "verifier_result": {"rewards": {"reward": reward}},
                        }
                    ),
                    encoding="utf-8",
                )

            inspected = inspect_result(root / "result.json")
            self.assertEqual(
                [record["rawReward"] for record in inspected["trials"]],  # type: ignore[index]
                [1.0, 0.5],
            )
            self.assertEqual(
                [record["passed"] for record in inspected["trials"]],  # type: ignore[index]
                [True, False],
            )
            self.assertEqual(len(inspected["trialSources"]), 2)  # type: ignore[arg-type]

            (root / "trial-b" / "result.json").unlink()
            with self.assertRaisesRegex(ValueError, "declares 2 trials but 1"):
                inspect_result(root)


if __name__ == "__main__":
    unittest.main()
