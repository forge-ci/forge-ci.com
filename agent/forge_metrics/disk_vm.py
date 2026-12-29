"""Disk I/O counters, physical disk diagnostics, and Linux VM write-cache metrics."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, NamedTuple, TypedDict

from forge_metrics.types import DirtyMode

if TYPE_CHECKING:
    from pathlib import Path

SECTOR_BYTES = 512
# Whole disks only: partitions, device-mapper, zram and loop would double count.
WHOLE_DISK = re.compile(r"^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+)$")
LOOP_DISK = re.compile(r"loop\d+")
_MAX_CENTISECS = 3_600_000
_MAX_DIRTY_RATIO = 100


class DiskBytes(NamedTuple):
    read_bytes: int
    write_bytes: int


class DiscardCounters(NamedTuple):
    ops: int
    sectors: int
    ms: int


class FlushCounters(NamedTuple):
    ops: int
    ms: int


class DiskSampleWire(TypedDict):
    busy_pct: float
    queue_depth: float
    await_ms: float | None
    read_bps: float
    write_bps: float


class DiskDeviceWire(TypedDict, total=False):
    busy_pct: float
    queue_depth: float
    await_ms: float | None
    read_bps: float
    write_bps: float
    is_virtual: bool
    in_flight: int
    read_iops: float
    read_await_ms: float
    write_iops: float
    write_await_ms: float
    flush_iops: float
    flush_await_ms: float
    discard_iops: float
    discard_await_ms: float
    discard_bps: float


class PhysicalDiskDiagnosticsWire(TypedDict, total=False):
    disk_max_queue_depth: float
    disk_flush_iops: float
    disk_flush_await_ms: float
    disk_discard_iops: float
    disk_discard_await_ms: float


class VmWritebackSysctlsWire(TypedDict, total=False):
    dirty_ratio: int
    dirty_mode: str
    dirty_background_ratio: int
    dirty_expire_centisecs: int
    xfs_syncd_centisecs: int


class VmWriteCacheWire(TypedDict, total=False):
    dirty_bytes: int
    writeback_bytes: int
    write_cache_bytes: int
    dirty_limit_bytes: int
    dirty_limit_pct: float
    write_cache_util_pct: float
    dirty_limit_ram_pct: float
    dirty_background_limit_bytes: int
    dirty_background_pct: float
    write_cancel_pct: float


class VmPressureRatesWire(TypedDict, total=False):
    pswpin_ps: float
    pswpout_ps: float
    pgmajfault_ps: float
    compact_stall_ps: float
    pgscan_direct_ps: float
    workingset_refault_file_ps: float
    allocstall_ps: float


class VmMemoryBreakdownWire(TypedDict, total=False):
    shmem_bytes: int
    shmem_ram_pct: float
    anon_pages_bytes: int
    slab_bytes: int
    slab_reclaimable_bytes: int
    slab_unreclaimable_bytes: int


class GhSliceMemoryStatWire(TypedDict, total=False):
    gh_slice_anon_bytes: int
    gh_slice_file_bytes: int
    gh_slice_shmem_bytes: int
    gh_slice_slab_bytes: int
    gh_slice_zswapped_bytes: int


class VmDiagnosticsWire(
    VmWriteCacheWire,
    VmMemoryBreakdownWire,
    GhSliceMemoryStatWire,
    VmWritebackSysctlsWire,
    VmPressureRatesWire,
    total=False,
):
    pass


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
    discard: DiscardCounters | None = None
    flush: FlushCounters | None = None


def parse_kernel_counters(text: str) -> dict[str, int]:
    values: dict[str, int] = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1].isdigit():  # noqa: PLR2004
            values[parts[0]] = int(parts[1])
    return values


def read_sys_text(path: Path) -> str:
    try:
        return path.read_text(encoding="ascii", errors="replace").strip()
    except OSError:
        return ""


def rate(new: int, old: int, seconds: float) -> float:
    """Per-second rate; a counter that went backwards (reset, wrap) reads as 0."""
    if seconds <= 0 or new < old:
        return 0.0
    return (new - old) / seconds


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
            discard=DiscardCounters(int(v[14]), int(v[16]), int(v[17])) if len(v) >= 18 else None,  # noqa: PLR2004
            flush=FlushCounters(int(v[18]), int(v[19])) if len(v) >= 20 else None,  # noqa: PLR2004
        )
    return disks


def parse_disk(diskstats: str) -> DiskBytes:
    return physical_disk_bytes(disk_counters(diskstats))


def physical_disk_bytes(disks: dict[str, DiskCounters]) -> DiskBytes:
    physical = [disk for name, disk in disks.items() if WHOLE_DISK.fullmatch(name)]
    return DiskBytes(
        sum(d.read_bytes for d in physical),
        sum(d.write_bytes for d in physical),
    )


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

    def to_wire(self) -> DiskSampleWire:
        return {
            "busy_pct": self.busy_pct,
            "queue_depth": self.queue_depth,
            "await_ms": self.await_ms,
            "read_bps": self.read_bps,
            "write_bps": self.write_bps,
        }


def _op_await_ms(count: int, prev_count: int, ms: int | None, prev_ms: int | None) -> float | None:
    if ms is not None and prev_ms is not None and ms >= prev_ms and count > prev_count:
        return round((ms - prev_ms) / (count - prev_count), 2)
    return None


def disk_sample(
    new: DiskCounters, old: DiskCounters, seconds: float, *, virtual: bool = False
) -> DiskDeviceWire:
    base = DiskSample.from_counters(new, old, seconds)
    values: DiskDeviceWire = {
        "busy_pct": base.busy_pct,
        "queue_depth": base.queue_depth,
        "await_ms": base.await_ms,
        "read_bps": base.read_bps,
        "write_bps": base.write_bps,
        "is_virtual": virtual,
    }
    if new.in_flight is not None:
        values["in_flight"] = min(new.in_flight, 1_000_000)

    values["read_iops"] = round(rate(new.reads, old.reads, seconds), 3)
    read_await = _op_await_ms(new.reads, old.reads, new.read_ms, old.read_ms)
    if read_await is not None:
        values["read_await_ms"] = read_await

    values["write_iops"] = round(rate(new.writes, old.writes, seconds), 3)
    write_await = _op_await_ms(new.writes, old.writes, new.write_ms, old.write_ms)
    if write_await is not None:
        values["write_await_ms"] = write_await

    if new.flush is not None and old.flush is not None:
        values["flush_iops"] = round(rate(new.flush.ops, old.flush.ops, seconds), 3)
        flush_await = _op_await_ms(new.flush.ops, old.flush.ops, new.flush.ms, old.flush.ms)
        if flush_await is not None:
            values["flush_await_ms"] = flush_await

    if new.discard is not None and old.discard is not None:
        values["discard_iops"] = round(rate(new.discard.ops, old.discard.ops, seconds), 3)
        discard_await = _op_await_ms(
            new.discard.ops, old.discard.ops, new.discard.ms, old.discard.ms
        )
        if discard_await is not None:
            values["discard_await_ms"] = discard_await
        values["discard_bps"] = round(
            SECTOR_BYTES * rate(new.discard.sectors, old.discard.sectors, seconds), 1
        )
    return values


@dataclass(frozen=True, slots=True)
class _DiskPair:
    new: DiskCounters
    old: DiskCounters


@dataclass(frozen=True, slots=True)
class _OpDelta:
    ops: int
    ms: int


def compute_physical_disk_diagnostics(
    cur_at: float,
    cur_disks: dict[str, DiskCounters],
    prev_at: float,
    prev_disks: dict[str, DiskCounters],
) -> PhysicalDiskDiagnosticsWire:
    seconds = cur_at - prev_at
    pairs = [
        _DiskPair(cur_disks[name], prev_disks[name])
        for name in cur_disks.keys() & prev_disks.keys()
        if WHOLE_DISK.fullmatch(name)
    ]
    if not pairs or seconds <= 0:
        return {}
    values: PhysicalDiskDiagnosticsWire = {
        "disk_max_queue_depth": round(
            max(rate(pair.new.weighted_ms, pair.old.weighted_ms, seconds) for pair in pairs) / 1000,
            3,
        )
    }
    flush_deltas = [
        _OpDelta(pair.new.flush.ops - pair.old.flush.ops, pair.new.flush.ms - pair.old.flush.ms)
        for pair in pairs
        if pair.new.flush is not None
        and pair.old.flush is not None
        and pair.new.flush.ops >= pair.old.flush.ops
        and pair.new.flush.ms >= pair.old.flush.ms
    ]
    if flush_deltas:
        count = sum(delta.ops for delta in flush_deltas)
        values["disk_flush_iops"] = round(count / seconds, 3)
        if count:
            values["disk_flush_await_ms"] = round(
                sum(delta.ms for delta in flush_deltas) / count, 2
            )
    discard_deltas = [
        _OpDelta(
            pair.new.discard.ops - pair.old.discard.ops,
            pair.new.discard.ms - pair.old.discard.ms,
        )
        for pair in pairs
        if pair.new.discard is not None
        and pair.old.discard is not None
        and pair.new.discard.ops >= pair.old.discard.ops
        and pair.new.discard.ms >= pair.old.discard.ms
    ]
    if discard_deltas:
        count = sum(delta.ops for delta in discard_deltas)
        values["disk_discard_iops"] = round(count / seconds, 3)
        if count:
            values["disk_discard_await_ms"] = round(
                sum(delta.ms for delta in discard_deltas) / count, 2
            )
    return values


def _read_proc_sysctl_int(proc_root: Path, rel_path: str, *, lo: int, hi: int) -> int | None:
    try:
        value = int((proc_root / rel_path).read_text(encoding="ascii").strip())
    except (OSError, ValueError):
        return None
    if not (lo <= value <= hi):
        return None
    return value


@dataclass(frozen=True, slots=True)
class _VmWritebackSysctls:
    dirty_ratio: int | None = None
    dirty_mode: DirtyMode | None = None
    dirty_background_ratio: int | None = None
    dirty_expire_centisecs: int | None = None
    xfs_syncd_centisecs: int | None = None

    def to_wire(self) -> VmWritebackSysctlsWire:
        out: VmWritebackSysctlsWire = {}
        if self.dirty_ratio is not None:
            out["dirty_ratio"] = self.dirty_ratio
        if self.dirty_mode is not None:
            out["dirty_mode"] = self.dirty_mode.value
        if self.dirty_background_ratio is not None:
            out["dirty_background_ratio"] = self.dirty_background_ratio
        if self.dirty_expire_centisecs is not None:
            out["dirty_expire_centisecs"] = self.dirty_expire_centisecs
        if self.xfs_syncd_centisecs is not None:
            out["xfs_syncd_centisecs"] = self.xfs_syncd_centisecs
        return out


def _vm_writeback_sysctls(proc_root: Path, out: VmDiagnosticsWire) -> None:
    dirty_ratio = _read_proc_sysctl_int(proc_root, "sys/vm/dirty_ratio", lo=0, hi=_MAX_DIRTY_RATIO)
    dirty_mode = (
        (DirtyMode.RATIO if dirty_ratio > 0 else DirtyMode.BYTES)
        if dirty_ratio is not None
        else None
    )
    sysctls = _VmWritebackSysctls(
        dirty_ratio=dirty_ratio,
        dirty_mode=dirty_mode,
        dirty_background_ratio=_read_proc_sysctl_int(
            proc_root, "sys/vm/dirty_background_ratio", lo=0, hi=_MAX_DIRTY_RATIO
        ),
        dirty_expire_centisecs=_read_proc_sysctl_int(
            proc_root, "sys/vm/dirty_expire_centisecs", lo=0, hi=_MAX_CENTISECS
        ),
        xfs_syncd_centisecs=_read_proc_sysctl_int(
            proc_root, "sys/fs/xfs/xfssyncd_centisecs", lo=0, hi=_MAX_CENTISECS
        ),
    ).to_wire()
    if "dirty_ratio" in sysctls:
        out["dirty_ratio"] = sysctls["dirty_ratio"]
    if "dirty_mode" in sysctls:
        out["dirty_mode"] = sysctls["dirty_mode"]
    if "dirty_background_ratio" in sysctls:
        out["dirty_background_ratio"] = sysctls["dirty_background_ratio"]
    if "dirty_expire_centisecs" in sysctls:
        out["dirty_expire_centisecs"] = sysctls["dirty_expire_centisecs"]
    if "xfs_syncd_centisecs" in sysctls:
        out["xfs_syncd_centisecs"] = sysctls["xfs_syncd_centisecs"]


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

    def write_into(self, out: VmDiagnosticsWire) -> None:
        self._write_byte_fields(out)
        self._write_pct_fields(out)

    def to_wire(self) -> VmWriteCacheWire:
        out: VmWriteCacheWire = {}
        self._write_byte_fields(out)
        self._write_pct_fields(out)
        return out

    def _write_byte_fields(self, out: VmWriteCacheWire) -> None:
        if self.dirty_bytes is not None:
            out["dirty_bytes"] = self.dirty_bytes
        if self.writeback_bytes is not None:
            out["writeback_bytes"] = self.writeback_bytes
        if self.write_cache_bytes is not None:
            out["write_cache_bytes"] = self.write_cache_bytes
        if self.dirty_limit_bytes is not None:
            out["dirty_limit_bytes"] = self.dirty_limit_bytes
        if self.dirty_background_limit_bytes is not None:
            out["dirty_background_limit_bytes"] = self.dirty_background_limit_bytes

    def _write_pct_fields(self, out: VmWriteCacheWire) -> None:
        if self.dirty_limit_pct is not None:
            out["dirty_limit_pct"] = self.dirty_limit_pct
        if self.write_cache_util_pct is not None:
            out["write_cache_util_pct"] = self.write_cache_util_pct
        if self.dirty_limit_ram_pct is not None:
            out["dirty_limit_ram_pct"] = self.dirty_limit_ram_pct
        if self.dirty_background_pct is not None:
            out["dirty_background_pct"] = self.dirty_background_pct
        if self.write_cancel_pct is not None:
            out["write_cancel_pct"] = self.write_cancel_pct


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


def _vm_write_cache_diagnostics(
    mem: dict[str, int], cur_vmstat: dict[str, int], prev_vmstat: dict[str, int]
) -> VmWriteCacheRecord:
    dirty_bytes = mem.get("Dirty")
    writeback_bytes = mem.get("Writeback")
    write_cache = (
        (dirty_bytes or 0) + (writeback_bytes or 0)
        if dirty_bytes is not None or writeback_bytes is not None
        else None
    )
    page_size = os.sysconf("SC_PAGE_SIZE")
    threshold = cur_vmstat.get("nr_dirty_threshold")
    dirty_limit_bytes = threshold * page_size if threshold is not None else None
    dirty_limit_pct = (
        round(min(100.0, 100.0 * dirty_bytes / dirty_limit_bytes), 2)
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
    bg_threshold = cur_vmstat.get("nr_dirty_background_threshold")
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
        write_cancel_pct=_vm_write_cancel_pct(cur_vmstat, prev_vmstat),
    )


def _add_vm_pressure_rates(
    out: VmDiagnosticsWire,
    cur_at: float,
    cur_vmstat: dict[str, int],
    prev_at: float,
    prev_vmstat: dict[str, int],
) -> None:
    dt = cur_at - prev_at
    if "pswpin" in cur_vmstat and "pswpin" in prev_vmstat:
        out["pswpin_ps"] = round(rate(cur_vmstat["pswpin"], prev_vmstat["pswpin"], dt), 2)
    if "pswpout" in cur_vmstat and "pswpout" in prev_vmstat:
        out["pswpout_ps"] = round(rate(cur_vmstat["pswpout"], prev_vmstat["pswpout"], dt), 2)
    if "pgmajfault" in cur_vmstat and "pgmajfault" in prev_vmstat:
        out["pgmajfault_ps"] = round(
            rate(cur_vmstat["pgmajfault"], prev_vmstat["pgmajfault"], dt), 2
        )
    if "compact_stall" in cur_vmstat and "compact_stall" in prev_vmstat:
        out["compact_stall_ps"] = round(
            rate(cur_vmstat["compact_stall"], prev_vmstat["compact_stall"], dt), 2
        )
    if "pgscan_direct" in cur_vmstat and "pgscan_direct" in prev_vmstat:
        out["pgscan_direct_ps"] = round(
            rate(cur_vmstat["pgscan_direct"], prev_vmstat["pgscan_direct"], dt), 2
        )
    if "workingset_refault_file" in cur_vmstat and "workingset_refault_file" in prev_vmstat:
        out["workingset_refault_file_ps"] = round(
            rate(cur_vmstat["workingset_refault_file"], prev_vmstat["workingset_refault_file"], dt),
            2,
        )
    alloc = [
        rate(cur_vmstat[key], prev_vmstat[key], dt)
        for key in cur_vmstat.keys() & prev_vmstat.keys()
        if key.startswith("allocstall_")
    ]
    if alloc:
        out["allocstall_ps"] = round(sum(alloc), 2)


def _add_vm_memory_breakdown(out: VmDiagnosticsWire, mem: dict[str, int]) -> None:
    mem_total = mem.get("MemTotal", 0)
    if "Shmem" in mem:
        out["shmem_bytes"] = mem["Shmem"]
        if mem_total > 0:
            out["shmem_ram_pct"] = round(min(100.0, 100.0 * mem["Shmem"] / mem_total), 2)
    if "AnonPages" in mem:
        out["anon_pages_bytes"] = mem["AnonPages"]
    if "Slab" in mem:
        out["slab_bytes"] = mem["Slab"]
    if "SReclaimable" in mem:
        out["slab_reclaimable_bytes"] = mem["SReclaimable"]
    if "SUnreclaim" in mem:
        out["slab_unreclaimable_bytes"] = mem["SUnreclaim"]


def _add_gh_slice_memory_stat(out: VmDiagnosticsWire, cgroup_root: Path | None) -> None:
    if cgroup_root is None:
        return
    stat_path = cgroup_root / "gh.slice" / "memory.stat"
    if not stat_path.is_file():
        return
    parsed = parse_kernel_counters(read_sys_text(stat_path))
    if "anon" in parsed and parsed["anon"] >= 0:
        out["gh_slice_anon_bytes"] = parsed["anon"]
    if "file" in parsed and parsed["file"] >= 0:
        out["gh_slice_file_bytes"] = parsed["file"]
    if "shmem" in parsed and parsed["shmem"] >= 0:
        out["gh_slice_shmem_bytes"] = parsed["shmem"]
    if "slab" in parsed and parsed["slab"] >= 0:
        out["gh_slice_slab_bytes"] = parsed["slab"]
    if "zswapped" in parsed and parsed["zswapped"] >= 0:
        out["gh_slice_zswapped_bytes"] = parsed["zswapped"]


class VmStatSnapshot(NamedTuple):
    at: float
    vmstat: dict[str, int]


def compute_vm_diagnostics(
    mem: dict[str, int],
    cur: VmStatSnapshot,
    prev: VmStatSnapshot,
    *,
    proc_root: Path | None = None,
    cgroup_root: Path | None = None,
) -> VmDiagnosticsWire:
    values: VmDiagnosticsWire = {}
    _vm_write_cache_diagnostics(mem, cur.vmstat, prev.vmstat).write_into(values)
    _add_vm_memory_breakdown(values, mem)
    _add_gh_slice_memory_stat(values, cgroup_root)
    if proc_root is not None:
        _vm_writeback_sysctls(proc_root, values)
    _add_vm_pressure_rates(values, cur.at, cur.vmstat, prev.at, prev.vmstat)
    return values
