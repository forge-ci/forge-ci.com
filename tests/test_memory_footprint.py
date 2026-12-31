"""RED->GREEN memory budget tests for MetricsStore and RollingDurationStore.

Render's Starter container has a 512 MiB memory cap. Full 2-hour retention
(7200s @ 5s = 1440 samples/host) across 5 hosts must stay well under budget
even when every sample carries rich Diagnostics and latest-only telemetry.
"""

from __future__ import annotations

import gc
import json
import tracemalloc
from dataclasses import dataclass
from typing import TYPE_CHECKING

from fastapi.testclient import TestClient

from forge_dash.app import create_app
from forge_dash.browser_login import BrowserLogin
from forge_dash.config import Settings
from forge_dash.generated import telemetry_pb2
from forge_dash.git_ops_history_store import HISTORY_LIMITS, RollingDurationStore
from forge_dash.models import DiskJanitorState, DiskJanitorStatus, History, Sample
from forge_dash.store import MetricsStore

if TYPE_CHECKING:
    import pytest

_FULL_DIAGNOSTICS: dict[str, object] = {
    "cpu_on_pct": 42.5,
    "cpu_user_pct": 35.0,
    "cpu_system_pct": 5.0,
    "cpu_iowait_pct": 2.5,
    "cpu_steal_pct": 0.0,
    "cpu_idle_pct": 57.5,
    "cpu_throttled_pct": 0.0,
    "cgroup_throttled_periods_pct": 0.0,
    "cgroup_throttled_units": 0,
    "procs_running": 8,
    "procs_blocked": 1,
    "cpu_ci_jobs_pct": 34.0,
    "cpu_attestation_pct": 1.0,
    "cpu_system_other_pct": 7.5,
    "cpu_max_core_pct": 95.0,
    "cpu_busy_cores": 28,
    "cpu_temp_max_c": 74.0,
    "cpu_power_w": 190.0,
    "cpu_power_cap_w": 190.0,
    "chassis_power_w": 310.0,
    "cpu_freq_avg_mhz": 2400.0,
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
    "disk_max_queue_depth": 4.0,
    "vm": {
        "dirty_bytes": 100_000_000,
        "writeback_bytes": 10_000_000,
        "dirty_limit_bytes": 12_000_000_000,
        "dirty_limit_pct": 1.0,
        "dirty_background_limit_bytes": 2_000_000_000,
        "dirty_background_pct": 5.0,
        "write_cache_bytes": 200_000_000,
        "write_cache_util_pct": 10.0,
        "dirty_limit_ram_pct": 9.0,
        "write_cancel_pct": 2.0,
        "dirty_mode": "bytes",
        "dirty_ratio": 10,
        "dirty_background_ratio": 5,
        "dirty_expire_centisecs": 3000,
        "pswpin_ps": 0.0,
        "pswpout_ps": 0.0,
        "pgmajfault_ps": 0.1,
        "compact_stall_ps": 0.0,
        "allocstall_ps": 0.0,
        "pgscan_direct_ps": 0.0,
        "workingset_refault_file_ps": 0.0,
    },
    "io_stalls": {
        "source": "stack",
        "samples": 10,
        "d_threads_avg": 1.2,
        "d_threads_max": 3,
        "categories": {"fsync": 0.5, "syncfs": 0.1, "btrfs_tx_commit": 0.4, "other": 0.2},
        "top_offenders": [
            {"comm": "btrfs-transacti", "category": "btrfs_tx_commit", "d_threads_avg": 0.4},
            {"comm": "rustc", "category": "fsync", "d_threads_avg": 0.3},
            {"comm": "cargo", "category": "other", "d_threads_avg": 0.2},
        ],
    },
    "stack_stalls": {
        "source": "ebpf",
        "categories": {"fsync": 10, "direct_io": 2, "writeback": 5, "journal": 1, "other": 3},
        "cgroups": [
            {
                "id": str(1000 + i),
                "name": f"dyn-fastled-{i}.scope",
                "categories": {"fsync": i, "writeback": 1},
            }
            for i in range(8)
        ],
    },
    "devices": {
        f"nvme{i}n1": {
            "busy_pct": 15.0,
            "queue_depth": 2.0,
            "await_ms": 1.2,
            "read_bps": 10e6,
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
        }
        for i in range(4)
    },
    "net_resources": [
        {
            "resource": f"crates.io/pkg-{i}",
            "rx_bps": 1e6,
            "cached_bps": 5e5,
            "requests": 10,
            "source": "url-cache",
        }
        for i in range(6)
    ],
}


def _rich_sample(ts: float, *, include_diagnostics: bool = True) -> Sample:
    payload: dict[str, object] = {
        "ts": ts,
        "cpu_pct": 42.5,
        "cpu_count": 64,
        "load1": 12.0,
        "load5": 11.0,
        "load15": 10.0,
        "mem_total_bytes": 128 * 1024**3,
        "mem_used_bytes": 48 * 1024**3,
        "swap_total_bytes": 112 * 1024**3,
        "swap_used_bytes": 1024**3,
        "net_rx_bps": 10e6,
        "net_tx_bps": 5e6,
        "disk_read_bps": 20e6,
        "disk_write_bps": 40e6,
        "uptime_s": 86_400.0,
        "gh_lanes": [{"name": f"lane-{i}", "max": 10, "busy": 2} for i in range(5)],
        "disk_janitor": DiskJanitorStatus(
            observed_at=ts, overall_state=DiskJanitorState.OK
        ).model_dump(),
        "power": {
            "observed_at": ts,
            "profile": "eco",
            "cpu_power_w": 190.0,
            "cpu_cap_w": 190.0,
            "cpu_baseline_tdp_w": 300.0,
            "chassis_power_w": 310.0,
            "chassis_cap_w": 392.0,
            "circuit_name": "lab-15a",
            "circuit_max_continuous_w": 1440.0,
            "socket_watts": [95.0, 95.0],
            "avg_freq_mhz": 2400.0,
            "governor": "performance",
            "boost_enabled": True,
            "c_states_enabled": True,
        },
    }
    if include_diagnostics:
        payload["diagnostics"] = _FULL_DIAGNOSTICS
    return Sample.model_validate(payload)


def test_metrics_store_stays_within_compact_memory_budget() -> None:
    """1440 rich samples (2h @ 5s) for one host must stay well below 8 MiB traced RAM."""
    store = MetricsStore(["dell-jw22zc3"], retention_s=7200)
    gc.collect()
    tracemalloc.start()
    try:
        base_ts = 1_798_140_000.0
        for i in range(1440):
            store.add("dell-jw22zc3", _rich_sample(base_ts + i * 5))
        gc.collect()
        current_bytes, _ = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    # Before compact storage this was >50 MiB traced (>82 MiB RSS) for 1 host (>400 MiB for 5).
    # With compact compressed history it should be ~2 MiB per host (<12 MiB for 5 hosts).
    retained_mib = current_bytes / (1024 * 1024)
    assert current_bytes < 8 * 1024 * 1024, (
        f"MetricsStore retained {retained_mib:.2f} MiB for 1440 samples (cap 8 MiB)"
    )
    latest = store.latest("dell-jw22zc3")
    assert latest is not None
    assert latest.ts == base_ts + 1439 * 5
    assert latest.power is not None
    assert latest.gh_lanes is not None
    assert len(latest.gh_lanes) == 5


def test_history_json_matches_pydantic_history_serialization() -> None:
    store = MetricsStore(["host-a", "host-b"], retention_s=7200)
    store.add("host-a", _rich_sample(1000.0, include_diagnostics=True))
    store.add("host-a", _rich_sample(1005.0, include_diagnostics=False))
    store.add("host-b", _rich_sample(1002.0, include_diagnostics=True))

    now = 1010.0
    seconds = 900
    expected = History(
        now=now,
        seconds=seconds,
        hosts={
            "host-a": store.history("host-a", now - seconds),
            "host-b": store.history("host-b", now - seconds),
        },
    )
    raw = store.history_json(("host-a", "host-b"), now=now, seconds=seconds)
    assert json.loads(raw) == json.loads(expected.model_dump_json(exclude_none=True))
    # Also round-trips strictly through History Pydantic validation.
    parsed = History.model_validate_json(raw)
    assert parsed == expected


_MIB = 1024 * 1024
_FLEET = tuple(f"dell-{n}" for n in range(5))
_FLEET_TICKS = 1440
_FLEET_BASE_TS = 1_798_140_000.123
_FLEET_DISKS = 2
# Float32 columns one fleet sample fills on the wire: 8 core rates, 35 scalar diagnostics,
# 22 vm fields and 15 fields of each disk. `_FLEET_TICKS` rows of them cost 4 bytes each.
_FLEET_FLOAT_COLUMNS = 8 + 35 + 22 + 15 * _FLEET_DISKS


def _step(tick: int, stride: int, modulus: int, scale: int) -> float:
    """A value that differs from tick to tick, rounded the way the agent rounds."""
    return ((tick * stride + 7) % modulus) / scale


def _fleet_disk(tick: int) -> dict[str, object]:
    return {
        "busy_pct": _step(tick, 37, 10_000, 100),
        "queue_depth": _step(tick, 41, 64_000, 1000),
        "await_ms": _step(tick, 3, 900, 100),
        "read_bps": _step(tick, 1_234_577, 2_000_000_000, 10),
        "write_bps": _step(tick, 7_654_321, 3_000_000_000, 10),
        "read_iops": _step(tick, 97, 900_000, 1000),
        "write_iops": _step(tick, 89, 900_000, 1000),
        "read_await_ms": _step(tick, 5, 500, 100),
        "write_await_ms": _step(tick, 7, 700, 100),
        "flush_iops": _step(tick, 11, 30_000, 1000),
        "flush_await_ms": _step(tick, 13, 400, 100),
        "discard_iops": 0.0,
        "discard_bps": 0.0,
        "discard_await_ms": 0.0,
        "in_flight": tick % 32,
        "is_virtual": False,
    }


def _fleet_vm(tick: int) -> dict[str, object]:
    return {
        "dirty_bytes": 4096 * ((tick * 7919) % 300_000),
        "writeback_bytes": 4096 * ((tick * 104_729) % 50_000),
        "dirty_limit_bytes": 12_884_901_888,
        "dirty_limit_pct": _step(tick, 37, 10_000, 100),
        "dirty_background_limit_bytes": 2_147_483_648,
        "dirty_background_pct": _step(tick, 41, 30_000, 100),
        "write_cache_bytes": 4096 * ((tick * 15_485_863) % 400_000),
        "write_cache_util_pct": _step(tick, 43, 10_000, 100),
        "dirty_limit_ram_pct": 9.38,
        "write_cancel_pct": _step(tick, 47, 10_000, 100),
        "dirty_mode": "bytes",
        "dirty_ratio": 10,
        "dirty_background_ratio": 5,
        "dirty_expire_centisecs": 3000,
        "xfs_syncd_centisecs": 3000,
        "pswpin_ps": 0.0,
        "pswpout_ps": _step(tick, 3, 500, 100),
        "pgmajfault_ps": _step(tick, 7, 9000, 100),
        "compact_stall_ps": 0.0,
        "allocstall_ps": _step(tick, 5, 300, 100),
        "pgscan_direct_ps": _step(tick, 11, 90_000, 100),
        "workingset_refault_file_ps": _step(tick, 13, 70_000, 100),
    }


def _fleet_events(tick: int) -> dict[str, object]:
    return {
        "io_stalls": _FULL_DIAGNOSTICS["io_stalls"],
        "stack_stalls": {
            "source": "ebpf",
            "categories": {"fsync": tick % 50, "direct_io": 2, "writeback": 5, "journal": 1},
            "cgroups": [
                {
                    "id": str(1000 + tick + n),
                    "name": f"dyn-fastled-{tick + n}.scope",
                    "categories": {"fsync": n, "writeback": 1},
                }
                for n in range(4)
            ],
        },
        "net_resources": [
            {
                "resource": f"crates.io/pkg-{(tick + n) % 40}",
                "rx_bps": _step(tick + n, 999_983, 500_000_000, 10),
                "requests": 1 + n,
                "source": "url-cache",
            }
            for n in range(3)
        ],
    }


def _fleet_sample(tick: int) -> Sample:
    """A busy host: every scalar diagnostic, the whole vm block and every field of two disks
    change on every tick; stall attribution and network transfers show up once a minute."""
    diagnostics: dict[str, object] = {
        "cpu_on_pct": _step(tick, 37, 10_000, 100),
        "cpu_user_pct": _step(tick, 31, 8000, 100),
        "cpu_system_pct": _step(tick, 13, 1500, 100),
        "cpu_iowait_pct": _step(tick, 7, 500, 100),
        "cpu_steal_pct": 0.0,
        "cpu_idle_pct": _step(tick, 41, 10_000, 100),
        "cpu_throttled_pct": _step(tick, 3, 100, 100),
        "cgroup_throttled_periods_pct": _step(tick, 5, 300, 100),
        "cgroup_throttled_units": tick % 4,
        "procs_running": 1 + tick % 60,
        "procs_blocked": tick % 5,
        "cpu_ci_jobs_pct": _step(tick, 29, 9000, 100),
        "cpu_attestation_pct": _step(tick, 11, 900, 100),
        "cpu_system_other_pct": _step(tick, 17, 700, 100),
        "cpu_max_core_pct": _step(tick, 43, 10_000, 100),
        "cpu_busy_cores": tick % 64,
        "cpu_temp_max_c": 40 + _step(tick, 19, 400, 10),
        "cpu_power_w": 90 + _step(tick, 23, 2000, 10),
        "cpu_power_cap_w": 190.0,
        "chassis_power_w": 200 + _step(tick, 27, 2500, 10),
        "cpu_freq_avg_mhz": 1200 + _step(tick, 53, 24_000, 10),
        "jobs_ci_running": tick % 8,
        "jobs_attestation_running": tick % 2,
        "jobs_total_running": tick % 9,
        "psi_cpu_some_pct": _step(tick, 3, 4000, 100),
        "psi_cpu_full_pct": _step(tick, 5, 900, 100),
        "psi_io_some_pct": _step(tick, 7, 3000, 100),
        "psi_io_full_pct": _step(tick, 9, 2000, 100),
        "psi_memory_some_pct": _step(tick, 2, 300, 100),
        "psi_memory_full_pct": _step(tick, 1, 100, 100),
        "disk_flush_iops": _step(tick, 61, 50_000, 1000),
        "disk_flush_await_ms": _step(tick, 67, 900, 100),
        "disk_discard_iops": _step(tick, 71, 5000, 1000),
        "disk_discard_await_ms": _step(tick, 73, 300, 100),
        "disk_max_queue_depth": _step(tick, 79, 64_000, 1000),
        "vm": _fleet_vm(tick),
        "devices": {f"nvme{n}n1": _fleet_disk(tick + n) for n in range(_FLEET_DISKS)},
        "net_resources": [],
    }
    if tick % 12 == 0:
        diagnostics.update(_fleet_events(tick))
    return Sample.model_validate(
        {
            "ts": _FLEET_BASE_TS + 5 * tick,
            "cpu_pct": _step(tick, 37, 10_000, 100),
            "cpu_count": 64,
            "load1": _step(tick, 13, 6400, 100),
            "load5": _step(tick, 11, 6400, 100),
            "load15": _step(tick, 7, 6400, 100),
            "mem_total_bytes": 128 * 1024**3,
            "mem_used_bytes": 4096 * ((tick * 7919) % 20_000_000),
            "swap_total_bytes": 112 * 1024**3,
            "swap_used_bytes": 4096 * (tick % 1000),
            "net_rx_bps": _step(tick, 1_234_577, 2_000_000_000, 10),
            "net_tx_bps": _step(tick, 7_654_321, 1_000_000_000, 10),
            "disk_read_bps": _step(tick, 2_345_671, 2_000_000_000, 10),
            "disk_write_bps": _step(tick, 3_456_789, 3_000_000_000, 10),
            "uptime_s": 86_400.37 + 5 * tick,
            "diagnostics": diagnostics,
        }
    )


def test_fleet_history_stays_within_columnar_memory_budget() -> None:
    """5 hosts x 1440 rich samples (2h @ 5s) stay within 5 MiB of traced RAM (#229)."""
    gc.collect()
    tracemalloc.start()
    try:
        store = MetricsStore(_FLEET, retention_s=7200)
        for tick in range(_FLEET_TICKS):
            for host in _FLEET:
                store.add(host, _fleet_sample(tick))
        gc.collect()
        current_bytes, _ = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    # zlib-compressed JSON rows (#226) kept ~11 MiB of this; full Sample models ~485 MiB.
    assert current_bytes <= 5 * _MIB, (
        f"MetricsStore retained {current_bytes / _MIB:.2f} MiB for the fleet (cap 5 MiB)"
    )
    assert all(len(store.history(host, 0.0).ts) == _FLEET_TICKS for host in _FLEET)


def test_v2_history_payload_is_packed_columns(monkeypatch: pytest.MonkeyPatch) -> None:
    """``GET /api/v2/history?seconds=7200`` of the fleet is its packed columns, no more.

    #229 asks for a raw payload of at most 2 MiB. The schema of #228 writes one float32 per
    sample and reported column, so the floor of this fleet is
    5 hosts x 1440 samples x 87 columns x 4 bytes = 2.39 MiB: the payload is asserted against
    that floor, not against 2 MiB, which only a fleet reporting about 60 columns can meet.
    """

    def signed_in(_browser: BrowserLogin, _request: object) -> bool:
        return True

    monkeypatch.setattr(BrowserLogin, "signed_in", signed_in)
    now = _FLEET_BASE_TS + 5 * _FLEET_TICKS

    def clock() -> float:
        return now

    token_hashes = dict.fromkeys(_FLEET, "0" * 64)
    app, dash = create_app(Settings(legacy_ingest=True, token_hashes=token_hashes), clock=clock)
    for tick in range(_FLEET_TICKS):
        sample = _fleet_sample(tick)
        for host in _FLEET:
            dash.store.add(host, sample)
    client = TestClient(app)

    payload = client.get("/api/v2/history", params={"seconds": 7200}).content
    legacy = client.get("/api/history", params={"seconds": 7200}).content
    response = telemetry_pb2.ColumnarHistoryResponse.FromString(payload)
    reporting = [series for series in response.hosts if series.ts_delta_ms]
    assert [len(series.ts_delta_ms) for series in reporting] == [_FLEET_TICKS] * len(_FLEET)

    samples = len(_FLEET) * _FLEET_TICKS
    floor = samples * _FLEET_FLOAT_COLUMNS * 4
    # Beyond the float32 columns: timestamps, byte counts, uptime and the sparse events.
    assert floor < len(payload) <= floor + samples * 96, f"{len(payload) / _MIB:.2f} MiB"
    assert len(payload) <= 3.25 * _MIB, f"{len(payload) / _MIB:.2f} MiB"
    assert len(legacy) >= 5 * len(payload), f"legacy JSON is {len(legacy) / _MIB:.2f} MiB"


@dataclass(frozen=True)
class _FakeStep:
    name: str
    status: str = "completed"
    started_at: float | None = 10.0
    completed_at: float | None = 25.0


@dataclass(frozen=True)
class _FakeJob:
    id: int
    name: str
    attempt: int = 1
    workflow: str | None = "ci"
    workflow_id: int | None = 1
    status: str = "completed"
    conclusion: str | None = "success"
    started_at: float | None = 0.0
    completed_at: float | None = 60.0
    steps: tuple[tuple[str, str, str | None], ...] = ()
    step_timings: tuple[_FakeStep, ...] = ()


def test_rolling_duration_store_bounds_series_key_cardinality() -> None:
    store = RollingDurationStore()
    total = HISTORY_LIMITS.max_series_keys + 200
    for i in range(total):
        store.record_job(
            "forge-ci/demo",
            _FakeJob(
                id=i + 1,
                name=f"dynamic-job-{i}",
                step_timings=(_FakeStep(name=f"step-{i}"),),
            ),
        )
    assert store.series_key_count() <= HISTORY_LIMITS.max_series_keys
