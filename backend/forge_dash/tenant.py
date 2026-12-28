"""Tenant console and the Signal tenant API boundary."""

import hmac
import re
import secrets
from http import HTTPStatus
from typing import TYPE_CHECKING, Annotated
from urllib.parse import urlencode

import httpx2
from fastapi import Depends, HTTPException, Path, Query, Request, Response
from fastapi.responses import FileResponse, RedirectResponse
from pydantic import BaseModel, Field, TypeAdapter, ValidationError

from forge_dash import _env
from forge_dash._env import EnvKey
from forge_dash.browser_login import redirect
from forge_dash.viewer import PRIVATE

if TYPE_CHECKING:
    from pathlib import Path as FilePath

    from fastapi import FastAPI

    from forge_dash.viewer import Viewer

http_client = httpx2.AsyncClient
_SIGNAL = "https://signal.forge-ci.com/v2/orgs"
_INSTALL_COOKIE = "__Host-forge-install"
_INSTALL_TTL = 600
_Identifier = Annotated[str, Path(pattern=re.compile(r"^(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,100}$"))]


class Repository(BaseModel):
    name: str
    enabled: bool
    labels: list[str]
    minutes: float = Field(ge=0)
    cache_bytes: int = Field(ge=0)
    latest_run_id: int | None = Field(default=None, gt=0)
    latest_job_id: int | None = Field(default=None, gt=0)


class Scope(BaseModel):
    id: str
    repositories: list[str]
    bytes: int = Field(ge=0)
    quota_bytes: int = Field(ge=0)


class Snapshot(BaseModel):
    installation_id: int | None = Field(gt=0)
    repositories: list[Repository]
    scopes: list[Scope]
    period: str


class Console(Snapshot):
    owner: bool
    install_available: bool


class Enable(BaseModel):
    enabled: bool = Field(strict=True)


class Reset(BaseModel):
    confirmation: str = Field(max_length=100)


class Audit(BaseModel):
    id: str
    actor: str
    scope: str


async def signal(
    org: str,
    token: str,
    method: str = "GET",
    suffix: str = "",
    payload: dict[str, str | bool | int] | None = None,
) -> httpx2.Response:
    try:
        async with http_client(timeout=10) as client:
            result = await client.request(
                method,
                f"{_SIGNAL}/{org}/tenant{suffix}",
                headers={"Authorization": f"Bearer {token}"},
                json=payload,
            )
            if result.status_code in {HTTPStatus.FORBIDDEN, HTTPStatus.NOT_FOUND} and suffix:
                raise HTTPException(404, "Tenant resource not found", PRIVATE)
            if result.status_code in {HTTPStatus.NOT_FOUND, HTTPStatus.NOT_IMPLEMENTED}:
                raise HTTPException(503, "Signal tenant API is unavailable", PRIVATE)
            result.raise_for_status()
    except httpx2.HTTPError as exc:
        raise HTTPException(502, "Signal tenant request failed", PRIVATE) from exc
    return result


def install_tenant(app: "FastAPI", viewer: "Viewer", static_dir: "FilePath | None") -> None:  # noqa: C901, PLR0915
    slug = _env.get(EnvKey.FORGE_TENANT_APP_SLUG, "")
    tokens = TypeAdapter(dict[str, str]).validate_json(
        _env.get(EnvKey.FORGE_SIGNAL_TENANT_WRITE_TOKENS, "{}")
    )
    credentials = [*viewer.readers.values(), *tokens.values()]
    if len(set(credentials)) != len(credentials):
        msg = "Signal tenant writer tokens must be distinct from each other and reader tokens"
        raise ValueError(msg)

    def access(request: Request, response: Response, org: str) -> str:
        if org not in viewer.orgs(request):
            raise HTTPException(403, "Organization access denied", PRIVATE)
        response.headers.update(PRIVATE)
        return org

    def authorize(request: Request, org: str) -> str:
        if not viewer.owns(request, org):
            raise HTTPException(403, "Organization owner required", PRIVATE)
        if org not in tokens:
            raise HTTPException(503, "Signal tenant writes are unavailable", PRIVATE)
        return viewer.account(request)

    def owner(request: Request, org: Annotated[str, Depends(access)]) -> str:
        if request.method == "POST" and request.headers.get("origin") != (
            f"{request.url.scheme}://{request.url.netloc}"
        ):
            raise HTTPException(403, "Same-origin request required", PRIVATE)
        return authorize(request, org)

    @app.get("/api/tenant/orgs")
    async def organizations(request: Request, response: Response) -> list[str]:
        response.headers.update(PRIVATE)
        return viewer.orgs(request)

    @app.get("/api/tenant/{org}/console")
    async def console(request: Request, org: Annotated[str, Depends(access)]) -> Console:
        result = await signal(org, viewer.readers[org])
        try:
            snapshot = Snapshot.model_validate_json(result.content)
        except ValidationError as exc:
            raise HTTPException(502, "Invalid Signal tenant snapshot", PRIVATE) from exc
        return Console(
            installation_id=snapshot.installation_id,
            repositories=snapshot.repositories,
            scopes=snapshot.scopes,
            period=snapshot.period,
            owner=viewer.owns(request, org) and org in tokens,
            install_available=bool(re.fullmatch(r"[a-zA-Z0-9-]+", slug)),
        )

    @app.get("/api/tenant/{org}/install")
    async def begin(org: str, actor: Annotated[str, Depends(owner)]) -> RedirectResponse:
        if not re.fullmatch(r"[a-zA-Z0-9-]+", slug):
            raise HTTPException(503, "GitHub App install is unavailable", PRIVATE)
        state = secrets.token_urlsafe(32)
        query = urlencode({"state": state})
        response = redirect(f"https://github.com/apps/{slug}/installations/new?{query}")
        response.set_cookie(
            _INSTALL_COOKIE,
            viewer.seal("tenant-install", f"{org}:{actor}:{state}", _INSTALL_TTL),
            max_age=_INSTALL_TTL,
            secure=True,
            httponly=True,
        )
        return response

    @app.get("/tenant/install/callback")
    async def finish(
        request: Request,
        installation_id: Annotated[int, Query(gt=0)],
        state: Annotated[str, Query(min_length=1, max_length=128)],
    ) -> RedirectResponse:
        pending = viewer.unseal("tenant-install", request.cookies.get(_INSTALL_COOKIE, ""))
        org, _, value = pending.partition(":")
        expected_actor, _, expected_state = value.partition(":")
        if (
            org not in viewer.orgs(request)
            or expected_actor != viewer.account(request)
            or not hmac.compare_digest(state.encode(), expected_state.encode())
        ):
            raise HTTPException(400, "Invalid or expired GitHub installation state", PRIVATE)
        actor = authorize(request, org)
        await signal(
            org,
            tokens[org],
            "POST",
            "/installation",
            {"installation_id": installation_id, "actor": f"github:{actor}"},
        )
        response = redirect("/tenant?" + urlencode({"org": org}))
        response.delete_cookie(_INSTALL_COOKIE, secure=True, httponly=True)
        return response

    @app.post("/api/tenant/{org}/repos/{repo}", status_code=204)
    async def enable(
        org: str, repo: _Identifier, change: Enable, actor: Annotated[str, Depends(owner)]
    ) -> None:
        await signal(
            org,
            tokens[org],
            "PUT",
            f"/repos/{repo}",
            {"enabled": change.enabled, "actor": f"github:{actor}"},
        )

    @app.post("/api/tenant/{org}/scopes/{scope}/reset")
    async def reset(
        org: str, scope: _Identifier, change: Reset, actor: Annotated[str, Depends(owner)]
    ) -> Audit:
        if change.confirmation != scope:
            raise HTTPException(422, "Enter the scope ID to confirm the reset", PRIVATE)
        result = await signal(
            org,
            tokens[org],
            "POST",
            f"/scopes/{scope}/reset",
            {"confirmation": change.confirmation, "actor": f"github:{actor}"},
        )
        try:
            audit = Audit.model_validate_json(result.content)
        except ValidationError as exc:
            raise HTTPException(502, "Invalid Signal reset audit entry", PRIVATE) from exc
        if not audit.id or audit.scope != scope or audit.actor != f"github:{actor}":
            raise HTTPException(502, "Invalid Signal reset audit entry", PRIVATE)
        return audit

    if static_dir is not None:

        @app.get("/tenant")
        async def page(request: Request) -> Response:
            orgs = viewer.orgs(request)
            if not orgs:
                return redirect("/viewer/login")
            if request.query_params.get("org", orgs[0]) not in orgs:
                raise HTTPException(403, "Organization access denied", PRIVATE)
            return FileResponse(static_dir / "tenant.html", headers=PRIVATE)
