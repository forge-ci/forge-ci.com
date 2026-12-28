"""Operator-only policy proposals and audited Signal routing commands."""

import logging
from enum import Enum
from http import HTTPStatus
from typing import TYPE_CHECKING, Annotated, ClassVar

import httpx2
import jwt
from fastapi import Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, TypeAdapter, ValidationError

from forge_dash import _env, policy_pr
from forge_dash._env import EnvKey
from forge_dash.artifacts_client import (
    ArtifactsClient,
    ArtifactsNotConfiguredError,
    ArtifactsUpstreamError,
    JanitorSweepResult,
)
from forge_dash.git_ops_pool import SignalStatus
from forge_dash.viewer import PRIVATE

if TYPE_CHECKING:
    from pathlib import Path

    from fastapi import FastAPI

    from forge_dash.viewer import Viewer

_SIGNAL_TOGGLES = "https://signal.forge-ci.com/v2/toggles"
_SIGNAL_TOKENS = TypeAdapter(dict[str, str])
_MAX_REASON_BYTES = 500
_PAGE_SIZE = 100
_ops_audit = logging.getLogger("uvicorn.error.forge_dash.ops")
http_client = httpx2.AsyncClient


class JanitorSweepRequest(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid")

    dry_run: bool = True


class PolicyEdit(BaseModel):
    base: str = Field(pattern=r"^[a-f0-9]{40}$")
    source: str = Field(max_length=200_000)
    publish: bool = False


class ToggleKind(Enum):
    DRAIN = "drain"
    FORCE_HOSTED = "force_hosted"


class Toggle(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid")

    kind: ToggleKind
    reason: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
    expires_ms: int = Field(strict=True, gt=0, le=8_640_000_000_000_000)
    repo: str = Field(default="", pattern=r"^(?:[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+)?$", max_length=160)
    lane: str = Field(default="", pattern=r"^[a-z0-9-]*$", max_length=100)
    enabled: bool = True


class AuditEntry(Toggle):
    id: int
    actor: str
    active: bool
    created_ms: int


_AUDIT = TypeAdapter(list[AuditEntry])


def _field_error(field: str, message: str) -> HTTPException:
    return HTTPException(
        422, [policy_pr.FieldError(loc=["body", field], msg=message).model_dump()], PRIVATE
    )


def _github_failure(exc: Exception) -> HTTPException:
    if isinstance(exc, httpx2.HTTPStatusError) and exc.response.status_code in {401, 403, 404}:
        return HTTPException(503, "Check the GitHub App installation and repository permissions.")
    return HTTPException(502, "GitHub could not complete the policy request.")


def install_operator(  # noqa: C901, PLR0915
    app: "FastAPI",
    viewer: "Viewer",
    static_dir: "Path | None",
    artifacts: ArtifactsClient | None = None,
) -> None:
    operators = {value.strip() for value in _env.get(EnvKey.FORGE_OPERATOR_IDS, "").split(",")}
    tokens = _SIGNAL_TOKENS.validate_json(_env.get(EnvKey.FORGE_SIGNAL_OPERATOR_TOKENS, "{}"))
    if len(set(tokens.values())) != len(tokens):
        msg = "Signal operator credentials must be distinct"
        raise ValueError(msg)
    signal_status = SignalStatus()

    def operator(request: Request, response: Response) -> str:
        actor = viewer.account(request)
        if not actor or actor not in operators or "forge-ci" not in viewer.orgs(request):
            raise HTTPException(403, "Forge CI operator role required.", PRIVATE)
        if request.method == "POST":
            origin = f"{request.url.scheme}://{request.url.netloc}"
            if request.headers.get("origin") != origin:
                raise HTTPException(403, "Same-origin request required.", PRIVATE)
        response.headers.update(PRIVATE)
        return actor

    def signal_headers(actor: str) -> dict[str, str]:
        token = tokens.get(actor)
        if not token:
            raise HTTPException(
                503, "No Signal routing credential is configured for this operator."
            )
        return {"Authorization": f"Bearer {token}"}

    @app.get("/api/operator/access", status_code=204, dependencies=[Depends(operator)])
    async def access() -> None:
        pass

    @app.get("/v2/operator", dependencies=[Depends(operator)], response_model=None)
    async def page() -> FileResponse:
        if static_dir is None:
            raise HTTPException(404)
        return FileResponse(static_dir / "operator.html", headers=PRIVATE)

    @app.get("/api/operator/policy", dependencies=[Depends(operator)])
    async def policy() -> dict[str, object]:
        try:
            async with http_client(timeout=10) as client:
                headers = await policy_pr.app_headers(client)
                base = await policy_pr.main_sha(client, headers)
                source, _ = await policy_pr.load_policy(client, headers, base)
                expected = policy_pr.policy_hash(policy_pr.parse_policy(source))
                return {
                    "base": base,
                    "source": source,
                    "expected_hash": expected,
                    "signal_hash": await signal_status.policy_hash(),
                }
        except (httpx2.HTTPError, jwt.PyJWTError, ValidationError) as exc:
            raise _github_failure(exc) from exc

    @app.post("/api/operator/policy")
    async def edit(edit: PolicyEdit, actor: Annotated[str, Depends(operator)]) -> dict[str, str]:
        source = edit.source if edit.source.endswith("\n") else edit.source + "\n"
        doc = policy_pr.parse_policy(source)
        try:
            async with http_client(timeout=15) as client:
                headers = await policy_pr.app_headers(client)
                base = await policy_pr.main_sha(client, headers)
                if base != edit.base:
                    raise HTTPException(409, "Policy changed on GitHub. Reload before editing.")
                original, schema = await policy_pr.load_policy(client, headers, base)
                policy_pr.validate_policy(doc, schema)
                diff = policy_pr.policy_diff(original, source)
                if not diff:
                    raise HTTPException(422, "The policy has no changes.")
                if not edit.publish:
                    return {"diff": diff}
                pr = await policy_pr.propose_policy(client, headers, base, source, actor)
                return {"diff": diff, "url": pr.html_url}
        except (httpx2.HTTPError, jwt.PyJWTError, ValidationError) as exc:
            raise _github_failure(exc) from exc

    @app.get("/api/operator/toggles")
    async def toggles(
        actor: Annotated[str, Depends(operator)], before: Annotated[int | None, Query(gt=0)] = None
    ) -> dict[str, object]:
        try:
            async with http_client(timeout=10) as client:
                result = await client.get(
                    _SIGNAL_TOGGLES,
                    headers=signal_headers(actor),
                    params={"before": before} if before is not None else None,
                )
                result.raise_for_status()
                entries = _AUDIT.validate_json(result.content)
                return {
                    "entries": entries,
                    "next_before": entries[-1].id if len(entries) == _PAGE_SIZE else None,
                }
        except (httpx2.HTTPError, ValidationError) as exc:
            raise HTTPException(502, "Signal routing audit is unavailable.") from exc

    @app.post("/api/operator/toggles", status_code=201)
    async def set_toggle(toggle: Toggle, actor: Annotated[str, Depends(operator)]) -> AuditEntry:
        if len(toggle.reason.encode()) > _MAX_REASON_BYTES:
            msg = "reason"
            raise _field_error(msg, "Enter a reason of at most 500 bytes.")
        if toggle.expires_ms <= int(viewer.clock() * 1000):
            msg = "expires_ms"
            raise _field_error(msg, "Choose a future expiry.")
        has_scope = bool(toggle.repo or toggle.lane)
        if toggle.kind is ToggleKind.DRAIN and has_scope:
            msg = "repo"
            raise _field_error(msg, "Fleet drain applies to all repos and lanes.")
        if toggle.kind is ToggleKind.FORCE_HOSTED and not has_scope:
            msg = "repo"
            raise _field_error(msg, "Enter a repository, a lane, or both.")
        try:
            async with http_client(timeout=10) as client:
                result = await client.post(
                    _SIGNAL_TOGGLES,
                    headers=signal_headers(actor),
                    json=toggle.model_dump(mode="json"),
                )
                if result.status_code == HTTPStatus.BAD_REQUEST:
                    msg = "repo"
                    raise _field_error(msg, "Signal rejected the repository, lane, or expiry.")
                result.raise_for_status()
                return AuditEntry.model_validate_json(result.content)
        except (httpx2.HTTPError, ValidationError) as exc:
            raise HTTPException(502, "Signal could not record the routing command.") from exc

    @app.post("/api/operator/artifacts/janitor")
    async def artifact_janitor(
        sweep: JanitorSweepRequest, actor: Annotated[str, Depends(operator)]
    ) -> JanitorSweepResult:
        if artifacts is None:
            raise HTTPException(503, "Artifact cache janitor is not configured.")
        try:
            result = await artifacts.trigger_janitor_sweep(dry_run=sweep.dry_run)
        except ArtifactsNotConfiguredError as exc:
            raise HTTPException(503, str(exc)) from exc
        except ArtifactsUpstreamError as exc:
            raise HTTPException(502, str(exc)) from exc
        _ops_audit.warning(
            "artifact_janitor_sweep actor=github:%s dry_run=%s scanned=%d expired=%d evicted=%d",
            actor,
            sweep.dry_run,
            result.r2_objects_scanned,
            result.r2_expired_deleted,
            result.r2_budget_evicted,
        )
        return result
