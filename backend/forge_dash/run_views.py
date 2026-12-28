"""Same-origin access to Signal's organization-scoped, read-only feed."""

from __future__ import annotations

import asyncio
import json
import math
import re
from typing import TYPE_CHECKING, ClassVar, cast

import httpx2
from fastapi import HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, ValidationError

from forge_dash.browser_login import redirect
from forge_dash.viewer import PRIVATE

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Callable
    from pathlib import Path

    from fastapi import FastAPI

    from forge_dash.viewer import Viewer

_RESOURCE = re.compile(r"events|orgs/[\w-]+/repos(?:/[\w.-]+)?|runs/\d+|jobs/\d+(?:/log)?")
_ARTIFACT_MARKER = "[forge-artifact]"
_ARTIFACT_MARKER_BYTES = b"[forge-artifact]"
_KV_PATTERN = re.compile(r'([a-zA-Z0-9_]+)=(?:"([^"]*)"|(\S+))')


http_client = httpx2.AsyncClient

# How long an event stream waits for Signal's response headers before it starts
# answering anyway. Signal sends them with its first event or heartbeat, which
# can be 15 seconds away when an organization is idle.
upstream_grace_seconds = 0.5


class SignalStreamError(RuntimeError):
    """Signal refused an event stream after the response to the browser had begun."""


class ArtifactTransfer(BaseModel):
    mode: str
    key: str | None = None
    handoff_ms: float | None = None
    bytes: int | None = None
    sha256_ok: bool | None = None
    action: str | None = None
    status: str | None = None


class _RawTransferFields(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="ignore", frozen=True)

    mode: str | None = None
    key: str | None = None
    bytes: str | None = None
    size_bytes: str | None = None
    handoff_ms: str | None = None
    sha256_ok: str | None = None
    action: str | None = None
    status: str | None = None


class _LogChunk(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="ignore", frozen=True)

    data: object = None


class _LogPayload(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="allow")

    chunks: object = None
    artifact_transfers: list[ArtifactTransfer] | None = None


class _SnapshotEnvelope(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(frozen=True)

    seq: str | None
    state: object


class _RawJsonObject(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="allow", frozen=True)


def _parse_non_negative_float(raw: str) -> float | None:
    try:
        value = float(raw)
    except ValueError:
        return None
    if not math.isfinite(value) or value < 0:
        return None
    return value


def _parse_non_negative_int(raw: str) -> int | None:
    if not raw.isascii() or not raw.isdecimal():
        return None
    return int(raw)


def _parse_bool(raw: str) -> bool | None:
    lowered = raw.lower()
    if lowered == "true":
        return True
    if lowered == "false":
        return False
    return None


def parse_artifact_transfer_line(line: str) -> ArtifactTransfer | None:
    """Parse one structured ``[forge-artifact]`` telemetry line if present."""
    marker_idx = line.find(_ARTIFACT_MARKER)
    if marker_idx < 0:
        return None
    tail = line[marker_idx + len(_ARTIFACT_MARKER) :].strip()
    if not tail:
        return None
    raw_fields: dict[str, str] = {}
    for match in _KV_PATTERN.finditer(tail):
        key = match.group(1)
        value = match.group(2) if match.group(2) is not None else match.group(3)
        raw_fields[key] = value
    kv = _RawTransferFields.model_validate(raw_fields)
    if not kv.mode:
        return None
    raw_bytes = kv.bytes or kv.size_bytes
    return ArtifactTransfer(
        mode=kv.mode,
        key=kv.key,
        handoff_ms=_parse_non_negative_float(kv.handoff_ms) if kv.handoff_ms is not None else None,
        bytes=_parse_non_negative_int(raw_bytes) if raw_bytes is not None else None,
        sha256_ok=_parse_bool(kv.sha256_ok) if kv.sha256_ok is not None else None,
        action=kv.action,
        status=kv.status,
    )


def parse_artifact_transfers(text: str) -> list[ArtifactTransfer]:
    """Parse all ``[forge-artifact]`` telemetry lines in a block of job logs."""
    if _ARTIFACT_MARKER not in text:
        return []
    transfers: list[ArtifactTransfer] = []
    for line in text.splitlines():
        parsed = parse_artifact_transfer_line(line)
        if parsed is not None:
            transfers.append(parsed)
    return transfers


def _extract_transfers_from_chunks(chunks_obj: object) -> list[ArtifactTransfer]:
    if not isinstance(chunks_obj, list):
        return []
    parts: list[str] = []
    for raw_chunk in cast("list[object]", chunks_obj):
        if isinstance(raw_chunk, dict):
            chunk = _LogChunk.model_validate(raw_chunk)
            if isinstance(chunk.data, str):
                parts.append(chunk.data)
    if not parts:
        return []
    return parse_artifact_transfers("".join(parts))


def extract_artifact_transfers_from_log_payload(payload: object) -> list[ArtifactTransfer]:
    """Extract structured artifact transfers from a Signal job log JSON payload."""
    if not isinstance(payload, dict):
        return []
    try:
        parsed = _LogPayload.model_validate(payload)
    except ValidationError:
        return []
    return _extract_transfers_from_chunks(parsed.chunks)


def augment_log_response_with_transfers(raw_body: bytes) -> bytes:
    """Attach optional ``artifact_transfers`` when stored log chunks include telemetry."""
    if _ARTIFACT_MARKER_BYTES not in raw_body:
        return raw_body
    try:
        payload = _LogPayload.model_validate_json(raw_body)
    except ValidationError:
        return raw_body
    if "artifact_transfers" in payload.model_fields_set:
        return raw_body
    transfers = _extract_transfers_from_chunks(payload.chunks)
    if not transfers:
        return raw_body
    updated = payload.model_copy(update={"artifact_transfers": transfers})
    return updated.model_dump_json(exclude_none=True).encode("utf-8")


async def _snapshot_frame(
    client: httpx2.AsyncClient, token: str, resource: str, after: str | None
) -> bytes:
    response = await client.get(
        f"https://signal.forge-ci.com/v2/{resource}",
        params={} if after is None else {"after": after},
        headers={"Authorization": f"Bearer {token}"},
    )
    if not response.is_success:
        raise HTTPException(response.status_code, "Signal snapshot unavailable", PRIVATE)
    payload = _RawJsonObject.model_validate_json(response.content)
    envelope = _SnapshotEnvelope(seq=response.headers.get("x-event-id"), state=payload)
    data = json.dumps(envelope.model_dump(mode="json"))
    # The snapshot cursor versions the projection; the ledger cursor still tracks
    # delivered activity (including log and step events outside the projection).
    return f"event: snapshot\ndata: {data}\n\n".encode()


def _early_events(
    client: httpx2.AsyncClient, first: bytes, opening: asyncio.Task[httpx2.Response]
) -> StreamingResponse:
    """Answer with the snapshot now and attach Signal's stream once it starts.

    The status is already sent, so a refusal from Signal cannot be passed on.
    It breaks the connection instead: the browser sees a failed stream, not an
    empty one, and reconnects or reports the failure as it does for any drop.
    """

    async def body() -> AsyncIterator[bytes]:
        try:
            yield first
            upstream = await opening
            if not upstream.is_success:
                raise SignalStreamError(upstream.status_code)
            async for chunk in upstream.aiter_bytes():
                yield chunk
        finally:
            opening.cancel()
            await client.aclose()

    return StreamingResponse(
        body(),
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
        media_type="text/event-stream",
    )


async def _relay(
    client: httpx2.AsyncClient, upstream: httpx2.Response, resource: str, first: bytes | None
) -> Response:
    """Pass Signal's answer on: its status, its cursor and its body, after `first`."""
    outgoing = {"Cache-Control": "no-store", "X-Accel-Buffering": "no"}
    if cursor := upstream.headers.get("x-event-id"):
        outgoing["X-Event-ID"] = cursor
    if not upstream.is_success:
        await client.aclose()
        return Response(status_code=upstream.status_code, headers=outgoing)

    if resource.endswith("/log"):
        try:
            raw_body = await upstream.aread()
        finally:
            await client.aclose()
        return Response(
            content=augment_log_response_with_transfers(raw_body),
            headers=outgoing,
            media_type="application/json",
        )

    async def body() -> AsyncIterator[bytes]:
        try:
            if first is not None:
                yield first
            async for chunk in upstream.aiter_bytes():
                yield chunk
        finally:
            await client.aclose()

    return StreamingResponse(
        body(),
        headers=outgoing,
        media_type="text/event-stream" if resource == "events" else "application/json",
    )


async def signal(
    request: Request, resource: str, token: str, snapshot: str | None = None
) -> Response:
    headers = {"Authorization": f"Bearer {token}"}
    if cursor := request.headers.get("last-event-id"):
        headers["Last-Event-ID"] = cursor
    client = http_client(timeout=45)
    try:
        first = (
            await _snapshot_frame(client, token, snapshot, request.query_params.get("after"))
            if snapshot is not None
            else None
        )
        opening = asyncio.ensure_future(
            client.send(
                client.build_request(
                    "GET",
                    f"https://signal.forge-ci.com/v2/{resource}",
                    params=request.query_params if snapshot is None else None,
                    headers=headers,
                ),
                stream=True,
            )
        )
        if first is not None:
            await asyncio.wait({opening}, timeout=upstream_grace_seconds)
            if not opening.done():
                return _early_events(client, first, opening)
        upstream = await opening
    except (httpx2.HTTPError, ValidationError):
        await client.aclose()
        return Response(status_code=502, headers=PRIVATE)
    except HTTPException:
        await client.aclose()
        raise
    return await _relay(client, upstream, resource, first)


def _authorize_read(org: str, resource: str, orgs: list[str]) -> None:
    """Raise unless `orgs`, the caller's organizations, cover this read."""
    if not orgs:
        raise HTTPException(401, "Sign in required", PRIVATE)
    if org not in orgs:
        raise HTTPException(403, "Organization access denied", PRIVATE)
    if not _RESOURCE.fullmatch(resource) or any(
        part in {".", ".."} for part in resource.split("/")
    ):
        raise HTTPException(404, "Unknown Signal resource", PRIVATE)
    if resource.startswith("orgs/") and resource.split("/")[1] != org:
        raise HTTPException(403, "Organization access denied", PRIVATE)


def install_run_views(
    app: FastAPI,
    static_dir: Path | None,
    viewer: Viewer,
    is_admin: Callable[[Request], bool] = lambda _request: False,
) -> None:
    """Serve the run explorer and its read-only Signal proxy.

    A viewer session reads the organizations it belongs to. The dashboard admin
    key reads every organization the server holds a reader token for, so an
    operator or an agent can check `/v2` without a GitHub sign-in. Every route
    here is a GET; the admin key gains no write access.
    """

    def readable(request: Request) -> list[str]:
        return viewer.orgs(request) or (sorted(viewer.readers) if is_admin(request) else [])

    @app.get("/api/run-views/orgs")
    async def organizations(request: Request) -> Response:
        orgs = readable(request)
        if not orgs:
            return Response(status_code=401, headers=PRIVATE)
        return JSONResponse(orgs, headers=PRIVATE)

    @app.get("/api/run-views/{org}/{resource:path}")
    async def proxy(request: Request, org: str, resource: str) -> Response:
        _authorize_read(org, resource, readable(request))
        token = viewer.readers[org]
        snapshot = (
            request.query_params.get("snapshot", f"orgs/{org}/repos")
            if resource == "events"
            else None
        )
        if (
            snapshot is not None
            and snapshot != f"orgs/{org}/repos"
            and re.fullmatch(r"jobs/[1-9][0-9]*", snapshot) is None
        ):
            raise HTTPException(404, "Unknown Signal snapshot", PRIVATE)
        return await signal(request, resource, token, snapshot)

    if static_dir is not None:

        @app.get("/v2")
        @app.get("/v2/{path:path}")
        async def run_explorer(request: Request, path: str = "") -> Response:
            orgs = readable(request)
            if not orgs:
                return redirect("/viewer/login")
            if path and path.split("/", maxsplit=1)[0] not in orgs:
                return Response(status_code=403, headers=PRIVATE)
            return FileResponse(static_dir / "v2.html", headers=PRIVATE)
