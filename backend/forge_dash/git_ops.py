"""Validated GitHub Actions metadata for the signed-in dashboard."""

from __future__ import annotations

import re
from collections import defaultdict
from dataclasses import dataclass
from statistics import median
from typing import Annotated, Literal

from pydantic import BaseModel, Field

MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024
FRESH_S = 360
HOUR_S = 3600
RECENT_S = 900
BASELINE_LIMIT = 30
OVER_TYPICAL = 2
JobStatus = Literal["active", "queued", "running", "finished", "failed", "over_typical"]
Ref = Literal["main", "merge_group", "pr", "branch"]
Epoch = Annotated[float, Field(gt=0, allow_inf_nan=False)]


class ActionsJob(BaseModel):
    id: int
    run_id: int
    attempt: int
    workflow: str | None
    title: str
    branch: str | None
    name: str
    status: str
    conclusion: str | None
    runner: str | None
    placement: Literal["Dell", "GitHub hosted", "Other runner", "Unassigned"]
    created_at: Epoch
    started_at: Epoch | None
    completed_at: Epoch | None
    steps: list[tuple[str, str, str | None]] = Field(max_length=200)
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
    phase: Literal["started", "finished"]
    result: str | None = Field(default=None, max_length=40)
    observed_at: Epoch


class HostedRunnerEvent(RunnerEvent):
    host: str


class GitOpsFeed(BaseModel):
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


class JobFilters(BaseModel):
    org: str = Field(default="", max_length=100)
    repo: str = Field(default="", max_length=200)
    host: str = Field(default="", max_length=150)
    status: JobStatus = "active"
    ref: Ref | None = None
    q: str = Field(default="", max_length=200)


class LiveJob(ActionsJob):
    repo: str
    state: Literal["queued", "running", "finished"]
    ref: Ref
    host: str
    slot: str | None
    stale: bool
    waited_s: float | None
    runtime_s: float | None
    typical_s: float | None
    p95_s: float | None = None
    baseline_samples: int = 0

    @property
    def over_typical(self) -> bool:
        return (
            self.runtime_s is not None
            and self.typical_s is not None
            and self.runtime_s > OVER_TYPICAL * self.typical_s
        )


class JobsSummary(BaseModel):
    running: int = 0
    dell: int = 0
    hosted: int = 0
    queued: int = 0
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
    jobs: list[LiveJob]
    completions: list[JobCompletion]


def runner_location(job: ActionsJob) -> tuple[str, str | None]:
    runner = job.runner_name or job.runner or ""
    host, separator, slot = runner.lower().partition("-dyn-")
    if separator and host.startswith("dell-") and slot:
        return host, re.sub(r"-jit-[0-9a-f]{16}$", "", slot)
    if runner.lower().startswith("dell-"):
        return "-".join(runner.lower().split("-")[:2]), None
    return job.placement, None


def ref_class(job: ActionsJob) -> Ref:
    if job.event == "merge_group":
        return "merge_group"
    if job.pr_number is not None or job.event in {"pull_request", "pull_request_target"}:
        return "pr"
    return "main" if job.branch == "main" else "branch"


def failed(job: ActionsJob) -> bool:
    return job.conclusion in {"failure", "timed_out"}


def _nearest_rank_percentile(sorted_values: list[float], percentile: int) -> float | None:
    if not sorted_values:
        return None
    index = max(0, min(len(sorted_values) - 1, (len(sorted_values) * percentile + 99) // 100 - 1))
    return sorted_values[index]


def _runtime_baselines(jobs: list[ActionsJob]) -> dict[tuple[str | None, str], RuntimeBaseline]:
    durations: defaultdict[tuple[str | None, str], list[float]] = defaultdict(list)
    for job in sorted(jobs, key=lambda job: job.completed_at or 0, reverse=True):
        if (
            job.conclusion == "success"
            and job.started_at is not None
            and job.completed_at is not None
            and job.completed_at > job.started_at
        ):
            samples = durations[job.workflow, job.name]
            if len(samples) < BASELINE_LIMIT:
                samples.append(job.completed_at - job.started_at)
    baselines: dict[tuple[str | None, str], RuntimeBaseline] = {}
    for key, samples in durations.items():
        ordered = sorted(samples)
        p95_s = _nearest_rank_percentile(ordered, 95)
        if p95_s is not None:
            baselines[key] = RuntimeBaseline(
                p50_s=median(ordered),
                p95_s=p95_s,
                samples=len(ordered),
            )
    return baselines


def _live_jobs(repo: ActionsRepository, now: float, *, stale: bool) -> list[LiveJob]:
    baselines = _runtime_baselines(repo.jobs)
    jobs: list[LiveJob] = []
    for job in repo.jobs:
        completed = job.completed_at
        started = job.started_at
        state: Literal["queued", "running", "finished"]
        if job.status == "completed":
            if completed is None or now - completed > HOUR_S:
                continue
            state = "finished"
        else:
            state = "running" if job.status == "in_progress" else "queued"
        host, slot = runner_location(job)
        wait_end = now if state == "queued" else started
        baseline = baselines.get((job.workflow, job.name))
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
                        if started is not None and state != "queued"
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
        case "active":
            return job.state != "finished"
        case "finished":
            return job.state == "finished" and (
                failed(job) or (job.completed_at is not None and now - job.completed_at <= RECENT_S)
            )
        case "failed":
            return job.state == "finished" and failed(job)
        case "over_typical":
            return job.state == "running" and job.over_typical
        case _:
            return job.state == status


def _matches(job: LiveJob, filters: JobFilters, now: float) -> bool:
    if not (
        _matches_state(job, filters.status, now)
        and (not filters.org or job.repo.split("/")[0].casefold() == filters.org.casefold())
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


def _summarize(jobs: list[LiveJob], now: float) -> JobsSummary:
    running = [job for job in jobs if job.state == "running"]
    queued = [job for job in jobs if job.state == "queued"]
    finished = [job for job in jobs if job.state == "finished"]
    waits = sorted(
        job.waited_s
        for job in jobs
        if job.state != "queued"
        and job.waited_s is not None
        and job.started_at is not None
        and now - job.started_at <= HOUR_S
    )
    runtimes = sorted(
        job.runtime_s
        for job in finished
        if job.conclusion == "success" and job.runtime_s is not None and job.runtime_s > 0
    )
    return JobsSummary(
        running=len(running),
        dell=sum(job.host.startswith("dell-") for job in running),
        hosted=sum(job.placement == "GitHub hosted" for job in running),
        queued=len(queued),
        oldest_wait_s=max((job.waited_s or 0 for job in queued), default=None),
        wait_p50_s=median(waits) if waits else None,
        wait_p95_s=_nearest_rank_percentile(waits, 95),
        runtime_p50_s=median(runtimes) if runtimes else None,
        runtime_p95_s=_nearest_rank_percentile(runtimes, 95),
        over_typical=sum(job.over_typical for job in running),
        failed=sum(failed(job) for job in finished),
        finished=len(finished),
    )


def jobs_feed(
    snapshot: ActionsSnapshot | None, hosts: list[PoolHost] | None, filters: JobFilters, now: float
) -> JobsFeed:
    repositories = snapshot.repositories if snapshot else []
    jobs: list[LiveJob] = []
    limited: list[str] = []
    for repo in repositories:
        stale = repo.observed_at is None or now - repo.observed_at > FRESH_S
        if stale or repo.partial:
            limited.append(repo.name)
        jobs.extend(_live_jobs(repo, now, stale=stale))
    return JobsFeed(
        observed_at=snapshot.observed_at if snapshot else None,
        now=now,
        repositories=sorted(repo.name for repo in repositories),
        limited_repositories=sorted(limited),
        hosts=hosts,
        host_options=sorted({job.host for job in jobs} | {host.host for host in hosts or []}),
        summary=_summarize([job for job in jobs if not job.stale], now),
        jobs=[job for job in jobs if _matches(job, filters, now)],
        completions=[
            JobCompletion(repo=job.repo, id=job.id, conclusion=job.conclusion)
            for job in jobs
            if job.state == "finished"
            and not job.stale
            and job.conclusion is not None
            and job.completed_at is not None
            and 0 <= now - job.completed_at <= RECENT_S
        ],
    )
