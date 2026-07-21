from __future__ import annotations

from io import BytesIO
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

from evals.harbor.failure_brief import (
    FailureBriefError,
    build_failure_brief,
    compare_failure_briefs,
    render_failure_brief,
    resolve_brief_result_path,
)


def _write_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value), encoding="utf-8")


def _write_archive(path: Path, files: dict[str, bytes]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(path, "w:gz") as archive:
        for name, content in files.items():
            info = tarfile.TarInfo(f"./{name}")
            info.size = len(content)
            info.mtime = 0
            archive.addfile(info, BytesIO(content))


def _event(seq: int, event_type: str, payload: dict[str, object]) -> dict[str, object]:
    return {
        "schemaVersion": 1,
        "id": f"event-{seq}",
        "runId": "RUN-1",
        "seq": seq,
        "ts": "2026-07-20T00:00:00Z",
        "type": event_type,
        "payload": payload,
        "sideEffect": "none",
    }


class FailureBriefFixture:
    def __init__(self, root: Path, *, reward: object = 0.0, turns: int = 2, cost: float = 0.02) -> None:
        self.wrapper = root / "wrapper"
        self.job = self.wrapper / "generated-job"
        self.trial = self.job / "task__random"
        _write_json(
            self.job / "result.json",
            {"n_total_trials": 1, "stats": {"n_completed_trials": 1}},
        )
        _write_json(
            self.trial / "result.json",
            {
                "task_name": "suite/example",
                "trial_name": "task__random",
                "task_checksum": "checksum-1",
                "task_id": {"ref": "sha256:task-1"},
                "source": "suite/dataset",
                "started_at": "2026-07-20T00:00:00Z",
                "finished_at": "2026-07-20T00:00:02Z",
                "agent_execution": {
                    "started_at": "2026-07-20T00:00:00Z",
                    "finished_at": "2026-07-20T00:00:01Z",
                },
                "verifier": {
                    "started_at": "2026-07-20T00:00:01Z",
                    "finished_at": "2026-07-20T00:00:02Z",
                },
                "agent_info": {
                    "name": "gapmeter",
                    "version": "0.1.0+fixture",
                    "model_info": {"provider": "anthropic", "name": "fixture-model"},
                },
                "config": {
                    "agent": {"kwargs": {"max_turns": 2, "max_usd": 0.05}},
                },
                "verifier_result": {"rewards": {"reward": reward}},
                "exception_info": None,
                "agent_result": {
                    "n_input_tokens": 100,
                    "n_cache_tokens": 5,
                    "n_output_tokens": 20,
                    "cost_usd": cost,
                    "metadata": {
                        "gapmeter": {
                            "runId": "RUN-1",
                            "status": "aborted",
                            "reason": f"Maximum turn count ({turns}) reached",
                            "turns": turns,
                            "toolCalls": 2,
                            "gapmeterExitCode": 3,
                            "adapterExitCode": 3,
                            "artifactsComplete": True,
                        }
                    },
                },
            },
        )
        _write_json(
            self.trial / "agent" / "summary.json",
            {"runId": "RUN-1", "status": "aborted", "turns": turns, "toolCalls": 2, "costUsd": cost},
        )
        _write_json(
            self.trial / "agent" / "run-status.json",
            {"gapmeterExitCode": 3, "adapterExitCode": 3, "artifactsComplete": True},
        )
        _write_json(
            self.trial / "agent" / "build-manifest.json",
            {
                "sha256": "a" * 64,
                "architecture": "x86_64",
                "git": {"commit": "b" * 40, "tree": "c" * 40, "dirty": False},
            },
        )
        _write_json(
            self.trial / "agent" / "runtime.json",
            {"architecture": "x86_64", "python": "3.13", "git": "git version fixture"},
        )
        _write_json(
            self.trial / "verifier" / "ctrf.json",
            {
                "results": {
                    "summary": {"tests": 1, "passed": 0, "failed": 1, "skipped": 0},
                    "tests": [
                        {
                            "name": "test_output",
                            "status": "failed",
                            "message": "assertion failed",
                            "trace": "source line\nE       AssertionError: expected 2, got 1\n/tests/test.py:9: AssertionError",
                        }
                    ],
                }
            },
        )
        _write_archive(self.trial / "agent" / "workspace-initial.tar.gz", {})
        _write_archive(self.trial / "agent" / "workspace-final.tar.gz", {"answer.txt": b"one\n"})

        events = [
            _event(0, "run.start", {"resolvedConfig": {"limits": {"maxTurns": 2, "maxUsd": 0.05}}}),
            _event(1, "turn.start", {"turn": 1}),
            _event(2, "model.request", {"orchestration": {"phase": "work"}}),
            _event(3, "model.response", {"stopReason": "tool_calls", "toolCalls": [{}]}),
            _event(4, "tool.call", {"callId": "write", "tool": "write_file"}),
            _event(5, "tool.result", {"callId": "write", "ok": True}),
            _event(
                6,
                "turn.end",
                {
                    "turn": 1,
                    "stopReason": "tool_calls",
                    "toolCalls": 1,
                    "workspaceChanged": True,
                    "workspaceDiffersFromBaseline": True,
                    "consecutiveNoProgressTurns": 0,
                },
            ),
            _event(7, "turn.start", {"turn": 2}),
            _event(
                8,
                "model.request",
                {"orchestration": {"phase": "finalize", "requiredDeliverablePaths": ["answer.txt"]}},
            ),
            _event(9, "context.evicted", {"source": "history"}),
            _event(10, "context.compacted", {"beforeBytes": 10, "afterBytes": 5}),
            _event(
                11,
                "context.assembled",
                {"budgetTokens": 100, "originalTokens": 140, "totalTokens": 80},
            ),
            _event(12, "model.response", {"stopReason": "max_tokens", "toolCalls": [{}]}),
            _event(13, "tool.call", {"callId": "bad", "tool": "bash"}),
            _event(
                14,
                "tool.error",
                {
                    "callId": "bad",
                    "failureClass": "schema",
                    "code": "INVALID_TOOL_ARGUMENTS",
                    "message": "command is required",
                },
            ),
            _event(
                15,
                "turn.end",
                {
                    "turn": 2,
                    "stopReason": "max_tokens",
                    "toolCalls": 1,
                    "workspaceChanged": False,
                    "workspaceDiffersFromBaseline": True,
                    "consecutiveNoProgressTurns": 1,
                    "requiredDeliverablesSatisfied": False,
                    "satisfiedDeliverablePaths": [],
                    "affirmativeValidationCompleted": False,
                    "validationEvidenceRejected": True,
                },
            ),
            _event(16, "run.end", {"status": "aborted", "reason": "Maximum turn count (2) reached"}),
        ]
        trace = self.trial / "agent" / "gapmeter" / "traces" / "RUN-1.jsonl"
        trace.parent.mkdir(parents=True)
        trace.write_text("".join(f"{json.dumps(event)}\n" for event in events), encoding="utf-8")


class FailureBriefTests(unittest.TestCase):
    def test_builds_one_screen_report_from_structured_artifacts(self) -> None:
        with tempfile.TemporaryDirectory(prefix="gapmeter-brief-") as temporary:
            fixture = FailureBriefFixture(Path(temporary))
            brief = build_failure_brief(fixture.wrapper)
            trial = brief["trials"][0]

            self.assertEqual(resolve_brief_result_path(fixture.wrapper), (fixture.job / "result.json").resolve())
            self.assertEqual(brief["summary"], {"trials": 1, "passed": 0, "exceptions": 0, "costUsd": 0.02})
            self.assertEqual(trial["outcome"]["kind"], "verifier_failure")
            self.assertEqual(trial["verifier"]["failures"][0]["assertion"], "AssertionError: expected 2, got 1")
            self.assertEqual(trial["trajectory"]["phaseTurns"], {"work": 1, "finalize": 1})
            self.assertEqual(trial["trajectory"]["mutationTurns"], [1])
            self.assertFalse(trial["trajectory"]["requiredDeliverablesSatisfied"])
            self.assertEqual(trial["trajectory"]["requiredDeliverablePaths"], ["answer.txt"])
            self.assertEqual(trial["trajectory"]["satisfiedDeliverablePaths"], [])
            self.assertFalse(trial["trajectory"]["affirmativeValidationCompleted"])
            self.assertEqual(trial["trajectory"]["validationEvidenceRejectionTurns"], [2])
            self.assertEqual(trial["trajectory"]["tools"]["lastError"]["tool"], "bash")
            self.assertEqual([item["path"] for item in trial["workspace"]["added"]], ["answer.txt"])
            self.assertIn("final_response_truncated", trial["signals"])
            self.assertIn("validation_evidence_rejected", trial["signals"])
            self.assertIn("requested_deliverable_missing", trial["signals"])
            self.assertIn("failure test_output · AssertionError: expected 2, got 1", render_failure_brief(brief))
            self.assertIn(
                "deliverables missing · required answer.txt · satisfied none · first satisfied none · validated no",
                render_failure_brief(brief),
            )

    def test_preserves_exact_reward_semantics_and_comparison_deltas(self) -> None:
        with tempfile.TemporaryDirectory(prefix="gapmeter-brief-before-") as before_temp, tempfile.TemporaryDirectory(
            prefix="gapmeter-brief-after-"
        ) as after_temp:
            before = FailureBriefFixture(Path(before_temp), reward=0.0, turns=2, cost=0.03)
            after = FailureBriefFixture(Path(after_temp), reward=1.0, turns=3, cost=0.02)
            baseline = build_failure_brief(before.wrapper)
            current = build_failure_brief(after.wrapper)
            comparison = compare_failure_briefs(baseline, current)

            self.assertFalse(baseline["trials"][0]["outcome"]["passed"])
            self.assertTrue(current["trials"][0]["outcome"]["passed"])
            changes = comparison["matched"][0]["changes"]
            self.assertEqual(changes["outcome.rawReward"], {"before": 0.0, "after": 1.0})
            self.assertEqual(changes["run.turns.used"], {"before": 2, "after": 3})
            self.assertEqual(changes["run.costUsd.used"], {"before": 0.03, "after": 0.02})

    def test_rejects_an_ambiguous_jobs_wrapper(self) -> None:
        with tempfile.TemporaryDirectory(prefix="gapmeter-brief-ambiguous-") as temporary:
            root = Path(temporary)
            for name in ("job-a", "job-b"):
                _write_json(root / name / "result.json", {"n_total_trials": 0, "stats": {}})
            with self.assertRaisesRegex(FailureBriefError, "Multiple Harbor jobs"):
                resolve_brief_result_path(root)


if __name__ == "__main__":
    unittest.main()
