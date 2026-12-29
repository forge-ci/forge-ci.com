"""Shared enums, constants, and bounded stdlib parsing helpers for forge-metrics-agent."""

from __future__ import annotations

import math
import re
from datetime import UTC, datetime
from enum import Enum
from typing import TYPE_CHECKING

from remote_gates_snapshot import scrub_output_text

if TYPE_CHECKING:
    from pathlib import Path

SURROGATE = re.compile(r"[\ud800-\udfff]")

MAX_TELEMETRY_JSON_BYTES = 256 * 1024
TELEMETRY_FUTURE_SKEW_S = 60.0
MAX_STORAGE_BYTES = 1 << 50
MAX_STORAGE_GIB = float(MAX_STORAGE_BYTES) / (1024.0**3)
MAX_TELEMETRY_PATH_LEN = 128
MAX_TELEMETRY_TEXT_LEN = 200
MAX_POWER_WATTS = 10_000.0
MAX_FREQ_MHZ = 20_000.0
MAX_CAP_UTILIZATION_PCT = 500.0
MAX_POWER_SOCKETS = 16

SAFE_KEY_RE = re.compile(r"^[a-z0-9_]{1,64}$")
SAFE_TAG_RE = re.compile(r"^[a-z0-9_-]{1,32}$")
SAFE_DEPLOY_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
SAFE_CIRCUIT_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
SAFE_GOVERNOR_RE = re.compile(r"^[A-Za-z0-9_.-]{1,32}$")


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


class RequestKind(Enum):
    """Attestation request transport kind."""

    PAIRED = "paired"
    GATE = "gate"


def parse_enum[E: Enum](enum_cls: type[E], raw: object) -> E | None:
    """Parse a string enum value without leaking ``.value`` into core logic."""
    if not isinstance(raw, str):
        return None
    try:
        return enum_cls(raw)
    except ValueError:
        return None


def read_bounded_text(path: Path, max_bytes: int = MAX_TELEMETRY_JSON_BYTES) -> str | None:
    """Read up to ``max_bytes`` UTF-8 text from ``path``, failing open on errors or overflow."""
    try:
        with path.open("rb") as stream:
            raw = stream.read(max_bytes + 1)
    except OSError:
        return None
    if len(raw) > max_bytes:
        return None
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return None


def nonneg_int(value: object, ceiling: int = 86_400_000) -> int | None:
    if type(value) is int and 0 <= value <= ceiling:
        return value
    return None


def parse_timestamp(value: object) -> float | None:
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


def is_fresh_timestamp(observed: float, now: float, max_age_s: float) -> bool:
    age = now - observed
    return -TELEMETRY_FUTURE_SKEW_S <= age <= max_age_s


def safe_path_str(value: object) -> str | None:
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


def bounded_float(value: object, ceiling: float) -> float | None:
    if (
        type(value) in {int, float}
        and isinstance(value, int | float)
        and math.isfinite(value)
        and 0.0 <= float(value) <= ceiling
    ):
        return round(float(value), 2)
    return None


def bounded_float_range(value: object, lo: float, hi: float) -> float | None:
    if (
        type(value) in {int, float}
        and isinstance(value, int | float)
        and math.isfinite(value)
        and lo <= float(value) <= hi
    ):
        return round(float(value), 2)
    return None


def scrub_text_capped(value: object, limit: int) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = scrub_output_text(value).strip()
    if not cleaned:
        return None
    return cleaned if len(cleaned) <= limit else cleaned[: limit - 1] + "…"
