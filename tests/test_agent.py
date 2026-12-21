from __future__ import annotations

import dataclasses
import json
import os
import shutil
import stat
import subprocess
import time
import types
import typing
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Literal, cast, get_args, get_origin

import jsonschema
import pytest

import forge_metrics_agent as agent_mod
from forge_dash import dispatcher_telemetry, fleet_policy, models
from forge_dash.models import (
    AttestationOutputLine,
    AttestationRequest,
    DiskHardware,
    FilesystemHardware,
    IngestSample,
    IoStallDiagnostics,
    RunnerLane,
)
from forge_metrics_agent import (
    EXTRA_FORBIDDEN_COOLDOWN_S,
    GATE_SNAPSHOT,
    MAX_TELEMETRY_JSON_BYTES,
    OPTIONAL_INGEST_FIELDS,
    AdminJobsSnapshot,
    AdminRun,
    AdminUnit,
    AttestationScanner,
    AttestationStage,
    BlockDevice,
    BtrfsLayerFilesystem,
    BtrfsLayerSource,
    BtrfsLayersTelemetry,
    BtrfsLayerSummary,
    BtrfsLayerUsage,
    CgroupCpuMonitor,
    Counters,
    CpuInfo,
    DeployMarker,
    DeployModePhase,
    DeployModeTelemetry,
    DirtyMode,
    DiskJanitorGatesSquota,
    DiskJanitorMount,
    DiskJanitorState,
    DiskJanitorTelemetry,
    DiskKind,
    DiskSample,
    DrainIntent,
    Filesystem,
    FilesystemType,
    FleetObservation,
    Hardware,
    HostIngestPayload,
    HostPowerTelemetry,
    IngestFieldFilter,
    IngestResponse,
    Lane,
    MaterializeState,
    NetworkFetchMonitor,
    NetworkResourceSource,
    OutputStream,
    PowerProfile,
    Proc,
    ProjectQuotaFsType,
    RedeployMode,
    RequestKind,
    SeedMode,
    StaticLaneStatusKind,
    Task,
    attach_host_telemetry,
    count_cpus,
    current_runner_jobs,
    describe_failure,
    is_attestation_server,
    is_physical,
    is_remote_gate_worker,
    journalctl_tail,
    parse_actions_cache_line,
    parse_apt_cache_line,
    parse_cgroup_usage_usec,
    parse_cpu,
    parse_cpu_cores,
    parse_disk,
    parse_extra_forbidden_fields,
    parse_gate_journal,
    parse_meminfo,
    parse_net,
    parse_rejected_optional_fields,
    parse_task,
    parse_url_cache_line,
    rate,
    read_btrfs_layers,
    read_cpu_temp_max_c,
    read_deploy_mode,
    read_disk_janitor,
    read_host_id,
    read_io_stalls,
    read_net_fetch_snapshot,
    read_runner_jobs,
    remote_gates_snapshot_path,
    resolve_cgroup_root,
    sanitize_net_resource,
    scrub_output_text,
    send_sample,
    short_command,
    snapshot_io_stalls,
    snapshot_remote_gates,
    summarize_cpu_cores,
    systemctl,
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
    assert sample["diagnostics"] == {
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
        "stack",
        5,
        2,
        2,
    )
    assert (stalls.categories.fsync, stalls.categories.btrfs_meta_rsv) == (1, 1)
    assert {offender.comm for offender in stalls.top_offenders} == {"soldr-daemon", "rustc"}
    fallback = IoStallDiagnostics.model_validate(read_io_stalls(tmp_path, 3, tmp_path / "absent"))
    assert fallback.source == "wchan"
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
    assert stalls.source == "ebpf"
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
            agent_mod.stall_diagnostics(tmp_path, 2)["io_stalls"]
        )
        assert fallback.source == "wchan"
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


def _task(  # noqa: PLR0913, PLR0917
    root: Path,
    pid: int,
    ppid: int,
    comm: str,
    ticks: int,
    argv: list[str],
    start: int = 1000,
) -> None:
    d = root / str(pid)
    d.mkdir(exist_ok=True)
    fields = ["S", str(ppid), *["0"] * 9, str(ticks), "0", *["0"] * 6, str(start), "0", "0"]
    _ = (d / "stat").write_text(f"{pid} ({comm}) {' '.join(fields)}\n")
    _ = (d / "cmdline").write_bytes(b"\0".join(a.encode() for a in argv) + b"\0")


def test_parse_task_handles_spaces_in_comm() -> None:
    task = parse_task(7, "7 (a (b) c) S 3 0 0 0 0 0 0 0 0 0 11 4 0 0 0 0 0 0 99 0 0\n")
    assert task == Task(7, 3, "a (b) c", 15, 99)
    assert parse_task(7, "garbage") is None


def test_attestation_scanner_finds_requests_and_daemon_compiles(tmp_path: Path) -> None:
    worker = "/home/u/forge-ci-paired-worker-1/worker-attestation-abc-bin/soldr"
    scanner = AttestationScanner(tmp_path)
    assert scanner.scan(100, 20.0, 1.0) is None  # no server: nothing to report

    def write(clippy_ticks: int, rustc_ticks: int) -> None:
        _task(tmp_path, 10, 1, "soldr", 0, [worker, "remote", "serve", "--listen", "x"])
        _task(tmp_path, 11, 10, "soldr", clippy_ticks, [worker, "cargo", "clippy", "-p", "clud"])
        _task(tmp_path, 12, 10, "soldr-broker", 0, [])  # zombie broker: ignored
        _task(tmp_path, 20, 1, "soldr-daemon", 0, ["/x/soldr-daemon"])
        _task(
            tmp_path, 21, 20, "rustc", rustc_ticks, ["rustc", "/home/u/forge-ci-paired-worker-1/s"]
        )
        _task(tmp_path, 22, 20, "rustc", 500, ["rustc", "/home/other/src"])  # not attestation
        _task(tmp_path, 30, 1, "soldr", 0, ["/home/u/pilot/soldr", "remote", "serve"])

    write(0, 0)
    first = scanner.scan(100, 20.0, 1.0)
    assert first is not None
    assert first["running"] == 1
    assert first["cpu_pct"] == 0.0  # first sighting has no baseline
    write(30, 20)
    snap = scanner.scan(100, 20.0, 2.0)
    assert snap == {
        "running": 1,
        "cpu_pct": 50.0,
        "requests": [
            {
                "command": "soldr cargo clippy -p clud",
                "crate": "clud",
                "elapsed_s": 10.0,
                "cpu_pct": 50.0,
            }
        ],
        "observed_at": 2.0,
    }
    assert short_command(["/a/b", "x" * 300]).endswith("…")


def test_attestation_scanner_counts_new_short_lived_compilers_and_daemon_own_ticks(
    tmp_path: Path,
) -> None:
    proc_root = tmp_path / "proc"
    proc_root.mkdir()
    snap_dir = tmp_path / "snap"
    snap_dir.mkdir()
    worker = "/home/u/forge-ci-paired-worker-1/worker-attestation-abc-bin/soldr"
    now = 1_796_200_000.0
    session_a = "a" * 32

    _task(proc_root, 10, 1, "soldr", 0, [worker, "remote", "serve", "--forge-key-file", "/k"])
    _task(proc_root, 20, 1, "soldr-daemon", 10, ["/x/soldr-daemon"])
    # Existing paired compile child
    _task(
        proc_root,
        21,
        20,
        "rustc",
        5,
        ["rustc", "--crate-name", "soldr_cli", "/home/u/forge-ci-paired-worker-1/src/lib.rs"],
    )
    # Unrelated compile under shared daemon: must be excluded
    _task(proc_root, 22, 20, "rustc", 500, ["rustc", "/home/other/src/main.rs"])

    snapshot = {
        "version": 1,
        "worker": "dell-fsx3mn2",
        "observed_unix_ms": int(now * 1000),
        "active": [
            {
                "session": session_a,
                "action": "lint",
                "crate_name": "soldr-cli",
                "started_unix_ms": int((now - 15) * 1000),
            }
        ],
    }
    (snap_dir / "paired-worker.json").write_text(json.dumps(snapshot), encoding="utf-8")

    scanner = AttestationScanner(proc_root, hz=100, snapshot_dir=snap_dir)
    first = scanner.scan(100, 20.0, now)
    assert first is not None
    assert first["cpu_pct"] == 0.0

    # Second scan at uptime 25.0s:
    # - soldr-daemon itself accumulates +10 ticks (10 -> 20)
    # - existing rustc accumulates +15 ticks (5 -> 20)
    # - a brand-new short-lived dylint-driver-real spawned at uptime 22.0s (start=2200 >= 1950)
    #   with 35 ticks must contribute all 35 ticks instead of 0
    # - a pre-existing process seen for the first time (start=500 < 1950) must still contribute 0
    _task(proc_root, 20, 1, "soldr-daemon", 20, ["/x/soldr-daemon"])
    _task(
        proc_root,
        21,
        20,
        "rustc",
        20,
        ["rustc", "--crate-name", "soldr_cli", "/home/u/forge-ci-paired-worker-1/src/lib.rs"],
    )
    _task(
        proc_root,
        23,
        20,
        "dylint-driver-real",
        35,
        ["dylint-driver-real", "/home/u/forge-ci-paired-worker-1/src/lib.rs"],
        start=2200,
    )
    _task(
        proc_root,
        24,
        20,
        "rustc",
        99,
        ["rustc", "/home/u/forge-ci-paired-worker-1/old.rs"],
        start=500,
    )

    second = scanner.scan(100, 25.0, now + 5.0)
    assert second is not None
    # 10 (soldr-daemon) + 15 (rustc) + 35 (new dylint-driver-real) = 60 ticks / 100 span = 60.0%
    assert second["cpu_pct"] == 60.0
    reqs = cast("list[dict[str, object]]", second["requests"])
    assert len(reqs) == 1
    assert reqs[0]["cpu_pct"] == 60.0


def test_attestation_scanner_attributes_broker_and_daemon_cpu_to_active_paired_requests(
    tmp_path: Path,
) -> None:
    proc_root = tmp_path / "proc"
    proc_root.mkdir()
    snap_dir = tmp_path / "snap"
    snap_dir.mkdir()
    worker = "/home/u/forge-ci-paired-worker-1/worker-attestation-abc-bin/soldr"
    now = 1_796_200_100.0
    session_a = "1" * 32
    session_b = "2" * 32

    # Broker -> soldr-daemon -> rustc/dylint subtree under paired server (no direct requests)
    _task(proc_root, 10, 1, "soldr", 0, [worker, "remote", "serve", "--forge-key-file", "/k"])
    _task(proc_root, 12, 10, "soldr-broker", 0, [worker, "broker"])
    _task(proc_root, 13, 12, "soldr-daemon", 0, ["/usr/bin/soldr-daemon"])
    _task(
        proc_root,
        14,
        13,
        "rustc",
        0,
        ["rustc", "--crate-name", "soldr_cli", "src/main.rs"],
    )

    snapshot = {
        "version": 1,
        "worker": "dell-fsx3mn2",
        "observed_unix_ms": int(now * 1000),
        "active": [
            {
                "session": session_a,
                "action": "lint",
                "crate_name": "soldr-cli",
                "started_unix_ms": int((now - 30) * 1000),
            },
            {
                "session": session_b,
                "action": "lint",
                "crate_name": "bosn",
                "started_unix_ms": int((now - 10) * 1000),
            },
        ],
    }
    (snap_dir / "paired-worker.json").write_text(json.dumps(snapshot), encoding="utf-8")

    scanner = AttestationScanner(proc_root, hz=100, snapshot_dir=snap_dir)
    first = scanner.scan(100, 100.0, now)
    assert first is not None
    assert first["running"] == 2
    assert first["cpu_pct"] == 0.0

    # Second scan:
    # - soldr-broker: +4 ticks (unmatched -> split 2 + 2)
    # - soldr-daemon: +6 ticks (unmatched -> split 3 + 3)
    # - rustc --crate-name soldr_cli: +30 ticks (matched to session_a)
    # - new short-lived dylint-driver-real for session_b: +20 ticks (matched by session)
    _task(proc_root, 12, 10, "soldr-broker", 4, [worker, "broker"])
    _task(proc_root, 13, 12, "soldr-daemon", 6, ["/usr/bin/soldr-daemon"])
    _task(
        proc_root,
        14,
        13,
        "rustc",
        30,
        ["rustc", "--crate-name", "soldr_cli", "src/main.rs"],
    )
    _task(
        proc_root,
        15,
        13,
        "dylint-driver-real",
        20,
        ["dylint-driver-real", f"--out-dir=/tmp/{session_b}/deps"],
        start=10200,
    )

    second = scanner.scan(100, 105.0, now + 5.0)
    assert second is not None
    assert second["running"] == 2
    # Total ticks: 4 + 6 + 30 + 20 = 60 -> 60.0%
    assert second["cpu_pct"] == 60.0
    reqs = cast("list[dict[str, object]]", second["requests"])
    by_session = {cast("str", r["session"]): r for r in reqs}
    # session_a: 30 (crate match) + 5 (half of 10 unmatched) = 35.0%
    assert by_session[session_a]["cpu_pct"] == 35.0
    # session_b: 20 (session match) + 5 (half of 10 unmatched) = 25.0%
    assert by_session[session_b]["cpu_pct"] == 25.0


def test_ingest_model_accepts_attestation() -> None:
    base = {
        "cpu_pct": 1.0,
        "cpu_count": 2,
        "load1": 0.0,
        "load5": 0.0,
        "load15": 0.0,
        "mem_total_bytes": 1,
        "mem_used_bytes": 0,
        "swap_total_bytes": 0,
        "swap_used_bytes": 0,
        "net_rx_bps": 0.0,
        "net_tx_bps": 0.0,
        "disk_read_bps": 0.0,
        "disk_write_bps": 0.0,
        "uptime_s": 1.0,
    }
    request = {"command": "soldr test -p clud", "crate": "clud", "elapsed_s": 3.0, "cpu_pct": 9.0}
    attestation = {
        "running": 1,
        "cpu_pct": 50.0,
        "observed_at": 2.0,
        "requests": [request],
    }
    sample = IngestSample.model_validate({**base, "attestation": attestation})
    assert sample.attestation is not None
    assert sample.attestation.requests[0].crate == "clud"
    assert sample.attestation.slots is None
    with_slots = IngestSample.model_validate({**base, "attestation": {**attestation, "slots": 29}})
    assert with_slots.attestation is not None
    assert with_slots.attestation.slots == 29
    with pytest.raises(ValueError, match="slots"):
        _ = IngestSample.model_validate({**base, "attestation": {**attestation, "slots": 0}})
    with pytest.raises(ValueError, match="crate"):
        _ = IngestSample.model_validate(
            {
                **base,
                "attestation": {
                    **attestation,
                    "requests": [{**request, "crate": "a b"}],
                },
            }
        )


def test_host_identity_comes_from_the_host_hostname(tmp_path: Path) -> None:
    hostname = tmp_path / "hostname"
    hostname.write_text("dell-fsx3mn2\n")
    assert read_host_id(hostname) == "dell-fsx3mn2"
    assert read_host_id(tmp_path / "missing") is None
    (tmp_path / "blank").write_text("\n")
    assert read_host_id(tmp_path / "blank") is None


def test_ingest_failures_have_fixed_messages() -> None:
    assert "401" in describe_failure(401)
    assert "claimed host" in describe_failure(403)
    assert describe_failure(500) == "ingest failed: HTTP 500"
    assert describe_failure(0) == "ingest failed: connection error"


def test_is_attestation_server_matches_real_paired_workers_and_rejects_local_pilot() -> None:
    assert is_attestation_server(
        [
            "/home/niteris/forge-ci-paired-worker-205f947/worker-metadata-2f9104f-bin/soldr",
            "remote",
            "serve",
            "--forge-key-file",
            "/etc/forge-grant.key",
        ]
    )
    assert is_attestation_server(
        ["/var/lib/soldr-dist/bin/soldr", "remote", "serve", "--forge-key-file", "/etc/key"]
    )
    assert not is_attestation_server(["/home/u/pilot/soldr", "remote", "serve"])
    assert is_remote_gate_worker(
        [
            "/nix/store/x/bin/python3.13",
            "/var/lib/soldr-dist/state/gates/--github-com-forge-ci-soldr-abc/deadbeef/worker.py",
            "/var/lib/soldr-dist/state/gates/--github-com-forge-ci-soldr-abc/deadbeef/job.json",
        ]
    )


def test_scrub_output_text_redacts_secrets_and_strips_ansi() -> None:
    parts = [
        "\x1b[31merror:\x1b[0m Authorization: Bearer secret-value-123",
        "SOLDR_ATTESTATION_WRITE_TOKEN=mysecret999",
        "ghp_abcdef1234567890",
    ]
    cleaned = scrub_output_text(" ".join(parts))
    assert "error:" in cleaned
    assert "secret-value-123" not in cleaned
    assert "mysecret999" not in cleaned
    assert "ghp_abcdef1234567890" not in cleaned
    assert "SOLDR_ATTESTATION_WRITE_TOKEN=[REDACTED]" in cleaned


def test_attestation_scanner_merges_live_snapshot_over_sixteen_requests(tmp_path: Path) -> None:
    proc_root = tmp_path / "proc"
    proc_root.mkdir()
    snap_dir = tmp_path / "snap"
    snap_dir.mkdir()
    worker = "/home/niteris/forge-ci-paired-worker-205f947/worker-metadata-2f9104f-bin/soldr"
    _task(proc_root, 10, 1, "soldr", 0, [worker, "remote", "serve", "--forge-key-file", "/k"])
    now = 1_796_100_000.0
    active = [
        {
            "session": f"{idx:032x}",
            "action": "cargo-clippy",
            "crate_name": f"crate-{idx}",
            "target": "x86_64-unknown-linux-gnu",
            "repo": "forge-ci/soldr",
            "branch": "main",
            "commit": "abcdef0123456789abcdef0123456789abcdef01",
            "slot": idx % 4,
            "stage": "command",
            "started_unix_ms": int((now - 10 - idx) * 1000),
            "stage_started_unix_ms": int((now - 5) * 1000),
            "lock_ms": 2,
            "preparation_ms": 14,
            "output_lines_total": 2,
            "output_truncated": False,
            "output_tail": [
                {"t_ms": 100, "stream": "stdout", "text": "Checking crate"},
                {"t_ms": 200, "stream": "stderr", "text": "Bearer topsecretvalue12345"},
            ],
        }
        for idx in range(20)
    ]
    paired_snapshot = {
        "version": 1,
        "worker": "dell-fsx3mn2",
        "worker_version": "0.9.64",
        "observed_unix_ms": int(now * 1000),
        "pipeline": {
            "stats_configured": True,
            "stats_origin": "https://signal.forge-ci.com",
            "outbox_pending": 1,
            "last_delivery_ok_unix_ms": int((now - 3) * 1000),
            "last_delivery_error": None,
        },
        "active": active,
        "recent": [
            {
                "session": "f" * 32,
                "action": "build",
                "crate_name": "soldr-cli",
                "target": "x86_64-unknown-linux-gnu",
                "repo": "forge-ci/soldr",
                "branch": "feat/attestation-ui",
                "commit": "0123456789abcdef0123456789abcdef01234567",
                "slot": 2,
                "exit_code": 0,
                "started_unix_ms": int((now - 60) * 1000),
                "finished_unix_ms": int((now - 40) * 1000),
                "timing": {
                    "lock_ms": 1,
                    "preparation_ms": 20,
                    "command_ms": 19500,
                    "postprocessing_ms": 400,
                    "worker_ms": 19921,
                    "publication_ms": 79,
                },
                "output_lines_total": 1,
                "output_truncated": False,
                "output_tail": [{"t_ms": 19000, "stream": "stdout", "text": "Finished dev"}],
            }
        ],
    }
    (snap_dir / "paired-worker.json").write_text(json.dumps(paired_snapshot), encoding="utf-8")
    scanner = AttestationScanner(proc_root, snapshot_dir=snap_dir)
    result = scanner.scan(100, 1000.0, now)
    assert result is not None
    assert result["running"] == 20
    raw_requests = result["requests"]
    assert isinstance(raw_requests, list)
    requests = cast("list[dict[str, object]]", raw_requests)
    assert len(requests) == 20
    first = requests[0]
    assert first["stage"] == "command"
    raw_tail = first["output_tail"]
    assert isinstance(raw_tail, list)
    tail = cast("list[dict[str, object]]", raw_tail)
    assert all("topsecretvalue12345" not in str(line.get("text", "")) for line in tail)
    base = {
        "cpu_pct": 12.0,
        "cpu_count": 32,
        "load1": 2.0,
        "load5": 1.5,
        "load15": 1.0,
        "mem_total_bytes": 1000,
        "mem_used_bytes": 500,
        "swap_total_bytes": 0,
        "swap_used_bytes": 0,
        "net_rx_bps": 0.0,
        "net_tx_bps": 0.0,
        "disk_read_bps": 0.0,
        "disk_write_bps": 0.0,
        "uptime_s": 1000.0,
    }
    validated = IngestSample.model_validate({**base, "attestation": result})
    assert validated.attestation is not None
    assert validated.attestation.running == 20
    assert len(validated.attestation.requests) == 20
    assert validated.attestation.requests[0].repo == "forge-ci/soldr"
    assert validated.attestation.requests[0].branch == "main"
    assert validated.attestation.requests[0].commit == "abcdef0123456789abcdef0123456789abcdef01"
    assert validated.attestation.requests[0].slot == 3
    assert validated.attestation.pipeline is not None
    assert validated.attestation.pipeline.worker_version == "0.9.64"
    assert validated.attestation.pipeline.outbox_pending == 1
    assert len(validated.attestation.recent) == 1
    assert validated.attestation.recent[0].repo == "forge-ci/soldr"
    assert validated.attestation.recent[0].branch == "feat/attestation-ui"
    assert validated.attestation.recent[0].slot == 2
    assert validated.attestation.recent[0].output_tail[0].text == "Finished dev"


def test_parse_gate_journal_tracks_stage_and_streams() -> None:
    stage, tail = parse_gate_journal(
        [
            "[setup] gate soldr ok",
            "[dylint] probing driver",
            "[rust] Compiling soldr-cli",
            "error[E0425]: cannot find value",
        ]
    )
    assert stage == "gate"
    assert len(tail) == 4
    assert tail[-1]["stream"] == "stderr"


def test_network_fetch_parsers_and_sanitizer() -> None:
    assert sanitize_net_resource(
        "https://user:secret@github.com/forge-ci/soldr?token=abc#frag"
    ) == ("github.com/forge-ci/soldr")
    assert sanitize_net_resource("   ") is None
    assert parse_url_cache_line('1700000001.123 172.17.0.2 pypi MISS 50000 "48000"') == (
        "pypi.org",
        48000,
        0,
    )
    assert parse_url_cache_line('1700000001.200 172.17.0.2 npm HIT 90000 "-"') == (
        "registry.npmjs.org",
        0,
        90000,
    )
    assert parse_url_cache_line('1700000001.300 172.17.0.2 crates - 120000 "120000"') == (
        "crates.io",
        120000,
        0,
    )
    assert parse_url_cache_line('1700000001.400 172.17.0.2 - - 250000 "250000"') == (
        "github.com/releases",
        250000,
        0,
    )
    assert parse_apt_cache_line(
        '1700000001.500 172.17.0.2 archive.ubuntu.com MISS 200 400000 "400000"'
    ) == ("archive.ubuntu.com", 400000, 0)
    assert parse_apt_cache_line(
        '1700000001.600 172.17.0.2 security.ubuntu.com HIT 200 80000 "-"'
    ) == ("security.ubuntu.com", 0, 80000)
    assert parse_actions_cache_line("1700000001.700 archive GET 200 1000000") == (
        "actions-cache",
        1000000,
        0,
    )
    assert parse_actions_cache_line("1700000001.800 github_lookup POST 502 500") is None


def test_network_fetch_monitor_tails_logs_rotation_and_snapshot(tmp_path: Path) -> None:
    log_dir = tmp_path / "nginx"
    log_dir.mkdir()
    url_log = log_dir / "forge-url-cache.log"
    apt_log = log_dir / "forge-apt-cache.log"
    snapshot = tmp_path / "net-fetch.json"

    # Pre-existing lines before startup are skipped when start_at_end=True.
    url_log.write_text('1700000000.000 172.17.0.2 pypi MISS 999999 "999999"\n', encoding="utf-8")
    monitor = NetworkFetchMonitor(log_dir, snapshot, start_at_end=True)
    assert monitor.sample(5.0, 1700000005.0) == []

    # Append new downloads across url-cache and apt-cache.
    with url_log.open("a", encoding="utf-8") as handle:
        handle.write('1700000006.100 172.17.0.2 crates - 500000 "500000"\n')
        handle.write('1700000007.200 172.17.0.2 pypi HIT 300000 "-"\n')
    apt_log.write_text(
        '1700000008.000 172.17.0.2 archive.ubuntu.com MISS 200 250000 "250000"\n',
        encoding="utf-8",
    )
    snapshot.write_text(
        json.dumps(
            {
                "observed_at": 1700000009.0,
                "resources": [
                    {
                        "resource": "https://github.com/forge-ci/soldr?token=secret",
                        "rx_bps": 200000.0,
                        "requests": 2,
                        "source": "proxy",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    items = monitor.sample(5.0, 1700000010.0)
    assert items == [
        {
            "resource": "github.com/forge-ci/soldr",
            "rx_bps": 200000.0,
            "cached_bps": 0.0,
            "source": "proxy",
            "requests": 2,
        },
        {
            "resource": "crates.io",
            "rx_bps": 100000.0,
            "cached_bps": 0.0,
            "source": "url-cache",
            "requests": 1,
        },
        {
            "resource": "archive.ubuntu.com",
            "rx_bps": 50000.0,
            "cached_bps": 0.0,
            "source": "apt-cache",
            "requests": 1,
        },
        {
            "resource": "pypi.org",
            "rx_bps": 0.0,
            "cached_bps": 60000.0,
            "source": "url-cache",
            "requests": 1,
        },
    ]

    # Log truncation / rotation resets offset cleanly; stale snapshot is ignored.
    url_log.write_text('1700000050.000 172.17.0.2 npm MISS 100000 "100000"\n', encoding="utf-8")
    after_rotate = monitor.sample(5.0, 1700000060.0)
    assert after_rotate == [
        {
            "resource": "registry.npmjs.org",
            "rx_bps": 20000.0,
            "cached_bps": 0.0,
            "source": "url-cache",
            "requests": 1,
        }
    ]
    assert read_net_fetch_snapshot(snapshot, 1700000060.0) is None
    assert (
        NetworkFetchMonitor(tmp_path / "missing", tmp_path / "missing.json").sample(5.0, 100.0)
        is None
    )


def test_read_btrfs_layers_bounds_and_fails_open(tmp_path: Path) -> None:
    path = tmp_path / "btrfs-layer-accounting.json"
    now = 1_796_232_000.0  # 2026-12-02T17:20:00Z
    assert read_btrfs_layers(path, now) is None

    report = {
        "schema": 1,
        "type": "btrfs_layer_accounting",
        "timestamp": "2026-12-02T17:10:00Z",
        "filesystem": {
            "path": "/var/lib/forge-build",
            "total_bytes": 1_000_000_000_000,
            "used_bytes": 400_000_000_000,
            "free_bytes": 600_000_000_000,
            "total_gib": 931.32,
        },
        "layers": {
            "delta_uppers": {
                "source": "btrfs",
                "total_bytes": 20_000_000_000,
                "exclusive_bytes": 15_000_000_000,
                "shared_bytes": 5_000_000_000,
                "roots": [{"path": "/var/lib/obs-runner/dyn", "exists": True}],
            },
            "gates": {
                "source": "unavailable",
                "total_bytes": None,
                "exclusive_bytes": None,
                "shared_bytes": None,
            },
            "bad key!": {
                "source": "btrfs",
                "total_bytes": 1,
                "exclusive_bytes": 1,
                "shared_bytes": 0,
            },
        },
        "summary": {
            "total_bytes": 20_000_000_000,
            "exclusive_bytes": 15_000_000_000,
            "shared_bytes": 5_000_000_000,
            "free_bytes": 600_000_000_000,
            "cache_budget_bytes": 800_000_000_000,
            "over_budget": False,
        },
    }
    path.write_text(json.dumps(report), encoding="utf-8")
    parsed = read_btrfs_layers(path, now)
    assert parsed == {
        "observed_at": 1_796_231_400.0,
        "filesystem": {
            "path": "/var/lib/forge-build",
            "total_bytes": 1_000_000_000_000,
            "used_bytes": 400_000_000_000,
            "free_bytes": 600_000_000_000,
        },
        "layers": {
            "delta_uppers": {
                "source": "btrfs",
                "total_bytes": 20_000_000_000,
                "exclusive_bytes": 15_000_000_000,
                "shared_bytes": 5_000_000_000,
            },
            "gates": {
                "source": "unavailable",
                "total_bytes": None,
                "exclusive_bytes": None,
                "shared_bytes": None,
            },
        },
        "summary": {
            "total_bytes": 20_000_000_000,
            "exclusive_bytes": 15_000_000_000,
            "shared_bytes": 5_000_000_000,
            "free_bytes": 600_000_000_000,
            "cache_budget_bytes": 800_000_000_000,
            "over_budget": False,
        },
    }

    # Stale (>2h), future-skewed, malformed, wrong schema, or oversized snapshots fail open.
    assert read_btrfs_layers(path, 1_796_231_400.0 + 7201.0) is None
    assert read_btrfs_layers(path, 1_796_231_400.0 - 120.0) is None
    path.write_text(json.dumps({**report, "schema": 2}), encoding="utf-8")
    assert read_btrfs_layers(path, now) is None
    path.write_text("{not-json", encoding="utf-8")
    assert read_btrfs_layers(path, now) is None
    path.write_bytes(b" " * (MAX_TELEMETRY_JSON_BYTES + 10))
    assert read_btrfs_layers(path, now) is None


def test_read_disk_janitor_scrubs_secrets_and_fails_open(tmp_path: Path) -> None:
    path = tmp_path / "disk-janitor.json"
    now = 1_796_232_000.0
    assert read_disk_janitor(path, now) is None

    report = {
        "schema": 1,
        "timestamp": "2026-12-02T17:15:00Z",
        "host": "dell-jw22zc3",
        "dry_run": False,
        "overall_state": "warn",
        "mounts": [
            {
                "path": "/",
                "tier": "ssd",
                "fs_type": "btrfs",
                "present": True,
                "total_gib": 931.32,
                "used_gib": 710.0,
                "avail_gib": 221.32,
                "used_pct": 76.2,
                "state": "warn",
                "btrfs_unallocated_gib": 120.5,
                "btrfs_unallocated_pct": 12.9,
            },
            {
                "path": "/var/lib/docker-jobs",
                "tier": "tmpfs",
                "fs_type": "tmpfs",
                "present": False,
                "state": "ok",
            },
        ],
        "gates_squota": {
            "path": "/var/lib/soldr-dist/state/gates",
            "present": True,
            "source": "squota",
            "used_gib": 42.5,
            "limit_gib": 96.0,
            "used_pct": 44.3,
            "budget_pct": 60.0,
            "state": "ok",
        },
        "last_reclaim_bytes": {
            "soldr_gates": 2_000_000_000,
            "docker_builder": 500_000_000,
            "bad-key": 100,
        },
        "actions": [{"subsystem": "docker", "action": "delete", "path": "/secret/path"}] * 3,
        "skipped_locked": 2,
        "warnings": ["mount / (ssd) at 76.2% [warn] Bearer supersecret123456"],
        "errors": ["GITHUB_TOKEN=ghp_1234567890abcdef failed"],
    }
    path.write_text(json.dumps(report), encoding="utf-8")
    parsed = read_disk_janitor(path, now)
    assert parsed is not None
    assert parsed["observed_at"] == 1_796_231_700.0
    assert parsed["overall_state"] == "warn"
    assert parsed["actions_count"] == 3
    assert parsed["skipped_locked"] == 2
    assert parsed["last_reclaim_bytes"] == {
        "soldr_gates": 2_000_000_000,
        "docker_builder": 500_000_000,
    }
    assert parsed["total_reclaimed_bytes"] == 2_500_000_000
    assert parsed["warnings"] == ["mount / (ssd) at 76.2% [warn] Bearer [REDACTED]"]
    assert parsed["errors"] == ["GITHUB_TOKEN=[REDACTED] failed"]
    assert "supersecret" not in json.dumps(parsed)
    assert "ghp_" not in json.dumps(parsed)

    assert read_disk_janitor(path, 1_796_231_700.0 + 3601.0) is None
    path.write_text(json.dumps({**report, "overall_state": "panic"}), encoding="utf-8")
    assert read_disk_janitor(path, now) is None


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
    assert validated.deploy_mode.phase == "rolled_back"
    assert validated.deploy_mode.last_error == "health failed API_KEY=[REDACTED]"


def test_parse_extra_forbidden_fields_only_matches_optional_fields() -> None:
    body = json.dumps(
        {
            "detail": [
                {"type": "extra_forbidden", "loc": ["btrfs_layers"], "msg": "Extra inputs"},
                {"type": "extra_forbidden", "loc": ["body", "disk_janitor"], "msg": "Extra inputs"},
                {"type": "extra_forbidden", "loc": ["deploy_mode"], "msg": "Extra inputs"},
                {"type": "extra_forbidden", "loc": ["cpu_pct"], "msg": "Extra inputs"},
                {"type": "missing", "loc": ["btrfs_layers"], "msg": "Field required"},
            ]
        }
    ).encode()
    assert parse_extra_forbidden_fields(body) == {"btrfs_layers", "disk_janitor", "deploy_mode"}
    assert parse_extra_forbidden_fields(b"not-json") == set()


def test_send_sample_degrades_on_422_extra_forbidden_and_reprobes_after_cooldown() -> None:
    seen: list[set[str]] = []
    backend_upgraded = False

    def sender(payload: dict[str, object]) -> tuple[int, bytes]:
        seen.append(set(payload))
        if not backend_upgraded:
            unknown = [k for k in ("btrfs_layers", "disk_janitor", "deploy_mode") if k in payload]
            if unknown:
                detail = [{"type": "extra_forbidden", "loc": [k]} for k in unknown]
                return 422, json.dumps({"detail": detail}).encode()
        return 202, b'{"ok":true}'

    filt = IngestFieldFilter(cooldown_s=EXTRA_FORBIDDEN_COOLDOWN_S)
    sample: dict[str, object] = {
        "cpu_pct": 12.5,
        "btrfs_layers": {"summary": {}},
        "disk_janitor": {"overall_state": "ok"},
        "deploy_mode": {"phase": "idle"},
    }

    # Initial send hits 422 on older backend, strips rejected optional fields, retries -> 202.
    assert send_sample(sender, sample, filt, now_mono=100.0) == 202
    assert len(seen) == 2
    assert {"btrfs_layers", "disk_janitor", "deploy_mode"} <= seen[0]
    assert seen[1] == {"cpu_pct"}
    assert filt.active == frozenset({"btrfs_layers", "disk_janitor", "deploy_mode"})

    # Within cooldown, suppressed fields are omitted cleanly in one request.
    assert send_sample(sender, sample, filt, now_mono=200.0) == 202
    assert len(seen) == 3
    assert seen[2] == {"cpu_pct"}

    # Once backend upgrades and cooldown elapses, fields are automatically re-probed and accepted.
    backend_upgraded = True
    assert send_sample(sender, sample, filt, now_mono=100.0 + EXTRA_FORBIDDEN_COOLDOWN_S) == 202
    assert len(seen) == 4
    assert {"cpu_pct", "btrfs_layers", "disk_janitor", "deploy_mode"} == seen[3]
    assert filt.active == frozenset()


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
    diag = cast("dict[str, object]", sample["diagnostics"])
    assert diag["cpu_max_core_pct"] == 75.0
    assert diag["cpu_busy_cores"] == 2
    assert diag["cpu_temp_max_c"] == 81.5
    assert diag["cpu_ci_jobs_pct"] == 30.0
    assert diag["cpu_attestation_pct"] == 20.0
    assert diag["cpu_system_other_pct"] == 25.0


def test_paired_worker_idle_snapshot_retains_pipeline_and_recent_but_not_stale_active(
    tmp_path: Path,
) -> None:
    proc_root = tmp_path / "proc"
    proc_root.mkdir()
    server_dir = proc_root / "4200"
    server_dir.mkdir()
    _ = (server_dir / "stat").write_text(
        "4200 (soldr) S 1 4200 4200 0 -1 0 0 0 0 0 10 5 0 0 20 0 1 0 100 0 0\n"
    )
    _ = (server_dir / "cmdline").write_bytes(
        b"/home/niteris/forge-ci-paired-worker/soldr\x00remote\x00serve\x00--forge-key-file\x00/k\x00"
    )
    snap_dir = tmp_path / "run-attest"
    snap_dir.mkdir()
    now = 1_800_000_000.0
    four_hours_ago_ms = int((now - 4 * 3600.0) * 1000)
    (snap_dir / "paired-worker.json").write_text(
        json.dumps(
            {
                "version": 1,
                "worker_version": "0.9.64",
                "observed_unix_ms": four_hours_ago_ms,
                "pipeline": {
                    "stats_configured": True,
                    "stats_origin": "https://signal.forge-ci.com",
                    "outbox_pending": 0,
                    "last_delivery_ok_unix_ms": four_hours_ago_ms,
                },
                "active": [
                    {
                        "session": "stale-session-1234",
                        "action": "lint",
                        "started_unix_ms": four_hours_ago_ms,
                    }
                ],
                "recent": [
                    {
                        "session": "done-session-5678",
                        "action": "lint",
                        "exit_code": 0,
                        "started_unix_ms": four_hours_ago_ms - 5000,
                        "finished_unix_ms": four_hours_ago_ms,
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    scanner = AttestationScanner(proc_root, snapshot_dir=snap_dir)
    result = scanner.scan(cpu_span=100, uptime_s=1000.0, now=now)
    assert result is not None
    # Stale active entry (>120s) is NOT resurrected, while pipeline and recent stay visible.
    assert result["running"] == 0
    assert result["requests"] == []
    pipeline = cast("dict[str, object]", result["pipeline"])
    assert pipeline["stats_configured"] is True
    recent = cast("list[dict[str, object]]", result["recent"])
    assert len(recent) == 1
    assert recent[0]["session"] == "done-session-5678"


def _idle_paired_worker(tmp_path: Path, snapshot: dict[str, object]) -> AttestationScanner:
    proc_root = tmp_path / "proc"
    server_dir = proc_root / "4200"
    server_dir.mkdir(parents=True)
    _ = (server_dir / "stat").write_text(
        "4200 (soldr) S 1 4200 4200 0 -1 0 0 0 0 0 10 5 0 0 20 0 1 0 100 0 0\n"
    )
    _ = (server_dir / "cmdline").write_bytes(
        b"/home/niteris/forge-ci-paired-worker/soldr\x00remote\x00serve\x00--forge-key-file\x00/k\x00"
    )
    snap_dir = tmp_path / "run-attest"
    snap_dir.mkdir()
    _ = (snap_dir / "paired-worker.json").write_text(json.dumps(snapshot), encoding="utf-8")
    return AttestationScanner(proc_root, snapshot_dir=snap_dir)


def test_fresh_empty_gates_do_not_mask_live_paired_child_or_revive_stale_slots(
    tmp_path: Path,
) -> None:
    now = 1_800_000_000.0
    stale_ms = int((now - 4 * 3600) * 1000)
    scanner = _idle_paired_worker(
        tmp_path,
        {
            "version": 1,
            "observed_unix_ms": stale_ms,
            "slot_limit": 29,
            "active": [
                {"session": "stale-session-1234", "action": "lint", "started_unix_ms": stale_ms}
            ],
        },
    )
    _ = (tmp_path / "run-attest" / "remote-gates.json").write_text(
        json.dumps({"version": 1, "observed_unix_ms": int(now * 1000), "active": []}),
        encoding="utf-8",
    )
    _task(tmp_path / "proc", 4201, 4200, "soldr", 0, ["soldr", "cargo", "clippy", "-p", "clud"])

    result = scanner.scan(cpu_span=100, uptime_s=1000.0, now=now)
    assert result is not None
    assert result["running"] == 1
    requests = cast("list[dict[str, object]]", result["requests"])
    assert [request["command"] for request in requests] == ["soldr cargo clippy -p clud"]
    assert "slots" not in result


@pytest.mark.parametrize(
    ("age_s", "slot_limit", "expected"),
    [
        (5.0, 29, 29),  # an idle worker's heartbeat keeps the limit visible
        (5.0, None, None),  # a worker too old to publish it, or run with --slots 0
        (5.0, 0, None),
        (5.0, 1025, None),
        (5.0, "29", None),
        (4 * 3600.0, 29, None),  # a stale file may describe an earlier worker
    ],
)
def test_attestation_slots_come_only_from_a_live_worker_snapshot(
    tmp_path: Path, age_s: float, slot_limit: object, expected: int | None
) -> None:
    now = 1_800_000_000.0
    snapshot: dict[str, object] = {
        "version": 1,
        "worker_version": "0.9.66",
        "observed_unix_ms": int((now - age_s) * 1000),
        "pipeline": {"stats_configured": False},
        "active": [],
        "recent": [],
    }
    if slot_limit is not None:
        snapshot["slot_limit"] = slot_limit
    result = _idle_paired_worker(tmp_path, snapshot).scan(cpu_span=100, uptime_s=1000.0, now=now)
    assert result is not None
    assert result["running"] == 0
    assert result.get("slots") == expected
    assert ("slots" in result) is (expected is not None)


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
    diag = cast("dict[str, object]", sample["diagnostics"])
    # Must reflect the 30% burned before slow_scan, not the +8M added during slow_scan!
    assert diag["cpu_ci_jobs_pct"] == 30.0
    assert diag["cpu_system_other_pct"] == 45.0


def _extract_literal_values(annotation: object) -> frozenset[str]:
    """Unwrap Optional/Union/Annotated/Literal/StrEnum annotations into their string values."""
    origin = cast("object", get_origin(annotation))
    args = cast("tuple[object, ...]", get_args(annotation))
    union_origin = cast("object", getattr(typing, "Union", types.UnionType))
    if origin is Literal:
        return frozenset(cast("str", arg) for arg in args)
    if origin is Annotated:
        return _extract_literal_values(args[0])
    if origin in {union_origin, types.UnionType}:
        values: set[str] = set()
        for arg in args:
            if arg is type(None):
                continue
            values.update(_extract_literal_values(arg))
        return frozenset(values)
    if isinstance(annotation, type) and issubclass(annotation, StrEnum):
        return frozenset(member.value for member in annotation)
    msg = f"unsupported literal/enum annotation: {annotation!r}"
    raise TypeError(msg)


def test_agent_wire_enums_optional_fields_and_schema_parity() -> None:
    # (a) OPTIONAL_INGEST_FIELDS matches every optional top-level field of IngestSample,
    # and HostIngestPayload matches every top-level field of IngestSample.
    expected_optional = {
        name for name, field in IngestSample.model_fields.items() if not field.is_required()
    }
    assert expected_optional == OPTIONAL_INGEST_FIELDS
    assert {f.name for f in dataclasses.fields(HostIngestPayload)} == set(IngestSample.model_fields)

    # (b) Every agent StrEnum matches its corresponding Pydantic Literal/Enum in backend.
    enum_pairs: tuple[tuple[type[StrEnum], object], ...] = (
        (SeedMode, RunnerLane.model_fields["seed_mode"].annotation),
        (AttestationStage, models.AttestationStage),
        (OutputStream, AttestationOutputLine.model_fields["stream"].annotation),
        (DiskKind, DiskHardware.model_fields["kind"].annotation),
        (FilesystemType, FilesystemHardware.model_fields["type"].annotation),
        (NetworkResourceSource, models.NetworkResourceSource),
        (BtrfsLayerSource, models.BtrfsLayerSource),
        (DiskJanitorState, models.DiskJanitorState),
        (MaterializeState, dispatcher_telemetry.MaterializeState),
        (ProjectQuotaFsType, dispatcher_telemetry.ProjectQuotaFsType),
        (StaticLaneStatusKind, dispatcher_telemetry.StaticLaneStatusKind),
        (DeployModePhase, fleet_policy.DeployModePhase),
        (RedeployMode, fleet_policy.RedeployMode),
        (RequestKind, AttestationRequest.model_fields["kind"].annotation),
        (DirtyMode, models.DirtyMode),
        (PowerProfile, models.PowerProfile),
    )
    for agent_enum, backend_type in enum_pairs:
        agent_values = frozenset(member.value for member in agent_enum)
        backend_values = _extract_literal_values(backend_type)
        assert agent_values == backend_values, (
            f"parity mismatch for {agent_enum.__name__}: "
            f"agent={sorted(agent_values)} backend={sorted(backend_values)}"
        )

    # (c) schemas/ingest-sample.v1.json is up-to-date with IngestSample.model_json_schema().
    schema_path = Path(__file__).resolve().parent.parent / "schemas" / "ingest-sample.v1.json"
    expected_text = json.dumps(IngestSample.model_json_schema(), indent=2, sort_keys=True) + "\n"
    assert schema_path.read_text(encoding="utf-8") == expected_text


def test_parse_rejected_optional_fields_and_send_sample_multi_retry(
    capsys: pytest.CaptureFixture[str],
) -> None:
    # (d) parse_rejected_optional_fields handles literal_error, nested diagnostics.*
    # extra_forbidden, nested validation errors, and ignores required core fields.
    body = json.dumps(
        {
            "detail": [
                {
                    "type": "extra_forbidden",
                    "loc": ["diagnostics", "cpu_temp_max_c"],
                    "msg": "Extra inputs",
                },
                {
                    "type": "literal_error",
                    "loc": ["body", "deploy_mode", "phase"],
                    "msg": "Input should be ...",
                },
                {
                    "type": "literal_error",
                    "loc": ["diagnostics", "net_resources", 0, "source"],
                    "msg": "Input should be ...",
                },
                {
                    "type": "string_pattern_mismatch",
                    "loc": ["admin_jobs", "units", 0, "name"],
                    "msg": "String should match pattern",
                },
                {
                    "type": "less_than_equal",
                    "loc": ["cpu_pct"],
                    "msg": "Input should be <= 100",
                },
            ]
        }
    ).encode()
    assert parse_rejected_optional_fields(body) == {
        "diagnostics.cpu_temp_max_c",
        "diagnostics.net_resources",
        "deploy_mode",
        "admin_jobs",
    }

    # Sequential 422s across 2 retries:
    # Attempt 1: diagnostics.cpu_temp_max_c extra_forbidden -> stripped while keeping other diag.
    # Attempt 2 (retry 1): deploy_mode.phase literal_error -> deploy_mode stripped.
    # Attempt 3 (retry 2): accepted (204).
    seen_payloads: list[dict[str, object]] = []

    def sequential_sender(payload: dict[str, object]) -> IngestResponse:
        seen_payloads.append(payload)
        diag = payload.get("diagnostics")
        if isinstance(diag, dict) and "cpu_temp_max_c" in diag:
            return IngestResponse(
                status=422,
                body=json.dumps(
                    {
                        "detail": [
                            {
                                "type": "extra_forbidden",
                                "loc": ["diagnostics", "cpu_temp_max_c"],
                            }
                        ]
                    }
                ).encode(),
            )
        if "deploy_mode" in payload:
            return IngestResponse(
                status=422,
                body=json.dumps(
                    {
                        "detail": [
                            {
                                "type": "literal_error",
                                "loc": ["deploy_mode", "phase"],
                            }
                        ]
                    }
                ).encode(),
            )
        return IngestResponse(status=204)

    filt = IngestFieldFilter(cooldown_s=EXTRA_FORBIDDEN_COOLDOWN_S)
    sample: dict[str, object] = {
        "cpu_pct": 25.0,
        "diagnostics": {"cpu_on_pct": 20.0, "cpu_temp_max_c": 71.5},
        "deploy_mode": {"phase": "resetting", "updated_at": 1_800_000_000.0},
    }
    assert send_sample(sequential_sender, sample, filt, now_mono=50.0) == 204
    assert len(seen_payloads) == 3
    # Original sample dict was not mutated.
    assert "cpu_temp_max_c" in cast("dict[str, object]", sample["diagnostics"])
    assert "deploy_mode" in sample
    # Final accepted payload kept diagnostics.cpu_on_pct while stripping the rejected leaf & block.
    assert seen_payloads[2] == {"cpu_pct": 25.0, "diagnostics": {"cpu_on_pct": 20.0}}
    assert filt.active == frozenset({"diagnostics.cpu_temp_max_c", "deploy_mode"})

    # Persistent 422 after 2 retries stops retrying and logs a clear warning.
    persistent_calls = 0

    def always_422(payload: dict[str, object]) -> tuple[int, bytes]:
        nonlocal persistent_calls
        persistent_calls += 1
        for key in ("btrfs_layers", "disk_janitor", "fleet"):
            if key in payload:
                return 422, json.dumps(
                    {"detail": [{"type": "extra_forbidden", "loc": [key]}]}
                ).encode()
        return 422, b'{"detail":[{"type":"less_than_equal","loc":["cpu_pct"]}]}'

    capsys.readouterr()
    persistent_filter = IngestFieldFilter(cooldown_s=EXTRA_FORBIDDEN_COOLDOWN_S)
    persistent_sample: dict[str, object] = {
        "cpu_pct": 120.0,
        "btrfs_layers": {},
        "disk_janitor": {},
        "fleet": {},
    }
    assert send_sample(always_422, persistent_sample, persistent_filter, now_mono=10.0) == 422
    # 1 initial attempt + 2 retries = 3 total calls (stops before stripping 3rd field).
    assert persistent_calls == 3
    stderr = capsys.readouterr().err
    assert "warning: ingest still returned 422 after 2 retry(s)" in stderr
    assert "fleet" in stderr


def test_full_host_ingest_payload_with_all_optional_blocks_validates() -> None:
    # (e) Full sample with every optional block populated validates against IngestSample
    # and against schemas/ingest-sample.v1.json.
    now = 1_796_232_000.0
    disk_diag = DiskSample(
        busy_pct=18.5,
        queue_depth=0.42,
        await_ms=3.1,
        read_bps=12_345.0,
        write_bps=67_890.0,
    )
    payload = HostIngestPayload(
        cpu_pct=42.5,
        cpu_count=64,
        load1=4.2,
        load5=3.8,
        load15=3.1,
        mem_total_bytes=128 * (1 << 30),
        mem_used_bytes=48 * (1 << 30),
        swap_total_bytes=8 * (1 << 30),
        swap_used_bytes=0,
        net_rx_bps=1_250_000.0,
        net_tx_bps=500_000.0,
        disk_read_bps=12_345.0,
        disk_write_bps=67_890.0,
        uptime_s=86_400.5,
        diagnostics={
            "cpu_on_pct": 40.0,
            "cpu_iowait_pct": 1.5,
            "cpu_steal_pct": 0.0,
            "cpu_ci_jobs_pct": 25.0,
            "cpu_attestation_pct": 12.5,
            "cpu_system_other_pct": 5.0,
            "cpu_max_core_pct": 91.0,
            "cpu_busy_cores": 18,
            "cpu_temp_max_c": 74.5,
            "psi_cpu_some_pct": 1.2,
            "psi_io_some_pct": 0.8,
            "psi_io_full_pct": 0.2,
            "psi_memory_some_pct": 0.0,
            "devices": {"nvme0n1": disk_diag.to_wire()},
            "net_resources": [
                {
                    "resource": "crates.io",
                    "rx_bps": 100_000.0,
                    "cached_bps": 250_000.0,
                    "requests": 14,
                    "source": NetworkResourceSource.URL_CACHE.value,
                }
            ],
        },
        gh_runner_slots=16,
        gh_runner_slots_updated_at=now - 2.0,
        gh_jobs_running=5,
        gh_jobs_updated_at=now - 1.0,
        attestation={
            "running": 1,
            "cpu_pct": 12.5,
            "observed_at": now,
            "requests": [
                {
                    "command": "soldr cargo clippy -p clud",
                    "crate": "clud",
                    "elapsed_s": 12.0,
                    "cpu_pct": 12.5,
                    "session": "sess-0001",
                    "kind": RequestKind.PAIRED.value,
                    "action": "lint",
                    "stage": AttestationStage.COMMAND.value,
                    "output_tail": [
                        {"stream": OutputStream.STDOUT.value, "text": "Checking clud", "t_ms": 50}
                    ],
                }
            ],
        },
        hardware=Hardware(
            cpu=CpuInfo(model="Intel Xeon Gold 6142", sockets=2, cores=32, threads=64),
            mem_total_bytes=128 * (1 << 30),
            disks=(
                BlockDevice(
                    name="nvme0n1",
                    model="SPCC M.2 PCIe SSD",
                    size_bytes=1 << 40,
                    kind=DiskKind.NVME,
                    labels=("forge-build",),
                    mounts=("/var/lib/forge-build",),
                ),
            ),
            filesystems=(
                Filesystem(
                    type=FilesystemType.BTRFS,
                    label="fleet",
                    profile="raid1",
                    disks=("nvme0n1",),
                ),
            ),
        ),
        gh_lanes=(
            Lane(
                name="obs-rust",
                max=6,
                busy=3,
                seed_mode=SeedMode.WARM,
                seed_compile_s=180,
            ),
        ),
        admin_jobs=AdminJobsSnapshot(
            observed_at=now - 3.0,
            units=(
                AdminUnit(
                    name="forge-pool-watch.service",
                    active="active",
                    sub="running",
                    oneshot=False,
                    last_run=AdminRun(
                        finished_at=now - 60.0,
                        duration_s=1.25,
                        result="success",
                        exit_status=0,
                    ),
                ),
            ),
            quick_online=2,
            quick_busy=1,
        ),
        fleet=FleetObservation(
            drain=DrainIntent(
                owner="operator",
                reason="rolling update",
                rollout_id="rollout-42",
                expires_at=now + 600.0,
            ),
            deploy=DeployMarker(owner="forge-deploy-mode", step="draining", ref="main"),
        ),
        btrfs_layers=BtrfsLayersTelemetry(
            observed_at=now - 10.0,
            filesystem=BtrfsLayerFilesystem(
                path="/var/lib/forge-build",
                total_bytes=1_000_000_000_000,
                used_bytes=400_000_000_000,
                free_bytes=600_000_000_000,
            ),
            layers={
                "delta_uppers": BtrfsLayerUsage(
                    source=BtrfsLayerSource.BTRFS,
                    total_bytes=20_000_000_000,
                    exclusive_bytes=15_000_000_000,
                    shared_bytes=5_000_000_000,
                )
            },
            summary=BtrfsLayerSummary(
                total_bytes=20_000_000_000,
                exclusive_bytes=15_000_000_000,
                shared_bytes=5_000_000_000,
                free_bytes=600_000_000_000,
                cache_budget_bytes=800_000_000_000,
                over_budget=False,
            ),
        ),
        disk_janitor=DiskJanitorTelemetry(
            observed_at=now - 5.0,
            overall_state=DiskJanitorState.OK,
            dry_run=False,
            mounts=(
                DiskJanitorMount(
                    path="/",
                    tier="ssd",
                    fs_type="btrfs",
                    present=True,
                    state=DiskJanitorState.OK,
                    used_pct=42.0,
                ),
            ),
            gates_squota=DiskJanitorGatesSquota(
                path="/var/lib/soldr-dist/state/gates",
                present=True,
                state=DiskJanitorState.OK,
                source="squota",
                used_gib=12.5,
                limit_gib=96.0,
                used_pct=13.0,
                budget_pct=60.0,
            ),
            last_reclaim_bytes={"docker_builder": 1024},
            total_reclaimed_bytes=1024,
            actions_count=1,
            skipped_locked=0,
            warnings=(),
            errors=(),
        ),
        deploy_mode=DeployModeTelemetry(
            phase=DeployModePhase.VERIFYING,
            updated_at=now - 2.0,
            needs_reboot=False,
            held_external_drain=False,
            clear_probes=2,
            switch_attempts=1,
            rollback_attempts=0,
            deploy_id="dm-603",
            ref="main",
            redeploy_mode=RedeployMode.WARM,
            cold_reset_components=("docker_cache",),
            reason="verifying local health",
            started_at=now - 120.0,
        ),
        deploy_status={"observed_at": int(now), "active_jobs": 0, "drain": {"present": False}},
        dispatcher_telemetry={
            "observed_at": now - 1.0,
            "gh_runner_revision": "abcdef123456",
            "policy_hash": "sha256:" + "a" * 64,
            "knob_hash": "sha256:" + "b" * 64,
            "holds": [
                {
                    "lane": "forge-ci",
                    "kind": "memory",
                    "reason": "high pressure",
                    "started_at": now - 30.0,
                    "deadline": now + 90.0,
                }
            ],
            "host_hold_reason": "janitor prune",
            "lane_hold_reasons": {"forge-ci": "high pressure"},
            "materialize": [
                {
                    "base": "rust/gen-1",
                    "state": MaterializeState.READY.value,
                    "started_at": int(now) - 60,
                    "elapsed_s": 12.5,
                    "timeout_s": 600,
                    "attempts": 1,
                    "last_error": "",
                }
            ],
            "live_drift": {
                "counts": {"not_applied": 0, "unmanaged": 0, "pending_reboot": 0},
                "enforce": True,
                "timestamp": int(now) - 10,
                "elapsed_s": 0.25,
            },
            "project_quotas": {
                "timestamp": now - 15.0,
                "fs_type": ProjectQuotaFsType.XFS.value,
                "projects": {
                    "containers": {"id": 1001, "used_bytes": 1 << 30, "limit_bytes": 10 << 30}
                },
            },
        },
        power=HostPowerTelemetry(
            observed_at=now - 1.0,
            profile=PowerProfile.ECO,
            policy_drift=False,
            socket_watts=(96.1, 96.3),
            cpu_power_w=192.4,
            cpu_cap_w=190.0,
            cpu_short_term_cap_w=220.0,
            cpu_baseline_tdp_w=300.0,
            chassis_power_w=324.0,
            chassis_cap_w=392.0,
            circuit_name="lab-15a-west",
            circuit_max_continuous_w=1440.0,
            avg_freq_mhz=2380.0,
            governor="performance",
            boost_enabled=True,
            c_states_enabled=True,
            cap_utilization_pct=100.0,
            tdp_reduction_pct=36.7,
        ),
    )

    wire = payload.to_wire()
    assert set(wire) == set(IngestSample.model_fields)

    validated = IngestSample.model_validate(wire)
    assert validated.admin_jobs is not None
    assert validated.admin_jobs.quick_online == 2
    assert validated.btrfs_layers is not None
    assert validated.disk_janitor is not None
    assert validated.deploy_mode is not None
    assert validated.deploy_mode.redeploy_mode == "warm"
    assert validated.fleet is not None
    assert validated.hardware is not None
    assert validated.gh_lanes is not None
    assert validated.gh_lanes[0].seed_mode == "warm"
    assert validated.diagnostics is not None
    assert validated.diagnostics.net_resources is not None
    assert validated.diagnostics.net_resources[0].source == "url-cache"

    schema_path = Path(__file__).resolve().parent.parent / "schemas" / "ingest-sample.v1.json"
    schema = cast("dict[str, object]", json.loads(schema_path.read_text(encoding="utf-8")))
    jsonschema.validate(instance=wire, schema=schema)


def test_systemctl_and_journalctl_resolve_from_path_for_nixos(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str, ...]] = []

    def fake_which(name: str) -> str | None:
        return {
            "systemctl": "/run/current-system/sw/bin/systemctl",
            "journalctl": "/run/current-system/sw/bin/journalctl",
        }.get(name)

    def fake_run(
        cmd: tuple[str, ...],
        *,
        check: bool = False,
        capture_output: bool = False,
        text: bool = False,
        timeout: int = 3,
    ) -> subprocess.CompletedProcess[str]:
        assert capture_output is True
        assert text is True
        assert timeout == 3
        calls.append(cmd)
        if cmd[0].endswith("systemctl"):
            assert check is True
            return subprocess.CompletedProcess(cmd, 0, stdout="soldr-gate-abc.service loaded\n")
        assert check is False
        return subprocess.CompletedProcess(cmd, 0, stdout="[gate] compiling\n[FAIL] boom\n")

    monkeypatch.setattr(shutil, "which", fake_which)
    monkeypatch.setattr(subprocess, "run", fake_run)

    assert systemctl("list-units") == "soldr-gate-abc.service loaded\n"
    assert journalctl_tail("soldr-gate-abc.service", 10) == ["[gate] compiling", "[FAIL] boom"]
    assert calls[0][0] == "/run/current-system/sw/bin/systemctl"
    assert calls[1][0] == "/run/current-system/sw/bin/journalctl"

    def fake_missing(_name: str) -> str | None:
        return None

    monkeypatch.setattr(shutil, "which", fake_missing)
    assert systemctl("list-units") == "soldr-gate-abc.service loaded\n"
    assert journalctl_tail("soldr-gate-abc.service", 10) == ["[gate] compiling", "[FAIL] boom"]
    assert calls[2][0] == "/usr/bin/systemctl"
    assert calls[3][0] == "/usr/bin/journalctl"


def test_remote_gates_snapshot_path_env_precedence(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("FORGE_REMOTE_GATES_SNAPSHOT", raising=False)
    monkeypatch.delenv("FORGE_ATTESTATION_LIVE_DIR", raising=False)
    assert remote_gates_snapshot_path() == GATE_SNAPSHOT

    monkeypatch.setenv("FORGE_ATTESTATION_LIVE_DIR", "/run/custom-attestation")
    assert remote_gates_snapshot_path() == Path("/run/custom-attestation/remote-gates.json")

    monkeypatch.setenv("FORGE_REMOTE_GATES_SNAPSHOT", "/run/explicit-gates.json")
    assert remote_gates_snapshot_path() == Path("/run/explicit-gates.json")


def test_snapshot_remote_gates_writes_world_readable_json(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fake_systemctl(*args: str) -> str:
        if args[0] == "list-units":
            return "soldr-gate-sess123.service loaded active running soldr gate\n"
        if args[0] == "show":
            return (
                "Id=soldr-gate-sess123.service\n"
                "ActiveEnterTimestampMonotonic=5000000\n"
                "Description=python3 /var/lib/soldr-dist/state/gates/soldr/deadbeef/worker.py\n"
            )
        msg = f"unexpected systemctl args: {args}"
        raise AssertionError(msg)

    def fake_journalctl_tail(unit: str, lines: int = 40) -> list[str]:
        assert unit == "soldr-gate-sess123.service"
        assert lines > 0
        return ["[prepare] syncing", "[gate] running cargo test"]

    monkeypatch.setattr(agent_mod, "systemctl", fake_systemctl)
    monkeypatch.setattr(agent_mod, "journalctl_tail", fake_journalctl_tail)

    out = tmp_path / "attestation" / "remote-gates.json"
    snapshot_remote_gates(out)

    assert out.is_file()
    assert stat.S_IMODE(out.stat().st_mode) == 0o644
    payload = cast("dict[str, object]", json.loads(out.read_text(encoding="utf-8")))
    assert payload["version"] == 1
    assert isinstance(payload["observed_unix_ms"], int)
    active = cast("list[dict[str, object]]", payload["active"])
    assert len(active) == 1
    assert active[0]["action"] == "remote-gate"
    assert active[0]["stage"] == "gate"
    assert active[0]["output_lines_total"] == 2
    assert payload["recent"] == []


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
    assert vm["dirty_bytes"] == 300 * page_size
    assert vm["writeback_bytes"] == 100 * page_size
    assert vm["write_cache_bytes"] == 400 * page_size
    assert vm["dirty_limit_bytes"] == 1000 * page_size
    assert vm["dirty_limit_pct"] == 30.0
    assert vm["write_cache_util_pct"] == 40.0
    assert vm["dirty_background_limit_bytes"] == 200 * page_size
    # (300 + 100) / 200 = 200% — exceeds 100% during bursts
    assert vm["dirty_background_pct"] == 200.0
    assert vm["dirty_limit_ram_pct"] == 20.0
    assert vm["write_cancel_pct"] == 65.0
    assert vm["dirty_mode"] == "ratio"
    assert vm["dirty_ratio"] == 20
    assert vm["dirty_background_ratio"] == 10
    assert vm["dirty_expire_centisecs"] == 3000
    assert vm["xfs_syncd_centisecs"] == 6000

    # Clamp write_cache_util_pct to 100.0 when Dirty + Writeback exceeds dirty_limit_bytes.
    burst_mem = {
        "MemTotal": 5000 * page_size,
        "Dirty": 900 * page_size,
        "Writeback": 400 * page_size,
    }
    burst_vm = vm_diagnostics(burst_mem, cur, prev, proc_root=tmp_path)
    assert burst_vm["write_cache_bytes"] == 1300 * page_size
    assert burst_vm["write_cache_util_pct"] == 100.0
    assert burst_vm["dirty_background_pct"] == 650.0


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
    assert vm_first["dirty_mode"] == "bytes"
    assert vm_first["dirty_ratio"] == 0
    assert vm_first["dirty_background_ratio"] == 0
    assert vm_first["dirty_expire_centisecs"] == 1500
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
    assert vm_flush["write_cancel_pct"] == 0.0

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
    assert vm_cancel["write_cancel_pct"] == 100.0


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
    assert vm.dirty_mode == "ratio"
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


# --- drain state: expiry-aware, lane-report progress first (forge-ci.com#202) ---

DRAIN_NOW = 1_800_000_000.0
BOOT = "11111111-2222-3333-4444-555555555555"


def _fleet_dirs(tmp_path: Path, drain: object | None) -> tuple[Path, Path]:
    drain_dir = tmp_path / "run-gh-runner"
    deploy_dir = tmp_path / "deploy"
    drain_dir.mkdir(exist_ok=True)
    deploy_dir.mkdir(exist_ok=True)
    (drain_dir / "drain").unlink(missing_ok=True)
    if drain is not None:
        body = drain if isinstance(drain, str) else json.dumps(drain)
        (drain_dir / "drain").write_text(body, encoding="utf-8")
    return drain_dir, deploy_dir


def _request(owner: str, until: int | None, rollout_id: str = "r1") -> dict[str, object]:
    return {"owner": owner, "rollout_id": rollout_id, "until": until, "generation": 1}


def _drain_body(*requests: dict[str, object]) -> dict[str, object]:
    leads = [r for r in requests if r["until"] is None] or sorted(
        requests, key=lambda r: cast("int", r["until"])
    )
    lead = leads[-1]
    body: dict[str, object] = {
        "version": 1,
        "owner": lead["owner"],
        "rollout_id": lead["rollout_id"],
    }
    if lead["until"] is not None:
        body["expires_at"] = lead["until"]
    body["requests"] = list(requests)
    return body


def _lane_report(
    tmp_path: Path,
    state: str = "draining",
    *,
    age: float = 5.0,
    boot_id: str = BOOT,
    block: object | None = None,
) -> Path:
    progress = (
        block
        if block is not None
        else {
            "state": state,
            "boot_id": boot_id,
            "generation": 7,
            "owner": "rollout",
            "rollout_id": "r1",
            "dynamic": {"busy": 1, "idle": 0},
            "static": {"busy": 0},
            "in_flight": 1,
        }
    )
    path = tmp_path / "lane-report.json"
    path.write_text(
        json.dumps({"updated_at": DRAIN_NOW - age, "drain_progress": progress}), encoding="utf-8"
    )
    return path


def _observe(
    tmp_path: Path, drain: object | None, report: Path | None = None
) -> dict[str, object] | None:
    drain_dir, deploy_dir = _fleet_dirs(tmp_path, drain)
    return agent_mod.fleet_observation(
        drain_dir, deploy_dir, now=DRAIN_NOW, lane_report=report, boot_id=BOOT
    )


def _live_wire(until: int) -> dict[str, object]:
    return {"drain": {"owner": "rollout", "rollout_id": "r1", "expires_at": until}}


def test_fleet_drain_file_live_request_is_draining(tmp_path: Path) -> None:
    body = _drain_body(_request("rollout", int(DRAIN_NOW) + 300))
    assert _observe(tmp_path, body) == _live_wire(int(DRAIN_NOW) + 300)


def test_fleet_drain_file_expired_request_is_not_draining(tmp_path: Path) -> None:
    body = _drain_body(_request("rollout", int(DRAIN_NOW) - 1))
    assert _observe(tmp_path, body) == {}


def test_fleet_drain_file_expiry_is_per_request(tmp_path: Path) -> None:
    body = _drain_body(
        _request("old-rollout", int(DRAIN_NOW) - 30, "old"),
        _request("operator", int(DRAIN_NOW) + 60, "new"),
    )
    assert _observe(tmp_path, body) == {
        "drain": {"owner": "operator", "rollout_id": "new", "expires_at": int(DRAIN_NOW) + 60}
    }


def test_fleet_drain_file_request_without_deadline_never_expires(tmp_path: Path) -> None:
    body = _drain_body(_request("old", int(DRAIN_NOW) - 30), _request("hand", None))
    assert _observe(tmp_path, body) == {"drain": {"owner": "hand", "rollout_id": "r1"}}


def test_fleet_drain_file_legacy_body_applies_expires_at(tmp_path: Path) -> None:
    lapsed = {
        "version": 1,
        "owner": "rollout",
        "rollout_id": "r1",
        "expires_at": int(DRAIN_NOW) - 5,
    }
    live = {**lapsed, "expires_at": int(DRAIN_NOW) + 5}
    assert _observe(tmp_path, lapsed) == {}
    assert _observe(tmp_path, live) == _live_wire(int(DRAIN_NOW) + 5)


def test_fleet_drain_file_unreadable_body_is_still_a_hold(tmp_path: Path) -> None:
    assert _observe(tmp_path, "not json") == {"drain": {}}


def test_fleet_drain_missing_file_is_not_draining(tmp_path: Path) -> None:
    assert _observe(tmp_path, None) == {}
    assert _observe(tmp_path, None, tmp_path / "absent.json") == {}


def test_fleet_drain_fresh_progress_none_wins_over_a_live_file(tmp_path: Path) -> None:
    body = _drain_body(_request("rollout", int(DRAIN_NOW) + 300))
    assert _observe(tmp_path, body, _lane_report(tmp_path, "none")) == {}


@pytest.mark.parametrize("state", ["cordoned", "draining", "drained"])
def test_fleet_drain_fresh_progress_active_reports_the_drain(tmp_path: Path, state: str) -> None:
    body = _drain_body(_request("rollout", int(DRAIN_NOW) + 300))
    assert _observe(tmp_path, body, _lane_report(tmp_path, state)) == _live_wire(
        int(DRAIN_NOW) + 300
    )


def test_fleet_drain_progress_cannot_outlive_an_expired_request(tmp_path: Path) -> None:
    body = _drain_body(_request("rollout", int(DRAIN_NOW) - 1))
    assert _observe(tmp_path, body, _lane_report(tmp_path, "draining")) == {}


def test_fleet_drain_progress_without_file_is_not_draining(tmp_path: Path) -> None:
    assert _observe(tmp_path, None, _lane_report(tmp_path, "draining")) == {}


_OTHER_BOOT = "99999999-0000-0000-0000-000000000000"
_NONE_BLOCK = {"state": "none", "boot_id": BOOT, "in_flight": 0}


@pytest.mark.parametrize(
    ("age", "boot_id", "block"),
    [
        pytest.param(121.0, BOOT, None, id="too-old"),
        pytest.param(-61.0, BOOT, None, id="from-the-future"),
        pytest.param(5.0, _OTHER_BOOT, None, id="other-boot"),
        pytest.param(5.0, BOOT, "draining", id="block-not-an-object"),
        pytest.param(5.0, BOOT, {**_NONE_BLOCK, "state": "weird"}, id="bad-state"),
        pytest.param(5.0, BOOT, {"state": "none", "boot_id": BOOT}, id="no-in-flight"),
        pytest.param(5.0, BOOT, {**_NONE_BLOCK, "in_flight": -1}, id="negative"),
        pytest.param(5.0, BOOT, {**_NONE_BLOCK, "in_flight": True}, id="bool"),
    ],
)
def test_fleet_drain_stale_or_bad_progress_falls_back_to_the_file(
    tmp_path: Path, age: float, boot_id: str, block: object | None
) -> None:
    # Progress says "none", the file says live: only a trusted block may override the file.
    path = _lane_report(tmp_path, "none", age=age, boot_id=boot_id, block=block)
    live = _drain_body(_request("rollout", int(DRAIN_NOW) + 300))
    assert _observe(tmp_path, live, path) == _live_wire(int(DRAIN_NOW) + 300)


def test_fleet_drain_stale_progress_still_applies_file_expiry(tmp_path: Path) -> None:
    path = _lane_report(tmp_path, "draining", boot_id="another-boot")
    assert _observe(tmp_path, _drain_body(_request("rollout", int(DRAIN_NOW) - 1)), path) == {}


@pytest.mark.parametrize("content", ["", "{", "[]", '{"updated_at": 1}', '{"updated_at": "x"}'])
def test_fleet_drain_malformed_lane_report_falls_back_to_the_file(
    tmp_path: Path, content: str
) -> None:
    path = tmp_path / "lane-report.json"
    path.write_text(content, encoding="utf-8")
    assert _observe(tmp_path, _drain_body(_request("rollout", int(DRAIN_NOW) - 1)), path) == {}
    live = _drain_body(_request("rollout", int(DRAIN_NOW) + 9))
    assert _observe(tmp_path, live, path) == _live_wire(int(DRAIN_NOW) + 9)


def test_fleet_drain_unknown_boot_id_distrusts_progress(tmp_path: Path) -> None:
    drain_dir, deploy_dir = _fleet_dirs(
        tmp_path, _drain_body(_request("rollout", int(DRAIN_NOW) + 9))
    )
    report = _lane_report(tmp_path, "none")
    got = agent_mod.fleet_observation(
        drain_dir, deploy_dir, now=DRAIN_NOW, lane_report=report, boot_id=None
    )
    assert got is not None
    assert "drain" in got


def test_read_boot_id(tmp_path: Path) -> None:
    path = tmp_path / "boot_id"
    path.write_text(BOOT + "\n", encoding="ascii")
    assert agent_mod.read_boot_id(path) == BOOT
    assert agent_mod.read_boot_id(tmp_path / "missing") is None
