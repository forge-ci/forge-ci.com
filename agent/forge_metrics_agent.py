#!/usr/bin/env python3
"""forge-metrics-agent: push host utilization to forge-ci.com every few seconds.

Standard library only, so it runs on a bare ``python:3.12-alpine`` container.
It reads ``/proc`` and an optional runner snapshot. Run the container with ``--network host`` so
``/proc/net/dev`` shows the host's interfaces; ``/proc/stat``, ``meminfo``,
``loadavg``, ``diskstats`` and ``uptime`` are host-wide even without it.

Environment:
  FORGE_INGEST_URL         e.g. https://forge-ci-com.onrender.com/api/ingest
  FORGE_INGEST_TOKEN_FILE  file holding this host's bearer token (default /etc/forge-metrics/token)
  FORGE_HOST_ID            this host's dashboard id, sent as X-Forge-Host (default: the
                           host's /etc/hostname, mounted at FORGE_HOSTNAME_FILE)
  FORGE_INTERVAL_S         seconds between samples (default 5)
  FORGE_PROC_ROOT          /proc mount (default /proc)
  FORGE_SYS_NET            sysfs net dir used to tell physical NICs (default /sys/class/net)
  FORGE_SYS_ROOT           sysfs root for hardware and CPU package thermals (default /sys)
  FORGE_CGROUP_ROOT        host cgroup v2 root for exact per-workload CPU accounting
                           (default /run/forge-host/cgroup, fallback /sys/fs/cgroup)
  FORGE_DISK_LABELS        host /dev/disk/by-label, mounted read-only
                           (default /run/forge-host/disk-by-label)
  FORGE_BTRFS_LAYERS_SNAPSHOT  btrfs layer accounting JSON
                               (default /run/forge/btrfs-layer-accounting.json)
  FORGE_DISK_JANITOR_SNAPSHOT  disk janitor status JSON (default /run/forge/disk-janitor.json)
  FORGE_DEPLOY_MODE_STATUS     deploy-mode status JSON (default /run/forge/deploy-mode-status.json)

Attestation work (soldr paired-worker requests) is read from the process tree,
which needs the host PID namespace: run the container with ``--pid host``.
"""

from __future__ import annotations

import contextlib
import http.client
import json
import math
import os
import re
import subprocess
import sys
import time
import urllib.parse
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from enum import StrEnum
from pathlib import Path
from typing import TYPE_CHECKING, cast, final

if TYPE_CHECKING:
    from collections.abc import Callable

SECTOR_BYTES = 512
# Virtual interfaces carry traffic that is already counted on a physical one.
# The kernel's answer (no /sys/class/net/<if>/device) wins; this name list is
# only the fallback when sysfs is unavailable.
VIRTUAL_IFACE = re.compile(r"^(lo|veth|docker|br-|virbr|cni|flannel|vxlan|tap|tun|wg|tailscale|fq)")
# Whole disks only: partitions, device-mapper, zram and loop would double count.
WHOLE_DISK = re.compile(r"^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+)$")
MAX_BACKOFF_S = 60.0
RUNNER_COUNT_MAX_AGE_S = 30
RUNNER_CAP_MAX_AGE_S = 300
MAX_RUNNER_SLOTS = 4096
MAX_POLICY_MARKER_BYTES = 4096
MAX_POLICY_DETAIL = 160
SURROGATE = re.compile(r"[\ud800-\udfff]")
DEFAULT_CGROUP_ROOT = Path("/run/forge-host/cgroup")
FALLBACK_CGROUP_ROOT = Path("/sys/fs/cgroup")
HOST_CGROUP_SLICES: tuple[str, ...] = (
    "gh.slice",
    "user.slice",
    "system.slice",
    "forge-quick.slice",
)
CPU_CORE_LINE = re.compile(r"^cpu(\d+)\s+")
CPU_BUSY_CORE_THRESHOLD_PCT = 50.0
CPU_THERMAL_HWMON_DRIVERS = frozenset({"coretemp", "k10temp", "zenpower", "cpu_thermal"})
CPU_PACKAGE_LABEL_PREFIXES: tuple[str, ...] = ("package id", "tctl", "tdie", "tccd")
MIN_VALID_TEMP_C = 0.0
MAX_VALID_TEMP_C = 150.0
_MIN_TEMP_FIELDS = 2


class CpuWorkloadCategory(StrEnum):
    """Distinct workload buckets whose CPU sums to host-wide busy time."""

    CI_JOBS = "ci_jobs"
    ATTESTATION = "attestation"
    SYSTEM_OTHER = "system_other"


@dataclass(frozen=True, slots=True)
class CpuCoreSample:
    """Monotonic busy and total jiffies for one logical CPU core."""

    core_id: int
    busy: int
    total: int


@dataclass(frozen=True, slots=True)
class CoreCpuSummary:
    """Per-core utilization summary computed across two sample ticks."""

    max_core_pct: float
    busy_cores: int


@dataclass(frozen=True, slots=True)
class CgroupCpuSnapshot:
    """Cumulative kernel cpu.stat usage_usec counters for host workload slices."""

    at: float
    ci_units: dict[str, int]
    gate_units: dict[str, int]
    paired_units: dict[str, int]
    gh_lane_slice_usec: int | None
    available: bool


@dataclass(frozen=True, slots=True)
class WorkloadCpuBreakdown:
    """Host-wide CPU percentage split by workload (same 0-100 scale as cpu_pct)."""

    ci_jobs_pct: float
    attestation_pct: float
    system_other_pct: float


@dataclass(frozen=True, slots=True)
class ThermalReading:
    """Peak CPU package temperature in degrees Celsius from sysfs hwmon."""

    max_package_c: float
    sensor_count: int


@dataclass(frozen=True)
class Counters:
    """Monotonic counters read at one instant; rates come from two of these."""

    at: float
    cpu_busy: int
    cpu_total: int
    net_rx: int
    net_tx: int
    disk_read: int
    disk_write: int
    cpu_wait: int
    cpu_steal: int
    disks: dict[str, DiskCounters]
    cpu_cores: tuple[CpuCoreSample, ...] = ()


def _cpu_jiffies(fields: list[int]) -> tuple[int, int]:
    """Return (busy, total) jiffies from a /proc/stat cpu field vector."""
    # user nice system idle iowait irq softirq steal [guest guest_nice]
    # guest time is already included in user/nice, so stop at steal.
    core = fields[:8]
    idle = core[3] + (core[4] if len(core) > 4 else 0)  # noqa: PLR2004
    total = sum(core)
    return total - idle, total


def parse_cpu(stat: str) -> tuple[int, int]:
    """Return (busy, total) jiffies from the aggregate ``cpu`` line of /proc/stat."""
    for line in stat.splitlines():
        if line.startswith("cpu "):
            return _cpu_jiffies([int(v) for v in line.split()[1:]])
    msg = "no aggregate cpu line in /proc/stat"
    raise ValueError(msg)


def parse_cpu_cores(stat: str) -> tuple[CpuCoreSample, ...]:
    """Return per-logical-core (busy, total) jiffies from ``cpuN`` lines of /proc/stat."""
    cores: list[CpuCoreSample] = []
    for line in stat.splitlines():
        match = CPU_CORE_LINE.match(line)
        if match is None:
            continue
        fields = [int(v) for v in line.split()[1:]]
        if len(fields) < 4:  # noqa: PLR2004
            continue
        busy, total = _cpu_jiffies(fields)
        cores.append(CpuCoreSample(int(match.group(1)), busy, total))
    return tuple(cores)


def summarize_cpu_cores(
    cur: tuple[CpuCoreSample, ...], prev: tuple[CpuCoreSample, ...]
) -> CoreCpuSummary | None:
    """Compute peak single-core busy % and count of busy cores across two ticks."""
    if not cur or not prev:
        return None
    prev_by_id = {sample.core_id: sample for sample in prev}
    core_pcts: list[float] = []
    for sample in cur:
        old = prev_by_id.get(sample.core_id)
        if old is None:
            continue
        span = sample.total - old.total
        busy = sample.busy - old.busy
        if span > 0 and busy >= 0:
            core_pcts.append(min(100.0, 100.0 * busy / span))
    if not core_pcts:
        return None
    return CoreCpuSummary(
        max_core_pct=round(max(core_pcts), 2),
        busy_cores=sum(1 for pct in core_pcts if pct >= CPU_BUSY_CORE_THRESHOLD_PCT),
    )


def parse_cgroup_usage_usec(text: str) -> int | None:
    """Parse ``usage_usec`` from a cgroup v2 ``cpu.stat`` file."""
    for line in text.splitlines():
        if line.startswith("usage_usec "):
            parts = line.split()
            if len(parts) >= _MIN_TEMP_FIELDS and parts[1].isdigit():
                return int(parts[1])
    return None


def _read_cgroup_usage_usec(unit_dir: Path) -> int | None:
    try:
        return parse_cgroup_usage_usec((unit_dir / "cpu.stat").read_text(encoding="ascii"))
    except OSError:
        return None


def _has_host_cgroup_slices(root: Path) -> bool:
    if not root.is_dir():
        return False
    return any((root / name).is_dir() for name in HOST_CGROUP_SLICES)


def resolve_cgroup_root(configured: str | None = None) -> Path | None:
    """Locate the host cgroup v2 hierarchy, skipping private container cgroup namespaces."""
    if configured:
        candidate = Path(configured)
        return candidate if _has_host_cgroup_slices(candidate) else None
    for candidate in (DEFAULT_CGROUP_ROOT, FALLBACK_CGROUP_ROOT):
        if _has_host_cgroup_slices(candidate):
            return candidate
    return None


def _iter_subdirs(path: Path) -> list[Path]:
    try:
        return sorted(entry for entry in path.iterdir() if entry.is_dir())
    except OSError:
        return []


def _collect_gh_cgroup_units(
    cgroup_root: Path,
) -> tuple[dict[str, int], dict[str, int], int | None]:
    """Read CI job lane slices and remote-gate units under ``gh.slice``."""
    ci_units: dict[str, int] = {}
    gate_units: dict[str, int] = {}
    gh_lane_slice_usec: int | None = None

    gh_slice = cgroup_root / "gh.slice"
    gh_lane = gh_slice / "gh-lane.slice"
    scan_dir = gh_lane if gh_lane.is_dir() else (gh_slice if gh_slice.is_dir() else None)
    if gh_lane.is_dir():
        gh_lane_slice_usec = _read_cgroup_usage_usec(gh_lane)
    if scan_dir is not None:
        for child in _iter_subdirs(scan_dir):
            usage = _read_cgroup_usage_usec(child)
            if usage is None:
                continue
            target = gate_units if child.name.startswith("soldr-gate-") else ci_units
            target[child.name] = usage

    quick_usage = _read_cgroup_usage_usec(cgroup_root / "forge-quick.slice")
    if quick_usage is not None:
        ci_units["forge-quick.slice"] = quick_usage
    return ci_units, gate_units, gh_lane_slice_usec


def _collect_paired_worker_units(cgroup_root: Path) -> dict[str, int]:
    """Read ``forge-soldr-worker.service`` cgroup usage across user and system slices."""
    paired_units: dict[str, int] = {}
    for user_dir in _iter_subdirs(cgroup_root / "user.slice"):
        if not user_dir.name.startswith("user-"):
            continue
        for manager in _iter_subdirs(user_dir):
            if not manager.name.startswith("user@"):
                continue
            usage = _read_cgroup_usage_usec(manager / "app.slice" / "forge-soldr-worker.service")
            if usage is not None:
                paired_units[f"{user_dir.name}/{manager.name}/forge-soldr-worker.service"] = usage
    sys_worker_usage = _read_cgroup_usage_usec(
        cgroup_root / "system.slice" / "forge-soldr-worker.service"
    )
    if sys_worker_usage is not None:
        paired_units["system.slice/forge-soldr-worker.service"] = sys_worker_usage
    return paired_units


def snapshot_cgroup_cpu(cgroup_root: Path | None, at: float) -> CgroupCpuSnapshot:
    """Read cumulative ``cpu.stat`` usage_usec counters for CI jobs and attestation units."""
    if cgroup_root is None or not _has_host_cgroup_slices(cgroup_root):
        return CgroupCpuSnapshot(at, {}, {}, {}, None, available=False)
    ci_units, gate_units, gh_lane_slice_usec = _collect_gh_cgroup_units(cgroup_root)
    paired_units = _collect_paired_worker_units(cgroup_root)
    return CgroupCpuSnapshot(
        at=at,
        ci_units=ci_units,
        gate_units=gate_units,
        paired_units=paired_units,
        gh_lane_slice_usec=gh_lane_slice_usec,
        available=True,
    )


def _unit_delta_usec(
    prev_units: dict[str, int], cur_units: dict[str, int], max_window_usec: int
) -> int:
    total = 0
    for name, cur_val in cur_units.items():
        prev_val = prev_units.get(name)
        if prev_val is not None:
            delta = cur_val - prev_val
            if delta > 0:
                total += min(delta, max_window_usec)
        elif cur_val > 0:
            # Transient unit created after the previous sample tick.
            total += min(cur_val, max_window_usec)
    return total


def _reconcile_gh_lane_residual(
    prev: CgroupCpuSnapshot,
    cur: CgroupCpuSnapshot,
    gate_usec: int,
    max_window_usec: int,
) -> tuple[int, int]:
    """Attribute CPU from exited transient units inside ``gh-lane.slice``."""
    if prev.gh_lane_slice_usec is None or cur.gh_lane_slice_usec is None:
        return 0, 0
    parent_delta = max(0, min(cur.gh_lane_slice_usec - prev.gh_lane_slice_usec, max_window_usec))
    prev_lane_ci = {k: v for k, v in prev.ci_units.items() if k != "forge-quick.slice"}
    cur_lane_ci = {k: v for k, v in cur.ci_units.items() if k != "forge-quick.slice"}
    lane_ci_delta = _unit_delta_usec(prev_lane_ci, cur_lane_ci, max_window_usec)
    residual = max(0, parent_delta - lane_ci_delta - gate_usec)
    if residual <= 0:
        return 0, 0
    ci_vanished = any(k not in cur_lane_ci for k in prev_lane_ci)
    gate_vanished = any(k not in cur.gate_units for k in prev.gate_units)
    if gate_vanished and not ci_vanished:
        return 0, residual
    if ci_vanished and not gate_vanished:
        return residual, 0
    if gate_usec > 0 or bool(cur.gate_units):
        return 0, residual
    return residual, 0


def compute_workload_cpu_breakdown(
    prev: CgroupCpuSnapshot,
    cur: CgroupCpuSnapshot,
    cpu_count: int,
    total_cpu_pct: float,
) -> WorkloadCpuBreakdown | None:
    """Convert two cgroup v2 snapshots into host-wide CPU % per workload category."""
    if not prev.available or not cur.available:
        return None
    dt = cur.at - prev.at
    if dt <= 0 or cpu_count <= 0:
        return None
    max_window_usec = max(1, int(dt * cpu_count * 1_000_000))
    ci_usec = _unit_delta_usec(prev.ci_units, cur.ci_units, max_window_usec)
    gate_usec = _unit_delta_usec(prev.gate_units, cur.gate_units, max_window_usec)
    paired_usec = _unit_delta_usec(prev.paired_units, cur.paired_units, max_window_usec)

    extra_ci, extra_gate = _reconcile_gh_lane_residual(prev, cur, gate_usec, max_window_usec)
    ci_usec += extra_ci
    gate_usec += extra_gate

    capacity_usec = dt * cpu_count * 1_000_000.0
    ci_pct = round(min(100.0, 100.0 * ci_usec / capacity_usec), 2)
    attest_pct = round(min(100.0, 100.0 * (gate_usec + paired_usec) / capacity_usec), 2)
    system_other_pct = round(max(0.0, total_cpu_pct - ci_pct - attest_pct), 2)
    return WorkloadCpuBreakdown(
        ci_jobs_pct=ci_pct,
        attestation_pct=attest_pct,
        system_other_pct=system_other_pct,
    )


@final
class CgroupCpuMonitor:
    """Stateful cgroup v2 CPU monitor computing per-tick workload breakdowns."""

    def __init__(self, root: Path | None) -> None:
        self.root = root
        self.prev: CgroupCpuSnapshot | None = None

    def baseline(self, at: float) -> None:
        self.prev = snapshot_cgroup_cpu(self.root, at)

    def sample(
        self, at: float, cpu_count: int, total_cpu_pct: float
    ) -> WorkloadCpuBreakdown | None:
        cur = snapshot_cgroup_cpu(self.root, at)
        prev = self.prev
        self.prev = cur
        if prev is None:
            return None
        return compute_workload_cpu_breakdown(prev, cur, cpu_count, total_cpu_pct)


def _read_hwmon_cpu_temps(hwmon: Path) -> tuple[list[float], list[float]]:
    package_temps: list[float] = []
    fallback_temps: list[float] = []
    try:
        temp_inputs = sorted(hwmon.glob("temp*_input"))
    except OSError:
        return package_temps, fallback_temps
    for temp_input in temp_inputs:
        raw = _read(temp_input)
        try:
            temp_c = int(raw) / 1000.0
        except ValueError:
            continue
        if not (MIN_VALID_TEMP_C <= temp_c <= MAX_VALID_TEMP_C):
            continue
        label_path = temp_input.with_name(temp_input.name.removesuffix("_input") + "_label")
        label = _read(label_path).lower()
        target = (
            package_temps
            if any(label.startswith(prefix) for prefix in CPU_PACKAGE_LABEL_PREFIXES)
            else fallback_temps
        )
        target.append(temp_c)
    return package_temps, fallback_temps


def read_cpu_temp_max_c(sys_root: Path | None) -> ThermalReading | None:
    """Read peak CPU package temperature (°C) from ``/sys/class/hwmon``."""
    if sys_root is None:
        return None
    hwmon_root = sys_root / "class" / "hwmon"
    if not hwmon_root.is_dir():
        return None
    package_temps: list[float] = []
    fallback_temps: list[float] = []
    for hwmon in _iter_subdirs(hwmon_root):
        if _read(hwmon / "name").lower() not in CPU_THERMAL_HWMON_DRIVERS:
            continue
        pkg, fb = _read_hwmon_cpu_temps(hwmon)
        package_temps.extend(pkg)
        fallback_temps.extend(fb)
    selected = package_temps or fallback_temps
    if not selected:
        return None
    return ThermalReading(max_package_c=round(max(selected), 1), sensor_count=len(selected))


def count_cpus(stat: str) -> int:
    return sum(1 for line in stat.splitlines() if re.match(r"^cpu\d+ ", line)) or 1


def parse_meminfo(meminfo: str) -> dict[str, int]:
    """Return /proc/meminfo values in bytes."""
    out: dict[str, int] = {}
    for line in meminfo.splitlines():
        name, _, rest = line.partition(":")
        parts = rest.split()
        if parts and parts[0].isdigit():
            scale = 1024 if len(parts) > 1 and parts[1] == "kB" else 1
            out[name] = int(parts[0]) * scale
    return out


def is_physical(name: str, sys_net: Path | None) -> bool:
    """True for a NIC backed by a device; bridges, veths and tunnels have none."""
    if sys_net is not None and sys_net.is_dir():
        return (sys_net / name / "device").exists()
    return not VIRTUAL_IFACE.match(name)


def parse_net(netdev: str, sys_net: Path | None = None) -> tuple[int, int]:
    """Sum rx/tx bytes over physical interfaces in /proc/net/dev."""
    rx = tx = 0
    for line in netdev.splitlines()[2:]:
        name, _, rest = line.partition(":")
        name = name.strip()
        if not name or not is_physical(name, sys_net):
            continue
        fields = rest.split()
        rx += int(fields[0])
        tx += int(fields[8])
    return rx, tx


@dataclass(frozen=True)
class DiskCounters:
    read_bytes: int
    write_bytes: int
    reads: int
    writes: int
    request_ms: int
    busy_ms: int
    weighted_ms: int


def disk_counters(diskstats: str) -> dict[str, DiskCounters]:
    disks: dict[str, DiskCounters] = {}
    for line in diskstats.splitlines():
        v = line.split()
        if len(v) < 14 or not WHOLE_DISK.fullmatch(v[2]):  # noqa: PLR2004
            continue
        disks[v[2]] = DiskCounters(
            int(v[5]) * SECTOR_BYTES,
            int(v[9]) * SECTOR_BYTES,
            int(v[3]),
            int(v[7]),
            int(v[6]) + int(v[10]),
            int(v[12]),
            int(v[13]),
        )
    return disks


def parse_disk(diskstats: str) -> tuple[int, int]:
    disks = disk_counters(diskstats).values()
    return sum(d.read_bytes for d in disks), sum(d.write_bytes for d in disks)


def disk_sample(new: DiskCounters, old: DiskCounters, seconds: float) -> dict[str, float | None]:
    requests = new.reads + new.writes - old.reads - old.writes
    elapsed = new.request_ms - old.request_ms
    return {
        "busy_pct": round(min(100.0, rate(new.busy_ms, old.busy_ms, seconds) / 10), 2),
        "queue_depth": round(rate(new.weighted_ms, old.weighted_ms, seconds) / 1000, 3),
        "await_ms": round(elapsed / requests, 2) if requests > 0 and elapsed >= 0 else None,
        "read_bps": round(rate(new.read_bytes, old.read_bytes, seconds), 1),
        "write_bps": round(rate(new.write_bytes, old.write_bytes, seconds), 1),
    }


def rate(new: int, old: int, seconds: float) -> float:
    """Per-second rate; a counter that went backwards (reset, wrap) reads as 0."""
    if seconds <= 0 or new < old:
        return 0.0
    return (new - old) / seconds


@final
class Proc:
    def __init__(  # noqa: PLR0913 - optional subsystem monitors injected for testing
        self,
        root: Path,
        sys_net: Path | None = None,
        attestations: AttestationScanner | None = None,
        net_fetch: NetworkFetchMonitor | None = None,
        *,
        cgroup_cpu: CgroupCpuMonitor | None = None,
        sys_root: Path | None = None,
    ) -> None:
        self.root = root
        self.sys_net = sys_net
        self.attestations = attestations
        self.net_fetch = net_fetch
        self.cgroup_cpu = cgroup_cpu
        self.sys_root = sys_root

    def read(self, name: str) -> str:
        return (self.root / name).read_text(encoding="ascii", errors="replace")

    def counters(self) -> tuple[Counters, str]:
        stat = self.read("stat")
        busy, total = parse_cpu(stat)
        rx, tx = parse_net(self.read("net/dev"), self.sys_net)
        disks = disk_counters(self.read("diskstats"))
        cpu = next(line.split()[1:] for line in stat.splitlines() if line.startswith("cpu "))
        wait, steal = (int(cpu[i]) if len(cpu) > i else 0 for i in (4, 7))
        now_mono = time.monotonic()
        if self.cgroup_cpu is not None and self.cgroup_cpu.prev is None:
            self.cgroup_cpu.baseline(now_mono)
        return Counters(
            now_mono,
            busy,
            total,
            rx,
            tx,
            sum(d.read_bytes for d in disks.values()),
            sum(d.write_bytes for d in disks.values()),
            wait,
            steal,
            disks,
            parse_cpu_cores(stat),
        ), stat

    def _pressure_diagnostics(self) -> dict[str, object]:
        values: dict[str, object] = {}
        for resource in ("cpu", "io", "memory"):
            with contextlib.suppress(OSError, ValueError):
                for line in self.read(f"pressure/{resource}").splitlines():
                    kind, *fields = line.split()
                    if kind == "some" or (kind == "full" and resource == "io"):
                        avg = next((value for value in fields if value.startswith("avg10=")), None)
                        if avg is not None:
                            values[f"psi_{resource}_{kind}_pct"] = float(avg.split("=", 1)[1])
        return values

    def diagnostics(self, cur: Counters, prev: Counters) -> dict[str, object]:
        seconds = cur.at - prev.at
        span = cur.cpu_total - prev.cpu_total
        steal = cur.cpu_steal - prev.cpu_steal
        values: dict[str, object] = {}
        if span > 0:
            for field, ticks in (
                ("cpu_on_pct", cur.cpu_busy - prev.cpu_busy - steal),
                ("cpu_iowait_pct", cur.cpu_wait - prev.cpu_wait),
                ("cpu_steal_pct", steal),
            ):
                if ticks >= 0:
                    values[field] = round(min(100.0, 100 * ticks / span), 2)
        core_summary = summarize_cpu_cores(cur.cpu_cores, prev.cpu_cores)
        if core_summary is not None:
            values["cpu_max_core_pct"] = core_summary.max_core_pct
            values["cpu_busy_cores"] = core_summary.busy_cores
        thermal = read_cpu_temp_max_c(self.sys_root)
        if thermal is not None:
            values["cpu_temp_max_c"] = thermal.max_package_c
        values.update(self._pressure_diagnostics())
        values["devices"] = {
            name: disk_sample(cur.disks[name], prev.disks[name], seconds)
            for name in sorted(cur.disks.keys() & prev.disks.keys())[:16]
        }
        if self.net_fetch is not None:
            net_resources = self.net_fetch.sample(seconds, time.time())
            if net_resources is not None:
                values["net_resources"] = net_resources
        return values

    def sample(self, prev: Counters) -> tuple[dict[str, object], Counters]:
        cur, stat = self.counters()
        dt = cur.at - prev.at
        cpu_span = cur.cpu_total - prev.cpu_total
        cpu_pct = 100.0 * (cur.cpu_busy - prev.cpu_busy) / cpu_span if cpu_span > 0 else 0.0
        cpu_pct_rounded = round(min(max(cpu_pct, 0.0), 100.0), 2)
        cpu_count = count_cpus(stat)
        # Snapshot cgroup v2 cpu.stat immediately alongside /proc/stat before slower
        # nginx log tailing or /proc/<pid> attestation scans skew the interval.
        breakdown = (
            self.cgroup_cpu.sample(time.monotonic(), cpu_count, cpu_pct_rounded)
            if self.cgroup_cpu is not None
            else None
        )
        mem = parse_meminfo(self.read("meminfo"))
        mem_total = mem.get("MemTotal", 0)
        mem_avail = mem.get("MemAvailable", mem.get("MemFree", 0))
        swap_total = mem.get("SwapTotal", 0)
        load = self.read("loadavg").split()
        diag = self.diagnostics(cur, prev)
        values: dict[str, object] = {
            "cpu_pct": cpu_pct_rounded,
            "cpu_count": cpu_count,
            "load1": float(load[0]),
            "load5": float(load[1]),
            "load15": float(load[2]),
            "mem_total_bytes": mem_total,
            "mem_used_bytes": max(0, mem_total - mem_avail),
            "swap_total_bytes": swap_total,
            "swap_used_bytes": max(0, swap_total - mem.get("SwapFree", 0)),
            "net_rx_bps": round(rate(cur.net_rx, prev.net_rx, dt), 1),
            "net_tx_bps": round(rate(cur.net_tx, prev.net_tx, dt), 1),
            "disk_read_bps": round(rate(cur.disk_read, prev.disk_read, dt), 1),
            "disk_write_bps": round(rate(cur.disk_write, prev.disk_write, dt), 1),
            "uptime_s": float(self.read("uptime").split()[0]),
            "diagnostics": diag,
        }
        attestation: dict[str, object] | None = None
        if self.attestations is not None:
            attestation = self.attestations.scan(
                cpu_span, cast("float", values["uptime_s"]), time.time()
            )
            if attestation is not None:
                values["attestation"] = attestation
        if breakdown is not None:
            diag["cpu_ci_jobs_pct"] = breakdown.ci_jobs_pct
            diag["cpu_attestation_pct"] = breakdown.attestation_pct
            diag["cpu_system_other_pct"] = breakdown.system_other_pct
            if attestation is not None:
                pid_pct = cast("float", attestation["cpu_pct"])
                attestation["cpu_pct"] = max(pid_pct, breakdown.attestation_pct)
        elif attestation is not None:
            diag["cpu_attestation_pct"] = cast("float", attestation["cpu_pct"])
        return values, cur


def read_runner_jobs(path: Path) -> dict[str, float | int]:
    """Read the dispatcher's last job observation, if available."""
    try:
        snapshot = cast("object", json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        return {}
    if not isinstance(snapshot, dict):
        return {}
    fields = cast("dict[str, object]", snapshot)
    count = fields.get("gh_jobs_running")
    observed = fields.get("updated_at")
    if (
        type(count) is int
        and 0 <= count <= 2**53 - 1
        and type(observed) in {int, float}
        and isinstance(observed, int | float)
        and 0 < observed <= time.time()
        and math.isfinite(observed)
    ):
        values: dict[str, float | int] = {"gh_jobs_running": count, "gh_jobs_updated_at": observed}
        cap = fields.get("cap")
        if type(cap) is int and 0 <= cap <= MAX_RUNNER_SLOTS:
            values.update(gh_runner_slots=cap, gh_runner_slots_updated_at=observed)
        return values
    return {}


def current_runner_jobs(directory: Path, now: float) -> dict[str, float | int]:
    """Prefer the dispatcher and fall back to the host process observer if it stalls."""
    dispatch = read_runner_jobs(directory / "host-load.json")
    values: dict[str, float | int] = {}
    cap = dispatch.get("gh_runner_slots")
    cap_at = dispatch.get("gh_runner_slots_updated_at")
    if cap is not None and cap_at is not None and 0 <= now - cap_at <= RUNNER_CAP_MAX_AGE_S:
        values.update(gh_runner_slots=cap, gh_runner_slots_updated_at=cap_at)
    for source in (dispatch, read_runner_jobs(directory / "runner-workers.json")):
        count = source.get("gh_jobs_running")
        observed = source.get("gh_jobs_updated_at")
        if (
            count is not None
            and observed is not None
            and 0 <= now - observed <= RUNNER_COUNT_MAX_AGE_S
        ):
            values.update(gh_jobs_running=count, gh_jobs_updated_at=observed)
            break
    return values


MAX_LANES = 16
SEED_COMPILE_MAX_S = 86400
LANE_NAME = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")


@dataclass(frozen=True)
class Lane:
    """One dispatcher lane: configured max slots and slots running a job now."""

    name: str
    max: int
    busy: int
    seed_mode: str | None = None
    seed_compile_s: int | None = None


SEED_MODES = frozenset({"warm", "cold", "leader", "elect", "nokey"})


def _lane(raw: object) -> Lane | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    name, most, busy = fields.get("name"), fields.get("max"), fields.get("busy")
    if (
        isinstance(name, str)
        and LANE_NAME.fullmatch(name)
        and type(most) is int
        and type(busy) is int
        and 0 <= most <= MAX_RUNNER_SLOTS
        and 0 <= busy <= MAX_RUNNER_SLOTS
    ):
        mode, secs = fields.get("seed_mode"), fields.get("seed_compile_s")
        return Lane(
            name,
            most,
            busy,
            mode if isinstance(mode, str) and mode in SEED_MODES else None,
            secs if type(secs) is int and 0 <= secs <= SEED_COMPILE_MAX_S else None,
        )
    return None


def read_runner_lanes(path: Path, now: float) -> dict[str, object]:
    """Per-lane capacity from the running dispatcher's config (written by the host observer).

    The host's real capacity is min(cap, sum of lane max): a runtime override can
    shrink a lane below what ``cap`` alone suggests.
    """
    try:
        snapshot = cast("object", json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        return {}
    if not isinstance(snapshot, dict):
        return {}
    fields = cast("dict[str, object]", snapshot)
    cap, observed, raw_lanes = fields.get("cap"), fields.get("updated_at"), fields.get("lanes")
    if (
        type(cap) is not int
        or not 0 <= cap <= MAX_RUNNER_SLOTS
        or type(observed) not in {int, float}
        or not isinstance(observed, int | float)
        or not 0 <= now - observed <= RUNNER_COUNT_MAX_AGE_S
        or not isinstance(raw_lanes, list)
    ):
        return {}
    lanes = [lane for lane in map(_lane, cast("list[object]", raw_lanes)) if lane is not None]
    lanes = lanes[:MAX_LANES]
    return {
        "gh_runner_slots": min(cap, sum(lane.max for lane in lanes)),
        "gh_runner_slots_updated_at": observed,
        "gh_lanes": [
            {k: v for k, v in cast("dict[str, object]", asdict(lane)).items() if v is not None}
            for lane in lanes
        ],
    }


ATTESTATION_MARK = "worker-attestation"
PAIRED_WORKER_MARK = "/forge-ci-paired-worker-"
REMOTE_GATE_MARK = "/soldr-dist/state/gates/"
MAX_ATTESTATION_REQUESTS = 64
MAX_SAFE_INT = (1 << 53) - 1
MAX_COMMAND_CHARS = 160
MAX_OUTPUT_LINE_CHARS = 240
MAX_ACTIVE_TAIL_LINES = 40
MAX_RECENT_TAIL_LINES = 24
MAX_RECENT_ATTESTATIONS = 6
ATTESTATION_SNAPSHOT_DIR = Path("/run/forge-attestation")
ATTESTATION_SNAPSHOT_MAX_AGE_S = 120.0
ATTESTATION_IDLE_METADATA_MAX_AGE_S = 86_400.0
NEW_PROCESS_GRACE_S = 0.5
MIN_SESSION_MATCH_LEN = 8
CRATE_FLAG = re.compile(r"(?:^|\s)(?:-p|--package)[ =]([A-Za-z0-9_.-]{1,64})")
RUSTC_CRATE_FLAG = re.compile(r"(?:^|\s)--crate-name[ =]([A-Za-z0-9_.-]{1,64})")
SAFE_IDENT = re.compile(r"^[A-Za-z0-9_.:-]{1,80}$")
SAFE_SHORT = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
SAFE_TARGET = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")
SAFE_REPO = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
SAFE_BRANCH = re.compile(r"^[A-Za-z0-9_./:+@-]{1,128}$")
SAFE_COMMIT = re.compile(r"^[0-9a-fA-F]{7,64}$")
ANSI_ESCAPE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
SECRET_ASSIGN = re.compile(
    r"\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|GRANT_KEY)[A-Za-z0-9_]*)=([^\s'\"]+)",
    re.IGNORECASE,
)
SECRET_BEARER = re.compile(r"\b(Bearer|Basic)\s+\S+", re.IGNORECASE)
SECRET_TOKEN = re.compile(
    r"\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{8,}|eyJ[A-Za-z0-9_-]{12,})\b"
)
VALID_STAGES = frozenset(
    {
        "lock",
        "prepare",
        "command",
        "postprocess",
        "publish",
        "setup",
        "dylint",
        "gate",
        "verify",
        "return",
    }
)
GATE_STAGE_TAG = re.compile(r"^\[([a-z0-9_-]+)\]\s")
GATE_UNIT_RE = re.compile(r"^soldr-gate-.*\.service$")


def scrub_output_text(raw: str) -> str:
    """Strip ANSI codes and redact credentials from a single output line."""
    text = ANSI_ESCAPE.sub("", raw).replace("\t", " ")
    text = "".join(ch for ch in text if ch >= " " or ch == " ").rstrip()
    if not text:
        return ""
    if "-----BEGIN " in text and "PRIVATE KEY-----" in text:
        return "[REDACTED PRIVATE KEY]"
    text = SECRET_BEARER.sub(r"\1 [REDACTED]", text)
    text = SECRET_ASSIGN.sub(r"\1=[REDACTED]", text)
    text = SECRET_TOKEN.sub("[REDACTED]", text)
    return text if len(text) <= MAX_OUTPUT_LINE_CHARS else text[: MAX_OUTPUT_LINE_CHARS - 1] + "…"


@dataclass(frozen=True)
class Task:
    """One process from ``/proc/<pid>/stat``."""

    pid: int
    ppid: int
    comm: str
    ticks: int  # utime + stime
    start: int  # clock ticks after boot


def parse_task(pid: int, stat: str) -> Task | None:
    """Parse ``/proc/<pid>/stat``; ``comm`` may contain spaces and parentheses."""
    left, right = stat.find("("), stat.rfind(")")
    if left < 0 or right < left:
        return None
    rest = stat[right + 2 :].split()
    if len(rest) < 20:  # noqa: PLR2004 - starttime is field 22
        return None
    try:
        return Task(
            pid, int(rest[1]), stat[left + 1 : right], int(rest[11]) + int(rest[12]), int(rest[19])
        )
    except ValueError:
        return None


def is_attestation_server(argv: list[str]) -> bool:
    """A paired worker's ``soldr remote serve`` (the attestation entry point)."""
    return (
        bool(argv)
        and "remote" in argv
        and "serve" in argv
        and (
            ATTESTATION_MARK in argv[0]
            or PAIRED_WORKER_MARK in argv[0]
            or "--forge-key-file" in argv
        )
    )


def is_remote_gate_worker(argv: list[str]) -> bool:
    """A Dell remote-gate Python worker executing under ``/var/lib/soldr-dist/state/gates``."""
    if len(argv) < 3:  # noqa: PLR2004
        return False
    exe = argv[0].rsplit("/", 1)[-1]
    if not exe.startswith("python"):
        return False
    return any(REMOTE_GATE_MARK in arg and arg.endswith("/worker.py") for arg in argv[1:3])


def short_command(argv: list[str]) -> str:
    """``/long/path/soldr cargo clippy -p clud`` -> ``soldr cargo clippy -p clud``."""
    if not argv:
        return ""
    text = " ".join([argv[0].rsplit("/", 1)[-1], *argv[1:]])
    return text if len(text) <= MAX_COMMAND_CHARS else text[: MAX_COMMAND_CHARS - 1] + "\u2026"


def subtree(task: Task, children: dict[int, list[Task]]) -> list[Task]:
    out: list[Task] = []
    stack = [task]
    while stack:
        node = stack.pop()
        out.append(node)
        stack.extend(children.get(node.pid, []))
    return out


def share(ticks: int, span: int) -> float:
    """Ticks as a percent of host-wide CPU time over ``span`` ticks."""
    return round(min(100.0, 100.0 * ticks / span), 2) if span > 0 else 0.0


def _read_json_object(path: Path) -> dict[str, object] | None:
    try:
        raw = cast("object", json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        return None
    return cast("dict[str, object]", raw) if isinstance(raw, dict) else None


def _nonneg_int(value: object, ceiling: int = 86_400_000) -> int | None:
    if type(value) is int and 0 <= value <= ceiling:
        return value
    return None


def _parse_tail(raw: object, limit: int) -> list[dict[str, object]]:
    if not isinstance(raw, list):
        return []
    lines: list[dict[str, object]] = []
    for item in cast("list[object]", raw)[-limit:]:
        if not isinstance(item, dict):
            continue
        fields = cast("dict[str, object]", item)
        stream = fields.get("stream")
        text = fields.get("text")
        if stream not in {"stdout", "stderr"} or not isinstance(text, str):
            continue
        clean = scrub_output_text(text)
        if not clean:
            continue
        entry: dict[str, object] = {"stream": stream, "text": clean}
        t_ms = _nonneg_int(fields.get("t_ms"))
        if t_ms is not None:
            entry["t_ms"] = t_ms
        lines.append(entry)
    return lines


def _parse_timings(raw: object) -> dict[str, int] | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    timings: dict[str, int] = {}
    for key in (
        "lock_ms",
        "preparation_ms",
        "command_ms",
        "postprocessing_ms",
        "worker_ms",
        "publication_ms",
    ):
        val = _nonneg_int(fields.get(key))
        if val is not None:
            timings[key] = val
    return timings or None


def _parse_pipeline_health(snapshot: dict[str, object]) -> dict[str, object] | None:
    raw = snapshot.get("pipeline")
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    health: dict[str, object] = {}
    version = snapshot.get("worker_version")
    if isinstance(version, str) and 0 < len(version) <= 64:  # noqa: PLR2004
        health["worker_version"] = version
    if isinstance(fields.get("stats_configured"), bool):
        health["stats_configured"] = fields["stats_configured"]
    origin = fields.get("stats_origin")
    if isinstance(origin, str) and 0 < len(origin) <= 128:  # noqa: PLR2004
        health["stats_origin"] = origin
    pending = _nonneg_int(fields.get("outbox_pending"), 65536)
    if pending is not None:
        health["outbox_pending"] = pending
    ok_ms = _nonneg_int(fields.get("last_delivery_ok_unix_ms"), MAX_SAFE_INT)
    if ok_ms is not None and ok_ms > 0:
        health["last_delivery_ok_at"] = round(ok_ms / 1000.0, 3)
    err = fields.get("last_delivery_error")
    if isinstance(err, str) and err.strip():
        health["last_delivery_error"] = scrub_output_text(err)[:200]
    return health or None


def _parse_artifact_meta(fields: dict[str, object]) -> dict[str, object | None]:
    repo_raw = fields.get("repo")
    repo = repo_raw if isinstance(repo_raw, str) and SAFE_REPO.fullmatch(repo_raw) else None
    branch_raw = fields.get("branch")
    branch = (
        branch_raw if isinstance(branch_raw, str) and SAFE_BRANCH.fullmatch(branch_raw) else None
    )
    commit_raw = fields.get("commit")
    commit = (
        commit_raw if isinstance(commit_raw, str) and SAFE_COMMIT.fullmatch(commit_raw) else None
    )
    slot = _nonneg_int(fields.get("slot"), 1024)
    return {"repo": repo, "branch": branch, "commit": commit, "slot": slot}


def _parse_one_active(
    fields: dict[str, object], now: float, default_kind: str
) -> dict[str, object] | None:
    session = fields.get("session")
    if not isinstance(session, str) or not SAFE_IDENT.fullmatch(session):
        return None
    action_raw = fields.get("action")
    action = (
        action_raw
        if isinstance(action_raw, str) and SAFE_SHORT.fullmatch(action_raw)
        else "attestation"
    )
    crate_raw = fields.get("crate_name", fields.get("crate"))
    crate = crate_raw if isinstance(crate_raw, str) and SAFE_SHORT.fullmatch(crate_raw) else None
    target_raw = fields.get("target")
    target = (
        target_raw if isinstance(target_raw, str) and SAFE_TARGET.fullmatch(target_raw) else None
    )
    started_ms = _nonneg_int(fields.get("started_unix_ms"), MAX_SAFE_INT)
    started_at = round(started_ms / 1000.0, 3) if started_ms else None
    elapsed_s = round(max(0.0, now - started_at), 1) if started_at else 0.0
    stage_raw = fields.get("stage")
    stage = stage_raw if isinstance(stage_raw, str) and stage_raw in VALID_STAGES else None
    stage_ms = _nonneg_int(fields.get("stage_started_unix_ms"), MAX_SAFE_INT)
    cmd_raw = fields.get("command")
    command = (
        scrub_output_text(cmd_raw)[:MAX_COMMAND_CHARS]
        if isinstance(cmd_raw, str) and cmd_raw.strip()
        else f"soldr {action}" + (f" -p {crate}" if crate else "")
    )
    optional: dict[str, object | None] = {
        **_parse_artifact_meta(fields),
        "target": target,
        "stage": stage,
        "stage_elapsed_s": round(max(0.0, now - stage_ms / 1000.0), 1) if stage_ms else None,
        "started_at": started_at,
        "timings": _parse_timings(fields),
        "output_lines_total": _nonneg_int(fields.get("output_lines_total"), MAX_SAFE_INT),
        "output_truncated": fields["output_truncated"]
        if isinstance(fields.get("output_truncated"), bool)
        else None,
        "output_tail": _parse_tail(fields.get("output_tail"), MAX_ACTIVE_TAIL_LINES) or None,
    }
    return {
        "command": command,
        "crate": crate,
        "elapsed_s": elapsed_s,
        "cpu_pct": 0.0,
        "session": session,
        "kind": default_kind,
        "action": action,
        **{key: value for key, value in optional.items() if value is not None},
    }


def _parse_snapshot_active(
    snapshot: dict[str, object], now: float, default_kind: str
) -> list[dict[str, object]]:
    raw_active = snapshot.get("active")
    if not isinstance(raw_active, list):
        return []
    out: list[dict[str, object]] = []
    for item in cast("list[object]", raw_active)[:MAX_ATTESTATION_REQUESTS]:
        if isinstance(item, dict):
            parsed = _parse_one_active(cast("dict[str, object]", item), now, default_kind)
            if parsed is not None:
                out.append(parsed)
    return out


def _parse_snapshot_recent(
    snapshot: dict[str, object], default_kind: str
) -> list[dict[str, object]]:
    raw_recent = snapshot.get("recent")
    if not isinstance(raw_recent, list):
        return []
    out: list[dict[str, object]] = []
    for item in cast("list[object]", raw_recent)[:MAX_RECENT_ATTESTATIONS]:
        if not isinstance(item, dict):
            continue
        fields = cast("dict[str, object]", item)
        session = fields.get("session")
        action = fields.get("action")
        exit_code = fields.get("exit_code")
        started_ms = _nonneg_int(fields.get("started_unix_ms"), MAX_SAFE_INT)
        finished_ms = _nonneg_int(fields.get("finished_unix_ms"), MAX_SAFE_INT)
        if (
            not isinstance(session, str)
            or not SAFE_IDENT.fullmatch(session)
            or not isinstance(action, str)
            or not SAFE_SHORT.fullmatch(action)
            or type(exit_code) is not int
            or not -255 <= exit_code <= 255  # noqa: PLR2004
            or not started_ms
            or not finished_ms
        ):
            continue
        crate_raw = fields.get("crate_name", fields.get("crate"))
        crate = (
            crate_raw if isinstance(crate_raw, str) and SAFE_SHORT.fullmatch(crate_raw) else None
        )
        target_raw = fields.get("target")
        target = (
            target_raw
            if isinstance(target_raw, str) and SAFE_TARGET.fullmatch(target_raw)
            else None
        )
        meta = _parse_artifact_meta(fields)
        entry: dict[str, object] = {
            "session": session,
            "kind": default_kind,
            "action": action,
            "crate": crate,
            "target": target,
            **{key: value for key, value in meta.items() if value is not None},
            "exit_code": exit_code,
            "started_at": round(started_ms / 1000.0, 3),
            "finished_at": round(finished_ms / 1000.0, 3),
            "output_lines_total": _nonneg_int(fields.get("output_lines_total"), MAX_SAFE_INT) or 0,
            "output_truncated": fields.get("output_truncated") is True,
            "output_tail": _parse_tail(fields.get("output_tail"), MAX_RECENT_TAIL_LINES),
        }
        timings = _parse_timings(fields.get("timing"))
        if timings is not None:
            entry["timings"] = timings
        out.append(entry)
    return out


def _gate_label_from_argv(argv: list[str]) -> tuple[str, str | None, str | None]:
    """Extract display-safe session id, crate hint, and commit from a remote-gate worker argv."""
    for arg in argv[1:]:
        if REMOTE_GATE_MARK in arg and arg.endswith("/worker.py"):
            tail = arg.split(REMOTE_GATE_MARK, 1)[1]
            parts = tail.split("/")
            if len(parts) >= 2:  # noqa: PLR2004
                slug, raw_commit = parts[0], parts[1]
                commit_short = raw_commit[:12]
                commit = raw_commit if SAFE_COMMIT.fullmatch(raw_commit) else None
                repo = slug.removeprefix("--github-com-").rsplit("-", 1)[0]
                crate = repo.rsplit("-", 1)[-1] if repo else None
                crate_safe = crate if crate and SAFE_SHORT.fullmatch(crate) else None
                session = (
                    f"gate-{commit_short}"
                    if SAFE_IDENT.fullmatch(f"gate-{commit_short}")
                    else "gate"
                )
                return session, crate_safe, commit
    return "gate", None, None


class RequestKind(StrEnum):
    """Origin of an active attestation request on the host."""

    PAIRED = "paired"
    GATE = "gate"


@dataclass(frozen=True, slots=True)
class DaemonCpuSample:
    """Daemon and broker process sets discovered during one attestation scan."""

    paired_pids: frozenset[int]
    gate_pids: frozenset[int]

    @property
    def all_pids(self) -> frozenset[int]:
        return self.paired_pids | self.gate_pids


@dataclass(frozen=True, slots=True)
class PairedProcCollection:
    """Direct paired-worker requests plus broker/daemon plumbing subtrees."""

    requests: list[dict[str, object]]
    direct_request_pids: frozenset[int]
    broker_pids: frozenset[int]


def _is_paired_argv(argv: list[str]) -> bool:
    return any(PAIRED_WORKER_MARK in arg or ATTESTATION_MARK in arg for arg in argv)


def _is_gate_argv(argv: list[str]) -> bool:
    return any(REMOTE_GATE_MARK in arg for arg in argv)


def _normalize_crate_name(name: str) -> str:
    return name.replace("-", "_").lower()


def _crate_from_argv(argv: list[str]) -> str | None:
    joined = " ".join(argv)
    rustc_match = RUSTC_CRATE_FLAG.search(joined)
    if rustc_match is not None:
        return rustc_match.group(1)
    cargo_match = CRATE_FLAG.search(joined)
    if cargo_match is not None:
        return cargo_match.group(1)
    return None


def _match_request_index(argv: list[str], requests: list[dict[str, object]]) -> int | None:
    """Match a daemon compile process back to a unique active request by session or crate."""
    session_matches: list[int] = []
    for idx, req in enumerate(requests):
        session = req.get("session")
        if (
            isinstance(session, str)
            and len(session) >= MIN_SESSION_MATCH_LEN
            and any(session in arg for arg in argv)
        ):
            session_matches.append(idx)
    if len(session_matches) == 1:
        return session_matches[0]

    crate = _crate_from_argv(argv)
    if crate is not None:
        norm = _normalize_crate_name(crate)
        crate_matches = [
            idx
            for idx, req in enumerate(requests)
            if isinstance(req.get("crate"), str)
            and _normalize_crate_name(cast("str", req["crate"])) == norm
        ]
        if len(crate_matches) == 1:
            return crate_matches[0]
    return None


@final
class AttestationScanner:
    """Find paired-worker and remote-gate attestation requests in the host process tree.

    Needs the host PID namespace (``docker run --pid host``). A paired-worker
    request is a live direct child of a paired ``soldr remote serve``; its CPU
    is its whole subtree. Compiles the shared soldr-daemon runs for a paired
    worker count toward the attestation total and are attributed back to active
    paired requests. When live snapshot files are mounted under
    ``snapshot_dir``, they enrich active requests with exact session IDs,
    pipeline stages, outbox health, recent completions, and scrubbed
    stdout/stderr tails.
    """

    def __init__(self, root: Path, hz: int = 100, snapshot_dir: Path | None = None) -> None:
        self.root = root
        self.hz = hz
        self.snapshot_dir = snapshot_dir
        self.prev: dict[tuple[int, int], int] = {}
        self.prev_uptime_s: float | None = None

    def argv(self, pid: int) -> list[str]:
        try:
            raw = (self.root / str(pid) / "cmdline").read_bytes()
        except OSError:
            return []
        return [part.decode("utf-8", "replace") for part in raw.split(b"\0") if part]

    def tasks(self) -> dict[int, Task]:
        tasks: dict[int, Task] = {}
        try:
            entries = [e for e in self.root.iterdir() if e.name.isdigit()]
        except OSError:
            return tasks
        for entry in entries:
            try:
                stat = (entry / "stat").read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            task = parse_task(int(entry.name), stat)
            if task is not None:
                tasks[task.pid] = task
        return tasks

    def delta(self, task: Task) -> int:
        """CPU ticks since the previous scan; newly spawned processes count their own ticks."""
        old = self.prev.get((task.pid, task.start))
        if old is not None:
            return max(0, task.ticks - old)
        if (
            self.prev_uptime_s is not None
            and task.start / self.hz >= self.prev_uptime_s - NEW_PROCESS_GRACE_S
        ):
            return max(0, task.ticks)
        return 0

    def request(self, top: Task, tree: list[Task], uptime_s: float, span: int) -> dict[str, object]:
        command = short_command(self.argv(top.pid))
        crate = CRATE_FLAG.search(command)
        return {
            "command": command,
            "crate": crate.group(1) if crate else None,
            "elapsed_s": round(max(0.0, uptime_s - top.start / self.hz), 1),
            "cpu_pct": share(sum(self.delta(t) for t in tree), span),
        }

    def _collect_daemon_cpu(
        self,
        tasks: dict[int, Task],
        children: dict[int, list[Task]],
        server_pids: frozenset[int] | None = None,
        broker_pids: frozenset[int] | None = None,
    ) -> DaemonCpuSample:
        """Identify soldr-daemon and broker processes executing paired-worker or gate compiles."""
        known_servers = server_pids or frozenset()
        known_brokers = broker_pids or frozenset()
        paired_pids: set[int] = set(known_brokers)
        gate_pids: set[int] = set()
        paired_ancestors = known_servers | known_brokers
        for daemon in (t for t in tasks.values() if t.comm.startswith("soldr-daemon")):
            daemon_tree = subtree(daemon, children)
            daemon_argv = self.argv(daemon.pid)
            if (
                daemon.pid in known_brokers
                or daemon.ppid in paired_ancestors
                or _is_paired_argv(daemon_argv)
            ):
                paired_pids.update(t.pid for t in daemon_tree)
                continue
            if _is_gate_argv(daemon_argv):
                gate_pids.update(t.pid for t in daemon_tree)
                continue
            matched_paired = False
            matched_gate = False
            for task in daemon_tree[1:]:
                task_argv = self.argv(task.pid)
                if _is_paired_argv(task_argv):
                    matched_paired = True
                    paired_pids.update(t.pid for t in subtree(task, children))
                elif _is_gate_argv(task_argv):
                    matched_gate = True
                    gate_pids.update(t.pid for t in subtree(task, children))
            if matched_paired:
                paired_pids.add(daemon.pid)
            elif matched_gate:
                gate_pids.add(daemon.pid)
        return DaemonCpuSample(
            paired_pids=frozenset(paired_pids),
            gate_pids=frozenset(gate_pids),
        )

    def daemon_compiles(self, tasks: dict[int, Task], children: dict[int, list[Task]]) -> set[int]:
        """Processes under a soldr-daemon (and the daemon itself) for a paired worker or gate."""
        return set(self._collect_daemon_cpu(tasks, children).all_pids)

    def _fresh_snapshot(
        self,
        name: str,
        now: float,
        *,
        max_age_s: float = ATTESTATION_SNAPSHOT_MAX_AGE_S,
    ) -> dict[str, object] | None:
        if self.snapshot_dir is None:
            return None
        snap = _read_json_object(self.snapshot_dir / name)
        if snap is None:
            return None
        observed_ms = _nonneg_int(snap.get("observed_unix_ms"), MAX_SAFE_INT)
        if observed_ms is None:
            return None
        age_s = now - observed_ms / 1000.0
        if age_s < -30.0 or age_s > max_age_s:  # noqa: PLR2004
            return None
        return snap

    def _collect_proc_paired(
        self,
        servers: list[Task],
        children: dict[int, list[Task]],
        counted: set[int],
        uptime_s: float,
        cpu_span: int,
    ) -> PairedProcCollection:
        requests: list[dict[str, object]] = []
        direct_pids: set[int] = set()
        broker_pids: set[int] = set()
        for server in servers:
            for top in children.get(server.pid, []):
                # Broker and daemon children are plumbing, not direct requests, but their
                # subtrees execute the actual compiler work and must be accounted for.
                if top.comm.startswith(("soldr-broker", "soldr-daemon")):
                    tree = subtree(top, children)
                    pids = {t.pid for t in tree}
                    counted.update(pids)
                    broker_pids.update(pids)
                    continue
                if not self.argv(top.pid):
                    continue
                tree = subtree(top, children)
                pids = {t.pid for t in tree}
                counted.update(pids)
                direct_pids.update(pids)
                requests.append(self.request(top, tree, uptime_s, cpu_span))
        return PairedProcCollection(
            requests=requests,
            direct_request_pids=frozenset(direct_pids),
            broker_pids=frozenset(broker_pids),
        )

    def _collect_proc_gates(
        self,
        gates: list[Task],
        children: dict[int, list[Task]],
        counted: set[int],
        uptime_s: float,
        cpu_span: int,
    ) -> list[dict[str, object]]:
        requests: list[dict[str, object]] = []
        for gate in gates:
            tree = subtree(gate, children)
            counted.update(t.pid for t in tree)
            argv = self.argv(gate.pid)
            session_id, crate, commit = _gate_label_from_argv(argv)
            req: dict[str, object] = {
                "command": short_command(argv),
                "crate": crate,
                "elapsed_s": round(max(0.0, uptime_s - gate.start / self.hz), 1),
                "cpu_pct": share(sum(self.delta(t) for t in tree), cpu_span),
                "session": session_id,
                "kind": RequestKind.GATE.value,
                "action": "remote-gate",
            }
            if commit is not None:
                req["commit"] = commit
            requests.append(req)
        return requests

    def _attribute_daemon_cpu(
        self,
        daemon_pids: frozenset[int],
        tasks: dict[int, Task],
        requests: list[dict[str, object]],
        cpu_span: int,
    ) -> None:
        if not requests or not daemon_pids or cpu_span <= 0:
            return
        per_request_ticks = [0.0] * len(requests)
        unmatched_ticks = 0
        for pid in daemon_pids:
            task = tasks.get(pid)
            if task is None:
                continue
            ticks = self.delta(task)
            if ticks <= 0:
                continue
            idx = _match_request_index(self.argv(pid), requests)
            if idx is not None:
                per_request_ticks[idx] += ticks
            else:
                unmatched_ticks += ticks
        if unmatched_ticks > 0:
            even_share = unmatched_ticks / len(requests)
            for idx in range(len(requests)):
                per_request_ticks[idx] += even_share
        for req, extra_ticks in zip(requests, per_request_ticks, strict=True):
            if extra_ticks <= 0.0:
                continue
            base_pct = cast("float", req["cpu_pct"])
            extra_pct = 100.0 * extra_ticks / cpu_span
            req["cpu_pct"] = round(min(100.0, base_pct + extra_pct), 2)

    def scan(self, cpu_span: int, uptime_s: float, now: float) -> dict[str, object] | None:
        """Snapshot, or ``None`` when this host runs no attestation worker or gate.

        ``cpu_span`` is the host-wide CPU tick delta since the previous scan,
        so CPU percentages share the scale of ``cpu_pct``.
        """
        tasks = self.tasks()
        children: dict[int, list[Task]] = {}
        for task in tasks.values():
            children.setdefault(task.ppid, []).append(task)
        servers = [
            t
            for t in tasks.values()
            if t.comm.startswith("soldr") and is_attestation_server(self.argv(t.pid))
        ]
        gates = [t for t in tasks.values() if is_remote_gate_worker(self.argv(t.pid))]
        paired_snap = self._fresh_snapshot("paired-worker.json", now)
        gate_snap = self._fresh_snapshot("remote-gates.json", now)
        if not servers and not gates and paired_snap is None and gate_snap is None:
            self.prev = {}
            self.prev_uptime_s = None
            return None

        server_pids = frozenset(s.pid for s in servers)
        counted = set(server_pids)
        paired_proc = self._collect_proc_paired(servers, children, counted, uptime_s, cpu_span)
        daemon_cpu = self._collect_daemon_cpu(tasks, children, server_pids, paired_proc.broker_pids)
        counted.update(daemon_cpu.all_pids)
        proc_gates = self._collect_proc_gates(gates, children, counted, uptime_s, cpu_span)
        gate_direct_pids = frozenset(t.pid for g in gates for t in subtree(g, children))

        paired_requests = _merge_requests(
            paired_proc.requests, paired_snap, now, RequestKind.PAIRED
        )
        gate_requests = _merge_requests(proc_gates, gate_snap, now, RequestKind.GATE)
        self._attribute_daemon_cpu(
            daemon_cpu.paired_pids - paired_proc.direct_request_pids,
            tasks,
            paired_requests,
            cpu_span,
        )
        self._attribute_daemon_cpu(
            daemon_cpu.gate_pids - gate_direct_pids,
            tasks,
            gate_requests,
            cpu_span,
        )
        requests = [*paired_requests, *gate_requests]

        total = sum(self.delta(tasks[pid]) for pid in counted if pid in tasks)
        self.prev = {(t.pid, t.start): t.ticks for t in tasks.values()}
        self.prev_uptime_s = uptime_s
        requests.sort(key=lambda r: cast("float", r["elapsed_s"]), reverse=True)
        result: dict[str, object] = {
            "running": len(requests),
            "cpu_pct": share(total, cpu_span),
            "requests": requests[:MAX_ATTESTATION_REQUESTS],
            "observed_at": now,
        }
        paired_meta_snap = (
            paired_snap
            if paired_snap is not None
            else (
                self._fresh_snapshot(
                    "paired-worker.json", now, max_age_s=ATTESTATION_IDLE_METADATA_MAX_AGE_S
                )
                if servers
                else None
            )
        )
        pipeline = (
            _parse_pipeline_health(paired_meta_snap) if paired_meta_snap is not None else None
        )
        if pipeline is not None:
            result["pipeline"] = pipeline
        recent = _collect_recent_snapshots(paired_meta_snap, gate_snap)
        if recent:
            result["recent"] = recent
        return result


def _collect_recent_snapshots(
    paired_snap: dict[str, object] | None, gate_snap: dict[str, object] | None
) -> list[dict[str, object]]:
    recent: list[dict[str, object]] = []
    if paired_snap is not None:
        recent.extend(_parse_snapshot_recent(paired_snap, RequestKind.PAIRED.value))
    if gate_snap is not None:
        recent.extend(_parse_snapshot_recent(gate_snap, RequestKind.GATE.value))
    recent.sort(key=lambda item: cast("float", item["finished_at"]), reverse=True)
    return recent[:MAX_RECENT_ATTESTATIONS]


def _merge_requests(
    proc_requests: list[dict[str, object]],
    snapshot: dict[str, object] | None,
    now: float,
    kind: RequestKind,
) -> list[dict[str, object]]:
    """Combine live snapshot metadata with /proc CPU accounting."""
    if snapshot is None:
        return list(proc_requests)
    snap_requests = _parse_snapshot_active(snapshot, now, kind.value)
    if not snap_requests:
        return list(proc_requests)
    if len(proc_requests) == 1 and len(snap_requests) == 1:
        merged = dict(snap_requests[0])
        merged["cpu_pct"] = proc_requests[0]["cpu_pct"]
        if not merged.get("command") or merged["command"] == f"soldr {merged.get('action', '')}":
            merged["command"] = proc_requests[0]["command"]
        return [merged]
    by_session = {
        cast("str", req["session"]): req
        for req in proc_requests
        if isinstance(req.get("session"), str)
    }
    used: set[str] = set()
    merged_list: list[dict[str, object]] = []
    for item in snap_requests:
        session = cast("str", item["session"])
        matched = by_session.get(session)
        if matched is not None:
            used.add(session)
            combined = dict(item)
            combined["cpu_pct"] = matched["cpu_pct"]
            merged_list.append(combined)
        else:
            merged_list.append(item)
    for req in proc_requests:
        sid = req.get("session")
        if isinstance(sid, str) and sid in used:
            continue
        if kind is RequestKind.PAIRED and snap_requests:
            continue
        merged_list.append(req)
    return merged_list


HARDWARE_EVERY_S = 300.0
BTRFS_PROFILES = (
    "raid1c4",
    "raid1c3",
    "raid10",
    "raid1",
    "raid0",
    "raid5",
    "raid6",
    "dup",
    "single",
)
MAX_MOUNTS_PER_DISK = 8
MIN_DISK_BYTES = 64 << 20  # cloud config drives (a few hundred KB) are not storage


@dataclass(frozen=True)
class CpuInfo:
    model: str
    sockets: int
    cores: int  # physical cores, all sockets
    threads: int  # logical CPUs


@dataclass(frozen=True)
class BlockDevice:
    name: str
    model: str
    size_bytes: int
    kind: str  # "nvme" | "ssd" | "hdd" | "virtual"
    labels: tuple[str, ...]
    mounts: tuple[str, ...]


@dataclass(frozen=True)
class Filesystem:
    type: str
    label: str
    profile: str
    disks: tuple[str, ...]


@dataclass(frozen=True)
class Hardware:
    """Static description of the machine; sent every few minutes, not every sample."""

    cpu: CpuInfo
    mem_total_bytes: int
    disks: tuple[BlockDevice, ...]
    filesystems: tuple[Filesystem, ...]

    def to_wire(self) -> dict[str, object]:
        return {
            "cpu": asdict(self.cpu),
            "mem_total_bytes": self.mem_total_bytes,
            "disks": [
                {**asdict(d), "labels": list(d.labels), "mounts": list(d.mounts)}
                for d in self.disks
            ],
            "filesystems": [{**asdict(f), "disks": list(f.disks)} for f in self.filesystems],
        }


def parse_cpuinfo(text: str) -> CpuInfo:
    threads = 0
    model = ""
    sockets: set[str] = set()
    cores: set[tuple[str, str]] = set()
    for block in re.split(r"\n\s*\n", text):
        fields: dict[str, str] = {}
        for line in block.splitlines():
            key, sep, value = line.partition(":")
            if sep:
                fields[key.strip()] = value.strip()
        if "processor" not in fields:
            continue
        threads += 1
        model = model or fields.get("model name", fields.get("Processor", ""))
        socket = fields.get("physical id", "0")
        sockets.add(socket)
        if "core id" in fields:
            cores.add((socket, fields["core id"]))
    return CpuInfo(model[:120], max(1, len(sockets)), len(cores) or threads, max(1, threads))


def _read(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""


def _parents(sys_block: Path) -> dict[str, str]:
    """Map every whole disk and its partitions to the whole disk's name."""
    out: dict[str, str] = {}
    with contextlib.suppress(OSError):
        for disk in sys_block.iterdir():
            if not WHOLE_DISK.fullmatch(disk.name):
                continue
            out[disk.name] = disk.name
            with contextlib.suppress(OSError):
                for child in disk.iterdir():
                    if (child / "partition").exists():
                        out[child.name] = disk.name
    return out


def _labels(labels_dir: Path, parents: dict[str, str]) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    with contextlib.suppress(OSError):
        for link in sorted(labels_dir.iterdir()):
            with contextlib.suppress(OSError):
                disk = parents.get(link.readlink().name)
                if disk is not None:
                    out.setdefault(disk, []).append(link.name[:64])
    return out


def _mounts(proc_root: Path, parents: dict[str, str]) -> dict[str, set[str]]:
    text = _read(proc_root / "1" / "mounts") or _read(proc_root / "mounts")
    out: dict[str, set[str]] = {}
    for line in text.splitlines():
        fields = line.split()
        if len(fields) >= 2 and fields[0].startswith("/dev/"):  # noqa: PLR2004
            disk = parents.get(fields[0].removeprefix("/dev/"))
            if disk is not None:
                out.setdefault(disk, set()).add(fields[1].replace("\\040", " ")[:128])
    return out


def _kind(name: str, rotational: str) -> str:
    if name.startswith("nvme"):
        return "nvme"
    if name.startswith(("vd", "xvd")):
        return "virtual"
    return "hdd" if rotational == "1" else "ssd"


def _btrfs(sys_root: Path, parents: dict[str, str]) -> list[Filesystem]:
    out: list[Filesystem] = []
    with contextlib.suppress(OSError):
        for fs in sorted((sys_root / "fs" / "btrfs").iterdir()):
            devices = fs / "devices"
            if not devices.is_dir():
                continue
            with contextlib.suppress(OSError):
                disks = sorted({parents[d.name] for d in devices.iterdir() if d.name in parents})
                if not disks:
                    continue  # loop-backed images are not hardware
                data = fs / "allocation" / "data"
                profile = next((p for p in BTRFS_PROFILES if (data / p).is_dir()), "")
                out.append(Filesystem("btrfs", _read(fs / "label")[:64], profile, tuple(disks)))
    return out


def collect_hardware(proc_root: Path, sys_root: Path, labels_dir: Path) -> Hardware:
    """CPU, memory and physical disks from /proc and sysfs (loop, zram and dm skipped)."""
    sys_block = sys_root / "block"
    parents = _parents(sys_block)
    labels = _labels(labels_dir, parents)
    mounts = _mounts(proc_root, parents)
    disks: list[BlockDevice] = []
    for name in sorted(set(parents.values())):
        base = sys_block / name
        try:
            size = int(_read(base / "size") or "0") * SECTOR_BYTES
        except ValueError:
            size = 0
        if size < MIN_DISK_BYTES:
            continue
        disks.append(
            BlockDevice(
                name,
                _read(base / "device" / "model")[:64],
                size,
                _kind(name, _read(base / "queue" / "rotational")),
                tuple(labels.get(name, [])),
                tuple(sorted(mounts.get(name, set()))[:MAX_MOUNTS_PER_DISK]),
            )
        )
    return Hardware(
        parse_cpuinfo(_read(proc_root / "cpuinfo")),
        parse_meminfo(_read(proc_root / "meminfo")).get("MemTotal", 0),
        tuple(disks[:16]),
        tuple(_btrfs(sys_root, parents)[:8]),
    )


@final
class HardwareReporter:
    """Decides when the static hardware block rides along with a sample."""

    def __init__(
        self, proc_root: Path, sys_root: Path, labels_dir: Path, every_s: float = HARDWARE_EVERY_S
    ) -> None:
        self.paths = (proc_root, sys_root, labels_dir)
        self.every_s = every_s
        self.last_sent: float | None = None
        self.pending = False

    def due(self, now: float) -> dict[str, object] | None:
        """The hardware block when it should ride along with this sample."""
        self.pending = False
        if self.last_sent is not None and now - self.last_sent < self.every_s:
            return None
        try:
            wire = collect_hardware(*self.paths).to_wire()
        except (OSError, ValueError):
            return None
        self.pending = True
        return wire

    def attach(self, values: dict[str, object], now: float) -> None:
        wire = self.due(now)
        if wire is not None:
            values["hardware"] = wire

    def sent(self, now: float) -> None:
        """The last sample was accepted; if it carried hardware, wait before resending."""
        if self.pending:
            self.last_sent = now
            self.pending = False


def read_host_id(path: Path) -> str | None:
    """This host's own identity: the host's /etc/hostname, mounted read-only."""
    try:
        name = path.read_text(encoding="ascii").strip()
    except (OSError, UnicodeDecodeError):
        return None
    return name or None


def describe_failure(code: int) -> str:
    """A fixed log line per ingest failure: status only, never bodies or tokens."""
    if code == 401:  # noqa: PLR2004
        return "ingest rejected the token (401); check the token file"
    if code == 403:  # noqa: PLR2004
        return "ingest refused (403): token does not belong to claimed host"
    if code == 0:
        return "ingest failed: connection error"
    return f"ingest failed: HTTP {code}"


OPTIONAL_INGEST_FIELDS: frozenset[str] = frozenset(
    {
        "btrfs_layers",
        "disk_janitor",
        "deploy_mode",
        "fleet",
        "admin_jobs",
        "hardware",
        "attestation",
        "diagnostics",
        "gh_lanes",
        "gh_runner_slots",
        "gh_runner_slots_updated_at",
        "gh_jobs_running",
        "gh_jobs_updated_at",
    }
)
EXTRA_FORBIDDEN_COOLDOWN_S = 300.0
_MAX_ERROR_BODY_BYTES = 65536


def parse_extra_forbidden_fields(body: bytes) -> set[str]:
    """Extract top-level optional field names rejected with Pydantic extra_forbidden."""
    if not body:
        return set()
    try:
        parsed = cast(
            "object",
            json.loads(body[:_MAX_ERROR_BODY_BYTES].decode("utf-8", errors="replace")),
        )
    except ValueError:
        return set()
    if not isinstance(parsed, dict):
        return set()
    parsed_dict = cast("dict[str, object]", parsed)
    detail = parsed_dict.get("detail")
    if not isinstance(detail, list):
        return set()
    rejected: set[str] = set()
    for raw_entry in cast("list[object]", detail):
        if not isinstance(raw_entry, dict):
            continue
        entry = cast("dict[str, object]", raw_entry)
        if entry.get("type") != "extra_forbidden":
            continue
        raw_loc = entry.get("loc")
        if not isinstance(raw_loc, list) or not raw_loc:
            continue
        loc = cast("list[object]", raw_loc)
        field = loc[1] if len(loc) >= 2 and loc[0] == "body" else loc[0]  # noqa: PLR2004
        if isinstance(field, str) and field in OPTIONAL_INGEST_FIELDS:
            rejected.add(field)
    return rejected


@final
class IngestFieldFilter:
    """Temporarily suppresses optional fields rejected by an older ingest backend."""

    def __init__(self, cooldown_s: float = EXTRA_FORBIDDEN_COOLDOWN_S) -> None:
        self._cooldown_s = cooldown_s
        self._suppressed: dict[str, float] = {}

    def apply(self, values: dict[str, object], now_mono: float) -> dict[str, object]:
        expired = [name for name, retry_at in self._suppressed.items() if retry_at <= now_mono]
        for name in expired:
            del self._suppressed[name]
        if not self._suppressed:
            return values
        return {key: val for key, val in values.items() if key not in self._suppressed}

    def suppress(self, fields: set[str], now_mono: float) -> list[str]:
        retry_at = now_mono + self._cooldown_s
        newly_added: list[str] = []
        for field in sorted(fields & OPTIONAL_INGEST_FIELDS):
            if field not in self._suppressed:
                newly_added.append(field)
            self._suppressed[field] = retry_at
        return newly_added

    @property
    def active(self) -> frozenset[str]:
        return frozenset(self._suppressed)


def post_sample(
    url: str, token: str, values: dict[str, object], host: str | None = None
) -> tuple[int, bytes]:
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https" or not parts.hostname:
        msg = f"not an https URL: {url}"
        raise ValueError(msg)
    connection = http.client.HTTPSConnection(parts.hostname, parts.port, timeout=10)
    try:
        connection.request(
            "POST",
            parts.path or "/",
            body=json.dumps(values).encode(),
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "User-Agent": "forge-metrics-agent/1",
                **({"X-Forge-Host": host} if host else {}),
            },
        )
        response = connection.getresponse()
        body = response.read(_MAX_ERROR_BODY_BYTES)
        return response.status, body
    finally:
        connection.close()


def post(url: str, token: str, values: dict[str, object], host: str | None = None) -> int:
    code, _ = post_sample(url, token, values, host)
    return code


def send_sample(
    sender: Callable[[dict[str, object]], tuple[int, bytes]],
    values: dict[str, object],
    field_filter: IngestFieldFilter,
    now_mono: float,
) -> int:
    """Send a sample, stripping optional fields if an older backend rejects them with 422."""
    payload = field_filter.apply(values, now_mono)
    code, body = sender(payload)
    if code == 422:  # noqa: PLR2004
        rejected = parse_extra_forbidden_fields(body) & set(payload)
        if rejected:
            added = field_filter.suppress(rejected, now_mono)
            if added:
                fields = ", ".join(added)
                cooldown = int(EXTRA_FORBIDDEN_COOLDOWN_S)
                log(f"ingest rejected optional fields ({fields}); suppressing for {cooldown}s")
            retry_payload = {k: v for k, v in payload.items() if k not in rejected}
            code, _ = sender(retry_payload)
    return code


def log(message: str) -> None:
    print(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} {message}", file=sys.stderr)


ADMIN_SNAPSHOT = Path("/run/forge-metrics-admin/jobs.json")
ADMIN_UNIT_LIMIT = 64
ADMIN_SNAPSHOT_MAX_AGE_S = 20
ADMIN_PATTERNS = (
    "forge-*.service",
    "forge-*.timer",
    "signal-*.service",
    "signal-*.timer",
    "actions.runner*.service",
    "caddy.service",
    "docker.service",
    "cache-service.service",
    "headscale.service",
    "headscale-backup.*",
    "iroh-*.service",
    "iroh-*.timer",
    "soldr-attestation.service",
)
ADMIN_PROPERTIES = (
    "Id",
    "LoadState",
    "ActiveState",
    "SubState",
    "Type",
    "Result",
    "InactiveExitTimestampMonotonic",
    "InactiveEnterTimestampMonotonic",
    "ExecMainExitTimestampMonotonic",
    "ExecMainCode",
    "ExecMainStatus",
)


def systemctl(*args: str) -> str:
    return subprocess.run(  # noqa: S603
        ("/usr/bin/systemctl", "--no-pager", *args),
        check=True,
        capture_output=True,
        text=True,
        timeout=3,
    ).stdout


def read_admin_snapshot(path: Path) -> dict[str, object]:
    try:
        raw = cast("object", json.loads(path.read_text()))
    except (OSError, ValueError):
        return {}
    return cast("dict[str, object]", raw) if isinstance(raw, dict) else {}


def last_admin_run(fields: dict[str, str], boot_wall: float) -> dict[str, object] | None:
    if fields.get("Type") != "oneshot" or fields.get("ActiveState") in {
        "activating",
        "deactivating",
    }:
        return None
    started = int(fields.get("InactiveExitTimestampMonotonic", "0"))
    ended = int(fields.get("InactiveEnterTimestampMonotonic", "0"))
    if fields.get("SubState") == "exited":
        ended = int(fields.get("ExecMainExitTimestampMonotonic", "0"))
    if started <= 0 or ended < started:
        return None
    return {
        "finished_at": boot_wall + ended / 1e6,
        "duration_s": (ended - started) / 1e6,
        "result": fields.get("Result", "unknown"),
        "exit_status": int(fields["ExecMainStatus"]) if fields.get("ExecMainCode") == "1" else None,
    }


def admin_units(
    properties: str,
    boot_wall: float,
    previous: dict[str, object],
) -> list[dict[str, object]]:
    units: list[dict[str, object]] = []
    for block in properties.strip().split("\n\n"):
        fields = dict(line.split("=", 1) for line in block.splitlines() if "=" in line)
        name = fields.get("Id", "")
        if not name or fields.get("LoadState") == "not-found":
            continue
        run = last_admin_run(fields, boot_wall)
        units.append(
            {
                "name": name,
                "active": fields["ActiveState"],
                "sub": fields["SubState"],
                "oneshot": fields.get("Type") == "oneshot",
                "last_run": previous.get(name) if run is None else run,
            }
        )
    return units


def quick_runner_counts(proc: Path) -> tuple[int, int]:
    online: set[str] = set()
    busy: set[str] = set()
    for pid in proc.iterdir():
        if not pid.name.isdecimal():
            continue
        comm = _read(pid / "comm").strip()
        if comm not in {"Runner.Listener", "Runner.Worker"}:
            continue
        for line in _read(pid / "cgroup").splitlines():
            if "/forge-quick.slice/" in line:
                scope = line.split("/forge-quick.slice/", 1)[1].split("/", 1)[0]
                (busy if comm == "Runner.Worker" else online).add(scope)
    return len(online | busy), len(busy)


def snapshot_admin_jobs(path: Path) -> None:
    listing = systemctl("list-units", "--all", "--plain", "--no-legend", *ADMIN_PATTERNS)
    names = sorted({line.split()[0] for line in listing.splitlines() if line.strip()})
    properties = (
        systemctl("show", f"--property={','.join(ADMIN_PROPERTIES)}", *names[:ADMIN_UNIT_LIMIT])
        if names
        else ""
    )
    old_units = read_admin_snapshot(path).get("units")
    previous: dict[str, object] = {}
    if isinstance(old_units, list):
        for unit in cast("list[dict[str, object]]", old_units):
            name = unit.get("name")
            if isinstance(name, str):
                previous[name] = unit.get("last_run")
    now = time.time()
    units = admin_units(properties, now - time.monotonic(), previous)
    online, busy = quick_runner_counts(Path("/proc"))
    snapshot = {
        "observed_at": now,
        "units": units,
        "quick_online": online,
        "quick_busy": busy,
    }
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(snapshot))
    temp.replace(path)


def attach_admin_jobs(
    values: dict[str, object],
    host: str | None,
    path: Path,
    now: float,
) -> None:
    if host != "admin-droplet":
        return
    snapshot = read_admin_snapshot(path)
    observed = snapshot.get("observed_at")
    if (
        type(observed) in {float, int}
        and 0 <= now - cast("float", observed) <= ADMIN_SNAPSHOT_MAX_AGE_S
    ):
        values["admin_jobs"] = snapshot


def policy_marker(path: Path) -> dict[str, object] | None:
    """Missing is inactive. A malformed marker still represents an active hold."""
    try:
        with path.open("rb") as stream:
            raw = stream.read(MAX_POLICY_MARKER_BYTES + 1)
    except FileNotFoundError:
        return None
    if len(raw) > MAX_POLICY_MARKER_BYTES:
        return {}
    try:
        payload = cast("object", json.loads(raw))
    except (ValueError, RecursionError):
        return {}
    return cast("dict[str, object]", payload) if isinstance(payload, dict) else {}


def marker_fields(marker: dict[str, object], fields: tuple[str, ...]) -> dict[str, object]:
    return {
        name: value.strip()
        for name in fields
        if isinstance(value := marker.get(name), str)
        and 0 < len(value.strip()) <= MAX_POLICY_DETAIL
        and SURROGATE.search(value) is None
    }


def fleet_observation(drain_dir: Path, deploy_dir: Path) -> dict[str, object] | None:
    try:
        # Both directories must be visible before absence counts as inactive.
        drain_dir.stat()
        deploy_dir.stat()
        drain = policy_marker(drain_dir / "drain")
        deploy = policy_marker(deploy_dir / "lock")
    except OSError:
        return None

    observation: dict[str, object] = {}
    if drain is not None:
        intent = marker_fields(drain, ("owner", "reason", "rollout_id"))
        expiry = drain.get("expires_at")
        if type(expiry) is int and 0 < expiry <= 2**53 - 1:
            intent["expires_at"] = expiry
        observation["drain"] = intent
    if deploy is not None:
        deployment = marker_fields(deploy, ("owner", "step", "ref", "state"))
        state = deployment.pop("state", None)
        if "step" not in deployment and state is not None:
            deployment["step"] = state
        observation["deploy"] = deployment
    return observation


def attach_fleet_observation(values: dict[str, object], host: str | None) -> None:
    if host is not None and host.startswith("dell-"):
        observation = fleet_observation(Path("/run/gh-runner"), Path("/var/lib/gh-runner-deploy"))
        if observation is not None:
            values["fleet"] = observation


GATE_SNAPSHOT = ATTESTATION_SNAPSHOT_DIR / "remote-gates.json"
GATE_STAGE_MAP: dict[str, str] = {
    "setup": "setup",
    "preflight": "setup",
    "prerequisite": "prepare",
    "prepare": "prepare",
    "dylint": "dylint",
    "rust": "gate",
    "gate": "gate",
    "verify": "verify",
    "return": "return",
}


def journalctl_tail(unit: str, lines: int = 40) -> list[str]:
    result = subprocess.run(  # noqa: S603
        (
            "/usr/bin/journalctl",
            "--no-pager",
            "-u",
            unit,
            "-n",
            str(lines),
            "-o",
            "cat",
        ),
        check=False,
        capture_output=True,
        text=True,
        timeout=3,
    )
    return result.stdout.splitlines() if result.returncode == 0 else []


def parse_gate_journal(lines: list[str]) -> tuple[str | None, list[dict[str, object]]]:
    stage: str | None = None
    tail: list[dict[str, object]] = []
    for raw in lines:
        clean = scrub_output_text(raw)
        if not clean:
            continue
        match = GATE_STAGE_TAG.match(clean)
        if match is not None:
            mapped = GATE_STAGE_MAP.get(match.group(1))
            if mapped is not None:
                stage = mapped
        stream = "stderr" if clean.startswith(("[FAIL]", "error:", "error[")) else "stdout"
        tail.append({"stream": stream, "text": clean})
    return stage, tail[-MAX_ACTIVE_TAIL_LINES:]


def snapshot_remote_gates(path: Path) -> None:
    listing = systemctl(
        "list-units",
        "--type=service",
        "--state=active",
        "--plain",
        "--no-legend",
        "soldr-gate-*.service",
    )
    names = sorted({line.split()[0] for line in listing.splitlines() if line.strip()})
    now = time.time()
    boot_wall = now - time.monotonic()
    active: list[dict[str, object]] = []
    for unit in names[:MAX_ATTESTATION_REQUESTS]:
        if not GATE_UNIT_RE.fullmatch(unit):
            continue
        props_raw = systemctl(
            "show",
            "--property=Id,ActiveEnterTimestampMonotonic,Description",
            unit,
        )
        props = dict(line.split("=", 1) for line in props_raw.splitlines() if "=" in line)
        started_us = int(props.get("ActiveEnterTimestampMonotonic", "0") or "0")
        started_ms = (
            int((boot_wall + started_us / 1e6) * 1000) if started_us > 0 else int(now * 1000)
        )
        desc = props.get("Description", "")
        session_id, crate, commit = _gate_label_from_argv(desc.split())
        if session_id == "gate":
            session_id = unit.removeprefix("soldr-gate-").removesuffix(".service")[:80]
        raw_lines = journalctl_tail(unit, MAX_ACTIVE_TAIL_LINES)
        stage, tail = parse_gate_journal(raw_lines)
        entry: dict[str, object] = {
            "session": session_id,
            "action": "remote-gate",
            "crate_name": crate,
            "stage": stage or "gate",
            "started_unix_ms": started_ms,
            "stage_started_unix_ms": started_ms,
            "output_lines_total": len(raw_lines),
            "output_truncated": len(raw_lines) >= MAX_ACTIVE_TAIL_LINES,
            "output_tail": tail,
        }
        if commit is not None:
            entry["commit"] = commit
        active.append(entry)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp")
    temp.write_text(
        json.dumps(
            {"version": 1, "observed_unix_ms": int(now * 1000), "active": active, "recent": []}
        ),
        encoding="utf-8",
    )
    temp.chmod(0o644)
    temp.replace(path)


NGINX_LOG_DIR = Path("/var/log/nginx")
NET_FETCH_SNAPSHOT = Path("/run/forge/net-fetch.json")
NET_FETCH_MAX_AGE_S = 30.0
NET_FETCH_MAX_READ_BYTES = 2 * 1024 * 1024
NET_FETCH_MAX_RESOURCES = 8
NET_FETCH_MAX_RESOURCE_LEN = 128
NET_FETCH_MAX_RATE = 1e12
NET_FETCH_MAX_REQUESTS = 1_000_000
NET_FETCH_SOURCES = frozenset({"url-cache", "apt-cache", "actions-cache", "snapshot", "proxy"})
URL_CACHE_LABELS: dict[str, str] = {
    "pypi": "pypi.org",
    "npm": "registry.npmjs.org",
    "goproxy": "proxy.golang.org",
    "rustup": "static.rust-lang.org",
    "crates": "crates.io",
    "-": "github.com/releases",
}
ACTIONS_CACHE_LABELS: dict[str, str] = {
    "archive": "actions-cache",
    "actions_archive": "actions-cache",
    "github_lookup": "actions.githubusercontent.com",
    "actions_fallback": "actions.githubusercontent.com",
}
_CACHE_HIT_STATUSES = frozenset({"HIT", "STALE", "UPDATING", "REVALIDATED"})
_CACHE_MISS_STATUSES = frozenset({"MISS", "EXPIRED"})
_URL_LOG_FIELDS = 6
_APT_LOG_FIELDS = 7
_ACTIONS_LOG_FIELDS = 5
_HTTP_OK_MIN = 200
_HTTP_OK_MAX = 299
_SAFE_HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$")
_SAFE_RESOURCE_RE = re.compile(r"^[\x21-\x7e]{1,128}$")
_UPSTREAM_LEN_RE = re.compile(r"^[0-9 :,-]+$")
_DIGIT_RUN_RE = re.compile(r"[0-9]+")
_MSEC_RE = re.compile(r"^[0-9]+\.[0-9]{3}$")
_MULTI_SLASH_RE = re.compile(r"/{2,}")


def sanitize_net_resource(raw: str) -> str | None:
    """Normalize a resource name (strip scheme, credentials, query, fragments, control chars)."""
    text = raw.strip()
    if not text:
        return None
    for scheme in ("https://", "http://"):
        if text.lower().startswith(scheme):
            text = text[len(scheme) :]
            break
    head, sep, rest = text.partition("/")
    if "@" in head:
        head = head.rsplit("@", 1)[-1]
    text = f"{head}/{rest}" if sep else head
    for delimiter in ("?", "#"):
        text = text.partition(delimiter)[0]
    text = _MULTI_SLASH_RE.sub("/", text).strip("/")
    text = "".join(ch for ch in text if "!" <= ch <= "~")[:NET_FETCH_MAX_RESOURCE_LEN]
    if not text or not _SAFE_RESOURCE_RE.fullmatch(text):
        return None
    return text


def _sum_upstream_lengths(received: str) -> int:
    return sum(int(match.group(0)) for match in _DIGIT_RUN_RE.finditer(received))


def _classify_cache_bytes(status: str, sent: str, received: str) -> tuple[int, int] | None:
    """Return ``(origin_bytes, cached_bytes)`` for an nginx cache access log row."""
    if not sent.isdigit():
        return None
    clean_received = received.strip('"')
    if not _UPSTREAM_LEN_RE.fullmatch(clean_received):
        return None
    if status in _CACHE_HIT_STATUSES:
        return 0, int(sent)
    if (
        status in _CACHE_MISS_STATUSES
        or status == "BYPASS"
        or (status == "-" and clean_received != "-")
    ):
        return _sum_upstream_lengths(clean_received), 0
    return None


def parse_url_cache_line(line: str) -> tuple[str, int, int] | None:
    """Parse one 6-field ``forge_url`` line into ``(resource, origin_bytes, cached_bytes)``."""
    parts = line.split(maxsplit=_URL_LOG_FIELDS - 1)
    if len(parts) != _URL_LOG_FIELDS or not _MSEC_RE.fullmatch(parts[0]):
        return None
    _ts, _ip, upstream, status, sent, received = parts
    label = URL_CACHE_LABELS.get(upstream)
    if label is None:
        return None
    counts = _classify_cache_bytes(status, sent, received)
    if counts is None or (counts[0] == 0 and counts[1] == 0):
        return None
    return label, counts[0], counts[1]


def parse_apt_cache_line(line: str) -> tuple[str, int, int] | None:
    """Parse one 7-field ``forge_apt`` line into ``(resource, origin_bytes, cached_bytes)``."""
    parts = line.split(maxsplit=_APT_LOG_FIELDS - 1)
    if len(parts) != _APT_LOG_FIELDS or not _MSEC_RE.fullmatch(parts[0]):
        return None
    _ts, _ip, host, status, _http_status, sent, received = parts
    if not _SAFE_HOST_RE.fullmatch(host):
        return None
    counts = _classify_cache_bytes(status, sent, received)
    if counts is None or (counts[0] == 0 and counts[1] == 0):
        return None
    return host.lower(), counts[0], counts[1]


def parse_actions_cache_line(line: str) -> tuple[str, int, int] | None:
    """Parse a 5-field ``forge_actions_*`` line as ``(resource, origin, cached)`` bytes."""
    parts = line.split()
    if len(parts) != _ACTIONS_LOG_FIELDS or not _MSEC_RE.fullmatch(parts[0]):
        return None
    _ts, kind, _method, status_str, sent = parts
    label = ACTIONS_CACHE_LABELS.get(kind)
    if label is None or not status_str.isdigit() or not sent.isdigit():
        return None
    status_code = int(status_str)
    size = int(sent)
    if not (_HTTP_OK_MIN <= status_code <= _HTTP_OK_MAX) or size <= 0:
        return None
    return label, size, 0


def _bounded_rate(value: object) -> float | None:
    if (
        type(value) in {int, float}
        and isinstance(value, int | float)
        and math.isfinite(value)
        and 0.0 <= value <= NET_FETCH_MAX_RATE
    ):
        return float(value)
    return None


def read_net_fetch_snapshot(path: Path, now: float) -> list[dict[str, object]] | None:
    """Read an optional fresh ``/run/forge/net-fetch.json`` download breakdown snapshot."""
    snapshot = _read_json_object(path)
    if snapshot is None:
        return None
    observed = snapshot.get("observed_at")
    if (
        type(observed) not in {int, float}
        or not isinstance(observed, int | float)
        or not math.isfinite(observed)
        or not 0.0 <= now - observed <= NET_FETCH_MAX_AGE_S
    ):
        return None
    raw_items = snapshot.get("resources")
    if not isinstance(raw_items, list):
        return None
    out: list[dict[str, object]] = []
    for item in cast("list[object]", raw_items)[: NET_FETCH_MAX_RESOURCES * 2]:
        if not isinstance(item, dict):
            continue
        fields = cast("dict[str, object]", item)
        raw_name = fields.get("resource")
        name = sanitize_net_resource(raw_name) if isinstance(raw_name, str) else None
        rx_bps = _bounded_rate(fields.get("rx_bps"))
        cached_raw = fields.get("cached_bps", 0.0)
        cached_bps = _bounded_rate(cached_raw)
        if name is None or rx_bps is None or cached_bps is None:
            continue
        if rx_bps == 0.0 and cached_bps == 0.0:
            continue
        entry: dict[str, object] = {
            "resource": name,
            "rx_bps": rx_bps,
            "cached_bps": cached_bps,
        }
        reqs = _nonneg_int(fields.get("requests"), NET_FETCH_MAX_REQUESTS)
        if reqs is not None:
            entry["requests"] = reqs
        src = fields.get("source")
        entry["source"] = src if isinstance(src, str) and src in NET_FETCH_SOURCES else "snapshot"
        out.append(entry)
    return out


@final
class _LogTailer:
    """Incremental line reader for one append-only log file, resilient to rotation."""

    def __init__(self, path: Path, *, start_at_end: bool = True) -> None:
        self.path = path
        self._inode: int | None = None
        self._offset: int = 0
        self._primed = False
        if start_at_end:
            with contextlib.suppress(OSError):
                st = path.stat()
                self._inode = st.st_ino
                self._offset = st.st_size
                self._primed = True

    def read_lines(self) -> tuple[list[str], bool]:
        """Return ``(new_complete_lines, file_exists)`` since the previous read."""
        try:
            st = self.path.stat()
        except OSError:
            self._inode = None
            self._offset = 0
            return [], False
        if not self._primed:
            self._inode = st.st_ino
            self._offset = 0
            self._primed = True
        elif self._inode != st.st_ino or st.st_size < self._offset:
            self._inode = st.st_ino
            self._offset = 0
        available = st.st_size - self._offset
        if available <= 0:
            return [], True
        skipped_head = available > NET_FETCH_MAX_READ_BYTES
        start = st.st_size - NET_FETCH_MAX_READ_BYTES if skipped_head else self._offset
        try:
            with self.path.open("rb") as stream:
                stream.seek(start)
                chunk = stream.read(NET_FETCH_MAX_READ_BYTES)
        except OSError:
            return [], True
        last_nl = chunk.rfind(b"\n")
        if last_nl < 0:
            return [], True
        self._offset = start + last_nl + 1
        complete = chunk[:last_nl]
        if skipped_head:
            first_nl = complete.find(b"\n")
            complete = complete[first_nl + 1 :] if first_nl >= 0 else b""
        if not complete:
            return [], True
        return complete.decode("utf-8", errors="replace").splitlines(), True


@dataclass
class _ResourceAccum:
    rx_bps: float = 0.0
    cached_bps: float = 0.0
    requests: int = 0
    source: str = "snapshot"


@final
class NetworkFetchMonitor:
    """Track per-resource download rates from local cache logs and optional snapshots."""

    def __init__(
        self,
        log_dir: Path | None = NGINX_LOG_DIR,
        snapshot_path: Path | None = NET_FETCH_SNAPSHOT,
        *,
        start_at_end: bool = True,
    ) -> None:
        self.snapshot_path = snapshot_path
        self._logs: tuple[tuple[_LogTailer, str], ...] = (
            (
                (
                    _LogTailer(log_dir / "forge-url-cache.log", start_at_end=start_at_end),
                    "url-cache",
                ),
                (
                    _LogTailer(log_dir / "forge-apt-cache.log", start_at_end=start_at_end),
                    "apt-cache",
                ),
                (
                    _LogTailer(log_dir / "forge-actions-cache.log", start_at_end=start_at_end),
                    "actions-cache",
                ),
            )
            if log_dir is not None
            else ()
        )

    def _consume_log(
        self,
        tailer: _LogTailer,
        source: str,
        seconds: float,
        totals: dict[str, _ResourceAccum],
    ) -> bool:
        lines, exists = tailer.read_lines()
        if not exists or seconds <= 0:
            return exists
        parser = (
            parse_url_cache_line
            if source == "url-cache"
            else parse_apt_cache_line
            if source == "apt-cache"
            else parse_actions_cache_line
        )
        for line in lines:
            parsed = parser(line)
            if parsed is None:
                continue
            resource, origin_bytes, cached_bytes = parsed
            acc = totals.get(resource)
            if acc is None:
                acc = _ResourceAccum(source=source)
                totals[resource] = acc
            acc.rx_bps += origin_bytes / seconds
            acc.cached_bps += cached_bytes / seconds
            acc.requests += 1
        return True

    def _consume_snapshot(self, now: float, totals: dict[str, _ResourceAccum]) -> bool:
        if self.snapshot_path is None:
            return False
        snap = read_net_fetch_snapshot(self.snapshot_path, now)
        if snap is None:
            return False
        for item in snap:
            resource = cast("str", item["resource"])
            source = cast("str", item.get("source", "snapshot"))
            acc = totals.get(resource)
            if acc is None:
                acc = _ResourceAccum(source=source)
                totals[resource] = acc
            acc.rx_bps += cast("float", item["rx_bps"])
            acc.cached_bps += cast("float", item.get("cached_bps", 0.0))
            reqs = item.get("requests")
            if isinstance(reqs, int):
                acc.requests += reqs
        return True

    def sample(self, seconds: float, now: float) -> list[dict[str, object]] | None:
        """Return top downloaded resources for this interval, or ``None`` if no source exists."""
        totals: dict[str, _ResourceAccum] = {}
        observed = False
        for tailer, source in self._logs:
            if self._consume_log(tailer, source, seconds, totals):
                observed = True
        if self._consume_snapshot(now, totals):
            observed = True
        if not observed:
            return None
        ranked = sorted(
            (
                (name, acc)
                for name, acc in totals.items()
                if acc.rx_bps > 0.0 or acc.cached_bps > 0.0
            ),
            key=lambda pair: (-pair[1].rx_bps, -pair[1].cached_bps, pair[0]),
        )[:NET_FETCH_MAX_RESOURCES]
        out: list[dict[str, object]] = []
        for name, acc in ranked:
            entry: dict[str, object] = {
                "resource": name,
                "rx_bps": round(min(acc.rx_bps, NET_FETCH_MAX_RATE), 1),
                "cached_bps": round(min(acc.cached_bps, NET_FETCH_MAX_RATE), 1),
                "source": acc.source,
            }
            if acc.requests > 0:
                entry["requests"] = min(acc.requests, NET_FETCH_MAX_REQUESTS)
            out.append(entry)
        return out


BTRFS_LAYERS_SNAPSHOT = Path("/run/forge/btrfs-layer-accounting.json")
DISK_JANITOR_SNAPSHOT = Path("/run/forge/disk-janitor.json")
DEPLOY_MODE_STATUS_SNAPSHOT = Path("/run/forge/deploy-mode-status.json")
MAX_TELEMETRY_JSON_BYTES = 256 * 1024
TELEMETRY_FUTURE_SKEW_S = 60.0
BTRFS_LAYERS_MAX_AGE_S = 7200.0
DISK_JANITOR_MAX_AGE_S = 3600.0
DEPLOY_MODE_MAX_AGE_S = 1200.0
MAX_STORAGE_BYTES = 1 << 50
MAX_STORAGE_GIB = float(MAX_STORAGE_BYTES) / (1024.0**3)
MAX_BTRFS_LAYERS = 16
MAX_JANITOR_MOUNTS = 16
MAX_JANITOR_RECLAIM_KEYS = 16
MAX_JANITOR_MESSAGES = 12
MAX_JANITOR_COUNT = 100_000
MAX_TELEMETRY_PATH_LEN = 128
MAX_TELEMETRY_TEXT_LEN = 200
MAX_DEPLOY_REASON_LEN = 240
MAX_COLD_RESET_COMPONENTS = 32
MAX_CLEAR_PROBES = 10_000
MAX_DEPLOY_ATTEMPTS = 100
_SAFE_KEY_RE = re.compile(r"^[a-z0-9_]{1,64}$")
_SAFE_TAG_RE = re.compile(r"^[a-z0-9_-]{1,32}$")
_SAFE_DEPLOY_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
_BTRFS_LAYER_SOURCES = frozenset({"btrfs", "qgroup", "partial", "empty", "unavailable", "missing"})
_JANITOR_STATES = frozenset({"ok", "warn", "prune", "emergency"})
_DEPLOY_MODE_PHASES = frozenset(
    {
        "idle",
        "armed",
        "draining",
        "resetting",
        "switching",
        "rebooting",
        "verifying",
        "rolling_back",
        "done",
        "rolled_back",
        "failed",
        "expired",
        "cancelled",
        "unknown",
    }
)
_DEPLOY_ERROR_PHASES = frozenset({"failed", "rolled_back"})
_REDEPLOY_MODES = frozenset({"auto", "warm", "cold"})


def _read_bounded_json_object(
    path: Path, max_bytes: int = MAX_TELEMETRY_JSON_BYTES
) -> dict[str, object] | None:
    try:
        with path.open("rb") as stream:
            raw = stream.read(max_bytes + 1)
    except OSError:
        return None
    if len(raw) > max_bytes:
        return None
    try:
        parsed = cast("object", json.loads(raw.decode("utf-8")))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None
    return cast("dict[str, object]", parsed) if isinstance(parsed, dict) else None


def _parse_timestamp(value: object) -> float | None:
    if type(value) in {int, float} and isinstance(value, int | float):
        ts = float(value)
        return ts if math.isfinite(ts) and ts > 0.0 else None
    if isinstance(value, str):
        text = value.strip()
        if not text or len(text) > 64:  # noqa: PLR2004
            return None
        try:
            parsed = datetime.fromisoformat(text)
        except ValueError:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=UTC)
        ts = parsed.timestamp()
        return ts if math.isfinite(ts) and ts > 0.0 else None
    return None


def _is_fresh_timestamp(observed: float, now: float, max_age_s: float) -> bool:
    age = now - observed
    return -TELEMETRY_FUTURE_SKEW_S <= age <= max_age_s


def _safe_path_str(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    if (
        not text
        or not text.startswith("/")
        or len(text) > MAX_TELEMETRY_PATH_LEN
        or SURROGATE.search(text) is not None
        or any(ord(ch) < 0x20 or ord(ch) > 0x7E for ch in text)  # noqa: PLR2004
    ):
        return None
    return text


def _bounded_float(value: object, ceiling: float) -> float | None:
    if (
        type(value) in {int, float}
        and isinstance(value, int | float)
        and math.isfinite(value)
        and 0.0 <= float(value) <= ceiling
    ):
        return round(float(value), 2)
    return None


def _scrub_text_capped(value: object, limit: int) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = scrub_output_text(value).strip()
    if not cleaned:
        return None
    return cleaned if len(cleaned) <= limit else cleaned[: limit - 1] + "…"


def _parse_btrfs_filesystem(raw: object) -> dict[str, object] | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    fs_path = _safe_path_str(fields.get("path"))
    total = _nonneg_int(fields.get("total_bytes"), MAX_STORAGE_BYTES)
    used = _nonneg_int(fields.get("used_bytes"), MAX_STORAGE_BYTES)
    free = _nonneg_int(fields.get("free_bytes"), MAX_STORAGE_BYTES)
    if fs_path is None or total is None or used is None or free is None:
        return None
    return {
        "path": fs_path,
        "total_bytes": total,
        "used_bytes": used,
        "free_bytes": free,
    }


def _parse_btrfs_layer_entry(raw: object) -> dict[str, object] | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    source = fields.get("source")
    if not isinstance(source, str) or source not in _BTRFS_LAYER_SOURCES:
        return None
    total = _nonneg_int(fields.get("total_bytes"), MAX_STORAGE_BYTES)
    exclusive = _nonneg_int(fields.get("exclusive_bytes"), MAX_STORAGE_BYTES)
    shared = _nonneg_int(fields.get("shared_bytes"), MAX_STORAGE_BYTES)
    if (
        (fields.get("total_bytes") is not None and total is None)
        or (fields.get("exclusive_bytes") is not None and exclusive is None)
        or (fields.get("shared_bytes") is not None and shared is None)
    ):
        return None
    return {
        "source": source,
        "total_bytes": total,
        "exclusive_bytes": exclusive,
        "shared_bytes": shared,
    }


def _parse_btrfs_summary(raw: object, fallback_free: int) -> dict[str, object] | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    total = _nonneg_int(fields.get("total_bytes"), MAX_STORAGE_BYTES)
    exclusive = _nonneg_int(fields.get("exclusive_bytes"), MAX_STORAGE_BYTES)
    shared = _nonneg_int(fields.get("shared_bytes"), MAX_STORAGE_BYTES)
    free = _nonneg_int(fields.get("free_bytes"), MAX_STORAGE_BYTES)
    budget = _nonneg_int(fields.get("cache_budget_bytes"), MAX_STORAGE_BYTES)
    if (
        (fields.get("total_bytes") is not None and total is None)
        or (fields.get("exclusive_bytes") is not None and exclusive is None)
        or (fields.get("shared_bytes") is not None and shared is None)
        or (fields.get("cache_budget_bytes") is not None and budget is None)
    ):
        return None
    over_budget = fields.get("over_budget")
    return {
        "total_bytes": total,
        "exclusive_bytes": exclusive,
        "shared_bytes": shared,
        "free_bytes": free if free is not None else fallback_free,
        "cache_budget_bytes": budget,
        "over_budget": over_budget if isinstance(over_budget, bool) else False,
    }


def _parse_btrfs_layers_map(raw: object) -> dict[str, dict[str, object]] | None:
    if not isinstance(raw, dict):
        return None
    layers: dict[str, dict[str, object]] = {}
    for key, value in cast("dict[str, object]", raw).items():
        if len(layers) >= MAX_BTRFS_LAYERS:
            break
        if not _SAFE_KEY_RE.fullmatch(key):
            continue
        parsed_layer = _parse_btrfs_layer_entry(value)
        if parsed_layer is not None:
            layers[key] = parsed_layer
    return layers


def read_btrfs_layers(path: Path, now: float) -> dict[str, object] | None:
    """Read and bound ``/run/forge/btrfs-layer-accounting.json`` (gh-runner#496)."""
    snapshot = _read_bounded_json_object(path)
    if snapshot is None:
        return None
    schema = snapshot.get("schema")
    kind = snapshot.get("type")
    if (schema is not None and schema != 1) or (
        kind is not None and kind != "btrfs_layer_accounting"
    ):
        return None
    observed = _parse_timestamp(snapshot.get("timestamp", snapshot.get("observed_at")))
    if observed is None or not _is_fresh_timestamp(observed, now, BTRFS_LAYERS_MAX_AGE_S):
        return None
    filesystem = _parse_btrfs_filesystem(snapshot.get("filesystem"))
    layers = _parse_btrfs_layers_map(snapshot.get("layers"))
    if filesystem is None or layers is None:
        return None
    summary = _parse_btrfs_summary(snapshot.get("summary"), cast("int", filesystem["free_bytes"]))
    if summary is None:
        return None
    return {
        "observed_at": round(observed, 3),
        "filesystem": filesystem,
        "layers": layers,
        "summary": summary,
    }


def _parse_janitor_mount(raw: object) -> dict[str, object] | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    mount_path = _safe_path_str(fields.get("path"))
    tier = fields.get("tier")
    fs_type = fields.get("fs_type")
    present = fields.get("present")
    state = fields.get("state")
    if (
        mount_path is None
        or not isinstance(tier, str)
        or not _SAFE_TAG_RE.fullmatch(tier)
        or not isinstance(fs_type, str)
        or not _SAFE_TAG_RE.fullmatch(fs_type)
        or not isinstance(present, bool)
        or not isinstance(state, str)
        or state not in _JANITOR_STATES
    ):
        return None
    entry: dict[str, object] = {
        "path": mount_path,
        "tier": tier,
        "fs_type": fs_type,
        "present": present,
        "state": state,
    }
    for key, ceiling in (
        ("total_gib", MAX_STORAGE_GIB),
        ("used_gib", MAX_STORAGE_GIB),
        ("avail_gib", MAX_STORAGE_GIB),
        ("used_pct", 100.0),
        ("target_pct", 100.0),
        ("btrfs_unallocated_gib", MAX_STORAGE_GIB),
        ("btrfs_unallocated_pct", 100.0),
    ):
        val = _bounded_float(fields.get(key), ceiling)
        if val is not None:
            entry[key] = val
    err = _scrub_text_capped(fields.get("error"), MAX_TELEMETRY_TEXT_LEN)
    if err is not None:
        entry["error"] = err
    return entry


def _parse_janitor_gates(raw: object) -> dict[str, object] | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    gates_path = _safe_path_str(fields.get("path"))
    present = fields.get("present")
    state = fields.get("state")
    if (
        gates_path is None
        or not isinstance(present, bool)
        or not isinstance(state, str)
        or state not in _JANITOR_STATES
    ):
        return None
    entry: dict[str, object] = {"path": gates_path, "present": present, "state": state}
    source = fields.get("source")
    if isinstance(source, str) and _SAFE_TAG_RE.fullmatch(source):
        entry["source"] = source
    for key, ceiling in (
        ("used_gib", MAX_STORAGE_GIB),
        ("limit_gib", MAX_STORAGE_GIB),
        ("used_pct", 100.0),
        ("budget_pct", 100.0),
    ):
        val = _bounded_float(fields.get(key), ceiling)
        if val is not None:
            entry[key] = val
    return entry


def _parse_scrubbed_messages(raw: object) -> list[str]:
    if not isinstance(raw, list):
        return []
    messages: list[str] = []
    for item in cast("list[object]", raw):
        if len(messages) >= MAX_JANITOR_MESSAGES:
            break
        clean = _scrub_text_capped(item, MAX_TELEMETRY_TEXT_LEN)
        if clean is not None:
            messages.append(clean)
    return messages


def _parse_janitor_mounts(raw: object) -> list[dict[str, object]]:
    if not isinstance(raw, list):
        return []
    mounts: list[dict[str, object]] = []
    for item in cast("list[object]", raw)[:MAX_JANITOR_MOUNTS]:
        parsed = _parse_janitor_mount(item)
        if parsed is not None:
            mounts.append(parsed)
    return mounts


def _parse_janitor_reclaim(raw: object) -> dict[str, int]:
    if not isinstance(raw, dict):
        return {}
    reclaim: dict[str, int] = {}
    for key, value in cast("dict[str, object]", raw).items():
        if len(reclaim) >= MAX_JANITOR_RECLAIM_KEYS:
            break
        reclaimed = _nonneg_int(value, MAX_STORAGE_BYTES)
        if _SAFE_KEY_RE.fullmatch(key) and reclaimed is not None:
            reclaim[key] = reclaimed
    return reclaim


def read_disk_janitor(path: Path, now: float) -> dict[str, object] | None:
    """Read and bound ``/run/forge/disk-janitor.json`` (gh-runner#561)."""
    snapshot = _read_bounded_json_object(path)
    if snapshot is None:
        return None
    schema = snapshot.get("schema")
    if schema is not None and schema != 1:
        return None
    observed = _parse_timestamp(snapshot.get("timestamp", snapshot.get("observed_at")))
    overall_state = snapshot.get("overall_state")
    if (
        observed is None
        or not _is_fresh_timestamp(observed, now, DISK_JANITOR_MAX_AGE_S)
        or not isinstance(overall_state, str)
        or overall_state not in _JANITOR_STATES
    ):
        return None
    reclaim = _parse_janitor_reclaim(snapshot.get("last_reclaim_bytes"))
    raw_actions = snapshot.get("actions")
    actions_count = (
        min(len(cast("list[object]", raw_actions)), MAX_JANITOR_COUNT)
        if isinstance(raw_actions, list)
        else _nonneg_int(snapshot.get("actions_count"), MAX_JANITOR_COUNT) or 0
    )
    result: dict[str, object] = {
        "observed_at": round(observed, 3),
        "overall_state": overall_state,
        "dry_run": snapshot.get("dry_run") is True,
        "mounts": _parse_janitor_mounts(snapshot.get("mounts")),
        "last_reclaim_bytes": reclaim,
        "total_reclaimed_bytes": min(sum(reclaim.values()), MAX_STORAGE_BYTES),
        "actions_count": actions_count,
        "skipped_locked": _nonneg_int(snapshot.get("skipped_locked"), MAX_JANITOR_COUNT) or 0,
        "warnings": _parse_scrubbed_messages(snapshot.get("warnings")),
        "errors": _parse_scrubbed_messages(snapshot.get("errors")),
    }
    gates = _parse_janitor_gates(snapshot.get("gates_squota"))
    if gates is not None:
        result["gates_squota"] = gates
    return result


def _parse_cold_reset_components(raw: object) -> list[str]:
    if not isinstance(raw, list):
        return []
    return [
        item
        for item in cast("list[object]", raw)
        if isinstance(item, str) and _SAFE_KEY_RE.fullmatch(item)
    ][:MAX_COLD_RESET_COMPONENTS]


def _deploy_mode_optional_fields(snapshot: dict[str, object], phase: str) -> dict[str, object]:
    optional: dict[str, object] = {}
    deploy_id = snapshot.get("deploy_id")
    if isinstance(deploy_id, str) and _SAFE_DEPLOY_ID_RE.fullmatch(deploy_id):
        optional["deploy_id"] = deploy_id
    raw_ref = snapshot.get("ref", snapshot.get("target_ref"))
    if isinstance(raw_ref, str) and SAFE_BRANCH.fullmatch(raw_ref):
        optional["ref"] = raw_ref
    redeploy_mode = snapshot.get("redeploy_mode")
    if isinstance(redeploy_mode, str) and redeploy_mode in _REDEPLOY_MODES:
        optional["redeploy_mode"] = redeploy_mode
    components = _parse_cold_reset_components(snapshot.get("cold_reset_components"))
    if components:
        optional["cold_reset_components"] = components
    reason = _scrub_text_capped(
        snapshot.get("reason", snapshot.get("drain_reason")), MAX_DEPLOY_REASON_LEN
    )
    if reason is not None:
        optional["reason"] = reason
    last_error = _scrub_text_capped(snapshot.get("last_error"), MAX_DEPLOY_REASON_LEN)
    if last_error is not None:
        optional["last_error"] = last_error
    elif phase in _DEPLOY_ERROR_PHASES and reason is not None:
        optional["last_error"] = reason
    for ts_key in ("started_at", "completed_at"):
        ts = _parse_timestamp(snapshot.get(ts_key))
        if ts is not None:
            optional[ts_key] = round(ts, 3)
    return optional


def read_deploy_mode(path: Path, now: float) -> dict[str, object] | None:
    """Read and bound ``/run/forge/deploy-mode-status.json`` (gh-runner#475/#559)."""
    snapshot = _read_bounded_json_object(path)
    if snapshot is None:
        return None
    version = snapshot.get("version")
    if version is not None and version != 1:
        return None
    raw_phase = snapshot.get("phase", snapshot.get("state"))
    updated_at = _parse_timestamp(snapshot.get("updated_at"))
    if (
        not isinstance(raw_phase, str)
        or raw_phase not in _DEPLOY_MODE_PHASES
        or updated_at is None
        or not _is_fresh_timestamp(updated_at, now, DEPLOY_MODE_MAX_AGE_S)
    ):
        return None
    return {
        "phase": raw_phase,
        "updated_at": round(updated_at, 3),
        "needs_reboot": snapshot.get("needs_reboot") is True,
        "held_external_drain": snapshot.get("held_external_drain") is True,
        "clear_probes": _nonneg_int(snapshot.get("clear_probes"), MAX_CLEAR_PROBES) or 0,
        "switch_attempts": _nonneg_int(snapshot.get("switch_attempts"), MAX_DEPLOY_ATTEMPTS) or 0,
        "rollback_attempts": (
            _nonneg_int(snapshot.get("rollback_attempts"), MAX_DEPLOY_ATTEMPTS) or 0
        ),
        **_deploy_mode_optional_fields(snapshot, raw_phase),
    }


def attach_host_telemetry(
    values: dict[str, object],
    now: float,
    *,
    btrfs_layers_path: Path = BTRFS_LAYERS_SNAPSHOT,
    disk_janitor_path: Path = DISK_JANITOR_SNAPSHOT,
    deploy_mode_path: Path = DEPLOY_MODE_STATUS_SNAPSHOT,
) -> None:
    """Attach optional btrfs layer, disk janitor, and deploy-mode status snapshots."""
    btrfs_layers = read_btrfs_layers(btrfs_layers_path, now)
    if btrfs_layers is not None:
        values["btrfs_layers"] = btrfs_layers
    disk_janitor = read_disk_janitor(disk_janitor_path, now)
    if disk_janitor is not None:
        values["disk_janitor"] = disk_janitor
    deploy_mode = read_deploy_mode(deploy_mode_path, now)
    if deploy_mode is not None:
        values["deploy_mode"] = deploy_mode


def _build_monitors() -> tuple[Proc, HardwareReporter]:
    proc_root = Path(os.environ.get("FORGE_PROC_ROOT", "/proc"))
    sys_root = Path(os.environ.get("FORGE_SYS_ROOT", "/sys"))
    snapshot_dir = Path(os.environ.get("FORGE_ATTESTATION_LIVE_DIR", str(ATTESTATION_SNAPSHOT_DIR)))
    nginx_log_dir = Path(os.environ.get("FORGE_NGINX_LOG_DIR", str(NGINX_LOG_DIR)))
    net_fetch_snapshot = Path(os.environ.get("FORGE_NET_FETCH_SNAPSHOT", str(NET_FETCH_SNAPSHOT)))
    cgroup_root = resolve_cgroup_root(os.environ.get("FORGE_CGROUP_ROOT"))
    proc = Proc(
        proc_root,
        Path(os.environ.get("FORGE_SYS_NET", "/sys/class/net")),
        AttestationScanner(proc_root, snapshot_dir=snapshot_dir),
        NetworkFetchMonitor(nginx_log_dir, net_fetch_snapshot),
        cgroup_cpu=CgroupCpuMonitor(cgroup_root),
        sys_root=sys_root,
    )
    hardware = HardwareReporter(
        proc_root,
        sys_root,
        Path(os.environ.get("FORGE_DISK_LABELS", "/run/forge-host/disk-by-label")),
    )
    return proc, hardware


def main() -> int:
    url = os.environ.get("FORGE_INGEST_URL", "")
    if not url.startswith("https://"):
        log("FORGE_INGEST_URL must be an https:// URL")
        return 2
    token_file = Path(os.environ.get("FORGE_INGEST_TOKEN_FILE", "/etc/forge-metrics/token"))
    token = token_file.read_text(encoding="ascii").strip()
    host = os.environ.get("FORGE_HOST_ID", "").strip() or read_host_id(
        Path(os.environ.get("FORGE_HOSTNAME_FILE", "/etc/forge-host/hostname"))
    )
    interval = float(os.environ.get("FORGE_INTERVAL_S", "5"))
    btrfs_layers_snapshot = Path(
        os.environ.get("FORGE_BTRFS_LAYERS_SNAPSHOT", str(BTRFS_LAYERS_SNAPSHOT))
    )
    disk_janitor_snapshot = Path(
        os.environ.get("FORGE_DISK_JANITOR_SNAPSHOT", str(DISK_JANITOR_SNAPSHOT))
    )
    deploy_mode_snapshot = Path(
        os.environ.get("FORGE_DEPLOY_MODE_STATUS", str(DEPLOY_MODE_STATUS_SNAPSHOT))
    )
    proc, hardware = _build_monitors()

    prev, _ = proc.counters()
    field_filter = IngestFieldFilter()
    backoff = interval
    failing = False
    log(f"pushing to {url} every {interval:g}s as host={host or 'unknown (legacy)'}")
    while True:
        time.sleep(backoff)
        values, prev = proc.sample(prev)
        now = time.time()
        values.update(current_runner_jobs(Path("/run/forge"), now))
        values.update(read_runner_lanes(Path("/run/forge/runner-lanes.json"), now))
        attach_fleet_observation(values, host)
        attach_host_telemetry(
            values,
            now,
            btrfs_layers_path=btrfs_layers_snapshot,
            disk_janitor_path=disk_janitor_snapshot,
            deploy_mode_path=deploy_mode_snapshot,
        )
        attach_admin_jobs(values, host, ADMIN_SNAPSHOT, now)
        hardware.attach(values, time.monotonic())
        try:
            code = send_sample(
                lambda payload: post_sample(url, token, payload, host),
                values,
                field_filter,
                time.monotonic(),
            )
        except (OSError, http.client.HTTPException):
            code = 0
        if code in {401, 403}:  # a bad or misplaced token never heals by retrying fast
            if not failing:
                log(describe_failure(code))
            failing = True
            backoff = MAX_BACKOFF_S
        elif 200 <= code < 300:  # noqa: PLR2004
            hardware.sent(time.monotonic())
            if failing:
                log("ingest recovered")
            failing = False
            backoff = interval
        else:
            if not failing:
                log(f"{describe_failure(code)}; backing off")
            failing = True
            backoff = min(MAX_BACKOFF_S, backoff * 2)


if __name__ == "__main__":
    if sys.argv[1:] == ["--snapshot-admin-jobs"]:
        snapshot_admin_jobs(ADMIN_SNAPSHOT)
    elif sys.argv[1:] == ["--snapshot-remote-gates"]:
        snapshot_remote_gates(GATE_SNAPSHOT)
    else:
        sys.exit(main())
