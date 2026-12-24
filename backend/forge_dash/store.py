"""In-memory sample store with a fan-out to live subscribers.

State is process-local by design: the service runs as one worker, history is a
rolling window rebuilt from the agents within minutes of a restart.

Memory budget note (512 MiB Render Starter container):
Each host's full Pydantic ``Sample`` (including latest-only telemetry such as
``disk_janitor``, ``dispatcher_telemetry``, ``fleet``, ``btrfs_layers``,
``power``, and ``attestation``) is kept only in ``_latest``. Historical points
across the 2-hour retention window store only ``ts``, the 14 scalar metric
floats, and zlib-compressed ``Diagnostics`` JSON bytes so 5 hosts x 2h stays
around ~10 MiB instead of >450 MiB.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import zlib
from collections import deque
from dataclasses import dataclass
from typing import TYPE_CHECKING, final
from uuid import uuid4

from forge_dash.models import (
    METRIC_FIELDS,
    AdminJobs,
    BtrfsLayerAccounting,
    Diagnostics,
    DiskJanitorStatus,
    HostHardware,
    HostPowerStatus,
    Sample,
    SeriesColumns,
)

if TYPE_CHECKING:
    from collections.abc import Iterable

    from forge_dash.dispatcher_telemetry import DispatcherTelemetry
    from forge_dash.fleet_policy import DeployModeStatus

_QUEUE_DEPTH = 256
_ADMIN_CLOCK_SKEW_S = 5
_TELEMETRY_CLOCK_SKEW_S = 60
_ZLIB_LEVEL = 1
_METRIC_KEY_BYTES: tuple[bytes, ...] = tuple(
    json.dumps(name, separators=(",", ":")).encode() for name in METRIC_FIELDS
)


@dataclass(frozen=True, slots=True)
class StreamEvent:
    sequence: int
    name: str
    data: str


@dataclass(frozen=True, slots=True)
class _CompressedEvent:
    sequence: int
    name: str
    data_z: bytes

    def to_event(self) -> StreamEvent:
        return StreamEvent(self.sequence, self.name, zlib.decompress(self.data_z).decode())


@dataclass(frozen=True, slots=True)
class _HistoryPoint:
    ts: float
    metrics: tuple[float, ...] | None
    diagnostics_z: bytes | None


def _compress_diagnostics(diagnostics: Diagnostics | None) -> bytes | None:
    if diagnostics is None:
        return None
    raw = diagnostics.model_dump_json(exclude_none=True).encode()
    return zlib.compress(raw, level=_ZLIB_LEVEL)


def _safe_metrics(sample: Sample) -> tuple[float, ...] | None:
    try:
        return sample.metrics()
    except AttributeError:
        # Tests using ``Sample.model_construct(ts=...)`` may omit scalar metrics.
        return None


@final
class MetricsStore:
    def __init__(self, host_ids: Iterable[str], retention_s: float) -> None:
        self._retention_s = retention_s
        self._samples: dict[str, deque[_HistoryPoint]] = {h: deque() for h in host_ids}
        self._latest: dict[str, Sample] = {}
        self._admin_jobs: dict[str, AdminJobs] = {}
        self._hardware: dict[str, HostHardware] = {}
        self._btrfs_layers: dict[str, BtrfsLayerAccounting] = {}
        self._disk_janitor: dict[str, DiskJanitorStatus] = {}
        self._deploy_mode: dict[str, DeployModeStatus] = {}
        self._dispatcher_telemetry: dict[str, DispatcherTelemetry] = {}
        self._power: dict[str, HostPowerStatus] = {}
        self._subscribers: set[asyncio.Queue[StreamEvent | None]] = set()
        self._epoch = uuid4().hex
        self._sequence = 0
        self._events: deque[_CompressedEvent] = deque(maxlen=_QUEUE_DEPTH)
        self.gitops_version: str | None = None

    def knows(self, host_id: str) -> bool:
        return host_id in self._samples

    def latest(self, host_id: str) -> Sample | None:
        return self._latest.get(host_id)

    def latest_admin_jobs(self, host_id: str) -> AdminJobs | None:
        return self._admin_jobs.get(host_id)

    def latest_btrfs_layers(self, host_id: str) -> BtrfsLayerAccounting | None:
        return self._btrfs_layers.get(host_id)

    def latest_disk_janitor(self, host_id: str) -> DiskJanitorStatus | None:
        return self._disk_janitor.get(host_id)

    def latest_deploy_mode(self, host_id: str) -> DeployModeStatus | None:
        return self._deploy_mode.get(host_id)

    def latest_dispatcher_telemetry(self, host_id: str) -> DispatcherTelemetry | None:
        return self._dispatcher_telemetry.get(host_id)

    def latest_power(self, host_id: str) -> HostPowerStatus | None:
        return self._power.get(host_id)

    def hardware(self, host_id: str) -> HostHardware | None:
        return self._hardware.get(host_id)

    def set_hardware(self, host_id: str, hardware: HostHardware) -> None:
        self._hardware[host_id] = hardware

    def _record_host_telemetry(self, host_id: str, sample: Sample) -> None:
        max_ts = sample.ts + _TELEMETRY_CLOCK_SKEW_S
        layers = sample.btrfs_layers
        prev_layers = self._btrfs_layers.get(host_id)
        if (
            layers is not None
            and 0 < layers.observed_at <= max_ts
            and (prev_layers is None or layers.observed_at >= prev_layers.observed_at)
        ):
            self._btrfs_layers[host_id] = layers
        janitor = sample.disk_janitor
        prev_janitor = self._disk_janitor.get(host_id)
        if (
            janitor is not None
            and 0 < janitor.observed_at <= max_ts
            and (prev_janitor is None or janitor.observed_at >= prev_janitor.observed_at)
        ):
            self._disk_janitor[host_id] = janitor
        deploy_mode = sample.deploy_mode
        prev_deploy = self._deploy_mode.get(host_id)
        if (
            deploy_mode is not None
            and 0 < deploy_mode.updated_at <= max_ts
            and (prev_deploy is None or deploy_mode.updated_at >= prev_deploy.updated_at)
        ):
            self._deploy_mode[host_id] = deploy_mode
        dispatcher_tel = sample.dispatcher_telemetry
        prev_tel = self._dispatcher_telemetry.get(host_id)
        if (
            dispatcher_tel is not None
            and 0 < dispatcher_tel.observed_at <= max_ts
            and (prev_tel is None or dispatcher_tel.observed_at >= prev_tel.observed_at)
        ):
            self._dispatcher_telemetry[host_id] = dispatcher_tel
        power = sample.power
        prev_power = self._power.get(host_id)
        if (
            power is not None
            and 0 < power.observed_at <= max_ts
            and (prev_power is None or power.observed_at >= prev_power.observed_at)
        ):
            self._power[host_id] = power

    def add(self, host_id: str, sample: Sample) -> None:
        samples = self._samples.setdefault(host_id, deque())
        self._latest[host_id] = sample
        samples.append(
            _HistoryPoint(
                ts=sample.ts,
                metrics=_safe_metrics(sample),
                diagnostics_z=_compress_diagnostics(sample.diagnostics),
            )
        )
        jobs = sample.admin_jobs
        previous = self.latest_admin_jobs(host_id)
        if (
            jobs is not None
            and 0 < jobs.observed_at <= sample.ts + _ADMIN_CLOCK_SKEW_S
            and (previous is None or jobs.observed_at > previous.observed_at)
        ):
            self._admin_jobs[host_id] = jobs
        self._record_host_telemetry(host_id, sample)
        cutoff = sample.ts - self._retention_s
        while samples and samples[0].ts < cutoff:
            samples.popleft()

    def history(self, host_id: str, since: float) -> SeriesColumns:
        rows = [
            p for p in self._samples.get(host_id, ()) if p.ts >= since and p.metrics is not None
        ]
        values = [p.metrics for p in rows if p.metrics is not None]
        diagnostics = [
            Diagnostics.model_validate_json(zlib.decompress(p.diagnostics_z))
            if p.diagnostics_z is not None
            else None
            for p in rows
        ]
        return SeriesColumns(
            ts=[p.ts for p in rows],
            diagnostics=diagnostics,
            columns={name: [v[i] for v in values] for i, name in enumerate(METRIC_FIELDS)},
        )

    def history_json(self, host_ids: Iterable[str], *, now: float, seconds: int) -> bytes:
        """Assemble ``/api/history`` JSON directly from compressed points.

        Avoids reconstructing thousands of Pydantic ``Diagnostics`` models on
        every history fetch while producing output identical to
        ``History.model_dump_json(exclude_none=True)``.
        """
        since = now - seconds
        out = bytearray()
        out.extend(f'{{"now":{json.dumps(now)},"seconds":{seconds},"hosts":{{'.encode())
        first_host = True
        for host_id in host_ids:
            if not first_host:
                out.extend(b",")
            first_host = False
            out.extend(json.dumps(host_id, separators=(",", ":")).encode())
            out.extend(b':{"ts":')
            rows = [
                p for p in self._samples.get(host_id, ()) if p.ts >= since and p.metrics is not None
            ]
            out.extend(json.dumps([p.ts for p in rows], separators=(",", ":")).encode())
            out.extend(b',"columns":{')
            values = [p.metrics for p in rows if p.metrics is not None]
            for idx, key_bytes in enumerate(_METRIC_KEY_BYTES):
                if idx > 0:
                    out.extend(b",")
                out.extend(key_bytes)
                out.extend(b":")
                out.extend(json.dumps([v[idx] for v in values], separators=(",", ":")).encode())
            out.extend(b'},"diagnostics":[')
            for idx, point in enumerate(rows):
                if idx > 0:
                    out.extend(b",")
                if point.diagnostics_z is None:
                    out.extend(b"null")
                else:
                    out.extend(zlib.decompress(point.diagnostics_z))
            out.extend(b"]}")
        out.extend(b"}}")
        return bytes(out)

    # --- live fan-out -------------------------------------------------------

    def cursor(self, sequence: int | None = None) -> str:
        return f"{self._epoch}:{self._sequence if sequence is None else sequence}"

    @property
    def sequence(self) -> int:
        return self._sequence

    def replay(self, cursor: str | None) -> tuple[StreamEvent, ...] | None:
        if cursor is None:
            return None
        epoch, _, sequence = cursor.partition(":")
        if epoch != self._epoch or not sequence.isascii() or not sequence.isdecimal():
            return None
        if len(sequence) > len(str(self._sequence)):
            return None
        since = int(sequence)
        earliest = self._events[0].sequence - 1 if self._events else self._sequence
        if not earliest <= since <= self._sequence:
            return None
        return tuple(event.to_event() for event in self._events if event.sequence > since)

    def subscribe(self) -> asyncio.Queue[StreamEvent | None]:
        queue: asyncio.Queue[StreamEvent | None] = asyncio.Queue(maxsize=_QUEUE_DEPTH)
        self._subscribers.add(queue)
        return queue

    def unsubscribe(self, queue: asyncio.Queue[StreamEvent | None]) -> None:
        self._subscribers.discard(queue)

    @property
    def subscriber_count(self) -> int:
        return len(self._subscribers)

    def publish(self, name: str, data: str) -> None:
        """Deliver to every subscriber; a subscriber that has fallen behind is dropped
        (its stream sees the drop sentinel and reconnects with a fresh history)."""
        self._sequence += 1
        event = StreamEvent(self._sequence, name, data)
        self._events.append(
            _CompressedEvent(
                self._sequence,
                name,
                zlib.compress(data.encode(), level=_ZLIB_LEVEL),
            )
        )
        if name == "gitops":
            self.gitops_version = self.cursor()
        for queue in list(self._subscribers):
            try:
                queue.put_nowait(event)
            except asyncio.QueueFull:
                self._subscribers.discard(queue)
                with contextlib.suppress(asyncio.QueueEmpty):
                    queue.get_nowait()
                queue.put_nowait(None)
