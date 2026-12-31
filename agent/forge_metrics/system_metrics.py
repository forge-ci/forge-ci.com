"""Host CPU, cgroup v2, thermal, memory, network, Proc sampler, and runner metrics."""

from __future__ import annotations

import contextlib
import json
import math
import re
import time
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import TYPE_CHECKING, NamedTuple, TypedDict, cast, final

from forge_metrics.disk_vm import (
    LOOP_DISK,
    SECTOR_BYTES,
    WHOLE_DISK,
    DiscardCounters,
    DiskBytes,
    DiskCounters,
    DiskDeviceWire,
    DiskSample,
    DiskSampleWire,
    FlushCounters,
    PhysicalDiskDiagnosticsWire,
    VmDiagnosticsWire,
    VmStatSnapshot,
    VmWriteCacheRecord,
    compute_physical_disk_diagnostics,
    compute_vm_diagnostics,
    disk_counters,
    disk_sample,
    is_active_loop,
    parse_disk,
    parse_kernel_counters,
    physical_disk_bytes,
    rate,
    read_sys_text,
)
from forge_metrics.ingest import HostIngestPayload, HostIngestPayloadWire
from forge_metrics.stalls import StallDiagnosticsWire, stall_diagnostics
from forge_metrics.types import SeedMode, parse_enum, read_bounded_text

if TYPE_CHECKING:
    from forge_metrics.attestation import AttestationReportWire, AttestationScanner
    from forge_metrics.net_fetch import NetFetchEntryWire, NetworkFetchMonitor

__all__ = [
    "CPU_BUSY_CORE_THRESHOLD_PCT",
    "CPU_CORE_LINE",
    "CPU_PACKAGE_LABEL_PREFIXES",
    "CPU_THERMAL_HWMON_DRIVERS",
    "DEFAULT_CGROUP_ROOT",
    "FALLBACK_CGROUP_ROOT",
    "HOST_CGROUP_SLICES",
    "LANE_LIMITS",
    "LANE_NAME",
    "LOOP_DISK",
    "MAX_BACKOFF_S",
    "MAX_VALID_TEMP_C",
    "MIN_VALID_TEMP_C",
    "RUNNER_LIMITS",
    "SECTOR_BYTES",
    "VIRTUAL_IFACE",
    "WHOLE_DISK",
    "CgroupCpuMonitor",
    "CgroupCpuSnapshot",
    "CgroupThrottleCounters",
    "CgroupThrottleWire",
    "CoreCpuSummary",
    "Counters",
    "CountersSnapshot",
    "CpuCoreSample",
    "CpuJiffies",
    "DiagnosticsWire",
    "DiscardCounters",
    "DiskBytes",
    "DiskCounters",
    "DiskDeviceWire",
    "DiskSample",
    "DiskSampleWire",
    "FlushCounters",
    "Lane",
    "LaneWire",
    "NetBytes",
    "PhysicalDiskDiagnosticsWire",
    "Proc",
    "RunnerJobsWire",
    "RunnerLanesWire",
    "SampleResult",
    "ThermalReading",
    "VmDiagnosticsWire",
    "VmWriteCacheRecord",
    "WorkloadCpuBreakdown",
    "cgroup_throttle",
    "compute_workload_cpu_breakdown",
    "count_cpus",
    "current_runner_jobs",
    "disk_counters",
    "disk_sample",
    "is_active_loop",
    "is_physical",
    "parse_cgroup_usage_usec",
    "parse_cpu",
    "parse_cpu_cores",
    "parse_disk",
    "parse_kernel_counters",
    "parse_meminfo",
    "parse_net",
    "physical_disk_bytes",
    "physical_disk_diagnostics",
    "rate",
    "read_cpu_temp_max_c",
    "read_runner_jobs",
    "read_runner_lanes",
    "resolve_cgroup_root",
    "snapshot_cgroup_cpu",
    "summarize_cpu_cores",
    "vm_diagnostics",
]

# Virtual interfaces carry traffic that is already counted on a physical one.
# The kernel's answer (no /sys/class/net/<if>/device) wins; this name list is
# only the fallback when sysfs is unavailable.
VIRTUAL_IFACE = re.compile(r"^(lo|veth|docker|br-|virbr|cni|flannel|vxlan|tap|tun|wg|tailscale|fq)")
MAX_BACKOFF_S = 60.0


@dataclass(frozen=True, slots=True)
class RunnerLimits:
    count_max_age_s: int = 30
    cap_max_age_s: int = 300
    max_slots: int = 4096


RUNNER_LIMITS = RunnerLimits()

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


@dataclass(frozen=True, slots=True)
class LaneLimits:
    max_lanes: int = 16
    seed_compile_max_s: int = 86400


LANE_LIMITS = LaneLimits()

LANE_NAME = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")


class _PsiKind(Enum):
    SOME = "some"
    FULL = "full"


class _PsiResource(Enum):
    CPU = "cpu"
    IO = "io"
    MEMORY = "memory"


class CpuJiffies(NamedTuple):
    busy: int
    total: int


class NetBytes(NamedTuple):
    rx: int
    tx: int


class CgroupThrottleCounters(NamedTuple):
    nr_periods: int
    nr_throttled: int
    throttled_usec: int


class GhCgroupUnits(NamedTuple):
    ci_units: dict[str, int]
    gate_units: dict[str, int]
    gh_lane_slice_usec: int | None


class GhLaneResidual(NamedTuple):
    ci_usec: int
    gate_usec: int


class HwmonTemps(NamedTuple):
    package_temps: list[float]
    fallback_temps: list[float]


class CgroupThrottleWire(TypedDict, total=False):
    cpu_throttled_pct: float
    cgroup_throttled_units: int
    cgroup_throttled_periods_pct: float


class PsiDiagnosticsWire(TypedDict, total=False):
    psi_cpu_some_pct: float
    psi_cpu_full_pct: float
    psi_io_some_pct: float
    psi_io_full_pct: float
    psi_memory_some_pct: float
    psi_memory_full_pct: float


class DiagnosticsWire(
    PsiDiagnosticsWire,
    PhysicalDiskDiagnosticsWire,
    CgroupThrottleWire,
    StallDiagnosticsWire,
    total=False,
):
    cpu_on_pct: float
    cpu_user_pct: float
    cpu_system_pct: float
    cpu_iowait_pct: float
    cpu_steal_pct: float
    cpu_idle_pct: float
    procs_running: int
    procs_blocked: int
    cpu_ci_jobs_pct: float
    cpu_attestation_pct: float
    cpu_system_other_pct: float
    cpu_max_core_pct: float
    cpu_busy_cores: int
    cpu_temp_max_c: float
    vm: VmDiagnosticsWire
    devices: dict[str, DiskDeviceWire]
    net_resources: list[NetFetchEntryWire]


class RunnerJobsWire(TypedDict, total=False):
    gh_jobs_running: int
    gh_jobs_updated_at: float | int
    gh_runner_slots: int
    gh_runner_slots_updated_at: float | int


class LaneWire(TypedDict, total=False):
    name: str
    max: int
    busy: int
    seed_mode: str
    seed_compile_s: int


class RunnerLanesWire(TypedDict, total=False):
    gh_runner_slots: int
    gh_runner_slots_updated_at: float | int
    gh_lanes: list[LaneWire]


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
    throttle: dict[Path, CgroupThrottleCounters] = field(default_factory=dict)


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
    cpu_split: dict[str, int] = field(default_factory=dict)
    vmstat: dict[str, int] = field(default_factory=dict)


class CountersSnapshot(NamedTuple):
    counters: Counters
    stat: str


class SampleResult(NamedTuple):
    payload: HostIngestPayloadWire
    counters: Counters


def _cpu_jiffies(fields: list[int]) -> CpuJiffies:
    """Return (busy, total) jiffies from a /proc/stat cpu field vector."""
    # user nice system idle iowait irq softirq steal [guest guest_nice]
    # guest time is already included in user/nice, so stop at steal.
    core = fields[:8]
    idle = core[3] + (core[4] if len(core) > 4 else 0)  # noqa: PLR2004
    total = sum(core)
    return CpuJiffies(total - idle, total)


def parse_cpu(stat: str) -> CpuJiffies:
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
        jiffies = _cpu_jiffies(fields)
        cores.append(CpuCoreSample(int(match.group(1)), jiffies.busy, jiffies.total))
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


def _read_cgroup_usage_usec(
    unit_dir: Path, throttle: dict[Path, CgroupThrottleCounters] | None = None
) -> int | None:
    try:
        values = parse_kernel_counters((unit_dir / "cpu.stat").read_text(encoding="ascii"))
    except OSError:
        return None
    if throttle is not None:
        nr_periods = values.get("nr_periods")
        nr_throttled = values.get("nr_throttled")
        throttled_usec = values.get("throttled_usec")
        if nr_periods is not None and nr_throttled is not None and throttled_usec is not None:
            throttle[unit_dir] = CgroupThrottleCounters(nr_periods, nr_throttled, throttled_usec)
    return values.get("usage_usec")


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
    throttle: dict[Path, CgroupThrottleCounters],
) -> GhCgroupUnits:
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
            usage = _read_cgroup_usage_usec(child, throttle)
            if usage is None:
                continue
            target = gate_units if child.name.startswith("soldr-gate-") else ci_units
            target[child.name] = usage

    quick_usage = _read_cgroup_usage_usec(cgroup_root / "forge-quick.slice", throttle)
    if quick_usage is not None:
        ci_units["forge-quick.slice"] = quick_usage
    return GhCgroupUnits(ci_units, gate_units, gh_lane_slice_usec)


def _collect_paired_worker_units(
    cgroup_root: Path, throttle: dict[Path, CgroupThrottleCounters]
) -> dict[str, int]:
    """Read ``forge-soldr-worker.service`` cgroup usage across user and system slices."""
    paired_units: dict[str, int] = {}
    for user_dir in _iter_subdirs(cgroup_root / "user.slice"):
        if not user_dir.name.startswith("user-"):
            continue
        for manager in _iter_subdirs(user_dir):
            if not manager.name.startswith("user@"):
                continue
            usage = _read_cgroup_usage_usec(
                manager / "app.slice" / "forge-soldr-worker.service", throttle
            )
            if usage is not None:
                paired_units[f"{user_dir.name}/{manager.name}/forge-soldr-worker.service"] = usage
    sys_worker_usage = _read_cgroup_usage_usec(
        cgroup_root / "system.slice" / "forge-soldr-worker.service", throttle
    )
    if sys_worker_usage is not None:
        paired_units["system.slice/forge-soldr-worker.service"] = sys_worker_usage
    return paired_units


def snapshot_cgroup_cpu(cgroup_root: Path | None, at: float) -> CgroupCpuSnapshot:
    """Read cumulative ``cpu.stat`` usage_usec counters for CI jobs and attestation units."""
    if cgroup_root is None or not _has_host_cgroup_slices(cgroup_root):
        return CgroupCpuSnapshot(at, {}, {}, {}, None, available=False)
    throttle: dict[Path, CgroupThrottleCounters] = {}
    gh_units = _collect_gh_cgroup_units(cgroup_root, throttle)
    paired_units = _collect_paired_worker_units(cgroup_root, throttle)
    return CgroupCpuSnapshot(
        at=at,
        ci_units=gh_units.ci_units,
        gate_units=gh_units.gate_units,
        paired_units=paired_units,
        gh_lane_slice_usec=gh_units.gh_lane_slice_usec,
        available=True,
        throttle=throttle,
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
) -> GhLaneResidual:
    """Attribute CPU from exited transient units inside ``gh-lane.slice``."""
    if prev.gh_lane_slice_usec is None or cur.gh_lane_slice_usec is None:
        return GhLaneResidual(0, 0)
    parent_delta = max(0, min(cur.gh_lane_slice_usec - prev.gh_lane_slice_usec, max_window_usec))
    prev_lane_ci = {k: v for k, v in prev.ci_units.items() if k != "forge-quick.slice"}
    cur_lane_ci = {k: v for k, v in cur.ci_units.items() if k != "forge-quick.slice"}
    lane_ci_delta = _unit_delta_usec(prev_lane_ci, cur_lane_ci, max_window_usec)
    residual = max(0, parent_delta - lane_ci_delta - gate_usec)
    if residual <= 0:
        return GhLaneResidual(0, 0)
    ci_vanished = any(k not in cur_lane_ci for k in prev_lane_ci)
    gate_vanished = any(k not in cur.gate_units for k in prev.gate_units)
    if gate_vanished and not ci_vanished:
        return GhLaneResidual(0, residual)
    if ci_vanished and not gate_vanished:
        return GhLaneResidual(residual, 0)
    if gate_usec > 0 or bool(cur.gate_units):
        return GhLaneResidual(0, residual)
    return GhLaneResidual(residual, 0)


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

    residual = _reconcile_gh_lane_residual(prev, cur, gate_usec, max_window_usec)
    ci_usec += residual.ci_usec
    gate_usec += residual.gate_usec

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
        self.throttle: CgroupThrottleWire = {}

    def baseline(self, at: float) -> None:
        self.prev = snapshot_cgroup_cpu(self.root, at)

    def sample(
        self, at: float, cpu_count: int, total_cpu_pct: float
    ) -> WorkloadCpuBreakdown | None:
        cur = snapshot_cgroup_cpu(self.root, at)
        prev = self.prev
        self.prev = cur
        self.throttle = cgroup_throttle(prev, cur, cpu_count)
        if prev is None:
            return None
        return compute_workload_cpu_breakdown(prev, cur, cpu_count, total_cpu_pct)


def cgroup_throttle(
    prev: CgroupCpuSnapshot | None, cur: CgroupCpuSnapshot, cpu_count: int
) -> CgroupThrottleWire:
    if prev is None or cpu_count <= 0 or cur.at <= prev.at:
        return {}
    periods = throttled = usec = units = observed = 0
    for unit in prev.throttle.keys() & cur.throttle.keys():
        new_c = cur.throttle[unit]
        old_c = prev.throttle[unit]
        p = new_c.nr_periods - old_c.nr_periods
        t = new_c.nr_throttled - old_c.nr_throttled
        u = new_c.throttled_usec - old_c.throttled_usec
        if min(p, t, u) < 0:
            continue
        observed += 1
        periods += p
        throttled += t
        usec += u
        units += int(t > 0 or u > 0)
    if not observed:
        return {}
    out: CgroupThrottleWire = {
        "cpu_throttled_pct": round(
            min(100.0, 100.0 * usec / ((cur.at - prev.at) * cpu_count * 1e6)), 2
        ),
        "cgroup_throttled_units": min(units, 4096),
    }
    if periods:
        out["cgroup_throttled_periods_pct"] = round(min(100.0, 100.0 * throttled / periods), 2)
    return out


def _read_hwmon_cpu_temps(hwmon: Path) -> HwmonTemps:
    package_temps: list[float] = []
    fallback_temps: list[float] = []
    try:
        temp_inputs = sorted(hwmon.glob("temp*_input"))
    except OSError:
        return HwmonTemps(package_temps, fallback_temps)
    for temp_input in temp_inputs:
        raw = read_sys_text(temp_input)
        try:
            temp_c = int(raw) / 1000.0
        except ValueError:
            continue
        if not (MIN_VALID_TEMP_C <= temp_c <= MAX_VALID_TEMP_C):
            continue
        label_path = temp_input.with_name(temp_input.name.removesuffix("_input") + "_label")
        label = read_sys_text(label_path).lower()
        target = (
            package_temps
            if any(label.startswith(prefix) for prefix in CPU_PACKAGE_LABEL_PREFIXES)
            else fallback_temps
        )
        target.append(temp_c)
    return HwmonTemps(package_temps, fallback_temps)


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
        if read_sys_text(hwmon / "name").lower() not in CPU_THERMAL_HWMON_DRIVERS:
            continue
        temps = _read_hwmon_cpu_temps(hwmon)
        package_temps.extend(temps.package_temps)
        fallback_temps.extend(temps.fallback_temps)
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


def parse_net(netdev: str, sys_net: Path | None = None) -> NetBytes:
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
    return NetBytes(rx, tx)


def physical_disk_diagnostics(cur: Counters, prev: Counters) -> PhysicalDiskDiagnosticsWire:
    return compute_physical_disk_diagnostics(cur.at, cur.disks, prev.at, prev.disks)


def vm_diagnostics(
    mem: dict[str, int],
    cur: Counters,
    prev: Counters,
    *,
    proc_root: Path | None = None,
    cgroup_root: Path | None = None,
) -> VmDiagnosticsWire:
    return compute_vm_diagnostics(
        mem,
        VmStatSnapshot(cur.at, cur.vmstat),
        VmStatSnapshot(prev.at, prev.vmstat),
        proc_root=proc_root,
        cgroup_root=cgroup_root,
    )


def _set_psi_value(
    values: PsiDiagnosticsWire, resource: _PsiResource, kind: _PsiKind, pct: float
) -> None:
    if resource is _PsiResource.CPU:
        if kind is _PsiKind.SOME:
            values["psi_cpu_some_pct"] = pct
        else:
            values["psi_cpu_full_pct"] = pct
    elif resource is _PsiResource.IO:
        if kind is _PsiKind.SOME:
            values["psi_io_some_pct"] = pct
        else:
            values["psi_io_full_pct"] = pct
    elif kind is _PsiKind.SOME:
        values["psi_memory_some_pct"] = pct
    else:
        values["psi_memory_full_pct"] = pct


def _merge_physical_disk_diagnostics(
    out: DiagnosticsWire, disk: PhysicalDiskDiagnosticsWire
) -> None:
    if "disk_max_queue_depth" in disk:
        out["disk_max_queue_depth"] = disk["disk_max_queue_depth"]
    if "disk_flush_iops" in disk:
        out["disk_flush_iops"] = disk["disk_flush_iops"]
    if "disk_flush_await_ms" in disk:
        out["disk_flush_await_ms"] = disk["disk_flush_await_ms"]
    if "disk_discard_iops" in disk:
        out["disk_discard_iops"] = disk["disk_discard_iops"]
    if "disk_discard_await_ms" in disk:
        out["disk_discard_await_ms"] = disk["disk_discard_await_ms"]


def _merge_cgroup_throttle(out: DiagnosticsWire, throttle: CgroupThrottleWire) -> None:
    if "cpu_throttled_pct" in throttle:
        out["cpu_throttled_pct"] = throttle["cpu_throttled_pct"]
    if "cgroup_throttled_units" in throttle:
        out["cgroup_throttled_units"] = throttle["cgroup_throttled_units"]
    if "cgroup_throttled_periods_pct" in throttle:
        out["cgroup_throttled_periods_pct"] = throttle["cgroup_throttled_periods_pct"]


def _merge_stall_diagnostics(out: DiagnosticsWire, stalls: StallDiagnosticsWire) -> None:
    if "io_stalls" in stalls:
        out["io_stalls"] = stalls["io_stalls"]
    if "stack_stalls" in stalls:
        out["stack_stalls"] = stalls["stack_stalls"]


def _cpu_pct(ticks: int | None, span: int) -> float | None:
    return round(min(100.0, 100.0 * ticks / span), 2) if ticks is not None and ticks >= 0 else None


def _split_delta(cur: Counters, prev: Counters, key: str) -> int | None:
    if key in cur.cpu_split and key in prev.cpu_split:
        return cur.cpu_split[key] - prev.cpu_split[key]
    return None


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

    def counters(self) -> CountersSnapshot:
        stat = self.read("stat")
        jiffies = parse_cpu(stat)
        net = parse_net(self.read("net/dev"), self.sys_net)
        disks = disk_counters(self.read("diskstats"))
        cpu = next(
            [int(v) for v in line.split()[1 : 8 + 1]]
            for line in stat.splitlines()
            if line.startswith("cpu ")
        )
        user, nice, system, idle, wait, irq, softirq, steal = (cpu + [0] * 8)[:8]
        vmstat: dict[str, int] = {}
        with contextlib.suppress(OSError):
            vmstat = parse_kernel_counters(self.read("vmstat"))
        disk_io = physical_disk_bytes(disks)
        now_mono = time.monotonic()
        if self.cgroup_cpu is not None and self.cgroup_cpu.prev is None:
            self.cgroup_cpu.baseline(now_mono)
        return CountersSnapshot(
            Counters(
                now_mono,
                jiffies.busy,
                jiffies.total,
                net.rx,
                net.tx,
                disk_io.read_bytes,
                disk_io.write_bytes,
                wait,
                steal,
                disks,
                parse_cpu_cores(stat),
                {
                    "cpu_user_pct": user + nice,
                    "cpu_system_pct": system + irq + softirq,
                    "cpu_idle_pct": idle,
                },
                vmstat,
            ),
            stat,
        )

    def _add_pressure_diagnostics(self, values: DiagnosticsWire) -> None:
        for resource, filename in (
            (_PsiResource.CPU, "pressure/cpu"),
            (_PsiResource.IO, "pressure/io"),
            (_PsiResource.MEMORY, "pressure/memory"),
        ):
            with contextlib.suppress(OSError, ValueError):
                for line in self.read(filename).splitlines():
                    parts = line.split()
                    if not parts:
                        continue
                    kind = parse_enum(_PsiKind, parts[0])
                    if kind is not None:
                        avg = next(
                            (value for value in parts[1:] if value.startswith("avg10=")), None
                        )
                        if avg is not None:
                            _set_psi_value(values, resource, kind, float(avg.split("=", 1)[1]))

    def _cpu_split_diagnostics(self, cur: Counters, prev: Counters) -> DiagnosticsWire:
        span = cur.cpu_total - prev.cpu_total
        if span <= 0:
            return {}
        steal = cur.cpu_steal - prev.cpu_steal
        values: DiagnosticsWire = {}
        if (val := _cpu_pct(cur.cpu_busy - prev.cpu_busy - steal, span)) is not None:
            values["cpu_on_pct"] = val
        if (val := _cpu_pct(cur.cpu_wait - prev.cpu_wait, span)) is not None:
            values["cpu_iowait_pct"] = val
        if (val := _cpu_pct(steal, span)) is not None:
            values["cpu_steal_pct"] = val
        if (val := _cpu_pct(_split_delta(cur, prev, "cpu_user_pct"), span)) is not None:
            values["cpu_user_pct"] = val
        if (val := _cpu_pct(_split_delta(cur, prev, "cpu_system_pct"), span)) is not None:
            values["cpu_system_pct"] = val
        if (val := _cpu_pct(_split_delta(cur, prev, "cpu_idle_pct"), span)) is not None:
            values["cpu_idle_pct"] = val
        return values

    def diagnostics(self, cur: Counters, prev: Counters) -> DiagnosticsWire:
        seconds = cur.at - prev.at
        values: DiagnosticsWire = self._cpu_split_diagnostics(cur, prev)
        core_summary = summarize_cpu_cores(cur.cpu_cores, prev.cpu_cores)
        if core_summary is not None:
            values["cpu_max_core_pct"] = core_summary.max_core_pct
            values["cpu_busy_cores"] = core_summary.busy_cores
        thermal = read_cpu_temp_max_c(self.sys_root)
        if thermal is not None:
            values["cpu_temp_max_c"] = thermal.max_package_c
        self._add_pressure_diagnostics(values)
        _merge_physical_disk_diagnostics(values, physical_disk_diagnostics(cur, prev))
        names = sorted(
            (
                name
                for name in cur.disks.keys() & prev.disks.keys()
                if WHOLE_DISK.fullmatch(name) or is_active_loop(name, cur.disks[name])
            ),
            key=lambda name: (bool(LOOP_DISK.fullmatch(name)), name),
        )
        values["devices"] = {
            name: disk_sample(
                cur.disks[name], prev.disks[name], seconds, virtual=bool(LOOP_DISK.fullmatch(name))
            )
            for name in names[:16]
        }
        if self.net_fetch is not None:
            net_resources = self.net_fetch.sample(seconds, time.time())
            if net_resources is not None:
                values["net_resources"] = net_resources
        return values

    def sample(self, prev: Counters) -> SampleResult:
        snap = self.counters()
        cur = snap.counters
        stat = snap.stat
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
        uptime_s = float(self.read("uptime").split()[0])
        diag = self.diagnostics(cur, prev)
        scheduler = parse_kernel_counters(stat)
        if "procs_running" in scheduler:
            diag["procs_running"] = min(scheduler["procs_running"], 1_000_000)
        if "procs_blocked" in scheduler:
            diag["procs_blocked"] = min(scheduler["procs_blocked"], 1_000_000)
        cgroup_root = self.cgroup_cpu.root if self.cgroup_cpu is not None else None
        vm = vm_diagnostics(mem, cur, prev, proc_root=self.root, cgroup_root=cgroup_root)
        if vm:
            diag["vm"] = vm
        if self.cgroup_cpu is not None:
            _merge_cgroup_throttle(diag, self.cgroup_cpu.throttle)
        _merge_stall_diagnostics(diag, stall_diagnostics(self.root, scheduler.get("procs_blocked")))
        attestation: AttestationReportWire | None = None
        if self.attestations is not None:
            attestation = self.attestations.scan(cpu_span, uptime_s, time.time())
        if breakdown is not None:
            diag["cpu_ci_jobs_pct"] = breakdown.ci_jobs_pct
            diag["cpu_attestation_pct"] = breakdown.attestation_pct
            diag["cpu_system_other_pct"] = breakdown.system_other_pct
            if attestation is not None:
                attestation["cpu_pct"] = max(attestation["cpu_pct"], breakdown.attestation_pct)
        elif attestation is not None:
            diag["cpu_attestation_pct"] = attestation["cpu_pct"]
        payload = HostIngestPayload(
            cpu_pct=cpu_pct_rounded,
            cpu_count=cpu_count,
            load1=float(load[0]),
            load5=float(load[1]),
            load15=float(load[2]),
            mem_total_bytes=mem_total,
            mem_used_bytes=max(0, mem_total - mem_avail),
            swap_total_bytes=swap_total,
            swap_used_bytes=max(0, swap_total - mem.get("SwapFree", 0)),
            net_rx_bps=round(rate(cur.net_rx, prev.net_rx, dt), 1),
            net_tx_bps=round(rate(cur.net_tx, prev.net_tx, dt), 1),
            disk_read_bps=round(rate(cur.disk_read, prev.disk_read, dt), 1),
            disk_write_bps=round(rate(cur.disk_write, prev.disk_write, dt), 1),
            uptime_s=uptime_s,
            diagnostics=diag,
            attestation=attestation,
        )
        return SampleResult(payload.to_wire(), cur)


def parse_runner_jobs_text(raw: str) -> RunnerJobsWire:
    try:
        snapshot = cast("object", json.loads(raw))
    except ValueError:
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
        values: RunnerJobsWire = {"gh_jobs_running": count, "gh_jobs_updated_at": observed}
        cap = fields.get("cap")
        if type(cap) is int and 0 <= cap <= RUNNER_LIMITS.max_slots:
            values["gh_runner_slots"] = cap
            values["gh_runner_slots_updated_at"] = observed
        return values
    return {}


def read_runner_jobs(path: Path) -> RunnerJobsWire:
    """Read the dispatcher's last job observation, if available."""
    raw = read_bounded_text(path)
    return parse_runner_jobs_text(raw) if raw is not None else {}


def current_runner_jobs(directory: Path, now: float) -> RunnerJobsWire:
    """Prefer the dispatcher and fall back to the host process observer if it stalls."""
    dispatch = read_runner_jobs(directory / "host-load.json")
    values: RunnerJobsWire = {}
    cap = dispatch.get("gh_runner_slots")
    cap_at = dispatch.get("gh_runner_slots_updated_at")
    if cap is not None and cap_at is not None and 0 <= now - cap_at <= RUNNER_LIMITS.cap_max_age_s:
        values["gh_runner_slots"] = cap
        values["gh_runner_slots_updated_at"] = cap_at
    for source in (dispatch, read_runner_jobs(directory / "runner-workers.json")):
        count = source.get("gh_jobs_running")
        observed = source.get("gh_jobs_updated_at")
        if (
            count is not None
            and observed is not None
            and 0 <= now - observed <= RUNNER_LIMITS.count_max_age_s
        ):
            values["gh_jobs_running"] = count
            values["gh_jobs_updated_at"] = observed
            break
    return values


@dataclass(frozen=True)
class Lane:
    """One dispatcher lane: configured max slots and slots running a job now."""

    name: str
    max: int
    busy: int
    seed_mode: SeedMode | None = None
    seed_compile_s: int | None = None

    def to_wire(self) -> LaneWire:
        out: LaneWire = {"name": self.name, "max": self.max, "busy": self.busy}
        if self.seed_mode is not None:
            out["seed_mode"] = self.seed_mode.value
        if self.seed_compile_s is not None:
            out["seed_compile_s"] = self.seed_compile_s
        return out


def _parse_lane(raw: object) -> Lane | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    name, most, busy = fields.get("name"), fields.get("max"), fields.get("busy")
    if (
        isinstance(name, str)
        and LANE_NAME.fullmatch(name)
        and type(most) is int
        and type(busy) is int
        and 0 <= most <= RUNNER_LIMITS.max_slots
        and 0 <= busy <= RUNNER_LIMITS.max_slots
    ):
        mode = parse_enum(SeedMode, fields.get("seed_mode"))
        secs = fields.get("seed_compile_s")
        return Lane(
            name,
            most,
            busy,
            mode,
            secs if type(secs) is int and 0 <= secs <= LANE_LIMITS.seed_compile_max_s else None,
        )
    return None


def parse_runner_lanes_text(raw: str, now: float) -> RunnerLanesWire:
    try:
        snapshot = cast("object", json.loads(raw))
    except ValueError:
        return {}
    if not isinstance(snapshot, dict):
        return {}
    fields = cast("dict[str, object]", snapshot)
    cap, observed, raw_lanes = fields.get("cap"), fields.get("updated_at"), fields.get("lanes")
    if (
        type(cap) is not int
        or not 0 <= cap <= RUNNER_LIMITS.max_slots
        or type(observed) not in {int, float}
        or not isinstance(observed, int | float)
        or not 0 <= now - observed <= RUNNER_LIMITS.count_max_age_s
        or not isinstance(raw_lanes, list)
    ):
        return {}
    lanes = [
        lane for lane in map(_parse_lane, cast("list[object]", raw_lanes)) if lane is not None
    ][: LANE_LIMITS.max_lanes]
    return {
        "gh_runner_slots": min(cap, sum(lane.max for lane in lanes)),
        "gh_runner_slots_updated_at": observed,
        "gh_lanes": [lane.to_wire() for lane in lanes],
    }


def read_runner_lanes(path: Path, now: float) -> RunnerLanesWire:
    """Per-lane capacity from the running dispatcher's config (written by the host observer).

    The host's real capacity is min(cap, sum of lane max): a runtime override can
    shrink a lane below what ``cap`` alone suggests.
    """
    raw = read_bounded_text(path)
    return parse_runner_lanes_text(raw, now) if raw is not None else {}
