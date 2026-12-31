"""Short-lived cache of public Signal dispatcher capacity."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import UTC, datetime
from enum import Enum
from time import monotonic, time
from typing import TYPE_CHECKING, Annotated, final
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx2
from pydantic import BaseModel, Field, ValidationError, field_validator

from forge_dash.git_ops import PoolHost
from forge_dash.operating_hours import HostOperatingHoursSummary  # noqa: TC001 -- Pydantic model

if TYPE_CHECKING:
    from forge_dash.config import Settings

STATUS_URL = "https://signal.forge-ci.com/v1/status"
POOL_URL = "https://signal.forge-ci.com/v1/pool"


@dataclass(frozen=True)
class PoolTiming:
    cache_s: int = 5
    status_max_age_s: int = 30
    host_fresh_s: int = 30


POOL_TIMING = PoolTiming()


# Dell dispatchers report every 60s. Allow for collection jitter only when
# independent metrics confirm the host is online. This is display-only.
LIVE_LANE_MAX_AGE_S = 60 + 3 * POOL_TIMING.cache_s


def lane_visible(lane: PoolHost, *, metrics_online: bool) -> bool:
    return lane.age_s <= (LIVE_LANE_MAX_AGE_S if metrics_online else POOL_TIMING.host_fresh_s)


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


_ALLOWED_WINDOW_S = frozenset({300, 900, 3600, 7200})


class DashboardRuntimeSettings(BaseModel):
    """Bounded runtime view of live ``dashboard.*`` fleet settings from Signal."""

    online_after_s: float = 20.0
    deploy_status_stale_s: int = 600
    attestation_fresh_s: int = 30
    artifact_spool_degraded_pct: float = 85.0
    circuit_headroom_warn_pct: float = 20.0
    default_window_s: int = 900
    default_timezone: str = "America/Los_Angeles"


def _bounded_int(raw: dict[str, object], key: str, default: int, lo: int, hi: int) -> int:
    val = raw.get(key)
    if isinstance(val, int) and not isinstance(val, bool) and lo <= val <= hi:
        return val
    return default


def _bounded_float(raw: dict[str, object], key: str, default: float, lo: float, hi: float) -> float:
    val = raw.get(key)
    if isinstance(val, (int, float)) and not isinstance(val, bool) and lo <= float(val) <= hi:
        return float(val)
    return default


def _valid_timezone(raw: dict[str, object], key: str, default: str) -> str:
    val = raw.get(key)
    if not isinstance(val, str) or not val.strip():
        return default
    tz_name = val.strip()
    try:
        _ = ZoneInfo(tz_name)
    except ZoneInfoNotFoundError:
        return default
    return tz_name


class PoolSnapshot(BaseModel):
    generated_at: datetime
    ttl_s: Annotated[float, Field(gt=0, allow_inf_nan=False)]
    orgs: dict[str, PoolOrg]
    desired_caps: DesiredCaps | None = None
    operating_hours: dict[str, HostOperatingHoursSummary] = Field(default_factory=dict)
    fleet_settings: dict[str, object] = Field(default_factory=dict)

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
                ttl = self.snapshot.ttl_s if self.snapshot is not None else POOL_TIMING.cache_s
                self.expires_at = monotonic() + min(POOL_TIMING.cache_s, ttl)
            return self.snapshot

    def cached_lanes(self) -> list[PoolHost] | None:
        if self.snapshot is None:
            return None
        return list(self.snapshot.lanes_at(time()))

    def cached_operating_hours(self) -> dict[str, HostOperatingHoursSummary]:
        if self.snapshot is None:
            return {}
        return dict(self.snapshot.operating_hours)

    def cached_fleet_settings(self) -> dict[str, object]:
        if self.snapshot is None:
            return {}
        return dict(self.snapshot.fleet_settings)

    def dashboard_settings(self, defaults: Settings | None = None) -> DashboardRuntimeSettings:
        base_online = defaults.online_after_s if defaults is not None else 20.0
        raw = self.cached_fleet_settings()
        window_raw = raw.get("dashboard.default_window_s")
        default_window_s = (
            window_raw
            if isinstance(window_raw, int)
            and not isinstance(window_raw, bool)
            and window_raw in _ALLOWED_WINDOW_S
            else 900
        )
        return DashboardRuntimeSettings(
            online_after_s=_bounded_float(raw, "dashboard.online_after_s", base_online, 5.0, 300.0),
            deploy_status_stale_s=_bounded_int(
                raw, "dashboard.deploy_status_stale_s", 600, 60, 3600
            ),
            attestation_fresh_s=_bounded_int(raw, "dashboard.attestation_fresh_s", 30, 10, 300),
            artifact_spool_degraded_pct=_bounded_float(
                raw, "dashboard.artifact_spool_degraded_pct", 85.0, 50.0, 99.0
            ),
            circuit_headroom_warn_pct=_bounded_float(
                raw, "dashboard.circuit_headroom_warn_pct", 20.0, 5.0, 50.0
            ),
            default_window_s=default_window_s,
            default_timezone=_valid_timezone(
                raw, "dashboard.default_timezone", "America/Los_Angeles"
            ),
        )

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
                self.expires_at = monotonic() + POOL_TIMING.cache_s
            snapshot = self.snapshot
            if (
                snapshot is None
                or abs(time() - snapshot.generated_at_ms / 1000) > POOL_TIMING.status_max_age_s
            ):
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
