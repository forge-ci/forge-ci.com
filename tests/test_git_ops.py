from __future__ import annotations

import json
import subprocess
import sys
from typing import TYPE_CHECKING
from urllib.parse import parse_qs, urlsplit

import forge_runner_events
from forge_git_ops import collect_repo, epoch, items, placement
from forge_runner_events import runner_event

if TYPE_CHECKING:
    from pathlib import Path

    import pytest


def test_active_and_completed_job_details_share_a_repository() -> None:
    run = {
        "id": 3,
        "run_attempt": 2,
        "name": "CI",
        "display_title": "Build branch",
        "head_branch": "main",
        "created_at": "2026-11-25T03:57:00Z",
        "status": "in_progress",
        "event": "pull_request",
        "head_sha": "fallback",
        "actor": {"login": "original"},
        "triggering_actor": {"login": "rerunner"},
        "pull_requests": [{"number": 42}],
    }

    def get(path: str) -> dict[str, object]:
        query = parse_qs(urlsplit(path).query)
        if path.endswith("jobs?per_page=100"):
            return {
                "total_count": 2,
                "jobs": [
                    {
                        "id": 1,
                        "name": "Dell job",
                        "status": "in_progress",
                        "runner_name": "dell-fsx3mn2-dyn-obs-rust-1",
                        "runner_group_name": "Default",
                        "labels": ["self-hosted", "forge"],
                        "html_url": "https://github.com/forge-ci/soldr/actions/runs/3/job/1",
                        "head_sha": "abcdef1",
                        "steps": [{"name": "Build", "status": "in_progress"}],
                    },
                    {"id": 2, "name": "Waiting job", "status": "queued"},
                ],
            }
        return {
            "total_count": int(query["status"] == ["in_progress"]),
            "workflow_runs": [run] if query["status"] == ["in_progress"] else [],
        }

    snapshot, saved = collect_repo("forge-ci/soldr", 1_795_580_100, get, {})
    assert snapshot["name"] == "forge-ci/soldr"
    assert not snapshot["partial"]
    first, queued = items(snapshot["jobs"])
    assert first["steps"] == [["Build", "in_progress", None]]
    assert first["placement"] == "Dell"
    assert first["runner_name"] == "dell-fsx3mn2-dyn-obs-rust-1"
    assert first["runner_group_name"] == "Default"
    assert first["labels"] == ["self-hosted", "forge"]
    assert first["html_url"] == "https://github.com/forge-ci/soldr/actions/runs/3/job/1"
    assert first["head_sha"] == "abcdef1"
    assert first["actor"] == "rerunner"
    assert first["pr_number"] == 42
    assert first["event"] == "pull_request"
    assert queued["runner_name"] is None
    assert queued["labels"] == []
    assert queued["head_sha"] == "fallback"
    assert saved == {}
    assert placement("GitHub Actions 100", "") == "GitHub hosted"


def test_runner_journal_emits_lifecycle_metadata_only() -> None:
    raw = {
        "__CURSOR": "runner-cursor",
        "__REALTIME_TIMESTAMP": "1795580100000000",
        "CONTAINER_NAME": "dyn-obs-rust-4",
        "MESSAGE": "2026-11-25 04:15:00Z: Job Build completed with result: Succeeded",
    }
    assert runner_event(json.dumps(raw)) == {
        "id": "runner-cursor",
        "runner": "dyn-obs-rust-4",
        "job": "Build",
        "phase": "finished",
        "result": "Succeeded",
        "observed_at": 1_795_580_100.0,
    }
    raw["CONTAINER_NAME"] = "forge-metrics-agent"
    assert runner_event(json.dumps(raw)) is None


def test_idle_runner_journal_is_a_success(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    def empty_journal(args: list[str]) -> subprocess.CompletedProcess[str]:
        return subprocess.CompletedProcess(args, 1, stdout="", stderr="")

    monkeypatch.setattr(forge_runner_events, "journal_lines", empty_journal)
    monkeypatch.setattr(
        sys, "argv", ["forge_runner_events.py", "--state", str(tmp_path / "cursor")]
    )
    forge_runner_events.main()
    assert not (tmp_path / "cursor").exists()


def test_epoch_treats_naive_iso_timestamps_as_utc() -> None:
    expected = epoch("2026-12-03T02:15:30Z")
    assert expected is not None
    assert epoch("2026-12-03T02:15:30") == expected
    assert epoch("2026-12-03 02:15:30") == expected
    assert epoch(None) is None
