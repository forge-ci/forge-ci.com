"""Host storage, memory-guard, RAM-layer, and janitor telemetry readers (stdlib-only)."""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import NewType, NotRequired, TypedDict, cast

from forge_metrics.types import (
    MAX_STORAGE_BYTES,
    MAX_STORAGE_GIB,
    MAX_TELEMETRY_JSON_BYTES,
    MAX_TELEMETRY_TEXT_LEN,
    SAFE_KEY_RE,
    SAFE_TAG_RE,
    BtrfsLayerSource,
    DiskJanitorState,
    bounded_float,
    is_fresh_timestamp,
    nonneg_int,
    parse_enum,
    parse_timestamp,
    read_bounded_text,
    safe_path_str,
    scrub_text_capped,
)

# ---------------------------------------------------------------------------
# Shared local constants and helpers
# ---------------------------------------------------------------------------

_LANE_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")


@dataclass(frozen=True, slots=True)
class StorageBounds:
    max_safe_int: int = (1 << 53) - 1
    max_epoch_s: int = 2**40
    max_mem_guard_pids: int = 1_000_000
    max_ram_host_counter: int = 1_000_000


STORAGE_BOUNDS = StorageBounds()

_MAX_PCT = 100.0
_MAX_SSD_LIFE_PCT = 1000.0


@dataclass(frozen=True, slots=True)
class JobText:
    bypass_reason_max_len: int = 64
    key_max_len: int = 200
    text_max_len: int = 120


JOB_TEXT = JobText()


@dataclass(frozen=True, slots=True)
class JanitorText:
    key_max_len: int = 64
    str_max_len: int = 120


JANITOR_TEXT = JanitorText()


def _canonical_json(value: object) -> bytes:
    return json.dumps(value, separators=(",", ":"), sort_keys=True).encode()


def _bounded_text(raw: object, limit: int) -> str | None:
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    return text[:limit] if text else None


def _ram_float(raw: object, lo: float, hi: float) -> float | None:
    if isinstance(raw, bool) or not isinstance(raw, int | float):
        return None
    val = float(raw)
    if not math.isfinite(val) or not lo <= val <= hi:
        return None
    return val


# ---------------------------------------------------------------------------
# 1. Btrfs layer accounting
# ---------------------------------------------------------------------------

BTRFS_LAYERS_SNAPSHOT = Path("/run/forge/btrfs-layer-accounting.json")
BTRFS_LAYERS_MAX_AGE_S = 7200.0
MAX_BTRFS_LAYERS = 16


class BtrfsLayerFilesystemWire(TypedDict):
    path: str
    total_bytes: int
    used_bytes: int
    free_bytes: int


class BtrfsLayerUsageWire(TypedDict):
    source: str
    total_bytes: int | None
    exclusive_bytes: int | None
    shared_bytes: int | None


class BtrfsLayerSummaryWire(TypedDict):
    total_bytes: int | None
    exclusive_bytes: int | None
    shared_bytes: int | None
    free_bytes: int
    cache_budget_bytes: int | None
    over_budget: bool


class BtrfsLayersTelemetryWire(TypedDict):
    observed_at: float
    filesystem: BtrfsLayerFilesystemWire
    layers: dict[str, BtrfsLayerUsageWire]
    summary: BtrfsLayerSummaryWire


@dataclass(frozen=True, slots=True)
class BtrfsLayerFilesystem:
    """Whole-filesystem space summary for btrfs layer accounting."""

    path: str
    total_bytes: int
    used_bytes: int
    free_bytes: int

    def to_wire(self) -> BtrfsLayerFilesystemWire:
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

    def to_wire(self) -> BtrfsLayerUsageWire:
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

    def to_wire(self) -> BtrfsLayerSummaryWire:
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

    def to_wire(self) -> BtrfsLayersTelemetryWire:
        return {
            "observed_at": self.observed_at,
            "filesystem": self.filesystem.to_wire(),
            "layers": {key: layer.to_wire() for key, layer in self.layers.items()},
            "summary": self.summary.to_wire(),
        }


def _parse_btrfs_filesystem(raw: object) -> BtrfsLayerFilesystem | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[object, object]", raw)
    fs_path = safe_path_str(fields.get("path"))
    total = nonneg_int(fields.get("total_bytes"), MAX_STORAGE_BYTES)
    used = nonneg_int(fields.get("used_bytes"), MAX_STORAGE_BYTES)
    free = nonneg_int(fields.get("free_bytes"), MAX_STORAGE_BYTES)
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
    fields = cast("dict[object, object]", raw)
    source = parse_enum(BtrfsLayerSource, fields.get("source"))
    if source is None:
        return None
    total = nonneg_int(fields.get("total_bytes"), MAX_STORAGE_BYTES)
    exclusive = nonneg_int(fields.get("exclusive_bytes"), MAX_STORAGE_BYTES)
    shared = nonneg_int(fields.get("shared_bytes"), MAX_STORAGE_BYTES)
    if (
        (fields.get("total_bytes") is not None and total is None)
        or (fields.get("exclusive_bytes") is not None and exclusive is None)
        or (fields.get("shared_bytes") is not None and shared is None)
    ):
        return None
    return BtrfsLayerUsage(
        source=source,
        total_bytes=total,
        exclusive_bytes=exclusive,
        shared_bytes=shared,
    )


def _parse_btrfs_summary(raw: object, fallback_free: int) -> BtrfsLayerSummary | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[object, object]", raw)
    total = nonneg_int(fields.get("total_bytes"), MAX_STORAGE_BYTES)
    exclusive = nonneg_int(fields.get("exclusive_bytes"), MAX_STORAGE_BYTES)
    shared = nonneg_int(fields.get("shared_bytes"), MAX_STORAGE_BYTES)
    free = nonneg_int(fields.get("free_bytes"), MAX_STORAGE_BYTES)
    budget = nonneg_int(fields.get("cache_budget_bytes"), MAX_STORAGE_BYTES)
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
    for key, value in cast("dict[object, object]", raw).items():
        if len(layers) >= MAX_BTRFS_LAYERS:
            break
        if not isinstance(key, str) or not SAFE_KEY_RE.fullmatch(key):
            continue
        parsed_layer = _parse_btrfs_layer_entry(value)
        if parsed_layer is not None:
            layers[key] = parsed_layer
    return layers


def _parse_btrfs_layers_doc(loaded: object, now: float) -> BtrfsLayersTelemetry | None:
    if not isinstance(loaded, dict):
        return None
    snapshot = cast("dict[object, object]", loaded)
    schema = snapshot.get("schema")
    kind = snapshot.get("type")
    if (schema is not None and schema != 1) or (
        kind is not None and kind != "btrfs_layer_accounting"
    ):
        return None
    observed = parse_timestamp(snapshot.get("timestamp", snapshot.get("observed_at")))
    if observed is None or not is_fresh_timestamp(observed, now, BTRFS_LAYERS_MAX_AGE_S):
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


def parse_btrfs_layers(path: Path, now: float) -> BtrfsLayersTelemetry | None:
    """Read and parse ``/run/forge/btrfs-layer-accounting.json`` into a typed dataclass."""
    raw_text = read_bounded_text(path, MAX_TELEMETRY_JSON_BYTES)
    if raw_text is None:
        return None
    try:
        loaded = cast("object", json.loads(raw_text))
    except (ValueError, RecursionError):
        return None
    return _parse_btrfs_layers_doc(loaded, now)


def read_btrfs_layers(path: Path, now: float) -> BtrfsLayersTelemetryWire | None:
    """Read and bound ``/run/forge/btrfs-layer-accounting.json`` (gh-runner#496)."""
    parsed = parse_btrfs_layers(path, now)
    return parsed.to_wire() if parsed is not None else None


# ---------------------------------------------------------------------------
# 2. Disk janitor
# ---------------------------------------------------------------------------

DISK_JANITOR_SNAPSHOT = Path("/run/forge/disk-janitor.json")
DISK_JANITOR_MAX_AGE_S = 3600.0


@dataclass(frozen=True, slots=True)
class JanitorLimits:
    max_mounts: int = 16
    max_reclaim_keys: int = 16
    max_messages: int = 12
    max_count: int = 100_000


JANITOR_LIMITS = JanitorLimits()


class DiskJanitorMountWire(TypedDict):
    path: str
    tier: str
    fs_type: str
    present: bool
    state: str
    total_gib: NotRequired[float]
    used_gib: NotRequired[float]
    avail_gib: NotRequired[float]
    used_pct: NotRequired[float]
    target_pct: NotRequired[float]
    btrfs_unallocated_gib: NotRequired[float]
    btrfs_unallocated_pct: NotRequired[float]
    error: NotRequired[str]


class DiskJanitorGatesSquotaWire(TypedDict):
    path: str
    present: bool
    state: str
    source: NotRequired[str]
    used_gib: NotRequired[float]
    limit_gib: NotRequired[float]
    used_pct: NotRequired[float]
    budget_pct: NotRequired[float]


class DiskJanitorTelemetryWire(TypedDict):
    observed_at: float
    overall_state: str
    dry_run: bool
    mounts: list[DiskJanitorMountWire]
    gates_squota: NotRequired[DiskJanitorGatesSquotaWire]
    last_reclaim_bytes: dict[str, int]
    total_reclaimed_bytes: int
    actions_count: int
    skipped_locked: int
    warnings: list[str]
    errors: list[str]


MountTier = NewType("MountTier", str)


@dataclass(frozen=True, slots=True, init=False)
class DiskJanitorMount:
    """Per-mount watermark status reported by the host disk janitor."""

    path: str
    tier: MountTier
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

    def __init__(  # noqa: PLR0913, PLR0917
        self,
        path: str,
        tier: MountTier | str,
        fs_type: str,
        present: bool,  # noqa: FBT001
        state: DiskJanitorState,
        total_gib: float | None = None,
        used_gib: float | None = None,
        avail_gib: float | None = None,
        used_pct: float | None = None,
        target_pct: float | None = None,
        btrfs_unallocated_gib: float | None = None,
        btrfs_unallocated_pct: float | None = None,
        error: str | None = None,
    ) -> None:
        object.__setattr__(self, "path", path)
        object.__setattr__(self, "tier", MountTier(tier))
        object.__setattr__(self, "fs_type", fs_type)
        object.__setattr__(self, "present", present)
        object.__setattr__(self, "state", state)
        object.__setattr__(self, "total_gib", total_gib)
        object.__setattr__(self, "used_gib", used_gib)
        object.__setattr__(self, "avail_gib", avail_gib)
        object.__setattr__(self, "used_pct", used_pct)
        object.__setattr__(self, "target_pct", target_pct)
        object.__setattr__(self, "btrfs_unallocated_gib", btrfs_unallocated_gib)
        object.__setattr__(self, "btrfs_unallocated_pct", btrfs_unallocated_pct)
        object.__setattr__(self, "error", error)

    def to_wire(self) -> DiskJanitorMountWire:
        out: DiskJanitorMountWire = {
            "path": self.path,
            "tier": self.tier,
            "fs_type": self.fs_type,
            "present": self.present,
            "state": self.state.value,
        }
        if self.total_gib is not None:
            out["total_gib"] = self.total_gib
        if self.used_gib is not None:
            out["used_gib"] = self.used_gib
        if self.avail_gib is not None:
            out["avail_gib"] = self.avail_gib
        if self.used_pct is not None:
            out["used_pct"] = self.used_pct
        if self.target_pct is not None:
            out["target_pct"] = self.target_pct
        if self.btrfs_unallocated_gib is not None:
            out["btrfs_unallocated_gib"] = self.btrfs_unallocated_gib
        if self.btrfs_unallocated_pct is not None:
            out["btrfs_unallocated_pct"] = self.btrfs_unallocated_pct
        if self.error is not None:
            out["error"] = self.error
        return out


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

    def to_wire(self) -> DiskJanitorGatesSquotaWire:
        out: DiskJanitorGatesSquotaWire = {
            "path": self.path,
            "present": self.present,
            "state": self.state.value,
        }
        if self.source is not None:
            out["source"] = self.source
        if self.used_gib is not None:
            out["used_gib"] = self.used_gib
        if self.limit_gib is not None:
            out["limit_gib"] = self.limit_gib
        if self.used_pct is not None:
            out["used_pct"] = self.used_pct
        if self.budget_pct is not None:
            out["budget_pct"] = self.budget_pct
        return out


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

    def to_wire(self) -> DiskJanitorTelemetryWire:
        out: DiskJanitorTelemetryWire = {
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


def _parse_janitor_mount(raw: object) -> DiskJanitorMount | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[object, object]", raw)
    mount_path = safe_path_str(fields.get("path"))
    tier = fields.get("tier")
    fs_type = fields.get("fs_type")
    present = fields.get("present")
    state = parse_enum(DiskJanitorState, fields.get("state"))
    if (
        mount_path is None
        or not isinstance(tier, str)
        or not SAFE_TAG_RE.fullmatch(tier)
        or not isinstance(fs_type, str)
        or not SAFE_TAG_RE.fullmatch(fs_type)
        or not isinstance(present, bool)
        or state is None
    ):
        return None
    return DiskJanitorMount(
        path=mount_path,
        tier=tier,
        fs_type=fs_type,
        present=present,
        state=state,
        total_gib=bounded_float(fields.get("total_gib"), MAX_STORAGE_GIB),
        used_gib=bounded_float(fields.get("used_gib"), MAX_STORAGE_GIB),
        avail_gib=bounded_float(fields.get("avail_gib"), MAX_STORAGE_GIB),
        used_pct=bounded_float(fields.get("used_pct"), _MAX_PCT),
        target_pct=bounded_float(fields.get("target_pct"), _MAX_PCT),
        btrfs_unallocated_gib=bounded_float(fields.get("btrfs_unallocated_gib"), MAX_STORAGE_GIB),
        btrfs_unallocated_pct=bounded_float(fields.get("btrfs_unallocated_pct"), _MAX_PCT),
        error=scrub_text_capped(fields.get("error"), MAX_TELEMETRY_TEXT_LEN),
    )


def _parse_janitor_gates(raw: object) -> DiskJanitorGatesSquota | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("dict[object, object]", raw)
    gates_path = safe_path_str(fields.get("path"))
    present = fields.get("present")
    state = parse_enum(DiskJanitorState, fields.get("state"))
    if gates_path is None or not isinstance(present, bool) or state is None:
        return None
    source_raw = fields.get("source")
    source = (
        source_raw if isinstance(source_raw, str) and SAFE_TAG_RE.fullmatch(source_raw) else None
    )
    return DiskJanitorGatesSquota(
        path=gates_path,
        present=present,
        state=state,
        source=source,
        used_gib=bounded_float(fields.get("used_gib"), MAX_STORAGE_GIB),
        limit_gib=bounded_float(fields.get("limit_gib"), MAX_STORAGE_GIB),
        used_pct=bounded_float(fields.get("used_pct"), _MAX_PCT),
        budget_pct=bounded_float(fields.get("budget_pct"), _MAX_PCT),
    )


def _parse_scrubbed_messages(raw: object) -> tuple[str, ...]:
    if not isinstance(raw, list):
        return ()
    messages: list[str] = []
    for item in cast("list[object]", raw):
        if len(messages) >= JANITOR_LIMITS.max_messages:
            break
        clean = scrub_text_capped(item, MAX_TELEMETRY_TEXT_LEN)
        if clean is not None:
            messages.append(clean)
    return tuple(messages)


def _parse_janitor_mounts(raw: object) -> tuple[DiskJanitorMount, ...]:
    if not isinstance(raw, list):
        return ()
    mounts: list[DiskJanitorMount] = []
    for item in cast("list[object]", raw)[: JANITOR_LIMITS.max_mounts]:
        parsed = _parse_janitor_mount(item)
        if parsed is not None:
            mounts.append(parsed)
    return tuple(mounts)


def _parse_janitor_reclaim(raw: object) -> dict[str, int]:
    if not isinstance(raw, dict):
        return {}
    reclaim: dict[str, int] = {}
    for key, value in cast("dict[object, object]", raw).items():
        if len(reclaim) >= JANITOR_LIMITS.max_reclaim_keys:
            break
        reclaimed = nonneg_int(value, MAX_STORAGE_BYTES)
        if isinstance(key, str) and SAFE_KEY_RE.fullmatch(key) and reclaimed is not None:
            reclaim[key] = reclaimed
    return reclaim


def parse_disk_janitor(path: Path, now: float) -> DiskJanitorTelemetry | None:
    """Read and parse ``/run/forge/disk-janitor.json`` into a typed dataclass."""
    raw_text = read_bounded_text(path, MAX_TELEMETRY_JSON_BYTES)
    if raw_text is None:
        return None
    try:
        loaded = cast("object", json.loads(raw_text))
    except (ValueError, RecursionError):
        return None
    if not isinstance(loaded, dict):
        return None
    snapshot = cast("dict[object, object]", loaded)
    schema = snapshot.get("schema")
    if schema is not None and schema != 1:
        return None
    observed = parse_timestamp(snapshot.get("timestamp", snapshot.get("observed_at")))
    overall_state = parse_enum(DiskJanitorState, snapshot.get("overall_state"))
    if (
        observed is None
        or not is_fresh_timestamp(observed, now, DISK_JANITOR_MAX_AGE_S)
        or overall_state is None
    ):
        return None
    reclaim = _parse_janitor_reclaim(snapshot.get("last_reclaim_bytes"))
    raw_actions = snapshot.get("actions")
    actions_count = (
        min(len(cast("list[object]", raw_actions)), JANITOR_LIMITS.max_count)
        if isinstance(raw_actions, list)
        else nonneg_int(snapshot.get("actions_count"), JANITOR_LIMITS.max_count) or 0
    )
    return DiskJanitorTelemetry(
        observed_at=round(observed, 3),
        overall_state=overall_state,
        dry_run=snapshot.get("dry_run") is True,
        mounts=_parse_janitor_mounts(snapshot.get("mounts")),
        gates_squota=_parse_janitor_gates(snapshot.get("gates_squota")),
        last_reclaim_bytes=reclaim,
        total_reclaimed_bytes=min(sum(reclaim.values()), MAX_STORAGE_BYTES),
        actions_count=actions_count,
        skipped_locked=nonneg_int(snapshot.get("skipped_locked"), JANITOR_LIMITS.max_count) or 0,
        warnings=_parse_scrubbed_messages(snapshot.get("warnings")),
        errors=_parse_scrubbed_messages(snapshot.get("errors")),
    )


def read_disk_janitor(path: Path, now: float) -> DiskJanitorTelemetryWire | None:
    """Read and bound ``/run/forge/disk-janitor.json`` (gh-runner#561)."""
    parsed = parse_disk_janitor(path, now)
    return parsed.to_wire() if parsed is not None else None


# ---------------------------------------------------------------------------
# 3. Memory guard
# ---------------------------------------------------------------------------

MEM_GUARD_SNAPSHOT = Path("/run/forge/mem-guard.json")
MEM_GUARD_MAX_AGE_S = 120.0
MAX_MEM_GUARD_JOBS = 64
MAX_MEM_GUARD_COUNTERS = 64
_MEM_GUARD_SCOPE_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,160}$")
_MEM_GUARD_COUNTER_KEY_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,96}$")


class MemGuardMode(Enum):
    """Operating mode reported by the host memory guard."""

    ENFORCE = "enforce"
    OBSERVE = "observe"


class MemGuardHostWire(TypedDict, total=False):
    mem_total_bytes: int
    mem_available_bytes: int
    shmem_bytes: int
    swap_total_bytes: int
    swap_free_bytes: int
    swap_used_bytes: int
    psi_some_avg10: float
    psi_full_avg10: float
    psi_full_avg60: float


class MemGuardJobWire(TypedDict):
    lane: str
    scope: str
    memory_bytes: int
    pids: int
    psi_full_avg60: float
    frozen: bool
    frozen_by_guard: bool
    freeze_count: int
    anon_bytes: NotRequired[int]
    shmem_bytes: NotRequired[int]
    reclaimable_file_bytes: NotRequired[int]
    slab_bytes: NotRequired[int]
    swap_bytes: NotRequired[int]


class MemGuardReportWire(TypedDict):
    observed_at: float
    mode: str
    host: MemGuardHostWire
    jobs: list[MemGuardJobWire]
    counters: dict[str, int]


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

    def to_wire(self) -> MemGuardHostWire:
        out: MemGuardHostWire = {}
        if self.mem_total_bytes is not None:
            out["mem_total_bytes"] = self.mem_total_bytes
        if self.mem_available_bytes is not None:
            out["mem_available_bytes"] = self.mem_available_bytes
        if self.shmem_bytes is not None:
            out["shmem_bytes"] = self.shmem_bytes
        if self.swap_total_bytes is not None:
            out["swap_total_bytes"] = self.swap_total_bytes
        if self.swap_free_bytes is not None:
            out["swap_free_bytes"] = self.swap_free_bytes
        if self.swap_used_bytes is not None:
            out["swap_used_bytes"] = self.swap_used_bytes
        if self.psi_some_avg10 is not None:
            out["psi_some_avg10"] = self.psi_some_avg10
        if self.psi_full_avg10 is not None:
            out["psi_full_avg10"] = self.psi_full_avg10
        if self.psi_full_avg60 is not None:
            out["psi_full_avg60"] = self.psi_full_avg60
        return out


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

    def to_wire(self) -> MemGuardJobWire:
        out: MemGuardJobWire = {
            "lane": self.lane,
            "scope": self.scope,
            "memory_bytes": self.memory_bytes,
            "pids": self.pids,
            "psi_full_avg60": self.psi_full_avg60,
            "frozen": self.frozen,
            "frozen_by_guard": self.frozen_by_guard,
            "freeze_count": self.freeze_count,
        }
        if self.anon_bytes is not None:
            out["anon_bytes"] = self.anon_bytes
        if self.shmem_bytes is not None:
            out["shmem_bytes"] = self.shmem_bytes
        if self.reclaimable_file_bytes is not None:
            out["reclaimable_file_bytes"] = self.reclaimable_file_bytes
        if self.slab_bytes is not None:
            out["slab_bytes"] = self.slab_bytes
        if self.swap_bytes is not None:
            out["swap_bytes"] = self.swap_bytes
        return out


@dataclass(frozen=True, slots=True)
class MemGuardReportRecord:
    observed_at: float
    mode: MemGuardMode
    host: MemGuardHostRecord
    jobs: tuple[MemGuardJobRecord, ...]
    counters: dict[str, int]

    def to_wire(self) -> MemGuardReportWire:
        return {
            "observed_at": self.observed_at,
            "mode": self.mode.value,
            "host": self.host.to_wire(),
            "jobs": [job.to_wire() for job in self.jobs],
            "counters": dict(self.counters),
        }


def _parse_mem_guard_host(raw: object) -> MemGuardHostRecord | None:
    if not isinstance(raw, dict):
        return None
    d = cast("dict[object, object]", raw)
    return MemGuardHostRecord(
        mem_total_bytes=nonneg_int(d.get("mem_total_bytes"), MAX_STORAGE_BYTES),
        mem_available_bytes=nonneg_int(d.get("mem_available_bytes"), MAX_STORAGE_BYTES),
        shmem_bytes=nonneg_int(d.get("shmem_bytes"), MAX_STORAGE_BYTES),
        swap_total_bytes=nonneg_int(d.get("swap_total_bytes"), MAX_STORAGE_BYTES),
        swap_free_bytes=nonneg_int(d.get("swap_free_bytes"), MAX_STORAGE_BYTES),
        swap_used_bytes=nonneg_int(d.get("swap_used_bytes"), MAX_STORAGE_BYTES),
        psi_some_avg10=bounded_float(d.get("psi_some_avg10"), _MAX_PCT),
        psi_full_avg10=bounded_float(d.get("psi_full_avg10"), _MAX_PCT),
        psi_full_avg60=bounded_float(d.get("psi_full_avg60"), _MAX_PCT),
    )


def _parse_mem_guard_jobs(raw: object) -> tuple[MemGuardJobRecord, ...]:
    if not isinstance(raw, list):
        return ()
    out: list[MemGuardJobRecord] = []
    for item in cast("list[object]", raw):
        if len(out) >= MAX_MEM_GUARD_JOBS or not isinstance(item, dict):
            continue
        d = cast("dict[object, object]", item)
        lane = d.get("lane")
        scope = d.get("scope")
        mem = nonneg_int(d.get("memory_bytes"), MAX_STORAGE_BYTES)
        if (
            not isinstance(lane, str)
            or not _LANE_NAME_RE.fullmatch(lane)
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
                pids=nonneg_int(d.get("pids"), STORAGE_BOUNDS.max_mem_guard_pids) or 0,
                psi_full_avg60=bounded_float(d.get("psi_full_avg60"), _MAX_PCT) or 0.0,
                frozen=d.get("frozen") is True,
                frozen_by_guard=d.get("frozen_by_guard") is True,
                freeze_count=nonneg_int(d.get("freeze_count"), JANITOR_LIMITS.max_count) or 0,
                anon_bytes=nonneg_int(d.get("anon_bytes"), MAX_STORAGE_BYTES),
                shmem_bytes=nonneg_int(d.get("shmem_bytes"), MAX_STORAGE_BYTES),
                reclaimable_file_bytes=nonneg_int(
                    d.get("reclaimable_file_bytes"), MAX_STORAGE_BYTES
                ),
                slab_bytes=nonneg_int(d.get("slab_bytes"), MAX_STORAGE_BYTES),
                swap_bytes=nonneg_int(d.get("swap_bytes"), MAX_STORAGE_BYTES),
            )
        )
    return tuple(out)


def _parse_mem_guard_counters(raw: object) -> dict[str, int]:
    if not isinstance(raw, dict):
        return {}
    counters: dict[str, int] = {}
    for key, value in cast("dict[object, object]", raw).items():
        if len(counters) >= MAX_MEM_GUARD_COUNTERS:
            break
        if isinstance(key, str) and _MEM_GUARD_COUNTER_KEY_RE.fullmatch(key):
            count = nonneg_int(value, JANITOR_LIMITS.max_count)
            if count is not None:
                counters[key] = count
    return counters


def _parse_mem_guard_doc(loaded: object, now: float) -> MemGuardReportRecord | None:
    if not isinstance(loaded, dict):
        return None
    snapshot = cast("dict[object, object]", loaded)
    version = snapshot.get("version")
    if version is not None and version != 1:
        return None
    mode = parse_enum(MemGuardMode, snapshot.get("mode"))
    observed = parse_timestamp(snapshot.get("time", snapshot.get("observed_at")))
    if (
        mode is None
        or observed is None
        or not is_fresh_timestamp(observed, now, MEM_GUARD_MAX_AGE_S)
    ):
        return None
    host = _parse_mem_guard_host(snapshot.get("host"))
    if host is None:
        return None
    return MemGuardReportRecord(
        observed_at=round(observed, 3),
        mode=mode,
        host=host,
        jobs=_parse_mem_guard_jobs(snapshot.get("jobs")),
        counters=_parse_mem_guard_counters(snapshot.get("counters")),
    )


def parse_mem_guard(path: Path, now: float) -> MemGuardReportRecord | None:
    """Read and parse ``/run/forge/mem-guard.json`` into a typed dataclass."""
    raw_text = read_bounded_text(path, MAX_TELEMETRY_JSON_BYTES)
    if raw_text is None:
        return None
    try:
        loaded = cast("object", json.loads(raw_text))
    except (ValueError, RecursionError):
        return None
    return _parse_mem_guard_doc(loaded, now)


def read_mem_guard(path: Path, now: float) -> MemGuardReportWire | None:
    """Read and bound ``/run/forge/mem-guard.json``."""
    parsed = parse_mem_guard(path, now)
    return parsed.to_wire() if parsed is not None else None


# ---------------------------------------------------------------------------
# 4. RAM write layer
# ---------------------------------------------------------------------------

RAM_LAYER_SNAPSHOT = Path("/run/forge/ram-layer.json")
RAM_LAYER_MAX_AGE_S = 60.0
# The ingest limit is 64 KiB for the whole sample.
RAM_LAYER_WIRE_BUDGET = 32 * 1024
_RAM_LAYER_MAX_JOBS = 128


class RamLayerState(Enum):
    """Per-part residency state reported by the host RAM write layer."""

    IN_RAM = "in_ram"
    NEAR_FULL = "near_full"
    SPILLING = "spilling"
    BYPASSED = "bypassed"


class RamLayerSpillTarget(Enum):
    """Spill destination reported by the host RAM write layer."""

    NONE = "none"
    SWAP = "swap"
    SSD = "ssd"
    HDD = "hdd"


class RamLayerPartWire(TypedDict, total=False):
    state: str
    bypass_reason: str
    granted_bytes: int
    used_bytes: int
    peak_bytes: int
    spilled_bytes: int
    spill_target: str


class RamLayerJobWire(TypedDict):
    key: str
    job_id: NotRequired[int]
    run_id: NotRequired[int]
    attempt: NotRequired[int]
    repo: NotRequired[str]
    job_name: NotRequired[str]
    runner: NotRequired[str]
    started_at: NotRequired[float]
    ended_at: NotRequired[float]
    total: NotRequired[RamLayerPartWire]
    build: NotRequired[RamLayerPartWire]
    home: NotRequired[RamLayerPartWire]
    repo_cache: NotRequired[RamLayerPartWire]
    ram_had_room: NotRequired[bool]
    first_spill_at: NotRequired[float]
    ssd_written_bytes: NotRequired[int]
    hdd_written_bytes: NotRequired[int]


class RamLayerHostWire(TypedDict, total=False):
    day_started_at: float
    bypassed_jobs_today: int
    bypassed_with_room_jobs_today: int
    builds_waiting_for_ram: int
    ssd_written_today_bytes: int
    ssd_life_used_pct: float


class RamLayerReportWire(TypedDict):
    version: int
    observed_at: float
    host: RamLayerHostWire
    jobs: list[RamLayerJobWire]
    omitted_jobs: int


def _ram_int(raw: object) -> int | None:
    return nonneg_int(raw, MAX_STORAGE_BYTES)


def _ram_epoch(raw: object) -> float | None:
    return _ram_float(raw, 1.0, float(STORAGE_BOUNDS.max_epoch_s - 1))


@dataclass(frozen=True, slots=True)
class RamLayerPartRecord:
    state: RamLayerState | None = None
    bypass_reason: str | None = None
    granted_bytes: int | None = None
    used_bytes: int | None = None
    peak_bytes: int | None = None
    spilled_bytes: int | None = None
    spill_target: RamLayerSpillTarget | None = None

    def to_wire(self) -> RamLayerPartWire:
        out: RamLayerPartWire = {}
        if self.state is not None:
            out["state"] = self.state.value
        if self.bypass_reason is not None:
            out["bypass_reason"] = self.bypass_reason
        if self.granted_bytes is not None:
            out["granted_bytes"] = self.granted_bytes
        if self.used_bytes is not None:
            out["used_bytes"] = self.used_bytes
        if self.peak_bytes is not None:
            out["peak_bytes"] = self.peak_bytes
        if self.spilled_bytes is not None:
            out["spilled_bytes"] = self.spilled_bytes
        if self.spill_target is not None:
            out["spill_target"] = self.spill_target.value
        return out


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

    def to_wire(self) -> RamLayerJobWire:  # noqa: C901, PLR0912
        out: RamLayerJobWire = {"key": self.key}
        if self.job_id is not None:
            out["job_id"] = self.job_id
        if self.run_id is not None:
            out["run_id"] = self.run_id
        if self.attempt is not None:
            out["attempt"] = self.attempt
        if self.repo is not None:
            out["repo"] = self.repo
        if self.job_name is not None:
            out["job_name"] = self.job_name
        if self.runner is not None:
            out["runner"] = self.runner
        if self.started_at is not None:
            out["started_at"] = self.started_at
        if self.ended_at is not None:
            out["ended_at"] = self.ended_at
        if self.total is not None:
            out["total"] = self.total.to_wire()
        if self.build is not None:
            out["build"] = self.build.to_wire()
        if self.home is not None:
            out["home"] = self.home.to_wire()
        if self.repo_cache is not None:
            out["repo_cache"] = self.repo_cache.to_wire()
        if self.ram_had_room is not None:
            out["ram_had_room"] = self.ram_had_room
        if self.first_spill_at is not None:
            out["first_spill_at"] = self.first_spill_at
        if self.ssd_written_bytes is not None:
            out["ssd_written_bytes"] = self.ssd_written_bytes
        if self.hdd_written_bytes is not None:
            out["hdd_written_bytes"] = self.hdd_written_bytes
        return out


@dataclass(frozen=True, slots=True)
class RamLayerHostRecord:
    day_started_at: float | None = None
    bypassed_jobs_today: int | None = None
    bypassed_with_room_jobs_today: int | None = None
    builds_waiting_for_ram: int | None = None
    ssd_written_today_bytes: int | None = None
    ssd_life_used_pct: float | None = None

    def to_wire(self) -> RamLayerHostWire:
        out: RamLayerHostWire = {}
        if self.day_started_at is not None:
            out["day_started_at"] = self.day_started_at
        if self.bypassed_jobs_today is not None:
            out["bypassed_jobs_today"] = self.bypassed_jobs_today
        if self.bypassed_with_room_jobs_today is not None:
            out["bypassed_with_room_jobs_today"] = self.bypassed_with_room_jobs_today
        if self.builds_waiting_for_ram is not None:
            out["builds_waiting_for_ram"] = self.builds_waiting_for_ram
        if self.ssd_written_today_bytes is not None:
            out["ssd_written_today_bytes"] = self.ssd_written_today_bytes
        if self.ssd_life_used_pct is not None:
            out["ssd_life_used_pct"] = self.ssd_life_used_pct
        return out


def _parse_ram_layer_part(raw: object) -> RamLayerPartRecord | None:
    if not isinstance(raw, dict):
        return None
    rec = cast("dict[object, object]", raw)
    return RamLayerPartRecord(
        state=parse_enum(RamLayerState, rec.get("state")),
        # Not a closed list here: a newer host may name a reason this agent lacks.
        bypass_reason=_bounded_text(rec.get("bypass_reason"), JOB_TEXT.bypass_reason_max_len),
        granted_bytes=_ram_int(rec.get("granted_bytes")),
        used_bytes=_ram_int(rec.get("used_bytes")),
        peak_bytes=_ram_int(rec.get("peak_bytes")),
        spilled_bytes=_ram_int(rec.get("spilled_bytes")),
        spill_target=parse_enum(RamLayerSpillTarget, rec.get("spill_target")),
    )


def _parse_ram_layer_job(raw: object) -> RamLayerJobRecord | None:
    if not isinstance(raw, dict):
        return None
    rec = cast("dict[object, object]", raw)
    key = _bounded_text(rec.get("key"), JOB_TEXT.key_max_len)
    if key is None:
        return None
    room = rec.get("ram_had_room")
    return RamLayerJobRecord(
        key=key,
        job_id=nonneg_int(rec.get("job_id"), STORAGE_BOUNDS.max_safe_int),
        run_id=nonneg_int(rec.get("run_id"), STORAGE_BOUNDS.max_safe_int),
        attempt=nonneg_int(rec.get("attempt"), STORAGE_BOUNDS.max_safe_int),
        repo=_bounded_text(rec.get("repo"), JOB_TEXT.text_max_len),
        job_name=_bounded_text(rec.get("job_name"), JOB_TEXT.text_max_len),
        runner=_bounded_text(rec.get("runner"), JOB_TEXT.text_max_len),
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
    rec = cast("dict[object, object]", raw) if isinstance(raw, dict) else {}
    return RamLayerHostRecord(
        day_started_at=_ram_epoch(rec.get("day_started_at")),
        bypassed_jobs_today=nonneg_int(
            rec.get("bypassed_jobs_today"), STORAGE_BOUNDS.max_ram_host_counter
        ),
        bypassed_with_room_jobs_today=nonneg_int(
            rec.get("bypassed_with_room_jobs_today"), STORAGE_BOUNDS.max_ram_host_counter
        ),
        builds_waiting_for_ram=nonneg_int(
            rec.get("builds_waiting_for_ram"), STORAGE_BOUNDS.max_ram_host_counter
        ),
        ssd_written_today_bytes=_ram_int(rec.get("ssd_written_today_bytes")),
        ssd_life_used_pct=_ram_float(rec.get("ssd_life_used_pct"), 0.0, _MAX_SSD_LIFE_PCT),
    )


def parse_ram_layer(path: Path, now: float) -> RamLayerReportWire | None:
    """Read, parse, and bound ``/run/forge/ram-layer.json`` into its wire payload."""
    raw_text = read_bounded_text(path, MAX_TELEMETRY_JSON_BYTES)
    if raw_text is None:
        return None
    try:
        loaded = cast("object", json.loads(raw_text))
    except (ValueError, RecursionError):
        return None
    if not isinstance(loaded, dict):
        return None
    doc = cast("dict[object, object]", loaded)
    if doc.get("version") != 1:
        return None
    observed = _ram_epoch(doc.get("observed_at"))
    raw_jobs = doc.get("jobs")
    if (
        observed is None
        or not is_fresh_timestamp(observed, now, RAM_LAYER_MAX_AGE_S)
        or not isinstance(raw_jobs, list)
    ):
        return None
    items = cast("list[object]", raw_jobs)
    jobs = [job for item in items if (job := _parse_ram_layer_job(item)) is not None]
    jobs.sort(key=lambda j: (j.ended_at is not None, -(j.ended_at or 0.0)))
    kept: list[RamLayerJobWire] = []
    size = 0
    for job in jobs[:_RAM_LAYER_MAX_JOBS]:
        wire_job = job.to_wire()
        size += len(_canonical_json(wire_job)) + 1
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


def read_ram_layer(path: Path, now: float) -> RamLayerReportWire | None:
    """Read and bound ``/run/forge/ram-layer.json``, the per-job record (forge-ci.com#247).

    Running jobs are kept first, then the newest finished ones, within the wire budget.
    """
    return parse_ram_layer(path, now)


# ---------------------------------------------------------------------------
# 5. Host janitor watch
# ---------------------------------------------------------------------------

JANITOR_SNAPSHOT = Path("/run/forge/janitor.json")


@dataclass(frozen=True, slots=True)
class JanitorWire:
    # Shares the 64 KiB ingest limit with every other block of the sample.
    budget_bytes: int = 8 * 1024
    exceptions_budget_bytes: int = 2 * 1024
    max_conditions: int = 200
    max_exceptions: int = 20
    max_fields: int = 32


JANITOR_WIRE = JanitorWire()

_JANITOR_RESERVED_KEYS: frozenset[str] = frozenset(
    {"version", "observed_at", "conditions", "exceptions", "omitted_conditions"}
)

type JanitorScalar = str | int | float | bool


class JanitorRowWire(TypedDict, total=False):
    kind: str
    id: str
    owner: str
    state: str
    since: float
    last_change_at: float
    created_at: float
    last_used_at: float
    size_bytes: int
    action: str
    result: str
    directive_id: str
    scope: str
    reason: str
    ends_at: float
    extensions: int


class JanitorWatchWire(TypedDict):
    version: int
    observed_at: float
    omitted_conditions: int
    last_pass_at: NotRequired[float]
    conditions: NotRequired[list[JanitorRowWire]]
    exceptions: NotRequired[list[JanitorRowWire]]


@dataclass(frozen=True, slots=True)
class _JanitorField:
    key: str
    value: JanitorScalar


@dataclass(frozen=True, slots=True)
class _JanitorRow:
    fields: tuple[_JanitorField, ...]

    @property
    def is_solved(self) -> bool:
        return any(item.key == "state" and item.value == "solved" for item in self.fields)

    def to_wire(self) -> JanitorRowWire:
        return cast(
            "JanitorRowWire",
            cast("object", {item.key: item.value for item in self.fields}),
        )


def _scalar_fields(
    raw: object,
    *,
    exclude: frozenset[str] | None = None,
) -> tuple[_JanitorField, ...]:
    """Short scalar values only; unknown keys pass too, so a newer daemon loses nothing."""
    if not isinstance(raw, dict):
        return ()
    excluded = exclude or frozenset()
    out: list[_JanitorField] = []
    for key, value in cast("dict[object, object]", raw).items():
        if not isinstance(key, str) or key in excluded:
            continue
        if isinstance(value, str):
            out.append(
                _JanitorField(key[: JANITOR_TEXT.key_max_len], value[: JANITOR_TEXT.str_max_len])
            )
        elif isinstance(value, int) or (isinstance(value, float) and math.isfinite(value)):
            out.append(_JanitorField(key[: JANITOR_TEXT.key_max_len], value))
        if len(out) >= JANITOR_WIRE.max_fields:
            break
    return tuple(out)


def _janitor_rows(raw: object) -> list[_JanitorRow] | None:
    if not isinstance(raw, list):
        return None
    return [
        _JanitorRow(_scalar_fields(cast("object", item)))
        for item in cast("list[object]", raw)
        if isinstance(item, dict)
    ]


def _bound_janitor_exceptions(raw: object) -> list[JanitorRowWire] | None:
    rows = _janitor_rows(raw)
    if rows is None:
        return None
    wire_rows = [row.to_wire() for row in rows[: JANITOR_WIRE.max_exceptions]]
    while wire_rows and len(_canonical_json(wire_rows)) > JANITOR_WIRE.exceptions_budget_bytes:
        wire_rows.pop()
    return wire_rows


def _parse_janitor_doc(loaded: object) -> JanitorWatchWire | None:
    if not isinstance(loaded, dict):
        return None
    doc = cast("dict[object, object]", loaded)
    if doc.get("version") != 1:
        return None
    observed = _ram_epoch(doc.get("observed_at"))
    if observed is None:
        return None
    extra_fields = _scalar_fields(doc, exclude=_JANITOR_RESERVED_KEYS)
    out = cast(
        "JanitorWatchWire",
        cast("object", {item.key: item.value for item in extra_fields}),
    )
    out["version"] = 1
    out["observed_at"] = observed
    exceptions = _bound_janitor_exceptions(doc.get("exceptions"))
    if exceptions is not None:
        out["exceptions"] = exceptions
    omitted = nonneg_int(doc.get("omitted_conditions"), STORAGE_BOUNDS.max_safe_int) or 0
    raw_conditions = doc.get("conditions")
    conditions = _janitor_rows(raw_conditions)
    if conditions is None:
        out["omitted_conditions"] = omitted
        return out
    conditions.sort(key=lambda row: row.is_solved)
    kept: list[JanitorRowWire] = []
    size = len(_canonical_json(out))
    for row in conditions[: JANITOR_WIRE.max_conditions]:
        wire_row = row.to_wire()
        size += len(_canonical_json(wire_row)) + 1
        if size > JANITOR_WIRE.budget_bytes:
            break
        kept.append(wire_row)
    total = len(cast("list[object]", raw_conditions))
    out["conditions"] = kept
    out["omitted_conditions"] = omitted + total - len(kept)
    return out


def parse_janitor(path: Path) -> JanitorWatchWire | None:
    """Read, parse, and bound ``/run/forge/janitor.json`` into its wire payload."""
    raw_text = read_bounded_text(path, MAX_TELEMETRY_JSON_BYTES)
    if raw_text is None:
        return None
    try:
        loaded = cast("object", json.loads(raw_text))
    except (ValueError, RecursionError):
        return None
    return _parse_janitor_doc(loaded)


def read_janitor(path: Path) -> JanitorWatchWire | None:
    """Read and bound ``/run/forge/janitor.json``, the host janitor's warnings and heartbeat.

    A stale file is forwarded as it is: the server judges silence from ``last_pass_at``.
    Open conditions are kept first within the wire budget.
    """
    return parse_janitor(path)
