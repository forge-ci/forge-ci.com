"""Observed fleet state and requests that await manual operator action."""

from __future__ import annotations

from typing import Annotated, ClassVar, Literal

from pydantic import BaseModel, ConfigDict, Field, RootModel, StringConstraints

from forge_dash.git_ops import PoolHost  # noqa: TC001 -- Pydantic model

DEFAULT_DEADLINE_MINUTES = 90
MAX_DEADLINE_MINUTES = 360
MAX_DEPLOY_REASON_LEN = 240
Detail = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
ActionReason = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=MAX_DEPLOY_REASON_LEN)
]
DeployModePhase = Literal[
    "idle",
    "armed",
    "draining",
    "resetting",
    "switching",
    "rebooting",
    "verifying",
    "rolling_back",
    "done",
    "rolled_back",
    "failed",
    "expired",
    "cancelled",
    "unknown",
]
RedeployMode = Literal["auto", "warm", "cold"]
ACTIVE_DEPLOY_MODE_PHASES = frozenset(
    {"armed", "draining", "resetting", "switching", "rebooting", "verifying", "rolling_back"}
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
    reason: str | None = Field(default=None, max_length=MAX_DEPLOY_REASON_LEN)
    last_error: str | None = Field(default=None, max_length=MAX_DEPLOY_REASON_LEN)
    started_at: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    completed_at: float | None = Field(default=None, gt=0, allow_inf_nan=False)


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


class FleetHost(BaseModel):
    host: str
    state: Literal["serving", "draining", "deploying", "offline", "unknown"]
    drain: DrainIntent | None
    deploy: DeployMarker | None
    busy: int | None
    capacity: int | None
    queued: int | None
    lanes: list[PoolHost] = Field(default_factory=list)
    deploy_mode: DeployModeStatus | None = None


class FleetPolicy(BaseModel):
    hosts: list[FleetHost]
    signal_policy_hash: str | None
    always_drain_before_update: bool = True
    update_deadline_minutes: int = DEFAULT_DEADLINE_MINUTES
    max_request_deadline_minutes: int = MAX_DEADLINE_MINUTES


class DrainRequest(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid")

    action: Literal["drain"]
    reason: ActionReason
    deadline_minutes: int = Field(strict=True, ge=1, le=MAX_DEADLINE_MINUTES)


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
    action: Literal["drain", "undrain"]
    reason: str
    requested_at: float
    expires_at: float | None
    status: Literal["requested"] = "requested"


def _bounded_detail(value: str | None) -> str | None:
    if value is None:
        return None
    stripped = value.strip()
    return stripped[:160] if stripped else None


def fleet_host(  # noqa: PLR0913
    host: str,
    *,
    online: bool,
    observation: FleetObservation | None,
    now: float,
    dispatcher: PoolHost | None,
    lanes: list[PoolHost] | None = None,
    deploy_mode: DeployModeStatus | None = None,
) -> FleetHost:
    drain = observation.drain if online and observation else None
    deploy = observation.deploy if online and observation else None
    effective_deploy_mode = deploy_mode if online else None
    if drain and drain.expires_at is not None and drain.expires_at <= now:
        drain = None
    if effective_deploy_mode is not None:
        if deploy is None and effective_deploy_mode.phase in ACTIVE_DEPLOY_MODE_PHASES:
            deploy = DeployMarker(
                owner="forge-deploy-mode",
                step=effective_deploy_mode.phase,
                ref=_bounded_detail(effective_deploy_mode.ref),
            )
        if drain is None and effective_deploy_mode.phase == "draining":
            drain = DrainIntent(
                owner="forge-deploy-mode",
                reason=_bounded_detail(effective_deploy_mode.reason),
                rollout_id=_bounded_detail(effective_deploy_mode.deploy_id),
            )
    state: Literal["serving", "draining", "deploying", "offline", "unknown"]
    if drain and (deploy is None or deploy.step in {"draining", None}):
        state = "draining"
    elif deploy:
        state = "deploying"
    elif not online:
        state = "offline"
    elif observation is None and effective_deploy_mode is None:
        state = "unknown"
    else:
        state = "serving"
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
        deploy_mode=effective_deploy_mode,
    )
