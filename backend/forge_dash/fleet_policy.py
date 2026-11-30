"""Observed fleet state and requests that await manual operator action."""

from __future__ import annotations

from typing import TYPE_CHECKING, Annotated, ClassVar, Literal

from pydantic import BaseModel, ConfigDict, Field, RootModel, StringConstraints

if TYPE_CHECKING:
    from forge_dash.git_ops import PoolHost


DEFAULT_DEADLINE_MINUTES = 90
MAX_DEADLINE_MINUTES = 360
Detail = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
ActionReason = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=240)
]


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


def fleet_host(
    host: str,
    *,
    online: bool,
    observation: FleetObservation | None,
    now: float,
    dispatcher: PoolHost | None,
) -> FleetHost:
    drain = observation.drain if online and observation else None
    deploy = observation.deploy if online and observation else None
    if drain and drain.expires_at is not None and drain.expires_at <= now:
        drain = None
    state: Literal["serving", "draining", "deploying", "offline", "unknown"]
    if drain and (deploy is None or deploy.step in {"draining", None}):
        state = "draining"
    elif deploy:
        state = "deploying"
    elif not online:
        state = "offline"
    elif observation is None:
        state = "unknown"
    else:
        state = "serving"
    return FleetHost(
        host=host,
        state=state,
        drain=drain,
        deploy=deploy,
        busy=dispatcher.busy if dispatcher else None,
        capacity=dispatcher.max if dispatcher else None,
        queued=dispatcher.queued if dispatcher else None,
    )
