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

from forge_dash.git_ops_history_store import MAX_SERIES_KEYS, RollingDurationStore
from forge_dash.models import DiskJanitorStatus, History, Sample
from forge_dash.store import MetricsStore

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
        "disk_janitor": DiskJanitorStatus(observed_at=ts, overall_state="ok").model_dump(),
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
    total = MAX_SERIES_KEYS + 200
    for i in range(total):
        store.record_job(
            "forge-ci/demo",
            _FakeJob(
                id=i + 1,
                name=f"dynamic-job-{i}",
                step_timings=(_FakeStep(name=f"step-{i}"),),
            ),
        )
    assert store.series_key_count() <= MAX_SERIES_KEYS
