from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import cast

import jsonschema
import pytest

import forge_metrics_agent as agent_mod
from forge_dash import fleet_policy, models
from forge_dash.models import (
    IngestSample,
    IoStallDiagnostics,
)
from forge_metrics_agent import (
    AttestationScanner,
    CgroupCpuMonitor,
    Counters,
    Proc,
    attach_host_telemetry,
    count_cpus,
    current_runner_jobs,
    is_physical,
    parse_cgroup_usage_usec,
    parse_cpu,
    parse_cpu_cores,
    parse_disk,
    parse_meminfo,
    parse_net,
    rate,
    read_cpu_temp_max_c,
    read_deploy_mode,
    read_io_stalls,
    read_runner_jobs,
    resolve_cgroup_root,
    snapshot_io_stalls,
    summarize_cpu_cores,
    vm_diagnostics,
)

STAT = """cpu  100 0 50 800 50 0 0 0 0 0
cpu0 50 0 25 400 25 0 0 0 0 0
cpu1 50 0 25 400 25 0 0 0 0 0
intr 1
"""


STAT2 = """cpu  200 0 100 850 50 0 0 0 0 0
cpu0 100 0 50 425 25 0 0 0 0 0
cpu1 100 0 50 425 25 0 0 0 0 0
"""


NETDEV = """Inter-|   Receive                                                |  Transmit
 face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo
    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0
  eno1: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0
docker0: 555 1 0 0 0 0 0 0 555 1 0 0 0 0 0 0
vethab12: 777 1 0 0 0 0 0 0 777 1 0 0 0 0 0 0
  eth1: 1 1 0 0 0 0 0 0 2 1 0 0 0 0 0 0
"""


DISKSTATS = """   8       0 sda 100 0 10 0 50 0 20 0 0 0 0
   8       1 sda1 100 0 10 0 50 0 20 0 0 0 0
 259       0 nvme0n1 1 0 2 0 1 0 4 0 0 0 0
 259       1 nvme0n1p1 1 0 2 0 1 0 4 0 0 0 0
 253       0 dm-0 9 0 999 0 9 0 999 0 0 0 0
   7       0 loop0 9 0 999 0 9 0 999 0 0 0 0
"""


MEMINFO = """MemTotal:       1000 kB
MemFree:         100 kB
MemAvailable:    400 kB
SwapTotal:       200 kB
SwapFree:        150 kB
HugePages_Total:       0
"""


def test_parse_cpu_counts_iowait_as_idle() -> None:
    assert parse_cpu(STAT) == (150, 1000)
    with pytest.raises(ValueError, match="cpu"):
        parse_cpu("intr 1\n")


def test_count_cpus() -> None:
    assert count_cpus(STAT) == 2
    assert count_cpus("cpu  1 2 3 4\n") == 1


def test_parse_net_skips_virtual_interfaces() -> None:
    assert parse_net(NETDEV) == (1001, 2002)


def test_sysfs_decides_physical_interfaces(tmp_path: Path) -> None:
    for name in ("eno1", "eth1"):
        (tmp_path / name / "device").mkdir(parents=True)
    for name in ("lo", "docker0", "vethab12", "fq0"):
        (tmp_path / name).mkdir()
    assert is_physical("eno1", tmp_path)
    assert not is_physical("fq0", tmp_path)
    assert parse_net(NETDEV, tmp_path) == (1001, 2002)
    assert not is_physical("fq0", None)  # name fallback without sysfs
    assert is_physical("eno1", tmp_path / "missing")  # no sysfs dir: name fallback


def test_parse_disk_counts_whole_disks_only() -> None:
    assert parse_disk(DISKSTATS) == ((10 + 2) * 512, (20 + 4) * 512)


def test_parse_meminfo_scales_kb() -> None:
    mem = parse_meminfo(MEMINFO)
    assert mem["MemTotal"] == 1000 * 1024
    assert mem["HugePages_Total"] == 0


def test_rate_handles_resets() -> None:
    assert rate(200, 100, 10) == 10.0
    assert rate(50, 100, 10) == 0.0
    assert rate(200, 100, 0) == 0.0


def _write_proc(root: Path, stat: str) -> None:
    (root / "net").mkdir(exist_ok=True)
    _ = (root / "stat").write_text(stat)
    _ = (root / "net" / "dev").write_text(NETDEV)
    _ = (root / "diskstats").write_text(DISKSTATS)
    _ = (root / "meminfo").write_text(MEMINFO)
    _ = (root / "loadavg").write_text("1.50 1.00 0.50 3/400 1234\n")
    _ = (root / "uptime").write_text("3600.25 7000.00\n")


def test_sample_end_to_end(tmp_path: Path) -> None:
    _write_proc(tmp_path, STAT)
    proc = Proc(tmp_path)
    prev, _ = proc.counters()
    _write_proc(tmp_path, STAT2)
    values, _ = proc.sample(prev)
    # busy 150 -> 300, total 1000 -> 1200: 150 / 200 = 75 %
    assert values["cpu_pct"] == 75.0
    assert values["cpu_count"] == 2
    assert values["load1"] == 1.5
    assert values["mem_used_bytes"] == 600 * 1024
    assert values["swap_used_bytes"] == 50 * 1024
    assert values["uptime_s"] == 3600.25
    assert values["net_rx_bps"] == 0.0  # counters unchanged between reads


def test_runner_snapshots(tmp_path: Path) -> None:
    for count in (2, 3, 0):
        path = tmp_path / str(count)
        path.write_text(f'{{"gh_jobs_running":{count},"updated_at":100}}', encoding="utf-8")
        assert read_runner_jobs(path) == {"gh_jobs_running": count, "gh_jobs_updated_at": 100}
    assert read_runner_jobs(tmp_path / "missing") == {}
    path.write_text('{"gh_jobs_running":true,"updated_at":100}', encoding="utf-8")
    assert read_runner_jobs(path) == {}


def test_runner_jobs_fall_back_to_host_workers(tmp_path: Path) -> None:
    dispatcher = tmp_path / "host-load.json"
    workers = tmp_path / "runner-workers.json"
    dispatcher.write_text('{"gh_jobs_running":7,"updated_at":100}', encoding="utf-8")
    workers.write_text('{"gh_jobs_running":0,"updated_at":132}', encoding="utf-8")
    assert current_runner_jobs(tmp_path, 133) == {"gh_jobs_running": 0, "gh_jobs_updated_at": 132}
    assert current_runner_jobs(tmp_path, 163) == {}
    dispatcher.write_text('{"gh_jobs_running":5,"updated_at":130}', encoding="utf-8")
    assert current_runner_jobs(tmp_path, 133) == {"gh_jobs_running": 5, "gh_jobs_updated_at": 130}


def test_bottleneck_samples_separate_cpu_pressure_and_disks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_proc(tmp_path, STAT)
    pressure = tmp_path / "pressure"
    pressure.mkdir()
    _ = (pressure / "cpu").write_text("some avg10=2.50 avg60=1.00 avg300=0.00 total=120\n")
    _ = (pressure / "io").write_text(
        """some avg10=28.00 avg60=10.00 avg300=0.00 total=460
full avg10=20.00 avg60=9.00 avg300=0.00 total=330
"""
    )

    times = iter((100.0, 105.0))
    monkeypatch.setattr(time, "monotonic", lambda: next(times, 105.0))
    proc = Proc(tmp_path)
    previous, _ = proc.counters()
    _ = (tmp_path / "stat").write_text("cpu 200 0 100 850 100 0 0 50\n")
    _ = (tmp_path / "diskstats").write_text("8 0 sda 105 0 20 100 55 0 35 300 0 2500 6000\n")
    sample, _ = proc.sample(previous)
    assert sample.get("diagnostics") == {
        "cpu_on_pct": 50.0,
        "cpu_iowait_pct": 16.67,
        "cpu_steal_pct": 16.67,
        "cpu_user_pct": 33.33,
        "cpu_system_pct": 16.67,
        "cpu_idle_pct": 16.67,
        "psi_cpu_some_pct": 2.5,
        "psi_io_some_pct": 28.0,
        "psi_io_full_pct": 20.0,
        "disk_max_queue_depth": 1.2,
        "devices": {
            "sda": {
                "busy_pct": 50.0,
                "queue_depth": 1.2,
                "await_ms": 40.0,
                "read_bps": 1024.0,
                "write_bps": 1536.0,
                "read_iops": 1.0,
                "write_iops": 1.0,
                "read_await_ms": 20.0,
                "write_await_ms": 60.0,
                "in_flight": 0,
                "is_virtual": False,
            }
        },
    }


def test_sync_storm_collectors_and_wire_validation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proc_root = tmp_path / "proc"
    proc_root.mkdir()
    cgroup = tmp_path / "cgroup" / "forge-quick.slice"
    cgroup.mkdir(parents=True)
    cgroup_stat = cgroup / "cpu.stat"
    cgroup_stat.write_text(
        "usage_usec 100\nnr_periods 100\nnr_throttled 10\nthrottled_usec 10000\n"
    )
    _write_proc(proc_root, "cpu 100 0 50 400 450 0 0 0\nprocs_blocked 0\n")
    diskstats = proc_root / "diskstats"
    diskstats.write_text(
        """259 0 nvme0n1 100 0 100 300 200 0 200 400 0 0 0 2 0 8 100 1 10
7 0 loop0 100 0 100 0 200 0 200 0 0 0 0 0 0 0 0 0 0
"""
    )
    vmstat = proc_root / "vmstat"
    vmstat.write_text("nr_dirty_threshold 1024\npswpin 10\nallocstall_normal 10\n")
    times = iter((100.0, 105.0))
    monkeypatch.setattr(time, "monotonic", lambda: next(times, 105.0))
    proc = Proc(proc_root, cgroup_cpu=CgroupCpuMonitor(cgroup.parent))
    previous, _ = proc.counters()
    cgroup_stat.write_text(
        "usage_usec 100100\nnr_periods 150\nnr_throttled 50\nthrottled_usec 410000\n"
    )
    (proc_root / "stat").write_text(
        "cpu 200 0 100 820 880 0 0 0\nprocs_running 6\nprocs_blocked 48\n"
    )
    (proc_root / "meminfo").write_text(MEMINFO + "Dirty: 1024 kB\nWriteback: 128 kB\n")
    vmstat.write_text("nr_dirty_threshold 1024\npswpin 15\nallocstall_normal 20\n")
    pressure = proc_root / "pressure"
    pressure.mkdir()
    for resource in ("cpu", "memory"):
        (pressure / resource).write_text("full avg10=3.40 avg60=1.00 avg300=0.00 total=100\n")
    diskstats.write_text(
        """259 0 nvme0n1 105 0 110 400 210 0 220 600 8 2500 4450000 7 0 18 660 11 23410
7 0 loop0 120 0 200 400 230 0 300 1500 5 4000 9000000 0 0 0 0 100 4000
"""
    )
    sample, _ = proc.sample(previous)
    validated = IngestSample.model_validate(sample)
    diag = validated.diagnostics
    assert diag is not None
    assert validated.cpu_pct == 15
    assert validated.disk_read_bps == 1024
    assert (diag.cpu_user_pct, diag.cpu_system_pct, diag.cpu_iowait_pct, diag.cpu_idle_pct) == (
        10,
        5,
        43,
        42,
    )
    assert (diag.procs_running, diag.procs_blocked, diag.cpu_throttled_pct) == (6, 48, 8)
    assert (diag.cgroup_throttled_units, diag.cgroup_throttled_periods_pct) == (1, 80)
    assert (diag.psi_cpu_full_pct, diag.psi_memory_full_pct) == (3.4, 3.4)
    assert (diag.disk_flush_iops, diag.disk_flush_await_ms, diag.disk_max_queue_depth) == (
        2,
        2340,
        890,
    )
    assert (diag.disk_discard_iops, diag.disk_discard_await_ms) == (1, 112)
    assert diag.devices["loop0"].is_virtual
    assert diag.devices["nvme0n1"].in_flight == 8
    assert diag.vm is not None
    assert (
        diag.vm.dirty_bytes,
        diag.vm.writeback_bytes,
        diag.vm.pswpin_ps,
        diag.vm.allocstall_ps,
    ) == (1048576, 131072, 1, 2)


def test_host_snapshot_classifies_stacks_and_labels_wchan_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def no_sleep(_seconds: float) -> None:
        pass

    monkeypatch.setattr(time, "sleep", no_sleep)
    (tmp_path / "stat").write_text("procs_blocked 2\n")
    for pid, comm, trace, wchan in (
        ("40", "soldr-daemon", "submit_bio_wait\nbtrfs_sync_log", "submit_bio_wait"),
        ("41", "rustc", "__reserve_bytes\nbtrfs_delalloc_reserve_metadata", "wbt_wait"),
    ):
        task = tmp_path / pid / "task" / pid
        task.mkdir(parents=True)
        (task / "stat").write_text(f"{pid} ({comm}) D 1 2 3")
        (task / "stack").write_text(
            "\n".join(f"[<0>] {frame}+0x2/0x20" for frame in trace.splitlines())
        )
        (task / "wchan").write_text(wchan)
    path = tmp_path / "io-stalls.json"
    snapshot_io_stalls(path, tmp_path)
    raw = read_io_stalls(tmp_path, 2, path)
    assert raw is not None
    stalls = IoStallDiagnostics.model_validate(raw)
    assert (stalls.source, stalls.samples, stalls.d_threads_avg, stalls.d_threads_max) == (
        models.IoStallSource.STACK,
        5,
        2,
        2,
    )
    assert (stalls.categories.fsync, stalls.categories.btrfs_meta_rsv) == (1, 1)
    assert {offender.comm for offender in stalls.top_offenders} == {"soldr-daemon", "rustc"}
    fallback = IoStallDiagnostics.model_validate(read_io_stalls(tmp_path, 3, tmp_path / "absent"))
    assert fallback.source is models.IoStallSource.WCHAN
    assert (fallback.categories.wbt_throttle, fallback.categories.other) == (1, 1)


def test_xfs_dquot_and_log_stalls_classify_out_of_other() -> None:
    dqresv_stack = (
        "[<0>] xfs_trans_dqresv+0x41/0x430 [xfs]\n"
        "[<0>] xfs_trans_reserve_quota_bydquots+0x9b/0x140 [xfs]\n"
        "[<0>] xfs_trans_alloc_inode+0xdd/0x190 [xfs]\n"
        "[<0>] xfs_iomap_write_unwritten+0x12c/0x300 [xfs]"
    )
    dqlocked_stack = (
        "[<0>] xfs_trans_dqlockedjoin+0x9a/0xa0 [xfs]\n"
        "[<0>] xfs_trans_apply_dquot_deltas+0x6c/0x400 [xfs]"
    )
    assert agent_mod.classify_stall(dqresv_stack) == "xfs_meta_log"
    assert agent_mod.classify_stall(dqlocked_stack) == "xfs_meta_log"
    assert agent_mod.classify_stall("xlog_state_get_iclog_space") == "xfs_meta_log"
    assert agent_mod.classify_stall("xfs_ilock_attr_map_shared") == "xfs_meta_log"
    assert agent_mod.classify_stall("xfs_trim_fs") == "discard_trim"
    assert agent_mod.classify_stall("xfs_file_fsync") == "fsync"
    assert (
        agent_mod.classify_stall_stack(
            ["xfs_trans_dqresv", "xfs_trans_reserve_quota_bydquots", "xfs_iomap_write_unwritten"]
        )
        == "journal"
    )
    parsed = IoStallDiagnostics.model_validate(
        {
            "source": "stack",
            "samples": 5,
            "d_threads_avg": 75.0,
            "d_threads_max": 75,
            "categories": {"xfs_meta_log": 75.0},
            "top_offenders": [
                {"comm": "kworker/58:16", "category": "xfs_meta_log", "d_threads_avg": 75.0}
            ],
        }
    )
    assert parsed.categories.xfs_meta_log == 75.0
    # Backward compatibility: older agents omit xfs_meta_log.
    legacy = IoStallDiagnostics.model_validate(
        {
            "source": "wchan",
            "samples": 1,
            "d_threads_avg": 1.0,
            "d_threads_max": 1,
            "categories": {"fsync": 1.0},
            "top_offenders": [],
        }
    )
    assert legacy.categories.xfs_meta_log == 0.0


def test_stack_snapshot_classifies_and_groups_sampled_switches(tmp_path: Path) -> None:
    path = tmp_path / "stacks.tsv"
    lines = [
        f"forge-stalls-v1\t{int(time.time())}",
        "42\trunner.scope\t7\tjbd2_log_wait_commit\text4_sync_file\tdo_fsync",
        "42\trunner.scope\t2\tio_schedule\tiomap_dio_rw",
        "42\trunner.scope\t1\tdo_fsync",
        "43\tworker.scope\t3\twbt_wait",
        "43\tworker.scope\t4\tjbd2_log_wait_commit",
        "43\tworker.scope\t1\tio_schedule",
        "43\tworker.scope\t1",
    ]
    path.write_text("\n".join(lines) + "\n", encoding="ascii")
    stalls = models.StackStallDiagnostics.model_validate(agent_mod.read_stack_stalls(path))
    assert stalls.source is models.StackStallSource.EBPF
    assert stalls.categories.model_dump() == {
        "fsync": 8,
        "direct_io": 2,
        "journal": 4,
        "writeback": 3,
        "other": 2,
    }
    assert [(group.id, group.name) for group in stalls.cgroups] == [
        ("42", "runner.scope"),
        ("43", "worker.scope"),
    ]
    assert stalls.cgroups[0].categories.fsync == 8


def test_stack_snapshot_bounds_cgroups_and_falls_back_on_bad_data(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "stacks.tsv"
    header = f"forge-stalls-v1\t{int(time.time())}\n"
    path.write_text(header + "".join(f"{i}\tjob{i}\t{i}\tdo_fsync\n" for i in range(1, 21)))
    stalls = models.StackStallDiagnostics.model_validate(agent_mod.read_stack_stalls(path))
    assert len(stalls.cgroups) == 16
    assert stalls.cgroups[0].name == "job20"
    assert stalls.categories.fsync == sum(range(1, 21))

    read_stack_stalls = agent_mod.read_stack_stalls
    monkeypatch.setattr(agent_mod, "read_stack_stalls", lambda: read_stack_stalls(path))
    for contents in (
        "forge-stalls-v1\t1\n",
        header + "42\trunner.scope\n",
        header + "42\trunner.scope\t1\n",
        header + "42\trunner.scope\t1\t0x1234\n",
        header + "42\trunner.scope\t1\tdo_fsync",
        header + "42\trunner.scope\t1\tdo_fsync\n" * 2049,
    ):
        path.write_text(contents)
        fallback = models.IoStallDiagnostics.model_validate(
            agent_mod.stall_diagnostics(tmp_path, 2).get("io_stalls")
        )
        assert fallback.source is models.IoStallSource.WCHAN
        assert fallback.categories.other == 2


def test_runner_slots_survive_short_dispatcher_stalls(tmp_path: Path) -> None:
    dispatcher = tmp_path / "host-load.json"
    dispatcher.write_text('{"gh_jobs_running":6,"updated_at":100,"cap":10}', encoding="utf-8")
    workers = tmp_path / "runner-workers.json"
    workers.write_text('{"gh_jobs_running":3,"updated_at":145}', encoding="utf-8")
    assert current_runner_jobs(tmp_path, 150) == {
        "gh_runner_slots": 10,
        "gh_runner_slots_updated_at": 100,
        "gh_jobs_running": 3,
        "gh_jobs_updated_at": 145,
    }
    assert current_runner_jobs(tmp_path, 401) == {}


def test_read_deploy_mode_and_end_to_end_ingest_validation(tmp_path: Path) -> None:
    now = 1_796_232_000.0
    deploy_path = tmp_path / "deploy-mode-status.json"
    assert read_deploy_mode(deploy_path, now) is None

    # Idle status snapshot.
    deploy_path.write_text(
        json.dumps(
            {
                "version": 1,
                "host": "dell-jw22zc3",
                "phase": "idle",
                "updated_at": int(now - 10),
            }
        ),
        encoding="utf-8",
    )
    idle = read_deploy_mode(deploy_path, now)
    assert idle == {
        "phase": "idle",
        "updated_at": now - 10,
        "needs_reboot": False,
        "held_external_drain": False,
        "clear_probes": 0,
        "switch_attempts": 0,
        "rollback_attempts": 0,
    }

    # Failed deploy derives scrubbed last_error from reason.
    deploy_path.write_text(
        json.dumps(
            {
                "version": 1,
                "host": "dell-jw22zc3",
                "deploy_id": "dm-20261202-01",
                "phase": "rolled_back",
                "ref": "abcdef1234567",
                "redeploy_mode": "cold",
                "cold_reset_components": ["docker_cache", "invalid component!"],
                "needs_reboot": True,
                "held_external_drain": False,
                "clear_probes": 2,
                "switch_attempts": 1,
                "rollback_attempts": 1,
                "reason": "health failed API_KEY=secret123456",
                "started_at": int(now - 300),
                "updated_at": int(now - 5),
                "completed_at": int(now - 5),
            }
        ),
        encoding="utf-8",
    )
    rolled_back = read_deploy_mode(deploy_path, now)
    assert rolled_back == {
        "phase": "rolled_back",
        "updated_at": now - 5,
        "needs_reboot": True,
        "held_external_drain": False,
        "clear_probes": 2,
        "switch_attempts": 1,
        "rollback_attempts": 1,
        "deploy_id": "dm-20261202-01",
        "ref": "abcdef1234567",
        "redeploy_mode": "cold",
        "cold_reset_components": ["docker_cache"],
        "reason": "health failed API_KEY=[REDACTED]",
        "last_error": "health failed API_KEY=[REDACTED]",
        "started_at": now - 300,
        "completed_at": now - 5,
    }
    assert read_deploy_mode(deploy_path, now + 1300.0) is None

    # Full agent sample with all three snapshots validates against backend IngestSample.
    proc_root = tmp_path / "proc"
    proc_root.mkdir()
    _write_proc(proc_root, STAT)
    proc = Proc(proc_root)
    prev, _ = proc.counters()
    _write_proc(proc_root, STAT2)
    sample_values, _ = proc.sample(prev)

    btrfs_path = tmp_path / "btrfs-layer-accounting.json"
    btrfs_path.write_text(
        json.dumps(
            {
                "schema": 1,
                "type": "btrfs_layer_accounting",
                "timestamp": "2026-12-02T17:10:00Z",
                "filesystem": {
                    "path": "/",
                    "total_bytes": 500_000_000_000,
                    "used_bytes": 200_000_000_000,
                    "free_bytes": 300_000_000_000,
                },
                "layers": {
                    "node_cache": {
                        "source": "btrfs",
                        "total_bytes": 50_000_000_000,
                        "exclusive_bytes": 30_000_000_000,
                        "shared_bytes": 20_000_000_000,
                    }
                },
                "summary": {
                    "total_bytes": 50_000_000_000,
                    "exclusive_bytes": 30_000_000_000,
                    "shared_bytes": 20_000_000_000,
                    "free_bytes": 300_000_000_000,
                    "cache_budget_bytes": 400_000_000_000,
                    "over_budget": False,
                },
            }
        ),
        encoding="utf-8",
    )
    janitor_path = tmp_path / "disk-janitor.json"
    janitor_path.write_text(
        json.dumps(
            {
                "schema": 1,
                "timestamp": "2026-12-02T17:15:00Z",
                "overall_state": "ok",
                "dry_run": False,
                "mounts": [
                    {
                        "path": "/",
                        "tier": "ssd",
                        "fs_type": "btrfs",
                        "present": True,
                        "used_pct": 40.0,
                        "state": "ok",
                    }
                ],
                "last_reclaim_bytes": {"job_logs": 1024},
                "actions": [],
                "skipped_locked": 0,
                "warnings": [],
                "errors": [],
            }
        ),
        encoding="utf-8",
    )
    attach_host_telemetry(
        sample_values,
        now,
        btrfs_layers_path=btrfs_path,
        disk_janitor_path=janitor_path,
        deploy_mode_path=deploy_path,
    )
    validated = IngestSample.model_validate(sample_values)
    assert validated.btrfs_layers is not None
    assert validated.btrfs_layers.layers["node_cache"].exclusive_bytes == 30_000_000_000
    assert validated.disk_janitor is not None
    assert validated.disk_janitor.total_reclaimed_bytes == 1024
    assert validated.deploy_mode is not None
    assert validated.deploy_mode.phase is fleet_policy.DeployModePhase.ROLLED_BACK
    assert validated.deploy_mode.last_error == "health failed API_KEY=[REDACTED]"


def _write_cpu_stat(unit_dir: Path, usage_usec: int) -> None:
    unit_dir.mkdir(parents=True, exist_ok=True)
    _ = (unit_dir / "cpu.stat").write_text(
        f"usage_usec {usage_usec}\nuser_usec {usage_usec}\nsystem_usec 0\n",
        encoding="ascii",
    )


def test_parse_cpu_cores_detects_hot_core_despite_low_aggregate() -> None:
    stat1 = """cpu  1000 0 0 9000 0 0 0 0 0 0
cpu0 100 0 0 900 0 0 0 0 0 0
cpu1 100 0 0 900 0 0 0 0 0 0
cpu2 100 0 0 900 0 0 0 0 0 0
cpu3 100 0 0 900 0 0 0 0 0 0
"""
    # cpu0 burns 95/100 ticks (95%); cpu1..3 stay idle (0%) -> aggregate 23.75%, max_core 95%
    stat2 = """cpu  1095 0 0 9305 0 0 0 0 0 0
cpu0 195 0 0 905 0 0 0 0 0 0
cpu1 100 0 0 1000 0 0 0 0 0 0
cpu2 100 0 0 1000 0 0 0 0 0 0
cpu3 100 0 0 1000 0 0 0 0 0 0
"""
    summary = summarize_cpu_cores(parse_cpu_cores(stat2), parse_cpu_cores(stat1))
    assert summary is not None
    assert summary.max_core_pct == 95.0
    assert summary.busy_cores == 1


def test_read_cpu_temp_max_c_selects_package_sensors_and_ignores_non_cpu(tmp_path: Path) -> None:
    hwmon_root = tmp_path / "class" / "hwmon"
    # Non-CPU sensors must be ignored even if hotter.
    nvme = hwmon_root / "hwmon0"
    nvme.mkdir(parents=True)
    _ = (nvme / "name").write_text("nvme\n")
    _ = (nvme / "temp1_input").write_text("95000\n")

    # Dual-socket Intel coretemp sensors.
    pkg0 = hwmon_root / "hwmon2"
    pkg0.mkdir(parents=True)
    _ = (pkg0 / "name").write_text("coretemp\n")
    _ = (pkg0 / "temp1_label").write_text("Package id 0\n")
    _ = (pkg0 / "temp1_input").write_text("73000\n")
    _ = (pkg0 / "temp2_label").write_text("Core 0\n")
    _ = (pkg0 / "temp2_input").write_text("71000\n")

    pkg1 = hwmon_root / "hwmon3"
    pkg1.mkdir(parents=True)
    _ = (pkg1 / "name").write_text("coretemp\n")
    _ = (pkg1 / "temp1_label").write_text("Package id 1\n")
    _ = (pkg1 / "temp1_input").write_text("88000\n")

    reading = read_cpu_temp_max_c(tmp_path)
    assert reading is not None
    assert reading.max_package_c == 88.0
    assert reading.sensor_count == 2
    assert read_cpu_temp_max_c(tmp_path / "missing") is None


def test_cgroup_cpu_monitor_separates_ci_lanes_remote_gates_and_paired_worker(
    tmp_path: Path,
) -> None:
    assert parse_cgroup_usage_usec("usage_usec 12345\nuser_usec 10000\n") == 12345
    assert parse_cgroup_usage_usec("user_usec 100\n") is None

    # Private container cgroup root without host slices is ignored.
    private_cg = tmp_path / "private-cg"
    _write_cpu_stat(private_cg, 500_000)
    assert resolve_cgroup_root(str(private_cg)) is None

    cg = tmp_path / "host-cg"
    gh_lane = cg / "gh.slice" / "gh-lane.slice"
    ci_forge = gh_lane / "gh-lane-forge_ci.slice"
    gate_unit = gh_lane / "soldr-gate-zccache-abc.service"
    paired_unit = (
        cg
        / "user.slice"
        / "user-1000.slice"
        / "user@1000.service"
        / "app.slice"
        / "forge-soldr-worker.service"
    )
    _write_cpu_stat(gh_lane, 10_000_000)
    _write_cpu_stat(ci_forge, 7_000_000)
    _write_cpu_stat(gate_unit, 3_000_000)
    _write_cpu_stat(paired_unit, 2_000_000)

    assert resolve_cgroup_root(str(cg)) == cg
    monitor = CgroupCpuMonitor(cg)
    monitor.baseline(100.0)

    # 10s interval on 4 CPUs => capacity = 40,000,000 usec.
    # CI burns +8,000,000 usec (20%), remote gate burns +6,000,000 usec (15%),
    # paired worker burns +2,000,000 usec (5%) => attestation = 20%, total host cpu = 50%
    # => system/other = 10%.
    _write_cpu_stat(gh_lane, 24_000_000)
    _write_cpu_stat(ci_forge, 15_000_000)
    _write_cpu_stat(gate_unit, 9_000_000)
    _write_cpu_stat(paired_unit, 4_000_000)
    breakdown = monitor.sample(110.0, cpu_count=4, total_cpu_pct=50.0)
    assert breakdown is not None
    assert breakdown.ci_jobs_pct == 20.0
    assert breakdown.attestation_pct == 20.0
    assert breakdown.system_other_pct == 10.0

    # Exited transient gate unit is still captured via gh-lane.slice residual!
    (gate_unit / "cpu.stat").unlink()
    gate_unit.rmdir()
    # CI +4,000,000 (10%), exited gate added +4,000,000 (10%) before disappearing.
    _write_cpu_stat(gh_lane, 32_000_000)
    _write_cpu_stat(ci_forge, 19_000_000)
    _write_cpu_stat(paired_unit, 4_000_000)
    breakdown2 = monitor.sample(120.0, cpu_count=4, total_cpu_pct=25.0)
    assert breakdown2 is not None
    assert breakdown2.ci_jobs_pct == 10.0
    assert breakdown2.attestation_pct == 10.0
    assert breakdown2.system_other_pct == 5.0


def test_proc_sample_integrates_cgroup_hot_core_and_thermal_diagnostics(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proc_root = tmp_path / "proc"
    proc_root.mkdir()
    _write_proc(proc_root, STAT)

    sys_root = tmp_path / "sys"
    hwmon = sys_root / "class" / "hwmon" / "hwmon0"
    hwmon.mkdir(parents=True)
    _ = (hwmon / "name").write_text("coretemp\n")
    _ = (hwmon / "temp1_label").write_text("Package id 0\n")
    _ = (hwmon / "temp1_input").write_text("81500\n")

    cg = tmp_path / "cgroup"
    gh_lane = cg / "gh.slice" / "gh-lane.slice"
    ci_slice = gh_lane / "gh-lane-forge_ci.slice"
    gate_svc = gh_lane / "soldr-gate-soldr-123.service"
    _write_cpu_stat(gh_lane, 1_000_000)
    _write_cpu_stat(ci_slice, 600_000)
    _write_cpu_stat(gate_svc, 400_000)

    times = iter((100.0, 110.0))
    monkeypatch.setattr(time, "monotonic", lambda: next(times, 110.0))

    proc = Proc(proc_root, cgroup_cpu=CgroupCpuMonitor(cg), sys_root=sys_root)
    prev, _ = proc.counters()

    # 10s on 2 CPUs => capacity = 20,000,000 usec.
    # STAT -> STAT2 has cpu_pct = 75.0%, cpu0=75%, cpu1=75% (max_core=75%, busy_cores=2).
    _write_proc(proc_root, STAT2)
    _write_cpu_stat(gh_lane, 11_000_000)
    _write_cpu_stat(ci_slice, 6_600_000)  # +6,000,000 => 30%
    _write_cpu_stat(gate_svc, 4_400_000)  # +4,000,000 => 20%

    sample, _ = proc.sample(prev)
    diag = cast("dict[str, object]", cast("object", sample.get("diagnostics")))
    assert diag["cpu_max_core_pct"] == 75.0
    assert diag["cpu_busy_cores"] == 2
    assert diag["cpu_temp_max_c"] == 81.5
    assert diag["cpu_ci_jobs_pct"] == 30.0
    assert diag["cpu_attestation_pct"] == 20.0
    assert diag["cpu_system_other_pct"] == 25.0


def test_cgroup_snapshot_runs_before_slow_attestation_scan(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proc_root = tmp_path / "proc"
    proc_root.mkdir()
    _write_proc(proc_root, STAT)

    cg = tmp_path / "cgroup"
    gh_lane = cg / "gh.slice" / "gh-lane.slice"
    ci_slice = gh_lane / "gh-lane-forge_ci.slice"
    _write_cpu_stat(gh_lane, 1_000_000)
    _write_cpu_stat(ci_slice, 1_000_000)

    clock = [100.0]
    monkeypatch.setattr(time, "monotonic", lambda: clock[0])

    scanner = AttestationScanner(proc_root)

    def slow_scan(_cpu_span: int, _uptime_s: float, _now: float) -> dict[str, object] | None:
        # Simulate a slow /proc scan during which CI burns extra CPU after /proc/stat was read.
        clock[0] += 5.0
        _write_cpu_stat(gh_lane, 15_000_000)
        _write_cpu_stat(ci_slice, 15_000_000)
        return None

    monkeypatch.setattr(scanner, "scan", slow_scan)

    proc = Proc(proc_root, attestations=scanner, cgroup_cpu=CgroupCpuMonitor(cg))
    prev, _ = proc.counters()

    # Advance 10s on 2 CPUs => capacity = 20,000,000 usec; CI burned +6,000,000 (30%).
    clock[0] = 110.0
    _write_proc(proc_root, STAT2)
    _write_cpu_stat(gh_lane, 7_000_000)
    _write_cpu_stat(ci_slice, 7_000_000)
    sample, _ = proc.sample(prev)
    diag = cast("dict[str, object]", cast("object", sample.get("diagnostics")))
    # Must reflect the 30% burned before slow_scan, not the +8M added during slow_scan!
    assert diag["cpu_ci_jobs_pct"] == 30.0
    assert diag["cpu_system_other_pct"] == 45.0


def _counters_with_vmstat(at: float, vmstat: dict[str, int]) -> Counters:
    return Counters(
        at=at,
        cpu_busy=10,
        cpu_total=100,
        net_rx=0,
        net_tx=0,
        disk_read=0,
        disk_write=0,
        cpu_wait=0,
        cpu_steal=0,
        disks={},
        vmstat=vmstat,
    )


def _write_sysctl(proc_root: Path, rel_path: str, value: str) -> None:
    target = proc_root / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(f"{value}\n", encoding="ascii")


def test_vm_diagnostics_write_cache_ratio_mode_and_clamping(tmp_path: Path) -> None:
    page_size = os.sysconf("SC_PAGE_SIZE")
    _write_sysctl(tmp_path, "sys/vm/dirty_ratio", "20")
    _write_sysctl(tmp_path, "sys/vm/dirty_background_ratio", "10")
    _write_sysctl(tmp_path, "sys/vm/dirty_expire_centisecs", "3000")
    _write_sysctl(tmp_path, "sys/fs/xfs/xfssyncd_centisecs", "6000")

    # 1000 pages dirty threshold, 200 pages background threshold, 5000 pages total RAM
    prev = _counters_with_vmstat(
        10.0,
        {
            "nr_dirty_threshold": 1000,
            "nr_dirty_background_threshold": 200,
            "nr_dirtied": 10_000,
            "nr_written": 5_000,
        },
    )
    cur = _counters_with_vmstat(
        15.0,
        {
            "nr_dirty_threshold": 1000,
            "nr_dirty_background_threshold": 200,
            "nr_dirtied": 11_000,  # +1000 dirtied
            "nr_written": 5_350,  # +350 written -> 65% cancelled
        },
    )
    mem = {
        "MemTotal": 5000 * page_size,
        "Dirty": 300 * page_size,
        "Writeback": 100 * page_size,
    }
    vm = vm_diagnostics(mem, cur, prev, proc_root=tmp_path)
    assert vm.get("dirty_bytes") == 300 * page_size
    assert vm.get("writeback_bytes") == 100 * page_size
    assert vm.get("write_cache_bytes") == 400 * page_size
    assert vm.get("dirty_limit_bytes") == 1000 * page_size
    assert vm.get("dirty_limit_pct") == 30.0
    assert vm.get("write_cache_util_pct") == 40.0
    assert vm.get("dirty_background_limit_bytes") == 200 * page_size
    # (300 + 100) / 200 = 200% — exceeds 100% during bursts
    assert vm.get("dirty_background_pct") == 200.0
    assert vm.get("dirty_limit_ram_pct") == 20.0
    assert vm.get("write_cancel_pct") == 65.0
    assert vm.get("dirty_mode") == "ratio"
    assert vm.get("dirty_ratio") == 20
    assert vm.get("dirty_background_ratio") == 10
    assert vm.get("dirty_expire_centisecs") == 3000
    assert vm.get("xfs_syncd_centisecs") == 6000

    # Clamp write_cache_util_pct to 100.0 when Dirty + Writeback exceeds dirty_limit_bytes.
    burst_mem = {
        "MemTotal": 5000 * page_size,
        "Dirty": 900 * page_size,
        "Writeback": 400 * page_size,
    }
    burst_vm = vm_diagnostics(burst_mem, cur, prev, proc_root=tmp_path)
    assert burst_vm.get("write_cache_bytes") == 1300 * page_size
    assert burst_vm.get("write_cache_util_pct") == 100.0
    assert burst_vm.get("dirty_background_pct") == 650.0


def test_vm_diagnostics_bytes_mode_missing_xfs_and_write_cancel_edge_cases(tmp_path: Path) -> None:
    page_size = os.sysconf("SC_PAGE_SIZE")
    _write_sysctl(tmp_path, "sys/vm/dirty_ratio", "0")
    _write_sysctl(tmp_path, "sys/vm/dirty_background_ratio", "0")
    _write_sysctl(tmp_path, "sys/vm/dirty_expire_centisecs", "1500")
    # Intentionally omit sys/fs/xfs/xfssyncd_centisecs (non-XFS host).

    mem = {"MemTotal": 4000 * page_size, "Dirty": 100 * page_size, "Writeback": 50 * page_size}
    cur_first = _counters_with_vmstat(
        10.0,
        {
            "nr_dirty_threshold": 500,
            "nr_dirty_background_threshold": 250,
            "nr_dirtied": 500,
            "nr_written": 200,
        },
    )
    # First tick: prev has no vmstat counters -> write_cancel_pct omitted.
    vm_first = vm_diagnostics(mem, cur_first, _counters_with_vmstat(5.0, {}), proc_root=tmp_path)
    assert vm_first.get("dirty_mode") == "bytes"
    assert vm_first.get("dirty_ratio") == 0
    assert vm_first.get("dirty_background_ratio") == 0
    assert vm_first.get("dirty_expire_centisecs") == 1500
    assert "xfs_syncd_centisecs" not in vm_first
    assert "write_cancel_pct" not in vm_first

    # Zero d_nr_dirtied -> write_cancel_pct omitted.
    cur_idle = _counters_with_vmstat(
        15.0,
        {
            "nr_dirty_threshold": 500,
            "nr_dirty_background_threshold": 250,
            "nr_dirtied": 500,
            "nr_written": 250,
        },
    )
    assert "write_cancel_pct" not in vm_diagnostics(mem, cur_idle, cur_first, proc_root=tmp_path)

    # Flushing backlog (d_nr_written > d_nr_dirtied) -> write_cancel_pct clamped to 0.0.
    cur_flush = _counters_with_vmstat(
        20.0,
        {
            "nr_dirty_threshold": 500,
            "nr_dirty_background_threshold": 250,
            "nr_dirtied": 700,  # +200
            "nr_written": 650,  # +400
        },
    )
    vm_flush = vm_diagnostics(mem, cur_flush, cur_idle, proc_root=tmp_path)
    assert vm_flush.get("write_cancel_pct") == 0.0

    # Complete write cancellation (d_nr_written == 0) -> 100.0%.
    cur_cancel = _counters_with_vmstat(
        25.0,
        {
            "nr_dirty_threshold": 500,
            "nr_dirty_background_threshold": 250,
            "nr_dirtied": 1000,  # +300
            "nr_written": 650,  # +0
        },
    )
    vm_cancel = vm_diagnostics(mem, cur_cancel, cur_flush, proc_root=tmp_path)
    assert vm_cancel.get("write_cancel_pct") == 100.0


def test_proc_sample_emits_valid_write_cache_vm_diagnostics(tmp_path: Path) -> None:
    proc_dir = tmp_path / "proc"
    proc_dir.mkdir()
    (proc_dir / "stat").write_text(
        """cpu  100 0 50 800 50 0 0 0 0 0
cpu0 100 0 50 800 50 0 0 0 0 0
procs_running 2
procs_blocked 0
""",
        encoding="ascii",
    )
    (proc_dir / "net").mkdir()
    (proc_dir / "net" / "dev").write_text(
        "Inter-|\n face |\n eth0: 0 0 0 0 0 0 0 0 0\n", encoding="ascii"
    )
    (proc_dir / "diskstats").write_text("", encoding="ascii")
    (proc_dir / "loadavg").write_text("1.50 1.20 1.00 1/100 123\n", encoding="ascii")
    (proc_dir / "uptime").write_text("3600.0 7200.0\n", encoding="ascii")
    (proc_dir / "meminfo").write_text(
        """MemTotal:       134217728 kB
MemAvailable:   100000000 kB
SwapTotal:              0 kB
SwapFree:               0 kB
Dirty:            2097152 kB
Writeback:         524288 kB
""",
        encoding="ascii",
    )
    (proc_dir / "vmstat").write_text(
        """nr_dirty_threshold 5000000
nr_dirty_background_threshold 2500000
nr_dirtied 100000
nr_written 60000
""",
        encoding="ascii",
    )
    _write_sysctl(proc_dir, "sys/vm/dirty_ratio", "20")
    _write_sysctl(proc_dir, "sys/vm/dirty_background_ratio", "10")
    _write_sysctl(proc_dir, "sys/vm/dirty_expire_centisecs", "3000")

    proc = Proc(root=proc_dir, sys_net=tmp_path / "no-sys-net")
    prev, _ = proc.counters()
    (proc_dir / "stat").write_text(
        """cpu  120 0 60 870 50 0 0 0 0 0
cpu0 120 0 60 870 50 0 0 0 0 0
procs_running 2
procs_blocked 0
""",
        encoding="ascii",
    )
    (proc_dir / "vmstat").write_text(
        """nr_dirty_threshold 5000000
nr_dirty_background_threshold 2500000
nr_dirtied 101000
nr_written 60400
""",
        encoding="ascii",
    )
    payload, _ = proc.sample(prev)
    validated = IngestSample.model_validate(payload)
    assert validated.diagnostics is not None
    assert validated.diagnostics.vm is not None
    vm = validated.diagnostics.vm
    assert vm.dirty_mode is models.DirtyMode.RATIO
    assert vm.dirty_ratio == 20
    assert vm.dirty_background_ratio == 10
    assert vm.dirty_expire_centisecs == 3000
    assert vm.xfs_syncd_centisecs is None
    assert vm.write_cancel_pct == 60.0
    assert vm.write_cache_bytes == (2097152 + 524288) * 1024
    assert vm.write_cache_util_pct is not None
    assert vm.dirty_limit_ram_pct is not None
    schema_path = Path(__file__).resolve().parent.parent / "schemas" / "ingest-sample.v1.json"
    schema = cast("dict[str, object]", json.loads(schema_path.read_text(encoding="utf-8")))
    jsonschema.validate(instance=payload, schema=schema)
