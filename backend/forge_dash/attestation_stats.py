"""Read the independently deployed Soldr attestation statistics service."""

from __future__ import annotations

import asyncio
from enum import Enum
from typing import TYPE_CHECKING, Literal
from urllib.parse import urlsplit

import httpx2
from fastapi import HTTPException
from pydantic import BaseModel, Field, NonNegativeInt, ValidationError

from forge_dash import _env
from forge_dash._env import EnvKey

if TYPE_CHECKING:
    from fastapi import FastAPI
    from fastapi.params import Depends as Dependency

_MAX_BODY = 65536
_PRIVATE = {"Cache-Control": "private, no-store"}


class OutcomeKind(Enum):
    """Distinguishes infrastructure worker faults from user command failures."""

    OK = "ok"
    COMMAND_FAILED = "command_failed"
    WORKER_FAULT = "worker_fault"


class Distribution(BaseModel):
    p50: NonNegativeInt | None
    p95: NonNegativeInt | None


class CompletedAttestation(BaseModel):
    worker: str
    session: str
    action: str
    target: str | None = None
    repo: str | None = None
    branch: str | None = None
    commit: str | None = None
    exit_code: int
    outcome_kind: OutcomeKind | None = None
    started_unix_ms: NonNegativeInt
    finished_unix_ms: NonNegativeInt | None = None
    worker_ms: NonNegativeInt
    command_ms: NonNegativeInt
    publication_ms: NonNegativeInt
    lock_ms: NonNegativeInt | None = None
    preparation_ms: NonNegativeInt | None = None
    postprocessing_ms: NonNegativeInt | None = None


class Stats(BaseModel):
    version: Literal[1]
    start_unix_ms: NonNegativeInt
    end_unix_ms: NonNegativeInt
    completed: NonNegativeInt
    succeeded: NonNegativeInt
    failed: NonNegativeInt
    worker_faults: NonNegativeInt | None = None
    command_failures: NonNegativeInt | None = None
    worker_ms: Distribution
    command_ms: Distribution
    publication_ms: Distribution
    lock_ms: Distribution | None = None
    preparation_ms: Distribution | None = None
    postprocessing_ms: Distribution | None = None
    recent: list[CompletedAttestation] = Field(default_factory=list)


def valid_origin(origin: str) -> bool:
    try:
        url = urlsplit(origin)
        port = url.port
    except ValueError:
        return False
    return (
        url.scheme == "https"
        and url.hostname is not None
        and port in (None, 443)
        and url.username is None
        and url.password is None
        and url.path in ("", "/")
        and not url.query
        and not url.fragment
    )


class ResponseTooLargeError(ValueError):
    """The stats response exceeds the proxy's byte limit."""


async def fetch_stats(origin: str, token: str) -> Stats:
    async with (
        asyncio.timeout(5),
        httpx2.AsyncClient(timeout=3, follow_redirects=False, trust_env=False) as client,
        client.stream(
            "GET", f"{origin}/v1/attestations/stats", headers={"Authorization": f"Bearer {token}"}
        ) as response,
    ):
        response.raise_for_status()
        body = bytearray()
        async for chunk in response.aiter_bytes():
            if len(body) + len(chunk) > _MAX_BODY:
                raise ResponseTooLargeError
            body.extend(chunk)
    return Stats.model_validate_json(body)


def install_attestation_stats(app: FastAPI, admin: list[Dependency]) -> None:
    origin = _env.get(EnvKey.FORGE_ATTESTATION_STATS_ORIGIN, "").rstrip("/")
    token = _env.get(EnvKey.FORGE_ATTESTATION_STATS_READ_TOKEN, "")

    @app.get("/api/attestation-stats", dependencies=admin)
    async def stats() -> Stats:
        if not valid_origin(origin) or not token:
            raise HTTPException(503, "attestation statistics unavailable", _PRIVATE)
        try:
            result = await fetch_stats(origin, token)
        except (
            httpx2.HTTPError,
            httpx2.InvalidURL,
            TimeoutError,
            ValidationError,
            ResponseTooLargeError,
        ) as exc:
            raise HTTPException(503, "attestation statistics unavailable", _PRIVATE) from exc
        return result
