"""Fidelity of the columnar store behind ``/api/history`` and ``/api/v2/history`` (#229).

The legacy JSON history must give back exactly what the agents posted, and the Protobuf
history must decode to the same values: float columns within float32 precision, timestamps
and byte counts exactly.
"""

from __future__ import annotations

import hashlib
import math
from array import array
from itertools import accumulate
from typing import TYPE_CHECKING, final

import pytest
from fastapi.testclient import TestClient

from forge_dash.app import STREAM_VERSION_HEADER, create_app
from forge_dash.browser_login import BrowserLogin
from forge_dash.columnar import HostRing
from forge_dash.config import Settings
from forge_dash.generated import telemetry_pb2 as pb
from forge_dash.models import (
    METRIC_FIELDS,
    Diagnostics,
    DiskDiagnostics,
    History,
    Sample,
    SeriesColumns,
    VmDiagnostics,
)
from forge_dash.store import MetricsStore

if TYPE_CHECKING:
    from collections.abc import Sequence

    from fastapi import Request

HOST_A = "dell-a"
HOST_B = "dell-b"
BASE_TS = 1_798_140_000.0
BYTE_FIELDS = ("mem_total_bytes", "mem_used_bytes", "swap_total_bytes", "swap_used_bytes")
STRUCTURED = {"vm", "io_stalls", "stack_stalls", "devices", "net_resources"}
REL = 1e-5

_FULL_VM: dict[str, object] = {
    "dirty_bytes": 123_456_789_012,
    "writeback_bytes": 10_000_000,
    "dirty_limit_bytes": 12_000_000_000,
    "dirty_limit_pct": 1.25,
    "dirty_background_limit_bytes": 2_000_000_000,
    "dirty_background_pct": 5.5,
    "write_cache_bytes": 200_000_001,
    "write_cache_util_pct": 10.01,
    "dirty_limit_ram_pct": 9.0,
    "write_cancel_pct": 2.0,
    "dirty_mode": "bytes",
    "dirty_ratio": 10,
    "dirty_background_ratio": 5,
    "dirty_expire_centisecs": 3000,
    "xfs_syncd_centisecs": 3000,
    "pswpin_ps": 0.0,
    "pswpout_ps": 1.5,
    "pgmajfault_ps": 0.1,
    "compact_stall_ps": 0.0,
    "allocstall_ps": 0.25,
    "pgscan_direct_ps": 12.5,
    "workingset_refault_file_ps": 3.0,
}

_FULL_DIAGNOSTICS: dict[str, object] = {
    "cpu_on_pct": 42.57,
    "cpu_user_pct": 35.0,
    "cpu_system_pct": 5.0,
    "cpu_iowait_pct": 2.5,
    "cpu_steal_pct": 0.0,
    "cpu_idle_pct": 57.43,
    "cpu_throttled_pct": 0.01,
    "cgroup_throttled_periods_pct": 0.0,
    "cgroup_throttled_units": 3,
    "procs_running": 8,
    "procs_blocked": 1,
    "cpu_ci_jobs_pct": 34.0,
    "cpu_attestation_pct": 1.0,
    "cpu_system_other_pct": 7.5,
    "cpu_max_core_pct": 95.0,
    "cpu_busy_cores": 28,
    "cpu_temp_max_c": 74.1,
    "cpu_power_w": 190.3,
    "cpu_power_cap_w": 190.0,
    "chassis_power_w": 310.0,
    "cpu_freq_avg_mhz": 2400.5,
    "jobs_ci_running": 6,
    "jobs_attestation_running": 1,
    "jobs_total_running": 7,
    "psi_cpu_some_pct": 1.2,
    "psi_cpu_full_pct": 0.1,
    "psi_io_some_pct": 3.4,
    "psi_io_full_pct": 2.1,
    "psi_memory_some_pct": 0.0,
    "psi_memory_full_pct": 0.0,
    "disk_flush_iops": 12.0,
    "disk_flush_await_ms": 1.5,
    "disk_discard_iops": 0.0,
    "disk_discard_await_ms": 0.0,
    "disk_max_queue_depth": 4.125,
    "vm": _FULL_VM,
    "io_stalls": {
        "source": "stack",
        "samples": 10,
        "d_threads_avg": 1.2,
        "d_threads_max": 3,
        "categories": {"fsync": 0.5, "syncfs": 0.1, "btrfs_tx_commit": 0.4, "other": 0.2},
        "top_offenders": [
            {
                "comm": "btrfs-transacti",
                "category": "btrfs_tx_commit",
                "d_threads_avg": 0.4,
                "o_sync_fds": 2,
                "write_bps": 1234.5,
            },
            {"comm": "rustc", "category": "fsync", "d_threads_avg": 0.3},
        ],
    },
    "stack_stalls": {
        "source": "ebpf",
        "categories": {"fsync": 10, "direct_io": 2, "writeback": 5, "journal": 1, "other": 3},
        "cgroups": [
            {
                "id": "18446744073709551615",
                "name": "dyn-fastled-1.scope",
                "categories": {"fsync": 4, "writeback": 1},
            }
        ],
    },
    "devices": {
        "nvme0n1": {
            "busy_pct": 15.25,
            "queue_depth": 2.125,
            "await_ms": 1.2,
            "read_bps": 123_456_789.1,
            "write_bps": 20e6,
            "read_iops": 500.0,
            "write_iops": 800.0,
            "read_await_ms": 0.8,
            "write_await_ms": 1.4,
            "flush_iops": 10.0,
            "flush_await_ms": 1.2,
            "discard_iops": 0.0,
            "discard_bps": 0.0,
            "discard_await_ms": 0.0,
            "in_flight": 2,
            "is_virtual": False,
        },
        "sda": {"busy_pct": 1.0, "queue_depth": 0.0, "read_bps": 0.0, "write_bps": 4096.0},
    },
    "net_resources": [
        {
            "resource": "crates.io/pkg-1",
            "rx_bps": 1_234_567.8,
            "cached_bps": 5e5,
            "requests": 10,
            "source": "url-cache",
        },
        {"resource": "ghcr.io", "rx_bps": 12.5},
    ],
}


def _sample(ts: float, diagnostics: dict[str, object] | None = None, **core: float) -> Sample:
    payload: dict[str, object] = {
        "ts": ts,
        "cpu_pct": 42.57,
        "cpu_count": 64,
        "load1": 12.01,
        "load5": 11.0,
        "load15": 10.0,
        "mem_total_bytes": 128 * 1024**3,
        "mem_used_bytes": 48 * 1024**3 + 1,
        "swap_total_bytes": 112 * 1024**3,
        "swap_used_bytes": 1024**3,
        "net_rx_bps": 10e6,
        "net_tx_bps": 5e6,
        "disk_read_bps": 20e6,
        "disk_write_bps": 40e6,
        "uptime_s": 86_400.123456,
        **core,
    }
    if diagnostics is not None:
        payload["diagnostics"] = diagnostics
    return Sample.model_validate(payload)


def test_columnar_flag_bytes_remain_compatible() -> None:
    # Captured from HostRing before the IntFlag conversion (ce7a843).
    legacy = b"\x00\x01\x03\x05\x07"
    rows: list[dict[str, object] | None] = [
        None,
        {},
        {"vm": {}},
        {"net_resources": []},
        {"vm": {}, "net_resources": []},
    ]
    ring = HostRing(retention_s=60)
    for ts, row in enumerate(rows, start=1):
        ring.add(_sample(ts, row))
    window = ring.window(0)
    assert window.flags.tobytes() == legacy

    window.flags[:] = array("B", legacy)
    assert window.series().diagnostics == [
        None if row is None else Diagnostics.model_validate(row) for row in rows
    ]


def _mixed_samples() -> list[Sample]:
    """Dense, absent, sparse and float32-unfriendly rows, with gaps in every kind of column."""
    return [
        _sample(BASE_TS, _FULL_DIAGNOSTICS),
        _sample(BASE_TS + 5.001),
        _sample(
            BASE_TS + 10.0,
            {
                "cpu_iowait_pct": 43,
                "vm": {},
                "devices": {
                    "sda": {
                        "busy_pct": 75,
                        "queue_depth": 890,
                        "read_bps": 0,
                        "write_bps": 0,
                        "flush_await_ms": 2340,
                        "is_virtual": True,
                    }
                },
                "net_resources": [],
            },
            net_rx_bps=123_456_789.1,
            cpu_pct=0.1,
        ),
        _sample(
            BASE_TS + 15.0,
            {
                "procs_blocked": 2,
                "vm": {"dirty_bytes": 4096, "dirty_mode": "ratio"},
                "io_stalls": {
                    "source": "wchan",
                    "samples": 5,
                    "d_threads_avg": 48,
                    "d_threads_max": 50,
                    "categories": {"fsync": 48},
                },
                "devices": {"nvme0n1": _FULL_DEVICE, "dm0": _FULL_DEVICE},
            },
        ),
        _sample(BASE_TS + 20.0, {"net_resources": [{"resource": "ghcr.io", "rx_bps": 1.5}]}),
    ]


_FULL_DEVICE: dict[str, object] = {
    "busy_pct": 99.99,
    "queue_depth": 0.001,
    "read_bps": 1.0,
    "write_bps": 2.0,
    "in_flight": 1_000_000,
}


def _close(wire: float, exact: float) -> bool:
    return math.isclose(wire, exact, rel_tol=REL, abs_tol=0.0)


def _column(values: Sequence[float], rows: int) -> list[float]:
    """An absent column is a column of gaps."""
    return list(values) if values else [math.nan] * rows


def _assert_column(wire: Sequence[float], exact: Sequence[float | None], what: str) -> None:
    assert len(wire) == len(exact), what
    for got, want in zip(wire, exact, strict=True):
        if want is None:
            assert math.isnan(got), what
        else:
            assert _close(got, float(want)), f"{what}: {got} != {want}"


def _scalar(model: Diagnostics | VmDiagnostics | DiskDiagnostics | None, name: str) -> float | None:
    value: object = None if model is None else model.model_dump(mode="json")[name]
    if isinstance(value, str):
        return float(pb.DirtyMode.Value(f"DIRTY_MODE_{value.upper()}"))
    return float(value) if isinstance(value, (int, float)) else None


def _assert_core(series: pb.HostColumnSeries, legacy: SeriesColumns) -> None:
    stamps = list(accumulate(series.ts_delta_ms, initial=series.base_ts_ms))[1:]
    assert stamps == [round(ts * 1000) for ts in legacy.ts]
    for name in METRIC_FIELDS:
        wire: Sequence[float] = getattr(series, name)  # pyright: ignore[reportAny]
        exact = legacy.columns[name]
        if name in BYTE_FIELDS or name in {"uptime_s", "cpu_count"}:
            assert list(wire) == exact, name
        else:
            _assert_column(wire, exact, name)


def _assert_scalars(series: pb.HostColumnSeries, rows: Sequence[Diagnostics | None]) -> None:
    for name in Diagnostics.model_fields:
        if name in STRUCTURED:
            continue
        metric = pb.DiagMetricId.Value(f"DIAG_METRIC_ID_{name.upper()}")
        wire = _column(series.diag_columns[metric].values, len(rows))
        _assert_column(wire, [_scalar(row, name) for row in rows], name)
    for name in VmDiagnostics.model_fields:
        metric = pb.DiagMetricId.Value(f"DIAG_METRIC_ID_VM_{name.upper()}")
        wire = _column(series.diag_columns[metric].values, len(rows))
        exact = [_scalar(None if row is None else row.vm, name) for row in rows]
        _assert_column(wire, exact, f"vm.{name}")


def _assert_devices(
    series: pb.HostColumnSeries, rows: Sequence[Diagnostics | None], strings: Sequence[str]
) -> None:
    names = {name for row in rows if row is not None for name in row.devices}
    by_name = {strings[device.device]: device for device in series.devices}
    assert set(by_name) == names
    for name, device in by_name.items():
        disks = [None if row is None else row.devices.get(name) for row in rows]
        for field in DiskDiagnostics.model_fields:
            if field == "is_virtual":
                continue
            wire: Sequence[float] = getattr(device, field)  # pyright: ignore[reportAny]
            exact = [_scalar(disk, field) for disk in disks]
            _assert_column(_column(wire, len(rows)), exact, f"{name}.{field}")
        flags = [disk.is_virtual for disk in disks if disk is not None]
        known = [flag for flag in flags if flag is not None]
        assert device.HasField("is_virtual") == bool(known)
        if known:
            assert device.is_virtual == known[-1]


def _assert_stalls(series: pb.HostColumnSeries, rows: Sequence[Diagnostics | None]) -> None:
    expected = {
        index
        for index, row in enumerate(rows)
        if row is not None and (row.io_stalls is not None or row.stack_stalls is not None)
    }
    assert {stall.index for stall in series.stalls} == expected
    for stall in series.stalls:
        row = rows[stall.index]
        assert row is not None
        assert stall.HasField("io_stalls") == (row.io_stalls is not None)
        assert stall.HasField("stack_stalls") == (row.stack_stalls is not None)
        if (io := row.io_stalls) is not None:
            wire = stall.io_stalls
            assert (
                pb.IoStallSource.Name(wire.source) == f"IO_STALL_SOURCE_{io.source.value.upper()}"
            )
            assert (wire.samples, wire.d_threads_max) == (io.samples, io.d_threads_max)
            assert _close(wire.d_threads_avg, io.d_threads_avg)
            for category, average in io.categories.model_dump().items():  # pyright: ignore[reportAny]
                got: float = getattr(wire.categories, category)  # pyright: ignore[reportAny]
                assert _close(got, float(average)), category  # pyright: ignore[reportAny]
            assert [o.comm for o in wire.top_offenders] == [o.comm for o in io.top_offenders]
            for got_offender, offender in zip(wire.top_offenders, io.top_offenders, strict=True):
                name = f"IO_STALL_CATEGORY_{offender.category.value.upper()}"
                assert pb.IoStallCategory.Name(got_offender.category) == name
                assert _close(got_offender.d_threads_avg, offender.d_threads_avg)
                assert got_offender.HasField("o_sync_fds") == (offender.o_sync_fds is not None)
                assert got_offender.HasField("o_direct_fds") == (offender.o_direct_fds is not None)
                assert got_offender.HasField("write_bps") == (offender.write_bps is not None)
                if offender.o_sync_fds is not None:
                    assert got_offender.o_sync_fds == offender.o_sync_fds
                if offender.write_bps is not None:
                    assert _close(got_offender.write_bps, offender.write_bps)
        if (stack := row.stack_stalls) is not None:
            counts = stall.stack_stalls.categories
            assert pb.StackStallSource.Name(stall.stack_stalls.source) == "STACK_STALL_SOURCE_EBPF"
            assert stack.categories.model_dump() == {
                "fsync": counts.fsync,
                "direct_io": counts.direct_io,
                "writeback": counts.writeback,
                "journal": counts.journal,
                "other": counts.other,
            }
            assert [
                (str(c.cgroup_id), c.name, c.categories.fsync) for c in stall.stack_stalls.cgroups
            ] == [(c.id, c.name, c.categories.fsync) for c in stack.cgroups]


def _assert_net(
    series: pb.HostColumnSeries, rows: Sequence[Diagnostics | None], strings: Sequence[str]
) -> None:
    by_index = {net.index: net for net in series.net}
    for index, row in enumerate(rows):
        resources = None if row is None else row.net_resources
        if resources is None:
            assert index not in by_index
            continue
        wire = by_index[index].resources
        assert [strings[r.resource] for r in wire] == [r.resource for r in resources]
        for got, want in zip(wire, resources, strict=True):
            assert _close(got.rx_bps, want.rx_bps)
            assert _close(got.cached_bps, want.cached_bps) or got.cached_bps == want.cached_bps
            assert got.HasField("requests") == (want.requests is not None)
            assert got.HasField("source") == (want.source is not None)
            if want.requests is not None:
                assert got.requests == want.requests
            if want.source is not None:
                source = f"NETWORK_RESOURCE_SOURCE_{want.source.value.upper().replace('-', '_')}"
                assert pb.NetworkResourceSource.Name(got.source) == source


@final
class _Clock:
    def __init__(self) -> None:
        self.now = BASE_TS + 30.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture(autouse=True)
def signed_in_admin(monkeypatch: pytest.MonkeyPatch) -> None:
    def signed_in(_browser: BrowserLogin, _request: object) -> bool:
        return True

    monkeypatch.setattr(BrowserLogin, "signed_in", signed_in)


def _client(clock: _Clock) -> tuple[TestClient, MetricsStore]:
    digest = hashlib.sha256(b"token").hexdigest()
    settings = Settings(legacy_ingest=True, token_hashes={HOST_A: digest, HOST_B: digest})
    app, dash = create_app(settings, clock=clock)
    return TestClient(app), dash.store


def _by_host(content: bytes) -> dict[str, pb.HostColumnSeries]:
    response = pb.ColumnarHistoryResponse.FromString(content)
    return {response.strings[series.host]: series for series in response.hosts}


def test_legacy_history_is_lossless_from_the_columnar_store() -> None:
    store = MetricsStore([HOST_A], retention_s=7200)
    samples = _mixed_samples()
    for sample in samples:
        store.add(HOST_A, sample)

    series = store.history(HOST_A, 0.0)
    assert series.ts == [sample.ts for sample in samples]
    assert series.diagnostics == [sample.diagnostics for sample in samples]
    for index, name in enumerate(METRIC_FIELDS):
        assert series.columns[name] == [sample.metrics()[index] for sample in samples], name

    raw = store.history_json([HOST_A], now=BASE_TS + 30, seconds=60)
    assert History.model_validate_json(raw).hosts[HOST_A] == series
    # A later window is a suffix of the same series.
    assert store.history(HOST_A, BASE_TS + 10.0).diagnostics == series.diagnostics[2:]


def test_ring_wraps_without_leaking_overwritten_rows() -> None:
    store = MetricsStore([HOST_A], retention_s=50)
    samples = [
        _sample(BASE_TS + 5 * i, _FULL_DIAGNOSTICS if i % 3 == 0 else None, cpu_pct=i % 100)
        for i in range(400)
    ]
    for sample in samples:
        store.add(HOST_A, sample)
    kept = samples[-11:]
    series = store.history(HOST_A, 0.0)
    assert series.ts == [sample.ts for sample in kept]
    assert series.columns["cpu_pct"] == [sample.cpu_pct for sample in kept]
    assert series.diagnostics == [sample.diagnostics for sample in kept]


def test_ring_grows_for_an_agent_faster_than_the_nominal_interval() -> None:
    store = MetricsStore([HOST_A], retention_s=600)
    for i in range(1000):
        store.add(HOST_A, _sample(BASE_TS + i, cpu_pct=i % 100))
    series = store.history(HOST_A, 0.0)
    assert series.ts == [BASE_TS + i for i in range(399, 1000)]
    assert series.columns["cpu_pct"] == [float(i % 100) for i in range(399, 1000)]


def test_ring_capacity_is_bounded_for_a_flooding_agent() -> None:
    store = MetricsStore([HOST_A], retention_s=7200)
    for i in range(20_000):
        store.add(HOST_A, _sample(BASE_TS + i * 0.001))
    ts = store.history(HOST_A, 0.0).ts
    assert 1441 <= len(ts) <= 8192
    assert ts[-1] == BASE_TS + 19_999 * 0.001


def test_devices_that_left_the_window_are_forgotten() -> None:
    store = MetricsStore([HOST_A], retention_s=20)
    for i in range(200):
        devices = {f"dm{i}": {"busy_pct": 1, "queue_depth": 0, "read_bps": 0, "write_bps": 0}}
        store.add(HOST_A, _sample(BASE_TS + 5 * i, {"devices": devices}))
    response = pb.ColumnarHistoryResponse.FromString(
        store.history_proto([HOST_A], now=BASE_TS + 1000, seconds=7200)
    )
    names = {response.strings[device.device] for device in response.hosts[0].devices}
    assert names == {f"dm{i}" for i in range(195, 200)}
    assert store.device_count(HOST_A) == len(names)


def test_v2_history_decodes_to_the_same_values_as_legacy_history() -> None:
    clock = _Clock()
    client, store = _client(clock)
    for sample in _mixed_samples():
        store.add(HOST_A, sample)
    store.add(HOST_B, _sample(BASE_TS + 7.25, {"cpu_on_pct": 1.5}))

    legacy = History.model_validate_json(client.get("/api/history?seconds=60").content)
    reply = client.get("/api/v2/history?seconds=60")
    assert reply.status_code == 200
    assert reply.headers["content-type"] == "application/x-protobuf"
    assert reply.headers["cache-control"] == "private, no-store"
    assert reply.headers[STREAM_VERSION_HEADER] == store.cursor()
    response = pb.ColumnarHistoryResponse.FromString(reply.content)

    assert response.now_ms == round(clock.now * 1000)
    assert response.seconds == legacy.seconds == 60
    assert [response.strings[series.host] for series in response.hosts] == list(legacy.hosts)
    assert {HOST_A, HOST_B} <= set(legacy.hosts)
    for series in response.hosts:
        expected = legacy.hosts[response.strings[series.host]]
        _assert_core(series, expected)
        _assert_scalars(series, expected.diagnostics)
        _assert_devices(series, expected.diagnostics, response.strings)
        _assert_stalls(series, expected.diagnostics)
        _assert_net(series, expected.diagnostics, response.strings)

    # The window is the legacy window: a narrower one drops the older rows of both formats.
    clock.now = BASE_TS + 25.0
    narrow = _by_host(client.get("/api/v2/history?seconds=10").content)
    assert len(narrow[HOST_A].ts_delta_ms) == 2
    assert narrow[HOST_A].base_ts_ms == round((BASE_TS + 15.0) * 1000)
    assert not narrow[HOST_B].ts_delta_ms


def test_v2_history_of_a_silent_fleet_is_empty_series() -> None:
    client, _ = _client(_Clock())
    legacy = History.model_validate_json(client.get("/api/history").content)
    response = pb.ColumnarHistoryResponse.FromString(client.get("/api/v2/history").content)
    assert list(response.strings) == list(legacy.hosts)
    # Without `seconds` both formats use dashboard.default_window_s.
    assert response.seconds == legacy.seconds
    assert all(not series.ts_delta_ms and not series.cpu_pct for series in response.hosts)
    assert client.get("/api/v2/history?seconds=5").status_code == 422


def test_v2_history_requires_the_admin_key(monkeypatch: pytest.MonkeyPatch) -> None:
    def signed_out(_browser: BrowserLogin, _request: Request) -> bool:
        return False

    monkeypatch.setattr(BrowserLogin, "signed_in", signed_out)
    monkeypatch.setenv("FORGE_ENABLE_LEGACY_INGEST", "1")
    monkeypatch.setenv("FORGE_ADMIN_KEY", "fixture-key")
    app, _ = create_app()
    client = TestClient(app)
    denied = client.get("/api/v2/history", headers={"Authorization": "Bearer wrong"})
    assert denied.status_code == 401
    assert denied.headers["cache-control"] == "private, no-store"
    accepted = client.get("/api/v2/history", headers={"Authorization": "Bearer fixture-key"})
    assert accepted.status_code == 200
    assert accepted.headers["content-type"] == "application/x-protobuf"
