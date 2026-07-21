"""Build a compact, deterministic Harbor failure brief from retained artifacts."""

from __future__ import annotations

import argparse
from collections import Counter
from datetime import datetime
import hashlib
import json
import math
from pathlib import Path, PurePosixPath
import re
import tarfile
from typing import Any, Iterable

from evals.harbor.inspect_result import inspect_document, resolve_result_path


_MAX_FAILURES = 3
_MAX_ASSERTION_CHARS = 800


class FailureBriefError(ValueError):
    """Raised when the requested Harbor result boundary is ambiguous or invalid."""


def _read_json(path: Path) -> dict[str, Any]:
    try:
        value: Any = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise FailureBriefError(f"Could not read JSON object: {path}") from error
    if not isinstance(value, dict):
        raise FailureBriefError(f"Expected a JSON object: {path}")
    return value


def _optional_json(path: Path, warnings: list[str]) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        return _read_json(path)
    except FailureBriefError as error:
        warnings.append(str(error))
        return None


def _is_job_summary(document: dict[str, Any]) -> bool:
    return (
        isinstance(document.get("n_total_trials"), int)
        and isinstance(document.get("stats"), dict)
        and "verifier_result" not in document
    )


def resolve_brief_result_path(path: Path) -> Path:
    """Resolve a job/trial result, including Harbor's one-level --jobs-dir wrapper."""
    candidate = path.expanduser().resolve()
    try:
        return resolve_result_path(candidate)
    except ValueError as direct_error:
        if not candidate.is_dir():
            raise FailureBriefError(str(direct_error)) from direct_error
        nested = sorted(
            child / "result.json"
            for child in candidate.iterdir()
            if child.is_dir() and (child / "result.json").is_file()
        )
        if len(nested) == 1:
            return nested[0].resolve()
        if len(nested) > 1:
            raise FailureBriefError(
                f"Multiple Harbor jobs found beneath {candidate}; select one generated job directory"
            )
        raise FailureBriefError(str(direct_error)) from direct_error


def _trial_result_paths(result_path: Path, document: dict[str, Any]) -> list[Path]:
    if not _is_job_summary(document):
        return [result_path]
    expected = int(document["n_total_trials"])
    paths = sorted(
        child / "result.json"
        for child in result_path.parent.iterdir()
        if child.is_dir() and (child / "result.json").is_file()
    )
    if len(paths) != expected:
        raise FailureBriefError(
            f"Harbor job declares {expected} trials but {len(paths)} trial result files were found beneath: "
            f"{result_path.parent}"
        )
    for path in paths:
        if _is_job_summary(_read_json(path)):
            raise FailureBriefError(f"Expected a trial result, found another job summary: {path}")
    return paths


def _duration_ms(value: Any) -> int | None:
    if not isinstance(value, dict):
        return None
    start = value.get("started_at")
    finish = value.get("finished_at")
    if not isinstance(start, str) or not isinstance(finish, str):
        return None
    try:
        start_at = datetime.fromisoformat(start.replace("Z", "+00:00"))
        finish_at = datetime.fromisoformat(finish.replace("Z", "+00:00"))
    except ValueError:
        return None
    return max(0, round((finish_at - start_at).total_seconds() * 1000))


def _clip(text: str, limit: int = _MAX_ASSERTION_CHARS) -> str:
    normalized = " ".join(text.split())
    if len(normalized) <= limit:
        return normalized
    return f"{normalized[: limit - 1]}…"


def _failure_excerpt(trace: Any) -> tuple[str | None, str | None]:
    if not isinstance(trace, str):
        return None, None
    error_lines: list[str] = []
    location: str | None = None
    for line in trace.splitlines():
        stripped = line.strip()
        if re.match(r"^E\s+", stripped):
            error_lines.append(re.sub(r"^E\s+", "", stripped))
        if re.match(r"^/?[^\s:]+(?:/[^\s:]+)*:\d+(?::\d+)?:", stripped):
            location = stripped.split(": ", maxsplit=1)[0]
    preferred = next(
        (line for line in error_lines if re.search(r"(?:Assertion|[A-Za-z]+Error):", line)),
        error_lines[0] if error_lines else None,
    )
    return (_clip(preferred) if preferred else None), location


def _verifier_summary(trial_directory: Path, warnings: list[str]) -> dict[str, Any] | None:
    path = trial_directory / "verifier" / "ctrf.json"
    document = _optional_json(path, warnings)
    if document is None:
        return None
    results = document.get("results")
    if not isinstance(results, dict):
        warnings.append(f"CTRF report is missing results: {path}")
        return None
    summary = results.get("summary") if isinstance(results.get("summary"), dict) else {}
    tests = results.get("tests") if isinstance(results.get("tests"), list) else []
    failed = [test for test in tests if isinstance(test, dict) and test.get("status") != "passed"]
    failures: list[dict[str, Any]] = []
    for test in failed[:_MAX_FAILURES]:
        assertion, location = _failure_excerpt(test.get("trace"))
        failures.append(
            {
                "name": test.get("name"),
                "message": test.get("message"),
                "assertion": assertion,
                "location": location,
            }
        )
    return {
        "tests": {
            "total": summary.get("tests"),
            "passed": summary.get("passed"),
            "failed": summary.get("failed"),
            "skipped": summary.get("skipped"),
        },
        "failures": failures,
        "omittedFailures": max(0, len(failed) - len(failures)),
        "path": str(path),
    }


def _safe_archive_name(name: str) -> str | None:
    normalized = name[2:] if name.startswith("./") else name
    if normalized in {"", "."}:
        return None
    path = PurePosixPath(normalized)
    if path.is_absolute() or ".." in path.parts:
        raise FailureBriefError(f"Unsafe path in workspace archive: {name!r}")
    return str(path)


def _archive_manifest(path: Path) -> dict[str, dict[str, Any]]:
    manifest: dict[str, dict[str, Any]] = {}
    with tarfile.open(path, mode="r:gz") as archive:
        for member in archive:
            name = _safe_archive_name(member.name)
            if name is None or member.isdir():
                continue
            if member.isfile():
                extracted = archive.extractfile(member)
                if extracted is None:
                    raise FailureBriefError(f"Could not read archived file: {name}")
                digest = hashlib.sha256()
                for chunk in iter(lambda: extracted.read(1024 * 1024), b""):
                    digest.update(chunk)
                manifest[name] = {
                    "path": name,
                    "type": "file",
                    "bytes": member.size,
                    "sha256": digest.hexdigest(),
                }
            elif member.issym() or member.islnk():
                manifest[name] = {
                    "path": name,
                    "type": "symlink" if member.issym() else "hardlink",
                    "target": member.linkname,
                }
            else:
                manifest[name] = {"path": name, "type": "special"}
    return manifest


def _workspace_delta(trial_directory: Path, warnings: list[str], expected: bool) -> dict[str, Any] | None:
    initial_path = trial_directory / "agent" / "workspace-initial.tar.gz"
    final_path = trial_directory / "agent" / "workspace-final.tar.gz"
    if not initial_path.is_file() or not final_path.is_file():
        if expected:
            warnings.append("Workspace archives are incomplete")
        return None
    try:
        initial = _archive_manifest(initial_path)
        final = _archive_manifest(final_path)
    except (FailureBriefError, OSError, tarfile.TarError) as error:
        warnings.append(f"Could not compare workspace archives: {error}")
        return None
    added_names = sorted(final.keys() - initial.keys())
    removed_names = sorted(initial.keys() - final.keys())
    modified_names = sorted(name for name in final.keys() & initial.keys() if final[name] != initial[name])
    return {
        "changed": bool(added_names or modified_names or removed_names),
        "added": [final[name] for name in added_names],
        "modified": [final[name] for name in modified_names],
        "removed": [initial[name] for name in removed_names],
        "initialPath": str(initial_path),
        "finalPath": str(final_path),
    }


def _trace_path(trial_directory: Path, run_id: str | None) -> Path | None:
    directory = trial_directory / "agent" / "gapmeter" / "traces"
    if run_id:
        exact = directory / f"{run_id}.jsonl"
        if exact.is_file():
            return exact
    if not directory.is_dir():
        return None
    traces = sorted(directory.glob("*.jsonl"))
    return traces[0] if len(traces) == 1 else None


def _number(value: Any) -> int | float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value if math.isfinite(float(value)) else None


def _analyze_trace(path: Path, warnings: list[str]) -> dict[str, Any] | None:
    phases: Counter[str] = Counter()
    tools: Counter[str] = Counter()
    errors: list[dict[str, Any]] = []
    calls: dict[str, tuple[str, int | None]] = {}
    mutation_turns: list[int] = []
    requested_deliverable_satisfied_turns: list[int] = []
    validation_evidence_rejection_turns: list[int] = []
    unresolved_completion_rejection_turns: list[int] = []
    max_no_progress: int | None = None
    current_turn: int | None = None
    last_turn: dict[str, Any] | None = None
    last_response: dict[str, Any] | None = None
    last_phase: str | None = None
    evictions = 0
    compactions = 0
    context_rows: list[dict[str, Any]] = []
    run_start: dict[str, Any] | None = None
    run_end: dict[str, Any] | None = None
    event_count = 0
    expected_seq = 0
    run_id: str | None = None
    ended = False
    required_deliverables_satisfied: bool | None = None
    satisfied_deliverable_paths: list[str] | None = None
    required_deliverable_paths: list[str] | None = None
    affirmative_validation_completed: bool | None = None

    try:
        with path.open(encoding="utf-8") as source:
            for line_number, line in enumerate(source, start=1):
                if not line.strip():
                    continue
                try:
                    event: Any = json.loads(line)
                except json.JSONDecodeError:
                    warnings.append(f"Invalid trace JSON at {path}:{line_number}")
                    break
                if not isinstance(event, dict):
                    warnings.append(f"Invalid trace event at {path}:{line_number}")
                    break
                event_count += 1
                seq = event.get("seq")
                if seq != expected_seq:
                    warnings.append(f"Trace sequence expected {expected_seq}, found {seq}")
                    expected_seq = seq if isinstance(seq, int) else expected_seq
                expected_seq += 1
                candidate_run_id = event.get("runId")
                if run_id is None and isinstance(candidate_run_id, str):
                    run_id = candidate_run_id
                elif candidate_run_id != run_id:
                    warnings.append("Trace contains mixed run IDs")
                if ended:
                    warnings.append("Trace contains events after run.end")
                event_type = event.get("type")
                payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}
                if event_type == "run.start":
                    if event_count != 1:
                        warnings.append("run.start is not the first trace event")
                    run_start = payload
                elif event_type == "turn.start":
                    current_turn = payload.get("turn") if isinstance(payload.get("turn"), int) else None
                elif event_type == "model.request":
                    orchestration = payload.get("orchestration")
                    if isinstance(orchestration, dict) and isinstance(orchestration.get("phase"), str):
                        last_phase = orchestration["phase"]
                        phases[last_phase] += 1
                        paths = orchestration.get("requiredDeliverablePaths")
                        if isinstance(paths, list) and all(isinstance(item, str) for item in paths):
                            required_deliverable_paths = paths
                elif event_type == "model.response":
                    last_response = {
                        "turn": current_turn,
                        "stopReason": payload.get("stopReason"),
                        "toolCalls": len(payload.get("toolCalls", [])) if isinstance(payload.get("toolCalls"), list) else 0,
                    }
                elif event_type == "tool.call":
                    tool = payload.get("tool")
                    call_id = payload.get("callId")
                    if isinstance(tool, str):
                        tools[tool] += 1
                    if isinstance(call_id, str):
                        calls[call_id] = (tool if isinstance(tool, str) else "unknown", current_turn)
                elif event_type == "tool.error":
                    call_id = payload.get("callId")
                    tool, turn = calls.get(call_id, ("unknown", current_turn))
                    errors.append(
                        {
                            "turn": turn,
                            "tool": tool,
                            "failureClass": payload.get("failureClass"),
                            "code": payload.get("code"),
                            "message": _clip(str(payload.get("message", "")), 300),
                        }
                    )
                elif event_type == "turn.end":
                    turn = payload.get("turn")
                    if payload.get("workspaceChanged") is True and isinstance(turn, int):
                        mutation_turns.append(turn)
                    if payload.get("validationEvidenceRejected") is True and isinstance(turn, int):
                        validation_evidence_rejection_turns.append(turn)
                    if (
                        payload.get("stopReason") == "unresolved_completion_response"
                        and isinstance(turn, int)
                    ):
                        unresolved_completion_rejection_turns.append(turn)
                    deliverables_satisfied = payload.get("requiredDeliverablesSatisfied")
                    if isinstance(deliverables_satisfied, bool):
                        if (
                            deliverables_satisfied
                            and required_deliverables_satisfied is not True
                            and isinstance(turn, int)
                        ):
                            requested_deliverable_satisfied_turns.append(turn)
                        required_deliverables_satisfied = deliverables_satisfied
                    deliverable_paths = payload.get("satisfiedDeliverablePaths")
                    if isinstance(deliverable_paths, list) and all(
                        isinstance(item, str) for item in deliverable_paths
                    ):
                        satisfied_deliverable_paths = deliverable_paths
                    validation_completed = payload.get("affirmativeValidationCompleted")
                    if isinstance(validation_completed, bool):
                        affirmative_validation_completed = validation_completed
                    no_progress = payload.get("consecutiveNoProgressTurns")
                    if isinstance(no_progress, int):
                        max_no_progress = no_progress if max_no_progress is None else max(max_no_progress, no_progress)
                    last_turn = {
                        "number": turn,
                        "phase": last_phase,
                        "stopReason": payload.get("stopReason"),
                        "toolCalls": payload.get("toolCalls"),
                        "workspaceChanged": payload.get("workspaceChanged"),
                        "workspaceDiffersFromBaseline": payload.get("workspaceDiffersFromBaseline"),
                        "consecutiveNoProgressTurns": no_progress,
                        "requiredDeliverablesSatisfied": deliverables_satisfied,
                        "satisfiedDeliverablePaths": deliverable_paths,
                        "affirmativeValidationCompleted": validation_completed,
                        "validationEvidenceRejected": payload.get("validationEvidenceRejected"),
                    }
                elif event_type == "context.evicted":
                    evictions += 1
                elif event_type == "context.compacted":
                    compactions += 1
                elif event_type == "context.assembled":
                    context_rows.append(payload)
                elif event_type == "run.end":
                    run_end = payload
                    ended = True
    except OSError as error:
        warnings.append(f"Could not read Gapmeter trace: {path}: {error}")
        return None

    if run_start is None:
        warnings.append("Gapmeter trace has no run.start")
    if run_end is None:
        warnings.append("Gapmeter trace has no run.end")
    context = None
    if context_rows:
        final = context_rows[-1]
        original_values = [row.get("originalTokens") for row in context_rows if isinstance(row.get("originalTokens"), int)]
        assembled_values = [row.get("totalTokens") for row in context_rows if isinstance(row.get("totalTokens"), int)]
        context = {
            "budgetTokens": final.get("budgetTokens"),
            "maxOriginalTokens": max(original_values) if original_values else None,
            "maxAssembledTokens": max(assembled_values) if assembled_values else None,
            "finalOriginalTokens": final.get("originalTokens"),
            "finalAssembledTokens": final.get("totalTokens"),
            "evictions": evictions,
            "compactions": compactions,
        }
    resolved = run_start.get("resolvedConfig") if isinstance(run_start, dict) else None
    limits = resolved.get("limits") if isinstance(resolved, dict) and isinstance(resolved.get("limits"), dict) else {}
    return {
        "path": str(path),
        "runId": run_id,
        "eventCount": event_count,
        "runEnd": run_end,
        "limits": {"maxTurns": limits.get("maxTurns"), "maxUsd": limits.get("maxUsd")},
        "phaseTurns": dict(phases),
        "mutationTurns": mutation_turns,
        "firstMutationTurn": mutation_turns[0] if mutation_turns else None,
        "lastMutationTurn": mutation_turns[-1] if mutation_turns else None,
        "maxNoProgressTurns": max_no_progress,
        "requiredDeliverablesSatisfied": required_deliverables_satisfied,
        "requiredDeliverablePaths": required_deliverable_paths,
        "satisfiedDeliverablePaths": satisfied_deliverable_paths,
        "affirmativeValidationCompleted": affirmative_validation_completed,
        "requestedDeliverableSatisfiedTurns": requested_deliverable_satisfied_turns,
        "validationEvidenceRejectionTurns": validation_evidence_rejection_turns,
        "unresolvedCompletionRejectionTurns": unresolved_completion_rejection_turns,
        "lastTurn": last_turn,
        "lastResponse": last_response,
        "tools": {
            "byName": dict(sorted(tools.items())),
            "errors": len(errors),
            "lastError": errors[-1] if errors else None,
        },
        "context": context,
    }


def _gapmeter_metadata(document: dict[str, Any]) -> dict[str, Any]:
    agent_result = document.get("agent_result")
    if not isinstance(agent_result, dict):
        return {}
    metadata = agent_result.get("metadata")
    if not isinstance(metadata, dict) or not isinstance(metadata.get("gapmeter"), dict):
        return {}
    return metadata["gapmeter"]


def _analyze_trial(result_path: Path) -> dict[str, Any]:
    document = _read_json(result_path)
    trial_directory = result_path.parent
    warnings: list[str] = []
    score = inspect_document(document)[0]
    exception = score.get("exceptionType")
    if exception is not None:
        kind = "trial_exception"
    elif not score.get("rewardPresent"):
        kind = "unscored"
    elif score.get("passed"):
        kind = "pass"
    else:
        kind = "verifier_failure"

    agent_result = document.get("agent_result") if isinstance(document.get("agent_result"), dict) else {}
    gapmeter = _gapmeter_metadata(document)
    expected_gapmeter = bool(gapmeter)
    summary = _optional_json(trial_directory / "agent" / "summary.json", warnings) or {}
    run_status = _optional_json(trial_directory / "agent" / "run-status.json", warnings) or {}
    run_id = gapmeter.get("runId") if isinstance(gapmeter.get("runId"), str) else summary.get("runId")
    trace_file = _trace_path(trial_directory, run_id if isinstance(run_id, str) else None)
    trace = _analyze_trace(trace_file, warnings) if trace_file else None
    if expected_gapmeter and trace_file is None:
        warnings.append("Gapmeter trace is missing or ambiguous")

    kwargs = document.get("config", {}).get("agent", {}).get("kwargs", {}) if isinstance(document.get("config"), dict) else {}
    trace_limits = trace.get("limits", {}) if isinstance(trace, dict) else {}
    used_turns = gapmeter.get("turns", summary.get("turns"))
    used_cost = _number(agent_result.get("cost_usd"))
    run = None
    if expected_gapmeter or summary:
        run = {
            "status": gapmeter.get("status", summary.get("status")),
            "reason": gapmeter.get("reason", summary.get("reason")),
            "turns": {
                "used": used_turns,
                "limit": kwargs.get("max_turns", trace_limits.get("maxTurns")),
            },
            "costUsd": {
                "used": used_cost if used_cost is not None else _number(summary.get("costUsd")),
                "limit": kwargs.get("max_usd", trace_limits.get("maxUsd")),
            },
            "tokens": {
                "input": agent_result.get("n_input_tokens", summary.get("inputTokens")),
                "cacheRead": agent_result.get("n_cache_tokens", summary.get("cacheReadTokens")),
                "output": agent_result.get("n_output_tokens", summary.get("outputTokens")),
            },
            "toolCalls": gapmeter.get("toolCalls", summary.get("toolCalls")),
            "exit": {
                "gapmeter": gapmeter.get("gapmeterExitCode", run_status.get("gapmeterExitCode")),
                "adapter": gapmeter.get("adapterExitCode", run_status.get("adapterExitCode")),
            },
            "artifactsComplete": gapmeter.get("artifactsComplete", run_status.get("artifactsComplete")),
            "durationMs": {
                "trial": _duration_ms(document),
                "agent": _duration_ms(document.get("agent_execution")),
                "verifier": _duration_ms(document.get("verifier")),
            },
        }

    task_id = document.get("task_id") if isinstance(document.get("task_id"), dict) else {}
    agent_info = document.get("agent_info") if isinstance(document.get("agent_info"), dict) else {}
    model_info = agent_info.get("model_info") if isinstance(agent_info.get("model_info"), dict) else {}
    model = None
    if model_info.get("name"):
        model = f"{model_info.get('provider')}/{model_info.get('name')}" if model_info.get("provider") else model_info.get("name")
    identity = {
        "taskName": document.get("task_name"),
        "trialName": document.get("trial_name"),
        "dataset": document.get("source"),
        "taskRef": task_id.get("ref"),
        "taskChecksum": document.get("task_checksum"),
        "agent": agent_info.get("name"),
        "agentVersion": agent_info.get("version"),
        "model": model,
        "runId": run_id,
    }

    build = _optional_json(trial_directory / "agent" / "build-manifest.json", warnings) or {}
    runtime = _optional_json(trial_directory / "agent" / "runtime.json", warnings) or {}
    git = build.get("git") if isinstance(build.get("git"), dict) else {}
    provenance = None
    if build or runtime:
        provenance = {
            "binarySha256": build.get("sha256", gapmeter.get("binarySha256")),
            "buildCommit": git.get("commit"),
            "buildTree": git.get("tree"),
            "buildDirty": git.get("dirty"),
            "architecture": build.get("architecture", runtime.get("architecture")),
            "python": runtime.get("python"),
            "git": runtime.get("git"),
        }
        if git.get("dirty") is True:
            warnings.append("Gapmeter build manifest is dirty; do not use this trial as publication evidence")

    workspace = _workspace_delta(trial_directory, warnings, expected_gapmeter)
    verifier = _verifier_summary(trial_directory, warnings)
    signals: list[str] = []
    if kind != "pass":
        signals.append(kind)
    if run:
        reason = str(run.get("reason") or "").lower()
        if run.get("status") == "aborted":
            signals.append("agent_aborted")
        if "turn count" in reason or "turn limit" in reason:
            signals.append("turn_limit_reached")
        if "cost" in reason and ("cap" in reason or "limit" in reason or "exceeded" in reason):
            signals.append("cost_limit_reached")
        if run.get("artifactsComplete") is False:
            signals.append("artifacts_incomplete")
    if workspace is not None and workspace.get("changed") is False:
        signals.append("workspace_unchanged")
    if trace:
        turns = run.get("turns", {}).get("used") if run else None
        last_mutation = trace.get("lastMutationTurn")
        if isinstance(turns, int) and isinstance(last_mutation, int) and turns - last_mutation >= 2:
            signals.append("post_mutation_no_progress")
        response = trace.get("lastResponse")
        if isinstance(response, dict) and response.get("stopReason") == "max_tokens":
            signals.append("final_response_truncated")
        error = trace.get("tools", {}).get("lastError") if isinstance(trace.get("tools"), dict) else None
        if isinstance(error, dict) and error.get("turn") == turns:
            signals.append("final_tool_error")
        if trace.get("validationEvidenceRejectionTurns"):
            signals.append("validation_evidence_rejected")
        if trace.get("unresolvedCompletionRejectionTurns"):
            signals.append("unresolved_completion_rejected")
        if trace.get("requiredDeliverablesSatisfied") is False:
            signals.append("requested_deliverable_missing")
        if (
            trace.get("requiredDeliverablesSatisfied") is True
            and trace.get("affirmativeValidationCompleted") is False
        ):
            signals.append("affirmative_validation_missing")

    return {
        "schemaVersion": 1,
        "source": str(result_path),
        "identity": identity,
        "outcome": {
            "kind": kind,
            "rawReward": score.get("rawReward"),
            "rewardPresent": score.get("rewardPresent"),
            "passed": score.get("passed"),
            "exceptionType": exception,
        },
        "run": run,
        "verifier": verifier,
        "trajectory": trace,
        "workspace": workspace,
        "provenance": provenance,
        "signals": signals,
        "warnings": warnings,
        "evidence": {
            "result": str(result_path),
            "verifier": verifier.get("path") if verifier else None,
            "trace": str(trace_file) if trace_file else None,
            "finalWorkspace": workspace.get("finalPath") if workspace else None,
        },
    }


def build_failure_brief(path: Path) -> dict[str, Any]:
    result_path = resolve_brief_result_path(path)
    document = _read_json(result_path)
    trials = [_analyze_trial(trial_path) for trial_path in _trial_result_paths(result_path, document)]
    return {
        "schemaVersion": 1,
        "source": str(result_path),
        "summary": {
            "trials": len(trials),
            "passed": sum(trial["outcome"]["passed"] is True for trial in trials),
            "exceptions": sum(trial["outcome"]["exceptionType"] is not None for trial in trials),
            "costUsd": sum(
                float(trial["run"]["costUsd"]["used"])
                for trial in trials
                if trial.get("run") and _number(trial["run"]["costUsd"].get("used")) is not None
            ),
        },
        "trials": trials,
        "passRule": "numeric reward === 1",
    }


def _identity_key(trial: dict[str, Any]) -> str:
    identity = trial["identity"]
    return str(identity.get("taskRef") or identity.get("taskChecksum") or identity.get("taskName") or identity.get("trialName"))


def _get(mapping: dict[str, Any], path: str) -> Any:
    value: Any = mapping
    for part in path.split("."):
        if not isinstance(value, dict):
            return None
        value = value.get(part)
    return value


_COMPARISON_FIELDS = (
    "outcome.passed",
    "outcome.rawReward",
    "outcome.exceptionType",
    "run.status",
    "run.reason",
    "run.turns.used",
    "run.costUsd.used",
    "run.tokens.input",
    "run.tokens.output",
    "run.toolCalls",
    "verifier.tests.failed",
    "workspace.changed",
    "trajectory.lastMutationTurn",
    "trajectory.maxNoProgressTurns",
    "trajectory.tools.errors",
    "trajectory.context.finalAssembledTokens",
)


def compare_failure_briefs(baseline: dict[str, Any], current: dict[str, Any]) -> dict[str, Any]:
    before = {_identity_key(trial): trial for trial in baseline["trials"]}
    after = {_identity_key(trial): trial for trial in current["trials"]}
    matched: list[dict[str, Any]] = []
    for key in sorted(before.keys() & after.keys()):
        changes = {
            field: {"before": _get(before[key], field), "after": _get(after[key], field)}
            for field in _COMPARISON_FIELDS
            if _get(before[key], field) != _get(after[key], field)
        }
        matched.append(
            {
                "key": key,
                "taskName": after[key]["identity"].get("taskName"),
                "beforeOutcome": before[key]["outcome"],
                "afterOutcome": after[key]["outcome"],
                "changes": changes,
            }
        )
    return {
        "schemaVersion": 1,
        "baselineSource": baseline["source"],
        "currentSource": current["source"],
        "matched": matched,
        "onlyBaseline": sorted(before.keys() - after.keys()),
        "onlyCurrent": sorted(after.keys() - before.keys()),
    }


def _format_value(value: Any) -> str:
    if value is None:
        return "none"
    if isinstance(value, bool):
        return "yes" if value else "no"
    if isinstance(value, float):
        if value.is_integer():
            return str(int(value))
        return f"{value:.6f}".rstrip("0").rstrip(".") if abs(value) < 1 else f"{value:,.3f}"
    if isinstance(value, int):
        return f"{value:,}"
    return str(value)


def _paths(items: Iterable[dict[str, Any] | str]) -> str:
    names = [item if isinstance(item, str) else str(item.get("path")) for item in items]
    if not names:
        return "none"
    visible = names[:5]
    suffix = f" (+{len(names) - len(visible)} more)" if len(names) > len(visible) else ""
    return ", ".join(visible) + suffix


def render_failure_brief(brief: dict[str, Any]) -> str:
    summary = brief["summary"]
    lines = [
        f"Harbor brief · {summary['passed']}/{summary['trials']} passed · {summary['exceptions']} exceptions · ${summary['costUsd']:.6f}",
        f"source {brief['source']}",
    ]
    for trial in brief["trials"]:
        identity = trial["identity"]
        outcome = trial["outcome"]
        verdict = "PASS" if outcome["passed"] else outcome["kind"].upper()
        lines.append("")
        lines.append(f"{verdict} · {identity.get('taskName')} · {identity.get('trialName')}")
        lines.append(
            f"  reward {_format_value(outcome.get('rawReward'))} · exception {_format_value(outcome.get('exceptionType'))}"
        )
        run = trial.get("run")
        if run:
            turns = run["turns"]
            cost = run["costUsd"]
            tokens = run["tokens"]
            lines.append(
                f"  agent {run.get('status')} · {turns.get('used')}/{turns.get('limit')} turns · "
                f"{run.get('toolCalls')} tools · ${float(cost.get('used') or 0):.6f}/${_format_value(cost.get('limit'))}"
            )
            if run.get("reason"):
                lines.append(f"  stop {run['reason']}")
            lines.append(
                f"  tokens {_format_value(tokens.get('input'))} in · {_format_value(tokens.get('output'))} out · "
                f"{_format_value(tokens.get('cacheRead'))} cache"
            )
        verifier = trial.get("verifier")
        if verifier:
            tests = verifier["tests"]
            lines.append(
                f"  verifier {_format_value(tests.get('passed'))}/{_format_value(tests.get('total'))} tests passed"
            )
            if verifier["failures"]:
                failure = verifier["failures"][0]
                detail = failure.get("assertion") or failure.get("message")
                lines.append(f"  failure {failure.get('name')} · {detail}")
        workspace = trial.get("workspace")
        if workspace:
            lines.append(
                f"  workspace +{_paths(workspace['added'])} · ~{_paths(workspace['modified'])} · -{_paths(workspace['removed'])}"
            )
        trajectory = trial.get("trajectory")
        if trajectory:
            phases = ", ".join(f"{name} {count}" for name, count in trajectory["phaseTurns"].items()) or "unavailable"
            mutations = ",".join(f"T{turn}" for turn in trajectory["mutationTurns"]) or "none"
            lines.append(
                f"  trajectory {phases} · mutations {mutations} · max no-progress {_format_value(trajectory.get('maxNoProgressTurns'))}"
            )
            deliverables_satisfied = trajectory.get("requiredDeliverablesSatisfied")
            if isinstance(deliverables_satisfied, bool):
                deliverable_paths = trajectory.get("satisfiedDeliverablePaths") or []
                required_paths = trajectory.get("requiredDeliverablePaths") or []
                satisfied_turns = trajectory.get("requestedDeliverableSatisfiedTurns") or []
                lines.append(
                    f"  deliverables {'satisfied' if deliverables_satisfied else 'missing'} · "
                    f"required {_paths(required_paths)} · satisfied {_paths(deliverable_paths)} · "
                    f"first satisfied {_format_value(satisfied_turns[0] if satisfied_turns else None)} · "
                    f"validated {_format_value(trajectory.get('affirmativeValidationCompleted'))}"
                )
            evidence_rejections = trajectory.get("validationEvidenceRejectionTurns") or []
            unresolved_rejections = trajectory.get("unresolvedCompletionRejectionTurns") or []
            if evidence_rejections or unresolved_rejections:
                validation_text = ",".join(f"T{turn}" for turn in evidence_rejections) or "none"
                unresolved_text = ",".join(f"T{turn}" for turn in unresolved_rejections) or "none"
                lines.append(
                    f"  recovery validation evidence rejected {validation_text} · unresolved completion rejected {unresolved_text}"
                )
            last_response = trajectory.get("lastResponse") or {}
            last_error = trajectory.get("tools", {}).get("lastError")
            terminal = f"  terminal {_format_value(last_response.get('stopReason'))}"
            if last_error:
                terminal += (
                    f" · {last_error.get('tool')} {last_error.get('failureClass')} error: "
                    f"{last_error.get('message')}"
                )
            lines.append(terminal)
            context = trajectory.get("context")
            if context:
                lines.append(
                    f"  context {_format_value(context.get('finalOriginalTokens'))} → "
                    f"{_format_value(context.get('finalAssembledTokens'))} tokens · "
                    f"{context.get('evictions')} evictions · {context.get('compactions')} compactions"
                )
        if trial["signals"]:
            lines.append(f"  signals {', '.join(trial['signals'])}")
        for warning in trial["warnings"]:
            lines.append(f"  warning {warning}")
    return "\n".join(lines) + "\n"


def render_comparison(comparison: dict[str, Any]) -> str:
    lines = [f"Comparison · {len(comparison['matched'])} matched tasks"]
    for item in comparison["matched"]:
        before = item["beforeOutcome"]
        after = item["afterOutcome"]
        lines.append(
            f"  {item['taskName']} · reward {_format_value(before.get('rawReward'))} → "
            f"{_format_value(after.get('rawReward'))} · {len(item['changes'])} changed metrics"
        )
        for field, values in item["changes"].items():
            lines.append(
                f"    {field}: {_format_value(values.get('before'))} → {_format_value(values.get('after'))}"
            )
    if comparison["onlyBaseline"]:
        lines.append(f"  only baseline: {', '.join(comparison['onlyBaseline'])}")
    if comparison["onlyCurrent"]:
        lines.append(f"  only current: {', '.join(comparison['onlyCurrent'])}")
    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", type=Path, help="Harbor --jobs-dir, job/trial directory, or result.json")
    parser.add_argument("--compare", type=Path, help="previous Harbor result boundary")
    parser.add_argument("--json", action="store_true", help="emit the structured report")
    arguments = parser.parse_args()
    try:
        brief = build_failure_brief(arguments.path)
        baseline = build_failure_brief(arguments.compare) if arguments.compare else None
        comparison = compare_failure_briefs(baseline, brief) if baseline else None
    except (FailureBriefError, ValueError) as error:
        parser.error(str(error))

    if arguments.json:
        output: dict[str, Any] = {"brief": brief}
        if comparison is not None:
            output["comparison"] = comparison
        print(json.dumps(output, indent=2, sort_keys=True))
    else:
        print(render_failure_brief(brief), end="")
        if comparison is not None:
            print()
            print(render_comparison(comparison), end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
