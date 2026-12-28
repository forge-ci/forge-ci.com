from __future__ import annotations

import asyncio
import hashlib
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from fastapi.testclient import TestClient

from forge_dash.app import create_app
from forge_dash.browser_login import BrowserLogin
from forge_dash.config import Settings
from forge_dash.git_ops import (
    ActionsJob,
    ActionsRepository,
    ActionsSnapshot,
    JobFilters,
    JobsFeed,
    RunnerPlacement,
    jobs_feed,
)
from forge_dash.git_ops_pool import Dispatcher, PoolOrg, PoolSnapshot, SignalPool, SignalPoolHost

if TYPE_CHECKING:
    import pytest
    from fastapi import Request

NOW = 1_795_580_100.0
INGEST_KEY = "test-key"


def signed_in(_browser: BrowserLogin, _request: Request) -> bool:
    return True


def signed_out(_browser: BrowserLogin, _request: Request) -> bool:
    return False


async def pool_snapshot(_pool: SignalPool) -> PoolSnapshot:
    forge = SignalPoolHost(host="dell-jw22zc3", lane="forge-ci", age_s=52, busy=0, max=24, queued=0)
    talos = SignalPoolHost(host=forge.host, lane="talos-hq", age_s=52, busy=2, max=8, queued=0)
    older = talos.model_copy(update={"age_s": 60, "busy": 0})
    return PoolSnapshot(
        generated_at=datetime.now(UTC),
        ttl_s=10,
        orgs={
            "forge-ci": PoolOrg(dispatcher=Dispatcher(hosts=[forge])),
            "talos-hq": PoolOrg(dispatcher=Dispatcher(hosts=[talos])),
            "duplicate": PoolOrg(dispatcher=Dispatcher(hosts=[older])),
        },
    )


def test_jobs_feed(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(SignalPool, "_fetch", pool_snapshot)
    monkeypatch.setattr(BrowserLogin, "signed_in", signed_out)
    settings = Settings(
        legacy_ingest=True,
        token_hashes={"admin-droplet": hashlib.sha256(INGEST_KEY.encode()).hexdigest()},
    )
    app, _ = create_app(settings, clock=lambda: NOW)
    path = "/api/git-ops/jobs"
    with TestClient(app) as client:
        assert client.get(path).status_code == 401
        monkeypatch.setattr(BrowserLogin, "signed_in", signed_in)
        assert client.get(path).json()["observed_at"] is None
        job = {
            "id": 1,
            "run_id": 10,
            "attempt": 1,
            "workflow": "CI",
            "title": "Build branch",
            "branch": "feature",
            "name": "lint",
            "status": "in_progress",
            "conclusion": None,
            "runner": None,
            "runner_name": "dell-jw22zc3-dyn-forge-ci-7-jit-0123456789abcdef",
            "placement": "Dell",
            "created_at": NOW - 150,
            "started_at": NOW - 120,
            "completed_at": None,
            "steps": [],
            "actor": "example",
            "pr_number": 42,
            "head_sha": "1234567",
            "html_url": "https://github.com/forge-ci/soldr/actions/runs/10/job/1",
            "labels": ["forge"],
        }
        finished = {
            **job,
            "id": 2,
            "status": "completed",
            "conclusion": "success",
            "created_at": NOW - 500,
            "started_at": NOW - 400,
            "completed_at": NOW - 360,
        }
        queued = {
            **job,
            "id": 3,
            "status": "queued",
            "created_at": NOW - 200,
            "started_at": None,
            "placement": "Unassigned",
            "runner_name": None,
        }
        old_row = {
            key: queued[key]
            for key in (
                "id",
                "run_id",
                "attempt",
                "workflow",
                "title",
                "branch",
                "name",
                "status",
                "conclusion",
                "runner",
                "placement",
                "created_at",
                "started_at",
                "completed_at",
                "steps",
            )
        }
        failed = {
            **finished,
            "id": 4,
            "conclusion": "failure",
            "completed_at": NOW - 1000,
            "started_at": NOW - 1100,
            "created_at": NOW - 1200,
        }
        payload = {
            "observed_at": NOW,
            "repositories": [
                {
                    "name": "forge-ci/soldr",
                    "observed_at": NOW,
                    "partial": False,
                    "jobs": [job, finished, old_row, failed],
                },
                {
                    "name": "other/repo",
                    "observed_at": NOW - 361,
                    "partial": False,
                    "jobs": [{**old_row, "id": 5}],
                },
            ],
        }
        assert (
            client.post(
                "/api/git-ops/ingest",
                json=payload,
                headers={"Authorization": f"Bearer {INGEST_KEY}"},
            ).status_code
            == 204
        )
        result = client.get(path)
        assert result.status_code == 200
        assert result.headers["Cache-Control"] == "private, no-store"
        data = JobsFeed.model_validate_json(result.content)
        assert [completion.model_dump() for completion in data.completions] == [
            {"repo": "forge-ci/soldr", "id": 2, "conclusion": "success"},
        ]
        assert data.summary.model_dump() == {
            "running": 1,
            "queued": 1,
            "stale_running": 0,
            "stale_queued": 1,
            "dell": 1,
            "hosted": 0,
            "other": 0,
            "oldest_wait_s": 200,
            "over_typical": 0,
            "failed": 1,
            "finished": 2,
            "wait_p50_s": 100,
            "wait_p95_s": 100,
            "runtime_p50_s": 40,
            "runtime_p95_s": 40,
        }
        assert data.filtered_summary is None
        assert data.limited_repositories == ["other/repo"]
        assert data.jobs[2].stale is True
        assert data.hosts is not None
        assert [(host.lane, host.busy, host.max) for host in data.hosts] == [
            ("forge-ci", 0, 24),
            ("talos-hq", 2, 8),
        ]
        filtered_response = client.get(
            path,
            params={
                "org": "Forge-CI",
                "repo": "forge-ci/soldr",
                "host": "dell-jw22zc3",
                "status": "running",
                "ref": "pr",
                "q": "actor:example job:lint",
            },
        )
        filtered_feed = JobsFeed.model_validate_json(filtered_response.content)
        filtered = filtered_feed.jobs
        assert filtered_feed.filtered_summary is not None
        assert filtered_feed.filtered_summary.running == 1
        assert filtered_feed.filtered_summary.queued == 0
        assert len(filtered) == 1
        assert filtered[0].model_dump(mode="json") == {
            **job,
            "workflow_id": None,
            "state": "running",
            "repo": "forge-ci/soldr",
            "ref": "pr",
            "host": "dell-jw22zc3",
            "slot": "forge-ci-7",
            "stale": False,
            "waited_s": 30,
            "runtime_s": 120,
            "typical_s": 40,
            "p95_s": 40,
            "baseline_samples": 1,
            "step_timings": [],
            "eta": None,
            "runner_group_name": None,
            "event": None,
        }
        history = client.get(path, params={"status": "finished"})
        assert [row.id for row in JobsFeed.model_validate_json(history.content).jobs] == [2, 4]
        assert client.get(path, params={"q": "actor:nobody"}).json()["jobs"] == []
        assert client.get(path, params={"status": "unsupported"}).status_code == 422


def test_signal_pool_treats_naive_generated_at_as_utc(monkeypatch: pytest.MonkeyPatch) -> None:
    naive_utc = datetime.now(UTC).replace(tzinfo=None)
    host = SignalPoolHost(host="dell-jw22zc3", lane="forge-ci", age_s=10.0, busy=1, max=8, queued=0)

    async def naive_fetch(_pool: SignalPool) -> PoolSnapshot:
        return PoolSnapshot(
            generated_at=naive_utc,
            ttl_s=10,
            orgs={"forge-ci": PoolOrg(dispatcher=Dispatcher(hosts=[host]))},
        )

    pool = SignalPool()
    monkeypatch.setattr(SignalPool, "_fetch", naive_fetch)
    lanes = asyncio.run(pool.lanes())
    assert lanes is not None
    assert len(lanes) == 1
    # Age should be ~10s, NOT skewed by host local timezone offset (e.g. +/- 8 hours)
    assert 10.0 <= lanes[0].age_s < 15.0


def test_runtime_baselines_compute_distinct_p50_and_p95_and_pool_hold() -> None:
    from forge_dash.git_ops import (  # noqa: PLC0415
        ActionsJob,
        ActionsRepository,
        ActionsSnapshot,
        JobFilters,
        JobStatus,
        PoolHostHold,
        RunnerPlacement,
        jobs_feed,
    )

    durations = [60.0, 90.0, 100.0, 110.0, 120.0, 130.0, 140.0, 150.0, 180.0, 420.0]
    completed = [
        ActionsJob(
            id=100 + idx,
            run_id=50 + idx,
            attempt=1,
            workflow="CI",
            title=f"Run {idx}",
            branch="main",
            name="build",
            status="completed",
            conclusion="success",
            runner=None,
            placement=RunnerPlacement.DELL,
            created_at=NOW - 1000 - idx * 10,
            started_at=NOW - 500 - dur,
            completed_at=NOW - 500,
            steps=[],
        )
        for idx, dur in enumerate(durations)
    ]
    running = ActionsJob(
        id=999,
        run_id=99,
        attempt=1,
        workflow="CI",
        title="Active run",
        branch="main",
        name="build",
        status="in_progress",
        conclusion=None,
        runner=None,
        runner_name="dell-fsx3mn2-dyn-forge-ci-3",
        placement=RunnerPlacement.DELL,
        created_at=NOW - 210,
        started_at=NOW - 200,
        completed_at=None,
        steps=[],
    )
    snapshot = ActionsSnapshot(
        observed_at=NOW,
        repositories=[
            ActionsRepository(
                name="forge-ci/soldr",
                observed_at=NOW,
                partial=False,
                jobs=[*completed, running],
            )
        ],
    )
    host = SignalPoolHost(
        host="dell-fsx3mn2",
        lane="forge-ci",
        age_s=9.4,
        busy=12,
        max=24,
        queued=4,
        starting=3,
        hold=PoolHostHold(reason="drain", age_s=120.0),
    )
    feed = jobs_feed(snapshot, [host], JobFilters(status=JobStatus.RUNNING), NOW)
    assert len(feed.jobs) == 1
    active = feed.jobs[0]
    assert active.typical_s == 125.0
    assert active.p95_s == 420.0
    assert active.baseline_samples == 10
    assert feed.summary.runtime_p50_s == 125.0
    assert feed.summary.runtime_p95_s == 420.0
    assert feed.hosts is not None
    assert feed.hosts[0].starting == 3
    assert feed.hosts[0].hold is not None
    assert feed.hosts[0].hold.reason == "drain"


def test_dynamic_run_name_falls_back_to_job_name_and_respects_sample_floor() -> None:
    from forge_dash.git_ops import (  # noqa: PLC0415
        ActionsJob,
        ActionsRepository,
        ActionsSnapshot,
        JobFilters,
        JobStatus,
        RunnerPlacement,
        jobs_feed,
    )

    completed = [
        ActionsJob(
            id=200 + idx,
            run_id=60 + idx,
            attempt=1,
            workflow="CI",
            workflow_id=777,
            title=f"CI {idx}",
            branch="main",
            name="Linux x64",
            status="completed",
            conclusion="success",
            runner=None,
            placement=RunnerPlacement.DELL,
            created_at=NOW - 1000 - idx * 10,
            started_at=NOW - 400 - 100.0,
            completed_at=NOW - 400,
            steps=[],
        )
        for idx in range(3)
    ]
    dynamic_pr = ActionsJob(
        id=900,
        run_id=99,
        attempt=1,
        workflow="style: rustfmt and extract render_json",
        workflow_id=None,
        title="PR",
        branch="fix/foo",
        name="Linux x64",
        status="in_progress",
        conclusion=None,
        runner=None,
        runner_name="dell-fsx3mn2-dyn-forge-ci-1",
        placement=RunnerPlacement.DELL,
        created_at=NOW - 300,
        started_at=NOW - 250,
        completed_at=None,
        steps=[],
    )
    sparse_completed = ActionsJob(
        id=250,
        run_id=70,
        attempt=1,
        workflow="Rare",
        title="Rare",
        branch="main",
        name="rare-job",
        status="completed",
        conclusion="success",
        runner=None,
        placement=RunnerPlacement.DELL,
        created_at=NOW - 600,
        started_at=NOW - 500,
        completed_at=NOW - 460,
        steps=[],
    )
    sparse_running = ActionsJob(
        id=901,
        run_id=100,
        attempt=1,
        workflow="Rare",
        title="Rare running",
        branch="main",
        name="rare-job",
        status="in_progress",
        conclusion=None,
        runner=None,
        runner_name="dell-fsx3mn2-dyn-forge-ci-2",
        placement=RunnerPlacement.DELL,
        created_at=NOW - 300,
        started_at=NOW - 250,
        completed_at=None,
        steps=[],
    )
    snapshot = ActionsSnapshot(
        observed_at=NOW,
        repositories=[
            ActionsRepository(
                name="forge-ci/soldr",
                observed_at=NOW,
                partial=False,
                jobs=[*completed, dynamic_pr, sparse_completed, sparse_running],
            )
        ],
    )
    feed = jobs_feed(snapshot, [], JobFilters(status=JobStatus.RUNNING), NOW)
    by_id = {job.id: job for job in feed.jobs}
    # Dynamic run-name PR job falls back to repo-level "Linux x64" baseline (3 samples -> alerts!)
    assert by_id[900].typical_s == 100.0
    assert by_id[900].baseline_samples == 3
    assert by_id[900].over_typical is True
    # Sparse 1-sample job has baseline for display, but does NOT trigger over_typical alarm (<3).
    assert by_id[901].typical_s == 40.0
    assert by_id[901].baseline_samples == 1
    assert by_id[901].over_typical is False
    assert feed.summary.over_typical == 1


def test_correlate_runner_events_matches_dyn_jit_runners_server_side() -> None:
    from forge_dash.git_ops import (  # noqa: PLC0415
        ActionsJob,
        ActionsRepository,
        ActionsSnapshot,
        HostedRunnerEvent,
        RunnerEventPhase,
        RunnerPlacement,
        correlate_runner_events,
    )

    snapshot = ActionsSnapshot(
        observed_at=NOW,
        repositories=[
            ActionsRepository(
                name="forge-ci/soldr",
                observed_at=NOW,
                partial=False,
                jobs=[
                    ActionsJob(
                        id=1,
                        run_id=10,
                        attempt=1,
                        workflow="CI",
                        title="Build",
                        branch="main",
                        name="Linux x64",
                        status="in_progress",
                        conclusion=None,
                        runner="dell-fsx3mn2-dyn-forge-ci-4-jit-0123456789abcdef",
                        runner_name="dell-fsx3mn2-dyn-forge-ci-4-jit-0123456789abcdef",
                        placement=RunnerPlacement.DELL,
                        created_at=NOW - 120,
                        started_at=NOW - 100,
                        completed_at=None,
                        steps=[],
                    )
                ],
            )
        ],
    )
    event = HostedRunnerEvent(
        id="ev-1",
        host="dell-fsx3mn2",
        runner="dyn-forge-ci-4",
        job="Linux x64",
        phase=RunnerEventPhase.STARTED,
        result=None,
        observed_at=NOW - 98,
    )
    correlated = correlate_runner_events(snapshot, [event])
    assert correlated[0].repo == "forge-ci/soldr"


def _active(job_id: int, status: str, *, created: float, started: float | None) -> ActionsJob:
    return ActionsJob(
        id=job_id,
        run_id=job_id,
        attempt=1,
        workflow="CI",
        title="run",
        branch="main",
        name=f"job-{job_id}",
        status=status,
        conclusion=None,
        runner=None,
        runner_name="dell-fsx3mn2-dyn-forge-ci-3" if started is not None else None,
        placement=RunnerPlacement.DELL if started is not None else RunnerPlacement.UNASSIGNED,
        created_at=created,
        started_at=started,
        completed_at=None,
        steps=[],
    )


def test_stale_and_orphaned_jobs_do_not_count_as_live() -> None:
    """Killed jobs in stale repo snapshots and GitHub orphans stay out of live counts."""
    live = _active(1, "in_progress", created=NOW - 100, started=NOW - 90)
    zombie_queued = _active(2, "queued", created=NOW - 107 * 86400, started=None)
    zombie_running = _active(3, "in_progress", created=NOW - 6 * 86400, started=NOW - 6 * 86400)
    killed = _active(4, "in_progress", created=NOW - 900, started=NOW - 800)
    lost = _active(5, "in_progress", created=NOW - 9000, started=NOW - 8000)
    snapshot = ActionsSnapshot(
        observed_at=NOW,
        repositories=[
            ActionsRepository(
                name="forge-ci/soldr",
                observed_at=NOW,
                partial=False,
                jobs=[live, zombie_queued, zombie_running],
            ),
            ActionsRepository(
                name="forge-ci/zccache", observed_at=NOW - 600, partial=True, jobs=[killed]
            ),
            ActionsRepository(
                name="forge-ci/kernal-api", observed_at=NOW - 7200, partial=True, jobs=[lost]
            ),
            ActionsRepository(name="forge-ci/reld", observed_at=None, partial=True, jobs=[lost]),
        ],
    )
    feed = jobs_feed(snapshot, [], JobFilters(), NOW)
    assert feed.summary.running == 1
    assert feed.summary.dell == 1
    assert feed.summary.queued == 0
    assert feed.summary.oldest_wait_s is None
    assert feed.summary.stale_running == 1
    assert [(job.repo, job.id, job.stale) for job in feed.jobs] == [
        ("forge-ci/soldr", 1, False),
        ("forge-ci/zccache", 4, True),
    ]
    assert feed.limited_repositories == [
        "forge-ci/kernal-api",
        "forge-ci/reld",
        "forge-ci/zccache",
    ]
