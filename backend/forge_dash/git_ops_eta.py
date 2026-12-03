"""Strongly-typed 3-tier Expected Time to Finish (ETA) estimator for GitOps jobs."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from statistics import median
from typing import TYPE_CHECKING, Protocol

from pydantic import BaseModel

from forge_dash.git_ops_history_store import (
    ActionsJobProto,
    ObservedDurationQuery,
    RollingDurationStore,
)

if TYPE_CHECKING:
    from collections.abc import Sequence


class PoolHostProto(Protocol):
    @property
    def lane(self) -> str: ...
    @property
    def age_s(self) -> float: ...
    @property
    def busy(self) -> int: ...
    @property
    def max(self) -> int: ...
    @property
    def hold(self) -> object: ...


HIGH_CONFIDENCE_SAMPLES = 8
MEDIUM_CONFIDENCE_SAMPLES = 4
HIGH_CONFIDENCE_STEP_RATIO = 0.8
MEDIUM_CONFIDENCE_STEP_RATIO = 0.5
MIN_SURVIVAL_SAMPLES = 2
FRESH_LANE_AGE_S = 120.0


class EtaBasis(StrEnum):
    STEP_PROFILE = "step_profile"
    JOB_SURVIVAL = "job_survival"
    QUEUE_PLUS_JOB = "queue_plus_job"


class EtaConfidence(StrEnum):
    HIGH = "high"
    MEDIUM = "medium"
    LOW = "low"
    UNAVAILABLE = "unavailable"


class JobEta(BaseModel):
    basis: EtaBasis
    confidence: EtaConfidence
    remaining_p50_s: float | None
    remaining_p95_s: float | None
    finish_at_p50: float | None
    finish_at_p95: float | None
    overdue_s: float | None = None
    queue_wait_p50_s: float | None = None
    matched_steps: int = 0
    total_remaining_steps: int = 0
    samples: int = 0


@dataclass(frozen=True, slots=True)
class StepSnapshot:
    name: str
    status: str
    started_at: float | None


def _percentile(ordered: list[float], pct: int) -> float | None:
    if not ordered:
        return None
    idx = max(0, min(len(ordered) - 1, (len(ordered) * pct + 99) // 100 - 1))
    return ordered[idx]


def _extract_steps(job: ActionsJobProto) -> list[StepSnapshot]:
    if job.step_timings:
        return [
            StepSnapshot(name=step.name, status=step.status, started_at=step.started_at)
            for step in job.step_timings
        ]
    return [
        StepSnapshot(name=name, status=status, started_at=None) for name, status, _ in job.steps
    ]


def _confidence_from_samples(
    samples: int, *, ratio: float = 1.0, overdue: bool = False
) -> EtaConfidence:
    if samples <= 0:
        return EtaConfidence.UNAVAILABLE
    if overdue:
        return EtaConfidence.LOW
    if samples >= HIGH_CONFIDENCE_SAMPLES and ratio >= HIGH_CONFIDENCE_STEP_RATIO:
        return EtaConfidence.HIGH
    if samples >= MEDIUM_CONFIDENCE_SAMPLES and ratio >= MEDIUM_CONFIDENCE_STEP_RATIO:
        return EtaConfidence.MEDIUM
    return EtaConfidence.LOW


def _estimate_from_tail(
    tail_samples: list[float],
    step_elapsed_s: float,
    now: float,
    *,
    total_remaining: int,
) -> JobEta | None:
    if len(tail_samples) < MIN_SURVIVAL_SAMPLES:
        return None
    ordered = sorted(tail_samples)
    tail_p95 = _percentile(ordered, 95) or ordered[-1]
    survivors = sorted(d - step_elapsed_s for d in ordered if d > step_elapsed_s)
    if not survivors:
        overdue = max(1.0, step_elapsed_s - tail_p95)
        return JobEta(
            basis=EtaBasis.STEP_PROFILE,
            confidence=EtaConfidence.LOW,
            remaining_p50_s=None,
            remaining_p95_s=None,
            finish_at_p50=None,
            finish_at_p95=None,
            overdue_s=round(overdue, 1),
            matched_steps=total_remaining,
            total_remaining_steps=total_remaining,
            samples=len(ordered),
        )
    rem_p50 = float(median(survivors))
    rem_p95 = _percentile(survivors, 95) or rem_p50
    return JobEta(
        basis=EtaBasis.STEP_PROFILE,
        confidence=_confidence_from_samples(len(ordered), overdue=step_elapsed_s > tail_p95),
        remaining_p50_s=round(rem_p50, 1),
        remaining_p95_s=round(rem_p95, 1),
        finish_at_p50=round(now + rem_p50, 1),
        finish_at_p95=round(now + rem_p95, 1),
        matched_steps=total_remaining,
        total_remaining_steps=total_remaining,
        samples=len(ordered),
    )


def _estimate_from_step_sum(
    steps: list[StepSnapshot],
    query: ObservedDurationQuery,
    store: RollingDurationStore,
    now: float,
) -> JobEta | None:
    remaining_steps = [step for step in steps if step.status != "completed"]
    if not remaining_steps:
        return None
    matched = 0
    total_p50 = 0.0
    total_p95 = 0.0
    min_samples = 0
    any_overdue = False
    max_step_overdue_s = 0.0
    for step in remaining_steps:
        samples = sorted(store.step_durations(query, step.name))
        if not samples:
            continue
        matched += 1
        min_samples = len(samples) if min_samples == 0 else min(min_samples, len(samples))
        if step.status == "in_progress" and step.started_at is not None:
            elapsed = max(0.0, now - step.started_at)
            step_p95_hist = _percentile(samples, 95) or samples[-1]
            survivors = sorted(d - elapsed for d in samples if d > elapsed)
            if survivors:
                step_p50 = float(median(survivors))
                step_p95 = _percentile(survivors, 95) or step_p50
                if elapsed > step_p95_hist:
                    any_overdue = True
            else:
                any_overdue = True
                max_step_overdue_s = max(max_step_overdue_s, 1.0, elapsed - step_p95_hist)
                step_p50 = 0.0
                step_p95 = 0.0
        else:
            step_p50 = float(median(samples))
            step_p95 = _percentile(samples, 95) or step_p50
        total_p50 += step_p50
        total_p95 += step_p95
    if matched == 0:
        return None
    if any_overdue and total_p50 <= 0.0:
        return JobEta(
            basis=EtaBasis.STEP_PROFILE,
            confidence=EtaConfidence.LOW,
            remaining_p50_s=None,
            remaining_p95_s=None,
            finish_at_p50=None,
            finish_at_p95=None,
            overdue_s=round(max_step_overdue_s, 1),
            matched_steps=matched,
            total_remaining_steps=len(remaining_steps),
            samples=min_samples,
        )
    ratio = matched / len(remaining_steps)
    return JobEta(
        basis=EtaBasis.STEP_PROFILE,
        confidence=_confidence_from_samples(min_samples, ratio=ratio, overdue=any_overdue),
        remaining_p50_s=round(total_p50, 1),
        remaining_p95_s=round(max(total_p50, total_p95), 1),
        finish_at_p50=round(now + total_p50, 1),
        finish_at_p95=round(now + max(total_p50, total_p95), 1),
        matched_steps=matched,
        total_remaining_steps=len(remaining_steps),
        samples=min_samples,
    )


def _estimate_job_survival(
    job_samples: list[float],
    elapsed_s: float,
    now: float,
) -> JobEta | None:
    if len(job_samples) < MIN_SURVIVAL_SAMPLES:
        return None
    ordered = sorted(job_samples)
    p95_s = _percentile(ordered, 95) or ordered[-1]
    survivors = sorted(d - elapsed_s for d in ordered if d > elapsed_s)
    if not survivors:
        overdue = max(1.0, elapsed_s - p95_s)
        return JobEta(
            basis=EtaBasis.JOB_SURVIVAL,
            confidence=EtaConfidence.LOW,
            remaining_p50_s=None,
            remaining_p95_s=None,
            finish_at_p50=None,
            finish_at_p95=None,
            overdue_s=round(overdue, 1),
            samples=len(ordered),
        )
    rem_p50 = float(median(survivors))
    rem_p95 = _percentile(survivors, 95) or rem_p50
    return JobEta(
        basis=EtaBasis.JOB_SURVIVAL,
        confidence=_confidence_from_samples(len(ordered), overdue=elapsed_s > p95_s),
        remaining_p50_s=round(rem_p50, 1),
        remaining_p95_s=round(rem_p95, 1),
        finish_at_p50=round(now + rem_p50, 1),
        finish_at_p95=round(now + rem_p95, 1),
        samples=len(ordered),
    )


def estimate_running_eta(
    repo_name: str,
    job: ActionsJobProto,
    elapsed_s: float | None,
    store: RollingDurationStore,
    now: float,
) -> JobEta | None:
    if elapsed_s is None:
        return None
    wf_key = job.workflow_id if job.workflow_id is not None else job.workflow
    query = ObservedDurationQuery(repo=repo_name, workflow_key=wf_key, job_name=job.name)
    steps = _extract_steps(job)
    remaining_steps = [step for step in steps if step.status != "completed"]
    active_step = next((step for step in steps if step.status == "in_progress"), None)
    if active_step is not None:
        step_elapsed = (
            max(0.0, now - active_step.started_at) if active_step.started_at is not None else 0.0
        )
        tail_eta = _estimate_from_tail(
            store.tail_from_step(query, active_step.name),
            step_elapsed,
            now,
            total_remaining=len(remaining_steps),
        )
        if tail_eta is not None:
            return tail_eta
        sum_eta = _estimate_from_step_sum(steps, query, store, now)
        if sum_eta is not None:
            return sum_eta
    return _estimate_job_survival(store.job_durations(query), elapsed_s, now)


def estimate_queued_eta(  # noqa: PLR0913
    repo_name: str,
    job: ActionsJobProto,
    waited_s: float | None,
    *,
    queue_position: int,
    active_lane_remaining_s: list[float],
    lane_saturated: bool,
    wait_samples: list[float],
    store: RollingDurationStore,
    now: float,
) -> JobEta | None:
    wf_key = job.workflow_id if job.workflow_id is not None else job.workflow
    query = ObservedDurationQuery(repo=repo_name, workflow_key=wf_key, job_name=job.name)
    durations = sorted(store.job_durations(query))
    if not durations:
        return None
    run_p50 = float(median(durations))
    run_p95 = _percentile(durations, 95) or run_p50

    queue_wait_p50 = 0.0
    queue_wait_p95 = 0.0
    if lane_saturated and active_lane_remaining_s:
        ordered_rem = sorted(active_lane_remaining_s)
        slot_idx = min(queue_position, len(ordered_rem) - 1)
        queue_wait_p50 = ordered_rem[slot_idx]
        queue_wait_p95 = max(queue_wait_p50, ordered_rem[min(slot_idx + 1, len(ordered_rem) - 1)])
    elif wait_samples:
        ordered_waits = sorted(wait_samples)
        already = waited_s or 0.0
        wait_survivors = sorted(w - already for w in ordered_waits if w > already)
        if wait_survivors:
            queue_wait_p50 = float(median(wait_survivors))
            queue_wait_p95 = _percentile(wait_survivors, 95) or queue_wait_p50

    total_p50 = queue_wait_p50 + run_p50
    total_p95 = max(total_p50, queue_wait_p95 + run_p95)
    return JobEta(
        basis=EtaBasis.QUEUE_PLUS_JOB,
        confidence=_confidence_from_samples(len(durations), ratio=0.75),
        remaining_p50_s=round(total_p50, 1),
        remaining_p95_s=round(total_p95, 1),
        finish_at_p50=round(now + total_p50, 1),
        finish_at_p95=round(now + total_p95, 1),
        queue_wait_p50_s=round(queue_wait_p50, 1),
        samples=len(durations),
    )


def lane_is_saturated(org: str, hosts: Sequence[PoolHostProto] | None) -> bool:
    if not hosts:
        return False
    matching = [
        host
        for host in hosts
        if host.lane.casefold() == org.casefold()
        and host.age_s <= FRESH_LANE_AGE_S
        and host.hold is None
    ]
    if not matching:
        return False
    return all(host.busy >= host.max for host in matching)
