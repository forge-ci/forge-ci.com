"""Same-origin access to Signal's organization-scoped, read-only feed."""

from __future__ import annotations

import asyncio
import json
import math
import re
from typing import TYPE_CHECKING, cast

import httpx2
from fastapi import HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, TypeAdapter, ValidationError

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
_JSON_OBJECT = TypeAdapter(dict[str, object])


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
    fields: dict[str, str] = {}
    for match in _KV_PATTERN.finditer(tail):
        key = match.group(1)
        value = match.group(2) if match.group(2) is not None else match.group(3)
        fields[key] = value
    mode = fields.get("mode")
    if not mode:
        return None
    raw_bytes = fields.get("bytes") or fields.get("size_bytes")
    raw_handoff = fields.get("handoff_ms")
    raw_sha = fields.get("sha256_ok")
    return ArtifactTransfer(
        mode=mode,
        key=fields.get("key"),
        handoff_ms=_parse_non_negative_float(raw_handoff) if raw_handoff is not None else None,
        bytes=_parse_non_negative_int(raw_bytes) if raw_bytes is not None else None,
        sha256_ok=_parse_bool(raw_sha) if raw_sha is not None else None,
        action=fields.get("action"),
        status=fields.get("status"),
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


def extract_artifact_transfers_from_log_payload(payload: object) -> list[ArtifactTransfer]:
    """Extract structured artifact transfers from a Signal job log JSON payload."""
    if not isinstance(payload, dict):
        return []
    payload_dict = cast("dict[object, object]", payload)
    chunks_obj = payload_dict.get("chunks")
    if not isinstance(chunks_obj, list):
        return []
    chunks = cast("list[object]", chunks_obj)
    parts: list[str] = []
    for chunk in chunks:
        if isinstance(chunk, dict):
            chunk_dict = cast("dict[object, object]", chunk)
            data = chunk_dict.get("data")
            if isinstance(data, str):
                parts.append(data)
    if not parts:
        return []
    return parse_artifact_transfers("".join(parts))


def augment_log_response_with_transfers(raw_body: bytes) -> bytes:
    """Attach optional ``artifact_transfers`` when stored log chunks include telemetry."""
    if _ARTIFACT_MARKER_BYTES not in raw_body:
        return raw_body
    try:
        payload = _JSON_OBJECT.validate_json(raw_body)
    except ValidationError:
        return raw_body
    if "artifact_transfers" in payload:
        return raw_body
    transfers = extract_artifact_transfers_from_log_payload(payload)
    if not transfers:
        return raw_body
    payload["artifact_transfers"] = [item.model_dump(exclude_none=True) for item in transfers]
    return json.dumps(payload, separators=(",", ":")).encode("utf-8")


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
    payload = _JSON_OBJECT.validate_json(response.content)
    data = json.dumps({"seq": response.headers.get("x-event-id"), "state": payload})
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
