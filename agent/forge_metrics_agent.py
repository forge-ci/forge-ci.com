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
  FORGE_INGEST_FORMAT      json (default) or protobuf: post a forge.telemetry.v1.IngestEnvelope
                           to /api/v2/ingest beside FORGE_INGEST_URL, and fall back to JSON
                           when the server answers 404 or 415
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
  FORGE_POWER_SNAPSHOT         power telemetry JSON (default /run/forge/power.json)
  FORGE_RAM_LAYER_SNAPSHOT     per-job RAM write layer record
                               (default /run/forge/ram-layer.json)
  FORGE_JANITOR_SNAPSHOT       host janitor warnings and heartbeat
                               (default /run/forge/janitor.json)
  FORGE_REMOTE_GATES_SNAPSHOT  output path for --snapshot-remote-gates
                               (default $FORGE_ATTESTATION_LIVE_DIR/remote-gates.json)

Attestation work (soldr paired-worker requests) is read from the process tree,
which needs the host PID namespace: run the container with ``--pid host``.
"""

from __future__ import annotations

import contextlib
import hashlib
import http.client
import importlib.util
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import urllib.parse
from collections import Counter
from dataclasses import asdict, dataclass, field, replace
from datetime import UTC, datetime
from enum import Enum
from pathlib import Path
from typing import TYPE_CHECKING, Final, cast, final

try:
    import _env
    from _env import EnvKey
except ModuleNotFoundError:  # python3 -I omits script dir from sys.path
    _env_spec = importlib.util.spec_from_file_location(
        "_env", Path(__file__).resolve().with_name("_env.py")
    )
    if _env_spec is None or _env_spec.loader is None:
        raise
    _env_mod = importlib.util.module_from_spec(_env_spec)
    sys.modules["_env"] = _env_mod
    _env_spec.loader.exec_module(_env_mod)
    import _env
    from _env import EnvKey

if TYPE_CHECKING:
    from collections.abc import Callable

SECTOR_BYTES = 512
# Virtual interfaces carry traffic that is already counted on a physical one.
# The kernel's answer (no /sys/class/net/<if>/device) wins; this name list is
# only the fallback when sysfs is unavailable.
VIRTUAL_IFACE = re.compile(r"^(lo|veth|docker|br-|virbr|cni|flannel|vxlan|tap|tun|wg|tailscale|fq)")
# Whole disks only: partitions, device-mapper, zram and loop would double count.
WHOLE_DISK = re.compile(r"^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+)$")
LOOP_DISK = re.compile(r"loop\d+")
IO_STALL_SNAPSHOT = Path("/run/forge/forge-io-stalls/io-stalls.json")
STACK_STALL_SNAPSHOT = Path("/run/forge/forge-stall-sampler/stacks.tsv")
PROC_ROOT = Path("/proc")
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


class CpuWorkloadCategory(Enum):
    """Distinct workload buckets whose CPU sums to host-wide busy time."""

    CI_JOBS = "ci_jobs"
    ATTESTATION = "attestation"
    SYSTEM_OTHER = "system_other"


class SeedMode(Enum):
    """Compiled-seed gate mode reported per dispatcher lane."""

    WARM = "warm"
    COLD = "cold"
    LEADER = "leader"
    ELECT = "elect"
    NOKEY = "nokey"


class AttestationStage(Enum):
    """Pipeline stage for an active paired-worker or remote-gate attestation."""

    LOCK = "lock"
    PREPARE = "prepare"
    COMMAND = "command"
    POSTPROCESS = "postprocess"
    PUBLISH = "publish"
    SETUP = "setup"
    DYLINT = "dylint"
    GATE = "gate"
    VERIFY = "verify"
    RETURN = "return"


class OutputStream(Enum):
    """Standard stream tag for scrubbed attestation output lines."""

    STDOUT = "stdout"
    STDERR = "stderr"


class DiskKind(Enum):
    """Physical or virtual block device classification."""

    NVME = "nvme"
    SSD = "ssd"
    HDD = "hdd"
    VIRTUAL = "virtual"


class FilesystemType(Enum):
    """Reported host storage filesystem type."""

    BTRFS = "btrfs"


class NetworkResourceSource(Enum):
    """Origin of a per-resource network download rate observation."""

    URL_CACHE = "url-cache"
    APT_CACHE = "apt-cache"
    ACTIONS_CACHE = "actions-cache"
    SNAPSHOT = "snapshot"
    PROXY = "proxy"


class BtrfsLayerSource(Enum):
    """Accounting method used to measure one btrfs storage layer."""

    BTRFS = "btrfs"
    QGROUP = "qgroup"
    PARTIAL = "partial"
    EMPTY = "empty"
    UNAVAILABLE = "unavailable"
    MISSING = "missing"


class DiskJanitorState(Enum):
    """Watermark severity state reported by the host disk janitor."""

    OK = "ok"
    WARN = "warn"
    PRUNE = "prune"
    EMERGENCY = "emergency"


class MaterializeState(Enum):
    """Shared-base materialize progress state reported by the dispatcher."""

    RUNNING = "running"
    READY = "ready"
    FAILED = "failed"


class ProjectQuotaFsType(Enum):
    """Filesystem type reported in the project quota snapshot."""

    XFS = "xfs"
    BTRFS = "btrfs"


class StaticLaneStatusKind(Enum):
    """Operational state of a standing/static runner lane (gh-runner#1513)."""

    STANDING = "standing"
    UNPROVISIONED = "unprovisioned"
    READY_FOR_DYNAMIC_JIT = "ready_for_dynamic_jit"
    EXEMPTION_STALE = "exemption_stale"


class DirtyMode(Enum):
    """Active Linux page-cache dirty limit configuration mode."""

    RATIO = "ratio"
    BYTES = "bytes"


class PowerProfile(Enum):
    """Active host CPU and chassis power management profile."""

    PERFORMANCE = "performance"
    BALANCED = "balanced"
    ECO = "eco"
    CUSTOM = "custom"
    UNMANAGED = "unmanaged"


class DeployModePhase(Enum):
    """Lifecycle phase of the autonomous host deploy-mode controller."""

    IDLE = "idle"
    ARMED = "armed"
    DRAINING = "draining"
    RESETTING = "resetting"
    SWITCHING = "switching"
    REBOOTING = "rebooting"
    VERIFYING = "verifying"
    ROLLING_BACK = "rolling_back"
    DONE = "done"
    ROLLED_BACK = "rolled_back"
    FAILED = "failed"
    EXPIRED = "expired"
    CANCELLED = "cancelled"
    UNKNOWN = "unknown"


class RedeployMode(Enum):
    """Storage compatibility resolution mode for an autonomous deploy."""

    AUTO = "auto"
    WARM = "warm"
    COLD = "cold"


class NginxCacheStatus(Enum):
    """Nginx ``$upstream_cache_status`` values parsed from local cache logs."""

    HIT = "HIT"
    MISS = "MISS"
    BYPASS = "BYPASS"
    EXPIRED = "EXPIRED"
    STALE = "STALE"
    UPDATING = "UPDATING"
    REVALIDATED = "REVALIDATED"


class SystemdActiveState(Enum):
    """Standard systemd unit ``ActiveState`` values."""

    ACTIVE = "active"
    RELOADING = "reloading"
    INACTIVE = "inactive"
    FAILED = "failed"
    ACTIVATING = "activating"
    DEACTIVATING = "deactivating"
    MAINTENANCE = "maintenance"
    REFRESHING = "refreshing"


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
    throttle: dict[Path, tuple[int, int, int]] = field(default_factory=dict)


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


def parse_kernel_counters(text: str) -> dict[str, int]:
    values: dict[str, int] = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1].isdigit():  # noqa: PLR2004
            values[parts[0]] = int(parts[1])
    return values


def _read_cgroup_usage_usec(
    unit_dir: Path, throttle: dict[Path, tuple[int, int, int]] | None = None
) -> int | None:
    try:
        values = parse_kernel_counters((unit_dir / "cpu.stat").read_text(encoding="ascii"))
    except OSError:
        return None
    if throttle is not None:
        keys = ("nr_periods", "nr_throttled", "throttled_usec")
        if all(key in values for key in keys):
            throttle[unit_dir] = (values[keys[0]], values[keys[1]], values[keys[2]])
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
    throttle: dict[Path, tuple[int, int, int]],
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
            usage = _read_cgroup_usage_usec(child, throttle)
            if usage is None:
                continue
            target = gate_units if child.name.startswith("soldr-gate-") else ci_units
            target[child.name] = usage

    quick_usage = _read_cgroup_usage_usec(cgroup_root / "forge-quick.slice", throttle)
    if quick_usage is not None:
        ci_units["forge-quick.slice"] = quick_usage
    return ci_units, gate_units, gh_lane_slice_usec


def _collect_paired_worker_units(
    cgroup_root: Path, throttle: dict[Path, tuple[int, int, int]]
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
    throttle: dict[Path, tuple[int, int, int]] = {}
    ci_units, gate_units, gh_lane_slice_usec = _collect_gh_cgroup_units(cgroup_root, throttle)
    paired_units = _collect_paired_worker_units(cgroup_root, throttle)
    return CgroupCpuSnapshot(
        at=at,
        ci_units=ci_units,
        gate_units=gate_units,
        paired_units=paired_units,
        gh_lane_slice_usec=gh_lane_slice_usec,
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
        self.throttle: dict[str, float | int] = {}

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
) -> dict[str, float | int]:
    if prev is None or cpu_count <= 0 or cur.at <= prev.at:
        return {}
    periods = throttled = usec = units = observed = 0
    for unit in prev.throttle.keys() & cur.throttle.keys():
        p, t, u = (
            new - old for new, old in zip(cur.throttle[unit], prev.throttle[unit], strict=True)
        )
        if min(p, t, u) < 0:
            continue
        observed += 1
        periods += p
        throttled += t
        usec += u
        units += int(t > 0 or u > 0)
    if not observed:
        return {}
    return {
        "cpu_throttled_pct": round(
            min(100, 100 * usec / ((cur.at - prev.at) * cpu_count * 1e6)), 2
        ),
        "cgroup_throttled_units": min(units, 4096),
        **(
            {"cgroup_throttled_periods_pct": round(min(100, 100 * throttled / periods), 2)}
            if periods
            else {}
        ),
    }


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
    read_ms: int | None = None
    write_ms: int | None = None
    in_flight: int | None = None
    discard: tuple[int, int, int] | None = None
    flush: tuple[int, int] | None = None


def is_active_loop(name: str, counters: DiskCounters) -> bool:
    return bool(
        LOOP_DISK.fullmatch(name) and (counters.reads or counters.writes or counters.in_flight)
    )


def disk_counters(diskstats: str) -> dict[str, DiskCounters]:
    disks: dict[str, DiskCounters] = {}
    for line in diskstats.splitlines():
        v = line.split()
        if len(v) < 14 or not (WHOLE_DISK.fullmatch(v[2]) or LOOP_DISK.fullmatch(v[2])):  # noqa: PLR2004
            continue
        disks[v[2]] = DiskCounters(
            int(v[5]) * SECTOR_BYTES,
            int(v[9]) * SECTOR_BYTES,
            int(v[3]),
            int(v[7]),
            int(v[6]) + int(v[10]),
            int(v[12]),
            int(v[13]),
            read_ms=int(v[6]),
            write_ms=int(v[10]),
            in_flight=int(v[11]),
            discard=(int(v[14]), int(v[16]), int(v[17])) if len(v) >= 18 else None,  # noqa: PLR2004
            flush=(int(v[18]), int(v[19])) if len(v) >= 20 else None,  # noqa: PLR2004
        )
    return disks


def parse_disk(diskstats: str) -> tuple[int, int]:
    return physical_disk_bytes(disk_counters(diskstats))


def physical_disk_bytes(disks: dict[str, DiskCounters]) -> tuple[int, int]:
    physical = [disk for name, disk in disks.items() if WHOLE_DISK.fullmatch(name)]
    return sum(d.read_bytes for d in physical), sum(d.write_bytes for d in physical)


@dataclass(frozen=True, slots=True)
class DiskSample:
    """Computed I/O utilization and latency diagnostics for one block device."""

    busy_pct: float
    queue_depth: float
    await_ms: float | None
    read_bps: float
    write_bps: float

    @classmethod
    def from_counters(cls, new: DiskCounters, old: DiskCounters, seconds: float) -> DiskSample:
        requests = new.reads + new.writes - old.reads - old.writes
        elapsed = new.request_ms - old.request_ms
        return cls(
            busy_pct=round(min(100.0, rate(new.busy_ms, old.busy_ms, seconds) / 10), 2),
            queue_depth=round(rate(new.weighted_ms, old.weighted_ms, seconds) / 1000, 3),
            await_ms=round(elapsed / requests, 2) if requests > 0 and elapsed >= 0 else None,
            read_bps=round(rate(new.read_bytes, old.read_bytes, seconds), 1),
            write_bps=round(rate(new.write_bytes, old.write_bytes, seconds), 1),
        )

    def to_wire(self) -> dict[str, float | None]:
        return {
            "busy_pct": self.busy_pct,
            "queue_depth": self.queue_depth,
            "await_ms": self.await_ms,
            "read_bps": self.read_bps,
            "write_bps": self.write_bps,
        }


def disk_sample(
    new: DiskCounters, old: DiskCounters, seconds: float, *, virtual: bool = False
) -> dict[str, float | int | bool | None]:
    values: dict[str, float | int | bool | None] = {
        **DiskSample.from_counters(new, old, seconds).to_wire(),
        "is_virtual": virtual,
    }
    if new.in_flight is not None:
        values["in_flight"] = min(new.in_flight, 1_000_000)
    operations = [
        ("read", new.reads, old.reads, new.read_ms, old.read_ms),
        ("write", new.writes, old.writes, new.write_ms, old.write_ms),
    ]
    if new.flush is not None and old.flush is not None:
        operations.append(("flush", new.flush[0], old.flush[0], new.flush[1], old.flush[1]))
    if new.discard is not None and old.discard is not None:
        operations.append(
            ("discard", new.discard[0], old.discard[0], new.discard[2], old.discard[2])
        )
        values["discard_bps"] = round(
            SECTOR_BYTES * rate(new.discard[1], old.discard[1], seconds), 1
        )
    for kind, count, prev_count, ms, prev_ms in operations:
        values[f"{kind}_iops"] = round(rate(count, prev_count, seconds), 3)
        if ms is not None and prev_ms is not None and ms >= prev_ms and count > prev_count:
            values[f"{kind}_await_ms"] = round((ms - prev_ms) / (count - prev_count), 2)
    return values


def physical_disk_diagnostics(cur: Counters, prev: Counters) -> dict[str, float]:
    seconds = cur.at - prev.at
    pairs = [
        (cur.disks[name], prev.disks[name])
        for name in cur.disks.keys() & prev.disks.keys()
        if WHOLE_DISK.fullmatch(name)
    ]
    if not pairs or seconds <= 0:
        return {}
    values = {
        "disk_max_queue_depth": round(
            max(rate(new.weighted_ms, old.weighted_ms, seconds) for new, old in pairs) / 1000, 3
        )
    }
    for kind, counters, time_index in (
        ("flush", [(new.flush, old.flush) for new, old in pairs], 1),
        ("discard", [(new.discard, old.discard) for new, old in pairs], 2),
    ):
        deltas = [
            (new[0] - old[0], new[time_index] - old[time_index])
            for new, old in counters
            if new is not None
            and old is not None
            and new[0] >= old[0]
            and new[time_index] >= old[time_index]
        ]
        if deltas:
            count = sum(ops for ops, _ in deltas)
            values[f"disk_{kind}_iops"] = round(count / seconds, 3)
            if count:
                values[f"disk_{kind}_await_ms"] = round(sum(ms for _, ms in deltas) / count, 2)
    return values


_MAX_CENTISECS = 3_600_000
_MAX_DIRTY_RATIO = 100


def _read_proc_sysctl_int(proc_root: Path, rel_path: str, *, lo: int, hi: int) -> int | None:
    try:
        value = int((proc_root / rel_path).read_text(encoding="ascii").strip())
    except (OSError, ValueError):
        return None
    if not (lo <= value <= hi):
        return None
    return value


def _vm_writeback_sysctls(proc_root: Path) -> dict[str, int | str]:
    values: dict[str, int | str] = {}
    dirty_ratio = _read_proc_sysctl_int(proc_root, "sys/vm/dirty_ratio", lo=0, hi=_MAX_DIRTY_RATIO)
    if dirty_ratio is not None:
        values["dirty_ratio"] = dirty_ratio
        values["dirty_mode"] = DirtyMode.RATIO.value if dirty_ratio > 0 else DirtyMode.BYTES.value
    dirty_bg_ratio = _read_proc_sysctl_int(
        proc_root, "sys/vm/dirty_background_ratio", lo=0, hi=_MAX_DIRTY_RATIO
    )
    if dirty_bg_ratio is not None:
        values["dirty_background_ratio"] = dirty_bg_ratio
    dirty_expire = _read_proc_sysctl_int(
        proc_root, "sys/vm/dirty_expire_centisecs", lo=0, hi=_MAX_CENTISECS
    )
    if dirty_expire is not None:
        values["dirty_expire_centisecs"] = dirty_expire
    xfs_syncd = _read_proc_sysctl_int(
        proc_root, "sys/fs/xfs/xfssyncd_centisecs", lo=0, hi=_MAX_CENTISECS
    )
    if xfs_syncd is not None:
        values["xfs_syncd_centisecs"] = xfs_syncd
    return values


@dataclass(frozen=True, slots=True)
class VmWriteCacheRecord:
    dirty_bytes: int | None = None
    writeback_bytes: int | None = None
    write_cache_bytes: int | None = None
    dirty_limit_bytes: int | None = None
    dirty_limit_pct: float | None = None
    write_cache_util_pct: float | None = None
    dirty_limit_ram_pct: float | None = None
    dirty_background_limit_bytes: int | None = None
    dirty_background_pct: float | None = None
    write_cancel_pct: float | None = None

    def to_wire(self) -> dict[str, int | float]:
        return {
            name: val
            for name, val in (
                ("dirty_bytes", self.dirty_bytes),
                ("writeback_bytes", self.writeback_bytes),
                ("write_cache_bytes", self.write_cache_bytes),
                ("dirty_limit_bytes", self.dirty_limit_bytes),
                ("dirty_limit_pct", self.dirty_limit_pct),
                ("write_cache_util_pct", self.write_cache_util_pct),
                ("dirty_limit_ram_pct", self.dirty_limit_ram_pct),
                ("dirty_background_limit_bytes", self.dirty_background_limit_bytes),
                ("dirty_background_pct", self.dirty_background_pct),
                ("write_cancel_pct", self.write_cancel_pct),
            )
            if val is not None
        }


def _vm_write_cache_diagnostics(
    mem: dict[str, int], cur: Counters, prev: Counters
) -> dict[str, int | float]:
    dirty_bytes = mem.get("Dirty")
    writeback_bytes = mem.get("Writeback")
    write_cache = (
        (dirty_bytes or 0) + (writeback_bytes or 0)
        if dirty_bytes is not None or writeback_bytes is not None
        else None
    )
    page_size = os.sysconf("SC_PAGE_SIZE")
    threshold = cur.vmstat.get("nr_dirty_threshold")
    dirty_limit_bytes = threshold * page_size if threshold is not None else None
    dirty_limit_pct = (
        round(min(100, 100 * dirty_bytes / dirty_limit_bytes), 2)
        if dirty_limit_bytes is not None and dirty_limit_bytes > 0 and dirty_bytes is not None
        else None
    )
    write_cache_util_pct = (
        round(min(100.0, 100.0 * write_cache / dirty_limit_bytes), 2)
        if dirty_limit_bytes is not None and dirty_limit_bytes > 0 and write_cache is not None
        else None
    )
    mem_total = mem.get("MemTotal", 0)
    dirty_limit_ram_pct = (
        round(min(100.0, 100.0 * dirty_limit_bytes / mem_total), 2)
        if dirty_limit_bytes is not None and mem_total > 0
        else None
    )
    bg_threshold = cur.vmstat.get("nr_dirty_background_threshold")
    bg_limit = bg_threshold * page_size if bg_threshold is not None else None
    dirty_background_pct = (
        round(max(0.0, 100.0 * write_cache / bg_limit), 2)
        if bg_limit is not None and bg_limit > 0 and write_cache is not None
        else None
    )
    return VmWriteCacheRecord(
        dirty_bytes=dirty_bytes,
        writeback_bytes=writeback_bytes,
        write_cache_bytes=write_cache,
        dirty_limit_bytes=dirty_limit_bytes,
        dirty_limit_pct=dirty_limit_pct,
        write_cache_util_pct=write_cache_util_pct,
        dirty_limit_ram_pct=dirty_limit_ram_pct,
        dirty_background_limit_bytes=bg_limit,
        dirty_background_pct=dirty_background_pct,
        write_cancel_pct=_vm_write_cancel_pct(cur.vmstat, prev.vmstat),
    ).to_wire()


def _vm_write_cancel_pct(cur_vmstat: dict[str, int], prev_vmstat: dict[str, int]) -> float | None:
    if (
        "nr_dirtied" not in cur_vmstat
        or "nr_dirtied" not in prev_vmstat
        or "nr_written" not in cur_vmstat
        or "nr_written" not in prev_vmstat
    ):
        return None
    d_dirtied = cur_vmstat["nr_dirtied"] - prev_vmstat["nr_dirtied"]
    d_written = cur_vmstat["nr_written"] - prev_vmstat["nr_written"]
    if d_dirtied <= 0 or d_written < 0:
        return None
    cancelled = max(0, d_dirtied - d_written)
    return round(min(100.0, 100.0 * cancelled / d_dirtied), 2)


def _vm_pressure_rates(cur: Counters, prev: Counters) -> dict[str, float]:
    values: dict[str, float] = {}
    for counter in (
        "pswpin",
        "pswpout",
        "pgmajfault",
        "compact_stall",
        "pgscan_direct",
        "workingset_refault_file",
    ):
        if counter in cur.vmstat and counter in prev.vmstat:
            values[f"{counter}_ps"] = round(
                rate(cur.vmstat[counter], prev.vmstat[counter], cur.at - prev.at), 2
            )
    alloc = [
        rate(cur.vmstat[key], prev.vmstat[key], cur.at - prev.at)
        for key in cur.vmstat.keys() & prev.vmstat.keys()
        if key.startswith("allocstall_")
    ]
    if alloc:
        values["allocstall_ps"] = round(sum(alloc), 2)
    return values


def _vm_memory_breakdown_diagnostics(mem: dict[str, int]) -> dict[str, int | float]:
    values: dict[str, int | float] = {}
    mem_total = mem.get("MemTotal", 0)
    if "Shmem" in mem:
        values["shmem_bytes"] = mem["Shmem"]
        if mem_total > 0:
            values["shmem_ram_pct"] = round(min(100.0, 100.0 * mem["Shmem"] / mem_total), 2)
    for name, key in (
        ("anon_pages_bytes", "AnonPages"),
        ("slab_bytes", "Slab"),
        ("slab_reclaimable_bytes", "SReclaimable"),
        ("slab_unreclaimable_bytes", "SUnreclaim"),
    ):
        if key in mem:
            values[name] = mem[key]
    return values


_GH_SLICE_MEMORY_STAT_FIELDS: tuple[tuple[str, str], ...] = (
    ("anon", "gh_slice_anon_bytes"),
    ("file", "gh_slice_file_bytes"),
    ("shmem", "gh_slice_shmem_bytes"),
    ("slab", "gh_slice_slab_bytes"),
    ("zswapped", "gh_slice_zswapped_bytes"),
)


def _read_gh_slice_memory_stat(cgroup_root: Path | None) -> dict[str, int]:
    if cgroup_root is None:
        return {}
    stat_path = cgroup_root / "gh.slice" / "memory.stat"
    if not stat_path.is_file():
        return {}
    parsed = parse_kernel_counters(_read(stat_path))
    return {
        name: parsed[key]
        for key, name in _GH_SLICE_MEMORY_STAT_FIELDS
        if key in parsed and parsed[key] >= 0
    }


def vm_diagnostics(
    mem: dict[str, int],
    cur: Counters,
    prev: Counters,
    *,
    proc_root: Path | None = None,
    cgroup_root: Path | None = None,
) -> dict[str, int | float | str]:
    values: dict[str, int | float | str] = {}
    values.update(_vm_write_cache_diagnostics(mem, cur, prev))
    values.update(_vm_memory_breakdown_diagnostics(mem))
    values.update(_read_gh_slice_memory_stat(cgroup_root))
    if proc_root is not None:
        values.update(_vm_writeback_sysctls(proc_root))
    values.update(_vm_pressure_rates(cur, prev))
    return values


STALL_FRAMES = {
    "fsync": (
        "btrfs_sync_log",
        "wait_log_commit",
        "btrfs_sync_file",
        "ext4_sync_file",
        "ext4_fsync_",
        "xfs_file_fsync",
        "vfs_fsync",
        "do_fsync",
        "sys_fsync",
        "sys_fdatasync",
        "jbd2_log_wait_commit",
    ),
    "syncfs": (
        "ovl_sync_fs",
        "sync_filesystem",
        "sync_inodes_sb",
        "sys_syncfs",
        "sys_sync",
        "btrfs_sync_fs",
    ),
    "btrfs_tx_commit": (
        "btrfs_commit_transaction",
        "wait_for_commit",
        "btrfs_wait_pending_ordered",
        "btrfs_start_transaction",
    ),
    "btrfs_meta_rsv": (
        "btrfs_delalloc_reserve_metadata",
        "__reserve_bytes",
        "btrfs_reserve_metadata_bytes",
        "btrfs_block_rsv_refill",
        "flush_space",
        "do_async_commit",
    ),
    "xfs_meta_log": (
        "xfs_trans_dqresv",
        "xfs_trans_dqlockedjoin",
        "xfs_trans_reserve_quota_",
        "xfs_trans_apply_dquot_deltas",
        "xfs_trans_alloc_inode",
        "xfs_iomap_write_unwritten",
        "xfs_ilock_",
        "xlog_state_get_iclog_space",
        "xlog_grant_head_wait",
        "xlog_wait_on_iclog",
        "xfs_log_force",
        "xfs_cil_push_work",
    ),
    "wbt_throttle": ("wbt_wait", "rq_qos_wait"),
    "discard_trim": (
        "blkdev_issue_discard",
        "btrfs_issue_discard",
        "btrfs_trim_fs",
        "ext4_trim_fs",
        "xfs_trim_fs",
        "sb_issue_discard",
    ),
    "direct_io_writeback": (
        "iomap_dio_rw",
        "blkdev_direct_IO",
        "btrfs_dio_",
        "dio_complete",
        "folio_wait_writeback",
        "wait_on_page_writeback",
        "balance_dirty_pages",
        "blk_mq_get_tag",
        "blk_mq_submit_bio",
        "submit_bio_wait",
    ),
    "page_fault_read": (
        "filemap_read",
        "filemap_fault",
        "folio_wait_bit_common",
        "folio_wait_locked",
        "read_pages",
        "btrfs_read_folio",
    ),
}
# These leaf waits also occur inside sync and discard stacks. Prefer the
# first specific frame and use generic leaf waits only when it is absent.
GENERIC_STALL_FRAMES = {
    "rq_qos_wait",
    "blk_mq_get_tag",
    "blk_mq_submit_bio",
    "submit_bio_wait",
    "folio_wait_bit_common",
    "folio_wait_locked",
}
STALL_FRAME = re.compile(r"(?:^|\s)([\w.]+)(?:\+|$)")


def classify_stall(trace: str) -> str:
    fallback = "other"
    for line in trace.splitlines():
        match = STALL_FRAME.search(line.strip())
        if match is None:
            continue
        frame = match[1].split(".", 1)[0]
        for category, names in STALL_FRAMES.items():
            if any(
                frame == name
                or (name.endswith("_") and frame.startswith(name))
                or (name.startswith("sys_") and frame.endswith(f"_{name}"))
                for name in names
            ):
                if frame not in GENERIC_STALL_FRAMES:
                    return category
                if fallback == "other":
                    fallback = category
    return fallback


def _proc_entries(path: Path) -> list[Path]:
    with contextlib.suppress(OSError):
        return [entry for entry in path.iterdir() if entry.name.isdecimal()]
    return []


def _bounded_proc_text(path: Path, size: int = 8192) -> str:
    with contextlib.suppress(OSError), path.open(encoding="ascii", errors="replace") as stream:
        return stream.read(size)
    return ""


def stalled_threads(
    proc: Path, source: str, blocked: int
) -> tuple[Counter[tuple[str, str]], dict[Path, Counter[tuple[str, str]]], bool]:
    counts: Counter[tuple[str, str]] = Counter()
    processes: dict[Path, Counter[tuple[str, str]]] = {}
    captured_stack = False
    if blocked == 0:
        return counts, processes, captured_stack
    deadline = time.monotonic() + 0.1
    for pid in _proc_entries(proc):
        if time.monotonic() >= deadline:
            break
        for tid in _proc_entries(pid / "task"):
            if time.monotonic() >= deadline:
                break
            command, _, rest = _bounded_proc_text(tid / "stat", 4096).rpartition(") ")
            if not rest.startswith("D "):
                continue
            comm = re.sub(r"[^ -~]", "?", command.partition("(")[2])[:32] or "?"
            trace = _bounded_proc_text(tid / source)
            if source == "stack":
                if trace:
                    captured_stack = True
                else:
                    trace = _bounded_proc_text(tid / "wchan", 256)
            pair = (comm, classify_stall(trace))
            counts[pair] += 1
            if source == "stack":
                processes.setdefault(pid, Counter())[pair] += 1
    return counts, processes, captured_stack


def stall_window(
    source: str, samples: list[Counter[tuple[str, str]]]
) -> tuple[dict[str, object], list[dict[str, object]]]:
    totals: Counter[tuple[str, str]] = Counter()
    for counts in samples:
        totals.update(counts)
    categories = dict.fromkeys((*STALL_FRAMES, "other"), 0.0)
    for (_, category), count in totals.items():
        categories[category] += count / len(samples)
    offenders: list[dict[str, object]] = [
        dict[str, object](comm=comm, category=category, d_threads_avg=count / len(samples))
        for (comm, category), count in sorted(totals.items(), key=lambda item: (-item[1], item[0]))
        if comm
    ][:5]
    return {
        "source": source,
        "samples": len(samples),
        "d_threads_avg": sum(categories.values()),
        "d_threads_max": min(100_000, max(counts.total() for counts in samples)),
        "categories": categories,
        "top_offenders": offenders,
    }, offenders


def _account_unseen(counts: Counter[tuple[str, str]], blocked: int) -> None:
    missing = min(blocked, 100_000) - counts.total()
    if missing > 0:
        counts["", "other"] = missing


def _offender_io(pid: Path) -> tuple[int, int, int | None, str]:
    direct = sync = 0
    for fd in _proc_entries(pid / "fdinfo")[:1024]:
        match = re.search(r"^flags:\s+([0-7]+)$", _bounded_proc_text(fd, 1024), re.MULTILINE)
        if match is not None:
            flags = int(match[1], 8)
            direct += int(bool(flags & os.O_DIRECT))
            sync += int(bool(flags & os.O_DSYNC))
    written = parse_kernel_counters(_bounded_proc_text(pid / "io", 1024).replace(":", ""))
    identity = _bounded_proc_text(pid / "stat", 4096).rpartition(") ")[2].split()
    return direct, sync, written.get("write_bytes"), identity[19] if len(identity) > 19 else ""  # noqa: PLR2004


def _write_stall_snapshot(path: Path, window: dict[str, object]) -> None:
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="ascii", dir=path.parent, delete=False
        ) as stream:
            temporary = Path(stream.name)
            json.dump({"observed_at": time.time(), **window}, stream)
            os.fchmod(stream.fileno(), 0o644)
        temporary.replace(path)
        temporary = None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def snapshot_io_stalls(path: Path, proc: Path = PROC_ROOT) -> None:
    samples: list[Counter[tuple[str, str]]] = []
    previous: dict[Path, tuple[str, int, float]] = {}
    details: dict[tuple[str, str], tuple[int, int, float | None]] = {}
    started = time.monotonic()
    used_stack = False
    for tick in range(5):
        if tick:
            time.sleep(max(0.0, started + tick - time.monotonic()))
        blocked = parse_kernel_counters(_bounded_proc_text(proc / "stat", 1_048_576)).get(
            "procs_blocked", 0
        )
        counts, processes, captured_stack = stalled_threads(proc, "stack", blocked)
        used_stack |= captured_stack
        _account_unseen(counts, blocked)
        samples.append(counts)
        for pid, pairs in sorted(
            processes.items(), key=lambda entry: entry[1].total(), reverse=True
        )[:5]:
            direct, sync, written, identity = _offender_io(pid)
            now = time.monotonic()
            old = previous.get(pid)
            speed = None
            if written is not None and identity:
                if old is not None and old[0] == identity:
                    speed = rate(written, old[1], now - old[2])
                previous[pid] = (identity, written, now)
            for pair in pairs:
                details[pair] = (direct, sync, speed)
    window, offenders = stall_window("stack" if used_stack else "wchan", samples)
    for offender in offenders:
        detail = details.get((str(offender["comm"]), str(offender["category"])))
        if detail is not None:
            direct, sync, speed = detail
            offender.update(o_direct_fds=direct, o_sync_fds=sync)
            if speed is not None:
                offender["write_bps"] = min(speed, 1e12)
    _write_stall_snapshot(path, window)


def read_io_stalls(
    proc: Path, blocked: int | None, path: Path = IO_STALL_SNAPSHOT
) -> dict[str, object] | None:
    snapshot = _read_bounded_json_object(path, 8192)
    if snapshot is not None:
        observed = _parse_timestamp(snapshot.pop("observed_at", None))
        if observed is not None and _is_fresh_timestamp(observed, time.time(), 12):
            return snapshot
    if blocked is None:
        return None
    counts, _, _ = stalled_threads(proc, "wchan", blocked)
    _account_unseen(counts, blocked)
    return stall_window("wchan", [counts])[0]


STACK_STALL_FRAMES = {
    "fsync": ("fsync", "fdatasync", "btrfs_sync_log", "wait_log_commit"),
    "direct_io": ("_dio_", "direct_io", "direct_write", "direct_read"),
    "journal": (
        "jbd2_",
        "xlog_",
        "journal",
        "btrfs_commit_transaction",
        "xfs_trans_dqresv",
        "xfs_trans_dqlockedjoin",
        "xfs_trans_reserve_quota",
        "xfs_iomap_write_unwritten",
    ),
    "writeback": ("writeback", "balance_dirty_pages", "wbt_wait", "wb_wait", "wb_writeback"),
}
MAX_STACK_STALL_ROWS = 2048
MAX_STACK_STALL_BYTES = 9 * 1024 * 1024
MAX_STALL_CGROUPS = 16
STACK_STALL_ROW = re.compile(r"[1-9][0-9]{0,19}\t[!-~]{0,127}\t[1-9][0-9]{0,7}")
STACK_STALL_SYMBOL = re.compile(r"[A-Za-z_][\w.]{0,126}", re.ASCII)


def classify_stall_stack(frames: list[str]) -> str:
    # Classify the outer operation before the shared filesystem waits it calls.
    symbols = [frame.lower() for frame in frames]
    for category, patterns in STACK_STALL_FRAMES.items():
        if any(pattern in frame for frame in symbols for pattern in patterns):
            return category
    return "other"


def read_stack_stalls(path: Path = STACK_STALL_SNAPSHOT) -> dict[str, object] | None:
    try:
        with path.open(encoding="ascii") as stream:
            snapshot = stream.read(MAX_STACK_STALL_BYTES + 1)
    except (OSError, UnicodeError):
        return None
    if len(snapshot) > MAX_STACK_STALL_BYTES or not snapshot.endswith("\n"):
        return None
    header, _, body = snapshot.partition("\n")
    version, _, timestamp = header.partition("\t")
    if (
        version != "forge-stalls-v1"
        or re.fullmatch(r"[0-9]{1,12}", timestamp) is None
        or not _is_fresh_timestamp(float(timestamp), time.time(), 12)
    ):
        return None
    return aggregate_stack_stalls(body.splitlines())


def aggregate_stack_stalls(rows: list[str]) -> dict[str, object] | None:
    counters: dict[str, Counter[str]] = {}
    names: dict[str, str] = {}
    totals: Counter[str] = Counter()
    classified: dict[tuple[str, ...], str] = {}
    if len(rows) > MAX_STACK_STALL_ROWS:
        return None
    symbolized = False
    for row in rows:
        fields = row.split("\t", 35)
        if (
            STACK_STALL_ROW.fullmatch("\t".join(fields[:3])) is None or len(fields) > 35  # noqa: PLR2004 -- metadata plus 32 stack frames
        ):
            return None
        cgroup_id, name, count, *frames = fields
        if any(STACK_STALL_SYMBOL.fullmatch(frame) is None for frame in frames):
            return None
        symbolized |= bool(frames)
        key = tuple(frames)
        if key not in classified:
            classified[key] = classify_stall_stack(frames)
        category = classified[key]
        counters.setdefault(cgroup_id, Counter())[category] += int(count)
        names[cgroup_id] = name
        totals[category] += int(count)
    if rows and not symbolized:
        return None

    ordered = sorted(counters, key=lambda key: (-counters[key].total(), key))
    return {
        "source": "ebpf",
        "categories": dict(totals),
        "cgroups": [
            {"id": key, "name": names[key], "categories": dict(counters[key])}
            for key in ordered[:MAX_STALL_CGROUPS]
        ],
    }


def stall_diagnostics(proc: Path, blocked: int | None) -> dict[str, object]:
    stack_stalls = read_stack_stalls()
    if stack_stalls is not None:
        return {"stack_stalls": stack_stalls}
    stalls = read_io_stalls(proc, blocked)
    return {"io_stalls": stalls} if stalls is not None else {}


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
        cpu = next(
            [int(v) for v in line.split()[1 : 8 + 1]]
            for line in stat.splitlines()
            if line.startswith("cpu ")
        )
        user, nice, system, idle, wait, irq, softirq, steal = (cpu + [0] * 8)[:8]
        vmstat: dict[str, int] = {}
        with contextlib.suppress(OSError):
            vmstat = parse_kernel_counters(self.read("vmstat"))
        disk_read, disk_write = physical_disk_bytes(disks)
        now_mono = time.monotonic()
        if self.cgroup_cpu is not None and self.cgroup_cpu.prev is None:
            self.cgroup_cpu.baseline(now_mono)
        return Counters(
            now_mono,
            busy,
            total,
            rx,
            tx,
            disk_read,
            disk_write,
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
        ), stat

    def _pressure_diagnostics(self) -> dict[str, object]:
        values: dict[str, object] = {}
        for resource in ("cpu", "io", "memory"):
            with contextlib.suppress(OSError, ValueError):
                for line in self.read(f"pressure/{resource}").splitlines():
                    kind, *fields = line.split()
                    if kind in {"some", "full"}:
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
                *(
                    (key, cur.cpu_split[key] - prev.cpu_split[key])
                    for key in cur.cpu_split.keys() & prev.cpu_split.keys()
                ),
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
        values.update(physical_disk_diagnostics(cur, prev))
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
        uptime_s = float(self.read("uptime").split()[0])
        diag = self.diagnostics(cur, prev)
        scheduler = parse_kernel_counters(stat)
        for key in ("procs_running", "procs_blocked"):
            if key in scheduler:
                diag[key] = min(scheduler[key], 1_000_000)
        cgroup_root = self.cgroup_cpu.root if self.cgroup_cpu is not None else None
        vm = vm_diagnostics(mem, cur, prev, proc_root=self.root, cgroup_root=cgroup_root)
        if vm:
            diag["vm"] = vm
        if self.cgroup_cpu is not None:
            diag.update(self.cgroup_cpu.throttle)
        diag.update(stall_diagnostics(self.root, scheduler.get("procs_blocked")))
        attestation: dict[str, object] | None = None
        if self.attestations is not None:
            attestation = self.attestations.scan(cpu_span, uptime_s, time.time())
        if breakdown is not None:
            diag["cpu_ci_jobs_pct"] = breakdown.ci_jobs_pct
            diag["cpu_attestation_pct"] = breakdown.attestation_pct
            diag["cpu_system_other_pct"] = breakdown.system_other_pct
            if attestation is not None:
                pid_pct = cast("float", attestation["cpu_pct"])
                attestation["cpu_pct"] = max(pid_pct, breakdown.attestation_pct)
        elif attestation is not None:
            diag["cpu_attestation_pct"] = cast("float", attestation["cpu_pct"])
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
        return payload.to_wire(), cur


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
    seed_mode: SeedMode | None = None
    seed_compile_s: int | None = None

    def to_wire(self) -> dict[str, object]:
        out: dict[str, object] = {"name": self.name, "max": self.max, "busy": self.busy}
        if self.seed_mode is not None:
            out["seed_mode"] = self.seed_mode.value
        if self.seed_compile_s is not None:
            out["seed_compile_s"] = self.seed_compile_s
        return out


SEED_MODES: frozenset[str] = frozenset(m.value for m in SeedMode)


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
            SeedMode(mode) if isinstance(mode, str) and mode in SEED_MODES else None,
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
        "gh_lanes": [lane.to_wire() for lane in lanes],
    }


ATTESTATION_MARK = "worker-attestation"
PAIRED_WORKER_MARK = "/forge-ci-paired-worker-"
REMOTE_GATE_MARK = "/soldr-dist/state/gates/"
MAX_ATTESTATION_REQUESTS = 64
MAX_SAFE_INT = (1 << 53) - 1
MAX_SLOT_LIMIT = 1024  # soldr caps a paired worker's warm slots here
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
VALID_STAGES: frozenset[str] = frozenset(m.value for m in AttestationStage)
_OUTPUT_STREAMS: frozenset[str] = frozenset(m.value for m in OutputStream)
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


@dataclass(frozen=True, slots=True)
class AttestationOutputLineRecord:
    stream: OutputStream
    text: str
    t_ms: int | None = None

    def to_wire(self) -> dict[str, object]:
        out: dict[str, object] = {"stream": self.stream.value, "text": self.text}
        if self.t_ms is not None:
            out["t_ms"] = self.t_ms
        return out


@dataclass(frozen=True, slots=True)
class AttestationTimingsRecord:
    lock_ms: int | None = None
    preparation_ms: int | None = None
    command_ms: int | None = None
    postprocessing_ms: int | None = None
    worker_ms: int | None = None
    publication_ms: int | None = None

    def to_wire(self) -> dict[str, int]:
        return {
            key: value
            for key, value in (
                ("lock_ms", self.lock_ms),
                ("preparation_ms", self.preparation_ms),
                ("command_ms", self.command_ms),
                ("postprocessing_ms", self.postprocessing_ms),
                ("worker_ms", self.worker_ms),
                ("publication_ms", self.publication_ms),
            )
            if value is not None
        }


@dataclass(frozen=True, slots=True)
class AttestationPipelineHealthRecord:
    worker_version: str | None = None
    stats_configured: bool | None = None
    stats_origin: str | None = None
    outbox_pending: int | None = None
    last_delivery_ok_at: float | None = None
    last_delivery_error: str | None = None

    def to_wire(self) -> dict[str, object]:
        return {
            key: value
            for key, value in (
                ("worker_version", self.worker_version),
                ("stats_configured", self.stats_configured),
                ("stats_origin", self.stats_origin),
                ("outbox_pending", self.outbox_pending),
                ("last_delivery_ok_at", self.last_delivery_ok_at),
                ("last_delivery_error", self.last_delivery_error),
            )
            if value is not None
        }


@dataclass(frozen=True, slots=True)
class AttestationArtifactMeta:
    repo: str | None = None
    branch: str | None = None
    commit: str | None = None
    slot: int | None = None

    def optional_wire(self) -> dict[str, object]:
        return {
            key: value
            for key, value in (
                ("repo", self.repo),
                ("branch", self.branch),
                ("commit", self.commit),
                ("slot", self.slot),
            )
            if value is not None
        }


@dataclass(frozen=True, slots=True)
class ActiveAttestationRecord:
    command: str
    crate: str | None
    elapsed_s: float
    cpu_pct: float
    session: str | None = None
    kind: RequestKind | None = None
    action: str | None = None
    meta: AttestationArtifactMeta = field(default_factory=AttestationArtifactMeta)
    target: str | None = None
    stage: AttestationStage | None = None
    stage_elapsed_s: float | None = None
    started_at: float | None = None
    timings: AttestationTimingsRecord | None = None
    output_lines_total: int | None = None
    output_truncated: bool | None = None
    output_tail: tuple[AttestationOutputLineRecord, ...] = ()

    def to_wire(self) -> dict[str, object]:
        out: dict[str, object] = {
            "command": self.command,
            "crate": self.crate,
            "elapsed_s": self.elapsed_s,
            "cpu_pct": self.cpu_pct,
        }
        optional: tuple[tuple[str, object], ...] = (
            ("session", self.session),
            ("kind", self.kind.value if self.kind is not None else None),
            ("action", self.action),
            ("target", self.target),
            ("stage", self.stage.value if self.stage is not None else None),
            ("stage_elapsed_s", self.stage_elapsed_s),
            ("started_at", self.started_at),
            ("timings", self.timings.to_wire() if self.timings is not None else None),
            ("output_lines_total", self.output_lines_total),
            ("output_truncated", self.output_truncated),
            ("output_tail", [line.to_wire() for line in self.output_tail] or None),
        )
        out.update(self.meta.optional_wire())
        out.update({key: value for key, value in optional if value is not None})
        return out


@dataclass(frozen=True, slots=True)
class RecentAttestationRecord:
    session: str
    kind: RequestKind
    action: str
    crate: str | None
    target: str | None
    meta: AttestationArtifactMeta
    exit_code: int
    started_at: float
    finished_at: float
    output_lines_total: int
    output_truncated: bool
    output_tail: tuple[AttestationOutputLineRecord, ...]
    timings: AttestationTimingsRecord | None = None

    def to_wire(self) -> dict[str, object]:
        out: dict[str, object] = {
            "session": self.session,
            "kind": self.kind.value,
            "action": self.action,
            "crate": self.crate,
            "target": self.target,
            **self.meta.optional_wire(),
            "exit_code": self.exit_code,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "output_lines_total": self.output_lines_total,
            "output_truncated": self.output_truncated,
            "output_tail": [line.to_wire() for line in self.output_tail],
        }
        if self.timings is not None:
            out["timings"] = self.timings.to_wire()
        return out


@dataclass(frozen=True, slots=True)
class AttestationReport:
    running: int
    cpu_pct: float
    requests: tuple[ActiveAttestationRecord, ...]
    observed_at: float
    pipeline: AttestationPipelineHealthRecord | None = None
    slots: int | None = None
    recent: tuple[RecentAttestationRecord, ...] = ()

    def to_wire(self) -> dict[str, object]:
        out: dict[str, object] = {
            "running": self.running,
            "cpu_pct": self.cpu_pct,
            "requests": [req.to_wire() for req in self.requests],
            "observed_at": self.observed_at,
        }
        if self.pipeline is not None:
            out["pipeline"] = self.pipeline.to_wire()
        if self.slots is not None:
            out["slots"] = self.slots
        if self.recent:
            out["recent"] = [item.to_wire() for item in self.recent]
        return out


def _parse_tail(raw: object, limit: int) -> tuple[AttestationOutputLineRecord, ...]:
    if not isinstance(raw, list):
        return ()
    lines: list[AttestationOutputLineRecord] = []
    for item in cast("list[object]", raw)[-limit:]:
        if not isinstance(item, dict):
            continue
        fields = cast("dict[str, object]", item)
        stream = fields.get("stream")
        text = fields.get("text")
        if (
            not isinstance(stream, str)
            or stream not in _OUTPUT_STREAMS
            or not isinstance(text, str)
        ):
            continue
        clean = scrub_output_text(text)
        if not clean:
            continue
        lines.append(
            AttestationOutputLineRecord(
                stream=OutputStream(stream),
                text=clean,
                t_ms=_nonneg_int(fields.get("t_ms")),
            )
        )
    return tuple(lines)


def _parse_timings(raw: object) -> AttestationTimingsRecord | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    record = AttestationTimingsRecord(
        lock_ms=_nonneg_int(fields.get("lock_ms")),
        preparation_ms=_nonneg_int(fields.get("preparation_ms")),
        command_ms=_nonneg_int(fields.get("command_ms")),
        postprocessing_ms=_nonneg_int(fields.get("postprocessing_ms")),
        worker_ms=_nonneg_int(fields.get("worker_ms")),
        publication_ms=_nonneg_int(fields.get("publication_ms")),
    )
    return record if record.to_wire() else None


def _parse_pipeline_health(
    snapshot: dict[str, object],
) -> AttestationPipelineHealthRecord | None:
    raw = snapshot.get("pipeline")
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    version_raw = snapshot.get("worker_version")
    version = version_raw if isinstance(version_raw, str) and 0 < len(version_raw) <= 64 else None  # noqa: PLR2004
    configured_raw = fields.get("stats_configured")
    stats_configured = configured_raw if isinstance(configured_raw, bool) else None
    origin_raw = fields.get("stats_origin")
    stats_origin = (
        origin_raw if isinstance(origin_raw, str) and 0 < len(origin_raw) <= 128 else None  # noqa: PLR2004
    )
    pending = _nonneg_int(fields.get("outbox_pending"), 65536)
    ok_ms = _nonneg_int(fields.get("last_delivery_ok_unix_ms"), MAX_SAFE_INT)
    ok_at = round(ok_ms / 1000.0, 3) if ok_ms is not None and ok_ms > 0 else None
    err_raw = fields.get("last_delivery_error")
    err = scrub_output_text(err_raw)[:200] if isinstance(err_raw, str) and err_raw.strip() else None
    record = AttestationPipelineHealthRecord(
        worker_version=version,
        stats_configured=stats_configured,
        stats_origin=stats_origin,
        outbox_pending=pending,
        last_delivery_ok_at=ok_at,
        last_delivery_error=err,
    )
    return record if record.to_wire() else None


def _parse_slot_limit(snapshot: dict[str, object] | None) -> int | None:
    """The warm-slot limit a live paired worker published; never derived on this side."""
    if snapshot is None:
        return None
    return _nonneg_int(snapshot.get("slot_limit"), MAX_SLOT_LIMIT) or None


def _parse_artifact_meta(fields: dict[str, object]) -> AttestationArtifactMeta:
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
    slot = _nonneg_int(fields.get("slot"), MAX_SLOT_LIMIT)
    return AttestationArtifactMeta(repo=repo, branch=branch, commit=commit, slot=slot)


def _parse_one_active(
    fields: dict[str, object], now: float, default_kind: RequestKind
) -> ActiveAttestationRecord | None:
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
    stage = (
        AttestationStage(stage_raw)
        if isinstance(stage_raw, str) and stage_raw in VALID_STAGES
        else None
    )
    stage_ms = _nonneg_int(fields.get("stage_started_unix_ms"), MAX_SAFE_INT)
    cmd_raw = fields.get("command")
    command = (
        scrub_output_text(cmd_raw)[:MAX_COMMAND_CHARS]
        if isinstance(cmd_raw, str) and cmd_raw.strip()
        else f"soldr {action}" + (f" -p {crate}" if crate else "")
    )
    truncated_raw = fields.get("output_truncated")
    return ActiveAttestationRecord(
        command=command,
        crate=crate,
        elapsed_s=elapsed_s,
        cpu_pct=0.0,
        session=session,
        kind=default_kind,
        action=action,
        meta=_parse_artifact_meta(fields),
        target=target,
        stage=stage,
        stage_elapsed_s=round(max(0.0, now - stage_ms / 1000.0), 1) if stage_ms else None,
        started_at=started_at,
        timings=_parse_timings(fields),
        output_lines_total=_nonneg_int(fields.get("output_lines_total"), MAX_SAFE_INT),
        output_truncated=truncated_raw if isinstance(truncated_raw, bool) else None,
        output_tail=_parse_tail(fields.get("output_tail"), MAX_ACTIVE_TAIL_LINES),
    )


def _parse_snapshot_active(
    snapshot: dict[str, object], now: float, default_kind: RequestKind
) -> list[ActiveAttestationRecord]:
    raw_active = snapshot.get("active")
    if not isinstance(raw_active, list):
        return []
    out: list[ActiveAttestationRecord] = []
    for item in cast("list[object]", raw_active)[:MAX_ATTESTATION_REQUESTS]:
        if isinstance(item, dict):
            parsed = _parse_one_active(cast("dict[str, object]", item), now, default_kind)
            if parsed is not None:
                out.append(parsed)
    return out


def _parse_snapshot_recent(
    snapshot: dict[str, object], default_kind: RequestKind
) -> list[RecentAttestationRecord]:
    raw_recent = snapshot.get("recent")
    if not isinstance(raw_recent, list):
        return []
    out: list[RecentAttestationRecord] = []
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
        out.append(
            RecentAttestationRecord(
                session=session,
                kind=default_kind,
                action=action,
                crate=crate,
                target=target,
                meta=_parse_artifact_meta(fields),
                exit_code=exit_code,
                started_at=round(started_ms / 1000.0, 3),
                finished_at=round(finished_ms / 1000.0, 3),
                output_lines_total=_nonneg_int(fields.get("output_lines_total"), MAX_SAFE_INT) or 0,
                output_truncated=fields.get("output_truncated") is True,
                output_tail=_parse_tail(fields.get("output_tail"), MAX_RECENT_TAIL_LINES),
                timings=_parse_timings(fields.get("timing")),
            )
        )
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


class RequestKind(Enum):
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

    requests: tuple[ActiveAttestationRecord, ...]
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


def _match_request_index(argv: list[str], requests: list[ActiveAttestationRecord]) -> int | None:
    """Match a daemon compile process back to a unique active request by session or crate."""
    session_matches: list[int] = []
    for idx, req in enumerate(requests):
        if (
            req.session is not None
            and len(req.session) >= MIN_SESSION_MATCH_LEN
            and any(req.session in arg for arg in argv)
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
            if req.crate is not None and _normalize_crate_name(req.crate) == norm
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

    def request(
        self, top: Task, tree: list[Task], uptime_s: float, span: int
    ) -> ActiveAttestationRecord:
        command = short_command(self.argv(top.pid))
        crate = CRATE_FLAG.search(command)
        return ActiveAttestationRecord(
            command=command,
            crate=crate.group(1) if crate else None,
            elapsed_s=round(max(0.0, uptime_s - top.start / self.hz), 1),
            cpu_pct=share(sum(self.delta(t) for t in tree), span),
        )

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
        requests: list[ActiveAttestationRecord] = []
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
            requests=tuple(requests),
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
    ) -> list[ActiveAttestationRecord]:
        requests: list[ActiveAttestationRecord] = []
        for gate in gates:
            tree = subtree(gate, children)
            counted.update(t.pid for t in tree)
            argv = self.argv(gate.pid)
            session_id, crate, commit = _gate_label_from_argv(argv)
            requests.append(
                ActiveAttestationRecord(
                    command=short_command(argv),
                    crate=crate,
                    elapsed_s=round(max(0.0, uptime_s - gate.start / self.hz), 1),
                    cpu_pct=share(sum(self.delta(t) for t in tree), cpu_span),
                    session=session_id,
                    kind=RequestKind.GATE,
                    action="remote-gate",
                    meta=AttestationArtifactMeta(commit=commit),
                )
            )
        return requests

    def _attribute_daemon_cpu(
        self,
        daemon_pids: frozenset[int],
        tasks: dict[int, Task],
        requests: list[ActiveAttestationRecord],
        cpu_span: int,
    ) -> list[ActiveAttestationRecord]:
        if not requests or not daemon_pids or cpu_span <= 0:
            return requests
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
        updated: list[ActiveAttestationRecord] = []
        for req, extra_ticks in zip(requests, per_request_ticks, strict=True):
            if extra_ticks <= 0.0:
                updated.append(req)
                continue
            extra_pct = 100.0 * extra_ticks / cpu_span
            updated.append(replace(req, cpu_pct=round(min(100.0, req.cpu_pct + extra_pct), 2)))
        return updated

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

        paired_requests = self._attribute_daemon_cpu(
            daemon_cpu.paired_pids - paired_proc.direct_request_pids,
            tasks,
            _merge_requests(list(paired_proc.requests), paired_snap, now, RequestKind.PAIRED),
            cpu_span,
        )
        gate_requests = self._attribute_daemon_cpu(
            daemon_cpu.gate_pids - gate_direct_pids,
            tasks,
            _merge_requests(proc_gates, gate_snap, now, RequestKind.GATE),
            cpu_span,
        )
        requests = [*paired_requests, *gate_requests]

        total = sum(self.delta(tasks[pid]) for pid in counted if pid in tasks)
        self.prev = {(t.pid, t.start): t.ticks for t in tasks.values()}
        self.prev_uptime_s = uptime_s
        requests.sort(key=lambda r: r.elapsed_s, reverse=True)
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
        report = AttestationReport(
            running=len(requests),
            cpu_pct=share(total, cpu_span),
            requests=tuple(requests[:MAX_ATTESTATION_REQUESTS]),
            observed_at=now,
            pipeline=(
                _parse_pipeline_health(paired_meta_snap) if paired_meta_snap is not None else None
            ),
            slots=_parse_slot_limit(paired_snap),
            recent=tuple(_collect_recent_snapshots(paired_meta_snap, gate_snap)),
        )
        return report.to_wire()


def _collect_recent_snapshots(
    paired_snap: dict[str, object] | None, gate_snap: dict[str, object] | None
) -> list[RecentAttestationRecord]:
    recent: list[RecentAttestationRecord] = []
    if paired_snap is not None:
        recent.extend(_parse_snapshot_recent(paired_snap, RequestKind.PAIRED))
    if gate_snap is not None:
        recent.extend(_parse_snapshot_recent(gate_snap, RequestKind.GATE))
    recent.sort(key=lambda item: item.finished_at, reverse=True)
    return recent[:MAX_RECENT_ATTESTATIONS]


def _merge_requests(
    proc_requests: list[ActiveAttestationRecord],
    snapshot: dict[str, object] | None,
    now: float,
    kind: RequestKind,
) -> list[ActiveAttestationRecord]:
    """Combine live snapshot metadata with /proc CPU accounting."""
    if snapshot is None:
        return list(proc_requests)
    snap_requests = _parse_snapshot_active(snapshot, now, kind)
    if not snap_requests:
        return list(proc_requests)
    if len(proc_requests) == 1 and len(snap_requests) == 1:
        first = snap_requests[0]
        command = (
            proc_requests[0].command
            if not first.command or first.command == f"soldr {first.action or ''}"
            else first.command
        )
        return [replace(first, cpu_pct=proc_requests[0].cpu_pct, command=command)]
    by_session = {req.session: req for req in proc_requests if req.session is not None}
    used: set[str] = set()
    merged_list: list[ActiveAttestationRecord] = []
    for item in snap_requests:
        matched = by_session.get(item.session) if item.session is not None else None
        if matched is not None and item.session is not None:
            used.add(item.session)
            merged_list.append(replace(item, cpu_pct=matched.cpu_pct))
        else:
            merged_list.append(item)
    for req in proc_requests:
        if req.session is not None and req.session in used:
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
    kind: DiskKind
    labels: tuple[str, ...]
    mounts: tuple[str, ...]


@dataclass(frozen=True)
class Filesystem:
    type: FilesystemType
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
                {
                    "name": d.name,
                    "model": d.model,
                    "size_bytes": d.size_bytes,
                    "kind": d.kind.value,
                    "labels": list(d.labels),
                    "mounts": list(d.mounts),
                }
                for d in self.disks
            ],
            "filesystems": [
                {
                    "type": f.type.value,
                    "label": f.label,
                    "profile": f.profile,
                    "disks": list(f.disks),
                }
                for f in self.filesystems
            ],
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


def _kind(name: str, rotational: str) -> DiskKind:
    if name.startswith("nvme"):
        return DiskKind.NVME
    if name.startswith(("vd", "xvd")):
        return DiskKind.VIRTUAL
    return DiskKind.HDD if rotational == "1" else DiskKind.SSD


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
                out.append(
                    Filesystem(
                        FilesystemType.BTRFS,
                        _read(fs / "label")[:64],
                        profile,
                        tuple(disks),
                    )
                )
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
        "deploy_status",
        "dispatcher_telemetry",
        "ram_layer",
        "janitor",
        "power",
        "mem_guard",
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
MAX_422_RETRIES = 2
_MAX_ERROR_BODY_BYTES = 65536
_HTTP_UNPROCESSABLE = 422


@dataclass(frozen=True, slots=True)
class IngestResponse:
    """HTTP response returned by the ingest endpoint."""

    status: int
    body: bytes = b""
    build: str | None = None

    @property
    def ok(self) -> bool:
        return _HTTP_OK_MIN <= self.status <= _HTTP_OK_MAX

    def to_wire(self) -> dict[str, object]:
        return {
            "status": self.status,
            "body": self.body.decode("utf-8", errors="replace"),
        }


def _is_valid_optional_path(path: str) -> bool:
    if path in OPTIONAL_INGEST_FIELDS:
        return True
    top, sep, sub = path.partition(".")
    return sep == "." and top in OPTIONAL_INGEST_FIELDS and bool(sub) and "." not in sub


def _rejected_path_from_error(entry: dict[str, object]) -> str | None:
    err_type = entry.get("type")
    raw_loc = entry.get("loc")
    if not isinstance(err_type, str) or not isinstance(raw_loc, list) or not raw_loc:
        return None
    loc = cast("list[object]", raw_loc)
    parts = loc[1:] if len(loc) >= 2 and loc[0] == "body" else loc  # noqa: PLR2004
    top = parts[0]
    if not isinstance(top, str) or top not in OPTIONAL_INGEST_FIELDS:
        return None
    if len(parts) == 1:
        return None if err_type == "missing" else top
    if err_type == "missing":
        return top
    sub = parts[1]
    if (
        isinstance(sub, str)
        and sub
        and (
            top == "diagnostics" or (err_type == "extra_forbidden" and len(parts) == 2)  # noqa: PLR2004
        )
    ):
        return f"{top}.{sub}"
    return top


def parse_rejected_optional_fields(body: bytes) -> set[str]:
    """Extract top-level optional fields and nested optional paths rejected with HTTP 422."""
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
    detail = cast("dict[str, object]", parsed).get("detail")
    if not isinstance(detail, list):
        return set()
    rejected: set[str] = set()
    for raw_entry in cast("list[object]", detail):
        if not isinstance(raw_entry, dict):
            continue
        path = _rejected_path_from_error(cast("dict[str, object]", raw_entry))
        if path is not None:
            rejected.add(path)
    return rejected


# Backwards-compatible alias for earlier callers and tests.
parse_extra_forbidden_fields = parse_rejected_optional_fields


def _strip_optional_paths(
    payload: dict[str, object], paths: set[str]
) -> tuple[dict[str, object], set[str]]:
    top_level = {p for p in paths if p in OPTIONAL_INGEST_FIELDS}
    nested: dict[str, set[str]] = {}
    for path in paths:
        if "." not in path:
            continue
        top, _, sub = path.partition(".")
        if top in OPTIONAL_INGEST_FIELDS and sub and "." not in sub and top not in top_level:
            nested.setdefault(top, set()).add(sub)
    matched: set[str] = set()
    out: dict[str, object] = {}
    for key, val in payload.items():
        if key in top_level:
            matched.add(key)
            continue
        subkeys = nested.get(key)
        if subkeys and isinstance(val, dict):
            sub_dict = cast("dict[str, object]", val)
            present = subkeys & set(sub_dict)
            if present:
                for sub in present:
                    matched.add(f"{key}.{sub}")
                out[key] = {k: v for k, v in sub_dict.items() if k not in present}
                continue
        out[key] = val
    return out, matched


@final
class IngestFieldFilter:
    """Temporarily suppresses optional fields or subkeys rejected by an older ingest backend."""

    def __init__(self, cooldown_s: float = EXTRA_FORBIDDEN_COOLDOWN_S) -> None:
        self._cooldown_s = cooldown_s
        self._suppressed: dict[str, float] = {}

    def apply(self, values: dict[str, object], now_mono: float) -> dict[str, object]:
        expired = [name for name, retry_at in self._suppressed.items() if retry_at <= now_mono]
        for name in expired:
            del self._suppressed[name]
        if not self._suppressed:
            return values
        stripped, _ = _strip_optional_paths(values, set(self._suppressed))
        return stripped

    def suppress(self, fields: set[str], now_mono: float) -> list[str]:
        retry_at = now_mono + self._cooldown_s
        newly_added: list[str] = []
        for field_name in sorted(f for f in fields if _is_valid_optional_path(f)):
            if field_name not in self._suppressed:
                newly_added.append(field_name)
            self._suppressed[field_name] = retry_at
        return newly_added

    @property
    def active(self) -> frozenset[str]:
        return frozenset(self._suppressed)


# ---- cold telemetry hash gate and Protobuf ingest (forge-ci.com#231) ----

# Cold blocks the server keeps between samples, so an unchanged one need not travel again.
# `attestation`, `admin_jobs` and `gh_lanes` stay on every sample, because the server reads
# them from the sample they arrive with. `hardware` has its own schedule (HardwareReporter).
COLD_GATED_FIELDS = (
    "fleet",
    "btrfs_layers",
    "disk_janitor",
    "deploy_mode",
    "deploy_status",
    "dispatcher_telemetry",
    "power",
    "janitor",
)
# The server holds cold state in memory only: a restart loses it, so send it all this often.
COLD_RESYNC_S = 60.0
INGEST_PATH = "/api/ingest"
INGEST_V2_PATH = "/api/v2/ingest"
JSON_CONTENT_TYPE = "application/json"
PROTOBUF_CONTENT_TYPE = "application/x-protobuf"
BUILD_HEADER = "X-Forge-Build"
INGEST_FORMATS = ("json", "protobuf")
_PROTOBUF_UNSUPPORTED = frozenset({404, 415})


def canonical_json(value: object) -> bytes:
    return json.dumps(value, separators=(",", ":"), sort_keys=True).encode()


def content_digest(encoded: bytes) -> bytes:
    """The eight bytes that name a cold block's content (a little-endian ``fixed64``)."""
    return hashlib.blake2b(encoded, digest_size=8).digest()


@final
class ColdTelemetryGate:
    """Leaves an unchanged cold block out of a sample once the server acknowledged it.

    Every block is sent again after an ingest error, when the server's build changes and
    every ``resync_s`` seconds, so a restarted server holds the cold state again within
    that time without telling the agent that it lost it.
    """

    def __init__(self, resync_s: float = COLD_RESYNC_S) -> None:
        self._resync_s = resync_s
        self._acked: dict[str, bytes] = {}
        self._pending: dict[str, bytes] = {}
        self._synced_at: float | None = None
        self._build: str | None = None

    def apply(self, values: dict[str, object], now_mono: float) -> dict[str, object]:
        """``values`` without the gated blocks the server already holds."""
        if self._synced_at is None or now_mono - self._synced_at >= self._resync_s:
            self._acked = {}
            self._synced_at = None
        self._pending = {}
        out = dict(values)
        for name in COLD_GATED_FIELDS:
            block = values.get(name)
            if block is None:
                continue
            digest = content_digest(canonical_json(block))
            self._pending[name] = digest
            if self._acked.get(name) == digest:
                del out[name]
        return out

    def settle(self, status: int, now_mono: float, build: str | None = None) -> None:
        """Record how the server answered the sample that ``apply`` last returned."""
        restarted = build is not None and self._build not in {None, build}
        if build is not None:
            self._build = build
        if restarted or not _HTTP_OK_MIN <= status <= _HTTP_OK_MAX:
            self._acked = {}
            self._synced_at = None
            return
        self._acked = self._pending
        if self._synced_at is None:
            self._synced_at = now_mono


# The messages of schemas/telemetry.proto that an IngestEnvelope holds, as
# ``field=number:type``; ``?`` marks an `optional` field and ``*`` a `repeated` one.
# tests/test_agent.py compares this table with the generated bindings field for field.
_PB_SCHEMA: Final = {
    "IngestEnvelope": (
        "sample=1:SamplePoint hardware_hash=2:fixed64? hardware_json=3:bytes? "
        "power_status=4:PowerStatusBlock gh_lanes=5:RunnerLanesBlock attestation=6:ColdJsonBlock "
        "admin_jobs=7:ColdJsonBlock fleet=8:ColdJsonBlock btrfs_layers=9:ColdJsonBlock "
        "disk_janitor=10:ColdJsonBlock deploy_mode=11:ColdJsonBlock "
        "deploy_status=12:ColdJsonBlock dispatcher_telemetry=13:ColdJsonBlock "
        "ram_layer=14:ColdJsonBlock janitor=15:ColdJsonBlock mem_guard=16:ColdJsonBlock"
    ),
    "SamplePoint": (
        "ts_ms=1:int64 cpu_pct=2:float cpu_count=3:uint32 load1=4:float load5=5:float "
        "load15=6:float mem_total_bytes=7:uint64 mem_used_bytes=8:uint64 "
        "swap_total_bytes=9:uint64 swap_used_bytes=10:uint64 net_rx_bps=11:float "
        "net_tx_bps=12:float disk_read_bps=13:float disk_write_bps=14:float uptime_s=15:double "
        "diagnostics=16:Diagnostics gh_runner_slots=17:uint32? "
        "gh_runner_slots_updated_at=18:double? gh_jobs_running=19:uint64? "
        "gh_jobs_updated_at=20:double?"
    ),
    "Diagnostics": (
        "cpu=1:CpuDiagnostics psi=2:PsiDiagnostics power=3:PowerPoint jobs=4:JobCounts "
        "disk=5:DiskTotals vm=6:VmDiagnostics io_stalls=7:IoStallDiagnostics "
        "stack_stalls=8:StackStallDiagnostics disks=9:DiskPoint* "
        "net_resources=10:NetworkResourceList"
    ),
    "CpuDiagnostics": (
        "cpu_on_pct=1:float? cpu_user_pct=2:float? cpu_system_pct=3:float? "
        "cpu_iowait_pct=4:float? cpu_steal_pct=5:float? cpu_idle_pct=6:float? "
        "cpu_throttled_pct=7:float? cgroup_throttled_periods_pct=8:float? "
        "cgroup_throttled_units=9:uint32? procs_running=10:uint32? procs_blocked=11:uint32? "
        "cpu_ci_jobs_pct=12:float? cpu_attestation_pct=13:float? cpu_system_other_pct=14:float? "
        "cpu_max_core_pct=15:float? cpu_busy_cores=16:uint32? cpu_temp_max_c=17:float? "
        "cpu_freq_avg_mhz=18:float?"
    ),
    "PsiDiagnostics": (
        "cpu_some_pct=1:float? cpu_full_pct=2:float? io_some_pct=3:float? io_full_pct=4:float? "
        "memory_some_pct=5:float? memory_full_pct=6:float?"
    ),
    "PowerPoint": "cpu_power_w=1:float? cpu_power_cap_w=2:float? chassis_power_w=3:float?",
    "JobCounts": "ci_running=1:uint32? attestation_running=2:uint32? total_running=3:uint32?",
    "DiskTotals": (
        "flush_iops=1:float? flush_await_ms=2:float? discard_iops=3:float? "
        "discard_await_ms=4:float? max_queue_depth=5:float?"
    ),
    "VmDiagnostics": (
        "dirty_bytes=1:uint64? writeback_bytes=2:uint64? dirty_limit_bytes=3:uint64? "
        "dirty_limit_pct=4:float? dirty_background_limit_bytes=5:uint64? "
        "dirty_background_pct=6:float? write_cache_bytes=7:uint64? write_cache_util_pct=8:float? "
        "dirty_limit_ram_pct=9:float? write_cancel_pct=10:float? dirty_mode=11:DirtyMode? "
        "dirty_ratio=12:uint32? dirty_background_ratio=13:uint32? "
        "dirty_expire_centisecs=14:uint32? xfs_syncd_centisecs=15:uint32? pswpin_ps=16:float? "
        "pswpout_ps=17:float? pgmajfault_ps=18:float? compact_stall_ps=19:float? "
        "allocstall_ps=20:float? pgscan_direct_ps=21:float? workingset_refault_file_ps=22:float? "
        "shmem_bytes=23:uint64? shmem_ram_pct=24:float? "
        "anon_pages_bytes=25:uint64? slab_bytes=26:uint64? "
        "slab_reclaimable_bytes=27:uint64? slab_unreclaimable_bytes=28:uint64? "
        "gh_slice_anon_bytes=29:uint64? gh_slice_file_bytes=30:uint64? "
        "gh_slice_shmem_bytes=31:uint64? gh_slice_slab_bytes=32:uint64? "
        "gh_slice_zswapped_bytes=33:uint64?"
    ),
    "IoStallDiagnostics": (
        "source=1:IoStallSource samples=2:uint32 d_threads_avg=3:float d_threads_max=4:uint32 "
        "categories=5:IoStallAverages top_offenders=6:IoStallOffender*"
    ),
    "IoStallAverages": (
        "fsync=1:float syncfs=2:float btrfs_tx_commit=3:float btrfs_meta_rsv=4:float "
        "xfs_meta_log=5:float wbt_throttle=6:float discard_trim=7:float "
        "direct_io_writeback=8:float page_fault_read=9:float other=10:float"
    ),
    "IoStallOffender": (
        "comm=1:string category=2:IoStallCategory d_threads_avg=3:float o_direct_fds=4:uint32? "
        "o_sync_fds=5:uint32? write_bps=6:float?"
    ),
    "StackStallDiagnostics": (
        "source=1:StackStallSource categories=2:StackStallCounts cgroups=3:CgroupStackStall*"
    ),
    "StackStallCounts": (
        "fsync=1:uint32 direct_io=2:uint32 writeback=3:uint32 journal=4:uint32 other=5:uint32"
    ),
    "CgroupStackStall": "cgroup_id=1:uint64 name=2:string categories=3:StackStallCounts",
    "DiskPoint": (
        "device=1:string busy_pct=2:float queue_depth=3:float await_ms=4:float? read_bps=5:float "
        "write_bps=6:float read_iops=7:float? write_iops=8:float? read_await_ms=9:float? "
        "write_await_ms=10:float? flush_iops=11:float? flush_await_ms=12:float? "
        "discard_iops=13:float? discard_bps=14:float? discard_await_ms=15:float? "
        "in_flight=16:uint32? is_virtual=17:bool?"
    ),
    "NetworkResourceList": "resources=1:NetworkResourcePoint*",
    "NetworkResourcePoint": (
        "resource=1:string rx_bps=2:float cached_bps=3:float requests=4:uint32? "
        "source=5:NetworkResourceSource?"
    ),
    "PowerStatusBlock": "content_hash=1:fixed64 status=2:PowerStatus",
    "PowerStatus": (
        "observed_at=1:double profile=2:PowerProfile cpu_power_w=3:float? cpu_cap_w=4:float? "
        "cpu_short_term_cap_w=5:float? cpu_baseline_tdp_w=6:float? chassis_power_w=7:float? "
        "chassis_cap_w=8:float? circuit_name=9:string? circuit_max_continuous_w=10:float? "
        "socket_watts=11:float* avg_freq_mhz=12:float? governor=13:string? boost_enabled=14:bool? "
        "c_states_enabled=15:bool? cap_utilization_pct=16:float? tdp_reduction_pct=17:float? "
        "policy_drift=18:bool"
    ),
    "RunnerLanesBlock": "content_hash=1:fixed64 lanes=2:RunnerLaneList",
    "RunnerLaneList": "lanes=1:RunnerLane*",
    "RunnerLane": (
        "name=1:string max_slots=2:uint32 busy=3:uint32 seed_mode=4:SeedMode? "
        "seed_compile_s=5:uint32?"
    ),
    "ColdJsonBlock": "content_hash=1:fixed64 json=2:bytes?",
}
# Enum value names without their prefix, in number order from 1 (0 is *_UNSPECIFIED).
_PB_ENUMS: Final = {
    "DirtyMode": "RATIO BYTES",
    "IoStallSource": "STACK WCHAN",
    "IoStallCategory": (
        "FSYNC SYNCFS BTRFS_TX_COMMIT BTRFS_META_RSV XFS_META_LOG WBT_THROTTLE DISCARD_TRIM "
        "DIRECT_IO_WRITEBACK PAGE_FAULT_READ OTHER"
    ),
    "StackStallSource": "EBPF PROXY",
    "NetworkResourceSource": "URL_CACHE APT_CACHE ACTIONS_CACHE SNAPSHOT PROXY",
    "PowerProfile": "PERFORMANCE BALANCED ECO CUSTOM UNMANAGED",
    "SeedMode": "WARM COLD LEADER ELECT NOKEY",
}
# Proto fields whose JSON key has another name.
_PB_MODEL_NAMES: Final = {"cgroup_id": "id", "max_slots": "max"}
# Diagnostics sub-messages that hold its scalar fields, and the prefix their names drop.
_PB_DIAGNOSTIC_PREFIXES: Final = {
    "cpu": "",
    "psi": "psi_",
    "power": "",
    "jobs": "jobs_",
    "disk": "disk_",
}
# IngestEnvelope fields whose IngestSample field has another name.
_PB_ENVELOPE_NAMES: Final = {
    "hardware_hash": "hardware",
    "hardware_json": "hardware",
    "power_status": "power",
}
_PB_UINT_LIMITS: Final = {"uint32": 2**32 - 1, "uint64": 2**64 - 1, "int64": 2**63 - 1}
_PB_FLOAT32_MAX: Final = 3.4028234663852886e38
_PB_VARINT, _PB_FIXED64, _PB_BYTES, _PB_FIXED32 = 0, 1, 2, 5


@dataclass(frozen=True, slots=True)
class PbField:
    """One field of a schema message."""

    name: str
    number: int
    kind: str  # a scalar type, an enum of _PB_ENUMS or a message of _PB_SCHEMA
    label: str  # "" (no presence), "?" (optional) or "*" (repeated)


def _pb_fields(spec: str) -> tuple[PbField, ...]:
    out: list[PbField] = []
    for part in spec.split():
        name, _, rest = part.partition("=")
        number, _, kind = rest.partition(":")
        label = kind[-1] if kind[-1] in "?*" else ""
        out.append(PbField(name, int(number), kind.rstrip("?*"), label))
    return tuple(out)


PB_MESSAGES: Final = {name: _pb_fields(spec) for name, spec in _PB_SCHEMA.items()}
PB_ENUM_NUMBERS: Final = {
    name: {literal: number for number, literal in enumerate(spec.split(), 1)}
    for name, spec in _PB_ENUMS.items()
}


def _pb_varint(value: int) -> bytes:
    out = bytearray()
    while value > 0x7F:  # noqa: PLR2004
        out.append(value & 0x7F | 0x80)
        value >>= 7
    out.append(value)
    return bytes(out)


def _pb_key(number: int, wire_type: int) -> bytes:
    return _pb_varint(number << 3 | wire_type)


def _pb_len(number: int, payload: bytes) -> bytes:
    return _pb_key(number, _PB_BYTES) + _pb_varint(len(payload)) + payload


def _pb_payload(kind: str, value: object) -> tuple[int, bytes] | None:
    """Wire type and bytes of a scalar; None for an enum literal the schema does not know."""
    numbers = PB_ENUM_NUMBERS.get(kind)
    if numbers is not None:
        # "apt-cache" of NetworkResourceSource is NETWORK_RESOURCE_SOURCE_APT_CACHE.
        number = numbers.get(str(value).upper().replace("-", "_"))
        return None if number is None else (_PB_VARINT, _pb_varint(number))
    if kind == "string":
        text = str(value).encode()
        return _PB_BYTES, _pb_varint(len(text)) + text
    if kind == "bool":
        return _PB_VARINT, _pb_varint(1 if value else 0)
    number_value = cast("float | str", value)
    if kind == "float":
        clamped = max(-_PB_FLOAT32_MAX, min(_PB_FLOAT32_MAX, float(number_value)))
        return _PB_FIXED32, struct.pack("<f", clamped)
    if kind == "double":
        return _PB_FIXED64, struct.pack("<d", float(number_value))
    # The models allow a 20-digit cgroup id, which is more than a uint64 holds.
    return _PB_VARINT, _pb_varint(min(max(int(number_value), 0), _PB_UINT_LIMITS[kind]))


def _pb_children(spec: PbField, value: object) -> bytes:
    if spec.kind == "Diagnostics":
        return _pb_len(spec.number, _pb_diagnostics(cast("dict[str, object]", value)))
    if spec.label == "*":
        items = cast("list[dict[str, object]]", value)
        return b"".join(_pb_len(spec.number, _pb_message(spec.kind, item)) for item in items)
    if isinstance(value, list):
        # A list message (RunnerLaneList, NetworkResourceList) keeps [] apart from None.
        inner = PB_MESSAGES[spec.kind][0]
        return _pb_len(spec.number, _pb_children(inner, cast("object", value)))
    return _pb_len(spec.number, _pb_message(spec.kind, cast("dict[str, object]", value)))


def _pb_message(name: str, values: dict[str, object], prefix: str = "") -> bytes:
    """Encode the JSON of a model as the message that mirrors it spec for spec.

    A key that is absent or None leaves its spec unset.
    """
    out = bytearray()
    for spec in PB_MESSAGES[name]:
        value = values.get(prefix + _PB_MODEL_NAMES.get(spec.name, spec.name))
        if value is None:
            continue
        if spec.kind in PB_MESSAGES:
            out += _pb_children(spec, value)
        elif spec.label == "*":
            parts = [_pb_payload(spec.kind, item) for item in cast("list[object]", value)]
            packed = b"".join(part[1] for part in parts if part is not None)
            if packed:
                out += _pb_len(spec.number, packed)
        elif spec.label == "?" or value not in {0, ""}:
            encoded = _pb_payload(spec.kind, value)
            if encoded is not None:
                out += _pb_key(spec.number, encoded[0]) + encoded[1]
    return bytes(out)


def _pb_diagnostics(values: dict[str, object]) -> bytes:
    out = bytearray()
    for spec in PB_MESSAGES["Diagnostics"]:
        prefix = _PB_DIAGNOSTIC_PREFIXES.get(spec.name)
        if prefix is not None:
            # A group stays absent until one of its fields is set.
            group = _pb_message(spec.kind, values, prefix)
            if group:
                out += _pb_len(spec.number, group)
        elif spec.name == "disks":
            devices = cast("dict[str, dict[str, object]]", values.get("devices") or {})
            for device, point in devices.items():
                out += _pb_len(spec.number, _pb_message(spec.kind, {**point, "device": device}))
        elif values.get(spec.name) is not None:
            out += _pb_children(spec, values[spec.name])
    return bytes(out)


def encode_ingest_envelope(values: dict[str, object]) -> bytes:
    """A sample in the JSON shape of ``/api/ingest`` as ``forge.telemetry.v1.IngestEnvelope``.

    Standard library only: the agent container holds no Protobuf runtime.
    """
    out = bytearray()
    for spec in PB_MESSAGES["IngestEnvelope"]:
        if spec.name == "sample":
            out += _pb_len(spec.number, _pb_message(spec.kind, values))
            continue
        block = values.get(_PB_ENVELOPE_NAMES.get(spec.name, spec.name))
        if block is None:
            continue
        encoded = canonical_json(block)
        digest = _pb_key(1, _PB_FIXED64) + content_digest(encoded)
        if spec.kind == "fixed64":
            out += _pb_key(spec.number, _PB_FIXED64) + content_digest(encoded)
        elif spec.kind == "bytes":
            out += _pb_len(spec.number, encoded)
        elif spec.kind == "ColdJsonBlock":
            out += _pb_len(spec.number, digest + _pb_len(2, encoded))
        else:
            # PowerStatusBlock and RunnerLanesBlock: the hash, then the typed message.
            out += _pb_len(spec.number, digest + _pb_children(PB_MESSAGES[spec.kind][1], block))
    return bytes(out)


def ingest_v2_url(url: str) -> str | None:
    """The Protobuf endpoint beside a ``.../api/ingest`` URL; None for any other URL."""
    parts = urllib.parse.urlsplit(url)
    if not parts.path.endswith(INGEST_PATH):
        return None
    path = parts.path.removesuffix(INGEST_PATH) + INGEST_V2_PATH
    return urllib.parse.urlunsplit(parts._replace(path=path))


def post_ingest(
    url: str, token: str, body: bytes, content_type: str, host: str | None = None
) -> IngestResponse:
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https" or not parts.hostname:
        msg = f"not an https URL: {url}"
        raise ValueError(msg)
    connection = http.client.HTTPSConnection(parts.hostname, parts.port, timeout=10)
    try:
        connection.request(
            "POST",
            parts.path or "/",
            body=body,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": content_type,
                "User-Agent": "forge-metrics-agent/1",
                **({"X-Forge-Host": host} if host else {}),
            },
        )
        response = connection.getresponse()
        return IngestResponse(
            status=response.status,
            body=response.read(_MAX_ERROR_BODY_BYTES),
            build=response.getheader(BUILD_HEADER),
        )
    finally:
        connection.close()


def post_sample(
    url: str, token: str, values: dict[str, object], host: str | None = None
) -> tuple[int, bytes]:
    response = post_ingest(url, token, json.dumps(values).encode(), JSON_CONTENT_TYPE, host)
    return response.status, response.body


@final
class IngestSender:
    """Posts a sample as JSON or, when asked to, as a Protobuf ``IngestEnvelope``.

    A server without the Protobuf endpoint answers 404 or 415. The sender then posts the
    same sample as JSON and stays on JSON until the agent restarts.
    """

    def __init__(
        self,
        url: str,
        token: str,
        host: str | None,
        *,
        ingest_format: str = "json",
        transport: Callable[[str, str, bytes, str, str | None], IngestResponse] = post_ingest,
    ) -> None:
        self._url = url
        self._token = token
        self._host = host
        self._transport = transport
        self._v2_url = ingest_v2_url(url) if ingest_format == "protobuf" else None
        # The server's X-Forge-Build of the last answer: it changes when a new build starts.
        self.build: str | None = None

    @property
    def protobuf(self) -> bool:
        return self._v2_url is not None

    def _post_protobuf(self, payload: dict[str, object]) -> IngestResponse | None:
        if self._v2_url is None:
            return None
        try:
            body = encode_ingest_envelope(payload)
        except (TypeError, ValueError, OverflowError, struct.error) as exc:
            reason = f"cannot encode the sample: {exc}"
        else:
            response = self._transport(
                self._v2_url, self._token, body, PROTOBUF_CONTENT_TYPE, self._host
            )
            if response.status not in _PROTOBUF_UNSUPPORTED:
                return response
            reason = f"HTTP {response.status}"
        log(f"protobuf ingest unavailable ({reason}); posting JSON from now on")
        self._v2_url = None
        return None

    def __call__(self, payload: dict[str, object]) -> IngestResponse:
        response = self._post_protobuf(payload)
        if response is None:
            body = json.dumps(payload).encode()
            response = self._transport(self._url, self._token, body, JSON_CONTENT_TYPE, self._host)
        self.build = response.build
        return response


def post(url: str, token: str, values: dict[str, object], host: str | None = None) -> int:
    code, _ = post_sample(url, token, values, host)
    return code


def _coerce_ingest_response(result: tuple[int, bytes] | IngestResponse) -> IngestResponse:
    if isinstance(result, IngestResponse):
        return result
    status, body = result
    return IngestResponse(status=status, body=body)


def send_sample(
    sender: Callable[[dict[str, object]], tuple[int, bytes] | IngestResponse],
    values: dict[str, object],
    field_filter: IngestFieldFilter,
    now_mono: float,
) -> int:
    """Send a sample, stripping rejected optional fields and retrying up to 2 times on 422."""
    payload = field_filter.apply(values, now_mono)
    response = _coerce_ingest_response(sender(payload))
    retries = 0
    while response.status == _HTTP_UNPROCESSABLE and retries < MAX_422_RETRIES:
        rejected = parse_rejected_optional_fields(response.body)
        next_payload, matched = _strip_optional_paths(payload, rejected)
        if not matched:
            break
        added = field_filter.suppress(matched, now_mono)
        if added:
            fields = ", ".join(added)
            cooldown = int(EXTRA_FORBIDDEN_COOLDOWN_S)
            log(f"ingest rejected optional fields ({fields}); suppressing for {cooldown}s")
        payload = next_payload
        retries += 1
        response = _coerce_ingest_response(sender(payload))
    if response.status == _HTTP_UNPROCESSABLE:
        remaining = sorted(parse_rejected_optional_fields(response.body))
        detail = (
            f"remaining rejected optional fields: {', '.join(remaining)}"
            if remaining
            else "no strippable optional fields"
        )
        log(f"warning: ingest still returned 422 after {retries} retry(s) ({detail})")
    return response.status


def log(message: str) -> None:
    print(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} {message}", file=sys.stderr)


ADMIN_SNAPSHOT = Path("/run/forge-metrics-admin/jobs.json")
ADMIN_UNIT_LIMIT = 64
ADMIN_SNAPSHOT_MAX_AGE_S = 20
ADMIN_UNIT_NAME_RE = re.compile(r"^[a-zA-Z0-9_.@:-]+\.(service|timer)$")
MAX_ADMIN_UNIT_NAME_LEN = 160
MAX_ADMIN_FIELD_LEN = 32
MAX_EXIT_STATUS = 255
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


@dataclass(frozen=True, slots=True)
class AdminRun:
    """Most recent completed run metadata for an admin oneshot systemd unit."""

    finished_at: int | float
    duration_s: int | float
    result: str
    exit_status: int | None = None

    def to_wire(self) -> dict[str, object]:
        return {
            "finished_at": self.finished_at,
            "duration_s": self.duration_s,
            "result": self.result,
            "exit_status": self.exit_status,
        }


@dataclass(frozen=True, slots=True)
class AdminUnit:
    """Validated systemd unit status entry included in ``AdminJobsSnapshot``."""

    name: str
    active: str
    sub: str
    oneshot: bool
    last_run: AdminRun | None = None

    def to_wire(self) -> dict[str, object]:
        return {
            "name": self.name,
            "active": self.active,
            "sub": self.sub,
            "oneshot": self.oneshot,
            "last_run": self.last_run.to_wire() if self.last_run is not None else None,
        }


@dataclass(frozen=True, slots=True)
class AdminJobsSnapshot:
    """Validated ``/run/forge-metrics-admin/jobs.json`` snapshot for admin-droplet."""

    observed_at: int | float
    units: tuple[AdminUnit, ...]
    quick_online: int
    quick_busy: int

    def to_wire(self) -> dict[str, object]:
        return {
            "observed_at": self.observed_at,
            "units": [unit.to_wire() for unit in self.units],
            "quick_online": self.quick_online,
            "quick_busy": self.quick_busy,
        }


def _resolve_binary(name: str, fallback: str) -> str:
    """Resolve a host binary from PATH (needed on NixOS), falling back to a standard path."""
    return shutil.which(name) or fallback


def systemctl(*args: str) -> str:
    return subprocess.run(  # noqa: S603
        (_resolve_binary("systemctl", "/usr/bin/systemctl"), "--no-pager", *args),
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
        SystemdActiveState.ACTIVATING.value,
        SystemdActiveState.DEACTIVATING.value,
    }:
        return None
    started = int(fields.get("InactiveExitTimestampMonotonic", "0"))
    ended = int(fields.get("InactiveEnterTimestampMonotonic", "0"))
    if fields.get("SubState") == "exited":
        ended = int(fields.get("ExecMainExitTimestampMonotonic", "0"))
    if started <= 0 or ended < started:
        return None
    return AdminRun(
        finished_at=boot_wall + ended / 1e6,
        duration_s=(ended - started) / 1e6,
        result=fields.get("Result", "unknown"),
        exit_status=int(fields["ExecMainStatus"]) if fields.get("ExecMainCode") == "1" else None,
    ).to_wire()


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


def _nonneg_finite_number(value: object) -> int | float | None:
    if (
        type(value) in {int, float}
        and isinstance(value, int | float)
        and math.isfinite(value)
        and value >= 0
    ):
        return value
    return None


def _bounded_admin_str(value: object, max_len: int = MAX_ADMIN_FIELD_LEN) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text or len(text) > max_len or SURROGATE.search(text) is not None:
        return None
    return text


def _parse_admin_run(raw: object) -> AdminRun | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    finished_at = _nonneg_finite_number(fields.get("finished_at"))
    duration_s = _nonneg_finite_number(fields.get("duration_s"))
    result = _bounded_admin_str(fields.get("result"))
    raw_exit = fields.get("exit_status")
    exit_status = None if raw_exit is None else _nonneg_int(raw_exit, MAX_EXIT_STATUS)
    if (
        finished_at is None
        or duration_s is None
        or result is None
        or (raw_exit is not None and exit_status is None)
    ):
        return None
    return AdminRun(
        finished_at=finished_at,
        duration_s=duration_s,
        result=result,
        exit_status=exit_status,
    )


def _parse_admin_unit(raw: object) -> AdminUnit | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    name = fields.get("name")
    active = _bounded_admin_str(fields.get("active"))
    sub = _bounded_admin_str(fields.get("sub"))
    oneshot = fields.get("oneshot")
    if (
        not isinstance(name, str)
        or len(name) > MAX_ADMIN_UNIT_NAME_LEN
        or not ADMIN_UNIT_NAME_RE.fullmatch(name)
        or active is None
        or sub is None
        or not isinstance(oneshot, bool)
    ):
        return None
    return AdminUnit(
        name=name,
        active=active,
        sub=sub,
        oneshot=oneshot,
        last_run=_parse_admin_run(fields.get("last_run")),
    )


def parse_admin_jobs_snapshot(raw: dict[str, object], now: float) -> AdminJobsSnapshot | None:
    """Validate and bound a raw admin-jobs JSON snapshot against the ingest schema."""
    observed = _nonneg_finite_number(raw.get("observed_at"))
    quick_online = _nonneg_int(raw.get("quick_online"), MAX_RUNNER_SLOTS)
    quick_busy = _nonneg_int(raw.get("quick_busy"), MAX_RUNNER_SLOTS)
    raw_units = raw.get("units")
    if (
        observed is None
        or not 0 <= now - float(observed) <= ADMIN_SNAPSHOT_MAX_AGE_S
        or quick_online is None
        or quick_busy is None
        or not isinstance(raw_units, list)
    ):
        return None
    units: list[AdminUnit] = []
    for item in cast("list[object]", raw_units):
        if len(units) >= ADMIN_UNIT_LIMIT:
            break
        parsed = _parse_admin_unit(item)
        if parsed is not None:
            units.append(parsed)
    return AdminJobsSnapshot(
        observed_at=observed,
        units=tuple(units),
        quick_online=quick_online,
        quick_busy=quick_busy,
    )


def read_admin_jobs_snapshot(path: Path, now: float) -> AdminJobsSnapshot | None:
    """Read and validate ``/run/forge-metrics-admin/jobs.json``."""
    raw = _read_bounded_json_object(path)
    return parse_admin_jobs_snapshot(raw, now) if raw is not None else None


def attach_admin_jobs(
    values: dict[str, object],
    host: str | None,
    path: Path,
    now: float,
) -> None:
    if host != "admin-droplet":
        return
    snapshot = read_admin_jobs_snapshot(path, now)
    if snapshot is not None:
        values["admin_jobs"] = snapshot.to_wire()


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


@dataclass(frozen=True, slots=True)
class DrainIntent:
    """Observed drain marker from ``/run/gh-runner/drain``."""

    owner: str | None = None
    reason: str | None = None
    rollout_id: str | None = None
    expires_at: int | float | None = None

    def to_wire(self) -> dict[str, object]:
        out: dict[str, object] = {}
        if self.owner is not None:
            out["owner"] = self.owner
        if self.reason is not None:
            out["reason"] = self.reason
        if self.rollout_id is not None:
            out["rollout_id"] = self.rollout_id
        if self.expires_at is not None:
            out["expires_at"] = self.expires_at
        return out


@dataclass(frozen=True, slots=True)
class DeployMarker:
    """Observed deploy lock marker from ``/var/lib/gh-runner-deploy/lock``."""

    owner: str | None = None
    step: str | None = None
    ref: str | None = None

    def to_wire(self) -> dict[str, object]:
        out: dict[str, object] = {}
        if self.owner is not None:
            out["owner"] = self.owner
        if self.step is not None:
            out["step"] = self.step
        if self.ref is not None:
            out["ref"] = self.ref
        return out


@dataclass(frozen=True, slots=True)
class FleetObservation:
    """Combined host-side drain and deploy lock observation."""

    drain: DrainIntent | None = None
    deploy: DeployMarker | None = None

    def to_wire(self) -> dict[str, object]:
        out: dict[str, object] = {}
        if self.drain is not None:
            out["drain"] = self.drain.to_wire()
        if self.deploy is not None:
            out["deploy"] = self.deploy.to_wire()
        return out


DRAIN_PROGRESS_MAX_AGE_S = 120.0
DRAIN_PROGRESS_STATES = frozenset({"none", "cordoned", "draining", "drained"})
BOOT_ID_PATH = Path("/proc/sys/kernel/random/boot_id")


def read_boot_id(path: Path = BOOT_ID_PATH) -> str | None:
    try:
        boot_id = path.read_text(encoding="ascii").strip()
    except (OSError, ValueError):
        return None
    return boot_id or None


def _progress_block(doc: object, now: float, boot_id: str) -> dict[str, object] | None:
    if not isinstance(doc, dict):
        return None
    report = cast("dict[str, object]", doc)
    updated_at = report.get("updated_at")
    if type(updated_at) not in (int, float) or not math.isfinite(cast("float", updated_at)):
        return None
    if not -TELEMETRY_FUTURE_SKEW_S <= now - cast("float", updated_at) <= DRAIN_PROGRESS_MAX_AGE_S:
        return None
    block = report.get("drain_progress")
    if not isinstance(block, dict):
        return None
    progress = cast("dict[str, object]", block)
    in_flight = progress.get("in_flight")
    well_formed = (
        progress.get("state") in DRAIN_PROGRESS_STATES
        and progress.get("boot_id") == boot_id
        and type(in_flight) is int
        and in_flight >= 0
    )
    return progress if well_formed else None


def read_drain_progress(path: Path, now: float, boot_id: str | None) -> dict[str, object] | None:
    """The dispatcher's ``drain_progress`` block (gh-runner#1031) from its lane report.

    ``None`` means "no information", never "not draining": the report is missing,
    unreadable or older than ``DRAIN_PROGRESS_MAX_AGE_S``, the block is missing or
    malformed, or it was written on another boot than ``boot_id``.
    """
    if boot_id is None:
        return None
    try:
        with path.open("rb") as handle:
            doc = cast("object", json.loads(handle.read(MAX_TELEMETRY_JSON_BYTES)))
    except (OSError, ValueError, RecursionError):
        return None
    return _progress_block(doc, now, boot_id)


def _drain_requests(drain: dict[str, object]) -> list[tuple[dict[str, object], object]]:
    """Each request of a drain file body with its deadline (``until``; legacy ``expires_at``)."""
    requests = drain.get("requests")
    if isinstance(requests, list):
        return [
            (cast("dict[str, object]", item), cast("dict[str, object]", item).get("until"))
            for item in cast("list[object]", requests)
            if isinstance(item, dict)
        ]
    return [(drain, drain.get("expires_at") if drain.get("version", 1) == 1 else None)]


def _deadline(value: object) -> int | float | None:
    if type(value) in (int, float) and math.isfinite(cast("float", value)):
        return cast("int | float", value)
    return None


def live_drain_intent(drain: dict[str, object], now: float) -> DrainIntent | None:
    """The live request with the latest deadline in a drain file body, or ``None``.

    A request whose deadline has passed is absent, so a lapsed one is never reported
    as draining before gh-runner's expire timer rewrites the file. A body that is
    not readable JSON is an active hold (the safe reading), as in gh-runner.
    """
    if not drain:
        return DrainIntent()
    live = [
        (request, deadline)
        for request, until in _drain_requests(drain)
        if (deadline := _deadline(until)) is None or now < deadline
    ]
    if not live:
        return None
    request, deadline = max(live, key=lambda item: math.inf if item[1] is None else item[1])
    intent = marker_fields(request, ("owner", "rollout_id"))
    reason = marker_fields(drain, ("reason",)).get("reason") if request is drain else None
    return DrainIntent(
        owner=cast("str | None", intent.get("owner")),
        reason=cast("str | None", reason),
        rollout_id=cast("str | None", intent.get("rollout_id")),
        expires_at=deadline if type(deadline) is int and 0 < deadline <= MAX_SAFE_INT else None,
    )


def observe_drain(
    drain: dict[str, object] | None, progress: dict[str, object] | None, now: float
) -> DrainIntent | None:
    """Drain state: the dispatcher's fresh progress block, else the drain file per request expiry.

    The drain file's expiry vetoes a progress block that outlives its request (up to
    ``DRAIN_PROGRESS_MAX_AGE_S``), so a lapsed request is never reported as draining.
    """
    from_file = live_drain_intent(drain, now) if drain is not None else None
    if progress is None:
        return from_file
    if progress.get("state") == "none" or from_file is None:
        return None
    named = marker_fields(progress, ("owner", "rollout_id"))
    return DrainIntent(
        owner=cast("str | None", named.get("owner", from_file.owner)),
        reason=from_file.reason,
        rollout_id=cast("str | None", named.get("rollout_id", from_file.rollout_id)),
        expires_at=from_file.expires_at,
    )


def read_fleet_observation(
    drain_dir: Path,
    deploy_dir: Path,
    *,
    now: float | None = None,
    lane_report: Path | None = None,
    boot_id: str | None = None,
) -> FleetObservation | None:
    clock = time.time() if now is None else now
    try:
        # Both directories must be visible before absence counts as inactive.
        drain_dir.stat()
        deploy_dir.stat()
        drain = policy_marker(drain_dir / "drain")
        deploy = policy_marker(deploy_dir / "lock")
    except OSError:
        return None

    progress = read_drain_progress(lane_report, clock, boot_id) if lane_report is not None else None
    drain_intent = observe_drain(drain, progress, clock)

    deploy_marker: DeployMarker | None = None
    if deploy is not None:
        deployment = marker_fields(deploy, ("owner", "step", "ref", "state"))
        state = deployment.pop("state", None)
        step = deployment.get("step", state)
        deploy_marker = DeployMarker(
            owner=cast("str | None", deployment.get("owner")),
            step=cast("str | None", step),
            ref=cast("str | None", deployment.get("ref")),
        )
    return FleetObservation(drain=drain_intent, deploy=deploy_marker)


def fleet_observation(
    drain_dir: Path,
    deploy_dir: Path,
    *,
    now: float | None = None,
    lane_report: Path | None = None,
    boot_id: str | None = None,
) -> dict[str, object] | None:
    observed = read_fleet_observation(
        drain_dir, deploy_dir, now=now, lane_report=lane_report, boot_id=boot_id
    )
    return observed.to_wire() if observed is not None else None


def attach_fleet_observation(values: dict[str, object], host: str | None) -> None:
    if host is not None and host.startswith("dell-"):
        observation = fleet_observation(
            Path("/run/gh-runner"),
            Path("/var/lib/gh-runner-deploy"),
            lane_report=LANE_REPORT_SNAPSHOT,
            boot_id=read_boot_id(),
        )
        if observation is not None:
            values["fleet"] = observation


GATE_SNAPSHOT = ATTESTATION_SNAPSHOT_DIR / "remote-gates.json"
GATE_STAGE_MAP: dict[str, AttestationStage] = {
    "setup": AttestationStage.SETUP,
    "preflight": AttestationStage.SETUP,
    "prerequisite": AttestationStage.PREPARE,
    "prepare": AttestationStage.PREPARE,
    "dylint": AttestationStage.DYLINT,
    "rust": AttestationStage.GATE,
    "gate": AttestationStage.GATE,
    "verify": AttestationStage.VERIFY,
    "return": AttestationStage.RETURN,
}


def remote_gates_snapshot_path() -> Path:
    explicit = _env.get(EnvKey.FORGE_REMOTE_GATES_SNAPSHOT)
    if explicit:
        return Path(explicit)
    live_dir = _env.get(EnvKey.FORGE_ATTESTATION_LIVE_DIR)
    if live_dir:
        return Path(live_dir) / "remote-gates.json"
    return GATE_SNAPSHOT


def journalctl_tail(unit: str, lines: int = 40) -> list[str]:
    result = subprocess.run(  # noqa: S603
        (
            _resolve_binary("journalctl", "/usr/bin/journalctl"),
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


def parse_gate_journal(lines: list[str]) -> tuple[AttestationStage | None, list[dict[str, object]]]:
    stage: AttestationStage | None = None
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
        stream = (
            OutputStream.STDERR
            if clean.startswith(("[FAIL]", "error:", "error["))
            else OutputStream.STDOUT
        )
        tail.append({"stream": stream.value, "text": clean})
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
            "stage": (stage or AttestationStage.GATE).value,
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
NET_FETCH_SOURCES: frozenset[str] = frozenset(m.value for m in NetworkResourceSource)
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
_CACHE_HIT_STATUSES: frozenset[str] = frozenset(
    {
        NginxCacheStatus.HIT.value,
        NginxCacheStatus.STALE.value,
        NginxCacheStatus.UPDATING.value,
        NginxCacheStatus.REVALIDATED.value,
    }
)
_CACHE_MISS_STATUSES: frozenset[str] = frozenset(
    {
        NginxCacheStatus.MISS.value,
        NginxCacheStatus.EXPIRED.value,
    }
)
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
        or status == NginxCacheStatus.BYPASS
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


@dataclass(frozen=True, slots=True)
class NetFetchEntry:
    resource: str
    rx_bps: float
    cached_bps: float
    source: NetworkResourceSource
    requests: int | None = None

    def to_wire(self) -> dict[str, object]:
        out: dict[str, object] = {
            "resource": self.resource,
            "rx_bps": self.rx_bps,
            "cached_bps": self.cached_bps,
            "source": self.source.value,
        }
        if self.requests is not None:
            out["requests"] = self.requests
        return out


def _parse_net_fetch_snapshot(path: Path, now: float) -> tuple[NetFetchEntry, ...] | None:
    """Read and type an optional fresh ``/run/forge/net-fetch.json`` snapshot."""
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
    out: list[NetFetchEntry] = []
    for item in cast("list[object]", raw_items)[: NET_FETCH_MAX_RESOURCES * 2]:
        if not isinstance(item, dict):
            continue
        fields = cast("dict[str, object]", item)
        raw_name = fields.get("resource")
        name = sanitize_net_resource(raw_name) if isinstance(raw_name, str) else None
        rx_bps = _bounded_rate(fields.get("rx_bps"))
        cached_bps = _bounded_rate(fields.get("cached_bps", 0.0))
        if name is None or rx_bps is None or cached_bps is None:
            continue
        if rx_bps == 0.0 and cached_bps == 0.0:
            continue
        src = fields.get("source")
        source = (
            NetworkResourceSource(src)
            if isinstance(src, str) and src in NET_FETCH_SOURCES
            else NetworkResourceSource.SNAPSHOT
        )
        out.append(
            NetFetchEntry(
                resource=name,
                rx_bps=rx_bps,
                cached_bps=cached_bps,
                source=source,
                requests=_nonneg_int(fields.get("requests"), NET_FETCH_MAX_REQUESTS),
            )
        )
    return tuple(out)


def read_net_fetch_snapshot(path: Path, now: float) -> list[dict[str, object]] | None:
    """Read an optional fresh ``/run/forge/net-fetch.json`` download breakdown snapshot."""
    entries = _parse_net_fetch_snapshot(path, now)
    return [entry.to_wire() for entry in entries] if entries is not None else None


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
    source: NetworkResourceSource = NetworkResourceSource.SNAPSHOT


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
        self._logs: tuple[tuple[_LogTailer, NetworkResourceSource], ...] = (
            (
                (
                    _LogTailer(log_dir / "forge-url-cache.log", start_at_end=start_at_end),
                    NetworkResourceSource.URL_CACHE,
                ),
                (
                    _LogTailer(log_dir / "forge-apt-cache.log", start_at_end=start_at_end),
                    NetworkResourceSource.APT_CACHE,
                ),
                (
                    _LogTailer(log_dir / "forge-actions-cache.log", start_at_end=start_at_end),
                    NetworkResourceSource.ACTIONS_CACHE,
                ),
            )
            if log_dir is not None
            else ()
        )

    def _consume_log(
        self,
        tailer: _LogTailer,
        source: NetworkResourceSource,
        seconds: float,
        totals: dict[str, _ResourceAccum],
    ) -> bool:
        lines, exists = tailer.read_lines()
        if not exists or seconds <= 0:
            return exists
        parser = (
            parse_url_cache_line
            if source is NetworkResourceSource.URL_CACHE
            else parse_apt_cache_line
            if source is NetworkResourceSource.APT_CACHE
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
        snap = _parse_net_fetch_snapshot(self.snapshot_path, now)
        if snap is None:
            return False
        for item in snap:
            acc = totals.get(item.resource)
            if acc is None:
                acc = _ResourceAccum(source=item.source)
                totals[item.resource] = acc
            acc.rx_bps += item.rx_bps
            acc.cached_bps += item.cached_bps
            if item.requests is not None:
                acc.requests += item.requests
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
                "source": acc.source.value,
            }
            if acc.requests > 0:
                entry["requests"] = min(acc.requests, NET_FETCH_MAX_REQUESTS)
            out.append(entry)
        return out


BTRFS_LAYERS_SNAPSHOT = Path("/run/forge/btrfs-layer-accounting.json")
DISK_JANITOR_SNAPSHOT = Path("/run/forge/disk-janitor.json")
DEPLOY_MODE_STATUS_SNAPSHOT = Path("/run/forge/deploy-mode-status.json")
POWER_SNAPSHOT = Path("/run/forge/power.json")
MEM_GUARD_SNAPSHOT = Path("/run/forge/mem-guard.json")
MAX_TELEMETRY_JSON_BYTES = 256 * 1024
TELEMETRY_FUTURE_SKEW_S = 60.0
BTRFS_LAYERS_MAX_AGE_S = 7200.0
DISK_JANITOR_MAX_AGE_S = 3600.0
DEPLOY_MODE_MAX_AGE_S = 1200.0
POWER_SNAPSHOT_MAX_AGE_S = 30.0
MEM_GUARD_MAX_AGE_S = 120.0
MAX_MEM_GUARD_JOBS = 64
MAX_MEM_GUARD_COUNTERS = 64
_MEM_GUARD_MODES: frozenset[str] = frozenset({"enforce", "observe"})
_MEM_GUARD_SCOPE_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,160}$")
_MEM_GUARD_COUNTER_KEY_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,96}$")
MAX_POWER_WATTS = 10_000.0
MAX_FREQ_MHZ = 20_000.0
MAX_CAP_UTILIZATION_PCT = 500.0
MAX_POWER_SOCKETS = 16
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
_SAFE_CIRCUIT_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
_SAFE_GOVERNOR_RE = re.compile(r"^[A-Za-z0-9_.-]{1,32}$")
_BTRFS_LAYER_SOURCES: frozenset[str] = frozenset(m.value for m in BtrfsLayerSource)
_JANITOR_STATES: frozenset[str] = frozenset(m.value for m in DiskJanitorState)
_DEPLOY_MODE_PHASES: frozenset[str] = frozenset(m.value for m in DeployModePhase)
_DEPLOY_ERROR_PHASES: frozenset[DeployModePhase] = frozenset(
    {DeployModePhase.FAILED, DeployModePhase.ROLLED_BACK}
)
_REDEPLOY_MODES: frozenset[str] = frozenset(m.value for m in RedeployMode)
_POWER_PROFILES: frozenset[str] = frozenset(m.value for m in PowerProfile)


@dataclass(frozen=True, slots=True)
class BtrfsLayerFilesystem:
    """Whole-filesystem space summary for btrfs layer accounting."""

    path: str
    total_bytes: int
    used_bytes: int
    free_bytes: int

    def to_wire(self) -> dict[str, object]:
        return {
            "path": self.path,
            "total_bytes": self.total_bytes,
            "used_bytes": self.used_bytes,
            "free_bytes": self.free_bytes,
        }


@dataclass(frozen=True, slots=True)
class BtrfsLayerUsage:
    """Measured shared-vs-exclusive usage for one btrfs layer."""

    source: BtrfsLayerSource
    total_bytes: int | None = None
    exclusive_bytes: int | None = None
    shared_bytes: int | None = None

    def to_wire(self) -> dict[str, object]:
        return {
            "source": self.source.value,
            "total_bytes": self.total_bytes,
            "exclusive_bytes": self.exclusive_bytes,
            "shared_bytes": self.shared_bytes,
        }


@dataclass(frozen=True, slots=True)
class BtrfsLayerSummary:
    """Aggregate space and cache-budget summary across btrfs layers."""

    total_bytes: int | None
    exclusive_bytes: int | None
    shared_bytes: int | None
    free_bytes: int
    cache_budget_bytes: int | None = None
    over_budget: bool = False

    def to_wire(self) -> dict[str, object]:
        return {
            "total_bytes": self.total_bytes,
            "exclusive_bytes": self.exclusive_bytes,
            "shared_bytes": self.shared_bytes,
            "free_bytes": self.free_bytes,
            "cache_budget_bytes": self.cache_budget_bytes,
            "over_budget": self.over_budget,
        }


@dataclass(frozen=True, slots=True)
class BtrfsLayersTelemetry:
    """Typed btrfs layer accounting snapshot ready for wire serialization."""

    observed_at: float
    filesystem: BtrfsLayerFilesystem
    layers: dict[str, BtrfsLayerUsage]
    summary: BtrfsLayerSummary

    def to_wire(self) -> dict[str, object]:
        return {
            "observed_at": self.observed_at,
            "filesystem": self.filesystem.to_wire(),
            "layers": {key: layer.to_wire() for key, layer in self.layers.items()},
            "summary": self.summary.to_wire(),
        }


@dataclass(frozen=True, slots=True)
class DiskJanitorMount:
    """Per-mount watermark status reported by the host disk janitor."""

    path: str
    tier: str
    fs_type: str
    present: bool
    state: DiskJanitorState
    total_gib: float | None = None
    used_gib: float | None = None
    avail_gib: float | None = None
    used_pct: float | None = None
    target_pct: float | None = None
    btrfs_unallocated_gib: float | None = None
    btrfs_unallocated_pct: float | None = None
    error: str | None = None

    def to_wire(self) -> dict[str, object]:
        optional: tuple[tuple[str, object], ...] = (
            ("total_gib", self.total_gib),
            ("used_gib", self.used_gib),
            ("avail_gib", self.avail_gib),
            ("used_pct", self.used_pct),
            ("target_pct", self.target_pct),
            ("btrfs_unallocated_gib", self.btrfs_unallocated_gib),
            ("btrfs_unallocated_pct", self.btrfs_unallocated_pct),
            ("error", self.error),
        )
        return {
            "path": self.path,
            "tier": self.tier,
            "fs_type": self.fs_type,
            "present": self.present,
            "state": self.state.value,
            **{key: value for key, value in optional if value is not None},
        }


@dataclass(frozen=True, slots=True)
class DiskJanitorGatesSquota:
    """Remote-gate btrfs squota usage reported by the host disk janitor."""

    path: str
    present: bool
    state: DiskJanitorState
    source: str | None = None
    used_gib: float | None = None
    limit_gib: float | None = None
    used_pct: float | None = None
    budget_pct: float | None = None

    def to_wire(self) -> dict[str, object]:
        optional: tuple[tuple[str, object], ...] = (
            ("source", self.source),
            ("used_gib", self.used_gib),
            ("limit_gib", self.limit_gib),
            ("used_pct", self.used_pct),
            ("budget_pct", self.budget_pct),
        )
        return {
            "path": self.path,
            "present": self.present,
            "state": self.state.value,
            **{key: value for key, value in optional if value is not None},
        }


@dataclass(frozen=True, slots=True)
class DiskJanitorTelemetry:
    """Typed disk-janitor watermark and reclamation status ready for wire serialization."""

    observed_at: float
    overall_state: DiskJanitorState
    dry_run: bool = False
    mounts: tuple[DiskJanitorMount, ...] = ()
    gates_squota: DiskJanitorGatesSquota | None = None
    last_reclaim_bytes: dict[str, int] = field(default_factory=dict)
    total_reclaimed_bytes: int = 0
    actions_count: int = 0
    skipped_locked: int = 0
    warnings: tuple[str, ...] = ()
    errors: tuple[str, ...] = ()

    def to_wire(self) -> dict[str, object]:
        out: dict[str, object] = {
            "observed_at": self.observed_at,
            "overall_state": self.overall_state.value,
            "dry_run": self.dry_run,
            "mounts": [mount.to_wire() for mount in self.mounts],
            "last_reclaim_bytes": dict(self.last_reclaim_bytes),
            "total_reclaimed_bytes": self.total_reclaimed_bytes,
            "actions_count": self.actions_count,
            "skipped_locked": self.skipped_locked,
            "warnings": list(self.warnings),
            "errors": list(self.errors),
        }
        if self.gates_squota is not None:
            out["gates_squota"] = self.gates_squota.to_wire()
        return out


@dataclass(frozen=True, slots=True)
class DeployModeTelemetry:
    """Typed autonomous deploy-mode controller snapshot ready for wire serialization."""

    phase: DeployModePhase
    updated_at: float
    needs_reboot: bool = False
    held_external_drain: bool = False
    clear_probes: int = 0
    switch_attempts: int = 0
    rollback_attempts: int = 0
    deploy_id: str | None = None
    ref: str | None = None
    redeploy_mode: RedeployMode | None = None
    cold_reset_components: tuple[str, ...] = ()
    reason: str | None = None
    last_error: str | None = None
    started_at: float | None = None
    completed_at: float | None = None

    def to_wire(self) -> dict[str, object]:
        optional: tuple[tuple[str, object], ...] = (
            ("deploy_id", self.deploy_id),
            ("ref", self.ref),
            ("redeploy_mode", self.redeploy_mode.value if self.redeploy_mode is not None else None),
            (
                "cold_reset_components",
                list(self.cold_reset_components) if self.cold_reset_components else None,
            ),
            ("reason", self.reason),
            ("last_error", self.last_error),
            ("started_at", self.started_at),
            ("completed_at", self.completed_at),
        )
        return {
            "phase": self.phase.value,
            "updated_at": self.updated_at,
            "needs_reboot": self.needs_reboot,
            "held_external_drain": self.held_external_drain,
            "clear_probes": self.clear_probes,
            "switch_attempts": self.switch_attempts,
            "rollback_attempts": self.rollback_attempts,
            **{key: value for key, value in optional if value is not None},
        }


@dataclass(frozen=True, slots=True)
class HostPowerTelemetry:
    """Validated host CPU/chassis power telemetry from ``/run/forge/power.json``."""

    observed_at: float
    profile: PowerProfile
    policy_drift: bool
    socket_watts: tuple[float, ...] = ()
    cpu_power_w: float | None = None
    cpu_cap_w: float | None = None
    cpu_short_term_cap_w: float | None = None
    cpu_baseline_tdp_w: float | None = None
    chassis_power_w: float | None = None
    chassis_cap_w: float | None = None
    circuit_name: str | None = None
    circuit_max_continuous_w: float | None = None
    avg_freq_mhz: float | None = None
    governor: str | None = None
    boost_enabled: bool | None = None
    c_states_enabled: bool | None = None
    cap_utilization_pct: float | None = None
    tdp_reduction_pct: float | None = None

    def to_wire(self) -> dict[str, object]:
        optional: tuple[tuple[str, object], ...] = (
            ("cpu_power_w", self.cpu_power_w),
            ("cpu_cap_w", self.cpu_cap_w),
            ("cpu_short_term_cap_w", self.cpu_short_term_cap_w),
            ("cpu_baseline_tdp_w", self.cpu_baseline_tdp_w),
            ("chassis_power_w", self.chassis_power_w),
            ("chassis_cap_w", self.chassis_cap_w),
            ("circuit_name", self.circuit_name),
            ("circuit_max_continuous_w", self.circuit_max_continuous_w),
            ("avg_freq_mhz", self.avg_freq_mhz),
            ("governor", self.governor),
            ("boost_enabled", self.boost_enabled),
            ("c_states_enabled", self.c_states_enabled),
            ("cap_utilization_pct", self.cap_utilization_pct),
            ("tdp_reduction_pct", self.tdp_reduction_pct),
        )
        return {
            "observed_at": self.observed_at,
            "profile": self.profile.value,
            "socket_watts": list(self.socket_watts),
            "policy_drift": self.policy_drift,
            **{key: value for key, value in optional if value is not None},
        }


@dataclass(frozen=True, slots=True)
class HostIngestPayload:
    """Typed host utilization sample matching ``forge_dash.models.IngestSample``."""

    cpu_pct: float
    cpu_count: int
    load1: float
    load5: float
    load15: float
    mem_total_bytes: int
    mem_used_bytes: int
    swap_total_bytes: int
    swap_used_bytes: int
    net_rx_bps: float
    net_tx_bps: float
    disk_read_bps: float
    disk_write_bps: float
    uptime_s: float
    diagnostics: dict[str, object] | None = None
    gh_runner_slots: int | None = None
    gh_runner_slots_updated_at: float | None = None
    gh_jobs_running: int | None = None
    gh_jobs_updated_at: float | None = None
    attestation: dict[str, object] | None = None
    hardware: Hardware | dict[str, object] | None = None
    gh_lanes: tuple[Lane, ...] | list[dict[str, object]] | None = None
    admin_jobs: AdminJobsSnapshot | dict[str, object] | None = None
    fleet: FleetObservation | dict[str, object] | None = None
    btrfs_layers: BtrfsLayersTelemetry | dict[str, object] | None = None
    disk_janitor: DiskJanitorTelemetry | dict[str, object] | None = None
    deploy_mode: DeployModeTelemetry | dict[str, object] | None = None
    deploy_status: dict[str, object] | None = None
    dispatcher_telemetry: dict[str, object] | None = None
    ram_layer: dict[str, object] | None = None
    janitor: dict[str, object] | None = None
    power: HostPowerTelemetry | dict[str, object] | None = None
    mem_guard: dict[str, object] | None = None

    def to_wire(self) -> dict[str, object]:
        out: dict[str, object] = {
            "cpu_pct": self.cpu_pct,
            "cpu_count": self.cpu_count,
            "load1": self.load1,
            "load5": self.load5,
            "load15": self.load15,
            "mem_total_bytes": self.mem_total_bytes,
            "mem_used_bytes": self.mem_used_bytes,
            "swap_total_bytes": self.swap_total_bytes,
            "swap_used_bytes": self.swap_used_bytes,
            "net_rx_bps": self.net_rx_bps,
            "net_tx_bps": self.net_tx_bps,
            "disk_read_bps": self.disk_read_bps,
            "disk_write_bps": self.disk_write_bps,
            "uptime_s": self.uptime_s,
        }
        optional: tuple[tuple[str, object], ...] = (
            ("diagnostics", self.diagnostics),
            ("gh_runner_slots", self.gh_runner_slots),
            ("gh_runner_slots_updated_at", self.gh_runner_slots_updated_at),
            ("gh_jobs_running", self.gh_jobs_running),
            ("gh_jobs_updated_at", self.gh_jobs_updated_at),
            ("attestation", self.attestation),
            (
                "hardware",
                self.hardware.to_wire() if isinstance(self.hardware, Hardware) else self.hardware,
            ),
            (
                "gh_lanes",
                [lane.to_wire() for lane in self.gh_lanes]
                if isinstance(self.gh_lanes, tuple)
                else self.gh_lanes,
            ),
            (
                "admin_jobs",
                self.admin_jobs.to_wire()
                if isinstance(self.admin_jobs, AdminJobsSnapshot)
                else self.admin_jobs,
            ),
            (
                "fleet",
                self.fleet.to_wire() if isinstance(self.fleet, FleetObservation) else self.fleet,
            ),
            (
                "btrfs_layers",
                self.btrfs_layers.to_wire()
                if isinstance(self.btrfs_layers, BtrfsLayersTelemetry)
                else self.btrfs_layers,
            ),
            (
                "disk_janitor",
                self.disk_janitor.to_wire()
                if isinstance(self.disk_janitor, DiskJanitorTelemetry)
                else self.disk_janitor,
            ),
            (
                "deploy_mode",
                self.deploy_mode.to_wire()
                if isinstance(self.deploy_mode, DeployModeTelemetry)
                else self.deploy_mode,
            ),
            ("deploy_status", self.deploy_status),
            ("dispatcher_telemetry", self.dispatcher_telemetry),
            ("ram_layer", self.ram_layer),
            ("janitor", self.janitor),
            (
                "power",
                self.power.to_wire() if isinstance(self.power, HostPowerTelemetry) else self.power,
            ),
            ("mem_guard", self.mem_guard),
        )
        return {
            **out,
            **{key: value for key, value in optional if value is not None},
        }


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


def _parse_btrfs_filesystem(raw: object) -> BtrfsLayerFilesystem | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    fs_path = _safe_path_str(fields.get("path"))
    total = _nonneg_int(fields.get("total_bytes"), MAX_STORAGE_BYTES)
    used = _nonneg_int(fields.get("used_bytes"), MAX_STORAGE_BYTES)
    free = _nonneg_int(fields.get("free_bytes"), MAX_STORAGE_BYTES)
    if fs_path is None or total is None or used is None or free is None:
        return None
    return BtrfsLayerFilesystem(
        path=fs_path,
        total_bytes=total,
        used_bytes=used,
        free_bytes=free,
    )


def _parse_btrfs_layer_entry(raw: object) -> BtrfsLayerUsage | None:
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
    return BtrfsLayerUsage(
        source=BtrfsLayerSource(source),
        total_bytes=total,
        exclusive_bytes=exclusive,
        shared_bytes=shared,
    )


def _parse_btrfs_summary(raw: object, fallback_free: int) -> BtrfsLayerSummary | None:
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
    return BtrfsLayerSummary(
        total_bytes=total,
        exclusive_bytes=exclusive,
        shared_bytes=shared,
        free_bytes=free if free is not None else fallback_free,
        cache_budget_bytes=budget,
        over_budget=over_budget if isinstance(over_budget, bool) else False,
    )


def _parse_btrfs_layers_map(raw: object) -> dict[str, BtrfsLayerUsage] | None:
    if not isinstance(raw, dict):
        return None
    layers: dict[str, BtrfsLayerUsage] = {}
    for key, value in cast("dict[str, object]", raw).items():
        if len(layers) >= MAX_BTRFS_LAYERS:
            break
        if not _SAFE_KEY_RE.fullmatch(key):
            continue
        parsed_layer = _parse_btrfs_layer_entry(value)
        if parsed_layer is not None:
            layers[key] = parsed_layer
    return layers


def parse_btrfs_layers(path: Path, now: float) -> BtrfsLayersTelemetry | None:
    """Read and parse ``/run/forge/btrfs-layer-accounting.json`` into a typed dataclass."""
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
    summary = _parse_btrfs_summary(snapshot.get("summary"), filesystem.free_bytes)
    if summary is None:
        return None
    return BtrfsLayersTelemetry(
        observed_at=round(observed, 3),
        filesystem=filesystem,
        layers=layers,
        summary=summary,
    )


def read_btrfs_layers(path: Path, now: float) -> dict[str, object] | None:
    """Read and bound ``/run/forge/btrfs-layer-accounting.json`` (gh-runner#496)."""
    parsed = parse_btrfs_layers(path, now)
    return parsed.to_wire() if parsed is not None else None


def _parse_janitor_mount(raw: object) -> DiskJanitorMount | None:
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
    return DiskJanitorMount(
        path=mount_path,
        tier=tier,
        fs_type=fs_type,
        present=present,
        state=DiskJanitorState(state),
        total_gib=_bounded_float(fields.get("total_gib"), MAX_STORAGE_GIB),
        used_gib=_bounded_float(fields.get("used_gib"), MAX_STORAGE_GIB),
        avail_gib=_bounded_float(fields.get("avail_gib"), MAX_STORAGE_GIB),
        used_pct=_bounded_float(fields.get("used_pct"), 100.0),
        target_pct=_bounded_float(fields.get("target_pct"), 100.0),
        btrfs_unallocated_gib=_bounded_float(fields.get("btrfs_unallocated_gib"), MAX_STORAGE_GIB),
        btrfs_unallocated_pct=_bounded_float(fields.get("btrfs_unallocated_pct"), 100.0),
        error=_scrub_text_capped(fields.get("error"), MAX_TELEMETRY_TEXT_LEN),
    )


def _parse_janitor_gates(raw: object) -> DiskJanitorGatesSquota | None:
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
    source_raw = fields.get("source")
    source = (
        source_raw if isinstance(source_raw, str) and _SAFE_TAG_RE.fullmatch(source_raw) else None
    )
    return DiskJanitorGatesSquota(
        path=gates_path,
        present=present,
        state=DiskJanitorState(state),
        source=source,
        used_gib=_bounded_float(fields.get("used_gib"), MAX_STORAGE_GIB),
        limit_gib=_bounded_float(fields.get("limit_gib"), MAX_STORAGE_GIB),
        used_pct=_bounded_float(fields.get("used_pct"), 100.0),
        budget_pct=_bounded_float(fields.get("budget_pct"), 100.0),
    )


def _parse_scrubbed_messages(raw: object) -> tuple[str, ...]:
    if not isinstance(raw, list):
        return ()
    messages: list[str] = []
    for item in cast("list[object]", raw):
        if len(messages) >= MAX_JANITOR_MESSAGES:
            break
        clean = _scrub_text_capped(item, MAX_TELEMETRY_TEXT_LEN)
        if clean is not None:
            messages.append(clean)
    return tuple(messages)


def _parse_janitor_mounts(raw: object) -> tuple[DiskJanitorMount, ...]:
    if not isinstance(raw, list):
        return ()
    mounts: list[DiskJanitorMount] = []
    for item in cast("list[object]", raw)[:MAX_JANITOR_MOUNTS]:
        parsed = _parse_janitor_mount(item)
        if parsed is not None:
            mounts.append(parsed)
    return tuple(mounts)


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


def parse_disk_janitor(path: Path, now: float) -> DiskJanitorTelemetry | None:
    """Read and parse ``/run/forge/disk-janitor.json`` into a typed dataclass."""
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
    return DiskJanitorTelemetry(
        observed_at=round(observed, 3),
        overall_state=DiskJanitorState(overall_state),
        dry_run=snapshot.get("dry_run") is True,
        mounts=_parse_janitor_mounts(snapshot.get("mounts")),
        gates_squota=_parse_janitor_gates(snapshot.get("gates_squota")),
        last_reclaim_bytes=reclaim,
        total_reclaimed_bytes=min(sum(reclaim.values()), MAX_STORAGE_BYTES),
        actions_count=actions_count,
        skipped_locked=_nonneg_int(snapshot.get("skipped_locked"), MAX_JANITOR_COUNT) or 0,
        warnings=_parse_scrubbed_messages(snapshot.get("warnings")),
        errors=_parse_scrubbed_messages(snapshot.get("errors")),
    )


def read_disk_janitor(path: Path, now: float) -> dict[str, object] | None:
    """Read and bound ``/run/forge/disk-janitor.json`` (gh-runner#561)."""
    parsed = parse_disk_janitor(path, now)
    return parsed.to_wire() if parsed is not None else None


@dataclass(frozen=True, slots=True)
class MemGuardHostRecord:
    mem_total_bytes: int | None = None
    mem_available_bytes: int | None = None
    shmem_bytes: int | None = None
    swap_total_bytes: int | None = None
    swap_free_bytes: int | None = None
    swap_used_bytes: int | None = None
    psi_some_avg10: float | None = None
    psi_full_avg10: float | None = None
    psi_full_avg60: float | None = None

    def to_wire(self) -> dict[str, int | float]:
        return {
            key: value
            for key, value in (
                ("mem_total_bytes", self.mem_total_bytes),
                ("mem_available_bytes", self.mem_available_bytes),
                ("shmem_bytes", self.shmem_bytes),
                ("swap_total_bytes", self.swap_total_bytes),
                ("swap_free_bytes", self.swap_free_bytes),
                ("swap_used_bytes", self.swap_used_bytes),
                ("psi_some_avg10", self.psi_some_avg10),
                ("psi_full_avg10", self.psi_full_avg10),
                ("psi_full_avg60", self.psi_full_avg60),
            )
            if value is not None
        }


@dataclass(frozen=True, slots=True)
class MemGuardJobRecord:
    lane: str
    scope: str
    memory_bytes: int
    pids: int
    psi_full_avg60: float
    frozen: bool
    frozen_by_guard: bool
    freeze_count: int
    anon_bytes: int | None = None
    shmem_bytes: int | None = None
    reclaimable_file_bytes: int | None = None
    slab_bytes: int | None = None
    swap_bytes: int | None = None

    def to_wire(self) -> dict[str, object]:
        out: dict[str, object] = {
            "lane": self.lane,
            "scope": self.scope,
            "memory_bytes": self.memory_bytes,
            "pids": self.pids,
            "psi_full_avg60": self.psi_full_avg60,
            "frozen": self.frozen,
            "frozen_by_guard": self.frozen_by_guard,
            "freeze_count": self.freeze_count,
        }
        out.update(
            {
                key: value
                for key, value in (
                    ("anon_bytes", self.anon_bytes),
                    ("shmem_bytes", self.shmem_bytes),
                    ("reclaimable_file_bytes", self.reclaimable_file_bytes),
                    ("slab_bytes", self.slab_bytes),
                    ("swap_bytes", self.swap_bytes),
                )
                if value is not None
            }
        )
        return out


@dataclass(frozen=True, slots=True)
class MemGuardReportRecord:
    observed_at: float
    mode: str
    host: MemGuardHostRecord
    jobs: tuple[MemGuardJobRecord, ...]
    counters: dict[str, int]

    def to_wire(self) -> dict[str, object]:
        return {
            "observed_at": self.observed_at,
            "mode": self.mode,
            "host": self.host.to_wire(),
            "jobs": [job.to_wire() for job in self.jobs],
            "counters": self.counters,
        }


def _parse_mem_guard_host(raw: object) -> MemGuardHostRecord | None:
    if not isinstance(raw, dict):
        return None
    d = cast("dict[str, object]", raw)
    return MemGuardHostRecord(
        mem_total_bytes=_nonneg_int(d.get("mem_total_bytes"), MAX_STORAGE_BYTES),
        mem_available_bytes=_nonneg_int(d.get("mem_available_bytes"), MAX_STORAGE_BYTES),
        shmem_bytes=_nonneg_int(d.get("shmem_bytes"), MAX_STORAGE_BYTES),
        swap_total_bytes=_nonneg_int(d.get("swap_total_bytes"), MAX_STORAGE_BYTES),
        swap_free_bytes=_nonneg_int(d.get("swap_free_bytes"), MAX_STORAGE_BYTES),
        swap_used_bytes=_nonneg_int(d.get("swap_used_bytes"), MAX_STORAGE_BYTES),
        psi_some_avg10=_bounded_float(d.get("psi_some_avg10"), 100.0),
        psi_full_avg10=_bounded_float(d.get("psi_full_avg10"), 100.0),
        psi_full_avg60=_bounded_float(d.get("psi_full_avg60"), 100.0),
    )


def _parse_mem_guard_jobs(raw: object) -> tuple[MemGuardJobRecord, ...]:
    if not isinstance(raw, list):
        return ()
    out: list[MemGuardJobRecord] = []
    for item in cast("list[object]", raw):
        if len(out) >= MAX_MEM_GUARD_JOBS or not isinstance(item, dict):
            continue
        d = cast("dict[str, object]", item)
        lane = d.get("lane")
        scope = d.get("scope")
        mem = _nonneg_int(d.get("memory_bytes"), MAX_STORAGE_BYTES)
        if (
            not isinstance(lane, str)
            or not LANE_NAME.fullmatch(lane)
            or not isinstance(scope, str)
            or not _MEM_GUARD_SCOPE_RE.fullmatch(scope)
            or mem is None
        ):
            continue
        out.append(
            MemGuardJobRecord(
                lane=lane,
                scope=scope,
                memory_bytes=mem,
                pids=_nonneg_int(d.get("pids"), 1_000_000) or 0,
                psi_full_avg60=_bounded_float(d.get("psi_full_avg60"), 100.0) or 0.0,
                frozen=d.get("frozen") is True,
                frozen_by_guard=d.get("frozen_by_guard") is True,
                freeze_count=_nonneg_int(d.get("freeze_count"), MAX_JANITOR_COUNT) or 0,
                anon_bytes=_nonneg_int(d.get("anon_bytes"), MAX_STORAGE_BYTES),
                shmem_bytes=_nonneg_int(d.get("shmem_bytes"), MAX_STORAGE_BYTES),
                reclaimable_file_bytes=_nonneg_int(
                    d.get("reclaimable_file_bytes"), MAX_STORAGE_BYTES
                ),
                slab_bytes=_nonneg_int(d.get("slab_bytes"), MAX_STORAGE_BYTES),
                swap_bytes=_nonneg_int(d.get("swap_bytes"), MAX_STORAGE_BYTES),
            )
        )
    return tuple(out)


def read_mem_guard(path: Path, now: float) -> dict[str, object] | None:
    """Read and bound ``/run/forge/mem-guard.json``."""
    snapshot = _read_bounded_json_object(path)
    if snapshot is None:
        return None
    version = snapshot.get("version")
    if version is not None and version != 1:
        return None
    mode = snapshot.get("mode")
    observed = _parse_timestamp(snapshot.get("time", snapshot.get("observed_at")))
    if (
        not isinstance(mode, str)
        or mode not in _MEM_GUARD_MODES
        or observed is None
        or not _is_fresh_timestamp(observed, now, MEM_GUARD_MAX_AGE_S)
    ):
        return None
    host = _parse_mem_guard_host(snapshot.get("host"))
    if host is None:
        return None
    counters: dict[str, int] = {}
    raw_counters = snapshot.get("counters")
    if isinstance(raw_counters, dict):
        for k, v in cast("dict[object, object]", raw_counters).items():
            if len(counters) >= MAX_MEM_GUARD_COUNTERS:
                break
            if isinstance(k, str) and _MEM_GUARD_COUNTER_KEY_RE.fullmatch(k):
                iv = _nonneg_int(v, MAX_JANITOR_COUNT)
                if iv is not None:
                    counters[k] = iv
    return MemGuardReportRecord(
        observed_at=round(observed, 3),
        mode=mode,
        host=host,
        jobs=_parse_mem_guard_jobs(snapshot.get("jobs")),
        counters=counters,
    ).to_wire()


def _parse_cold_reset_components(raw: object) -> tuple[str, ...]:
    if not isinstance(raw, list):
        return ()
    return tuple(
        [
            item
            for item in cast("list[object]", raw)
            if isinstance(item, str) and _SAFE_KEY_RE.fullmatch(item)
        ][:MAX_COLD_RESET_COMPONENTS]
    )


def parse_deploy_mode(path: Path, now: float) -> DeployModeTelemetry | None:
    """Read and parse ``/run/forge/deploy-mode-status.json`` into a typed dataclass."""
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
    phase = DeployModePhase(raw_phase)
    raw_deploy_id = snapshot.get("deploy_id")
    deploy_id = (
        raw_deploy_id
        if isinstance(raw_deploy_id, str) and _SAFE_DEPLOY_ID_RE.fullmatch(raw_deploy_id)
        else None
    )
    raw_ref = snapshot.get("ref", snapshot.get("target_ref"))
    ref = raw_ref if isinstance(raw_ref, str) and SAFE_BRANCH.fullmatch(raw_ref) else None
    raw_redeploy = snapshot.get("redeploy_mode")
    redeploy_mode = (
        RedeployMode(raw_redeploy)
        if isinstance(raw_redeploy, str) and raw_redeploy in _REDEPLOY_MODES
        else None
    )
    reason = _scrub_text_capped(
        snapshot.get("reason", snapshot.get("drain_reason")), MAX_DEPLOY_REASON_LEN
    )
    last_error = _scrub_text_capped(snapshot.get("last_error"), MAX_DEPLOY_REASON_LEN)
    if last_error is None and phase in _DEPLOY_ERROR_PHASES and reason is not None:
        last_error = reason
    started_ts = _parse_timestamp(snapshot.get("started_at"))
    completed_ts = _parse_timestamp(snapshot.get("completed_at"))
    return DeployModeTelemetry(
        phase=phase,
        updated_at=round(updated_at, 3),
        needs_reboot=snapshot.get("needs_reboot") is True,
        held_external_drain=snapshot.get("held_external_drain") is True,
        clear_probes=_nonneg_int(snapshot.get("clear_probes"), MAX_CLEAR_PROBES) or 0,
        switch_attempts=_nonneg_int(snapshot.get("switch_attempts"), MAX_DEPLOY_ATTEMPTS) or 0,
        rollback_attempts=_nonneg_int(snapshot.get("rollback_attempts"), MAX_DEPLOY_ATTEMPTS) or 0,
        deploy_id=deploy_id,
        ref=ref,
        redeploy_mode=redeploy_mode,
        cold_reset_components=_parse_cold_reset_components(snapshot.get("cold_reset_components")),
        reason=reason,
        last_error=last_error,
        started_at=round(started_ts, 3) if started_ts is not None else None,
        completed_at=round(completed_ts, 3) if completed_ts is not None else None,
    )


def read_deploy_mode(path: Path, now: float) -> dict[str, object] | None:
    """Read and bound ``/run/forge/deploy-mode-status.json`` (gh-runner#475/#559)."""
    parsed = parse_deploy_mode(path, now)
    return parsed.to_wire() if parsed is not None else None


LANE_REPORT_SNAPSHOT = Path("/run/forge/lane-report.json")
DEPLOY_STATUS_MAX_AGE_S = 300.0
DISPATCHER_TELEMETRY_MAX_AGE_S = 300.0
_PROJECT_QUOTA_NAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,63}$")
_DISPATCHER_MAX_ITEMS = 32
_DISPATCHER_MAX_EPOCH = 2**40
_DISPATCHER_MAX_BYTES = 1 << 50
_DISPATCHER_MAX_ELAPSED_S = 30.0 * 86_400.0
_DISPATCHER_MAX_COUNT = 100_000


def _disp_text(raw: object, limit: int) -> str | None:
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    return text[:limit] if text else None


def _disp_float(raw: object, lo: float, hi: float) -> float | None:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    val = float(raw)
    if not math.isfinite(val) or not lo <= val <= hi:
        return None
    return val


def _disp_int(raw: object, lo: int, hi: int) -> int | None:
    if type(raw) is not int or not lo <= raw <= hi:
        return None
    return raw


@dataclass(frozen=True, slots=True)
class DispatcherHoldRecord:
    lane: str
    kind: str
    reason: str
    started_at: float
    deadline: float

    def to_wire(self) -> dict[str, object]:
        return {
            "lane": self.lane,
            "kind": self.kind,
            "reason": self.reason,
            "started_at": self.started_at,
            "deadline": self.deadline,
        }


@dataclass(frozen=True, slots=True)
class MaterializeBaseRecord:
    base: str
    state: MaterializeState
    started_at: int
    elapsed_s: float
    timeout_s: int
    attempts: int
    last_error: str

    def to_wire(self) -> dict[str, object]:
        return {
            "base": self.base,
            "state": self.state.value,
            "started_at": self.started_at,
            "elapsed_s": self.elapsed_s,
            "timeout_s": self.timeout_s,
            "attempts": self.attempts,
            "last_error": self.last_error,
        }


@dataclass(frozen=True, slots=True)
class LiveDriftCountsRecord:
    not_applied: int
    unmanaged: int
    pending_reboot: int

    def to_wire(self) -> dict[str, int]:
        return {
            "not_applied": self.not_applied,
            "unmanaged": self.unmanaged,
            "pending_reboot": self.pending_reboot,
        }


@dataclass(frozen=True, slots=True)
class LiveDriftRecord:
    counts: LiveDriftCountsRecord
    enforce: bool
    timestamp: int | None = None
    elapsed_s: float | None = None

    def to_wire(self) -> dict[str, object]:
        out: dict[str, object] = {
            "counts": self.counts.to_wire(),
            "enforce": self.enforce,
        }
        if self.timestamp is not None:
            out["timestamp"] = self.timestamp
        if self.elapsed_s is not None:
            out["elapsed_s"] = self.elapsed_s
        return out


@dataclass(frozen=True, slots=True)
class ProjectQuotaEntryRecord:
    proj_id: int
    used_bytes: int
    limit_bytes: int | None = None

    def to_wire(self) -> dict[str, int]:
        out: dict[str, int] = {"id": self.proj_id, "used_bytes": self.used_bytes}
        if self.limit_bytes is not None:
            out["limit_bytes"] = self.limit_bytes
        return out


@dataclass(frozen=True, slots=True)
class ProjectQuotasRecord:
    timestamp: float
    fs_type: ProjectQuotaFsType
    projects: dict[str, ProjectQuotaEntryRecord]

    def to_wire(self) -> dict[str, object]:
        return {
            "timestamp": self.timestamp,
            "fs_type": self.fs_type.value,
            "projects": {name: entry.to_wire() for name, entry in self.projects.items()},
        }


@dataclass(frozen=True, slots=True)
class StaticLaneCounts:
    count: int | None = None
    online: int | None = None
    busy: int | None = None
    idle: int | None = None

    def optional_wire(self) -> dict[str, int]:
        return {
            key: value
            for key, value in (
                ("count", self.count),
                ("online", self.online),
                ("busy", self.busy),
                ("idle", self.idle),
            )
            if value is not None
        }


@dataclass(frozen=True, slots=True)
class StaticLaneRecord:
    lane: str
    status: StaticLaneStatusKind
    counts: StaticLaneCounts
    org: str | None = None
    blocker: str | None = None
    preferred_path: str | None = None
    reason: str | None = None
    install_url: str | None = None
    discovered_installation_id: int | None = None

    def to_wire(self) -> dict[str, object]:
        out: dict[str, object] = {
            "lane": self.lane,
            "status": self.status.value,
            **self.counts.optional_wire(),
        }
        out.update(
            {
                key: value
                for key, value in (
                    ("org", self.org),
                    ("blocker", self.blocker),
                    ("preferred_path", self.preferred_path),
                    ("reason", self.reason),
                    ("install_url", self.install_url),
                    ("discovered_installation_id", self.discovered_installation_id),
                )
                if value is not None
            }
        )
        return out


@dataclass(frozen=True, slots=True)
class DispatcherTelemetryRecord:
    observed_at: float
    gh_runner_revision: str | None = None
    policy_hash: str | None = None
    knob_hash: str | None = None
    host_hold_reason: str | None = None
    holds: tuple[DispatcherHoldRecord, ...] = ()
    lane_hold_reasons: dict[str, str] = field(default_factory=dict)
    materialize: tuple[MaterializeBaseRecord, ...] = ()
    live_drift: LiveDriftRecord | None = None
    project_quotas: ProjectQuotasRecord | None = None
    static_lanes: tuple[StaticLaneRecord, ...] = ()

    def to_wire(self) -> dict[str, object] | None:
        out: dict[str, object] = {"observed_at": self.observed_at}
        optional: tuple[tuple[str, object], ...] = (
            ("gh_runner_revision", self.gh_runner_revision),
            ("policy_hash", self.policy_hash),
            ("knob_hash", self.knob_hash),
            ("host_hold_reason", self.host_hold_reason),
            ("holds", [h.to_wire() for h in self.holds] or None),
            ("lane_hold_reasons", self.lane_hold_reasons or None),
            ("materialize", [m.to_wire() for m in self.materialize] or None),
            ("live_drift", self.live_drift.to_wire() if self.live_drift is not None else None),
            (
                "project_quotas",
                self.project_quotas.to_wire() if self.project_quotas is not None else None,
            ),
            ("static_lanes", [s.to_wire() for s in self.static_lanes] or None),
        )
        out.update({key: value for key, value in optional if value is not None})
        return out if len(out) > 1 else None


def _parse_dispatcher_holds(raw: object) -> tuple[DispatcherHoldRecord, ...]:
    if not isinstance(raw, list):
        return ()
    out: list[DispatcherHoldRecord] = []
    for item in cast("list[object]", raw):
        if len(out) >= _DISPATCHER_MAX_ITEMS:
            break
        if not isinstance(item, dict):
            continue
        rec = cast("dict[str, object]", item)
        lane = _disp_text(rec.get("lane"), 64)
        kind = _disp_text(rec.get("kind"), 64)
        started_at = _disp_float(rec.get("started_at"), 0.0, float(_DISPATCHER_MAX_EPOCH - 1))
        deadline = _disp_float(rec.get("deadline"), 0.0, float(_DISPATCHER_MAX_EPOCH - 1))
        if lane is None or kind is None or started_at is None or deadline is None:
            continue
        reason_raw = rec.get("reason")
        reason = reason_raw.strip()[:240] if isinstance(reason_raw, str) else ""
        out.append(
            DispatcherHoldRecord(
                lane=lane,
                kind=kind,
                reason=reason,
                started_at=round(started_at, 3),
                deadline=round(deadline, 3),
            )
        )
    return tuple(out)


def _parse_lane_hold_reasons(raw: object) -> dict[str, str]:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for key, val in cast("dict[object, object]", raw).items():
        if len(out) >= _DISPATCHER_MAX_ITEMS:
            break
        lane = _disp_text(key, 64)
        reason = _disp_text(val, 240)
        if lane is not None and reason is not None:
            out[lane] = reason
    return out


def _parse_materialize_list(raw: object) -> tuple[MaterializeBaseRecord, ...]:
    if not isinstance(raw, list):
        return ()
    valid_states = {member.value for member in MaterializeState}
    out: list[MaterializeBaseRecord] = []
    for item in cast("list[object]", raw):
        if len(out) >= _DISPATCHER_MAX_ITEMS:
            break
        if not isinstance(item, dict):
            continue
        rec = cast("dict[str, object]", item)
        base = _disp_text(rec.get("base"), 128)
        state = rec.get("state")
        started_at = _disp_int(rec.get("started_at"), 0, _DISPATCHER_MAX_EPOCH - 1)
        timeout_s = _disp_int(rec.get("timeout_s"), 1, 86_400)
        attempts = _disp_int(rec.get("attempts"), 1, _DISPATCHER_MAX_COUNT)
        if (
            base is None
            or not isinstance(state, str)
            or state not in valid_states
            or started_at is None
            or timeout_s is None
            or attempts is None
        ):
            continue
        elapsed_s = _disp_float(rec.get("elapsed_s", 0.0), 0.0, _DISPATCHER_MAX_ELAPSED_S)
        err_raw = rec.get("last_error")
        last_error = err_raw.strip()[:300] if isinstance(err_raw, str) else ""
        out.append(
            MaterializeBaseRecord(
                base=base,
                state=MaterializeState(state),
                started_at=started_at,
                elapsed_s=round(elapsed_s if elapsed_s is not None else 0.0, 3),
                timeout_s=timeout_s,
                attempts=attempts,
                last_error=last_error,
            )
        )
    return tuple(out)


def _parse_live_drift(raw: object) -> LiveDriftRecord | None:
    if not isinstance(raw, dict):
        return None
    rec = cast("dict[str, object]", raw)
    counts_raw = rec.get("counts")
    enforce = rec.get("enforce")
    if not isinstance(counts_raw, dict) or not isinstance(enforce, bool):
        return None
    counts_map = cast("dict[str, object]", counts_raw)
    not_applied = _disp_int(counts_map.get("not_applied"), 0, _DISPATCHER_MAX_COUNT)
    unmanaged = _disp_int(counts_map.get("unmanaged"), 0, _DISPATCHER_MAX_COUNT)
    pending_reboot = _disp_int(counts_map.get("pending_reboot"), 0, _DISPATCHER_MAX_COUNT)
    if not_applied is None or unmanaged is None or pending_reboot is None:
        return None
    elapsed_raw = _disp_float(rec.get("elapsed_s"), 0.0, 86_400.0)
    return LiveDriftRecord(
        counts=LiveDriftCountsRecord(
            not_applied=not_applied,
            unmanaged=unmanaged,
            pending_reboot=pending_reboot,
        ),
        enforce=enforce,
        timestamp=_disp_int(rec.get("timestamp"), 0, _DISPATCHER_MAX_EPOCH - 1),
        elapsed_s=round(elapsed_raw, 4) if elapsed_raw is not None else None,
    )


def _parse_project_quotas(raw: object) -> ProjectQuotasRecord | None:
    if not isinstance(raw, dict):
        return None
    rec = cast("dict[str, object]", raw)
    timestamp = _disp_float(rec.get("timestamp"), 0.0, float(_DISPATCHER_MAX_EPOCH - 1))
    fs_type = rec.get("fs_type")
    valid_fs = {member.value for member in ProjectQuotaFsType}
    projects_raw = rec.get("projects")
    if (
        timestamp is None
        or not isinstance(fs_type, str)
        or fs_type not in valid_fs
        or not isinstance(projects_raw, dict)
    ):
        return None
    projects: dict[str, ProjectQuotaEntryRecord] = {}
    for name, item in cast("dict[object, object]", projects_raw).items():
        if len(projects) >= _DISPATCHER_MAX_ITEMS:
            break
        if (
            not isinstance(name, str)
            or _PROJECT_QUOTA_NAME_RE.fullmatch(name) is None
            or not isinstance(item, dict)
        ):
            continue
        row = cast("dict[str, object]", item)
        proj_id = _disp_int(row.get("id"), 0, (1 << 32) - 1)
        if proj_id is None:
            continue
        used_bytes = _disp_int(row.get("used_bytes", 0), 0, _DISPATCHER_MAX_BYTES)
        projects[name] = ProjectQuotaEntryRecord(
            proj_id=proj_id,
            used_bytes=used_bytes if used_bytes is not None else 0,
            limit_bytes=_disp_int(row.get("limit_bytes"), 0, _DISPATCHER_MAX_BYTES),
        )
    return ProjectQuotasRecord(
        timestamp=round(timestamp, 3),
        fs_type=ProjectQuotaFsType(fs_type),
        projects=projects,
    )


_STATIC_LANE_STATUS_ALIASES: dict[str, StaticLaneStatusKind] = {
    "standing": StaticLaneStatusKind.STANDING,
    "active": StaticLaneStatusKind.STANDING,
    "unprovisioned": StaticLaneStatusKind.UNPROVISIONED,
    "static-unprovisioned": StaticLaneStatusKind.UNPROVISIONED,
    "ready_for_dynamic_jit": StaticLaneStatusKind.READY_FOR_DYNAMIC_JIT,
    "exemption_stale": StaticLaneStatusKind.EXEMPTION_STALE,
    "static-exemption-stale": StaticLaneStatusKind.EXEMPTION_STALE,
}
_HTTPS_URL_RE = re.compile(r"^https://[^\s<>\"']+$")


def _disp_https_url(value: object, max_len: int) -> str | None:
    text = _disp_text(value, max_len)
    if text is None or _HTTPS_URL_RE.fullmatch(text) is None:
        return None
    return text


def _parse_static_lane_status(
    rec: dict[str, object], count: int | None, online: int | None
) -> StaticLaneStatusKind | None:
    raw_status = rec.get("status")
    if raw_status is None:
        raw_status = rec.get("state")
    if raw_status is None:
        return (
            StaticLaneStatusKind.UNPROVISIONED
            if count is not None and count > 0 and online == 0
            else StaticLaneStatusKind.STANDING
        )
    if not isinstance(raw_status, str):
        return None
    return _STATIC_LANE_STATUS_ALIASES.get(raw_status.strip())


def _parse_static_lane_counts(rec: dict[str, object]) -> StaticLaneCounts:
    count = _disp_int(rec.get("count"), 0, MAX_RUNNER_SLOTS)
    if count is None:
        count = _disp_int(rec.get("cap"), 0, MAX_RUNNER_SLOTS)
    busy = _disp_int(rec.get("busy"), 0, MAX_RUNNER_SLOTS)
    idle = _disp_int(rec.get("idle"), 0, MAX_RUNNER_SLOTS)
    online = _disp_int(rec.get("online"), 0, MAX_RUNNER_SLOTS)
    if online is None and busy is not None and idle is not None:
        online = min(MAX_RUNNER_SLOTS, busy + idle)
    return StaticLaneCounts(count=count, online=online, busy=busy, idle=idle)


def _parse_static_lane_row(rec: dict[str, object]) -> StaticLaneRecord | None:
    lane = _disp_text(rec.get("lane"), 64)
    if lane is None or LANE_NAME.fullmatch(lane) is None:
        return None
    counts = _parse_static_lane_counts(rec)
    status = _parse_static_lane_status(rec, counts.count, counts.online)
    if status is None:
        return None
    reason_raw = rec.get("reason")
    reason = (
        reason_raw.strip()[:240] if isinstance(reason_raw, str) and reason_raw.strip() else None
    )
    return StaticLaneRecord(
        lane=lane,
        status=status,
        counts=counts,
        org=_disp_text(rec.get("org"), 128),
        blocker=_disp_text(rec.get("blocker"), 64),
        preferred_path=_disp_text(rec.get("preferred_path"), 64),
        reason=reason,
        install_url=_disp_https_url(rec.get("install_url"), 240),
        discovered_installation_id=_disp_int(
            rec.get("discovered_installation_id"), 1, MAX_SAFE_INT
        ),
    )


def _parse_static_lanes(raw: object) -> tuple[StaticLaneRecord, ...]:
    if not isinstance(raw, list):
        return ()
    out: list[StaticLaneRecord] = []
    seen: set[str] = set()
    for item in cast("list[object]", raw):
        if len(out) >= _DISPATCHER_MAX_ITEMS:
            break
        if not isinstance(item, dict):
            continue
        parsed = _parse_static_lane_row(cast("dict[str, object]", item))
        if parsed is None or parsed.lane in seen:
            continue
        seen.add(parsed.lane)
        out.append(parsed)
    return tuple(out)


def read_dispatcher_telemetry(path: Path, now: float) -> dict[str, object] | None:
    """Read and bound dispatcher telemetry from ``/run/forge/lane-report.json`` (gh-runner#752)."""
    doc = _read_bounded_json_object(path, MAX_TELEMETRY_JSON_BYTES)
    if doc is None:
        return None
    updated_at = _disp_float(doc.get("updated_at"), 1.0, float(_DISPATCHER_MAX_EPOCH - 1))
    if updated_at is None:
        return None
    if not -TELEMETRY_FUTURE_SKEW_S <= now - updated_at <= DISPATCHER_TELEMETRY_MAX_AGE_S:
        return None
    return DispatcherTelemetryRecord(
        observed_at=round(updated_at, 3),
        gh_runner_revision=_disp_text(doc.get("gh_runner_revision"), 64),
        policy_hash=_disp_text(doc.get("policy_hash"), 80),
        knob_hash=_disp_text(doc.get("knob_hash"), 80),
        host_hold_reason=_disp_text(doc.get("host_hold_reason"), 240),
        holds=_parse_dispatcher_holds(doc.get("holds")),
        lane_hold_reasons=_parse_lane_hold_reasons(doc.get("lane_hold_reasons")),
        materialize=_parse_materialize_list(doc.get("materialize")),
        live_drift=_parse_live_drift(doc.get("live_drift")),
        project_quotas=_parse_project_quotas(doc.get("project_quotas")),
        static_lanes=_parse_static_lanes(doc.get("static_lanes")),
    ).to_wire()


def read_deploy_status(path: Path, now: float) -> dict[str, object] | None:
    """The dispatcher's ``deploy`` block from its host-local lane report (gh-runner#743).

    The dispatcher already bounds every field; the server validates it again.
    A missing, stale or malformed block is left out.
    """
    try:
        with path.open("rb") as handle:
            doc = cast("object", json.loads(handle.read(MAX_TELEMETRY_JSON_BYTES)))
    except (OSError, ValueError):
        return None
    if not isinstance(doc, dict):
        return None
    block = cast("dict[str, object]", doc).get("deploy")
    if not isinstance(block, dict):
        return None
    deploy = cast("dict[str, object]", block)
    observed = deploy.get("observed_at")
    if type(observed) is not int:
        return None
    if not -TELEMETRY_FUTURE_SKEW_S <= now - observed <= DEPLOY_STATUS_MAX_AGE_S:
        return None
    return deploy


def _bounded_float_range(value: object, lo: float, hi: float) -> float | None:
    if (
        type(value) in {int, float}
        and isinstance(value, int | float)
        and math.isfinite(value)
        and lo <= float(value) <= hi
    ):
        return round(float(value), 2)
    return None


def _parse_socket_watts(raw: object) -> tuple[float, ...] | None:
    if not isinstance(raw, list):
        return None
    out: list[float] = []
    for item in cast("list[object]", raw)[:MAX_POWER_SOCKETS]:
        watts = _bounded_float(item, MAX_POWER_WATTS)
        if watts is None:
            return None
        out.append(watts)
    return tuple(out)


def parse_power_status(path: Path, now: float) -> HostPowerTelemetry | None:
    """Read and validate ``/run/forge/power.json`` into a typed dataclass."""
    snapshot = _read_bounded_json_object(path)
    if snapshot is None:
        return None
    observed = _parse_timestamp(snapshot.get("observed_at"))
    raw_profile = snapshot.get("profile")
    policy_drift = snapshot.get("policy_drift")
    socket_watts = _parse_socket_watts(snapshot.get("socket_watts"))
    if (
        observed is None
        or not _is_fresh_timestamp(observed, now, POWER_SNAPSHOT_MAX_AGE_S)
        or not isinstance(raw_profile, str)
        or raw_profile not in _POWER_PROFILES
        or not isinstance(policy_drift, bool)
        or socket_watts is None
    ):
        return None
    raw_circuit = snapshot.get("circuit_name")
    circuit_name = (
        raw_circuit
        if isinstance(raw_circuit, str) and _SAFE_CIRCUIT_RE.fullmatch(raw_circuit)
        else None
    )
    raw_governor = snapshot.get("governor")
    governor = (
        raw_governor
        if isinstance(raw_governor, str) and _SAFE_GOVERNOR_RE.fullmatch(raw_governor)
        else None
    )
    raw_boost = snapshot.get("boost_enabled")
    raw_c_states = snapshot.get("c_states_enabled")
    return HostPowerTelemetry(
        observed_at=round(observed, 3),
        profile=PowerProfile(raw_profile),
        policy_drift=policy_drift,
        socket_watts=socket_watts,
        cpu_power_w=_bounded_float(snapshot.get("cpu_power_w"), MAX_POWER_WATTS),
        cpu_cap_w=_bounded_float(snapshot.get("cpu_cap_w"), MAX_POWER_WATTS),
        cpu_short_term_cap_w=_bounded_float(snapshot.get("cpu_short_term_cap_w"), MAX_POWER_WATTS),
        cpu_baseline_tdp_w=_bounded_float(snapshot.get("cpu_baseline_tdp_w"), MAX_POWER_WATTS),
        chassis_power_w=_bounded_float(snapshot.get("chassis_power_w"), MAX_POWER_WATTS),
        chassis_cap_w=_bounded_float(snapshot.get("chassis_cap_w"), MAX_POWER_WATTS),
        circuit_name=circuit_name,
        circuit_max_continuous_w=_bounded_float(
            snapshot.get("circuit_max_continuous_w"), MAX_POWER_WATTS
        ),
        avg_freq_mhz=_bounded_float(snapshot.get("avg_freq_mhz"), MAX_FREQ_MHZ),
        governor=governor,
        boost_enabled=raw_boost if isinstance(raw_boost, bool) else None,
        c_states_enabled=raw_c_states if isinstance(raw_c_states, bool) else None,
        cap_utilization_pct=_bounded_float(
            snapshot.get("cap_utilization_pct"), MAX_CAP_UTILIZATION_PCT
        ),
        tdp_reduction_pct=_bounded_float_range(snapshot.get("tdp_reduction_pct"), -100.0, 100.0),
    )


def read_power_status(path: Path, now: float) -> dict[str, object] | None:
    """Read and bound ``/run/forge/power.json``."""
    parsed = parse_power_status(path, now)
    return parsed.to_wire() if parsed is not None else None


RAM_LAYER_SNAPSHOT = Path("/run/forge/ram-layer.json")
RAM_LAYER_MAX_AGE_S = 60.0
# The ingest limit is 64 KiB for the whole sample.
RAM_LAYER_WIRE_BUDGET = 32 * 1024
_RAM_LAYER_MAX_JOBS = 128
_RAM_LAYER_STATES = frozenset({"in_ram", "near_full", "spilling", "bypassed"})
_RAM_LAYER_TARGETS = frozenset({"none", "swap", "ssd", "hdd"})


def _known(fields: dict[str, object]) -> dict[str, object]:
    """Only the values that are known: an absent key is "unknown" on the server, never 0."""
    return {key: value for key, value in fields.items() if value is not None}


def _ram_int(raw: object) -> int | None:
    return _disp_int(raw, 0, _DISPATCHER_MAX_BYTES)


def _ram_epoch(raw: object) -> float | None:
    return _disp_float(raw, 1.0, float(_DISPATCHER_MAX_EPOCH - 1))


def _ram_choice(raw: object, choices: frozenset[str]) -> str | None:
    return raw if isinstance(raw, str) and raw in choices else None


@dataclass(frozen=True, slots=True)
class RamLayerPartRecord:
    state: str | None = None
    bypass_reason: str | None = None
    granted_bytes: int | None = None
    used_bytes: int | None = None
    peak_bytes: int | None = None
    spilled_bytes: int | None = None
    spill_target: str | None = None

    def to_wire(self) -> dict[str, object]:
        return _known(
            {
                "state": self.state,
                "bypass_reason": self.bypass_reason,
                "granted_bytes": self.granted_bytes,
                "used_bytes": self.used_bytes,
                "peak_bytes": self.peak_bytes,
                "spilled_bytes": self.spilled_bytes,
                "spill_target": self.spill_target,
            }
        )


@dataclass(frozen=True, slots=True)
class RamLayerJobRecord:
    key: str
    job_id: int | None = None
    run_id: int | None = None
    attempt: int | None = None
    repo: str | None = None
    job_name: str | None = None
    runner: str | None = None
    started_at: float | None = None
    ended_at: float | None = None
    total: RamLayerPartRecord | None = None
    build: RamLayerPartRecord | None = None
    home: RamLayerPartRecord | None = None
    repo_cache: RamLayerPartRecord | None = None
    ram_had_room: bool | None = None
    first_spill_at: float | None = None
    ssd_written_bytes: int | None = None
    hdd_written_bytes: int | None = None

    def to_wire(self) -> dict[str, object]:
        return _known(
            {
                "key": self.key,
                "job_id": self.job_id,
                "run_id": self.run_id,
                "attempt": self.attempt,
                "repo": self.repo,
                "job_name": self.job_name,
                "runner": self.runner,
                "started_at": self.started_at,
                "ended_at": self.ended_at,
                "total": self.total.to_wire() if self.total is not None else None,
                "build": self.build.to_wire() if self.build is not None else None,
                "home": self.home.to_wire() if self.home is not None else None,
                "repo_cache": self.repo_cache.to_wire() if self.repo_cache is not None else None,
                "ram_had_room": self.ram_had_room,
                "first_spill_at": self.first_spill_at,
                "ssd_written_bytes": self.ssd_written_bytes,
                "hdd_written_bytes": self.hdd_written_bytes,
            }
        )


@dataclass(frozen=True, slots=True)
class RamLayerHostRecord:
    day_started_at: float | None = None
    bypassed_jobs_today: int | None = None
    bypassed_with_room_jobs_today: int | None = None
    builds_waiting_for_ram: int | None = None
    ssd_written_today_bytes: int | None = None
    ssd_life_used_pct: float | None = None

    def to_wire(self) -> dict[str, object]:
        return _known(
            {
                "day_started_at": self.day_started_at,
                "bypassed_jobs_today": self.bypassed_jobs_today,
                "bypassed_with_room_jobs_today": self.bypassed_with_room_jobs_today,
                "builds_waiting_for_ram": self.builds_waiting_for_ram,
                "ssd_written_today_bytes": self.ssd_written_today_bytes,
                "ssd_life_used_pct": self.ssd_life_used_pct,
            }
        )


def _parse_ram_layer_part(raw: object) -> RamLayerPartRecord | None:
    if not isinstance(raw, dict):
        return None
    rec = cast("dict[str, object]", raw)
    return RamLayerPartRecord(
        state=_ram_choice(rec.get("state"), _RAM_LAYER_STATES),
        # Not a closed list here: a newer host may name a reason this agent lacks.
        bypass_reason=_disp_text(rec.get("bypass_reason"), 64),
        granted_bytes=_ram_int(rec.get("granted_bytes")),
        used_bytes=_ram_int(rec.get("used_bytes")),
        peak_bytes=_ram_int(rec.get("peak_bytes")),
        spilled_bytes=_ram_int(rec.get("spilled_bytes")),
        spill_target=_ram_choice(rec.get("spill_target"), _RAM_LAYER_TARGETS),
    )


def _parse_ram_layer_job(raw: object) -> RamLayerJobRecord | None:
    if not isinstance(raw, dict):
        return None
    rec = cast("dict[str, object]", raw)
    key = _disp_text(rec.get("key"), 200)
    if key is None:
        return None
    room = rec.get("ram_had_room")
    return RamLayerJobRecord(
        key=key,
        job_id=_disp_int(rec.get("job_id"), 0, MAX_SAFE_INT),
        run_id=_disp_int(rec.get("run_id"), 0, MAX_SAFE_INT),
        attempt=_disp_int(rec.get("attempt"), 0, MAX_SAFE_INT),
        repo=_disp_text(rec.get("repo"), 120),
        job_name=_disp_text(rec.get("job_name"), 120),
        runner=_disp_text(rec.get("runner"), 120),
        started_at=_ram_epoch(rec.get("started_at")),
        ended_at=_ram_epoch(rec.get("ended_at")),
        total=_parse_ram_layer_part(rec.get("total")),
        build=_parse_ram_layer_part(rec.get("build")),
        home=_parse_ram_layer_part(rec.get("home")),
        repo_cache=_parse_ram_layer_part(rec.get("repo_cache")),
        ram_had_room=room if isinstance(room, bool) else None,
        first_spill_at=_ram_epoch(rec.get("first_spill_at")),
        ssd_written_bytes=_ram_int(rec.get("ssd_written_bytes")),
        hdd_written_bytes=_ram_int(rec.get("hdd_written_bytes")),
    )


def _parse_ram_layer_host(raw: object) -> RamLayerHostRecord:
    rec = cast("dict[str, object]", raw) if isinstance(raw, dict) else {}
    return RamLayerHostRecord(
        day_started_at=_ram_epoch(rec.get("day_started_at")),
        bypassed_jobs_today=_disp_int(rec.get("bypassed_jobs_today"), 0, 1_000_000),
        bypassed_with_room_jobs_today=_disp_int(
            rec.get("bypassed_with_room_jobs_today"), 0, 1_000_000
        ),
        builds_waiting_for_ram=_disp_int(rec.get("builds_waiting_for_ram"), 0, 1_000_000),
        ssd_written_today_bytes=_ram_int(rec.get("ssd_written_today_bytes")),
        ssd_life_used_pct=_disp_float(rec.get("ssd_life_used_pct"), 0.0, 1000.0),
    )


def read_ram_layer(path: Path, now: float) -> dict[str, object] | None:
    """Read and bound ``/run/forge/ram-layer.json``, the per-job record (forge-ci.com#247).

    Running jobs are kept first, then the newest finished ones, within the wire budget.
    """
    doc = _read_bounded_json_object(path, MAX_TELEMETRY_JSON_BYTES)
    if doc is None or doc.get("version") != 1:
        return None
    observed = _ram_epoch(doc.get("observed_at"))
    raw_jobs = doc.get("jobs")
    if (
        observed is None
        or not _is_fresh_timestamp(observed, now, RAM_LAYER_MAX_AGE_S)
        or not isinstance(raw_jobs, list)
    ):
        return None
    items = cast("list[object]", raw_jobs)
    jobs = [job for item in items if (job := _parse_ram_layer_job(item)) is not None]
    jobs.sort(key=lambda j: (j.ended_at is not None, -(j.ended_at or 0.0)))
    kept: list[dict[str, object]] = []
    size = 0
    for job in jobs[:_RAM_LAYER_MAX_JOBS]:
        wire_job = job.to_wire()
        size += len(canonical_json(wire_job)) + 1
        if size > RAM_LAYER_WIRE_BUDGET:
            break
        kept.append(wire_job)
    return {
        "version": 1,
        "observed_at": observed,
        "host": _parse_ram_layer_host(doc.get("host")).to_wire(),
        "jobs": kept,
        "omitted_jobs": len(jobs) - len(kept),
    }


JANITOR_SNAPSHOT = Path("/run/forge/janitor.json")
# Shares the 64 KiB ingest limit with every other block of the sample.
JANITOR_WIRE_BUDGET = 8 * 1024
_JANITOR_EXCEPTIONS_BUDGET = 2 * 1024
_JANITOR_MAX_CONDITIONS = 200
_JANITOR_MAX_EXCEPTIONS = 20
_JANITOR_MAX_FIELDS = 32


def _scalar_fields(raw: dict[str, object]) -> dict[str, object]:
    """Short scalar values only; unknown keys pass too, so a newer daemon loses nothing."""
    out: dict[str, object] = {}
    for key, value in raw.items():
        if isinstance(value, str):
            out[key[:64]] = value[:120]
        elif isinstance(value, (bool, int)) or (isinstance(value, float) and math.isfinite(value)):
            out[key[:64]] = value
        if len(out) >= _JANITOR_MAX_FIELDS:
            break
    return out


def _janitor_rows(raw: object) -> list[dict[str, object]] | None:
    if not isinstance(raw, list):
        return None
    items = cast("list[object]", raw)
    return [
        _scalar_fields(cast("dict[str, object]", item)) for item in items if isinstance(item, dict)
    ]


def read_janitor(path: Path) -> dict[str, object] | None:
    """Read and bound ``/run/forge/janitor.json``, the host janitor's warnings and heartbeat.

    A stale file is forwarded as it is: the server judges silence from ``last_pass_at``.
    Open conditions are kept first within the wire budget.
    """
    doc = _read_bounded_json_object(path, MAX_TELEMETRY_JSON_BYTES)
    if doc is None or doc.get("version") != 1:
        return None
    observed = _ram_epoch(doc.get("observed_at"))
    if observed is None:
        return None
    lists = {"version", "observed_at", "conditions", "exceptions", "omitted_conditions"}
    out = _scalar_fields({key: value for key, value in doc.items() if key not in lists})
    out.update({"version": 1, "observed_at": observed})
    exceptions = _janitor_rows(doc.get("exceptions"))
    if exceptions is not None:
        exceptions = exceptions[:_JANITOR_MAX_EXCEPTIONS]
        while len(canonical_json(exceptions)) > _JANITOR_EXCEPTIONS_BUDGET:
            exceptions.pop()
        out["exceptions"] = exceptions
    omitted = _disp_int(doc.get("omitted_conditions"), 0, MAX_SAFE_INT) or 0
    conditions = _janitor_rows(doc.get("conditions"))
    if conditions is None:
        return {**out, "omitted_conditions": omitted}
    conditions.sort(key=lambda row: row.get("state") == "solved")
    kept: list[dict[str, object]] = []
    size = len(canonical_json(out))
    for row in conditions[:_JANITOR_MAX_CONDITIONS]:
        size += len(canonical_json(row)) + 1
        if size > JANITOR_WIRE_BUDGET:
            break
        kept.append(row)
    total = len(cast("list[object]", doc["conditions"]))
    return {**out, "conditions": kept, "omitted_conditions": omitted + total - len(kept)}


def _attach_power_telemetry(values: dict[str, object], power_path: Path, now: float) -> None:
    power = parse_power_status(power_path, now)
    if power is None:
        return
    values["power"] = power.to_wire()
    diag_pairs: tuple[tuple[str, float | None], ...] = (
        ("cpu_power_w", power.cpu_power_w),
        ("cpu_power_cap_w", power.cpu_cap_w),
        ("chassis_power_w", power.chassis_power_w),
        ("cpu_freq_avg_mhz", power.avg_freq_mhz),
    )
    diag_updates = {key: val for key, val in diag_pairs if val is not None}
    if not diag_updates:
        return
    raw_diag = values.get("diagnostics")
    if isinstance(raw_diag, dict):
        cast("dict[str, object]", raw_diag).update(diag_updates)
    else:
        values["diagnostics"] = dict(diag_updates)


def attach_host_telemetry(  # noqa: PLR0913
    values: dict[str, object],
    now: float,
    *,
    btrfs_layers_path: Path = BTRFS_LAYERS_SNAPSHOT,
    disk_janitor_path: Path = DISK_JANITOR_SNAPSHOT,
    deploy_mode_path: Path = DEPLOY_MODE_STATUS_SNAPSHOT,
    lane_report_path: Path = LANE_REPORT_SNAPSHOT,
    power_path: Path = POWER_SNAPSHOT,
    ram_layer_path: Path = RAM_LAYER_SNAPSHOT,
    janitor_path: Path = JANITOR_SNAPSHOT,
    mem_guard_path: Path = MEM_GUARD_SNAPSHOT,
) -> None:
    """Attach the optional host snapshots (btrfs, janitors, deploy, power, RAM layer, mem guard)."""
    btrfs_layers = read_btrfs_layers(btrfs_layers_path, now)
    if btrfs_layers is not None:
        values["btrfs_layers"] = btrfs_layers
    disk_janitor = read_disk_janitor(disk_janitor_path, now)
    if disk_janitor is not None:
        values["disk_janitor"] = disk_janitor
    deploy_mode = read_deploy_mode(deploy_mode_path, now)
    if deploy_mode is not None:
        values["deploy_mode"] = deploy_mode
    deploy_status = read_deploy_status(lane_report_path, now)
    if deploy_status is not None:
        values["deploy_status"] = deploy_status
    dispatcher_telemetry = read_dispatcher_telemetry(lane_report_path, now)
    if dispatcher_telemetry is not None:
        values["dispatcher_telemetry"] = dispatcher_telemetry
    ram_layer = read_ram_layer(ram_layer_path, now)
    if ram_layer is not None:
        values["ram_layer"] = ram_layer
    janitor = read_janitor(janitor_path)
    if janitor is not None:
        values["janitor"] = janitor
    _attach_power_telemetry(values, power_path, now)
    mem_guard = read_mem_guard(mem_guard_path, now)
    if mem_guard is not None:
        values["mem_guard"] = mem_guard


def build_sender(url: str, token: str, host: str | None, ingest_format: str) -> IngestSender | None:
    """The sender for ``FORGE_INGEST_FORMAT``; None when that names no known format."""
    chosen = ingest_format.strip().lower()
    if chosen not in INGEST_FORMATS:
        log(f"FORGE_INGEST_FORMAT must be one of: {', '.join(INGEST_FORMATS)}")
        return None
    sender = IngestSender(url, token, host, ingest_format=chosen)
    if chosen == "protobuf" and not sender.protobuf:
        log(f"FORGE_INGEST_URL does not end in {INGEST_PATH}; posting JSON")
    return sender


def push_sample(
    sender: IngestSender,
    cold_gate: ColdTelemetryGate,
    field_filter: IngestFieldFilter,
    values: dict[str, object],
) -> int:
    """Post one tick's sample without the cold blocks the server already holds.

    Returns the HTTP status, or 0 when the server could not be reached.
    """
    now_mono = time.monotonic()
    try:
        code = send_sample(sender, cold_gate.apply(values, now_mono), field_filter, now_mono)
    except (OSError, http.client.HTTPException):
        code = 0
    cold_gate.settle(code, time.monotonic(), sender.build)
    return code


def _build_monitors() -> tuple[Proc, HardwareReporter]:
    proc_root = Path(_env.get(EnvKey.FORGE_PROC_ROOT, "/proc"))
    sys_root = Path(_env.get(EnvKey.FORGE_SYS_ROOT, "/sys"))
    snapshot_dir = Path(_env.get(EnvKey.FORGE_ATTESTATION_LIVE_DIR, str(ATTESTATION_SNAPSHOT_DIR)))
    nginx_log_dir = Path(_env.get(EnvKey.FORGE_NGINX_LOG_DIR, str(NGINX_LOG_DIR)))
    net_fetch_snapshot = Path(_env.get(EnvKey.FORGE_NET_FETCH_SNAPSHOT, str(NET_FETCH_SNAPSHOT)))
    cgroup_root = resolve_cgroup_root(_env.get(EnvKey.FORGE_CGROUP_ROOT))
    proc = Proc(
        proc_root,
        Path(_env.get(EnvKey.FORGE_SYS_NET, "/sys/class/net")),
        AttestationScanner(proc_root, snapshot_dir=snapshot_dir),
        NetworkFetchMonitor(nginx_log_dir, net_fetch_snapshot),
        cgroup_cpu=CgroupCpuMonitor(cgroup_root),
        sys_root=sys_root,
    )
    hardware = HardwareReporter(
        proc_root,
        sys_root,
        Path(_env.get(EnvKey.FORGE_DISK_LABELS, "/run/forge-host/disk-by-label")),
    )
    return proc, hardware


def main() -> int:
    url = _env.get(EnvKey.FORGE_INGEST_URL, "")
    if not url.startswith("https://"):
        log("FORGE_INGEST_URL must be an https:// URL")
        return 2
    token_file = Path(_env.get(EnvKey.FORGE_INGEST_TOKEN_FILE, "/etc/forge-metrics/token"))
    token = token_file.read_text(encoding="ascii").strip()
    host = _env.get(EnvKey.FORGE_HOST_ID, "").strip() or read_host_id(
        Path(_env.get(EnvKey.FORGE_HOSTNAME_FILE, "/etc/forge-host/hostname"))
    )
    interval = float(_env.get(EnvKey.FORGE_INTERVAL_S, "5"))
    btrfs_layers_snapshot = Path(
        _env.get(EnvKey.FORGE_BTRFS_LAYERS_SNAPSHOT, str(BTRFS_LAYERS_SNAPSHOT))
    )
    disk_janitor_snapshot = Path(
        _env.get(EnvKey.FORGE_DISK_JANITOR_SNAPSHOT, str(DISK_JANITOR_SNAPSHOT))
    )
    deploy_mode_snapshot = Path(
        _env.get(EnvKey.FORGE_DEPLOY_MODE_STATUS, str(DEPLOY_MODE_STATUS_SNAPSHOT))
    )
    power_snapshot = Path(_env.get(EnvKey.FORGE_POWER_SNAPSHOT, str(POWER_SNAPSHOT)))
    ram_layer_snapshot = Path(_env.get(EnvKey.FORGE_RAM_LAYER_SNAPSHOT, str(RAM_LAYER_SNAPSHOT)))
    janitor_snapshot = Path(_env.get(EnvKey.FORGE_JANITOR_SNAPSHOT, str(JANITOR_SNAPSHOT)))
    mem_guard_snapshot = Path(_env.get(EnvKey.FORGE_MEM_GUARD_SNAPSHOT, str(MEM_GUARD_SNAPSHOT)))
    proc, hardware = _build_monitors()

    sender = build_sender(url, token, host, _env.get(EnvKey.FORGE_INGEST_FORMAT, "json"))
    if sender is None:
        return 2

    prev, _ = proc.counters()
    field_filter = IngestFieldFilter()
    cold_gate = ColdTelemetryGate()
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
            power_path=power_snapshot,
            ram_layer_path=ram_layer_snapshot,
            janitor_path=janitor_snapshot,
            mem_guard_path=mem_guard_snapshot,
        )
        attach_admin_jobs(values, host, ADMIN_SNAPSHOT, now)
        hardware.attach(values, time.monotonic())
        code = push_sample(sender, cold_gate, field_filter, values)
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
        snapshot_remote_gates(remote_gates_snapshot_path())
    elif sys.argv[1:] == ["--snapshot-io-stalls"]:
        snapshot_io_stalls(IO_STALL_SNAPSHOT)
    else:
        sys.exit(main())
