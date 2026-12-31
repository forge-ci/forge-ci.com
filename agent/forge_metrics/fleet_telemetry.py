"""Fleet, deploy, dispatcher, and power telemetry parsers for forge-metrics-agent."""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, NewType, NotRequired, Protocol, TypedDict, cast

if TYPE_CHECKING:
    from forge_metrics.ingest import HostIngestPayloadWire

from forge_metrics.types import (
    MAX_CAP_UTILIZATION_PCT,
    MAX_FREQ_MHZ,
    MAX_POWER_SOCKETS,
    MAX_POWER_WATTS,
    MAX_TELEMETRY_JSON_BYTES,
    SAFE_CIRCUIT_RE,
    SAFE_DEPLOY_ID_RE,
    SAFE_GOVERNOR_RE,
    SAFE_KEY_RE,
    DeployModePhase,
    MaterializeState,
    PowerProfile,
    ProjectQuotaFsType,
    RedeployMode,
    StaticLaneStatusKind,
    bounded_float,
    bounded_float_range,
    is_fresh_timestamp,
    nonneg_int,
    parse_enum,
    parse_timestamp,
    read_bounded_text,
    scrub_text_capped,
)

DEPLOY_MODE_STATUS_SNAPSHOT = Path("/run/forge/deploy-mode-status.json")
DEPLOY_MODE_MAX_AGE_S = 1200.0


@dataclass(frozen=True, slots=True)
class DeployLimits:
    max_reason_len: int = 240
    max_cold_reset_components: int = 32
    max_clear_probes: int = 10_000
    max_attempts: int = 100


DEPLOY_LIMITS = DeployLimits()

SAFE_BRANCH = re.compile(r"^[A-Za-z0-9_./:+@-]{1,128}$")
_DEPLOY_ERROR_PHASES: frozenset[DeployModePhase] = frozenset(
    {DeployModePhase.FAILED, DeployModePhase.ROLLED_BACK}
)

LANE_REPORT_SNAPSHOT = Path("/run/forge/lane-report.json")
DEPLOY_STATUS_MAX_AGE_S = 300.0
DISPATCHER_TELEMETRY_MAX_AGE_S = 300.0
LANE_NAME = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
MAX_RUNNER_SLOTS = 4096
MAX_SAFE_INT = (1 << 53) - 1
_PROJECT_QUOTA_NAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,63}$")


@dataclass(frozen=True, slots=True)
class DispatcherLimits:
    max_items: int = 32
    max_epoch_s: int = 2**40
    max_bytes: int = 1 << 50


DISPATCHER_LIMITS = DispatcherLimits()

_DISPATCHER_MAX_ELAPSED_S = 30.0 * 86_400.0
_DISPATCHER_MAX_COUNT = 100_000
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

POWER_SNAPSHOT = Path("/run/forge/power.json")
POWER_SNAPSHOT_MAX_AGE_S = 30.0

HoldKind = NewType("HoldKind", str)


class _MutableWireMap(Protocol):
    def get(self, key: str, /) -> object: ...
    def __setitem__(self, key: str, value: object, /) -> None: ...


class _MutableDiagnosticsMap(Protocol):
    def update(self, other: dict[str, float], /) -> None: ...


class DeployModeWire(TypedDict):
    phase: str
    updated_at: float
    needs_reboot: bool
    held_external_drain: bool
    clear_probes: int
    switch_attempts: int
    rollback_attempts: int
    deploy_id: NotRequired[str]
    ref: NotRequired[str]
    redeploy_mode: NotRequired[str]
    cold_reset_components: NotRequired[list[str]]
    reason: NotRequired[str]
    last_error: NotRequired[str]
    started_at: NotRequired[float]
    completed_at: NotRequired[float]


class DispatcherHoldWire(TypedDict):
    lane: str
    kind: str
    reason: str
    started_at: float
    deadline: float


class MaterializeBaseWire(TypedDict):
    base: str
    state: str
    started_at: int
    elapsed_s: float
    timeout_s: int
    attempts: int
    last_error: str


class LiveDriftCountsWire(TypedDict):
    not_applied: int
    unmanaged: int
    pending_reboot: int


class LiveDriftWire(TypedDict):
    counts: LiveDriftCountsWire
    enforce: bool
    timestamp: NotRequired[int]
    elapsed_s: NotRequired[float]


class ProjectQuotaEntryWire(TypedDict):
    id: int
    used_bytes: int
    limit_bytes: NotRequired[int]


class ProjectQuotasWire(TypedDict):
    timestamp: float
    fs_type: str
    projects: dict[str, ProjectQuotaEntryWire]


class StaticLaneCountsWire(TypedDict, total=False):
    count: int
    online: int
    busy: int
    idle: int


class StaticLaneWire(TypedDict):
    lane: str
    status: str
    count: NotRequired[int]
    online: NotRequired[int]
    busy: NotRequired[int]
    idle: NotRequired[int]
    org: NotRequired[str]
    blocker: NotRequired[str]
    preferred_path: NotRequired[str]
    reason: NotRequired[str]
    install_url: NotRequired[str]
    discovered_installation_id: NotRequired[int]


class DispatcherTelemetryWire(TypedDict):
    observed_at: float
    gh_runner_revision: NotRequired[str]
    policy_hash: NotRequired[str]
    knob_hash: NotRequired[str]
    host_hold_reason: NotRequired[str]
    holds: NotRequired[list[DispatcherHoldWire]]
    lane_hold_reasons: NotRequired[dict[str, str]]
    materialize: NotRequired[list[MaterializeBaseWire]]
    live_drift: NotRequired[LiveDriftWire]
    project_quotas: NotRequired[ProjectQuotasWire]
    static_lanes: NotRequired[list[StaticLaneWire]]


class DeployStatusDrainWire(TypedDict):
    present: bool
    owner: NotRequired[str]
    rollout_id: NotRequired[str]
    expires_at: NotRequired[int]
    seconds_left: NotRequired[int]
    expired: NotRequired[bool]


class DeployStatusLockWire(TypedDict):
    state: str
    autonomous: bool
    started: NotRequired[int]
    rollout_id: NotRequired[str]


class _DeployStatusTimesWire(TypedDict, total=False):
    status_updated_at: int
    started_at: int
    completed_at: int
    deadline: int


class _DeployStatusDetailsWire(TypedDict, total=False):
    phase: str
    deploy_id: str
    intent_present: bool
    reason: str
    blocked_by: str
    target_system: str
    current_system: str
    converged: bool


class DeployStatusWire(_DeployStatusTimesWire, _DeployStatusDetailsWire):
    observed_at: int
    active_jobs: NotRequired[int]
    drain: NotRequired[DeployStatusDrainWire]
    lock: NotRequired[DeployStatusLockWire]


class HostPowerWire(TypedDict):
    observed_at: float
    profile: str
    socket_watts: list[float]
    policy_drift: bool
    cpu_power_w: NotRequired[float]
    cpu_cap_w: NotRequired[float]
    cpu_short_term_cap_w: NotRequired[float]
    cpu_baseline_tdp_w: NotRequired[float]
    chassis_power_w: NotRequired[float]
    chassis_cap_w: NotRequired[float]
    circuit_name: NotRequired[str]
    circuit_max_continuous_w: NotRequired[float]
    avg_freq_mhz: NotRequired[float]
    governor: NotRequired[str]
    boost_enabled: NotRequired[bool]
    c_states_enabled: NotRequired[bool]
    cap_utilization_pct: NotRequired[float]
    tdp_reduction_pct: NotRequired[float]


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

    def to_wire(self) -> DeployModeWire:
        out: DeployModeWire = {
            "phase": self.phase.value,
            "updated_at": self.updated_at,
            "needs_reboot": self.needs_reboot,
            "held_external_drain": self.held_external_drain,
            "clear_probes": self.clear_probes,
            "switch_attempts": self.switch_attempts,
            "rollback_attempts": self.rollback_attempts,
        }
        if self.deploy_id is not None:
            out["deploy_id"] = self.deploy_id
        if self.ref is not None:
            out["ref"] = self.ref
        if self.redeploy_mode is not None:
            out["redeploy_mode"] = self.redeploy_mode.value
        if self.cold_reset_components:
            out["cold_reset_components"] = list(self.cold_reset_components)
        if self.reason is not None:
            out["reason"] = self.reason
        if self.last_error is not None:
            out["last_error"] = self.last_error
        if self.started_at is not None:
            out["started_at"] = self.started_at
        if self.completed_at is not None:
            out["completed_at"] = self.completed_at
        return out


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

    def _apply_watts_wire(self, out: HostPowerWire) -> None:
        if self.cpu_power_w is not None:
            out["cpu_power_w"] = self.cpu_power_w
        if self.cpu_cap_w is not None:
            out["cpu_cap_w"] = self.cpu_cap_w
        if self.cpu_short_term_cap_w is not None:
            out["cpu_short_term_cap_w"] = self.cpu_short_term_cap_w
        if self.cpu_baseline_tdp_w is not None:
            out["cpu_baseline_tdp_w"] = self.cpu_baseline_tdp_w
        if self.chassis_power_w is not None:
            out["chassis_power_w"] = self.chassis_power_w
        if self.chassis_cap_w is not None:
            out["chassis_cap_w"] = self.chassis_cap_w
        if self.circuit_name is not None:
            out["circuit_name"] = self.circuit_name
        if self.circuit_max_continuous_w is not None:
            out["circuit_max_continuous_w"] = self.circuit_max_continuous_w

    def _apply_controls_wire(self, out: HostPowerWire) -> None:
        if self.avg_freq_mhz is not None:
            out["avg_freq_mhz"] = self.avg_freq_mhz
        if self.governor is not None:
            out["governor"] = self.governor
        if self.boost_enabled is not None:
            out["boost_enabled"] = self.boost_enabled
        if self.c_states_enabled is not None:
            out["c_states_enabled"] = self.c_states_enabled
        if self.cap_utilization_pct is not None:
            out["cap_utilization_pct"] = self.cap_utilization_pct
        if self.tdp_reduction_pct is not None:
            out["tdp_reduction_pct"] = self.tdp_reduction_pct

    def to_wire(self) -> HostPowerWire:
        out: HostPowerWire = {
            "observed_at": self.observed_at,
            "profile": self.profile.value,
            "socket_watts": list(self.socket_watts),
            "policy_drift": self.policy_drift,
        }
        self._apply_watts_wire(out)
        self._apply_controls_wire(out)
        return out


def _parse_cold_reset_components(raw: object) -> tuple[str, ...]:
    if not isinstance(raw, list):
        return ()
    return tuple(
        [
            item
            for item in cast("list[object]", raw)
            if isinstance(item, str) and SAFE_KEY_RE.fullmatch(item)
        ][: DEPLOY_LIMITS.max_cold_reset_components]
    )


def parse_deploy_mode(path: Path, now: float) -> DeployModeTelemetry | None:
    """Read and parse ``/run/forge/deploy-mode-status.json`` into a typed dataclass."""
    text = read_bounded_text(path)
    if text is None:
        return None
    try:
        raw_doc = cast("object", json.loads(text))
    except (ValueError, RecursionError):
        return None
    if not isinstance(raw_doc, dict):
        return None
    snapshot = cast("dict[str, object]", raw_doc)
    version = snapshot.get("version")
    if version is not None and version != 1:
        return None
    phase = parse_enum(DeployModePhase, snapshot.get("phase", snapshot.get("state")))
    updated_at = parse_timestamp(snapshot.get("updated_at"))
    if (
        phase is None
        or updated_at is None
        or not is_fresh_timestamp(updated_at, now, DEPLOY_MODE_MAX_AGE_S)
    ):
        return None
    raw_deploy_id = snapshot.get("deploy_id")
    deploy_id = (
        raw_deploy_id
        if isinstance(raw_deploy_id, str) and SAFE_DEPLOY_ID_RE.fullmatch(raw_deploy_id)
        else None
    )
    raw_ref = snapshot.get("ref", snapshot.get("target_ref"))
    ref = raw_ref if isinstance(raw_ref, str) and SAFE_BRANCH.fullmatch(raw_ref) else None
    redeploy_mode = parse_enum(RedeployMode, snapshot.get("redeploy_mode"))
    reason = scrub_text_capped(
        snapshot.get("reason", snapshot.get("drain_reason")), DEPLOY_LIMITS.max_reason_len
    )
    last_error = scrub_text_capped(snapshot.get("last_error"), DEPLOY_LIMITS.max_reason_len)
    if last_error is None and phase in _DEPLOY_ERROR_PHASES and reason is not None:
        last_error = reason
    started_ts = parse_timestamp(snapshot.get("started_at"))
    completed_ts = parse_timestamp(snapshot.get("completed_at"))
    return DeployModeTelemetry(
        phase=phase,
        updated_at=round(updated_at, 3),
        needs_reboot=snapshot.get("needs_reboot") is True,
        held_external_drain=snapshot.get("held_external_drain") is True,
        clear_probes=nonneg_int(snapshot.get("clear_probes"), DEPLOY_LIMITS.max_clear_probes) or 0,
        switch_attempts=nonneg_int(snapshot.get("switch_attempts"), DEPLOY_LIMITS.max_attempts)
        or 0,
        rollback_attempts=nonneg_int(snapshot.get("rollback_attempts"), DEPLOY_LIMITS.max_attempts)
        or 0,
        deploy_id=deploy_id,
        ref=ref,
        redeploy_mode=redeploy_mode,
        cold_reset_components=_parse_cold_reset_components(snapshot.get("cold_reset_components")),
        reason=reason,
        last_error=last_error,
        started_at=round(started_ts, 3) if started_ts is not None else None,
        completed_at=round(completed_ts, 3) if completed_ts is not None else None,
    )


def read_deploy_mode(path: Path, now: float) -> DeployModeWire | None:
    """Read and bound ``/run/forge/deploy-mode-status.json`` (gh-runner#475/#559)."""
    parsed = parse_deploy_mode(path, now)
    return parsed.to_wire() if parsed is not None else None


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
    kind: HoldKind
    reason: str
    started_at: float
    deadline: float

    def to_wire(self) -> DispatcherHoldWire:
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

    def to_wire(self) -> MaterializeBaseWire:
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

    def to_wire(self) -> LiveDriftCountsWire:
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

    def to_wire(self) -> LiveDriftWire:
        out: LiveDriftWire = {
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

    def to_wire(self) -> ProjectQuotaEntryWire:
        out: ProjectQuotaEntryWire = {"id": self.proj_id, "used_bytes": self.used_bytes}
        if self.limit_bytes is not None:
            out["limit_bytes"] = self.limit_bytes
        return out


@dataclass(frozen=True, slots=True)
class ProjectQuotasRecord:
    timestamp: float
    fs_type: ProjectQuotaFsType
    projects: dict[str, ProjectQuotaEntryRecord]

    def to_wire(self) -> ProjectQuotasWire:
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

    def optional_wire(self) -> StaticLaneCountsWire:
        out: StaticLaneCountsWire = {}
        if self.count is not None:
            out["count"] = self.count
        if self.online is not None:
            out["online"] = self.online
        if self.busy is not None:
            out["busy"] = self.busy
        if self.idle is not None:
            out["idle"] = self.idle
        return out


def _apply_static_lane_counts(out: StaticLaneWire, counts: StaticLaneCounts) -> None:
    if counts.count is not None:
        out["count"] = counts.count
    if counts.online is not None:
        out["online"] = counts.online
    if counts.busy is not None:
        out["busy"] = counts.busy
    if counts.idle is not None:
        out["idle"] = counts.idle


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

    def to_wire(self) -> StaticLaneWire:
        out: StaticLaneWire = {
            "lane": self.lane,
            "status": self.status.value,
        }
        _apply_static_lane_counts(out, self.counts)
        if self.org is not None:
            out["org"] = self.org
        if self.blocker is not None:
            out["blocker"] = self.blocker
        if self.preferred_path is not None:
            out["preferred_path"] = self.preferred_path
        if self.reason is not None:
            out["reason"] = self.reason
        if self.install_url is not None:
            out["install_url"] = self.install_url
        if self.discovered_installation_id is not None:
            out["discovered_installation_id"] = self.discovered_installation_id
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

    def _apply_scalars_wire(self, out: DispatcherTelemetryWire) -> None:
        if self.gh_runner_revision is not None:
            out["gh_runner_revision"] = self.gh_runner_revision
        if self.policy_hash is not None:
            out["policy_hash"] = self.policy_hash
        if self.knob_hash is not None:
            out["knob_hash"] = self.knob_hash
        if self.host_hold_reason is not None:
            out["host_hold_reason"] = self.host_hold_reason

    def to_wire(self) -> DispatcherTelemetryWire | None:
        out: DispatcherTelemetryWire = {"observed_at": self.observed_at}
        self._apply_scalars_wire(out)
        if self.holds:
            out["holds"] = [h.to_wire() for h in self.holds]
        if self.lane_hold_reasons:
            out["lane_hold_reasons"] = dict(self.lane_hold_reasons)
        if self.materialize:
            out["materialize"] = [m.to_wire() for m in self.materialize]
        if self.live_drift is not None:
            out["live_drift"] = self.live_drift.to_wire()
        if self.project_quotas is not None:
            out["project_quotas"] = self.project_quotas.to_wire()
        if self.static_lanes:
            out["static_lanes"] = [s.to_wire() for s in self.static_lanes]
        return out if len(out) > 1 else None


def _parse_dispatcher_holds(raw: object) -> tuple[DispatcherHoldRecord, ...]:
    if not isinstance(raw, list):
        return ()
    out: list[DispatcherHoldRecord] = []
    for item in cast("list[object]", raw):
        if len(out) >= DISPATCHER_LIMITS.max_items:
            break
        if not isinstance(item, dict):
            continue
        rec = cast("dict[str, object]", item)
        lane = _disp_text(rec.get("lane"), 64)
        kind = _disp_text(rec.get("kind"), 64)
        started_at = _disp_float(
            rec.get("started_at"), 0.0, float(DISPATCHER_LIMITS.max_epoch_s - 1)
        )
        deadline = _disp_float(rec.get("deadline"), 0.0, float(DISPATCHER_LIMITS.max_epoch_s - 1))
        if lane is None or kind is None or started_at is None or deadline is None:
            continue
        reason_raw = rec.get("reason")
        reason = reason_raw.strip()[:240] if isinstance(reason_raw, str) else ""
        out.append(
            DispatcherHoldRecord(
                lane=lane,
                kind=HoldKind(kind),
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
        if len(out) >= DISPATCHER_LIMITS.max_items:
            break
        lane = _disp_text(key, 64)
        reason = _disp_text(val, 240)
        if lane is not None and reason is not None:
            out[lane] = reason
    return out


def _parse_materialize_list(raw: object) -> tuple[MaterializeBaseRecord, ...]:
    if not isinstance(raw, list):
        return ()
    out: list[MaterializeBaseRecord] = []
    for item in cast("list[object]", raw):
        if len(out) >= DISPATCHER_LIMITS.max_items:
            break
        if not isinstance(item, dict):
            continue
        rec = cast("dict[str, object]", item)
        base = _disp_text(rec.get("base"), 128)
        state = parse_enum(MaterializeState, rec.get("state"))
        started_at = _disp_int(rec.get("started_at"), 0, DISPATCHER_LIMITS.max_epoch_s - 1)
        timeout_s = _disp_int(rec.get("timeout_s"), 1, 86_400)
        attempts = _disp_int(rec.get("attempts"), 1, _DISPATCHER_MAX_COUNT)
        if (
            base is None
            or state is None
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
                state=state,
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
        timestamp=_disp_int(rec.get("timestamp"), 0, DISPATCHER_LIMITS.max_epoch_s - 1),
        elapsed_s=round(elapsed_raw, 4) if elapsed_raw is not None else None,
    )


def _parse_project_quotas(raw: object) -> ProjectQuotasRecord | None:
    if not isinstance(raw, dict):
        return None
    rec = cast("dict[str, object]", raw)
    timestamp = _disp_float(rec.get("timestamp"), 0.0, float(DISPATCHER_LIMITS.max_epoch_s - 1))
    fs_type = parse_enum(ProjectQuotaFsType, rec.get("fs_type"))
    projects_raw = rec.get("projects")
    if timestamp is None or fs_type is None or not isinstance(projects_raw, dict):
        return None
    projects: dict[str, ProjectQuotaEntryRecord] = {}
    for name, item in cast("dict[object, object]", projects_raw).items():
        if len(projects) >= DISPATCHER_LIMITS.max_items:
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
        used_bytes = _disp_int(row.get("used_bytes", 0), 0, DISPATCHER_LIMITS.max_bytes)
        projects[name] = ProjectQuotaEntryRecord(
            proj_id=proj_id,
            used_bytes=used_bytes if used_bytes is not None else 0,
            limit_bytes=_disp_int(row.get("limit_bytes"), 0, DISPATCHER_LIMITS.max_bytes),
        )
    return ProjectQuotasRecord(
        timestamp=round(timestamp, 3),
        fs_type=fs_type,
        projects=projects,
    )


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
        if len(out) >= DISPATCHER_LIMITS.max_items:
            break
        if not isinstance(item, dict):
            continue
        parsed = _parse_static_lane_row(cast("dict[str, object]", item))
        if parsed is None or parsed.lane in seen:
            continue
        seen.add(parsed.lane)
        out.append(parsed)
    return tuple(out)


def parse_dispatcher_telemetry(path: Path, now: float) -> DispatcherTelemetryRecord | None:
    """Read and parse dispatcher telemetry from ``/run/forge/lane-report.json``."""
    text = read_bounded_text(path, MAX_TELEMETRY_JSON_BYTES)
    if text is None:
        return None
    try:
        raw_doc = cast("object", json.loads(text))
    except (ValueError, RecursionError):
        return None
    if not isinstance(raw_doc, dict):
        return None
    doc = cast("dict[str, object]", raw_doc)
    updated_at = _disp_float(doc.get("updated_at"), 1.0, float(DISPATCHER_LIMITS.max_epoch_s - 1))
    if updated_at is None:
        return None
    if not is_fresh_timestamp(updated_at, now, DISPATCHER_TELEMETRY_MAX_AGE_S):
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
    )


def read_dispatcher_telemetry(path: Path, now: float) -> DispatcherTelemetryWire | None:
    """Read and bound dispatcher telemetry from ``/run/forge/lane-report.json`` (gh-runner#752)."""
    parsed = parse_dispatcher_telemetry(path, now)
    return parsed.to_wire() if parsed is not None else None


def _parse_deploy_status_drain(raw: object) -> DeployStatusDrainWire | None:
    if not isinstance(raw, dict):
        return None
    rec = cast("dict[str, object]", raw)
    present = rec.get("present")
    if not isinstance(present, bool):
        return None
    out: DeployStatusDrainWire = {"present": present}
    owner = rec.get("owner")
    if isinstance(owner, str):
        out["owner"] = owner
    rollout_id = rec.get("rollout_id")
    if isinstance(rollout_id, str):
        out["rollout_id"] = rollout_id
    expires_at = rec.get("expires_at")
    if type(expires_at) is int:
        out["expires_at"] = expires_at
    seconds_left = rec.get("seconds_left")
    if type(seconds_left) is int:
        out["seconds_left"] = seconds_left
    expired = rec.get("expired")
    if isinstance(expired, bool):
        out["expired"] = expired
    return out


def _parse_deploy_status_lock(raw: object) -> DeployStatusLockWire | None:
    if not isinstance(raw, dict):
        return None
    rec = cast("dict[str, object]", raw)
    state = rec.get("state")
    autonomous = rec.get("autonomous")
    if not isinstance(state, str) or not isinstance(autonomous, bool):
        return None
    out: DeployStatusLockWire = {"state": state, "autonomous": autonomous}
    started = rec.get("started")
    if type(started) is int:
        out["started"] = started
    rollout_id = rec.get("rollout_id")
    if isinstance(rollout_id, str):
        out["rollout_id"] = rollout_id
    return out


def _parse_deploy_status_times(deploy: dict[str, object]) -> _DeployStatusTimesWire:
    out: _DeployStatusTimesWire = {}
    status_updated_at = deploy.get("status_updated_at")
    if type(status_updated_at) is int:
        out["status_updated_at"] = status_updated_at
    started_at = deploy.get("started_at")
    if type(started_at) is int:
        out["started_at"] = started_at
    completed_at = deploy.get("completed_at")
    if type(completed_at) is int:
        out["completed_at"] = completed_at
    deadline = deploy.get("deadline")
    if type(deadline) is int:
        out["deadline"] = deadline
    return out


def _parse_deploy_status_details(deploy: dict[str, object]) -> _DeployStatusDetailsWire:
    out: _DeployStatusDetailsWire = {}
    phase = deploy.get("phase")
    if isinstance(phase, str):
        out["phase"] = phase
    deploy_id = deploy.get("deploy_id")
    if isinstance(deploy_id, str):
        out["deploy_id"] = deploy_id
    intent_present = deploy.get("intent_present")
    if isinstance(intent_present, bool):
        out["intent_present"] = intent_present
    reason = deploy.get("reason")
    if isinstance(reason, str):
        out["reason"] = reason
    blocked_by = deploy.get("blocked_by")
    if isinstance(blocked_by, str):
        out["blocked_by"] = blocked_by
    target_system = deploy.get("target_system")
    if isinstance(target_system, str):
        out["target_system"] = target_system
    current_system = deploy.get("current_system")
    if isinstance(current_system, str):
        out["current_system"] = current_system
    converged = deploy.get("converged")
    if isinstance(converged, bool):
        out["converged"] = converged
    return out


def _apply_deploy_status_times(out: DeployStatusWire, times: _DeployStatusTimesWire) -> None:
    if "status_updated_at" in times:
        out["status_updated_at"] = times["status_updated_at"]
    if "started_at" in times:
        out["started_at"] = times["started_at"]
    if "completed_at" in times:
        out["completed_at"] = times["completed_at"]
    if "deadline" in times:
        out["deadline"] = times["deadline"]


def _apply_deploy_status_details(out: DeployStatusWire, details: _DeployStatusDetailsWire) -> None:
    if "phase" in details:
        out["phase"] = details["phase"]
    if "deploy_id" in details:
        out["deploy_id"] = details["deploy_id"]
    if "intent_present" in details:
        out["intent_present"] = details["intent_present"]
    if "reason" in details:
        out["reason"] = details["reason"]
    if "blocked_by" in details:
        out["blocked_by"] = details["blocked_by"]
    if "target_system" in details:
        out["target_system"] = details["target_system"]
    if "current_system" in details:
        out["current_system"] = details["current_system"]
    if "converged" in details:
        out["converged"] = details["converged"]


def parse_deploy_status(path: Path, now: float) -> DeployStatusWire | None:
    """Parse the dispatcher's ``deploy`` block from its host-local lane report (gh-runner#743)."""
    text = read_bounded_text(path, MAX_TELEMETRY_JSON_BYTES)
    if text is None:
        return None
    try:
        doc = cast("object", json.loads(text))
    except (ValueError, RecursionError):
        return None
    if not isinstance(doc, dict):
        return None
    block = cast("dict[str, object]", doc).get("deploy")
    if not isinstance(block, dict):
        return None
    deploy = cast("dict[str, object]", block)
    observed = deploy.get("observed_at")
    if type(observed) is not int or not is_fresh_timestamp(
        float(observed), now, DEPLOY_STATUS_MAX_AGE_S
    ):
        return None
    out: DeployStatusWire = {"observed_at": observed}
    active_jobs = deploy.get("active_jobs")
    if type(active_jobs) is int:
        out["active_jobs"] = active_jobs
    drain = _parse_deploy_status_drain(deploy.get("drain"))
    if drain is not None:
        out["drain"] = drain
    _apply_deploy_status_times(out, _parse_deploy_status_times(deploy))
    _apply_deploy_status_details(out, _parse_deploy_status_details(deploy))
    lock = _parse_deploy_status_lock(deploy.get("lock"))
    if lock is not None:
        out["lock"] = lock
    return out


def read_deploy_status(path: Path, now: float) -> DeployStatusWire | None:
    """The dispatcher's ``deploy`` block from its host-local lane report (gh-runner#743).

    The dispatcher already bounds every field; the server validates it again.
    A missing, stale or malformed block is left out.
    """
    return parse_deploy_status(path, now)


def _parse_socket_watts(raw: object) -> tuple[float, ...] | None:
    if not isinstance(raw, list):
        return None
    out: list[float] = []
    for item in cast("list[object]", raw)[:MAX_POWER_SOCKETS]:
        watts = bounded_float(item, MAX_POWER_WATTS)
        if watts is None:
            return None
        out.append(watts)
    return tuple(out)


def parse_power_status(path: Path, now: float) -> HostPowerTelemetry | None:
    """Read and validate ``/run/forge/power.json`` into a typed dataclass."""
    text = read_bounded_text(path)
    if text is None:
        return None
    try:
        raw_doc = cast("object", json.loads(text))
    except (ValueError, RecursionError):
        return None
    if not isinstance(raw_doc, dict):
        return None
    snapshot = cast("dict[str, object]", raw_doc)
    observed = parse_timestamp(snapshot.get("observed_at"))
    profile = parse_enum(PowerProfile, snapshot.get("profile"))
    policy_drift = snapshot.get("policy_drift")
    socket_watts = _parse_socket_watts(snapshot.get("socket_watts"))
    if (
        observed is None
        or not is_fresh_timestamp(observed, now, POWER_SNAPSHOT_MAX_AGE_S)
        or profile is None
        or not isinstance(policy_drift, bool)
        or socket_watts is None
    ):
        return None
    raw_circuit = snapshot.get("circuit_name")
    circuit_name = (
        raw_circuit
        if isinstance(raw_circuit, str) and SAFE_CIRCUIT_RE.fullmatch(raw_circuit)
        else None
    )
    raw_governor = snapshot.get("governor")
    governor = (
        raw_governor
        if isinstance(raw_governor, str) and SAFE_GOVERNOR_RE.fullmatch(raw_governor)
        else None
    )
    raw_boost = snapshot.get("boost_enabled")
    raw_c_states = snapshot.get("c_states_enabled")
    return HostPowerTelemetry(
        observed_at=round(observed, 3),
        profile=profile,
        policy_drift=policy_drift,
        socket_watts=socket_watts,
        cpu_power_w=bounded_float(snapshot.get("cpu_power_w"), MAX_POWER_WATTS),
        cpu_cap_w=bounded_float(snapshot.get("cpu_cap_w"), MAX_POWER_WATTS),
        cpu_short_term_cap_w=bounded_float(snapshot.get("cpu_short_term_cap_w"), MAX_POWER_WATTS),
        cpu_baseline_tdp_w=bounded_float(snapshot.get("cpu_baseline_tdp_w"), MAX_POWER_WATTS),
        chassis_power_w=bounded_float(snapshot.get("chassis_power_w"), MAX_POWER_WATTS),
        chassis_cap_w=bounded_float(snapshot.get("chassis_cap_w"), MAX_POWER_WATTS),
        circuit_name=circuit_name,
        circuit_max_continuous_w=bounded_float(
            snapshot.get("circuit_max_continuous_w"), MAX_POWER_WATTS
        ),
        avg_freq_mhz=bounded_float(snapshot.get("avg_freq_mhz"), MAX_FREQ_MHZ),
        governor=governor,
        boost_enabled=raw_boost if isinstance(raw_boost, bool) else None,
        c_states_enabled=raw_c_states if isinstance(raw_c_states, bool) else None,
        cap_utilization_pct=bounded_float(
            snapshot.get("cap_utilization_pct"), MAX_CAP_UTILIZATION_PCT
        ),
        tdp_reduction_pct=bounded_float_range(snapshot.get("tdp_reduction_pct"), -100.0, 100.0),
    )


def read_power_status(path: Path, now: float) -> HostPowerWire | None:
    """Read and bound ``/run/forge/power.json``."""
    parsed = parse_power_status(path, now)
    return parsed.to_wire() if parsed is not None else None


def _attach_power_telemetry(
    values: _MutableWireMap | HostIngestPayloadWire, power_path: Path, now: float
) -> None:
    power = parse_power_status(power_path, now)
    if power is None:
        return
    values["power"] = power.to_wire()
    diag_updates: dict[str, float] = {}
    if power.cpu_power_w is not None:
        diag_updates["cpu_power_w"] = power.cpu_power_w
    if power.cpu_cap_w is not None:
        diag_updates["cpu_power_cap_w"] = power.cpu_cap_w
    if power.chassis_power_w is not None:
        diag_updates["chassis_power_w"] = power.chassis_power_w
    if power.avg_freq_mhz is not None:
        diag_updates["cpu_freq_avg_mhz"] = power.avg_freq_mhz
    if not diag_updates:
        return
    raw_diag = values.get("diagnostics")
    if isinstance(raw_diag, dict):
        cast("_MutableDiagnosticsMap", raw_diag).update(diag_updates)
    else:
        values["diagnostics"] = dict(diag_updates)


__all__ = [
    "DEPLOY_LIMITS",
    "DEPLOY_MODE_MAX_AGE_S",
    "DEPLOY_MODE_STATUS_SNAPSHOT",
    "DEPLOY_STATUS_MAX_AGE_S",
    "DISPATCHER_TELEMETRY_MAX_AGE_S",
    "LANE_NAME",
    "LANE_REPORT_SNAPSHOT",
    "MAX_RUNNER_SLOTS",
    "MAX_SAFE_INT",
    "POWER_SNAPSHOT",
    "POWER_SNAPSHOT_MAX_AGE_S",
    "SAFE_BRANCH",
    "DeployModeTelemetry",
    "DeployModeWire",
    "DeployStatusDrainWire",
    "DeployStatusLockWire",
    "DeployStatusWire",
    "DispatcherHoldRecord",
    "DispatcherHoldWire",
    "DispatcherTelemetryRecord",
    "DispatcherTelemetryWire",
    "HoldKind",
    "HostPowerTelemetry",
    "HostPowerWire",
    "LiveDriftCountsRecord",
    "LiveDriftCountsWire",
    "LiveDriftRecord",
    "LiveDriftWire",
    "MaterializeBaseRecord",
    "MaterializeBaseWire",
    "ProjectQuotaEntryRecord",
    "ProjectQuotaEntryWire",
    "ProjectQuotasRecord",
    "ProjectQuotasWire",
    "StaticLaneCounts",
    "StaticLaneCountsWire",
    "StaticLaneRecord",
    "StaticLaneWire",
    "_attach_power_telemetry",
    "_disp_float",
    "_disp_https_url",
    "_disp_int",
    "_disp_text",
    "_parse_cold_reset_components",
    "_parse_dispatcher_holds",
    "_parse_lane_hold_reasons",
    "_parse_live_drift",
    "_parse_materialize_list",
    "_parse_project_quotas",
    "_parse_socket_watts",
    "_parse_static_lane_counts",
    "_parse_static_lane_row",
    "_parse_static_lane_status",
    "_parse_static_lanes",
    "parse_deploy_mode",
    "parse_deploy_status",
    "parse_dispatcher_telemetry",
    "parse_power_status",
    "read_deploy_mode",
    "read_deploy_status",
    "read_dispatcher_telemetry",
    "read_power_status",
]
