"""Short-lived cache of public Signal dispatcher capacity."""

from __future__ import annotations

import asyncio
from datetime import datetime  # noqa: TC003 -- Pydantic model
from time import monotonic, time
from typing import Annotated, final

import httpx2
from pydantic import BaseModel, Field, ValidationError

from forge_dash.git_ops import PoolHost  # noqa: TC001 -- Pydantic model

POOL_URL = "https://signal.forge-ci.com/v1/pool"
CACHE_S = 5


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
        async with self.lock:
            if monotonic() >= self.expires_at:
                self.snapshot = await self._fetch()
                ttl = self.snapshot.ttl_s if self.snapshot is not None else CACHE_S
                self.expires_at = monotonic() + min(CACHE_S, ttl)

            if self.snapshot is None:
                return None
            age = max(0, time() - self.snapshot.generated_at.timestamp())
            hosts: dict[str, PoolHost] = {}
            for org in self.snapshot.orgs.values():
                if org.dispatcher is None:
                    continue
                for host in org.dispatcher.hosts:
                    previous = hosts.get(host.host)
                    if previous is None or host.age_s + age < previous.age_s:
                        hosts[host.host] = host.model_copy(update={"age_s": host.age_s + age})
            return sorted(hosts.values(), key=lambda host: host.host)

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
