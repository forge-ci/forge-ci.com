"""In-memory sample store with a fan-out to live subscribers.

State is process-local by design: the service runs as one worker, history is a
rolling window rebuilt from the agents within minutes of a restart.

Memory budget note (512 MiB Render Starter container):
Each host's full Pydantic ``Sample`` (including latest-only telemetry such as
``disk_janitor``, ``dispatcher_telemetry``, ``fleet``, ``btrfs_layers``,
``power``, and ``attestation``) is kept only in ``_latest``. Historical points
across the 2-hour retention window live in one columnar typed-array ring per
host (``forge_dash.columnar.HostRing``), so 5 hosts x 2h stays under ~5 MiB.
Legacy JSON ``/api/history`` and Protobuf ``/api/v2/history`` both read it.
"""

from __future__ import annotations

import asyncio
import contextlib
import zlib
from collections import deque
from dataclasses import dataclass
from typing import TYPE_CHECKING, final
from uuid import uuid4

from forge_dash.columnar import HistoryWindow, HostRing, history_json, history_proto

if TYPE_CHECKING:
    from collections.abc import Iterable

    from forge_dash.dispatcher_telemetry import DispatcherTelemetry
    from forge_dash.fleet_policy import DeployModeStatus, DeployStatus, FleetObservation
    from forge_dash.models import (
        AdminJobs,
        BtrfsLayerAccounting,
        DiskJanitorStatus,
        HostHardware,
        HostPowerStatus,
        Sample,
        SeriesColumns,
    )

_QUEUE_DEPTH = 256


@dataclass(frozen=True, slots=True)
class ClockSkew:
    admin_s: int = 5
    telemetry_s: int = 60


CLOCK_SKEW = ClockSkew()

_ZLIB_LEVEL = 1
# An agent leaves an unchanged cold block out of its samples and sends all of them again
# every 60 seconds (forge-ci.com#231). The fleet view shows a block only while the host
# still reports it, so the newest received one is kept for this long: three missed resyncs
# mean that the host stopped reporting the block.
COLD_CARRY_S = 180.0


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


@final
class MetricsStore:
    def __init__(self, host_ids: Iterable[str], retention_s: float) -> None:
        self._retention_s = retention_s
        self._rings: dict[str, HostRing] = {h: HostRing(retention_s) for h in host_ids}
        self._latest: dict[str, Sample] = {}
        self._admin_jobs: dict[str, AdminJobs] = {}
        self._hardware: dict[str, HostHardware] = {}
        self._btrfs_layers: dict[str, BtrfsLayerAccounting] = {}
        self._disk_janitor: dict[str, DiskJanitorStatus] = {}
        self._deploy_mode: dict[str, DeployModeStatus] = {}
        self._dispatcher_telemetry: dict[str, DispatcherTelemetry] = {}
        self._power: dict[str, HostPowerStatus] = {}
        # Receive time (the sample's ts) and block.
        self._fleet: dict[str, tuple[float, FleetObservation]] = {}
        self._deploy_status: dict[str, tuple[float, DeployStatus]] = {}
        self._reported_deploy_mode: dict[str, tuple[float, DeployModeStatus]] = {}
        self._subscribers: set[asyncio.Queue[StreamEvent | None]] = set()
        self._epoch = uuid4().hex
        self._sequence = 0
        self._events: deque[_CompressedEvent] = deque(maxlen=_QUEUE_DEPTH)
        self.gitops_version: str | None = None

    def knows(self, host_id: str) -> bool:
        return host_id in self._rings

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

    def latest_fleet(self, host_id: str, now: float) -> FleetObservation | None:
        """The newest fleet observation, while a sample within ``COLD_CARRY_S`` carried it."""
        held = self._fleet.get(host_id)
        return held[1] if held is not None and now - held[0] <= COLD_CARRY_S else None

    def latest_deploy_status(self, host_id: str, now: float) -> DeployStatus | None:
        """The newest deploy status, while a sample within ``COLD_CARRY_S`` carried it."""
        held = self._deploy_status.get(host_id)
        return held[1] if held is not None and now - held[0] <= COLD_CARRY_S else None

    def reported_deploy_mode(self, host_id: str, now: float) -> DeployModeStatus | None:
        """The deploy mode a sample within ``COLD_CARRY_S`` carried.

        ``latest_deploy_mode`` keeps the newest one for as long as the process runs.
        """
        held = self._reported_deploy_mode.get(host_id)
        return held[1] if held is not None and now - held[0] <= COLD_CARRY_S else None

    def hardware(self, host_id: str) -> HostHardware | None:
        return self._hardware.get(host_id)

    def set_hardware(self, host_id: str, hardware: HostHardware) -> None:
        self._hardware[host_id] = hardware

    def _record_host_telemetry(self, host_id: str, sample: Sample) -> None:
        max_ts = sample.ts + CLOCK_SKEW.telemetry_s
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
        ring = self._rings.get(host_id)
        if ring is None:
            ring = self._rings[host_id] = HostRing(self._retention_s)
        self._latest[host_id] = sample
        ring.add(sample)
        jobs = sample.admin_jobs
        previous = self.latest_admin_jobs(host_id)
        if (
            jobs is not None
            and 0 < jobs.observed_at <= sample.ts + CLOCK_SKEW.admin_s
            and (previous is None or jobs.observed_at > previous.observed_at)
        ):
            self._admin_jobs[host_id] = jobs
        if sample.fleet is not None:
            self._fleet[host_id] = (sample.ts, sample.fleet)
        if sample.deploy_status is not None:
            self._deploy_status[host_id] = (sample.ts, sample.deploy_status)
        if sample.deploy_mode is not None:
            self._reported_deploy_mode[host_id] = (sample.ts, sample.deploy_mode)
        self._record_host_telemetry(host_id, sample)

    def device_count(self, host_id: str) -> int:
        """Number of disk devices the host's history holds columns for."""
        ring = self._rings.get(host_id)
        return 0 if ring is None else ring.device_count

    def window(self, host_id: str, since: float) -> HistoryWindow:
        ring = self._rings.get(host_id) or HostRing(self._retention_s)
        return ring.window(since)

    def windows(self, host_ids: Iterable[str], since: float) -> dict[str, HistoryWindow]:
        """A copy of each host's rows at or after ``since``, to render off the event loop."""
        return {host_id: self.window(host_id, since) for host_id in host_ids}

    def history(self, host_id: str, since: float) -> SeriesColumns:
        return self.window(host_id, since).series()

    def history_json(self, host_ids: Iterable[str], *, now: float, seconds: int) -> bytes:
        """Assemble ``/api/history`` JSON directly from the columns.

        Avoids building thousands of Pydantic ``Diagnostics`` models on every history
        fetch while producing the values of ``History.model_dump_json(exclude_none=True)``.
        """
        return history_json(self.windows(host_ids, now - seconds), now=now, seconds=seconds)

    def history_proto(self, host_ids: Iterable[str], *, now: float, seconds: int) -> bytes:
        """Assemble ``/api/v2/history``: a ``forge.telemetry.v1.ColumnarHistoryResponse``."""
        return history_proto(self.windows(host_ids, now - seconds), now=now, seconds=seconds)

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
