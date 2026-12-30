from __future__ import annotations

import email.message
import json
import subprocess
import sys
import urllib.error
from typing import TYPE_CHECKING, Self, cast, final
from urllib.parse import parse_qs, urlsplit

import pytest

import forge_runner_events
from forge_git_ops import (
    GitHubClient,
    RateLimitError,
    collect_repo,
    epoch,
    items,
    placement,
    post_json_with_retry,
)
from forge_runner_events import runner_event

if TYPE_CHECKING:
    import http.client
    from pathlib import Path
    from urllib.request import Request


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
    assert placement("dell-jw09673-dyn-forge-ci-1", "") == "Dell"
    assert placement("dell-future99-dyn-forge-ci-1", "") == "Dell"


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


def test_github_client_uses_etag_304_and_rate_limit_guard() -> None:
    seen_headers: list[dict[str, str]] = []
    responses: list[tuple[int, dict[str, str], bytes]] = [
        (
            200,
            {
                "ETag": 'W/"abc123"',
                "X-RateLimit-Remaining": "100",
                "X-RateLimit-Reset": "2000",
            },
            b'{"total_count": 0, "workflow_runs": []}',
        ),
        (
            304,
            {
                "ETag": 'W/"abc123"',
                "X-RateLimit-Remaining": "100",
                "X-RateLimit-Reset": "2000",
            },
            b"",
        ),
        (
            200,
            {
                "X-RateLimit-Remaining": "5",
                "X-RateLimit-Reset": "2000",
            },
            b'{"total_count": 0, "workflow_runs": []}',
        ),
    ]

    @final
    class FakeResp:
        def __init__(self, status: int, hdrs: dict[str, str], body: bytes) -> None:
            self.status = status
            self.reason = "OK"
            self.will_close = False
            self._body = body
            msg = email.message.Message()
            for k, v in hdrs.items():
                msg[k] = v
            self.headers = cast("http.client.HTTPMessage", msg)

        def read(self) -> bytes:
            return self._body

    @final
    class FakeConn:
        def request(self, method: str, url: str, headers: dict[str, str]) -> None:
            _ = (method, url)
            seen_headers.append(dict(headers))

        def getresponse(self) -> FakeResp:
            status, hdrs, body = responses.pop(0)
            return FakeResp(status, hdrs, body)

        def close(self) -> None:
            pass

    client = GitHubClient(rate_limit_floor=25, clock=lambda: 1500.0, connection_factory=FakeConn)
    etag_cache: dict[str, tuple[str, dict[str, object]]] = {}

    first = client.get_json(
        "/repos/forge-ci/soldr/actions/runs?status=queued", "tok", etag_cache=etag_cache
    )
    assert first == {"total_count": 0, "workflow_runs": []}
    assert "If-None-Match" not in seen_headers[0]

    second = client.get_json(
        "/repos/forge-ci/soldr/actions/runs?status=queued", "tok", etag_cache=etag_cache
    )
    assert second == {"total_count": 0, "workflow_runs": []}
    assert seen_headers[1]["If-None-Match"] == 'W/"abc123"'

    # Third call drops remaining below floor (5 <= 25 before reset 2000).
    _ = client.get_json(
        "/repos/forge-ci/soldr/actions/runs?status=in_progress", "tok", etag_cache=etag_cache
    )
    with pytest.raises(RateLimitError):
        client.get_json(
            "/repos/forge-ci/soldr/actions/runs?status=waiting", "tok", etag_cache=etag_cache
        )


def test_collect_repo_stamps_completion_time_and_skips_cold_history_when_cached() -> None:
    now = 1_795_580_100.0
    clock_ticks = [now + 12.5]
    seen_paths: list[str] = []

    def get(path: str) -> dict[str, object]:
        seen_paths.append(path)
        return {"total_count": 0, "workflow_runs": []}

    cached_job: dict[str, object] = {
        "id": 99,
        "run_id": 10,
        "attempt": 1,
        "workflow": "CI",
        "title": "Done",
        "branch": "main",
        "name": "test",
        "status": "completed",
        "conclusion": "success",
        "runner": None,
        "placement": "Dell",
        "created_at": now - 500,
        "started_at": now - 400,
        "completed_at": now - 300,
        "steps": [],
    }
    snapshot, saved = collect_repo(
        "forge-ci/soldr",
        now,
        get,
        {"10:1": [cached_job]},
        refresh_completed=False,
        clock=lambda: clock_ticks[0],
    )
    # Completed endpoint skipped during hot pass, but cached completed job kept.
    assert not any("status=completed" in p for p in seen_paths)
    assert snapshot["observed_at"] == now + 12.5
    assert len(items(snapshot["jobs"])) == 1
    assert "10:1" in saved


def test_post_json_with_retry_retries_502_503_and_stops_on_403() -> None:
    sleeps: list[float] = []
    attempts = 0

    @final
    class OkResp:
        status: int = 204

        def __enter__(self) -> Self:
            return self

        def __exit__(self, *_args: object) -> None:
            pass

    target = "https://forge-ci.com"

    def flaky_opener(_req: Request, _timeout: float) -> OkResp:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise urllib.error.HTTPError(
                target,
                502,
                "Bad Gateway",
                cast("http.client.HTTPMessage", email.message.Message()),
                None,
            )
        if attempts == 2:
            raise urllib.error.HTTPError(
                target,
                503,
                "Unavailable",
                cast("http.client.HTTPMessage", email.message.Message()),
                None,
            )
        return OkResp()

    status = post_json_with_retry(
        "https://forge-ci.com/api/git-ops/ingest",
        b"{}",
        "tok",
        retry_delays=(1.0, 3.0, 6.0),
        opener=flaky_opener,
        sleep=sleeps.append,
    )
    assert status == 204
    assert attempts == 3
    assert sleeps == [1.0, 3.0]

    # Non-retryable 403 fails immediately without sleeping.
    sleeps.clear()
    forbidden_attempts = 0

    def forbidden_opener(_req: Request, _timeout: float) -> OkResp:
        nonlocal forbidden_attempts
        forbidden_attempts += 1
        raise urllib.error.HTTPError(
            target,
            403,
            "Forbidden",
            cast("http.client.HTTPMessage", email.message.Message()),
            None,
        )

    with pytest.raises(urllib.error.HTTPError):
        post_json_with_retry(
            "https://forge-ci.com/api/git-ops/ingest",
            b"{}",
            "tok",
            retry_delays=(1.0, 3.0),
            opener=forbidden_opener,
            sleep=sleeps.append,
        )
    assert forbidden_attempts == 1
    assert sleeps == []


def test_completed_cache_hit_restores_initiating_pr_without_fetching_jobs() -> None:
    run = {
        "id": 10,
        "run_attempt": 1,
        "status": "completed",
        "event": "pull_request",
        "pull_requests": [{"number": 5892}],
    }

    def get(path: str) -> dict[str, object]:
        assert "/jobs" not in path
        runs = [run] if "status=completed" in path else []
        return {"total_count": len(runs), "workflow_runs": runs}

    snapshot, saved = collect_repo("forge-ci/soldr", 1_795_580_100, get, {"10:1": [{"id": 9}]})
    expected = [{"id": 9, "event": "pull_request", "pr_number": 5892}]
    assert snapshot["jobs"] == expected
    assert saved["10:1"] == expected

    # GitHub can omit a previously known association after a PR closes.
    run["pull_requests"] = []
    refreshed, _ = collect_repo("forge-ci/soldr", 1_795_580_100, get, saved)
    assert refreshed["jobs"] == expected


@pytest.mark.parametrize(
    ("event", "branch", "numbers", "expected"),
    [
        ("merge_group", f"gh-readonly-queue/main/pr-5892-{'a' * 40}", [], 5892),
        ("merge_group", f"gh-readonly-queue/release/v1/pr-42-{'b' * 40}", [], 42),
        ("merge_group", f"gh-readonly-queue/main/pr-5892-{'a' * 40}", [1, 2], None),
        ("merge_group", "gh-readonly-queue/main/pr-5892-bogus", [], None),
        ("push", f"gh-readonly-queue/main/pr-5892-{'a' * 40}", [], None),
        ("pull_request", "fix/pr-123", [], None),
    ],
)
def test_queue_pr_requires_unambiguous_workflow_metadata(
    event: str, branch: str, numbers: list[int], expected: int | None
) -> None:
    run = {
        "id": 12,
        "run_attempt": 1,
        "status": "in_progress",
        "event": event,
        "head_branch": branch,
        "pull_requests": [{"number": number} for number in numbers],
        "name": "CI",
        "display_title": "Queue",
        "created_at": "2026-11-25T03:57:00Z",
    }

    def get(path: str) -> dict[str, object]:
        if "/jobs" in path:
            return {"total_count": 1, "jobs": [{"id": 2, "name": "Test", "status": "queued"}]}
        runs = [run] if "status=in_progress" in path else []
        return {"total_count": len(runs), "workflow_runs": runs}

    snapshot, _ = collect_repo("forge-ci/soldr", 1_795_580_100, get, {})
    job = items(snapshot["jobs"])[0]
    assert job["pr_number"] == expected
    assert job["event"] == event
