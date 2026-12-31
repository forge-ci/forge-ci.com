"""Columnar typed-array history ring of one host (forge-ci.com#229).

A host's retained samples live in one circular buffer of rows. Every numeric field is a
column, a stdlib ``array`` with one slot per row:

* ``ts`` and ``uptime_s`` are ``array('d')``; memory and swap byte counts are ``array('Q')``.
* Rates, percentages, loads and the scalar diagnostics are ``array('f')`` with ``NaN`` for a
  missing value. A column is created the first time a sample reports its field.
* Every device has its own set of ``array('f')`` columns, keyed by device name.
* Stall attribution and network resources are events: only the rows that have them hold
  anything, in a deque keyed by the row's sequence number.

Legacy ``/api/history`` must return what the agents posted, so a float32 column never loses
anything: a value is kept as float32 only when its shortest seven-digit decimal reads back as
the same float64. The first value that would not survive widens its column to ``array('d')``.
Agents round what they send, so in practice only byte counts and large rates are wide.

``/api/v2/history`` copies the same columns into ``forge.telemetry.v1.HostColumnSeries``.
"""

from __future__ import annotations

import json
import math
import zlib
from array import array
from collections import deque
from dataclasses import dataclass
from enum import IntFlag
from itertools import pairwise
from typing import TYPE_CHECKING, ClassVar, Final, cast, final

from pydantic import BaseModel, ConfigDict

from forge_dash.generated import telemetry_pb2 as pb
from forge_dash.models import (
    METRIC_FIELDS,
    Diagnostics,
    DirtyMode,
    DiskDiagnostics,
    IoStallDiagnostics,
    NetworkResource,
    Sample,
    SeriesColumns,
    StackStallCategories,
    StackStallDiagnostics,
    VmDiagnostics,
)

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping, Sequence

    from google.protobuf.internal.containers import RepeatedScalarFieldContainer

# Agents report every five seconds: the ring is sized for that and grows, up to
# RING_SIZING.burst_factor times, for an agent that reports faster.
_NOMINAL_INTERVAL_S: Final = 5.0


@dataclass(frozen=True, slots=True)
class RingSizing:
    initial_rows: int = 64
    burst_factor: int = 4
    min_row_limit: int = 1024


RING_SIZING = RingSizing()

_ZLIB_LEVEL: Final = 1


class _RowFlags(IntFlag):
    DIAGNOSTICS = 1
    VM = 2
    NET = 4


_VIRTUAL_UNKNOWN: Final = -1
_EVENT_SPLIT: Final = "\x00"
_UINT64_MAX: Final = 2**64 - 1
# A sample names at most 16 devices; a host that keeps renaming them stops at this many columns.
_MAX_DEVICES: Final = 64

BYTE_FIELDS: Final = ("mem_total_bytes", "mem_used_bytes", "swap_total_bytes", "swap_used_bytes")
_STRUCTURED: Final = frozenset({"vm", "io_stalls", "stack_stalls", "devices", "net_resources"})
_DIAG_SCALARS: Final = tuple(n for n in Diagnostics.model_fields if n not in _STRUCTURED)
# Column key and field name of every VmDiagnostics scalar.
_VM_KEYS: Final = tuple((f"vm.{name}", name) for name in VmDiagnostics.model_fields)
_DEVICE_FIELDS: Final = tuple(n for n in DiskDiagnostics.model_fields if n != "is_virtual")
# Fields the models type as int: legacy JSON writes them without a fraction.
_INT_FIELDS: Final = frozenset(
    {
        "cgroup_throttled_units",
        "procs_running",
        "procs_blocked",
        "cpu_busy_cores",
        "jobs_ci_running",
        "jobs_attestation_running",
        "jobs_total_running",
        "dirty_bytes",
        "writeback_bytes",
        "dirty_limit_bytes",
        "dirty_background_limit_bytes",
        "write_cache_bytes",
        "dirty_ratio",
        "dirty_background_ratio",
        "dirty_expire_centisecs",
        "xfs_syncd_centisecs",
        "in_flight",
    }
)
_DIRTY_MODES: Final[dict[DirtyMode, int]] = {
    DirtyMode.RATIO: pb.DIRTY_MODE_RATIO,
    DirtyMode.BYTES: pb.DIRTY_MODE_BYTES,
}
_METRIC_IDS: Final[dict[str, int]] = {
    name: pb.DiagMetricId.Value(f"DIAG_METRIC_ID_{name.upper()}") for name in _DIAG_SCALARS
} | {key: pb.DiagMetricId.Value(f"DIAG_METRIC_ID_VM_{name.upper()}") for key, name in _VM_KEYS}

_DEVICE_COLUMNS: Final[
    tuple[
        tuple[str, Callable[[pb.DeviceColumnSeries], RepeatedScalarFieldContainer[float]]],
        ...,
    ]
] = (
    ("busy_pct", lambda m: m.busy_pct),
    ("queue_depth", lambda m: m.queue_depth),
    ("await_ms", lambda m: m.await_ms),
    ("read_bps", lambda m: m.read_bps),
    ("write_bps", lambda m: m.write_bps),
    ("read_iops", lambda m: m.read_iops),
    ("write_iops", lambda m: m.write_iops),
    ("read_await_ms", lambda m: m.read_await_ms),
    ("write_await_ms", lambda m: m.write_await_ms),
    ("flush_iops", lambda m: m.flush_iops),
    ("flush_await_ms", lambda m: m.flush_await_ms),
    ("discard_iops", lambda m: m.discard_iops),
    ("discard_bps", lambda m: m.discard_bps),
    ("discard_await_ms", lambda m: m.discard_await_ms),
    ("in_flight", lambda m: m.in_flight),
)


class _Events(BaseModel):
    """The event-like part of one sample's diagnostics."""

    model_config: ClassVar[ConfigDict] = ConfigDict(frozen=True)

    io_stalls: IoStallDiagnostics | None = None
    stack_stalls: StackStallDiagnostics | None = None
    net_resources: list[NetworkResource] | None = None


def _narrow_value(stored: float) -> float:
    """The float64 an agent sent, from the float32 a narrow column kept of it."""
    return float(f"{stored:.7g}")


def _nan_column(rows: int) -> array[float]:
    return array("f", [math.nan]) * rows


def _put(
    columns: dict[str, array[float]], key: str, rows: int, row: int, value: float | None
) -> None:
    """Write one value, creating or widening its column as needed; ``None`` is a gap."""
    column = columns.get(key)
    if value is None:
        if column is not None:
            column[row] = math.nan
        return
    if column is None:
        column = columns[key] = _nan_column(rows)
    column[row] = value
    if column.typecode == "f" and _narrow_value(column[row]) != value:
        # float32 would change what legacy history returns: keep this column in float64.
        column = columns[key] = array("d", [_narrow_value(stored) for stored in column])
        column[row] = value


def _number(value: object) -> float | None:
    """A model field as a column value: a number as it is, a dirty mode as its enum number."""
    if isinstance(value, (int, float)):
        return None if math.isnan(value) else value
    if isinstance(value, DirtyMode):
        return _DIRTY_MODES.get(value)
    return None


def _fields(model: BaseModel | None) -> dict[str, object]:
    return {} if model is None else cast("dict[str, object]", vars(model))


def _decoded(segment: array[float]) -> list[float]:
    """A column segment as the float64 values the agents sent."""
    if segment.typecode != "f":
        return segment.tolist()
    memo: dict[float, float] = {}
    out: list[float] = []
    for stored in segment:
        value = memo.get(stored)
        if value is None:
            value = memo[stored] = _narrow_value(stored)
        out.append(value)
    return out


def _narrow_int_text(stored: float) -> str:
    return str(int(_narrow_value(stored)))


def _wide_int_text(stored: float) -> str:
    return str(int(stored))


def _dirty_mode_text(stored: float) -> str:
    return '"bytes"' if int(stored) == pb.DIRTY_MODE_BYTES else '"ratio"'


def _renderer(name: str, *, narrow: bool) -> Callable[[float], str]:
    """How a stored value of the field is written as a JSON value."""
    if name == "dirty_mode":
        return _dirty_mode_text
    if name in _INT_FIELDS:
        return _narrow_int_text if narrow else _wide_int_text
    # The seven digits of a narrow value are the number the agent sent (see ``_put``):
    # 42.5 is written "42.5" and 42.0 is written "42", which JSON reads as the same number.
    return "{:.7g}".format if narrow else repr


def _fragments(name: str, segment: array[float]) -> list[str | None]:
    """``"name":value`` JSON members of one column, ``None`` where the row has a gap."""
    render = _renderer(name, narrow=segment.typecode == "f")
    prefix = f'"{name}":'
    # One rendering per distinct value. A NaN is never found in the table, so a gap is None.
    table = {stored: prefix + render(stored) for stored in set(segment) if not math.isnan(stored)}
    return list(map(table.get, segment))


def _joined(columns: Sequence[Sequence[str | None]], rows: int) -> list[str]:
    """The members of each row joined with commas; ``""`` for a row without any."""
    if not columns:
        return [""] * rows
    return [",".join(filter(None, row)) for row in zip(*columns, strict=True)]


def _dumps(value: object) -> str:
    return json.dumps(value, separators=(",", ":"))


def _has_values(segment: array[float]) -> bool:
    return not all(map(math.isnan, segment))


def _io_stalls(stalls: IoStallDiagnostics) -> pb.IoStallDiagnostics:
    categories = stalls.categories
    return pb.IoStallDiagnostics(
        source=f"IO_STALL_SOURCE_{stalls.source.value.upper()}",
        samples=stalls.samples,
        d_threads_avg=stalls.d_threads_avg,
        d_threads_max=stalls.d_threads_max,
        categories=pb.IoStallAverages(
            fsync=categories.fsync,
            syncfs=categories.syncfs,
            btrfs_tx_commit=categories.btrfs_tx_commit,
            btrfs_meta_rsv=categories.btrfs_meta_rsv,
            xfs_meta_log=categories.xfs_meta_log,
            wbt_throttle=categories.wbt_throttle,
            discard_trim=categories.discard_trim,
            direct_io_writeback=categories.direct_io_writeback,
            page_fault_read=categories.page_fault_read,
            other=categories.other,
        ),
        top_offenders=[
            pb.IoStallOffender(
                comm=offender.comm,
                category=f"IO_STALL_CATEGORY_{offender.category.value.upper()}",
                d_threads_avg=offender.d_threads_avg,
                o_direct_fds=offender.o_direct_fds,
                o_sync_fds=offender.o_sync_fds,
                write_bps=offender.write_bps,
            )
            for offender in stalls.top_offenders
        ],
    )


def _stack_counts(counts: StackStallCategories) -> pb.StackStallCounts:
    return pb.StackStallCounts(
        fsync=counts.fsync,
        direct_io=counts.direct_io,
        writeback=counts.writeback,
        journal=counts.journal,
        other=counts.other,
    )


def _stack_stalls(stalls: StackStallDiagnostics) -> pb.StackStallDiagnostics:
    return pb.StackStallDiagnostics(
        source=f"STACK_STALL_SOURCE_{stalls.source.value.upper()}",
        categories=_stack_counts(stalls.categories),
        cgroups=[
            pb.CgroupStackStall(
                # The model allows 20 digits, which is more than a uint64 holds.
                cgroup_id=min(int(cgroup.id), _UINT64_MAX),
                name=cgroup.name,
                categories=_stack_counts(cgroup.categories),
            )
            for cgroup in stalls.cgroups
        ],
    )


def _net_resource(resource: NetworkResource, intern: Callable[[str], int]) -> pb.SparseNetResource:
    source = resource.source
    return pb.SparseNetResource(
        resource=intern(resource.resource),
        rx_bps=resource.rx_bps,
        cached_bps=resource.cached_bps,
        requests=resource.requests,
        source=(
            None
            if source is None
            else f"NETWORK_RESOURCE_SOURCE_{source.value.upper().replace('-', '_')}"
        ),
    )


@final
class _Device:
    """The columns of one disk device."""

    __slots__ = ("columns", "last_seq", "virtual")

    def __init__(self, rows: int) -> None:
        self.columns: dict[str, array[float]] = {}
        self.virtual: array[int] = array("b", [_VIRTUAL_UNKNOWN]) * rows
        self.last_seq = 0


@final
class HostRing:
    """Circular columnar buffer of the samples one host reported within the retention."""

    def __init__(self, retention_s: float) -> None:
        nominal = int(retention_s / _NOMINAL_INTERVAL_S) + 2
        self._retention_s = retention_s
        self._nominal = nominal
        self._limit = max(nominal * RING_SIZING.burst_factor, RING_SIZING.min_row_limit)
        rows = min(nominal, RING_SIZING.initial_rows)
        self._rows = rows
        self._start = 0  # slot of the oldest row
        self._count = 0
        self._seq = 0  # sequence number of the oldest row; a row keeps its number for life
        self._ts: array[float] = array("d", bytes(8 * rows))
        self._flags: array[int] = array("B", bytes(rows))
        self._bytes: dict[str, array[int]] = {
            name: array("Q", bytes(8 * rows)) for name in BYTE_FIELDS
        }
        self._core: dict[str, array[float]] = {
            name: _nan_column(rows) for name in METRIC_FIELDS if name not in BYTE_FIELDS
        }
        self._core["uptime_s"] = array("d", bytes(8 * rows))
        self._diag: dict[str, array[float]] = {}
        self._devices: dict[str, _Device] = {}
        # (row sequence, zlib of the row's stall members + NUL + its net_resources member).
        self._events: deque[tuple[int, bytes]] = deque()

    @property
    def device_count(self) -> int:
        return len(self._devices)

    # --- writing ----------------------------------------------------------------------

    def add(self, sample: Sample) -> None:
        try:
            metrics = sample.metrics()
        except AttributeError:
            # ``Sample.model_construct(ts=...)`` in tests has no metrics: nothing to chart.
            return
        row = self._claim(sample.ts)
        self._ts[row] = sample.ts
        for name, value in zip(METRIC_FIELDS, metrics, strict=True):
            exact = self._bytes.get(name)
            if exact is None:
                _put(self._core, name, self._rows, row, value)
            else:
                exact[row] = int(value)
        self._flags[row] = self._put_diagnostics(row, sample.diagnostics)

    def _claim(self, ts: float) -> int:
        """Drop what the retention no longer covers and return the slot of a new row."""
        cutoff = ts - self._retention_s
        while self._count and self._ts[self._start] < cutoff:
            self._drop_oldest()
        if self._count == self._rows:
            if self._rows < self._limit:
                self._grow()
            else:
                self._drop_oldest()
        while self._events and self._events[0][0] < self._seq:
            self._events.popleft()
        row = (self._start + self._count) % self._rows
        self._count += 1
        return row

    def _drop_oldest(self) -> None:
        self._start = (self._start + 1) % self._rows
        self._count -= 1
        self._seq += 1

    def _grow(self) -> None:
        rows = self._rows
        target = self._nominal if rows < self._nominal else self._limit
        extra = min(rows * 2, target) - rows
        self._ts = self._regrown(self._ts, 0.0, extra)
        self._flags = self._regrown(self._flags, 0, extra)
        for name, exact in self._bytes.items():
            self._bytes[name] = self._regrown(exact, 0, extra)
        for columns in (self._core, self._diag, *(d.columns for d in self._devices.values())):
            for key, column in columns.items():
                columns[key] = self._regrown(column, math.nan, extra)
        for device in self._devices.values():
            device.virtual = self._regrown(device.virtual, _VIRTUAL_UNKNOWN, extra)
        self._start = 0
        self._rows = rows + extra

    def _regrown[T: (int, float)](self, column: array[T], fill: T, extra: int) -> array[T]:
        out = column[self._start :] + column[: self._start]
        out.extend([fill] * extra)
        return out

    def _put_diagnostics(self, row: int, diagnostics: Diagnostics | None) -> _RowFlags:
        """Write the diagnostics of a row (clearing what the slot held) and return its flags."""
        rows = self._rows
        values = _fields(diagnostics)
        for name in _DIAG_SCALARS:
            _put(self._diag, name, rows, row, _number(values.get(name)))
        vm_values = _fields(None if diagnostics is None else diagnostics.vm)
        for key, name in _VM_KEYS:
            _put(self._diag, key, rows, row, _number(vm_values.get(name)))
        self._put_devices(row, {} if diagnostics is None else diagnostics.devices)
        if diagnostics is None:
            return _RowFlags(0)
        flags = _RowFlags.DIAGNOSTICS
        if diagnostics.vm is not None:
            flags |= _RowFlags.VM
        if diagnostics.net_resources is not None:
            flags |= _RowFlags.NET
        self._put_events(diagnostics)
        return flags

    def _put_devices(self, row: int, devices: dict[str, DiskDiagnostics]) -> None:
        seq = self._seq + self._count - 1
        for name, disk in devices.items():
            device = self._devices.get(name)
            if device is None:
                if len(self._devices) >= _MAX_DEVICES:
                    continue
                device = self._devices[name] = _Device(self._rows)
            device.last_seq = seq
            values = _fields(disk)
            for field in _DEVICE_FIELDS:
                _put(device.columns, field, self._rows, row, _number(values.get(field)))
            virtual = disk.is_virtual
            device.virtual[row] = _VIRTUAL_UNKNOWN if virtual is None else int(virtual)
        for name in [n for n, d in self._devices.items() if d.last_seq < self._seq]:
            del self._devices[name]
        for name, device in self._devices.items():
            if name not in devices:
                for column in device.columns.values():
                    column[row] = math.nan
                device.virtual[row] = _VIRTUAL_UNKNOWN

    def _put_events(self, diagnostics: Diagnostics) -> None:
        has_net = bool(diagnostics.net_resources)
        if diagnostics.io_stalls is None and diagnostics.stack_stalls is None and not has_net:
            return
        stalls = diagnostics.model_dump_json(
            include={"io_stalls", "stack_stalls"}, exclude_none=True
        )[1:-1]
        net = (
            diagnostics.model_dump_json(include={"net_resources"}, exclude_none=True)[1:-1]
            if has_net
            else ""
        )
        blob = zlib.compress(f"{stalls}{_EVENT_SPLIT}{net}".encode(), level=_ZLIB_LEVEL)
        self._events.append((self._seq + self._count - 1, blob))

    # --- reading ----------------------------------------------------------------------

    def window(self, since: float) -> HistoryWindow:
        """A copy of the rows at or after ``since``; the ring may change while it is rendered."""
        lo = 0
        while lo < self._count and self._ts[(self._start + lo) % self._rows] < since:
            lo += 1
        n = self._count - lo
        first = self._seq + lo
        return HistoryWindow(
            rows=n,
            ts=self._segment(self._ts, lo, n),
            flags=self._segment(self._flags, lo, n),
            exact={name: self._segment(column, lo, n) for name, column in self._bytes.items()},
            core={name: self._segment(column, lo, n) for name, column in self._core.items()},
            diag={key: self._segment(column, lo, n) for key, column in self._diag.items()},
            devices=[
                _DeviceWindow(
                    name=name,
                    columns={f: self._segment(c, lo, n) for f, c in device.columns.items()},
                    virtual=self._segment(device.virtual, lo, n),
                )
                for name, device in self._devices.items()
            ],
            events={seq - first: blob for seq, blob in self._events if seq >= first},
        )

    def _segment[T: (int, float)](self, column: array[T], lo: int, n: int) -> array[T]:
        begin = (self._start + lo) % self._rows
        end = begin + n
        if end <= self._rows:
            return column[begin:end]
        return column[begin:] + column[: end - self._rows]


@dataclass(frozen=True, slots=True)
class _DeviceWindow:
    name: str
    columns: dict[str, array[float]]
    virtual: array[int]


@final
@dataclass(frozen=True, slots=True)
class HistoryWindow:
    """The rows of one host's history window, oldest first, copied out of its ring.

    Nothing here refers to the ring, so a window can be rendered off the event loop while
    the store keeps taking samples.
    """

    rows: int
    ts: array[float]
    flags: array[int]
    exact: dict[str, array[int]]
    core: dict[str, array[float]]
    diag: dict[str, array[float]]
    devices: list[_DeviceWindow]
    # Row index -> zlib of the row's stall members + NUL + its net_resources member.
    events: dict[int, bytes]

    def _events(self) -> dict[int, tuple[str, str]]:
        """Stall members and net_resources member of the event rows, by row index."""
        out: dict[int, tuple[str, str]] = {}
        for index, blob in self.events.items():
            stalls, _, net = zlib.decompress(blob).decode().partition(_EVENT_SPLIT)
            out[index] = (stalls, net)
        return out

    def _metric(self, name: str) -> list[float]:
        exact = self.exact.get(name)
        if exact is not None:
            return [float(value) for value in exact]
        return _decoded(self.core[name])

    def _device_members(self) -> list[str]:
        """The members of each row's ``devices`` object."""
        members: list[list[str | None]] = []
        for device in self.devices:
            columns = [
                _fragments(field, column)
                for field in _DEVICE_FIELDS
                if (column := device.columns.get(field)) is not None
            ]
            columns.append(
                [
                    None if flag == _VIRTUAL_UNKNOWN else f'"is_virtual":{_dumps(bool(flag))}'
                    for flag in device.virtual
                ]
            )
            key = _dumps(device.name)
            members.append(
                [f"{key}:{{{body}}}" if body else None for body in _joined(columns, self.rows)]
            )
        return _joined(members, self.rows)

    def _diagnostic_rows(self) -> list[str | None]:
        """Each row's ``Diagnostics`` with the members of ``model_dump_json(exclude_none=True)``."""
        scalars = _joined(
            [
                _fragments(name, column)
                for name in _DIAG_SCALARS
                if (column := self.diag.get(name)) is not None
            ],
            self.rows,
        )
        vm = _joined(
            [
                _fragments(name, column)
                for key, name in _VM_KEYS
                if (column := self.diag.get(key)) is not None
            ],
            self.rows,
        )
        devices = self._device_members()
        events = self._events()
        rows: list[str | None] = []
        for index, flags in enumerate(self.flags):
            if not flags & _RowFlags.DIAGNOSTICS:
                rows.append(None)
                continue
            stalls, net = events.get(index, ("", ""))
            if not net and flags & _RowFlags.NET:
                net = '"net_resources":[]'
            members = (
                scalars[index],
                f'"vm":{{{vm[index]}}}' if flags & _RowFlags.VM else "",
                stalls,
                f'"devices":{{{devices[index]}}}',
                net,
            )
            rows.append("{" + ",".join(filter(None, members)) + "}")
        return rows

    def series(self) -> SeriesColumns:
        return SeriesColumns(
            ts=self.ts.tolist(),
            columns={name: self._metric(name) for name in METRIC_FIELDS},
            diagnostics=[
                None if row is None else Diagnostics.model_validate_json(row)
                for row in self._diagnostic_rows()
            ],
        )

    def series_json(self) -> str:
        """``SeriesColumns`` JSON of the window, without building a model per row."""
        columns = ",".join(f'"{name}":{_dumps(self._metric(name))}' for name in METRIC_FIELDS)
        diagnostics = ",".join(row or "null" for row in self._diagnostic_rows())
        return (
            f'{{"ts":{_dumps(self.ts.tolist())},"columns":{{{columns}}},'
            f'"diagnostics":[{diagnostics}]}}'
        )

    # --- protobuf ---------------------------------------------------------------------

    def fill_series(self, series: pb.HostColumnSeries, intern: Callable[[str], int]) -> None:
        """Copy the window into ``series``; ``intern`` gives a string its table index."""
        if self.rows == 0:
            return
        self._fill_core(series)
        for key, column in self.diag.items():
            if _has_values(column):
                series.diag_columns[_METRIC_IDS[key]].values.extend(column)
        self._fill_devices(series, intern)
        self._fill_events(series, intern)

    def _fill_core(self, series: pb.HostColumnSeries) -> None:
        stamps = [round(ts * 1000) for ts in self.ts]
        series.base_ts_ms = stamps[0]
        series.ts_delta_ms.append(0)
        series.ts_delta_ms.extend(after - before for before, after in pairwise(stamps))
        core, exact = self.core, self.exact
        series.cpu_pct.extend(core["cpu_pct"])
        series.cpu_count.extend(int(count) for count in core["cpu_count"])
        series.load1.extend(core["load1"])
        series.load5.extend(core["load5"])
        series.load15.extend(core["load15"])
        series.mem_total_bytes.extend(exact["mem_total_bytes"])
        series.mem_used_bytes.extend(exact["mem_used_bytes"])
        series.swap_total_bytes.extend(exact["swap_total_bytes"])
        series.swap_used_bytes.extend(exact["swap_used_bytes"])
        series.net_rx_bps.extend(core["net_rx_bps"])
        series.net_tx_bps.extend(core["net_tx_bps"])
        series.disk_read_bps.extend(core["disk_read_bps"])
        series.disk_write_bps.extend(core["disk_write_bps"])
        series.uptime_s.extend(core["uptime_s"])

    def _fill_devices(self, series: pb.HostColumnSeries, intern: Callable[[str], int]) -> None:
        for device in self.devices:
            reported = {f: column for f, column in device.columns.items() if _has_values(column)}
            if not reported:
                continue
            message = series.devices.add(device=intern(device.name))
            for field, target in _DEVICE_COLUMNS:
                column = reported.get(field)
                if column is not None:
                    target(message).extend(column)
            known = [flag for flag in device.virtual if flag != _VIRTUAL_UNKNOWN]
            if known:
                message.is_virtual = bool(known[-1])

    def _fill_events(self, series: pb.HostColumnSeries, intern: Callable[[str], int]) -> None:
        events = self._events()
        for index, flags in enumerate(self.flags):
            members = events.get(index)
            parsed = (
                _Events()
                if members is None
                else _Events.model_validate_json("{" + ",".join(filter(None, members)) + "}")
            )
            if parsed.io_stalls is not None or parsed.stack_stalls is not None:
                stall = series.stalls.add(index=index)
                if parsed.io_stalls is not None:
                    stall.io_stalls.CopyFrom(_io_stalls(parsed.io_stalls))
                if parsed.stack_stalls is not None:
                    stall.stack_stalls.CopyFrom(_stack_stalls(parsed.stack_stalls))
            if flags & _RowFlags.NET:
                # An empty entry is `net_resources: []`; no entry is `net_resources: None`.
                series.net.add(
                    index=index,
                    resources=[_net_resource(r, intern) for r in parsed.net_resources or ()],
                )


def history_json(windows: Mapping[str, HistoryWindow], *, now: float, seconds: int) -> bytes:
    """``/api/history``: the values of ``History.model_dump_json(exclude_none=True)``."""
    hosts = ",".join(f"{_dumps(host)}:{window.series_json()}" for host, window in windows.items())
    return f'{{"now":{_dumps(now)},"seconds":{seconds},"hosts":{{{hosts}}}}}'.encode()


def history_proto(windows: Mapping[str, HistoryWindow], *, now: float, seconds: int) -> bytes:
    """``/api/v2/history``: an encoded ``forge.telemetry.v1.ColumnarHistoryResponse``."""
    response = pb.ColumnarHistoryResponse(now_ms=round(now * 1000), seconds=seconds)
    strings: dict[str, int] = {}

    def intern(text: str) -> int:
        return strings.setdefault(text, len(strings))

    for host, window in windows.items():
        window.fill_series(response.hosts.add(host=intern(host)), intern)
    response.strings.extend(strings)
    return response.SerializeToString(deterministic=True)
