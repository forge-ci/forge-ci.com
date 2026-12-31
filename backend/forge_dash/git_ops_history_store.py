"""Bounded, deduplicated rolling job & step duration store for GitOps ETA."""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from typing import TYPE_CHECKING, Protocol, TypeVar, final

if TYPE_CHECKING:
    from collections.abc import Sequence


@dataclass(frozen=True, slots=True)
class HistoryLimits:
    window_runs: int = 50
    max_observed_keys: int = 10_000
    max_series_keys: int = 4_096
    min_specific_samples: int = 2


HISTORY_LIMITS = HistoryLimits()

WorkflowKey = int | str | None
_K = TypeVar("_K")


class StepTimingProto(Protocol):
    @property
    def name(self) -> str: ...
    @property
    def status(self) -> str: ...
    @property
    def started_at(self) -> float | None: ...
    @property
    def completed_at(self) -> float | None: ...


class ActionsJobProto(Protocol):
    @property
    def id(self) -> int: ...
    @property
    def attempt(self) -> int: ...
    @property
    def workflow(self) -> str | None: ...
    @property
    def workflow_id(self) -> int | None: ...
    @property
    def name(self) -> str: ...
    @property
    def status(self) -> str: ...
    @property
    def conclusion(self) -> str | None: ...
    @property
    def started_at(self) -> float | None: ...
    @property
    def completed_at(self) -> float | None: ...
    @property
    def steps(self) -> Sequence[tuple[str, str, str | None]]: ...
    @property
    def step_timings(self) -> Sequence[StepTimingProto]: ...


class ActionsRepositoryProto(Protocol):
    @property
    def name(self) -> str: ...
    @property
    def jobs(self) -> Sequence[ActionsJobProto]: ...


class ActionsSnapshotProto(Protocol):
    @property
    def repositories(self) -> Sequence[ActionsRepositoryProto]: ...


@dataclass(frozen=True, slots=True)
class ObservedDurationQuery:
    repo: str
    workflow_key: WorkflowKey
    job_name: str


@final
class RollingDurationStore:
    """In-memory rolling ring buffers of successful job, step, and tail-from-step durations."""

    def __init__(
        self,
        *,
        window_runs: int = HISTORY_LIMITS.window_runs,
        max_series_keys: int = HISTORY_LIMITS.max_series_keys,
    ) -> None:
        self._window_runs = window_runs
        self._max_series_keys = max_series_keys
        self._seen_order: deque[tuple[str, int, int]] = deque()
        self._seen_set: set[tuple[str, int, int]] = set()
        self._job_by_wf: dict[tuple[str, WorkflowKey, str], deque[float]] = {}
        self._job_by_name: dict[tuple[str, str], deque[float]] = {}
        self._step_by_wf: dict[tuple[str, WorkflowKey, str, str], deque[float]] = {}
        self._step_by_name: dict[tuple[str, str, str], deque[float]] = {}
        self._tail_by_wf: dict[tuple[str, WorkflowKey, str, str], deque[float]] = {}
        self._tail_by_name: dict[tuple[str, str, str], deque[float]] = {}

    def _append_bounded(self, table: dict[_K, deque[float]], key: _K, value: float) -> None:
        bucket = table.pop(key, None)
        if bucket is None:
            bucket = deque[float](maxlen=self._window_runs)
        bucket.append(value)
        table[key] = bucket
        while len(table) > self._max_series_keys:
            oldest = next(iter(table))
            del table[oldest]

    def series_key_count(self) -> int:
        """Return the highest key cardinality across the duration tables."""
        return max(
            len(self._job_by_wf),
            len(self._job_by_name),
            len(self._step_by_wf),
            len(self._step_by_name),
            len(self._tail_by_wf),
            len(self._tail_by_name),
        )

    def _mark_seen(self, key: tuple[str, int, int]) -> bool:
        if key in self._seen_set:
            return False
        self._seen_set.add(key)
        self._seen_order.append(key)
        while len(self._seen_order) > HISTORY_LIMITS.max_observed_keys:
            evicted = self._seen_order.popleft()
            self._seen_set.discard(evicted)
        return True

    def record_snapshot(self, snapshot: ActionsSnapshotProto) -> None:
        for repo in snapshot.repositories:
            self.record_repository(repo)

    def record_repository(self, repo: ActionsRepositoryProto) -> None:
        ordered = sorted(repo.jobs, key=lambda job: job.completed_at or 0.0)
        for job in ordered:
            self.record_job(repo.name, job)

    def record_job(self, repo_name: str, job: ActionsJobProto) -> None:
        if (
            job.status != "completed"
            or job.conclusion != "success"
            or job.started_at is None
            or job.completed_at is None
            or job.completed_at <= job.started_at
        ):
            return
        if not self._mark_seen((repo_name, job.id, job.attempt)):
            return
        wf_key: WorkflowKey = job.workflow_id if job.workflow_id is not None else job.workflow
        total_s = job.completed_at - job.started_at
        self._append_bounded(self._job_by_wf, (repo_name, wf_key, job.name), total_s)
        self._append_bounded(self._job_by_name, (repo_name, job.name), total_s)
        for step in job.step_timings:
            if (
                step.status != "completed"
                or step.started_at is None
                or step.completed_at is None
                or step.completed_at < step.started_at
            ):
                continue
            step_dur = step.completed_at - step.started_at
            self._append_bounded(
                self._step_by_wf, (repo_name, wf_key, job.name, step.name), step_dur
            )
            self._append_bounded(self._step_by_name, (repo_name, job.name, step.name), step_dur)
            if job.completed_at >= step.started_at:
                tail_s = job.completed_at - step.started_at
                self._append_bounded(
                    self._tail_by_wf, (repo_name, wf_key, job.name, step.name), tail_s
                )
                self._append_bounded(self._tail_by_name, (repo_name, job.name, step.name), tail_s)

    def job_durations(self, query: ObservedDurationQuery) -> list[float]:
        specific = list(self._job_by_wf.get((query.repo, query.workflow_key, query.job_name), ()))
        fallback = list(self._job_by_name.get((query.repo, query.job_name), ()))
        if len(specific) >= HISTORY_LIMITS.min_specific_samples or len(specific) >= len(fallback):
            return specific
        return fallback

    def step_durations(self, query: ObservedDurationQuery, step_name: str) -> list[float]:
        specific = list(
            self._step_by_wf.get((query.repo, query.workflow_key, query.job_name, step_name), ())
        )
        fallback = list(self._step_by_name.get((query.repo, query.job_name, step_name), ()))
        if len(specific) >= HISTORY_LIMITS.min_specific_samples or len(specific) >= len(fallback):
            return specific
        return fallback

    def tail_from_step(self, query: ObservedDurationQuery, step_name: str) -> list[float]:
        specific = list(
            self._tail_by_wf.get((query.repo, query.workflow_key, query.job_name, step_name), ())
        )
        fallback = list(self._tail_by_name.get((query.repo, query.job_name, step_name), ()))
        if len(specific) >= HISTORY_LIMITS.min_specific_samples or len(specific) >= len(fallback):
            return specific
        return fallback
