"""Same-origin access to Signal's organization-scoped, read-only feed."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

import httpx2
from fastapi import HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse

from forge_dash.browser_login import redirect
from forge_dash.viewer import PRIVATE

if TYPE_CHECKING:
    from collections.abc import AsyncIterator
    from pathlib import Path

    from fastapi import FastAPI

    from forge_dash.viewer import Viewer

_RESOURCE = re.compile(r"events|orgs/[\w-]+/repos(?:/[\w.-]+)?|runs/\d+|jobs/\d+(?:/log)?")


http_client = httpx2.AsyncClient


async def signal(request: Request, resource: str, token: str) -> Response:
    headers = {"Authorization": f"Bearer {token}"}
    if cursor := request.headers.get("last-event-id"):
        headers["Last-Event-ID"] = cursor
    client = http_client(timeout=45)
    try:
        upstream = await client.send(
            client.build_request(
                "GET",
                f"https://signal.forge-ci.com/v2/{resource}",
                params=request.query_params,
                headers=headers,
            ),
            stream=True,
        )
    except httpx2.HTTPError:
        await client.aclose()
        return Response(status_code=502, headers=PRIVATE)
    outgoing = {"Cache-Control": "no-store", "X-Accel-Buffering": "no"}
    if cursor := upstream.headers.get("x-event-id"):
        outgoing["X-Event-ID"] = cursor
    if not upstream.is_success:
        await client.aclose()
        return Response(status_code=upstream.status_code, headers=outgoing)

    async def body() -> AsyncIterator[bytes]:
        try:
            async for chunk in upstream.aiter_bytes():
                yield chunk
        finally:
            await client.aclose()

    return StreamingResponse(
        body(),
        headers=outgoing,
        media_type="text/event-stream" if resource == "events" else "application/json",
    )


def _reader_token(request: Request, org: str, resource: str, viewer: Viewer) -> str:
    orgs = viewer.orgs(request)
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
    return viewer.readers[org]


def install_run_views(app: FastAPI, static_dir: Path | None, viewer: Viewer) -> None:
    @app.get("/api/run-views/orgs")
    async def organizations(request: Request) -> Response:
        orgs = viewer.orgs(request)
        if not orgs:
            return Response(status_code=401, headers=PRIVATE)
        return JSONResponse(orgs, headers=PRIVATE)

    @app.get("/api/run-views/{org}/{resource:path}")
    async def proxy(request: Request, org: str, resource: str) -> Response:
        return await signal(request, resource, _reader_token(request, org, resource, viewer))

    if static_dir is not None:

        @app.get("/v2")
        @app.get("/v2/{path:path}")
        async def run_explorer(request: Request, path: str = "") -> Response:
            orgs = viewer.orgs(request)
            if not orgs:
                return redirect("/viewer/login")
            if path and path.split("/", maxsplit=1)[0] not in orgs:
                return Response(status_code=403, headers=PRIVATE)
            return FileResponse(static_dir / "v2.html", headers=PRIVATE)
