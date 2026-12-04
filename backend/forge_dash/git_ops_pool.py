"""Short-lived cache of public Signal dispatcher capacity."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from time import monotonic, time
from typing import Annotated, final

import httpx2
from pydantic import BaseModel, Field, ValidationError

from forge_dash.git_ops import PoolHost  # noqa: TC001 -- Pydantic model

STATUS_URL = "https://signal.forge-ci.com/v1/status"
POOL_URL = "https://signal.forge-ci.com/v1/pool"
CACHE_S = 5
STATUS_MAX_AGE_S = 30


class Dispatcher(BaseModel):
    hosts: list[PoolHost]


class PoolOrg(BaseModel):
    dispatcher: Dispatcher | None = None


class PoolSnapshot(BaseModel):
    generated_at: datetime
    ttl_s: Annotated[float, Field(gt=0, allow_inf_nan=False)]
    orgs: dict[str, PoolOrg]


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
        async with self.lock:
            if monotonic() >= self.expires_at:
                self.snapshot = await self._fetch()
                ttl = self.snapshot.ttl_s if self.snapshot is not None else CACHE_S
                self.expires_at = monotonic() + min(CACHE_S, ttl)
            return self.cached_lanes()

    def cached_lanes(self) -> list[PoolHost] | None:
        if self.snapshot is None:
            return None
        generated = self.snapshot.generated_at
        if generated.tzinfo is None:
            generated = generated.replace(tzinfo=UTC)
        age = max(0, time() - generated.timestamp())
        lanes: dict[tuple[str, str], PoolHost] = {}
        for org in self.snapshot.orgs.values():
            if org.dispatcher is None:
                continue
            for host in org.dispatcher.hosts:
                key = (host.host, host.lane)
                previous = lanes.get(key)
                if previous is None or host.age_s + age < previous.age_s:
                    lanes[key] = host.model_copy(update={"age_s": host.age_s + age})
        return list(lanes.values())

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
