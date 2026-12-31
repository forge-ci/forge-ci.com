"""Admin-droplet systemd job snapshots and Dell host fleet drain/deploy observation."""

from __future__ import annotations

import json
import math
import re
import time
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import TYPE_CHECKING, Literal, NamedTuple, NewType, Protocol, TypedDict, cast

from forge_metrics.types import (
    MAX_TELEMETRY_JSON_BYTES,
    SURROGATE,
    TELEMETRY_FUTURE_SKEW_S,
    SystemdActiveState,
    nonneg_int,
    parse_enum,
    read_bounded_text,
)
from remote_gates_snapshot import systemctl

if TYPE_CHECKING:
    from collections.abc import Mapping

    from forge_metrics.ingest import HostIngestPayloadWire

MAX_RUNNER_SLOTS = 4096
MAX_SAFE_INT = (1 << 53) - 1
LANE_REPORT_SNAPSHOT = Path("/run/forge/lane-report.json")

ADMIN_SNAPSHOT = Path("/run/forge-metrics-admin/jobs.json")
ADMIN_UNIT_LIMIT = 64
ADMIN_SNAPSHOT_MAX_AGE_S = 20
ADMIN_UNIT_NAME_RE = re.compile(r"^[a-zA-Z0-9_.@:-]+\.(service|timer)$")


@dataclass(frozen=True, slots=True)
class AdminLimits:
    max_unit_name_len: int = 160
    max_field_len: int = 32
    max_exit_status: int = 255


ADMIN_LIMITS = AdminLimits()

ADMIN_PATTERNS: tuple[str, ...] = (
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
ADMIN_PROPERTIES: tuple[str, ...] = (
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

MAX_POLICY_MARKER_BYTES = 4096
MAX_POLICY_DETAIL = 160
DRAIN_PROGRESS_MAX_AGE_S = 120.0
BOOT_ID_PATH = Path("/proc/sys/kernel/random/boot_id")

AdminRunResult = NewType("AdminRunResult", str)
PolicyStateText = NewType("PolicyStateText", str)


class DrainProgressState(Enum):
    """Dispatcher ``drain_progress.state`` values reported in ``lane-report.json``."""

    NONE = "none"
    CORDONED = "cordoned"
    DRAINING = "draining"
    DRAINED = "drained"


DRAIN_PROGRESS_STATES: frozenset[DrainProgressState] = frozenset(DrainProgressState)


class QuickRunnerCounts(NamedTuple):
    """Deduplicated counts of online and busy quick-slice runner scopes."""

    online: int
    busy: int


class AdminRunWire(TypedDict):
    finished_at: int | float
    duration_s: int | float
    result: str
    exit_status: int | None


class AdminUnitWire(TypedDict):
    name: str
    active: str
    sub: str
    oneshot: bool
    last_run: AdminRunWire | None


class AdminObservedUnitWire[T](TypedDict):
    name: str
    active: str
    sub: str
    oneshot: bool
    last_run: AdminRunWire | T | None


class AdminJobsSnapshotWire(TypedDict):
    observed_at: int | float
    units: list[AdminUnitWire]
    quick_online: int
    quick_busy: int


class AdminObservedSnapshotWire(TypedDict):
    observed_at: float
    units: list[AdminObservedUnitWire[AdminRunWire | None]]
    quick_online: int
    quick_busy: int


class DrainIntentWire(TypedDict, total=False):
    owner: str
    reason: str
    rollout_id: str
    expires_at: int | float


class DeployMarkerWire(TypedDict, total=False):
    owner: str
    step: str
    ref: str


class FleetObservationWire(TypedDict, total=False):
    drain: DrainIntentWire
    deploy: DeployMarkerWire


class AdminJobsTarget(Protocol):
    """Mutable sample target accepting an attached ``admin_jobs`` payload."""

    def __setitem__(self, key: Literal["admin_jobs"], value: AdminJobsSnapshotWire, /) -> None: ...


class FleetObservationTarget(Protocol):
    """Mutable sample target accepting an attached ``fleet`` payload."""

    def __setitem__(self, key: Literal["fleet"], value: FleetObservationWire, /) -> None: ...


@dataclass(frozen=True, slots=True, init=False)
class AdminRun:
    """Most recent completed run metadata for an admin oneshot systemd unit."""

    finished_at: int | float
    duration_s: int | float
    result: AdminRunResult
    exit_status: int | None

    def __init__(
        self,
        finished_at: float,
        duration_s: float,
        result: AdminRunResult | str,
        exit_status: int | None = None,
    ) -> None:
        object.__setattr__(self, "finished_at", finished_at)
        object.__setattr__(self, "duration_s", duration_s)
        object.__setattr__(self, "result", AdminRunResult(result))
        object.__setattr__(self, "exit_status", exit_status)

    def to_wire(self) -> AdminRunWire:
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

    def to_wire(self) -> AdminUnitWire:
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

    def to_wire(self) -> AdminJobsSnapshotWire:
        return {
            "observed_at": self.observed_at,
            "units": [unit.to_wire() for unit in self.units],
            "quick_online": self.quick_online,
            "quick_busy": self.quick_busy,
        }


@dataclass(frozen=True, slots=True)
class AdminPreviousUnit:
    """Prior unit run metadata carried forward across ``snapshot_admin_jobs`` ticks."""

    name: str
    last_run: AdminRun | None = None


@dataclass(frozen=True, slots=True)
class AdminSnapshotPrevious:
    """Minimal previous snapshot state read back before refreshing ``jobs.json``."""

    units: tuple[AdminPreviousUnit, ...] = ()


def _read_proc_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""


def _nonneg_finite_number(value: object) -> int | float | None:
    if (
        type(value) in {int, float}
        and isinstance(value, int | float)
        and math.isfinite(value)
        and value >= 0
    ):
        return value
    return None


def _bounded_admin_str(value: object, max_len: int = ADMIN_LIMITS.max_field_len) -> str | None:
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
    exit_status = None if raw_exit is None else nonneg_int(raw_exit, ADMIN_LIMITS.max_exit_status)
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
        result=AdminRunResult(result),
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
        or len(name) > ADMIN_LIMITS.max_unit_name_len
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


def parse_admin_snapshot_previous(raw_text: str) -> AdminSnapshotPrevious:
    """Parse previous unit run metadata from an existing ``jobs.json`` file."""
    try:
        parsed: object = json.loads(raw_text)
    except (ValueError, RecursionError):
        return AdminSnapshotPrevious()
    if not isinstance(parsed, dict):
        return AdminSnapshotPrevious()
    payload = cast("dict[str, object]", parsed)
    old_units = payload.get("units")
    if not isinstance(old_units, list):
        return AdminSnapshotPrevious()
    entries: list[AdminPreviousUnit] = []
    for item in cast("list[object]", old_units):
        if not isinstance(item, dict):
            continue
        unit_fields = cast("dict[str, object]", item)
        name = unit_fields.get("name")
        if isinstance(name, str):
            entries.append(
                AdminPreviousUnit(name=name, last_run=_parse_admin_run(unit_fields.get("last_run")))
            )
    return AdminSnapshotPrevious(units=tuple(entries))


def read_admin_snapshot(path: Path) -> AdminSnapshotPrevious:
    try:
        raw_text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return AdminSnapshotPrevious()
    return parse_admin_snapshot_previous(raw_text)


def last_admin_run(fields: Mapping[str, str], boot_wall: float) -> AdminRunWire | None:
    active_state = parse_enum(SystemdActiveState, fields.get("ActiveState"))
    if fields.get("Type") != "oneshot" or active_state in {
        SystemdActiveState.ACTIVATING,
        SystemdActiveState.DEACTIVATING,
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
        result=AdminRunResult(fields.get("Result", "unknown")),
        exit_status=int(fields["ExecMainStatus"]) if fields.get("ExecMainCode") == "1" else None,
    ).to_wire()


def admin_units[T](
    properties: str,
    boot_wall: float,
    previous: Mapping[str, T],
) -> list[AdminObservedUnitWire[T]]:
    units: list[AdminObservedUnitWire[T]] = []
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


def quick_runner_counts(proc: Path) -> QuickRunnerCounts:
    online: set[str] = set()
    busy: set[str] = set()
    for pid in proc.iterdir():
        if not pid.name.isdecimal():
            continue
        comm = _read_proc_text(pid / "comm").strip()
        if comm not in {"Runner.Listener", "Runner.Worker"}:
            continue
        for line in _read_proc_text(pid / "cgroup").splitlines():
            if "/forge-quick.slice/" in line:
                scope = line.split("/forge-quick.slice/", 1)[1].split("/", 1)[0]
                (busy if comm == "Runner.Worker" else online).add(scope)
    return QuickRunnerCounts(len(online | busy), len(busy))


def snapshot_admin_jobs(path: Path) -> None:
    listing = systemctl("list-units", "--all", "--plain", "--no-legend", *ADMIN_PATTERNS)
    names = sorted({line.split()[0] for line in listing.splitlines() if line.strip()})
    properties = (
        systemctl("show", f"--property={','.join(ADMIN_PROPERTIES)}", *names[:ADMIN_UNIT_LIMIT])
        if names
        else ""
    )
    previous: dict[str, AdminRunWire | None] = {
        unit.name: unit.last_run.to_wire() if unit.last_run is not None else None
        for unit in read_admin_snapshot(path).units
    }
    now = time.time()
    units = admin_units(properties, now - time.monotonic(), previous)
    counts = quick_runner_counts(Path("/proc"))
    snapshot: AdminObservedSnapshotWire = {
        "observed_at": now,
        "units": units,
        "quick_online": counts.online,
        "quick_busy": counts.busy,
    }
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(snapshot), encoding="utf-8")
    temp.replace(path)


def parse_admin_jobs_snapshot(raw: Mapping[str, object], now: float) -> AdminJobsSnapshot | None:
    """Validate and bound a raw admin-jobs JSON snapshot against the ingest schema."""
    observed = _nonneg_finite_number(raw.get("observed_at"))
    quick_online = nonneg_int(raw.get("quick_online"), MAX_RUNNER_SLOTS)
    quick_busy = nonneg_int(raw.get("quick_busy"), MAX_RUNNER_SLOTS)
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


def parse_admin_jobs_snapshot_text(raw_text: str, now: float) -> AdminJobsSnapshot | None:
    """Decode and validate raw JSON text from ``/run/forge-metrics-admin/jobs.json``."""
    try:
        parsed: object = json.loads(raw_text)
    except (ValueError, RecursionError):
        return None
    if not isinstance(parsed, dict):
        return None
    return parse_admin_jobs_snapshot(cast("dict[str, object]", parsed), now)


def read_admin_jobs_snapshot(path: Path, now: float) -> AdminJobsSnapshot | None:
    """Read and validate ``/run/forge-metrics-admin/jobs.json``."""
    raw_text = read_bounded_text(path, MAX_TELEMETRY_JSON_BYTES)
    return parse_admin_jobs_snapshot_text(raw_text, now) if raw_text is not None else None


def attach_admin_jobs(
    values: AdminJobsTarget | HostIngestPayloadWire,
    host: str | None,
    path: Path,
    now: float,
) -> None:
    if host != "admin-droplet":
        return
    snapshot = read_admin_jobs_snapshot(path, now)
    if snapshot is not None:
        values["admin_jobs"] = snapshot.to_wire()


@dataclass(frozen=True, slots=True)
class DrainRequest:
    """One drain request entry extracted from a drain policy marker file."""

    owner: str | None = None
    rollout_id: str | None = None
    until: int | float | None = None
    from_root: bool = False


@dataclass(frozen=True, slots=True)
class PolicyMarker:
    """Parsed host-side drain or deploy marker file."""

    empty_or_malformed: bool = False
    owner: str | None = None
    reason: str | None = None
    rollout_id: str | None = None
    step: str | None = None
    ref: str | None = None
    state: PolicyStateText | None = None
    is_legacy_v1: bool = True
    expires_at: int | float | None = None
    requests: tuple[DrainRequest, ...] | None = None


@dataclass(frozen=True, slots=True)
class DrainProgress:
    """Validated ``drain_progress`` block from the dispatcher's lane report."""

    state: DrainProgressState
    boot_id: str
    in_flight: int
    owner: str | None = None
    rollout_id: str | None = None


@dataclass(frozen=True, slots=True)
class DrainIntent:
    """Observed drain marker from ``/run/gh-runner/drain``."""

    owner: str | None = None
    reason: str | None = None
    rollout_id: str | None = None
    expires_at: int | float | None = None

    def to_wire(self) -> DrainIntentWire:
        out: DrainIntentWire = {}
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

    def to_wire(self) -> DeployMarkerWire:
        out: DeployMarkerWire = {}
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

    def to_wire(self) -> FleetObservationWire:
        out: FleetObservationWire = {}
        if self.drain is not None:
            out["drain"] = self.drain.to_wire()
        if self.deploy is not None:
            out["deploy"] = self.deploy.to_wire()
        return out


def _bounded_policy_str(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    if 0 < len(stripped) <= MAX_POLICY_DETAIL and SURROGATE.search(value) is None:
        return stripped
    return None


def _deadline(value: object) -> int | float | None:
    if type(value) in {int, float} and isinstance(value, int | float) and math.isfinite(value):
        return value
    return None


def parse_policy_marker_bytes(raw: bytes) -> PolicyMarker:
    """Parse bounded policy marker bytes; malformed payloads still represent an active hold."""
    if len(raw) > MAX_POLICY_MARKER_BYTES:
        return PolicyMarker(empty_or_malformed=True)
    try:
        decoded: object = json.loads(raw)
    except (ValueError, RecursionError):
        return PolicyMarker(empty_or_malformed=True)
    if not isinstance(decoded, dict) or not decoded:
        return PolicyMarker(empty_or_malformed=True)
    payload = cast("dict[str, object]", decoded)
    raw_requests = payload.get("requests")
    parsed_requests: tuple[DrainRequest, ...] | None = None
    if isinstance(raw_requests, list):
        items: list[DrainRequest] = []
        for entry in cast("list[object]", raw_requests):
            if not isinstance(entry, dict):
                continue
            entry_fields = cast("dict[str, object]", entry)
            items.append(
                DrainRequest(
                    owner=_bounded_policy_str(entry_fields.get("owner")),
                    rollout_id=_bounded_policy_str(entry_fields.get("rollout_id")),
                    until=_deadline(entry_fields.get("until")),
                )
            )
        parsed_requests = tuple(items)
    raw_state = _bounded_policy_str(payload.get("state"))
    return PolicyMarker(
        empty_or_malformed=False,
        owner=_bounded_policy_str(payload.get("owner")),
        reason=_bounded_policy_str(payload.get("reason")),
        rollout_id=_bounded_policy_str(payload.get("rollout_id")),
        step=_bounded_policy_str(payload.get("step")),
        ref=_bounded_policy_str(payload.get("ref")),
        state=PolicyStateText(raw_state) if raw_state is not None else None,
        is_legacy_v1=payload.get("version", 1) == 1,
        expires_at=_deadline(payload.get("expires_at")),
        requests=parsed_requests,
    )


def policy_marker(path: Path) -> PolicyMarker | None:
    """Missing is inactive. A malformed marker still represents an active hold."""
    try:
        with path.open("rb") as stream:
            raw = stream.read(MAX_POLICY_MARKER_BYTES + 1)
    except FileNotFoundError:
        return None
    return parse_policy_marker_bytes(raw)


def marker_fields(marker: PolicyMarker, fields: tuple[str, ...]) -> dict[str, str]:
    """Extract named bounded string fields from a parsed ``PolicyMarker``."""
    values: dict[str, str | None] = {
        "owner": marker.owner,
        "reason": marker.reason,
        "rollout_id": marker.rollout_id,
        "step": marker.step,
        "ref": marker.ref,
        "state": marker.state,
    }
    return {name: value for name in fields if (value := values.get(name)) is not None}


def read_boot_id(path: Path = BOOT_ID_PATH) -> str | None:
    try:
        boot_id = path.read_text(encoding="ascii").strip()
    except (OSError, ValueError):
        return None
    return boot_id or None


def _progress_block(doc: object, now: float, boot_id: str) -> DrainProgress | None:
    return parse_drain_progress_doc(doc, now, boot_id)


def parse_drain_progress_doc(doc: object, now: float, boot_id: str) -> DrainProgress | None:
    """Validate a decoded lane-report JSON object's ``drain_progress`` block."""
    if not isinstance(doc, dict):
        return None
    report = cast("dict[str, object]", doc)
    updated_at = report.get("updated_at")
    if (
        type(updated_at) not in {int, float}
        or not isinstance(updated_at, int | float)
        or not math.isfinite(updated_at)
    ):
        return None
    if not -TELEMETRY_FUTURE_SKEW_S <= now - float(updated_at) <= DRAIN_PROGRESS_MAX_AGE_S:
        return None
    block = report.get("drain_progress")
    if not isinstance(block, dict):
        return None
    progress = cast("dict[str, object]", block)
    state = parse_enum(DrainProgressState, progress.get("state"))
    block_boot_id = progress.get("boot_id")
    in_flight = progress.get("in_flight")
    if state is None or block_boot_id != boot_id or type(in_flight) is not int or in_flight < 0:
        return None
    return DrainProgress(
        state=state,
        boot_id=boot_id,
        in_flight=in_flight,
        owner=_bounded_policy_str(progress.get("owner")),
        rollout_id=_bounded_policy_str(progress.get("rollout_id")),
    )


def parse_drain_progress_text(raw_text: str, now: float, boot_id: str) -> DrainProgress | None:
    """Decode and validate ``drain_progress`` from raw ``lane-report.json`` text."""
    try:
        doc: object = json.loads(raw_text)
    except (ValueError, RecursionError):
        return None
    return parse_drain_progress_doc(doc, now, boot_id)


def read_drain_progress(path: Path, now: float, boot_id: str | None) -> DrainProgress | None:
    """The dispatcher's ``drain_progress`` block (gh-runner#1031) from its lane report.

    ``None`` means "no information", never "not draining": the report is missing,
    unreadable or older than ``DRAIN_PROGRESS_MAX_AGE_S``, the block is missing or
    malformed, or it was written on another boot than ``boot_id``.
    """
    if boot_id is None:
        return None
    raw_text = read_bounded_text(path, MAX_TELEMETRY_JSON_BYTES)
    return parse_drain_progress_text(raw_text, now, boot_id) if raw_text is not None else None


def _drain_requests(drain: PolicyMarker) -> list[DrainRequest]:
    """Each request of a drain file body with its deadline (``until``; legacy ``expires_at``)."""
    if drain.requests is not None:
        return list(drain.requests)
    return [
        DrainRequest(
            owner=drain.owner,
            rollout_id=drain.rollout_id,
            until=drain.expires_at if drain.is_legacy_v1 else None,
            from_root=True,
        )
    ]


def live_drain_intent(drain: PolicyMarker, now: float) -> DrainIntent | None:
    """The live request with the latest deadline in a drain file body, or ``None``.

    A request whose deadline has passed is absent, so a lapsed one is never reported
    as draining before gh-runner's expire timer rewrites the file. A body that is
    not readable JSON is an active hold (the safe reading), as in gh-runner.
    """
    if drain.empty_or_malformed:
        return DrainIntent()
    live = [
        request
        for request in _drain_requests(drain)
        if request.until is None or now < request.until
    ]
    if not live:
        return None
    request = max(live, key=lambda item: math.inf if item.until is None else item.until)
    deadline = request.until
    return DrainIntent(
        owner=request.owner,
        reason=drain.reason if request.from_root else None,
        rollout_id=request.rollout_id,
        expires_at=deadline if type(deadline) is int and 0 < deadline <= MAX_SAFE_INT else None,
    )


def observe_drain(
    drain: PolicyMarker | None, progress: DrainProgress | None, now: float
) -> DrainIntent | None:
    """Drain state: the dispatcher's fresh progress block, else the drain file per request expiry.

    The drain file's expiry vetoes a progress block that outlives its request (up to
    ``DRAIN_PROGRESS_MAX_AGE_S``), so a lapsed request is never reported as draining.
    """
    from_file = live_drain_intent(drain, now) if drain is not None else None
    if progress is None:
        return from_file
    if progress.state is DrainProgressState.NONE or from_file is None:
        return None
    return DrainIntent(
        owner=progress.owner if progress.owner is not None else from_file.owner,
        reason=from_file.reason,
        rollout_id=(
            progress.rollout_id if progress.rollout_id is not None else from_file.rollout_id
        ),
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
        deploy_marker = DeployMarker(
            owner=deploy.owner,
            step=deploy.step if deploy.step is not None else deploy.state,
            ref=deploy.ref,
        )
    return FleetObservation(drain=drain_intent, deploy=deploy_marker)


def fleet_observation(
    drain_dir: Path,
    deploy_dir: Path,
    *,
    now: float | None = None,
    lane_report: Path | None = None,
    boot_id: str | None = None,
) -> FleetObservationWire | None:
    observed = read_fleet_observation(
        drain_dir, deploy_dir, now=now, lane_report=lane_report, boot_id=boot_id
    )
    return observed.to_wire() if observed is not None else None


def attach_fleet_observation(
    values: FleetObservationTarget | HostIngestPayloadWire, host: str | None
) -> None:
    if host is not None and host.startswith("dell-"):
        observation = fleet_observation(
            Path("/run/gh-runner"),
            Path("/var/lib/gh-runner-deploy"),
            lane_report=LANE_REPORT_SNAPSHOT,
            boot_id=read_boot_id(),
        )
        if observation is not None:
            values["fleet"] = observation
