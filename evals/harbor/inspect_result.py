"""Inspect Harbor v0.20 result files without rewriting their raw rewards."""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
from typing import Any


def resolve_result_path(path: Path) -> Path:
    """Resolve Harbor's singular v0.20 result file, with a legacy fallback."""
    candidate = path.expanduser().resolve()
    if candidate.is_file():
        return candidate
    if not candidate.is_dir():
        raise ValueError(f"Harbor result path does not exist: {candidate}")

    for name in ("result.json", "results.json"):
        direct = candidate / name
        if direct.is_file():
            return direct
    raise ValueError(f"No result.json found directly beneath: {candidate}")


def _reward_is_pass(value: Any) -> bool:
    return (
        type(value) in {int, float}
        and math.isfinite(float(value))
        and float(value) == 1.0
    )


def _trial_record(trial: dict[str, Any]) -> dict[str, Any]:
    verifier = trial.get("verifier_result")
    rewards = verifier.get("rewards") if isinstance(verifier, dict) else None
    reward_present = isinstance(rewards, dict) and "reward" in rewards
    raw_reward = rewards.get("reward") if reward_present else None
    return {
        "taskName": trial.get("task_name"),
        "trialName": trial.get("trial_name"),
        "rawReward": raw_reward,
        "rewardPresent": reward_present,
        "passed": _reward_is_pass(raw_reward),
        "exceptionType": (
            trial.get("exception_info", {}).get("exception_type")
            if isinstance(trial.get("exception_info"), dict)
            else None
        ),
    }


def inspect_document(document: dict[str, Any]) -> list[dict[str, Any]]:
    trials = document.get("trial_results")
    if isinstance(trials, list):
        return [_trial_record(trial) for trial in trials if isinstance(trial, dict)]
    return [_trial_record(document)]


def _read_result_document(result_path: Path) -> dict[str, Any]:
    try:
        document: Any = json.loads(result_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f"Could not read Harbor result: {result_path}") from error
    if not isinstance(document, dict):
        raise ValueError(f"Harbor result must be a JSON object: {result_path}")
    return document


def _is_job_summary(document: dict[str, Any]) -> bool:
    return (
        isinstance(document.get("n_total_trials"), int)
        and isinstance(document.get("stats"), dict)
        and "verifier_result" not in document
    )


def _job_trial_results(job_directory: Path, expected_count: int) -> tuple[list[Path], list[dict[str, Any]]]:
    result_paths = sorted(
        child / "result.json"
        for child in job_directory.iterdir()
        if child.is_dir() and (child / "result.json").is_file()
    )
    if len(result_paths) != expected_count:
        raise ValueError(
            f"Harbor job declares {expected_count} trials but {len(result_paths)} trial result files were found beneath: "
            f"{job_directory}"
        )

    records: list[dict[str, Any]] = []
    for result_path in result_paths:
        trial_document = _read_result_document(result_path)
        if _is_job_summary(trial_document):
            raise ValueError(f"Expected a trial result, found another job summary: {result_path}")
        records.extend(inspect_document(trial_document))
    return result_paths, records


def inspect_result(path: Path) -> dict[str, Any]:
    result_path = resolve_result_path(path)
    document = _read_result_document(result_path)
    trial_sources: list[str]
    if _is_job_summary(document):
        result_paths, trials = _job_trial_results(
            result_path.parent,
            int(document["n_total_trials"]),
        )
        trial_sources = [str(candidate) for candidate in result_paths]
    else:
        trials = inspect_document(document)
        trial_sources = [str(result_path)]

    return {
        "schemaVersion": 1,
        "source": str(result_path),
        "trialSources": trial_sources,
        "trials": trials,
        "passRule": "numeric reward === 1",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", type=Path, help="Harbor job/trial directory or result.json")
    arguments = parser.parse_args()
    try:
        inspected = inspect_result(arguments.path)
    except ValueError as error:
        parser.error(str(error))
    print(json.dumps(inspected, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
