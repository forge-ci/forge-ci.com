"""Short-lived cache of public Signal dispatcher capacity."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from enum import Enum
from time import monotonic, time
from typing import Annotated, final

import httpx2
from pydantic import BaseModel, Field, ValidationError, field_validator

from forge_dash.git_ops import PoolHost
from forge_dash.operating_hours import HostOperatingHoursSummary  # noqa: TC001 -- Pydantic model

STATUS_URL = "https://signal.forge-ci.com/v1/status"
POOL_URL = "https://signal.forge-ci.com/v1/pool"
CACHE_S = 5
STATUS_MAX_AGE_S = 30


POOL_HOST_FRESH_S = 30
# Dell dispatchers report every 60s. Allow for collection jitter only when
# independent metrics confirm the host is online. This is display-only.
LIVE_LANE_MAX_AGE_S = 60 + 3 * CACHE_S


def lane_visible(lane: PoolHost, *, metrics_online: bool) -> bool:
    return lane.age_s <= (LIVE_LANE_MAX_AGE_S if metrics_online else POOL_HOST_FRESH_S)


class PoolDemand(BaseModel):
    state: str
    queued: Annotated[int, Field(ge=0)]
    unplaced: Annotated[int, Field(ge=0)] = 0


class DesiredHostCap(BaseModel):
    dyn_cap: Annotated[int, Field(ge=0)] | None = None


class DesiredCaps(BaseModel):
    default: DesiredHostCap = Field(default_factory=DesiredHostCap)
    hosts: dict[str, DesiredHostCap] = Field(default_factory=dict)

    def dynamic_cap(self, host: str) -> int | None:
        override = self.hosts.get(host)
        return (
            self.default.dyn_cap
            if override is None or override.dyn_cap is None
            else override.dyn_cap
        )


class DeferralReason(Enum):
    MEM_UNREADABLE = "mem-available-unreadable"
    PSI_UNREADABLE = "memory-psi-unreadable"
    MEMORY_PSI = "memory-psi"
    HOST_MEMORY_BUDGET = "host-memory-budget"
    LIVE_MEMORY_HEADROOM = "live-memory-headroom"
    IO_HOLD = "io-hold"
    DRAIN = "drain"
    CAP = "cap"
    HOLD = "hold"


class StaticRunnerActivity(BaseModel):
    busy: Annotated[int, Field(ge=0, strict=True)]
    idle: Annotated[int, Field(ge=0, strict=True)]


class SignalPoolHost(PoolHost):
    idle: Annotated[int, Field(ge=0)] = 0
    room: Annotated[int, Field(ge=0)] = 0
    io_state: str | None = None
    last_deferral_reason: DeferralReason | None = None
    twp: StaticRunnerActivity | None = None

    @field_validator("last_deferral_reason", mode="before")
    @classmethod
    def known_deferral(cls, value: object) -> DeferralReason | None:
        return next(
            (reason for reason in DeferralReason if reason is value or reason.value == value), None
        )

    @field_validator("twp", mode="before")
    @classmethod
    def known_activity(cls, value: object) -> StaticRunnerActivity | None:
        if value is None:
            return None
        try:
            return StaticRunnerActivity.model_validate(value)
        except ValidationError:
            return None


class Dispatcher(BaseModel):
    hosts: list[SignalPoolHost]
    demand: PoolDemand | None = None


class PoolOrg(BaseModel):
    dispatcher: Dispatcher | None = None


class PoolSnapshot(BaseModel):
    generated_at: datetime
    ttl_s: Annotated[float, Field(gt=0, allow_inf_nan=False)]
    orgs: dict[str, PoolOrg]
    desired_caps: DesiredCaps | None = None
    operating_hours: dict[str, HostOperatingHoursSummary] = Field(default_factory=dict)

    def lanes_at(self, now: float) -> list[SignalPoolHost]:
        generated = self.generated_at
        if generated.tzinfo is None:
            generated = generated.replace(tzinfo=UTC)
        age = max(0, now - generated.timestamp())
        lanes: dict[tuple[str, str], SignalPoolHost] = {}
        for org in self.orgs.values():
            if org.dispatcher is None:
                continue
            for host in org.dispatcher.hosts:
                key = (host.host, host.lane)
                previous = lanes.get(key)
                if previous is None or host.age_s + age < previous.age_s:
                    lanes[key] = host.model_copy(update={"age_s": host.age_s + age})
        return list(lanes.values())


@final
class SignalPool:
    def __init__(self) -> None:
        self.lock = asyncio.Lock()
        self.snapshot: PoolSnapshot | None = None
        self.expires_at = 0.0

    async def hosts(self) -> list[PoolHost] | None:
        lanes = await self.lanes()
        if lanes is None:
            return None
        hosts: dict[str, PoolHost] = {}
        for lane in lanes:
            previous = hosts.get(lane.host)
            if previous is None or lane.age_s < previous.age_s:
                hosts[lane.host] = lane
        return sorted(hosts.values(), key=lambda host: host.host)

    async def lanes(self) -> list[PoolHost] | None:
        await self.read()
        return self.cached_lanes()

    async def read(self) -> PoolSnapshot | None:
        async with self.lock:
            if monotonic() >= self.expires_at:
                self.snapshot = await self._fetch()
                ttl = self.snapshot.ttl_s if self.snapshot is not None else CACHE_S
                self.expires_at = monotonic() + min(CACHE_S, ttl)
            return self.snapshot

    def cached_lanes(self) -> list[PoolHost] | None:
        if self.snapshot is None:
            return None
        return list(self.snapshot.lanes_at(time()))

    def cached_operating_hours(self) -> dict[str, HostOperatingHoursSummary]:
        if self.snapshot is None:
            return {}
        return dict(self.snapshot.operating_hours)

    def invalidate(self) -> None:
        self.expires_at = 0.0

    async def _fetch(self) -> PoolSnapshot | None:
        try:
            async with httpx2.AsyncClient(
                timeout=3, follow_redirects=False, trust_env=False
            ) as client:
                response = await client.get(POOL_URL)
                response.raise_for_status()
                return PoolSnapshot.model_validate_json(response.content)
        except (httpx2.HTTPError, ValidationError):
            return None


class LedgerStatus(BaseModel):
    generated_at_ms: Annotated[int, Field(gt=0)]
    policy_hash: Annotated[str, Field(min_length=1, max_length=160)]


@final
class SignalStatus:
    def __init__(self) -> None:
        self.lock = asyncio.Lock()
        self.snapshot: LedgerStatus | None = None
        self.expires_at = 0.0

    async def policy_hash(self) -> str | None:
        async with self.lock:
            if monotonic() >= self.expires_at:
                self.snapshot = await self._fetch()
                self.expires_at = monotonic() + CACHE_S
            snapshot = self.snapshot
            if snapshot is None or abs(time() - snapshot.generated_at_ms / 1000) > STATUS_MAX_AGE_S:
                return None
            return snapshot.policy_hash

    async def _fetch(self) -> LedgerStatus | None:
        try:
            async with httpx2.AsyncClient(
                timeout=3, follow_redirects=False, trust_env=False
            ) as client:
                response = await client.get(STATUS_URL)
                response.raise_for_status()
                return LedgerStatus.model_validate_json(response.content)
        except (httpx2.HTTPError, ValidationError):
            return None
