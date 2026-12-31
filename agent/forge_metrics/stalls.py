"""Host D-state I/O stall and eBPF stack stall diagnostics for forge-metrics-agent."""

from __future__ import annotations

import contextlib
import json
import math
import os
import re
import tempfile
import time
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, NamedTuple, NotRequired, TypedDict, cast

from forge_metrics.types import is_fresh_timestamp, parse_timestamp, read_bounded_text

if TYPE_CHECKING:
    from collections.abc import Callable

IO_STALL_SNAPSHOT = Path("/run/forge/forge-io-stalls/io-stalls.json")
STACK_STALL_SNAPSHOT = Path("/run/forge/forge-stall-sampler/stacks.tsv")
PROC_ROOT = Path("/proc")

_STALL_SNAPSHOT_MAX_BYTES = 8192
_STALL_FRESH_MAX_AGE_S = 12.0
_MAX_D_THREADS = 100_000
_MAX_WRITE_BPS = 1e12


@dataclass(frozen=True, slots=True)
class StallProbe:
    max_offender_fds: int = 65_536
    min_stat_identity_fields: int = 20
    max_stack_fields: int = 35
    pair_len: int = 2


STALL_PROBE = StallProbe()


STALL_FRAMES: dict[str, tuple[str, ...]] = {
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
GENERIC_STALL_FRAMES: frozenset[str] = frozenset(
    {
        "rq_qos_wait",
        "blk_mq_get_tag",
        "blk_mq_submit_bio",
        "submit_bio_wait",
        "folio_wait_bit_common",
        "folio_wait_locked",
    }
)
STALL_FRAME = re.compile(r"(?:^|\s)([\w.]+)(?:\+|$)")

STACK_STALL_FRAMES: dict[str, tuple[str, ...]] = {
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


@dataclass(frozen=True, slots=True)
class StallLimits:
    max_rows: int = 2048
    max_bytes: int = 9 * 1024 * 1024
    max_cgroups: int = 16


STALL_LIMITS = StallLimits()

STACK_STALL_ROW = re.compile(r"[1-9][0-9]{0,19}\t[!-~]{0,127}\t[1-9][0-9]{0,7}")
STACK_STALL_SYMBOL = re.compile(r"[A-Za-z_][\w.]{0,126}", re.ASCII)


class IoStallOffenderWire(TypedDict):
    comm: str
    category: str
    d_threads_avg: float
    o_direct_fds: NotRequired[int]
    o_sync_fds: NotRequired[int]
    write_bps: NotRequired[float]


class IoStallWire(TypedDict):
    source: str
    samples: int
    d_threads_avg: float
    d_threads_max: int
    categories: dict[str, float]
    top_offenders: list[IoStallOffenderWire]


class _IoStallSnapshotWire(IoStallWire):
    observed_at: float


class CgroupStackStallsWire(TypedDict):
    id: str
    name: str
    categories: dict[str, int]


class StackStallWire(TypedDict):
    source: str
    categories: dict[str, int]
    cgroups: list[CgroupStackStallsWire]


class StallDiagnosticsWire(TypedDict, total=False):
    stack_stalls: StackStallWire
    io_stalls: IoStallWire


class StallKey(NamedTuple):
    comm: str
    category: str


class StalledThreadsResult(NamedTuple):
    counts: Counter[StallKey]
    processes: dict[Path, Counter[StallKey]]
    captured_stack: bool


class StallWindowResult(NamedTuple):
    window: IoStallWire
    offenders: list[IoStallOffenderWire]


class OffenderIoInfo(NamedTuple):
    direct: int
    sync: int
    write_bytes: int | None
    identity: str


@dataclass(frozen=True, slots=True)
class _PrevProcWrite:
    identity: str
    written: int
    at: float


@dataclass(frozen=True, slots=True)
class _OffenderIoDetail:
    direct: int
    sync: int
    write_bps: float | None


def _parse_kernel_counters(text: str) -> dict[str, int]:
    values: dict[str, int] = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) == STALL_PROBE.pair_len and parts[1].isdigit():
            values[parts[0]] = int(parts[1])
    return values


def _rate(new: int, old: int, seconds: float) -> float:
    """Per-second rate; a counter that went backwards (reset, wrap) reads as 0."""
    if seconds <= 0 or new < old:
        return 0.0
    return (new - old) / seconds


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


def stalled_threads(proc: Path, source: str, blocked: int) -> StalledThreadsResult:
    counts: Counter[StallKey] = Counter()
    processes: dict[Path, Counter[StallKey]] = {}
    captured_stack = False
    if blocked == 0:
        return StalledThreadsResult(counts, processes, captured_stack)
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
            pair = StallKey(comm, classify_stall(trace))
            counts[pair] += 1
            if source == "stack":
                processes.setdefault(pid, Counter())[pair] += 1
    return StalledThreadsResult(counts, processes, captured_stack)


def stall_window(source: str, samples: list[Counter[StallKey]]) -> StallWindowResult:
    totals: Counter[StallKey] = Counter()
    for counts in samples:
        totals.update(counts)
    categories: dict[str, float] = dict.fromkeys((*STALL_FRAMES, "other"), 0.0)
    for pair, count in totals.items():
        categories[pair.category] += count / len(samples)
    offenders: list[IoStallOffenderWire] = [
        IoStallOffenderWire(
            comm=pair.comm,
            category=pair.category,
            d_threads_avg=count / len(samples),
        )
        for pair, count in sorted(totals.items(), key=lambda item: (-item[1], item[0]))
        if pair.comm
    ][:5]
    window: IoStallWire = {
        "source": source,
        "samples": len(samples),
        "d_threads_avg": sum(categories.values()),
        "d_threads_max": min(_MAX_D_THREADS, max(counts.total() for counts in samples)),
        "categories": categories,
        "top_offenders": offenders,
    }
    return StallWindowResult(window, offenders)


def _account_unseen(counts: Counter[StallKey], blocked: int) -> None:
    missing = min(blocked, _MAX_D_THREADS) - counts.total()
    if missing > 0:
        counts[StallKey("", "other")] = missing


def _offender_io(pid: Path) -> OffenderIoInfo:
    direct = sync = 0
    for fd in _proc_entries(pid / "fdinfo")[:1024]:
        match = re.search(r"^flags:\s+([0-7]+)$", _bounded_proc_text(fd, 1024), re.MULTILINE)
        if match is not None:
            flags = int(match[1], 8)
            direct += int(bool(flags & os.O_DIRECT))
            sync += int(bool(flags & os.O_DSYNC))
    written = _parse_kernel_counters(_bounded_proc_text(pid / "io", 1024).replace(":", ""))
    identity = _bounded_proc_text(pid / "stat", 4096).rpartition(") ")[2].split()
    start_time = identity[19] if len(identity) >= STALL_PROBE.min_stat_identity_fields else ""
    return OffenderIoInfo(direct, sync, written.get("write_bytes"), start_time)


def _write_stall_snapshot(path: Path, window: IoStallWire) -> None:
    temporary: Path | None = None
    payload: _IoStallSnapshotWire = {"observed_at": time.time(), **window}
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="ascii", dir=path.parent, delete=False
        ) as stream:
            temporary = Path(stream.name)
            json.dump(payload, stream)
            os.fchmod(stream.fileno(), 0o644)
        temporary.replace(path)
        temporary = None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def snapshot_io_stalls(path: Path, proc: Path = PROC_ROOT) -> None:
    samples: list[Counter[StallKey]] = []
    previous: dict[Path, _PrevProcWrite] = {}
    details: dict[StallKey, _OffenderIoDetail] = {}
    started = time.monotonic()
    used_stack = False
    for tick in range(5):
        if tick:
            time.sleep(max(0.0, started + tick - time.monotonic()))
        blocked = _parse_kernel_counters(_bounded_proc_text(proc / "stat", 1_048_576)).get(
            "procs_blocked", 0
        )
        result = stalled_threads(proc, "stack", blocked)
        used_stack |= result.captured_stack
        _account_unseen(result.counts, blocked)
        samples.append(result.counts)
        for pid, pairs in sorted(
            result.processes.items(), key=lambda entry: entry[1].total(), reverse=True
        )[:5]:
            io_info = _offender_io(pid)
            now = time.monotonic()
            old = previous.get(pid)
            speed: float | None = None
            if io_info.write_bytes is not None and io_info.identity:
                if old is not None and old.identity == io_info.identity:
                    speed = _rate(io_info.write_bytes, old.written, now - old.at)
                previous[pid] = _PrevProcWrite(io_info.identity, io_info.write_bytes, now)
            detail = _OffenderIoDetail(io_info.direct, io_info.sync, speed)
            for pair in pairs:
                details[pair] = detail
    window, offenders = stall_window("stack" if used_stack else "wchan", samples)
    for offender in offenders:
        detail = details.get(StallKey(offender["comm"], offender["category"]))
        if detail is not None:
            offender["o_direct_fds"] = detail.direct
            offender["o_sync_fds"] = detail.sync
            if detail.write_bps is not None:
                offender["write_bps"] = min(detail.write_bps, _MAX_WRITE_BPS)
    _write_stall_snapshot(path, window)


def _finite_nonneg_float(value: object) -> float | None:
    if (
        type(value) in {int, float}
        and isinstance(value, int | float)
        and math.isfinite(value)
        and float(value) >= 0.0
    ):
        return float(value)
    return None


def _parse_offender(raw: object) -> IoStallOffenderWire | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[str, object]", raw)
    comm = fields.get("comm")
    category = fields.get("category")
    d_threads_avg = _finite_nonneg_float(fields.get("d_threads_avg"))
    if not isinstance(comm, str) or not isinstance(category, str) or d_threads_avg is None:
        return None
    offender: IoStallOffenderWire = {
        "comm": comm,
        "category": category,
        "d_threads_avg": d_threads_avg,
    }
    direct = fields.get("o_direct_fds")
    if type(direct) is int and 0 <= direct <= STALL_PROBE.max_offender_fds:
        offender["o_direct_fds"] = direct
    sync = fields.get("o_sync_fds")
    if type(sync) is int and 0 <= sync <= STALL_PROBE.max_offender_fds:
        offender["o_sync_fds"] = sync
    write_bps = _finite_nonneg_float(fields.get("write_bps"))
    if write_bps is not None and write_bps <= _MAX_WRITE_BPS:
        offender["write_bps"] = write_bps
    return offender


def _parse_categories(raw: object) -> dict[str, float] | None:
    if not isinstance(raw, dict):
        return None
    categories: dict[str, float] = {}
    for key, val in cast("dict[object, object]", raw).items():
        num = _finite_nonneg_float(val)
        if not isinstance(key, str) or num is None:
            return None
        categories[key] = num
    return categories


def _parse_offenders(raw: object) -> list[IoStallOffenderWire] | None:
    if not isinstance(raw, list):
        return None
    offenders: list[IoStallOffenderWire] = []
    for item in cast("list[object]", raw):
        offender = _parse_offender(item)
        if offender is None:
            return None
        offenders.append(offender)
    return offenders


def parse_io_stall_snapshot(path: Path, now: float) -> IoStallWire | None:
    """Read and type a fresh ``io-stalls.json`` snapshot, returning ``None`` on error/staleness."""
    text = read_bounded_text(path, _STALL_SNAPSHOT_MAX_BYTES)
    if text is None:
        return None
    try:
        parsed = cast("object", json.loads(text))
    except (ValueError, RecursionError):
        return None
    if not isinstance(parsed, dict):
        return None
    raw = cast("dict[str, object]", parsed)
    observed = parse_timestamp(raw.get("observed_at"))
    if observed is None or not is_fresh_timestamp(observed, now, _STALL_FRESH_MAX_AGE_S):
        return None
    source = raw.get("source")
    samples = raw.get("samples")
    d_threads_avg = _finite_nonneg_float(raw.get("d_threads_avg"))
    d_threads_max = raw.get("d_threads_max")
    categories = _parse_categories(raw.get("categories"))
    offenders = _parse_offenders(raw.get("top_offenders"))
    if (
        not isinstance(source, str)
        or type(samples) is not int
        or d_threads_avg is None
        or type(d_threads_max) is not int
        or categories is None
        or offenders is None
    ):
        return None
    return {
        "source": source,
        "samples": samples,
        "d_threads_avg": d_threads_avg,
        "d_threads_max": d_threads_max,
        "categories": categories,
        "top_offenders": offenders,
    }


def read_io_stalls(
    proc: Path, blocked: int | None, path: Path = IO_STALL_SNAPSHOT
) -> IoStallWire | None:
    snapshot = parse_io_stall_snapshot(path, time.time())
    if snapshot is not None:
        return snapshot
    if blocked is None:
        return None
    result = stalled_threads(proc, "wchan", blocked)
    _account_unseen(result.counts, blocked)
    return stall_window("wchan", [result.counts]).window


def classify_stall_stack(frames: list[str]) -> str:
    # Classify the outer operation before the shared filesystem waits it calls.
    symbols = [frame.lower() for frame in frames]
    for category, patterns in STACK_STALL_FRAMES.items():
        if any(pattern in frame for frame in symbols for pattern in patterns):
            return category
    return "other"


def read_stack_stalls(path: Path = STACK_STALL_SNAPSHOT) -> StackStallWire | None:
    try:
        with path.open(encoding="ascii") as stream:
            snapshot = stream.read(STALL_LIMITS.max_bytes + 1)
    except (OSError, UnicodeError):
        return None
    if len(snapshot) > STALL_LIMITS.max_bytes or not snapshot.endswith("\n"):
        return None
    header, _, body = snapshot.partition("\n")
    version, _, timestamp = header.partition("\t")
    if (
        version != "forge-stalls-v1"
        or re.fullmatch(r"[0-9]{1,12}", timestamp) is None
        or not is_fresh_timestamp(float(timestamp), time.time(), _STALL_FRESH_MAX_AGE_S)
    ):
        return None
    return aggregate_stack_stalls(body.splitlines())


def aggregate_stack_stalls(rows: list[str]) -> StackStallWire | None:
    counters: dict[str, Counter[str]] = {}
    names: dict[str, str] = {}
    totals: Counter[str] = Counter()
    classified: dict[tuple[str, ...], str] = {}
    if len(rows) > STALL_LIMITS.max_rows:
        return None
    symbolized = False
    for row in rows:
        fields = row.split("\t", STALL_PROBE.max_stack_fields)
        if (
            STACK_STALL_ROW.fullmatch("\t".join(fields[:3])) is None
            or len(fields) > STALL_PROBE.max_stack_fields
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
    cgroups: list[CgroupStackStallsWire] = [
        {"id": key, "name": names[key], "categories": dict(counters[key])}
        for key in ordered[: STALL_LIMITS.max_cgroups]
    ]
    return {
        "source": "ebpf",
        "categories": dict(totals),
        "cgroups": cgroups,
    }


def stall_diagnostics(
    proc: Path,
    blocked: int | None,
    *,
    read_stack_stalls_fn: Callable[[], StackStallWire | None] | None = None,
) -> StallDiagnosticsWire:
    reader = read_stack_stalls if read_stack_stalls_fn is None else read_stack_stalls_fn
    stack_stalls = reader()
    if stack_stalls is not None:
        return {"stack_stalls": stack_stalls}
    stalls = read_io_stalls(proc, blocked)
    return {"io_stalls": stalls} if stalls is not None else {}
