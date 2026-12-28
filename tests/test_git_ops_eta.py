from __future__ import annotations

from forge_dash.git_ops import (
    ActionsJob,
    ActionsRepository,
    ActionsSnapshot,
    JobFilters,
    JobStatus,
    JobStepTiming,
    PoolHost,
    RunnerPlacement,
    jobs_feed,
)
from forge_dash.git_ops_eta import EtaBasis, EtaConfidence
from forge_dash.git_ops_history_store import ObservedDurationQuery, RollingDurationStore

NOW = 1_800_000_000.0


def _completed_job(
    job_id: int,
    *,
    total_s: float,
    step1_s: float,
    step2_s: float,
) -> ActionsJob:
    start = NOW - 5000.0 - job_id * 100.0
    return ActionsJob(
        id=job_id,
        run_id=job_id + 1000,
        attempt=1,
        workflow="CI",
        workflow_id=42,
        title=f"Run {job_id}",
        branch="main",
        name="build",
        status="completed",
        conclusion="success",
        runner="dell-fsx3mn2-dyn-forge-ci-1",
        placement=RunnerPlacement.DELL,
        created_at=start - 10.0,
        started_at=start,
        completed_at=start + total_s,
        steps=[
            ("Checkout", "completed", "success"),
            ("Compile", "completed", "success"),
            ("Test", "completed", "success"),
        ],
        step_timings=[
            JobStepTiming(
                name="Checkout",
                status="completed",
                conclusion="success",
                started_at=start,
                completed_at=start + step1_s,
            ),
            JobStepTiming(
                name="Compile",
                status="completed",
                conclusion="success",
                started_at=start + step1_s,
                completed_at=start + step1_s + step2_s,
            ),
            JobStepTiming(
                name="Test",
                status="completed",
                conclusion="success",
                started_at=start + step1_s + step2_s,
                completed_at=start + total_s,
            ),
        ],
    )


def test_rolling_duration_store_deduplicates_repeated_polls() -> None:
    store = RollingDurationStore(window_runs=5)
    job = _completed_job(1, total_s=300.0, step1_s=20.0, step2_s=180.0)
    store.record_job("forge-ci/soldr", job)
    store.record_job("forge-ci/soldr", job)
    query = ObservedDurationQuery(repo="forge-ci/soldr", workflow_key=42, job_name="build")
    assert store.job_durations(query) == [300.0]
    assert store.step_durations(query, "Compile") == [180.0]
    assert store.tail_from_step(query, "Compile") == [280.0]


def test_eta_tier1_step_profile_and_tier2_overdue_survival() -> None:
    completed = [
        _completed_job(i, total_s=300.0 + i * 20.0, step1_s=20.0, step2_s=180.0)
        for i in range(1, 9)
    ]
    # Running job currently 80s into Compile (tail from Compile in history is 300..440s)
    running_in_step = ActionsJob(
        id=900,
        run_id=9000,
        attempt=1,
        workflow="CI",
        workflow_id=42,
        title="Active step job",
        branch="main",
        name="build",
        status="in_progress",
        conclusion=None,
        runner="dell-fsx3mn2-dyn-forge-ci-2",
        runner_name="dell-fsx3mn2-dyn-forge-ci-2",
        placement=RunnerPlacement.DELL,
        created_at=NOW - 110.0,
        started_at=NOW - 100.0,
        completed_at=None,
        steps=[
            ("Checkout", "completed", "success"),
            ("Compile", "in_progress", None),
            ("Test", "queued", None),
        ],
        step_timings=[
            JobStepTiming(
                name="Checkout",
                status="completed",
                conclusion="success",
                started_at=NOW - 100.0,
                completed_at=NOW - 80.0,
            ),
            JobStepTiming(
                name="Compile",
                status="in_progress",
                conclusion=None,
                started_at=NOW - 80.0,
                completed_at=None,
            ),
            JobStepTiming(name="Test", status="queued"),
        ],
    )
    # Overdue job with no step timings (Tier 2 survival -> overdue, never 0m left)
    overdue_job = ActionsJob(
        id=901,
        run_id=9001,
        attempt=1,
        workflow="CI",
        workflow_id=42,
        title="Stuck job",
        branch="main",
        name="build",
        status="in_progress",
        conclusion=None,
        runner="dell-fsx3mn2-dyn-forge-ci-3",
        runner_name="dell-fsx3mn2-dyn-forge-ci-3",
        placement=RunnerPlacement.DELL,
        created_at=NOW - 1010.0,
        started_at=NOW - 1000.0,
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
                jobs=[*completed, running_in_step, overdue_job],
            )
        ],
    )
    feed = jobs_feed(snapshot, [], JobFilters(status=JobStatus.RUNNING), NOW)
    by_id = {job.id: job for job in feed.jobs}

    step_eta = by_id[900].eta
    assert step_eta is not None
    assert step_eta.basis == EtaBasis.STEP_PROFILE
    assert step_eta.confidence == EtaConfidence.HIGH
    assert step_eta.remaining_p50_s is not None
    assert step_eta.remaining_p50_s > 200.0
    assert step_eta.finish_at_p50 is not None
    assert step_eta.overdue_s is None

    overdue_eta = by_id[901].eta
    assert overdue_eta is not None
    assert overdue_eta.basis == EtaBasis.JOB_SURVIVAL
    assert overdue_eta.confidence == EtaConfidence.LOW
    assert overdue_eta.remaining_p50_s is None
    assert overdue_eta.overdue_s is not None
    assert overdue_eta.overdue_s > 500.0


def test_eta_tier3_queued_job_uses_saturated_lane_slot_release() -> None:
    completed = [_completed_job(i, total_s=300.0, step1_s=20.0, step2_s=180.0) for i in range(1, 5)]
    running = ActionsJob(
        id=910,
        run_id=9100,
        attempt=1,
        workflow="CI",
        workflow_id=42,
        title="Running",
        branch="main",
        name="build",
        status="in_progress",
        conclusion=None,
        runner="dell-fsx3mn2-dyn-forge-ci-1",
        runner_name="dell-fsx3mn2-dyn-forge-ci-1",
        placement=RunnerPlacement.DELL,
        created_at=NOW - 210.0,
        started_at=NOW - 200.0,
        completed_at=None,
        steps=[],
    )
    queued = ActionsJob(
        id=911,
        run_id=9101,
        attempt=1,
        workflow="CI",
        workflow_id=42,
        title="Queued",
        branch="main",
        name="build",
        status="queued",
        conclusion=None,
        runner=None,
        placement=RunnerPlacement.UNASSIGNED,
        created_at=NOW - 30.0,
        started_at=None,
        completed_at=None,
        steps=[],
    )
    saturated_host = PoolHost(
        host="dell-fsx3mn2", lane="forge-ci", age_s=5.0, busy=24, max=24, queued=1
    )
    snapshot = ActionsSnapshot(
        observed_at=NOW,
        repositories=[
            ActionsRepository(
                name="forge-ci/soldr",
                observed_at=NOW,
                partial=False,
                jobs=[*completed, running, queued],
            )
        ],
    )
    feed = jobs_feed(snapshot, [saturated_host], JobFilters(status=JobStatus.QUEUED), NOW)
    assert len(feed.jobs) == 1
    queued_eta = feed.jobs[0].eta
    assert queued_eta is not None
    assert queued_eta.basis == EtaBasis.QUEUE_PLUS_JOB
    # Running job has ~100s remaining, plus 300s job runtime -> ~400s total.
    assert queued_eta.queue_wait_p50_s == 100.0
    assert queued_eta.remaining_p50_s == 400.0


def test_live_jobs_uses_rolling_duration_store_when_snapshot_has_no_completed_runs() -> None:
    store = RollingDurationStore(window_runs=50)
    for i in range(1, 6):
        store.record_job(
            "forge-ci/soldr",
            _completed_job(i, total_s=300.0 + i * 10.0, step1_s=20.0, step2_s=180.0),
        )
    running = ActionsJob(
        id=920,
        run_id=9200,
        attempt=1,
        workflow="CI",
        workflow_id=42,
        title="Running without snapshot completions",
        branch="main",
        name="build",
        status="in_progress",
        conclusion=None,
        runner="dell-fsx3mn2-dyn-forge-ci-1",
        runner_name="dell-fsx3mn2-dyn-forge-ci-1",
        placement=RunnerPlacement.DELL,
        created_at=NOW - 910.0,
        started_at=NOW - 900.0,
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
                jobs=[running],
            )
        ],
    )
    feed = jobs_feed(snapshot, [], JobFilters(status=JobStatus.RUNNING), NOW, history_store=store)
    assert len(feed.jobs) == 1
    live = feed.jobs[0]
    assert live.baseline_samples == 5
    assert live.typical_s == 330.0
    assert live.p95_s == 350.0
    assert live.over_typical is True
    assert feed.summary.over_typical == 1


def test_eta_step_sum_reports_overdue_when_active_final_step_exceeds_history() -> None:
    store = RollingDurationStore(window_runs=50)
    # Record 1 run so tail_from_step (< MIN_SURVIVAL_SAMPLES=2) falls back to step sum.
    store.record_job(
        "forge-ci/soldr",
        _completed_job(1, total_s=300.0, step1_s=20.0, step2_s=180.0),
    )
    overdue_final_step = ActionsJob(
        id=930,
        run_id=9300,
        attempt=1,
        workflow="CI",
        workflow_id=42,
        title="Overdue final step",
        branch="main",
        name="build",
        status="in_progress",
        conclusion=None,
        runner="dell-fsx3mn2-dyn-forge-ci-1",
        runner_name="dell-fsx3mn2-dyn-forge-ci-1",
        placement=RunnerPlacement.DELL,
        created_at=NOW - 600.0,
        started_at=NOW - 590.0,
        completed_at=None,
        steps=[
            ("Checkout", "completed", "success"),
            ("Compile", "completed", "success"),
            ("Test", "in_progress", None),
        ],
        step_timings=[
            JobStepTiming(
                name="Checkout",
                status="completed",
                conclusion="success",
                started_at=NOW - 590.0,
                completed_at=NOW - 570.0,
            ),
            JobStepTiming(
                name="Compile",
                status="completed",
                conclusion="success",
                started_at=NOW - 570.0,
                completed_at=NOW - 390.0,
            ),
            # Historical Test step was 100s; currently elapsed 390s -> overdue by 290s!
            JobStepTiming(
                name="Test",
                status="in_progress",
                conclusion=None,
                started_at=NOW - 390.0,
                completed_at=None,
            ),
        ],
    )
    snapshot = ActionsSnapshot(
        observed_at=NOW,
        repositories=[
            ActionsRepository(
                name="forge-ci/soldr",
                observed_at=NOW,
                partial=False,
                jobs=[overdue_final_step],
            )
        ],
    )
    feed = jobs_feed(snapshot, [], JobFilters(status=JobStatus.RUNNING), NOW, history_store=store)
    assert len(feed.jobs) == 1
    eta = feed.jobs[0].eta
    assert eta is not None
    assert eta.basis == EtaBasis.STEP_PROFILE
    assert eta.confidence == EtaConfidence.LOW
    assert eta.remaining_p50_s is None
    assert eta.remaining_p95_s is None
    assert eta.overdue_s == 290.0
