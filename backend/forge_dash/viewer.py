"""GitHub OAuth and replica-independent viewer sessions."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import logging
import re
import secrets
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Self
from urllib.parse import urlencode

import httpx2
from fastapi import HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from pydantic import BaseModel, TypeAdapter, ValidationError

from forge_dash import _env
from forge_dash._env import EnvKey
from forge_dash.browser_login import redirect

if TYPE_CHECKING:
    from collections.abc import Callable

    from fastapi import FastAPI

SESSION_COOKIE = "__Host-forge-viewer"
OWNER_COOKIE = "__Host-forge-viewer-owner"
_STATE_COOKIE = "__Host-forge-viewer-state"
_CALLBACK = "https://forge-ci.com/viewer/callback"


@dataclass(frozen=True)
class ViewerCookies:
    state_ttl_s: int = 600
    session_ttl_s: int = 3600
    min_key_bytes: int = 32
    max_length: int = 4096


VIEWER_COOKIES = ViewerCookies()

PRIVATE = {"Cache-Control": "private, no-store"}
_ORG = re.compile(r"[a-z0-9][a-z0-9-]{0,38}")
_READERS = TypeAdapter(dict[str, str])
_MAX_ORGS = 64
_LOGGER = logging.getLogger(__name__)
_CLIENT_ID_ENV = EnvKey.FORGE_VIEWER_GITHUB_CLIENT_ID
_CLIENT_SECRET_ENV = EnvKey.FORGE_VIEWER_GITHUB_CLIENT_SECRET
_SESSION_KEY_ENV = EnvKey.FORGE_VIEWER_SESSION_KEY
_READERS_ENV = EnvKey.FORGE_SIGNAL_READER_TOKENS
_UNAVAILABLE_PAGE = """<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Viewer sign-in unavailable · Forge CI</title>
<main>
  <h1>GitHub viewer sign-in is unavailable</h1>
  <p>Contact your Forge CI administrator if you need access to the run viewer.</p>
  <p><a href="/">Return to Forge CI</a></p>
</main>
</html>
"""


class GitHubToken(BaseModel):
    access_token: str


class GitHubAccount(BaseModel):
    id: int


class Membership(BaseModel):
    state: str
    role: str = "member"


@dataclass(frozen=True)
class Viewer:
    clock: Callable[[], float]
    client_id: str
    client_secret: str = field(repr=False)
    key: bytes = field(repr=False)
    readers: dict[str, str] = field(repr=False)

    @classmethod
    def from_env(cls, clock: Callable[[], float]) -> Self:
        try:
            readers = _READERS.validate_json(_env.get(_READERS_ENV, "{}"))
        except ValidationError:
            msg = "FORGE_SIGNAL_READER_TOKENS must be a JSON object of org names and tokens"
            raise ValueError(msg) from None
        if (
            len(readers) > _MAX_ORGS
            or len(set(readers.values())) != len(readers)
            or any(
                not _ORG.fullmatch(org) or not re.fullmatch(r"[!-~]+", token)
                for org, token in readers.items()
            )
        ):
            msg = "FORGE_SIGNAL_READER_TOKENS must map lowercase org names to reader tokens"
            raise ValueError(msg)
        return cls(
            clock,
            _env.get(_CLIENT_ID_ENV, ""),
            _env.get(_CLIENT_SECRET_ENV, ""),
            _env.get(_SESSION_KEY_ENV, "").encode(),
            readers,
        )

    def seal(self, purpose: str, value: str, ttl: int) -> str:
        payload = f"{int(self.clock()) + ttl}:{value}"
        signature = hmac.digest(self.key, f"{purpose}:{payload}".encode(), "sha256").hex()
        return f"{payload}.{signature}"

    def unseal(self, purpose: str, cookie: str) -> str:
        if len(self.key) < VIEWER_COOKIES.min_key_bytes or len(cookie) > VIEWER_COOKIES.max_length:
            return ""
        payload, _, signature = cookie.rpartition(".")
        expiry, _, value = payload.partition(":")
        expected = hmac.digest(self.key, f"{purpose}:{payload}".encode(), "sha256").hex()
        if not hmac.compare_digest(signature.encode(), expected.encode()):
            return ""
        return value if expiry.isdecimal() and int(expiry) > self.clock() else ""

    def orgs(self, request: Request) -> list[str]:
        value = self.unseal("viewer", request.cookies.get(SESSION_COOKIE, ""))
        return sorted(set(value.rsplit(":", 1)[-1].split(",")).intersection(self.readers))

    def account(self, request: Request) -> str:
        value = self.unseal("viewer", request.cookies.get(SESSION_COOKIE, ""))
        account, separator, _ = value.partition(":")
        return account if separator and account.isascii() and account.isdecimal() else ""

    def owns(self, request: Request, org: str) -> bool:
        value = self.unseal("viewer-owner", request.cookies.get(OWNER_COOKIE, ""))
        actor, _, orgs = value.partition(":")
        return bool(actor and actor == self.account(request) and org in orgs.split(","))

    async def begin(self, request: Request) -> HTMLResponse | RedirectResponse:
        if request.url.hostname == "www.forge-ci.com":
            return redirect("https://forge-ci.com/viewer/login")
        if self.orgs(request):
            return redirect("/v2")
        unavailable = [
            key.value
            for key, usable in (
                (_CLIENT_ID_ENV, bool(self.client_id)),
                (_CLIENT_SECRET_ENV, bool(self.client_secret)),
                (_SESSION_KEY_ENV, len(self.key) >= VIEWER_COOKIES.min_key_bytes),
                (_READERS_ENV, bool(self.readers)),
            )
            if not usable
        ]
        if unavailable:
            _LOGGER.warning(
                "GitHub viewer sign-in configuration unavailable: %s", ", ".join(unavailable)
            )
            return HTMLResponse(_UNAVAILABLE_PAGE, status_code=503, headers=PRIVATE)
        state = secrets.token_urlsafe(32)
        verifier = secrets.token_urlsafe(32)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
        query = urlencode(
            {
                "client_id": self.client_id,
                "redirect_uri": _CALLBACK,
                "scope": "read:org",
                "state": state,
                "code_challenge": challenge.rstrip(b"=").decode(),
                "code_challenge_method": "S256",
            }
        )
        response = RedirectResponse(
            f"https://github.com/login/oauth/authorize?{query}", status_code=302, headers=PRIVATE
        )
        response.set_cookie(
            _STATE_COOKIE,
            self.seal("oauth", f"{state}:{verifier}", VIEWER_COOKIES.state_ttl_s),
            max_age=VIEWER_COOKIES.state_ttl_s,
            secure=True,
            httponly=True,
        )
        return response

    async def finish(self, request: Request, state: str, code: str) -> RedirectResponse:
        pending = self.unseal("oauth", request.cookies.get(_STATE_COOKIE, ""))
        expected, _, verifier = pending.partition(":")
        if not verifier or not hmac.compare_digest(state.encode(), expected.encode()):
            raise HTTPException(400, "Invalid or expired GitHub state", PRIVATE)
        try:
            orgs, account, owners = await self.memberships(code, verifier)
        except (httpx2.HTTPError, ValidationError) as exc:
            raise HTTPException(502, "GitHub sign-in failed", PRIVATE) from exc
        if not orgs:
            raise HTTPException(
                403, "Active membership in an installed organization required", PRIVATE
            )
        response = redirect("/v2")
        response.set_cookie(
            SESSION_COOKIE,
            self.seal("viewer", f"{account}:" + ",".join(orgs), VIEWER_COOKIES.session_ttl_s),
            max_age=VIEWER_COOKIES.session_ttl_s,
            secure=True,
            httponly=True,
        )
        if owners:
            response.set_cookie(
                OWNER_COOKIE,
                self.seal(
                    "viewer-owner", f"{account}:" + ",".join(owners), VIEWER_COOKIES.session_ttl_s
                ),
                max_age=VIEWER_COOKIES.session_ttl_s,
                secure=True,
                httponly=True,
            )
        else:
            response.delete_cookie(OWNER_COOKIE, secure=True, httponly=True)
        response.delete_cookie(_STATE_COOKIE, secure=True, httponly=True)
        return response

    async def memberships(self, code: str, verifier: str) -> tuple[list[str], str, list[str]]:
        async with http_client(timeout=10) as client:
            exchange = await client.post(
                "https://github.com/login/oauth/access_token",
                headers={"Accept": "application/json"},
                data={
                    "client_id": self.client_id,
                    "client_secret": self.client_secret,
                    "redirect_uri": _CALLBACK,
                    "code": code,
                    "code_verifier": verifier,
                },
            )
            exchange.raise_for_status()
            token = GitHubToken.model_validate_json(exchange.content)
            headers = {
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {token.access_token}",
            }
            account = ""
            if _env.get(EnvKey.FORGE_OPERATOR_IDS) or _env.get(EnvKey.FORGE_TENANT_APP_SLUG):
                profile = await client.get("https://api.github.com/user", headers=headers)
                profile.raise_for_status()
                account = str(GitHubAccount.model_validate_json(profile.content).id)
            memberships = await asyncio.gather(
                *(_membership(client, org, headers) for org in self.readers)
            )
            return (
                [org for org, role in memberships if role],
                account,
                [org for org, role in memberships if role == "admin"],
            )


# Clients are constructed per request so a streamed response owns its connection.
http_client = httpx2.AsyncClient


async def _membership(
    client: httpx2.AsyncClient, org: str, headers: dict[str, str]
) -> tuple[str, str]:
    result = await client.get(
        f"https://api.github.com/user/memberships/orgs/{org}", headers=headers
    )
    if result.status_code in {403, 404}:
        return org, ""
    result.raise_for_status()
    membership = Membership.model_validate_json(result.content)
    return org, membership.role if membership.state == "active" else ""


async def logout() -> RedirectResponse:
    response = redirect("/")
    response.delete_cookie(SESSION_COOKIE, secure=True, httponly=True)
    response.delete_cookie(OWNER_COOKIE, secure=True, httponly=True)
    return response


def install_viewer(app: FastAPI, clock: Callable[[], float]) -> Viewer:
    viewer = Viewer.from_env(clock)
    app.get("/viewer/login", response_model=None)(viewer.begin)
    app.get("/viewer/callback")(viewer.finish)
    app.post("/viewer/logout")(logout)
    return viewer
