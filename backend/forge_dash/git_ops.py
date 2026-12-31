"""Validated GitHub Actions metadata for the signed-in dashboard."""

from __future__ import annotations

import re
from collections import defaultdict
from dataclasses import dataclass
from enum import Enum
from statistics import median
from typing import Annotated

from pydantic import BaseModel, Field

from forge_dash.git_ops_eta import (
    JobEta,
    estimate_queued_eta,
    estimate_running_eta,
    lane_is_saturated,
)
from forge_dash.git_ops_history_store import ObservedDurationQuery, RollingDurationStore


@dataclass(frozen=True, slots=True)
class SnapshotLimits:
    max_bytes: int = 8 * 1024 * 1024
    fresh_s: int = 360
    hour_s: int = 3600
    recent_s: int = 900


SNAPSHOT_LIMITS = SnapshotLimits()

# A repository snapshot older than this no longer says anything about which of
# its jobs are still active: drop its queued/running rows instead of showing them.
STALE_ACTIVE_DROP_S = SNAPSHOT_LIMITS.hour_s
# GitHub cancels a job that waits in the queue for more than 24 hours and stops a
# self-hosted job after 5 days, so a row past either limit is an orphan GitHub
# never resolved (for example a run stuck "queued" since its runner went away).
MAX_QUEUE_S = 24 * SNAPSHOT_LIMITS.hour_s
MAX_RUNTIME_S = 5 * 24 * SNAPSHOT_LIMITS.hour_s


@dataclass(frozen=True, slots=True)
class Baseline:
    limit: int = 30
    workflow_min_samples: int = 2
    min_samples_for_alert: int = 3
    over_typical: int = 2


BASELINE = Baseline()


class JobStatus(Enum):
    ACTIVE = "active"
    QUEUED = "queued"
    RUNNING = "running"
    FINISHED = "finished"
    FAILED = "failed"
    OVER_TYPICAL = "over_typical"


class Ref(Enum):
    MAIN = "main"
    MERGE_GROUP = "merge_group"
    PR = "pr"
    BRANCH = "branch"


class RunnerPlacement(Enum):
    DELL = "Dell"
    GITHUB_HOSTED = "GitHub hosted"
    OTHER_RUNNER = "Other runner"
    UNASSIGNED = "Unassigned"


class RunnerEventPhase(Enum):
    STARTED = "started"
    FINISHED = "finished"


class JobLifecycleState(Enum):
    QUEUED = "queued"
    RUNNING = "running"
    FINISHED = "finished"


Epoch = Annotated[float, Field(gt=0, allow_inf_nan=False)]


class JobStepTiming(BaseModel):
    name: str
    status: str
    conclusion: str | None = None
    started_at: Epoch | None = None
    completed_at: Epoch | None = None


class ActionsJob(BaseModel):
    id: int
    run_id: int
    attempt: int
    workflow: str | None
    workflow_id: int | None = None
    title: str
    branch: str | None
    name: str
    status: str
    conclusion: str | None
    runner: str | None
    placement: RunnerPlacement
    created_at: Epoch
    started_at: Epoch | None
    completed_at: Epoch | None
    steps: list[tuple[str, str, str | None]] = Field(max_length=200)
    step_timings: list[JobStepTiming] = Field(default_factory=list, max_length=200)
    html_url: str | None = None
    head_sha: str | None = None
    actor: str | None = None
    pr_number: int | None = None
    runner_name: str | None = None
    runner_group_name: str | None = None
    labels: list[str] = Field(default_factory=list)
    event: str | None = None


class ActionsRepository(BaseModel):
    name: str = Field(pattern=r"^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$")
    observed_at: Epoch | None
    partial: bool
    jobs: list[ActionsJob] = Field(max_length=4500)


class ActionsSnapshot(BaseModel):
    observed_at: Epoch
    repositories: list[ActionsRepository] = Field(max_length=100)


class RunnerEvent(BaseModel):
    id: str = Field(min_length=1, max_length=384)
    runner: str = Field(min_length=1, max_length=150)
    job: str = Field(min_length=1, max_length=500)
    phase: RunnerEventPhase
    result: str | None = Field(default=None, max_length=40)
    observed_at: Epoch


class HostedRunnerEvent(RunnerEvent):
    host: str
    repo: str | None = None


class GitOpsFeed(BaseModel):
    now: float | None = None
    actions: ActionsSnapshot | None
    runner_events: list[HostedRunnerEvent]


class PoolHostHold(BaseModel):
    reason: str
    age_s: Annotated[float, Field(ge=0, allow_inf_nan=False)]


class PoolHost(BaseModel):
    host: str
    lane: str
    age_s: Annotated[float, Field(ge=0, allow_inf_nan=False)]
    busy: Annotated[int, Field(ge=0)]
    max: Annotated[int, Field(ge=0)]
    queued: Annotated[int, Field(ge=0)]
    starting: Annotated[int, Field(ge=0)] = 0
    hold: PoolHostHold | None = None


@dataclass(frozen=True, slots=True)
class RuntimeBaseline:
    p50_s: float
    p95_s: float
    samples: int


@dataclass(frozen=True, slots=True)
class BaselineIndex:
    by_workflow: dict[tuple[int | str | None, str], RuntimeBaseline]
    by_job_name: dict[str, RuntimeBaseline]

    def resolve(self, job: ActionsJob) -> RuntimeBaseline | None:
        workflow_key: int | str | None = (
            job.workflow_id if job.workflow_id is not None else job.workflow
        )
        specific = self.by_workflow.get((workflow_key, job.name))
        fallback = self.by_job_name.get(job.name)
        if specific is not None and (
            specific.samples >= BASELINE.workflow_min_samples
            or fallback is None
            or fallback.samples <= specific.samples
        ):
            return specific
        return fallback if fallback is not None else specific


class JobFilters(BaseModel):
    org: str = Field(default="", max_length=100)
    repo: str = Field(default="", max_length=200)
    host: str = Field(default="", max_length=150)
    status: JobStatus = JobStatus.ACTIVE
    ref: Ref | None = None
    q: str = Field(default="", max_length=200)


class LiveJob(ActionsJob):
    repo: str
    state: JobLifecycleState
    ref: Ref
    host: str
    slot: str | None
    stale: bool
    waited_s: float | None
    runtime_s: float | None
    typical_s: float | None
    p95_s: float | None = None
    baseline_samples: int = 0
    eta: JobEta | None = None

    @property
    def over_typical(self) -> bool:
        if (
            self.runtime_s is None
            or self.typical_s is None
            or self.baseline_samples < BASELINE.min_samples_for_alert
        ):
            return False
        if self.p95_s is not None and self.p95_s > self.typical_s:
            return self.runtime_s > self.p95_s
        return self.runtime_s > BASELINE.over_typical * self.typical_s


class JobsSummary(BaseModel):
    running: int = 0
    dell: int = 0
    hosted: int = 0
    other: int = 0
    queued: int = 0
    stale_running: int = 0
    stale_queued: int = 0
    oldest_wait_s: float | None = None
    wait_p50_s: float | None = None
    wait_p95_s: float | None = None
    runtime_p50_s: float | None = None
    runtime_p95_s: float | None = None
    over_typical: int = 0
    failed: int = 0
    finished: int = 0


class JobCompletion(BaseModel):
    repo: str
    id: int
    conclusion: str


class JobsFeed(BaseModel):
    observed_at: Epoch | None
    now: float
    repositories: list[str]
    limited_repositories: list[str]
    hosts: list[PoolHost] | None
    host_options: list[str]
    summary: JobsSummary
    filtered_summary: JobsSummary | None = None
    jobs: list[LiveJob]
    completions: list[JobCompletion]


def runner_location(job: ActionsJob) -> tuple[str, str | None]:
    runner = job.runner_name or job.runner or ""
    host, separator, slot = runner.lower().partition("-dyn-")
    if separator and host.startswith("dell-") and slot:
        return host, re.sub(r"-jit-[0-9a-f]{16}$", "", slot)
    if runner.lower().startswith("dell-"):
        return "-".join(runner.lower().split("-")[:2]), None
    return job.placement.value, None


def ref_class(job: ActionsJob) -> Ref:
    if job.event == "merge_group":
        return Ref.MERGE_GROUP
    if job.pr_number is not None or job.event in {"pull_request", "pull_request_target"}:
        return Ref.PR
    return Ref.MAIN if job.branch == "main" else Ref.BRANCH


def failed(job: ActionsJob) -> bool:
    return job.conclusion in {"failure", "timed_out"}


def _nearest_rank_percentile(sorted_values: list[float], percentile: int) -> float | None:
    if not sorted_values:
        return None
    index = max(0, min(len(sorted_values) - 1, (len(sorted_values) * percentile + 99) // 100 - 1))
    return sorted_values[index]


def _build_baseline(samples: list[float]) -> RuntimeBaseline | None:
    if not samples:
        return None
    ordered = sorted(samples)
    p95_s = _nearest_rank_percentile(ordered, 95)
    if p95_s is None:
        return None
    return RuntimeBaseline(p50_s=median(ordered), p95_s=p95_s, samples=len(ordered))


def _runtime_baselines(jobs: list[ActionsJob]) -> BaselineIndex:
    by_workflow_samples: defaultdict[tuple[int | str | None, str], list[float]] = defaultdict(list)
    by_job_samples: defaultdict[str, list[float]] = defaultdict(list)
    for job in sorted(jobs, key=lambda job: job.completed_at or 0, reverse=True):
        if (
            job.conclusion == "success"
            and job.started_at is not None
            and job.completed_at is not None
            and job.completed_at > job.started_at
        ):
            duration_s = job.completed_at - job.started_at
            workflow_key: int | str | None = (
                job.workflow_id if job.workflow_id is not None else job.workflow
            )
            wf_bucket = by_workflow_samples[workflow_key, job.name]
            if len(wf_bucket) < BASELINE.limit:
                wf_bucket.append(duration_s)
            name_bucket = by_job_samples[job.name]
            if len(name_bucket) < BASELINE.limit:
                name_bucket.append(duration_s)
    by_workflow = {
        key: baseline
        for key, samples in by_workflow_samples.items()
        if (baseline := _build_baseline(samples)) is not None
    }
    by_job_name = {
        key: baseline
        for key, samples in by_job_samples.items()
        if (baseline := _build_baseline(samples)) is not None
    }
    return BaselineIndex(by_workflow=by_workflow, by_job_name=by_job_name)


def _resolve_job_baseline(
    repo_name: str,
    job: ActionsJob,
    snapshot_baselines: BaselineIndex,
    store: RollingDurationStore,
) -> RuntimeBaseline | None:
    workflow_key: int | str | None = (
        job.workflow_id if job.workflow_id is not None else job.workflow
    )
    store_samples = store.job_durations(
        ObservedDurationQuery(repo=repo_name, workflow_key=workflow_key, job_name=job.name)
    )
    store_baseline = _build_baseline(store_samples) if store_samples else None
    snapshot_baseline = snapshot_baselines.resolve(job)
    if store_baseline is None:
        return snapshot_baseline
    if snapshot_baseline is None:
        return store_baseline
    return (
        store_baseline if store_baseline.samples >= snapshot_baseline.samples else snapshot_baseline
    )


def _orphaned(job: ActionsJob, now: float) -> bool:
    if job.status == "in_progress":
        return job.started_at is not None and now - job.started_at > MAX_RUNTIME_S
    return now - job.created_at > MAX_QUEUE_S


def _live_jobs(
    repo: ActionsRepository,
    now: float,
    *,
    stale: bool,
    store: RollingDurationStore,
) -> list[LiveJob]:
    baselines = _runtime_baselines(repo.jobs)
    expired = repo.observed_at is None or now - repo.observed_at > STALE_ACTIVE_DROP_S
    jobs: list[LiveJob] = []
    for job in repo.jobs:
        completed = job.completed_at
        started = job.started_at
        state: JobLifecycleState
        if job.status == "completed":
            if completed is None or now - completed > SNAPSHOT_LIMITS.hour_s:
                continue
            state = JobLifecycleState.FINISHED
        else:
            if expired or _orphaned(job, now):
                continue
            state = (
                JobLifecycleState.RUNNING
                if job.status == "in_progress"
                else JobLifecycleState.QUEUED
            )
        host, slot = runner_location(job)
        wait_end = now if state is JobLifecycleState.QUEUED else started
        baseline = _resolve_job_baseline(repo.name, job, baselines, store)
        jobs.append(
            LiveJob.model_validate(
                {
                    **job.model_dump(),
                    "repo": repo.name,
                    "state": state,
                    "ref": ref_class(job),
                    "host": host,
                    "slot": slot,
                    "stale": stale,
                    "waited_s": (
                        max(0, wait_end - job.created_at) if wait_end is not None else None
                    ),
                    "runtime_s": (
                        max(0, (completed or now) - started)
                        if started is not None and state is not JobLifecycleState.QUEUED
                        else None
                    ),
                    "typical_s": baseline.p50_s if baseline is not None else None,
                    "p95_s": baseline.p95_s if baseline is not None else None,
                    "baseline_samples": baseline.samples if baseline is not None else 0,
                }
            )
        )
    return jobs


def _matches_state(job: LiveJob, status: JobStatus, now: float) -> bool:
    match status:
        case JobStatus.ACTIVE:
            return job.state is not JobLifecycleState.FINISHED
        case JobStatus.FINISHED:
            return job.state is JobLifecycleState.FINISHED and (
                failed(job)
                or (
                    job.completed_at is not None
                    and now - job.completed_at <= SNAPSHOT_LIMITS.recent_s
                )
            )
        case JobStatus.FAILED:
            return job.state is JobLifecycleState.FINISHED and failed(job)
        case JobStatus.OVER_TYPICAL:
            return job.state is JobLifecycleState.RUNNING and job.over_typical
        case JobStatus.QUEUED:
            return job.state is JobLifecycleState.QUEUED
        case JobStatus.RUNNING:
            return job.state is JobLifecycleState.RUNNING


def _has_scope_filters(filters: JobFilters) -> bool:
    return bool(
        filters.org or filters.repo or filters.host or filters.ref is not None or filters.q.strip()
    )


def _matches_scope(job: LiveJob, filters: JobFilters) -> bool:
    if not (
        (not filters.org or job.repo.split("/")[0].casefold() == filters.org.casefold())
        and (not filters.repo or job.repo.casefold() == filters.repo.casefold())
        and (not filters.host or job.host.casefold() == filters.host.casefold())
        and (filters.ref is None or job.ref == filters.ref)
    ):
        return False
    fields = {
        "repo": job.repo,
        "job": job.name,
        "actor": job.actor or "",
        "workflow": job.workflow or "",
        "ref": f"{job.branch or ''} {job.head_sha or ''} {job.pr_number or ''}",
        "host": job.host,
    }
    haystack = " ".join((*fields.values(), job.title, job.runner_name or "", *job.labels))
    for term in filters.q.casefold().split():
        key, separator, value = term.partition(":")
        if separator and key in fields:
            if value not in fields[key].casefold():
                return False
        elif term not in haystack.casefold():
            return False
    return True


def _matches(job: LiveJob, filters: JobFilters, now: float) -> bool:
    return _matches_state(job, filters.status, now) and _matches_scope(job, filters)


def _summarize(jobs: list[LiveJob], now: float) -> JobsSummary:
    # Rows from a stale repository snapshot are reported apart from the live
    # counts: a job killed or cancelled since that snapshot still reads active.
    stale_running = sum(job.state is JobLifecycleState.RUNNING and job.stale for job in jobs)
    stale_queued = sum(job.state is JobLifecycleState.QUEUED and job.stale for job in jobs)
    running = [job for job in jobs if job.state is JobLifecycleState.RUNNING and not job.stale]
    queued = [job for job in jobs if job.state is JobLifecycleState.QUEUED and not job.stale]
    finished = [job for job in jobs if job.state is JobLifecycleState.FINISHED]
    fresh_jobs = [job for job in jobs if not job.stale]
    fresh_finished = [job for job in finished if not job.stale]
    waits = sorted(
        job.waited_s
        for job in fresh_jobs
        if job.state is not JobLifecycleState.QUEUED
        and job.waited_s is not None
        and job.started_at is not None
        and now - job.started_at <= SNAPSHOT_LIMITS.hour_s
    )
    runtimes = sorted(
        job.runtime_s
        for job in fresh_finished
        if job.conclusion == "success" and job.runtime_s is not None and job.runtime_s > 0
    )
    dell_count = sum(job.host.startswith("dell-") for job in running)
    hosted_count = sum(job.placement is RunnerPlacement.GITHUB_HOSTED for job in running)
    return JobsSummary(
        running=len(running),
        dell=dell_count,
        hosted=hosted_count,
        other=max(0, len(running) - dell_count - hosted_count),
        queued=len(queued),
        stale_running=stale_running,
        stale_queued=stale_queued,
        oldest_wait_s=max((job.waited_s or 0 for job in queued), default=None),
        wait_p50_s=median(waits) if waits else None,
        wait_p95_s=_nearest_rank_percentile(waits, 95),
        runtime_p50_s=median(runtimes) if runtimes else None,
        runtime_p95_s=_nearest_rank_percentile(runtimes, 95),
        over_typical=sum(job.over_typical for job in running),
        failed=sum(failed(job) for job in fresh_finished),
        finished=len(fresh_finished),
    )


def _attach_etas(
    jobs: list[LiveJob],
    hosts: list[PoolHost] | None,
    store: RollingDurationStore,
    now: float,
) -> list[LiveJob]:
    enriched: list[LiveJob] = []
    active_rem_by_org: defaultdict[str, list[float]] = defaultdict(list)
    wait_samples = [
        job.waited_s
        for job in jobs
        if job.state is not JobLifecycleState.QUEUED
        and not job.stale
        and job.waited_s is not None
        and job.started_at is not None
        and now - job.started_at <= SNAPSHOT_LIMITS.hour_s
    ]
    for job in jobs:
        if job.state is JobLifecycleState.RUNNING:
            eta = estimate_running_eta(job.repo, job, job.runtime_s, store, now)
            if eta is not None:
                if eta.remaining_p50_s is not None:
                    org = job.repo.split("/")[0].casefold()
                    active_rem_by_org[org].append(eta.remaining_p50_s)
                enriched.append(job.model_copy(update={"eta": eta}))
                continue
        enriched.append(job)
    queued_positions: defaultdict[str, int] = defaultdict(int)
    queued_order = sorted(
        (idx for idx, job in enumerate(enriched) if job.state is JobLifecycleState.QUEUED),
        key=lambda idx: enriched[idx].created_at,
    )
    for idx in queued_order:
        job = enriched[idx]
        org = job.repo.split("/")[0].casefold()
        pos = queued_positions[org]
        queued_positions[org] += 1
        eta = estimate_queued_eta(
            job.repo,
            job,
            job.waited_s,
            queue_position=pos,
            active_lane_remaining_s=active_rem_by_org.get(org, []),
            lane_saturated=lane_is_saturated(org, hosts),
            wait_samples=wait_samples,
            store=store,
            now=now,
        )
        if eta is not None:
            enriched[idx] = job.model_copy(update={"eta": eta})
    return enriched


def jobs_feed(
    snapshot: ActionsSnapshot | None,
    hosts: list[PoolHost] | None,
    filters: JobFilters,
    now: float,
    *,
    history_store: RollingDurationStore | None = None,
) -> JobsFeed:
    repositories = snapshot.repositories if snapshot else []
    store = history_store if history_store is not None else RollingDurationStore()
    if snapshot is not None and history_store is None:
        store.record_snapshot(snapshot)
    jobs: list[LiveJob] = []
    limited: list[str] = []
    for repo in repositories:
        stale = repo.observed_at is None or now - repo.observed_at > SNAPSHOT_LIMITS.fresh_s
        if stale or repo.partial:
            limited.append(repo.name)
        jobs.extend(_live_jobs(repo, now, stale=stale, store=store))
    jobs = _attach_etas(jobs, hosts, store, now)
    scoped = [job for job in jobs if _matches_scope(job, filters)]
    filtered_summary = _summarize(scoped, now) if _has_scope_filters(filters) else None
    return JobsFeed(
        observed_at=snapshot.observed_at if snapshot else None,
        now=now,
        repositories=sorted(repo.name for repo in repositories),
        limited_repositories=sorted(limited),
        hosts=hosts,
        host_options=sorted({job.host for job in jobs} | {host.host for host in hosts or []}),
        summary=_summarize(jobs, now),
        filtered_summary=filtered_summary,
        jobs=[job for job in scoped if _matches_state(job, filters.status, now)],
        completions=[
            JobCompletion(repo=job.repo, id=job.id, conclusion=job.conclusion)
            for job in jobs
            if job.state is JobLifecycleState.FINISHED
            and not job.stale
            and job.conclusion is not None
            and job.completed_at is not None
            and 0 <= now - job.completed_at <= SNAPSHOT_LIMITS.recent_s
        ],
    )


def _normalize_runner_key(host: str, runner: str) -> str:
    cleaned = runner.lower().replace("-runner-", "-")
    cleaned = re.sub(r"-jit-[0-9a-f]{16}$", "", cleaned)
    host_prefix = f"{host.lower()}-"
    return cleaned if cleaned.startswith(host_prefix) else f"{host_prefix}{cleaned}"


@dataclass(frozen=True, slots=True)
class _RunnerJobRef:
    repo: str
    runner_key: str
    job_name: str
    started_at: float | None
    completed_at: float | None


def _match_event_repo(event: HostedRunnerEvent, refs: list[_RunnerJobRef]) -> str | None:
    event_key = _normalize_runner_key(event.host, event.runner)
    best_repo: str | None = None
    best_distance = 301.0
    for ref in refs:
        if ref.runner_key != event_key or ref.job_name != event.job:
            continue
        ts = ref.started_at if event.phase is RunnerEventPhase.STARTED else ref.completed_at
        if ts is not None and (distance := abs(event.observed_at - ts)) < best_distance:
            best_distance = distance
            best_repo = ref.repo
    return best_repo


def correlate_runner_events(
    snapshot: ActionsSnapshot | None, events: list[HostedRunnerEvent]
) -> list[HostedRunnerEvent]:
    if snapshot is None or not events:
        return events
    refs = [
        _RunnerJobRef(
            repo=repo.name,
            runner_key=_normalize_runner_key(runner_location(job)[0], raw_runner),
            job_name=job.name,
            started_at=job.started_at,
            completed_at=job.completed_at,
        )
        for repo in snapshot.repositories
        for job in repo.jobs
        if (raw_runner := job.runner_name or job.runner)
    ]
    return [
        event
        if event.repo is not None or (matched := _match_event_repo(event, refs)) is None
        else event.model_copy(update={"repo": matched})
        for event in events
    ]
