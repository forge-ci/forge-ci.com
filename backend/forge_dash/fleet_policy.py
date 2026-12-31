"""Observed fleet state and requests that await manual operator action."""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import TYPE_CHECKING, Annotated, ClassVar, Literal, cast

from pydantic import BaseModel, ConfigDict, Field, RootModel, StringConstraints, ValidationError

from forge_dash.disk_janitor import (
    DiskJanitorMount,
    DiskJanitorState,
    DiskJanitorStatus,
)
from forge_dash.dispatcher_telemetry import (
    DispatcherTelemetry,
    MaterializeState,
    StaticLaneStatus,
)
from forge_dash.git_ops import PoolHost  # noqa: TC001 -- Pydantic model
from forge_dash.operating_hours import (
    HostOperatingHoursSummary,
    ScheduleState,
    WakeMode,
)

if TYPE_CHECKING:
    from collections.abc import Mapping


@dataclass(frozen=True)
class DeployPolicy:
    default_deadline_minutes: int = 90
    max_deadline_minutes: int = 360
    max_reason_len: int = 240
    status_stale_s: int = 600


DEPLOY_POLICY = DeployPolicy()

Detail = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
ActionReason = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=DEPLOY_POLICY.max_reason_len),
]


class DeployModePhase(Enum):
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
    AUTO = "auto"
    WARM = "warm"
    COLD = "cold"


ACTIVE_DEPLOY_MODE_PHASES = frozenset(
    {
        DeployModePhase.ARMED,
        DeployModePhase.DRAINING,
        DeployModePhase.RESETTING,
        DeployModePhase.SWITCHING,
        DeployModePhase.REBOOTING,
        DeployModePhase.VERIFYING,
        DeployModePhase.ROLLING_BACK,
    }
)


class DeployModeStatus(BaseModel):
    """Autonomous host-side deploy-mode controller snapshot (gh-runner#475/#559)."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    phase: DeployModePhase
    updated_at: float = Field(gt=0, allow_inf_nan=False)
    deploy_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9._-]{1,80}$")
    ref: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_./:+@-]{1,128}$")
    redeploy_mode: RedeployMode | None = None
    cold_reset_components: list[Annotated[str, Field(pattern=r"^[a-z0-9_]{1,64}$")]] = Field(
        default_factory=list, max_length=32
    )
    needs_reboot: bool = False
    held_external_drain: bool = False
    clear_probes: int = Field(default=0, strict=True, ge=0, le=10_000)
    switch_attempts: int = Field(default=0, strict=True, ge=0, le=100)
    rollback_attempts: int = Field(default=0, strict=True, ge=0, le=100)
    reason: str | None = Field(default=None, max_length=DEPLOY_POLICY.max_reason_len)
    last_error: str | None = Field(default=None, max_length=DEPLOY_POLICY.max_reason_len)
    started_at: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    completed_at: float | None = Field(default=None, gt=0, allow_inf_nan=False)


class DeployStatusPhase(Enum):
    IDLE = "idle"
    ARMED = "armed"
    DRAINING = "draining"
    WAITING_CAPACITY = "waiting_capacity"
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


class DeployLockStateName(Enum):
    PRECHECKING = "prechecking"
    SWITCHING = "switching"
    DRAINING = "draining"
    UNHEALTHY = "unhealthy"


_DEPLOY_ID = r"^[A-Za-z0-9._-]{1,80}$"
_NIX_SYSTEM = r"^/nix/store/[0-9a-z]{32}-nixos-system-[A-Za-z0-9._+-]{1,160}$"
_MAX_EPOCH = 2**40


class DeployStatusDrain(BaseModel):
    """The host's ``/run/gh-runner/drain`` file as the dispatcher read it."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    present: bool
    owner: str | None = Field(default=None, max_length=120)
    rollout_id: str | None = Field(default=None, pattern=_DEPLOY_ID)
    expires_at: int | None = Field(default=None, strict=True, ge=0, lt=_MAX_EPOCH)
    seconds_left: int | None = Field(default=None, strict=True, ge=0, lt=_MAX_EPOCH)
    expired: bool | None = None


class DeployStatusLock(BaseModel):
    """The deploy-lock marker (``/var/lib/gh-runner-deploy/lock``), owner omitted."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    state: DeployLockStateName
    autonomous: bool
    started: int | None = Field(default=None, strict=True, ge=0, lt=_MAX_EPOCH)
    rollout_id: str | None = Field(default=None, pattern=_DEPLOY_ID)


class DeployStatus(BaseModel):
    """The dispatcher's ``deploy`` report block (gh-runner#743), forwarded by the agent."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    observed_at: int = Field(strict=True, gt=0, lt=_MAX_EPOCH)
    active_jobs: int = Field(strict=True, ge=0, le=4096)
    drain: DeployStatusDrain
    phase: DeployStatusPhase | None = None
    deploy_id: str | None = Field(default=None, pattern=_DEPLOY_ID)
    intent_present: bool | None = None
    status_updated_at: int | None = Field(default=None, strict=True, ge=0, lt=_MAX_EPOCH)
    started_at: int | None = Field(default=None, strict=True, ge=0, lt=_MAX_EPOCH)
    completed_at: int | None = Field(default=None, strict=True, ge=0, lt=_MAX_EPOCH)
    deadline: int | None = Field(default=None, strict=True, ge=0, lt=_MAX_EPOCH)
    reason: str | None = Field(default=None, max_length=DEPLOY_POLICY.max_reason_len)
    blocked_by: str | None = Field(default=None, max_length=DEPLOY_POLICY.max_reason_len)
    target_system: str | None = Field(default=None, pattern=_NIX_SYSTEM)
    current_system: str | None = Field(default=None, pattern=_NIX_SYSTEM)
    converged: bool | None = None
    lock: DeployStatusLock | None = None


class DeployVerdictKind(Enum):
    IDLE = "idle"
    IN_PROGRESS = "in_progress"
    WAITING = "waiting"
    CONVERGED = "converged"
    NOT_CONVERGED = "not_converged"
    FAILED = "failed"
    PRECHECK_LOCK = "precheck_lock"


_SETTLED_PHASES = frozenset(
    {
        DeployStatusPhase.IDLE,
        DeployStatusPhase.DONE,
        DeployStatusPhase.ROLLED_BACK,
        DeployStatusPhase.FAILED,
        DeployStatusPhase.EXPIRED,
        DeployStatusPhase.CANCELLED,
        DeployStatusPhase.UNKNOWN,
    }
)
_FAILED_PHASES = frozenset(
    {
        DeployStatusPhase.FAILED,
        DeployStatusPhase.ROLLED_BACK,
        DeployStatusPhase.EXPIRED,
        DeployStatusPhase.CANCELLED,
    }
)


class DeployVerdict(BaseModel):
    """One unambiguous reading of a ``DeployStatus`` for the dashboard."""

    kind: DeployVerdictKind
    summary: str


def deploy_verdict(status: DeployStatus) -> DeployVerdict:  # noqa: PLR0911
    """Read the deploy block the way an operator should.

    ``done`` counts as success only while the host runs that deploy's target
    (2026-12-05: an older deploy's ``done`` read as success), and a lock
    marker with no intent behind it is a pre-check, not a switch.
    """
    phase = status.phase or DeployStatusPhase.UNKNOWN
    ident = status.deploy_id or "no deploy_id"
    lock = status.lock
    if lock is not None and status.intent_present is False and phase in _SETTLED_PHASES:
        return DeployVerdict(
            kind=DeployVerdictKind.PRECHECK_LOCK,
            summary=f"lock {lock.state.value} held, no intent armed: a pre-check, not a deploy",
        )
    if phase in _FAILED_PHASES:
        return DeployVerdict(kind=DeployVerdictKind.FAILED, summary=f"{phase.value} ({ident})")
    if phase is DeployStatusPhase.WAITING_CAPACITY:
        blocked = status.blocked_by or "unknown blocker"
        return DeployVerdict(
            kind=DeployVerdictKind.WAITING,
            summary=f"waiting for capacity: {blocked} ({ident})",
        )
    if phase is DeployStatusPhase.DONE:
        if status.converged is True:
            return DeployVerdict(
                kind=DeployVerdictKind.CONVERGED, summary=f"done, running target ({ident})"
            )
        why = "current system differs" if status.converged is False else "target unknown"
        return DeployVerdict(
            kind=DeployVerdictKind.NOT_CONVERGED,
            summary=f"done but not converged: {why} ({ident})",
        )
    if phase in {DeployStatusPhase.IDLE, DeployStatusPhase.UNKNOWN}:
        return DeployVerdict(kind=DeployVerdictKind.IDLE, summary="no deploy")
    if phase in {DeployStatusPhase.DRAINING, DeployStatusPhase.VERIFYING}:
        return DeployVerdict(
            kind=DeployVerdictKind.IN_PROGRESS,
            summary=_rollout_phase_summary(status, phase, ident),
        )
    return DeployVerdict(kind=DeployVerdictKind.IN_PROGRESS, summary=f"{phase.value} ({ident})")


_JOBS_SHOWN = 3


def _elapsed_minutes(status: DeployStatus) -> int | None:
    """Whole minutes since the deploy began (the report clock), or None if unsaid."""
    if status.started_at is None:
        return None
    return max(0, (status.observed_at - status.started_at) // 60)


def _rollout_phase_summary(status: DeployStatus, phase: DeployStatusPhase, ident: str) -> str:
    """gh-runner#1313: "draining: waiting on 1 job (X, 74 min)", "post-switch checks (3 min)"."""
    minutes = _elapsed_minutes(status)
    elapsed = "" if minutes is None else f"{minutes} min"
    if phase is DeployStatusPhase.VERIFYING:
        return f"post-switch checks{f' ({elapsed})' if elapsed else ''} ({ident})"
    jobs = [j.strip() for j in (status.blocked_by or "").split(",") if j.strip()]
    if not jobs:
        return f"draining{f' ({elapsed})' if elapsed else ''} ({ident})"
    detail = ", ".join(
        [
            *jobs[:_JOBS_SHOWN],
            *([f"+{len(jobs) - _JOBS_SHOWN} more"] if len(jobs) > _JOBS_SHOWN else []),
            *([elapsed] if elapsed else []),
        ]
    )
    return (
        f"draining: waiting on {len(jobs)} job{'s' if len(jobs) != 1 else ''} ({detail}) ({ident})"
    )


class DrainIntent(BaseModel):
    owner: Detail | None = None
    reason: Detail | None = None
    rollout_id: Detail | None = None
    expires_at: float | None = Field(default=None, gt=0, allow_inf_nan=False)


class DeployMarker(BaseModel):
    owner: Detail | None = None
    step: Detail | None = None
    ref: Detail | None = None


class FleetObservation(BaseModel):
    drain: DrainIntent | None = None
    deploy: DeployMarker | None = None


class StaticLaneBlocker(Enum):
    MISSING_GITHUB_APP = "missing_github_app"
    MISSING_RUNNER_GROUP = "missing_runner_group"
    UPSTREAM_WORKFLOW_PIN = "upstream_workflow_pin"
    HARDWARE_DEDICATED = "hardware_dedicated"


class UnblockCheckKind(Enum):
    GITHUB_APP_INSTALLED = "github_app_installed"
    MANUAL_REVIEW = "manual_review"


class FleetHostState(Enum):
    SERVING = "serving"
    DRAINING = "draining"
    DEPLOYING = "deploying"
    OFFLINE = "offline"
    SCHEDULED_OFF = "scheduled_off"
    UNKNOWN = "unknown"


class FleetActionKind(Enum):
    DRAIN = "drain"
    UNDRAIN = "undrain"


class UnblockCheck(BaseModel):
    """Structured unblock check on a ``justified_standing`` entry (gh-runner#1513)."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    kind: UnblockCheckKind
    app_slug: str | None = Field(default=None, min_length=1, max_length=64)
    org: str | None = Field(default=None, min_length=1, max_length=128)


class JustifiedStandingEntry(BaseModel):
    """Structured standing-runner exemption from ``policy/fleet.yaml`` (gh-runner#1513)."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    host: str = Field(min_length=1, max_length=64)
    lane: str = Field(min_length=1, max_length=64)
    blocker: StaticLaneBlocker | None = None
    unblock_check: UnblockCheck | None = None
    preferred_path: str = Field(default="dynamic_jit", min_length=1, max_length=64)
    reason: str = Field(default="", max_length=240)


def parse_justified_standing(policy_doc: Mapping[str, object]) -> list[JustifiedStandingEntry]:
    """Parse structured or legacy ``justified_standing`` entries from a ``fleet.yaml`` mapping."""
    raw = policy_doc.get("justified_standing")
    if not isinstance(raw, list):
        return []
    entries: list[JustifiedStandingEntry] = []
    for item in cast("list[object]", raw):
        if not isinstance(item, dict):
            continue
        try:
            entries.append(JustifiedStandingEntry.model_validate(item))
        except ValidationError:
            continue
    return entries


class FleetHost(BaseModel):
    host: str
    state: FleetHostState
    drain: DrainIntent | None
    deploy: DeployMarker | None
    busy: int | None
    capacity: int | None
    queued: int | None
    lanes: list[PoolHost] = Field(default_factory=list)
    static_lanes: list[StaticLaneStatus] = Field(default_factory=list)
    deploy_mode: DeployModeStatus | None = None
    deploy_status: DeployStatus | None = None
    deploy_verdict: DeployVerdict | None = None
    disk_janitor: DiskJanitorStatus | None = None
    dispatcher_telemetry: DispatcherTelemetry | None = None
    operating_hours: HostOperatingHoursSummary | None = None
    health_red_reasons: list[str] = Field(default_factory=list)


class FleetConfigDrift(BaseModel):
    """Comparison of revision, policy_hash, and knob_hash across online hosts."""

    revisions: dict[str, str] = Field(default_factory=dict)
    policy_hashes: dict[str, str] = Field(default_factory=dict)
    knob_hashes: dict[str, str] = Field(default_factory=dict)
    revision_drift: bool = False
    policy_hash_drift: bool = False
    knob_hash_drift: bool = False


class FleetPolicy(BaseModel):
    hosts: list[FleetHost]
    signal_policy_hash: str | None
    config_drift: FleetConfigDrift | None = None
    always_drain_before_update: bool = True
    update_deadline_minutes: int = DEPLOY_POLICY.default_deadline_minutes
    max_request_deadline_minutes: int = DEPLOY_POLICY.max_deadline_minutes


class DrainRequest(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid")

    action: Literal["drain"]
    reason: ActionReason
    deadline_minutes: int = Field(strict=True, ge=1, le=DEPLOY_POLICY.max_deadline_minutes)


class UndrainRequest(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid")

    action: Literal["undrain"]
    reason: ActionReason


class RequestedAction(
    RootModel[Annotated[DrainRequest | UndrainRequest, Field(discriminator="action")]]
):
    pass


class ActionReceipt(BaseModel):
    id: str
    host: str
    actor: str
    action: FleetActionKind
    reason: str
    requested_at: float
    expires_at: float | None
    status: Literal["requested"] = "requested"


def _bounded_detail(value: str | None) -> str | None:
    if value is None:
        return None
    stripped = value.strip()
    return stripped[:160] if stripped else None


_JANITOR_STATE_RANK: dict[DiskJanitorState, int] = {
    DiskJanitorState.OK: 0,
    DiskJanitorState.WARN: 1,
    DiskJanitorState.PRUNE: 2,
    DiskJanitorState.EMERGENCY: 3,
}
_RED_DEPLOY_MODE_PHASES = frozenset({DeployModePhase.FAILED, DeployModePhase.ROLLED_BACK})
_RED_DEPLOY_STATUS_PHASES = frozenset({DeployStatusPhase.FAILED, DeployStatusPhase.ROLLED_BACK})
_RED_JANITOR_STATES = frozenset({DiskJanitorState.PRUNE, DiskJanitorState.EMERGENCY})


def _worst_janitor_mount(janitor: DiskJanitorStatus) -> DiskJanitorMount | None:
    if not janitor.mounts:
        return None
    return max(
        janitor.mounts,
        key=lambda mount: (
            _JANITOR_STATE_RANK.get(mount.state, 0),
            mount.used_pct if mount.used_pct is not None else -1.0,
        ),
    )


def _janitor_red_reason(janitor: DiskJanitorStatus) -> str | None:
    if janitor.overall_state not in _RED_JANITOR_STATES:
        return None
    prefix = f"disk janitor {janitor.overall_state.value}"
    detail: str | None = None
    worst = _worst_janitor_mount(janitor)
    if worst is not None and worst.state in _RED_JANITOR_STATES:
        if worst.used_pct is not None and worst.target_pct is not None:
            detail = f"{worst.path} {worst.used_pct:.0f}%/{worst.target_pct:.0f}%"
        elif worst.used_pct is not None:
            detail = f"{worst.path} {worst.used_pct:.0f}%"
        else:
            detail = worst.path
    elif (squota := janitor.gates_squota) is not None and squota.state in _RED_JANITOR_STATES:
        if squota.used_pct is not None and squota.budget_pct is not None:
            detail = f"{squota.path} {squota.used_pct:.0f}%/{squota.budget_pct:.0f}%"
        else:
            detail = squota.path
    return f"{prefix}: {detail}" if detail is not None else prefix


_MATERIALIZE_SLOW_RATIO = 0.8
_MATERIALIZE_LOOP_ATTEMPTS = 2


def _dispatcher_telemetry_red_reasons(telemetry: DispatcherTelemetry) -> list[str]:
    reasons: list[str] = []
    for item in telemetry.materialize:
        if item.state is MaterializeState.FAILED:
            suffix = f": {item.last_error[:80]}" if item.last_error else ""
            reasons.append(f"materialize failed: {item.base} (attempts={item.attempts}){suffix}")
        elif item.state is MaterializeState.RUNNING and (
            item.attempts >= _MATERIALIZE_LOOP_ATTEMPTS
            or item.elapsed_s >= item.timeout_s * _MATERIALIZE_SLOW_RATIO
        ):
            elapsed = int(item.elapsed_s)
            detail = f"attempts={item.attempts}, {elapsed}s/{item.timeout_s}s"
            reasons.append(f"materialize looping: {item.base} ({detail})")
    if telemetry.live_drift is not None:
        counts = telemetry.live_drift.counts
        drift_parts: list[str] = []
        if counts.not_applied > 0:
            drift_parts.append(f"not_applied={counts.not_applied}")
        if counts.unmanaged > 0:
            drift_parts.append(f"unmanaged={counts.unmanaged}")
        if counts.pending_reboot > 0:
            drift_parts.append(f"pending_reboot={counts.pending_reboot}")
        if drift_parts:
            reasons.append(f"live drift: {', '.join(drift_parts)}")
    return reasons


def compute_fleet_config_drift(
    hosts: list[FleetHost], signal_policy_hash: str | None
) -> FleetConfigDrift | None:
    """Compare revision, policy_hash, and knob_hash across online hosts."""
    revisions: dict[str, str] = {}
    policy_hashes: dict[str, str] = {}
    knob_hashes: dict[str, str] = {}
    for entry in hosts:
        if entry.state is FleetHostState.SCHEDULED_OFF:
            continue
        tel = entry.dispatcher_telemetry
        if tel is None:
            continue
        if tel.gh_runner_revision:
            revisions[entry.host] = tel.gh_runner_revision
        if tel.policy_hash:
            policy_hashes[entry.host] = tel.policy_hash
        if tel.knob_hash:
            knob_hashes[entry.host] = tel.knob_hash
    if not revisions and not policy_hashes and not knob_hashes:
        return None
    revision_drift = len(set(revisions.values())) > 1
    policy_values = set(policy_hashes.values())
    policy_hash_drift = len(policy_values) > 1 or (
        signal_policy_hash is not None
        and bool(policy_values)
        and any(value != signal_policy_hash for value in policy_values)
    )
    knob_hash_drift = len(set(knob_hashes.values())) > 1
    return FleetConfigDrift(
        revisions=revisions,
        policy_hashes=policy_hashes,
        knob_hashes=knob_hashes,
        revision_drift=revision_drift,
        policy_hash_drift=policy_hash_drift,
        knob_hash_drift=knob_hash_drift,
    )


def _health_red_reasons(  # noqa: PLR0913
    *,
    now: float,
    disk_janitor: DiskJanitorStatus | None,
    deploy_mode: DeployModeStatus | None,
    deploy_status: DeployStatus | None,
    dispatcher_telemetry: DispatcherTelemetry | None = None,
    deploy_status_stale_s: int = DEPLOY_POLICY.status_stale_s,
) -> list[str]:
    reasons: list[str] = []
    if disk_janitor is not None and (janitor_reason := _janitor_red_reason(disk_janitor)):
        reasons.append(janitor_reason)
    if deploy_mode is not None and deploy_mode.phase in _RED_DEPLOY_MODE_PHASES:
        if deploy_mode.last_error:
            reasons.append(f"deploy-mode {deploy_mode.phase.value}: {deploy_mode.last_error}")
        elif deploy_mode.deploy_id:
            reasons.append(f"deploy-mode {deploy_mode.phase.value} ({deploy_mode.deploy_id})")
        else:
            reasons.append(f"deploy-mode {deploy_mode.phase.value}")
    elif deploy_status is not None and deploy_status.phase in _RED_DEPLOY_STATUS_PHASES:
        if deploy_status.reason:
            reasons.append(f"deploy-mode {deploy_status.phase.value}: {deploy_status.reason}")
        elif deploy_status.deploy_id:
            reasons.append(f"deploy-mode {deploy_status.phase.value} ({deploy_status.deploy_id})")
        else:
            reasons.append(f"deploy-mode {deploy_status.phase.value}")
    if (
        deploy_status is not None
        and deploy_status.status_updated_at is not None
        and now - deploy_status.status_updated_at > deploy_status_stale_s
    ):
        age_min = int((now - deploy_status.status_updated_at) // 60)
        reasons.append(f"deploy controller stale ({age_min}m since update)")
    if dispatcher_telemetry is not None:
        reasons.extend(_dispatcher_telemetry_red_reasons(dispatcher_telemetry))
    return reasons


def is_scheduled_off_now(oh: HostOperatingHoursSummary | None) -> bool:
    if oh is None or not oh.evaluation.is_non_24_7:
        return False
    if oh.evaluation.state in {
        ScheduleState.DRAINING,
        ScheduleState.FORCE_KILL,
        ScheduleState.SCHEDULED_OFF,
    }:
        return True
    return oh.wake_mode is WakeMode.MANUAL and not oh.alarm_on_missed_wake


def fleet_host(  # noqa: PLR0913
    host: str,
    *,
    online: bool,
    observation: FleetObservation | None,
    now: float,
    dispatcher: PoolHost | None,
    lanes: list[PoolHost] | None = None,
    static_lanes: list[StaticLaneStatus] | None = None,
    deploy_mode: DeployModeStatus | None = None,
    deploy_status: DeployStatus | None = None,
    disk_janitor: DiskJanitorStatus | None = None,
    dispatcher_telemetry: DispatcherTelemetry | None = None,
    operating_hours: HostOperatingHoursSummary | None = None,
    deploy_status_stale_s: int = DEPLOY_POLICY.status_stale_s,
) -> FleetHost:
    drain = observation.drain if online and observation else None
    deploy = observation.deploy if online and observation else None
    effective_deploy_mode = deploy_mode if online else None
    effective_deploy_status = deploy_status if online else None
    effective_disk_janitor = disk_janitor if online else None
    effective_dispatcher_telemetry = dispatcher_telemetry if online else None
    effective_static_lanes: list[StaticLaneStatus] = (
        list(static_lanes)
        if online and static_lanes is not None
        else list(effective_dispatcher_telemetry.static_lanes)
        if effective_dispatcher_telemetry is not None
        else []
    )
    if drain and drain.expires_at is not None and drain.expires_at <= now:
        drain = None
    if effective_deploy_mode is not None:
        if deploy is None and effective_deploy_mode.phase in ACTIVE_DEPLOY_MODE_PHASES:
            deploy = DeployMarker(
                owner="forge-deploy-mode",
                step=effective_deploy_mode.phase.value,
                ref=_bounded_detail(effective_deploy_mode.ref),
            )
        if drain is None and effective_deploy_mode.phase is DeployModePhase.DRAINING:
            drain = DrainIntent(
                owner="forge-deploy-mode",
                reason=_bounded_detail(effective_deploy_mode.reason),
                rollout_id=_bounded_detail(effective_deploy_mode.deploy_id),
            )
    state: FleetHostState
    if drain and (deploy is None or deploy.step in {"draining", None}):
        state = FleetHostState.DRAINING
    elif deploy:
        state = FleetHostState.DEPLOYING
    elif not online:
        state = (
            FleetHostState.SCHEDULED_OFF
            if is_scheduled_off_now(operating_hours)
            else FleetHostState.OFFLINE
        )
    elif observation is None and effective_deploy_mode is None:
        state = FleetHostState.UNKNOWN
    else:
        state = FleetHostState.SERVING
    resolved_lanes = sorted(
        lanes if lanes is not None else ([dispatcher] if dispatcher is not None else []),
        key=lambda entry: entry.lane,
    )
    busy = sum(entry.busy for entry in resolved_lanes) if resolved_lanes else None
    capacity = max((entry.max for entry in resolved_lanes), default=None)
    queued = sum(entry.queued for entry in resolved_lanes) if resolved_lanes else None
    return FleetHost(
        host=host,
        state=state,
        drain=drain,
        deploy=deploy,
        busy=busy,
        capacity=capacity,
        queued=queued,
        lanes=resolved_lanes,
        static_lanes=effective_static_lanes,
        deploy_mode=effective_deploy_mode,
        deploy_status=effective_deploy_status,
        deploy_verdict=(
            deploy_verdict(effective_deploy_status) if effective_deploy_status else None
        ),
        disk_janitor=effective_disk_janitor,
        dispatcher_telemetry=effective_dispatcher_telemetry,
        operating_hours=operating_hours,
        health_red_reasons=_health_red_reasons(
            now=now,
            disk_janitor=effective_disk_janitor,
            deploy_mode=effective_deploy_mode,
            deploy_status=effective_deploy_status,
            dispatcher_telemetry=effective_dispatcher_telemetry,
            deploy_status_stale_s=deploy_status_stale_s,
        ),
    )
