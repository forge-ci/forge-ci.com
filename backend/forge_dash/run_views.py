"""Same-origin access to Signal's organization-scoped, read-only feed."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

import httpx2
from fastapi import Request, Response
from fastapi.responses import FileResponse, StreamingResponse

if TYPE_CHECKING:
    from collections.abc import AsyncIterator
    from pathlib import Path

    from fastapi import FastAPI

_RESOURCE = re.compile(r"events|orgs/[\w-]+/repos(?:/[\w.-]+)?|runs/\d+|jobs/\d+(?:/log)?")


_MAX_AUTHORIZATION_LENGTH = 1024


async def signal(request: Request, resource: str) -> Response:
    if not _RESOURCE.fullmatch(resource) or any(
        part in {".", ".."} for part in resource.split("/")
    ):
        return Response(status_code=404)
    token = request.headers.get("authorization", "")
    if not token.startswith("Bearer ") or len(token) > _MAX_AUTHORIZATION_LENGTH:
        return Response(status_code=401)
    headers = {"Authorization": token}
    if cursor := request.headers.get("last-event-id"):
        headers["Last-Event-ID"] = cursor
    client = httpx2.AsyncClient(timeout=45)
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
        return Response(status_code=502)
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


def install_run_views(app: FastAPI, static_dir: Path | None) -> None:
    app.get("/api/run-views/{resource:path}")(signal)
    if static_dir is not None:

        @app.get("/v2")
        @app.get("/v2/{path:path}")
        async def run_explorer() -> FileResponse:
            return FileResponse(static_dir / "v2.html")
