"""The per-job RAM write layer: the record version 1, its store and its summary (#247).

The producer is the runner host; ``tests/fixtures/ram-layer.v1.json`` is the
contract shared with it. ``None`` is "unknown" everywhere and is never turned into 0.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from statistics import median_low
from typing import TYPE_CHECKING, Annotated, ClassVar, Final, Literal, final

from pydantic import BaseModel, ConfigDict, Field, field_validator

if TYPE_CHECKING:
    from collections.abc import Iterable

# Finished jobs stay as long as the process runs, at most this long and this many.
RETENTION_S: Final = 24 * 3600
MAX_RECORDS: Final = 2000
# A report older than this no longer says what a host is doing now.
FRESH_S: Final = 60.0
# A host that spills for this long raises an alert.
SPILL_ALERT_S: Final = 300.0
MAX_DAYS: Final = 30
# The summary lists every current job and the newest of the others.
MAX_LISTED_ENDED: Final = 100
_CLOCK_SKEW_S: Final = 60.0


class State(Enum):
    IN_RAM = "in_ram"
    NEAR_FULL = "near_full"
    SPILLING = "spilling"
    BYPASSED = "bypassed"


class SpillTarget(Enum):
    NONE = "none"
    SWAP = "swap"
    SSD = "ssd"
    HDD = "hdd"


class AlertKind(Enum):
    SKIPPED_WITH_ROOM = "skipped_with_room"
    SPILLING = "spilling"
    HDD_SPILL = "hdd_spill"


_Bytes = Annotated[int, Field(ge=0, le=1 << 50)] | None
_Epoch = Annotated[float, Field(gt=0, lt=2**40, allow_inf_nan=False)]
_Percent = Annotated[float, Field(ge=0, le=1000, allow_inf_nan=False)] | None
_Count = Annotated[int, Field(ge=0, le=1_000_000)] | None
_Id = Annotated[int, Field(ge=0, le=2**53 - 1)] | None
_Text = Annotated[str, Field(max_length=200)] | None
_MAX_REASON: Final = 64


class _Record(BaseModel):
    # A newer producer may add keys without changing the version.
    model_config: ClassVar[ConfigDict] = ConfigDict(
        extra="ignore", frozen=True, json_schema_serialization_defaults_required=True
    )


class RamLayer(_Record):
    """One write layer of a job (or the sum of its layers)."""

    state: State | None = None
    # The producer's own list; a value this server does not know is kept, not refused.
    bypass_reason: str | None = None
    granted_bytes: _Bytes = None
    used_bytes: _Bytes = None
    peak_bytes: _Bytes = None
    spilled_bytes: _Bytes = None
    spill_target: SpillTarget | None = None

    @field_validator("bypass_reason", mode="before")
    @classmethod
    def _any_reason(cls, value: object) -> str | None:
        text = value.strip()[:_MAX_REASON] if isinstance(value, str) else ""
        return text or None


class RamLayerJob(_Record):
    key: str = Field(min_length=1, max_length=200)
    job_id: _Id = None
    repo: _Text = None
    run_id: _Id = None
    attempt: _Id = None
    job_name: _Text = None
    runner: _Text = None
    started_at: _Epoch | None = None
    ended_at: _Epoch | None = None
    total: RamLayer = Field(default_factory=RamLayer)
    build: RamLayer | None = None
    home: RamLayer | None = None
    repo_cache: RamLayer | None = None
    ram_had_room: bool | None = None
    first_spill_at: _Epoch | None = None
    ssd_written_bytes: _Bytes = None
    hdd_written_bytes: _Bytes = None

    def layers(self) -> tuple[RamLayer, ...]:
        parts = (self.total, self.build, self.home, self.repo_cache)
        return tuple(layer for layer in parts if layer is not None)


class RamLayerHost(_Record):
    day_started_at: _Epoch | None = None
    bypassed_jobs_today: _Count = None
    bypassed_with_room_jobs_today: _Count = None
    # Builds held back now because their layer does not fit yet. Not a bypass.
    builds_waiting_for_ram: _Count = None
    ssd_written_today_bytes: _Bytes = None
    ssd_life_used_pct: _Percent = None


class RamLayerReport(_Record):
    """The ``ram_layer`` block of an ingest sample."""

    version: Literal[1]
    observed_at: _Epoch
    host: RamLayerHost = Field(default_factory=RamLayerHost)
    jobs: list[RamLayerJob] = Field(default_factory=list, max_length=128)
    # Jobs the agent left out to keep the sample small.
    omitted_jobs: int = Field(default=0, ge=0, le=1_000_000)


class StateCounts(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(
        json_schema_serialization_defaults_required=True
    )

    in_ram: int = 0
    near_full: int = 0
    spilling: int = 0
    bypassed: int = 0
    unknown: int = 0


class RamLayerDay(BaseModel):
    day_started_at: float
    ssd_written_bytes: int | None
    ssd_life_used_pct: float | None


class RamLayerHostSummary(BaseModel):
    host: str
    label: str
    reporting: bool
    observed_at: float | None
    counts: StateCounts | None
    bypassed_jobs_today: int | None
    bypassed_with_room_jobs_today: int | None
    builds_waiting_for_ram: int | None
    ssd_written_today_bytes: int | None
    ssd_life_used_pct: float | None
    omitted_jobs: int
    days: list[RamLayerDay]


class RamLayerJobView(RamLayerJob):
    host: str
    # False once the host's latest report no longer lists the job, or the report is stale.
    current: bool


class RamLayerRepoSummary(BaseModel):
    repo: str
    jobs: int
    typical_peak_bytes: int | None
    spilled_jobs: int
    spill_known_jobs: int


class RamLayerAlert(BaseModel):
    kind: AlertKind
    host: str
    jobs: int
    since: float | None


class RamLayerSummary(BaseModel):
    now: float
    hosts: list[RamLayerHostSummary]
    jobs: list[RamLayerJobView]
    repos: list[RamLayerRepoSummary]
    alerts: list[RamLayerAlert]


@dataclass(slots=True)
class _Seen:
    job: RamLayerJob
    seen_at: float


@dataclass(slots=True)
class _Host:
    received_at: float
    report: RamLayerReport
    listed: frozenset[str]
    spilling_since: float | None = None
    days: dict[float, RamLayerDay] = field(default_factory=dict[float, RamLayerDay])


def _spilled_to_hdd(job: RamLayerJob) -> bool:
    return any(
        layer.spill_target is SpillTarget.HDD and layer.spilled_bytes != 0 for layer in job.layers()
    )


def _skipped_with_room(job: RamLayerJob) -> bool:
    bypassed = any(layer.state is State.BYPASSED for layer in job.layers())
    return bypassed and job.ram_had_room is True


@final
class RamLayerStore:
    """In memory, like the rest of the dashboard's job data."""

    def __init__(self) -> None:
        self._jobs: dict[tuple[str, str], _Seen] = {}
        self._hosts: dict[str, _Host] = {}

    def record(self, host_id: str, report: RamLayerReport, now: float) -> None:
        previous = self._hosts.get(host_id)
        if report.observed_at > now + _CLOCK_SKEW_S or (
            previous is not None and report.observed_at < previous.report.observed_at
        ):
            return
        for job in report.jobs:
            held = self._jobs.get((host_id, job.key))
            if held is not None and held.job.ended_at is not None and job.ended_at is None:
                continue
            self._jobs[host_id, job.key] = _Seen(job, now)
        spilling = any(j.ended_at is None and j.total.state is State.SPILLING for j in report.jobs)
        since = None
        if spilling:
            since = now
            if previous is not None and now - previous.received_at <= FRESH_S:
                since = previous.spilling_since or now
        state = _Host(
            received_at=now,
            report=report,
            listed=frozenset(job.key for job in report.jobs),
            spilling_since=since,
            days={} if previous is None else previous.days,
        )
        self._record_day(state, report.host)
        self._hosts[host_id] = state
        self._prune(now)

    @staticmethod
    def _record_day(state: _Host, host: RamLayerHost) -> None:
        day = host.day_started_at
        if day is None or (host.ssd_written_today_bytes is None and host.ssd_life_used_pct is None):
            return
        state.days[day] = RamLayerDay(
            day_started_at=day,
            ssd_written_bytes=host.ssd_written_today_bytes,
            ssd_life_used_pct=host.ssd_life_used_pct,
        )
        for old in sorted(state.days)[:-MAX_DAYS]:
            del state.days[old]

    def _prune(self, now: float) -> None:
        for key, seen in list(self._jobs.items()):
            if now - seen.seen_at > RETENTION_S:
                del self._jobs[key]
        excess = len(self._jobs) - MAX_RECORDS
        if excess > 0:
            for key in sorted(self._jobs, key=lambda k: self._jobs[k].seen_at)[:excess]:
                del self._jobs[key]

    def summary(self, hosts: Iterable[tuple[str, str]], now: float) -> RamLayerSummary:
        """``hosts`` are the (id, label) of the machines that should report."""
        self._prune(now)
        labels = dict(hosts)
        labels |= {host: host for host in self._hosts if host not in labels}
        views = [self._view(host, seen, now) for (host, _), seen in self._jobs.items()]
        views.sort(key=lambda v: (not v.current, -(v.ended_at or v.started_at or 0.0), v.key))
        current = [v for v in views if v.current and v.ended_at is None]
        ended = [v for v in views if not (v.current and v.ended_at is None)]
        return RamLayerSummary(
            now=now,
            hosts=[self._host_summary(h, label, current, now) for h, label in labels.items()],
            jobs=current + ended[:MAX_LISTED_ENDED],
            repos=_repos(views),
            alerts=self._alerts(views, now),
        )

    def _fresh(self, host_id: str, now: float) -> _Host | None:
        state = self._hosts.get(host_id)
        if state is None or now - state.report.observed_at > FRESH_S:
            return None
        return state

    def _view(self, host_id: str, seen: _Seen, now: float) -> RamLayerJobView:
        state = self._fresh(host_id, now)
        current = state is not None and seen.job.key in state.listed
        return RamLayerJobView.model_validate(
            {**seen.job.model_dump(), "host": host_id, "current": current}
        )

    def _host_summary(
        self, host_id: str, label: str, running: list[RamLayerJobView], now: float
    ) -> RamLayerHostSummary:
        state = self._hosts.get(host_id)
        fresh = self._fresh(host_id, now)
        counts = None
        if fresh is not None:
            tally: dict[str, int] = {}
            for job in running:
                if job.host == host_id:
                    name = job.total.state.value if job.total.state is not None else "unknown"
                    tally[name] = tally.get(name, 0) + 1
            counts = StateCounts.model_validate(tally)
        report = RamLayerHost() if fresh is None else fresh.report.host
        return RamLayerHostSummary(
            host=host_id,
            label=label,
            reporting=fresh is not None,
            observed_at=None if state is None else state.report.observed_at,
            counts=counts,
            bypassed_jobs_today=report.bypassed_jobs_today,
            bypassed_with_room_jobs_today=report.bypassed_with_room_jobs_today,
            builds_waiting_for_ram=report.builds_waiting_for_ram,
            ssd_written_today_bytes=report.ssd_written_today_bytes,
            ssd_life_used_pct=report.ssd_life_used_pct,
            omitted_jobs=0 if fresh is None else fresh.report.omitted_jobs,
            days=[] if state is None else [state.days[d] for d in sorted(state.days)],
        )

    def _alerts(self, views: list[RamLayerJobView], now: float) -> list[RamLayerAlert]:
        alerts: list[RamLayerAlert] = []
        for host_id in sorted(self._hosts):
            jobs = [v for v in views if v.host == host_id]
            fresh = self._fresh(host_id, now)
            skipped = sum(_skipped_with_room(v) for v in jobs)
            if fresh is not None:
                skipped = max(skipped, fresh.report.host.bypassed_with_room_jobs_today or 0)
            if skipped:
                alerts.append(
                    RamLayerAlert(
                        kind=AlertKind.SKIPPED_WITH_ROOM, host=host_id, jobs=skipped, since=None
                    )
                )
            since = None if fresh is None else fresh.spilling_since
            if since is not None and now - since >= SPILL_ALERT_S:
                spilling = sum(
                    v.current and v.ended_at is None and v.total.state is State.SPILLING
                    for v in jobs
                )
                alerts.append(
                    RamLayerAlert(kind=AlertKind.SPILLING, host=host_id, jobs=spilling, since=since)
                )
            hdd = [v for v in jobs if _spilled_to_hdd(v)]
            if hdd:
                first = min((v.first_spill_at for v in hdd if v.first_spill_at), default=None)
                alerts.append(
                    RamLayerAlert(
                        kind=AlertKind.HDD_SPILL, host=host_id, jobs=len(hdd), since=first
                    )
                )
        return alerts


def _repos(views: list[RamLayerJobView]) -> list[RamLayerRepoSummary]:
    """Typical (median) peak of the finished jobs and how often the retained jobs spilled."""
    by_repo: dict[str, list[RamLayerJobView]] = {}
    for view in views:
        if view.repo is not None:
            by_repo.setdefault(view.repo, []).append(view)
    out: list[RamLayerRepoSummary] = []
    for repo, jobs in by_repo.items():
        peaks = [
            j.total.peak_bytes
            for j in jobs
            if j.ended_at is not None and j.total.peak_bytes is not None
        ]
        spills = [j.total.spilled_bytes for j in jobs if j.total.spilled_bytes is not None]
        out.append(
            RamLayerRepoSummary(
                repo=repo,
                jobs=len(jobs),
                typical_peak_bytes=median_low(peaks) if peaks else None,
                spilled_jobs=sum(spilled > 0 for spilled in spills),
                spill_known_jobs=len(spills),
            )
        )
    out.sort(key=lambda r: (-(r.typical_peak_bytes or 0), r.repo))
    return out
