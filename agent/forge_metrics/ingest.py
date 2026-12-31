"""HTTP/Protobuf ingest transport, 422 field filtering, cold gating, and payload models."""

from __future__ import annotations

import hashlib
import http.client
import json
import struct
import time
import urllib.parse
from dataclasses import dataclass
from enum import Enum
from http import HTTPStatus
from typing import (
    TYPE_CHECKING,
    Final,
    NamedTuple,
    NewType,
    NotRequired,
    Protocol,
    TypedDict,
    cast,
    final,
    runtime_checkable,
)

from forge_metrics.types import parse_enum
from remote_gates_snapshot import log

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator, Sequence
    from pathlib import Path


def read_host_id(path: Path) -> str | None:
    """This host's own identity: the host's /etc/hostname, mounted read-only."""
    try:
        name = path.read_text(encoding="ascii").strip()
    except (OSError, UnicodeDecodeError):
        return None
    return name or None


def describe_failure(code: int) -> str:
    """A fixed log line per ingest failure: status only, never bodies or tokens."""
    if code == HTTPStatus.UNAUTHORIZED:
        return "ingest rejected the token (401); check the token file"
    if code == HTTPStatus.FORBIDDEN:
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
EXTRA_FORBIDDEN_MAX_COOLDOWN_S = 3600.0


@dataclass(frozen=True, slots=True)
class IngestErrors:
    max_422_retries: int = 2
    max_body_bytes: int = 65536


INGEST_ERRORS = IngestErrors()


class _ValidationErrorType(Enum):
    MISSING = "missing"
    EXTRA_FORBIDDEN = "extra_forbidden"


class _SpecialOptionalField(Enum):
    DIAGNOSTICS = "diagnostics"


class _IngestFormat(Enum):
    JSON = "json"
    PROTOBUF = "protobuf"


class _PbLabel(Enum):
    NONE = ""
    OPTIONAL = "?"
    REPEATED = "*"


class _PbScalarKind(Enum):
    STRING = "string"
    BOOL = "bool"
    FLOAT = "float"
    DOUBLE = "double"
    FIXED64 = "fixed64"
    BYTES = "bytes"


class _PbSpecialKind(Enum):
    DIAGNOSTICS = "Diagnostics"
    COLD_JSON_BLOCK = "ColdJsonBlock"


class _PbSpecialField(Enum):
    DISKS = "disks"
    SAMPLE = "sample"


class WireObject(Protocol):
    """Read-only string-keyed wire mapping satisfied by ``dict`` and ``TypedDict``."""

    def __iter__(self) -> Iterator[str]: ...
    def __len__(self) -> int: ...
    def get(self, key: str, /) -> object: ...


@runtime_checkable
class WireSerializable(Protocol):
    """Telemetry record that serializes to a wire mapping."""

    def to_wire(self) -> WireObject: ...


class IngestResponseWire(TypedDict):
    """Wire representation of ``IngestResponse``."""

    status: int
    body: str


class SamplePostResult(NamedTuple):
    """Status code and response body returned by ``post_sample``."""

    status: int
    body: bytes


@dataclass(frozen=True, slots=True)
class IngestResponse:
    """HTTP response returned by the ingest endpoint."""

    status: int
    body: bytes = b""
    build: str | None = None

    @property
    def ok(self) -> bool:
        return HTTPStatus.OK <= self.status < HTTPStatus.MULTIPLE_CHOICES

    def to_wire(self) -> IngestResponseWire:
        return {
            "status": self.status,
            "body": self.body.decode("utf-8", errors="replace"),
        }


@dataclass(frozen=True, slots=True)
class _StripResult[M: WireObject]:
    """Result of removing rejected optional paths from a sample payload."""

    payload: M
    matched: set[str]


def _is_valid_optional_path(path: str) -> bool:
    if path in OPTIONAL_INGEST_FIELDS:
        return True
    top, sep, sub = path.partition(".")
    return sep == "." and top in OPTIONAL_INGEST_FIELDS and bool(sub) and "." not in sub


def _rejected_path_from_error(entry: WireObject) -> str | None:  # pyrighter: edge
    err_type = entry.get("type")
    raw_loc = entry.get("loc")
    if not isinstance(err_type, str) or not isinstance(raw_loc, list) or not raw_loc:
        return None
    loc = cast("list[object]", raw_loc)
    parts = loc[1:] if len(loc) >= 2 and loc[0] == "body" else loc  # noqa: PLR2004
    top = parts[0]
    if not isinstance(top, str) or top not in OPTIONAL_INGEST_FIELDS:
        return None
    parsed_err = parse_enum(_ValidationErrorType, err_type)
    if len(parts) == 1:
        return None if parsed_err is _ValidationErrorType.MISSING else top
    if parsed_err is _ValidationErrorType.MISSING:
        return top
    sub = parts[1]
    if (
        isinstance(sub, str)
        and sub
        and (
            parse_enum(_SpecialOptionalField, top) is _SpecialOptionalField.DIAGNOSTICS
            or (
                parsed_err is _ValidationErrorType.EXTRA_FORBIDDEN and len(parts) == 2  # noqa: PLR2004
            )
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
            json.loads(body[: INGEST_ERRORS.max_body_bytes].decode("utf-8", errors="replace")),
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


def _strip_optional_paths[M: WireObject](  # pyrighter: edge
    payload: M, paths: set[str]
) -> _StripResult[M]:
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
    for key in payload:
        val = payload.get(key)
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
    return _StripResult(payload=cast("M", cast("object", out)), matched=matched)


def _normalize_build(build: str | None) -> str | None:
    if build is None:
        return None
    cleaned = build.strip()
    return cleaned or None


@final
class IngestFieldFilter:
    """Suppresses optional fields or subkeys rejected by an older ingest backend.

    When the server identifies itself via ``X-Forge-Build``, rejected fields stay
    suppressed for the lifetime of that build and clear immediately when a new
    build header arrives. When the header is absent or empty, re-probing backs
    off exponentially from ``cooldown_s`` up to ``max_cooldown_s``.
    """

    def __init__(
        self,
        cooldown_s: float = EXTRA_FORBIDDEN_COOLDOWN_S,
        max_cooldown_s: float = EXTRA_FORBIDDEN_MAX_COOLDOWN_S,
    ) -> None:
        self._cooldown_s = cooldown_s
        self._max_cooldown_s = max(cooldown_s, max_cooldown_s)
        self._suppressed: dict[str, float | None] = {}
        self._strikes: dict[str, int] = {}
        self._reprobing: set[str] = set()
        self._build: str | None = None
        self._last_cooldown_s = cooldown_s

    @property
    def build(self) -> str | None:
        return self._build

    @property
    def last_cooldown_s(self) -> float:
        return self._last_cooldown_s

    def observe_build(self, build: str | None) -> bool:
        """Record ``X-Forge-Build``; return True if active suppressions were cleared."""
        norm = _normalize_build(build)
        if norm is None:
            return False
        if self._build is None or norm != self._build:
            had_suppressed = bool(self._suppressed)
            self._build = norm
            if had_suppressed:
                self._suppressed.clear()
                self._strikes.clear()
                self._reprobing.clear()
            return had_suppressed
        return False

    def apply[M: WireObject](self, values: M, now_mono: float) -> M:
        expired = [
            name
            for name, retry_at in self._suppressed.items()
            if retry_at is not None and retry_at <= now_mono
        ]
        for name in expired:
            del self._suppressed[name]
            self._reprobing.add(name)
        if not self._suppressed:
            return values
        return _strip_optional_paths(values, set(self._suppressed)).payload

    def suppress(
        self,
        fields: set[str],
        now_mono: float,
        *,
        build: str | None = None,
    ) -> list[str]:
        norm_build = _normalize_build(build)
        if norm_build is not None:
            if self._build is not None and norm_build != self._build:
                self._suppressed.clear()
                self._strikes.clear()
                self._reprobing.clear()
            self._build = norm_build
        newly_added: list[str] = []
        max_delay = self._cooldown_s
        for field_name in sorted(f for f in fields if _is_valid_optional_path(f)):
            if field_name not in self._suppressed:
                newly_added.append(field_name)
            if norm_build is not None:
                self._suppressed[field_name] = None
                self._strikes.pop(field_name, None)
            else:
                strikes = self._strikes.get(field_name, 0)
                multiplier = 1 << min(strikes, 16)
                delay = min(self._max_cooldown_s, self._cooldown_s * multiplier)
                self._strikes[field_name] = strikes + 1
                self._suppressed[field_name] = now_mono + delay
                max_delay = max(max_delay, delay)
        self._last_cooldown_s = max_delay
        return newly_added

    def confirm_accepted(self) -> None:
        """Reset backoff streaks for optional fields that were re-probed and accepted."""
        for field_name in self._reprobing:
            if field_name not in self._suppressed:
                self._strikes.pop(field_name, None)
        self._reprobing.clear()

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

    def apply[M: WireObject](self, values: M, now_mono: float) -> M:
        """``values`` without the gated blocks the server already holds."""
        if self._synced_at is None or now_mono - self._synced_at >= self._resync_s:
            self._acked = {}
            self._synced_at = None
        self._pending = {}
        omitted: set[str] = set()
        for name in COLD_GATED_FIELDS:
            block = values.get(name)
            if block is None:
                continue
            digest = content_digest(canonical_json(block))
            self._pending[name] = digest
            if self._acked.get(name) == digest:
                omitted.add(name)
        out = {key: values.get(key) for key in values if key not in omitted}
        return cast("M", cast("object", out))

    def settle(self, status: int, now_mono: float, build: str | None = None) -> None:
        """Record how the server answered the sample that ``apply`` last returned."""
        restarted = build is not None and self._build not in {None, build}
        if build is not None:
            self._build = build
        if restarted or not HTTPStatus.OK <= status < HTTPStatus.MULTIPLE_CHOICES:
            self._acked = {}
            self._synced_at = None
            return
        self._acked = self._pending
        if self._synced_at is None:
            self._synced_at = now_mono


# The messages of schemas/telemetry.proto that an IngestEnvelope holds, as
# ``field=number:type``; ``?`` marks an `optional` field and ``*`` a `repeated` one.
# tests/test_agent_ingest.py compares this table with the generated bindings field for field.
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


class _WireType(Enum):
    VARINT = 0
    FIXED64 = 1
    BYTES = 2
    FIXED32 = 5

    def to_wire(self, field_number: int) -> bytes:
        """Encode the protobuf field key, with the wire type in the low three bits."""
        return _pb_varint(field_number << 3 | self.value)


PbFieldKind = NewType("PbFieldKind", str)
PbFieldLabel = NewType("PbFieldLabel", str)


@dataclass(frozen=True, slots=True, init=False)
class PbField:
    """One field of a schema message."""

    name: str
    number: int
    kind: PbFieldKind  # a scalar type, an enum of _PB_ENUMS or a message of _PB_SCHEMA
    label: PbFieldLabel  # "" (no presence), "?" (optional) or "*" (repeated)

    def __init__(self, name: str, number: int, kind: str, label: str) -> None:
        object.__setattr__(self, "name", name)
        object.__setattr__(self, "number", number)
        object.__setattr__(self, "kind", PbFieldKind(kind))
        object.__setattr__(self, "label", PbFieldLabel(label))


@dataclass(frozen=True, slots=True)
class _PbEncodedScalar:
    """Encoded Protobuf wire type and payload bytes for one scalar value."""

    wire_type: _WireType
    data: bytes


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


def _pb_len(number: int, payload: bytes) -> bytes:
    return _WireType.BYTES.to_wire(number) + _pb_varint(len(payload)) + payload


def _pb_payload(kind: str, value: object) -> _PbEncodedScalar | None:
    """Wire type and bytes of a scalar; None for an enum literal the schema does not know."""
    numbers = PB_ENUM_NUMBERS.get(kind)
    if numbers is not None:
        # "apt-cache" of NetworkResourceSource is NETWORK_RESOURCE_SOURCE_APT_CACHE.
        number = numbers.get(str(value).upper().replace("-", "_"))
        return None if number is None else _PbEncodedScalar(_WireType.VARINT, _pb_varint(number))
    scalar_kind = parse_enum(_PbScalarKind, kind)
    if scalar_kind is _PbScalarKind.STRING:
        text = str(value).encode()
        return _PbEncodedScalar(_WireType.BYTES, _pb_varint(len(text)) + text)
    if scalar_kind is _PbScalarKind.BOOL:
        return _PbEncodedScalar(_WireType.VARINT, _pb_varint(1 if value else 0))
    number_value = cast("float | str", value)
    if scalar_kind is _PbScalarKind.FLOAT:
        clamped = max(-_PB_FLOAT32_MAX, min(_PB_FLOAT32_MAX, float(number_value)))
        return _PbEncodedScalar(_WireType.FIXED32, struct.pack("<f", clamped))
    if scalar_kind is _PbScalarKind.DOUBLE:
        return _PbEncodedScalar(_WireType.FIXED64, struct.pack("<d", float(number_value)))
    # The models allow a 20-digit cgroup id, which is more than a uint64 holds.
    return _PbEncodedScalar(
        _WireType.VARINT, _pb_varint(min(max(int(number_value), 0), _PB_UINT_LIMITS[kind]))
    )


def _pb_children(spec: PbField, value: object) -> bytes:
    if parse_enum(_PbSpecialKind, spec.kind) is _PbSpecialKind.DIAGNOSTICS:
        return _pb_len(spec.number, _pb_diagnostics(cast("WireObject", value)))
    if parse_enum(_PbLabel, spec.label) is _PbLabel.REPEATED:
        items = cast("list[WireObject]", value)
        return b"".join(_pb_len(spec.number, _pb_message(spec.kind, item)) for item in items)
    if isinstance(value, list):
        # A list message (RunnerLaneList, NetworkResourceList) keeps [] apart from None.
        inner = PB_MESSAGES[spec.kind][0]
        return _pb_len(spec.number, _pb_children(inner, cast("object", value)))
    return _pb_len(spec.number, _pb_message(spec.kind, cast("WireObject", value)))


def _pb_message(name: str, values: WireObject, prefix: str = "") -> bytes:
    """Encode the JSON of a model as the message that mirrors it spec for spec.

    A key that is absent or None leaves its spec unset.
    """
    out = bytearray()
    for spec in PB_MESSAGES[name]:
        value = values.get(prefix + _PB_MODEL_NAMES.get(spec.name, spec.name))
        if value is None:
            continue
        label = parse_enum(_PbLabel, spec.label)
        if spec.kind in PB_MESSAGES:
            out += _pb_children(spec, value)
        elif label is _PbLabel.REPEATED:
            parts = [_pb_payload(spec.kind, item) for item in cast("list[object]", value)]
            packed = b"".join(part.data for part in parts if part is not None)
            if packed:
                out += _pb_len(spec.number, packed)
        elif label is _PbLabel.OPTIONAL or value not in {0, ""}:
            encoded = _pb_payload(spec.kind, value)
            if encoded is not None:
                out += encoded.wire_type.to_wire(spec.number) + encoded.data
    return bytes(out)


def _pb_diagnostics(values: WireObject) -> bytes:  # pyrighter: edge
    out = bytearray()
    for spec in PB_MESSAGES["Diagnostics"]:
        prefix = _PB_DIAGNOSTIC_PREFIXES.get(spec.name)
        if prefix is not None:
            # A group stays absent until one of its fields is set.
            group = _pb_message(spec.kind, values, prefix)
            if group:
                out += _pb_len(spec.number, group)
        elif parse_enum(_PbSpecialField, spec.name) is _PbSpecialField.DISKS:
            devices = cast("dict[str, dict[str, object]]", values.get("devices") or {})
            for device, point in devices.items():
                out += _pb_len(spec.number, _pb_message(spec.kind, {**point, "device": device}))
        elif values.get(spec.name) is not None:
            out += _pb_children(spec, values.get(spec.name))
    return bytes(out)


def encode_ingest_envelope(values: WireObject) -> bytes:
    """A sample in the JSON shape of ``/api/ingest`` as ``forge.telemetry.v1.IngestEnvelope``.

    Standard library only: the agent container holds no Protobuf runtime.
    """
    out = bytearray()
    for spec in PB_MESSAGES["IngestEnvelope"]:
        if parse_enum(_PbSpecialField, spec.name) is _PbSpecialField.SAMPLE:
            out += _pb_len(spec.number, _pb_message(spec.kind, values))
            continue
        block = values.get(_PB_ENVELOPE_NAMES.get(spec.name, spec.name))
        if block is None:
            continue
        encoded = canonical_json(block)
        digest = _WireType.FIXED64.to_wire(1) + content_digest(encoded)
        scalar_kind = parse_enum(_PbScalarKind, spec.kind)
        special_kind = parse_enum(_PbSpecialKind, spec.kind)
        if scalar_kind is _PbScalarKind.FIXED64:
            out += _WireType.FIXED64.to_wire(spec.number) + content_digest(encoded)
        elif scalar_kind is _PbScalarKind.BYTES:
            out += _pb_len(spec.number, encoded)
        elif special_kind is _PbSpecialKind.COLD_JSON_BLOCK:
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
            body=response.read(INGEST_ERRORS.max_body_bytes),
            build=response.getheader(BUILD_HEADER),
        )
    finally:
        connection.close()


def post_sample(
    url: str, token: str, values: WireObject, host: str | None = None
) -> SamplePostResult:
    response = post_ingest(url, token, json.dumps(values).encode(), JSON_CONTENT_TYPE, host)
    return SamplePostResult(response.status, response.body)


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
        parsed_format = parse_enum(_IngestFormat, ingest_format)
        self._v2_url = ingest_v2_url(url) if parsed_format is _IngestFormat.PROTOBUF else None
        # The server's X-Forge-Build of the last answer: it changes when a new build starts.
        self.build: str | None = None

    @property
    def protobuf(self) -> bool:
        return self._v2_url is not None

    def _post_protobuf(self, payload: WireObject) -> IngestResponse | None:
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

    def __call__(self, payload: WireObject) -> IngestResponse:
        response = self._post_protobuf(payload)
        if response is None:
            body = json.dumps(payload).encode()
            response = self._transport(self._url, self._token, body, JSON_CONTENT_TYPE, self._host)
        self.build = response.build
        return response


def post(url: str, token: str, values: WireObject, host: str | None = None) -> int:
    return post_sample(url, token, values, host).status


def _coerce_ingest_response(result: IngestResponse | tuple[int | bytes, ...]) -> IngestResponse:
    if isinstance(result, IngestResponse):
        return result
    if (
        len(result) == 2  # noqa: PLR2004
        and isinstance(result[0], int)
        and isinstance(result[1], bytes)
    ):
        return IngestResponse(status=result[0], body=result[1])
    msg = f"invalid ingest response: {result!r}"
    raise TypeError(msg)


def send_sample[M: WireObject](
    sender: Callable[[M], IngestResponse | tuple[int | bytes, ...]],
    values: M,
    field_filter: IngestFieldFilter,
    now_mono: float,
) -> int:
    """Send a sample, stripping rejected optional fields and retrying up to 2 times on 422."""
    sender_build = sender.build if isinstance(sender, IngestSender) else None
    if field_filter.observe_build(sender_build):
        log(f"ingest build changed to {field_filter.build}; re-enabling optional fields")
    payload = field_filter.apply(values, now_mono)
    response = _coerce_ingest_response(sender(payload))
    retries = 0
    while (
        response.status == HTTPStatus.UNPROCESSABLE_ENTITY
        and retries < INGEST_ERRORS.max_422_retries
    ):
        rejected = parse_rejected_optional_fields(response.body)
        stripped = _strip_optional_paths(payload, rejected)
        if not stripped.matched:
            break
        norm_build = _normalize_build(response.build)
        added = field_filter.suppress(stripped.matched, now_mono, build=norm_build)
        if added:
            fields = ", ".join(added)
            if norm_build is not None:
                reason = f"suppressing until {BUILD_HEADER} changes from {norm_build}"
                log(f"ingest rejected optional fields ({fields}); {reason}")
            else:
                cooldown = int(field_filter.last_cooldown_s)
                log(f"ingest rejected optional fields ({fields}); suppressing for {cooldown}s")
        payload = stripped.payload
        retries += 1
        response = _coerce_ingest_response(sender(payload))
    if response.status == HTTPStatus.UNPROCESSABLE_ENTITY:
        remaining = sorted(parse_rejected_optional_fields(response.body))
        detail = (
            f"remaining rejected optional fields: {', '.join(remaining)}"
            if remaining
            else "no strippable optional fields"
        )
        log(f"warning: ingest still returned 422 after {retries} retry(s) ({detail})")
    else:
        if field_filter.observe_build(response.build):
            log(f"ingest build changed to {field_filter.build}; re-enabling optional fields")
        if response.ok:
            field_filter.confirm_accepted()
    return response.status


class HostIngestPayloadWire(TypedDict):
    """Wire representation of ``HostIngestPayload`` matching ``IngestSample``."""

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
    diagnostics: NotRequired[WireObject]
    gh_runner_slots: NotRequired[int]
    gh_runner_slots_updated_at: NotRequired[float]
    gh_jobs_running: NotRequired[int]
    gh_jobs_updated_at: NotRequired[float]
    attestation: NotRequired[WireObject]
    hardware: NotRequired[WireObject]
    gh_lanes: NotRequired[Sequence[WireObject]]
    admin_jobs: NotRequired[WireObject]
    fleet: NotRequired[WireObject]
    btrfs_layers: NotRequired[WireObject]
    disk_janitor: NotRequired[WireObject]
    deploy_mode: NotRequired[WireObject]
    deploy_status: NotRequired[WireObject]
    dispatcher_telemetry: NotRequired[WireObject]
    ram_layer: NotRequired[WireObject]
    janitor: NotRequired[WireObject]
    power: NotRequired[WireObject]
    mem_guard: NotRequired[WireObject]


def _serialize_optional_block(
    block: WireSerializable | WireObject | None,
) -> WireObject | None:
    if block is None:
        return None
    if isinstance(block, WireSerializable):
        return block.to_wire()
    return block


def _serialize_optional_lanes(
    lanes: Sequence[WireSerializable | WireObject] | None,
) -> list[WireObject] | None:
    if lanes is None:
        return None
    return [lane.to_wire() if isinstance(lane, WireSerializable) else lane for lane in lanes]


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
    diagnostics: WireObject | None = None
    gh_runner_slots: int | None = None
    gh_runner_slots_updated_at: float | None = None
    gh_jobs_running: int | None = None
    gh_jobs_updated_at: float | None = None
    attestation: WireObject | None = None
    hardware: WireSerializable | WireObject | None = None
    gh_lanes: Sequence[WireSerializable | WireObject] | None = None
    admin_jobs: WireSerializable | WireObject | None = None
    fleet: WireSerializable | WireObject | None = None
    btrfs_layers: WireSerializable | WireObject | None = None
    disk_janitor: WireSerializable | WireObject | None = None
    deploy_mode: WireSerializable | WireObject | None = None
    deploy_status: WireObject | None = None
    dispatcher_telemetry: WireObject | None = None
    ram_layer: WireObject | None = None
    janitor: WireObject | None = None
    power: WireSerializable | WireObject | None = None
    mem_guard: WireObject | None = None

    def _attach_core_optional(self, out: HostIngestPayloadWire) -> None:
        if self.diagnostics is not None:
            out["diagnostics"] = self.diagnostics
        if self.gh_runner_slots is not None:
            out["gh_runner_slots"] = self.gh_runner_slots
        if self.gh_runner_slots_updated_at is not None:
            out["gh_runner_slots_updated_at"] = self.gh_runner_slots_updated_at
        if self.gh_jobs_running is not None:
            out["gh_jobs_running"] = self.gh_jobs_running
        if self.gh_jobs_updated_at is not None:
            out["gh_jobs_updated_at"] = self.gh_jobs_updated_at
        if self.attestation is not None:
            out["attestation"] = self.attestation
        hardware = _serialize_optional_block(self.hardware)
        if hardware is not None:
            out["hardware"] = hardware
        gh_lanes = _serialize_optional_lanes(self.gh_lanes)
        if gh_lanes is not None:
            out["gh_lanes"] = gh_lanes
        admin_jobs = _serialize_optional_block(self.admin_jobs)
        if admin_jobs is not None:
            out["admin_jobs"] = admin_jobs

    def _attach_storage_optional(self, out: HostIngestPayloadWire) -> None:
        btrfs_layers = _serialize_optional_block(self.btrfs_layers)
        if btrfs_layers is not None:
            out["btrfs_layers"] = btrfs_layers
        disk_janitor = _serialize_optional_block(self.disk_janitor)
        if disk_janitor is not None:
            out["disk_janitor"] = disk_janitor
        if self.ram_layer is not None:
            out["ram_layer"] = self.ram_layer
        if self.janitor is not None:
            out["janitor"] = self.janitor
        if self.mem_guard is not None:
            out["mem_guard"] = self.mem_guard

    def _attach_fleet_optional(self, out: HostIngestPayloadWire) -> None:
        fleet = _serialize_optional_block(self.fleet)
        if fleet is not None:
            out["fleet"] = fleet
        deploy_mode = _serialize_optional_block(self.deploy_mode)
        if deploy_mode is not None:
            out["deploy_mode"] = deploy_mode
        if self.deploy_status is not None:
            out["deploy_status"] = self.deploy_status
        if self.dispatcher_telemetry is not None:
            out["dispatcher_telemetry"] = self.dispatcher_telemetry
        power = _serialize_optional_block(self.power)
        if power is not None:
            out["power"] = power

    def to_wire(self) -> HostIngestPayloadWire:
        out: HostIngestPayloadWire = {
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
        self._attach_core_optional(out)
        self._attach_storage_optional(out)
        self._attach_fleet_optional(out)
        return out


def build_sender(url: str, token: str, host: str | None, ingest_format: str) -> IngestSender | None:
    """The sender for ``FORGE_INGEST_FORMAT``; None when that names no known format."""
    chosen = ingest_format.strip().lower()
    parsed = parse_enum(_IngestFormat, chosen)
    if parsed is None:
        log(f"FORGE_INGEST_FORMAT must be one of: {', '.join(INGEST_FORMATS)}")
        return None
    sender = IngestSender(url, token, host, ingest_format=chosen)
    if parsed is _IngestFormat.PROTOBUF and not sender.protobuf:
        log(f"FORGE_INGEST_URL does not end in {INGEST_PATH}; posting JSON")
    return sender


def push_sample(
    sender: IngestSender,
    cold_gate: ColdTelemetryGate,
    field_filter: IngestFieldFilter,
    values: WireObject,
) -> int:
    """Post one tick's sample without the cold blocks the server already holds.

    Returns the HTTP status, or 0 when the server could not be reached.
    """
    now_mono = time.monotonic()
    try:
        code = send_sample(sender, cold_gate.apply(values, now_mono), field_filter, now_mono)
    except (OSError, http.client.HTTPException) as exc:
        log(f"ingest connection error: {type(exc).__name__}")
        code = 0
    cold_gate.settle(code, time.monotonic(), sender.build)
    return code
