"""Short-lived Soldr device pairing requests."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import secrets
from dataclasses import dataclass
from typing import TYPE_CHECKING, Annotated, final
from urllib.parse import parse_qs, urlsplit

from fastapi import Header, HTTPException, Request, Response, status
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, ValidationError

from forge_dash import _env
from forge_dash._env import EnvKey
from forge_dash.browser_login import STATE_PREFIX, BrowserLogin
from forge_dash.soldr_github import GitHubIdentity, GitHubPairing

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

    from fastapi import FastAPI


@dataclass(frozen=True)
class Pairing:
    expires_in_s: int = 1800
    poll_interval_s: int = 5
    max_pending: int = 1024
    max_form_bytes: int = 256


PAIRING = Pairing()


@dataclass(frozen=True)
class WorkerGrant:
    lifetime_s: int = 900
    min_key_bytes: int = 32


WORKER_GRANT = WorkerGrant()

_HTTPS_PORT = 443
_HEADERS = {"Cache-Control": "no-store"}
_USER_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


class PairingStart(BaseModel):
    device_code: str
    user_code: str
    verification_uri: str
    expires_in: int
    interval: int


@dataclass
class PendingPairing:
    user_code: str
    expires_at: float
    state: str = ""
    verifier: str = ""
    account: GitHubIdentity | None = None


@dataclass(frozen=True)
class Worker:
    origin: str
    key: bytes

    @classmethod
    def from_env(cls) -> Worker | None:
        origin = _env.get(EnvKey.FORGE_SOLDR_WORKER_ORIGIN, "").rstrip("/")
        key = _env.get(EnvKey.FORGE_SOLDR_WORKER_KEY, "").encode()
        try:
            url = urlsplit(origin)
            port = url.port
        except ValueError:
            return None
        if (
            url.scheme != "https"
            or not url.hostname
            or url.username is not None
            or url.password is not None
            or url.path
            or url.query
            or url.fragment
            or (port is not None and port != _HTTPS_PORT)
            or len(key) < WORKER_GRANT.min_key_bytes
        ):
            return None
        return cls(origin, key)


@final
class Pairings:
    def __init__(self, clock: Callable[[], float], github: GitHubPairing | None) -> None:
        self.clock = clock
        self.github = github
        self.worker = Worker.from_env()
        self.pending: dict[str, PendingPairing] = {}

    async def start(self, response: Response) -> PairingStart:
        if self.github is None:
            raise HTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE, "Soldr access unavailable", _HEADERS
            )
        now = self.clock()
        self.pending = {key: entry for key, entry in self.pending.items() if entry.expires_at > now}
        if len(self.pending) >= PAIRING.max_pending:
            raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "too many pending pairings")
        device_code = secrets.token_urlsafe(32)
        active_codes = {entry.user_code for entry in self.pending.values()}
        while True:
            code = "".join(secrets.choice(_USER_CODE_ALPHABET) for _ in range(10))
            user_code = f"{code[:5]}-{code[5:]}"
            if user_code not in active_codes:
                break
        self.pending[_digest(device_code)] = PendingPairing(user_code, now + PAIRING.expires_in_s)
        response.headers.update(_HEADERS)
        return PairingStart(
            device_code=device_code,
            user_code=user_code,
            verification_uri="https://forge-ci.com/soldr/pair",
            expires_in=PAIRING.expires_in_s,
            interval=PAIRING.poll_interval_s,
        )

    async def poll(self, authorization: Annotated[str | None, Header()] = None) -> Response:
        scheme, _, credential = (authorization or "").partition(" ")
        if scheme.lower() != "bearer" or not credential:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "device code required", _HEADERS)
        key = _digest(credential)
        pairing = self.pending.get(key)
        if pairing is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "unknown device code", _HEADERS)
        if pairing.expires_at <= self.clock():
            del self.pending[key]
            raise HTTPException(status.HTTP_410_GONE, "pairing expired", _HEADERS)
        if pairing.account is None or self.github is None:
            return Response(status_code=status.HTTP_202_ACCEPTED, headers=_HEADERS)
        del self.pending[key]
        claims = f"v1.{pairing.account.id}.{secrets.token_urlsafe(32)}"
        signature = self.sign(claims, self.github.signing_key)
        return JSONResponse(
            {"token": f"{claims}.{signature}", "github_login": pairing.account.login},
            headers=_HEADERS,
        )

    @staticmethod
    def sign(claims: str, key: bytes) -> str:
        return hmac.digest(key, claims.encode(), "sha256").hex()

    def authenticate(self, authorization: str | None) -> int:
        if self.github is None:
            raise HTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE, "Soldr access unavailable", _HEADERS
            )
        scheme, _, credential = (authorization or "").partition(" ")
        claims, _, signature = credential.rpartition(".")
        version, _, account_and_nonce = claims.partition(".")
        account, _, nonce = account_and_nonce.partition(".")
        if (
            scheme.lower() != "bearer"
            or version != "v1"
            or account != str(self.github.customer_id)
            or not nonce
            or not hmac.compare_digest(
                signature.encode(), self.sign(claims, self.github.signing_key).encode()
            )
        ):
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid Soldr credential", _HEADERS)
        return self.github.customer_id

    async def session(self, authorization: Annotated[str | None, Header()] = None) -> Response:
        self.authenticate(authorization)
        return Response(status_code=status.HTTP_204_NO_CONTENT, headers=_HEADERS)

    async def discover_worker(
        self, authorization: Annotated[str | None, Header()] = None
    ) -> Response:
        account = self.authenticate(authorization)
        if self.worker is None:
            return Response(status_code=status.HTTP_204_NO_CONTENT, headers=_HEADERS)
        expires = int(self.clock()) + WORKER_GRANT.lifetime_s
        claims = f"w1.{account}.{expires}.{secrets.token_urlsafe(32)}"
        signature = self.sign(claims, self.worker.key)
        return JSONResponse(
            {"origin": self.worker.origin, "token": f"{claims}.{signature}"},
            headers=_HEADERS,
        )

    @staticmethod
    def form(static_dir: Path | None) -> Response:
        if static_dir is not None:
            page = static_dir / "pair.html"
            if page.is_file():
                return FileResponse(page, headers=_HEADERS)
        return HTMLResponse(
            """<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Pair Soldr</title>
<main><h1>Pair Soldr</h1>
<p>Run <code>soldr pair</code> in your terminal to get a code. It expires after 30 minutes.</p>
<form method="post"><label for="code">Forge CI pairing code</label>
<input id="code" name="user_code" required maxlength="11" autocomplete="off">
<button>Continue with GitHub</button></form>
</main></html>""",
            headers=_HEADERS,
        )

    async def begin_github(self, request: Request) -> RedirectResponse:
        if self.github is None:
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "GitHub sign-in unavailable")
        form = bytearray()
        async for chunk in request.stream():
            form.extend(chunk)
            if len(form) > PAIRING.max_form_bytes:
                raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "form too large")
        code = parse_qs(form.decode("utf-8", errors="replace")).get("user_code", [""])[0]
        now = self.clock()
        for pairing in self.pending.values():
            if pairing.user_code == code.strip().upper() and pairing.expires_at > now:
                break
        else:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "invalid or expired pairing code")
        if pairing.account is not None:
            raise HTTPException(status.HTTP_409_CONFLICT, "pairing already approved")
        pairing.state = secrets.token_urlsafe(32)
        pairing.verifier = secrets.token_urlsafe(32)
        response = RedirectResponse(
            self.github.authorize_url(pairing.state, pairing.verifier),
            status_code=status.HTTP_303_SEE_OTHER,
            headers=_HEADERS,
        )
        response.set_cookie(
            "__Host-soldr-pair",
            pairing.state,
            max_age=PAIRING.expires_in_s,
            secure=True,
            httponly=True,
        )
        return response

    async def finish_github(self, request: Request, state: str, code: str) -> HTMLResponse:
        if self.github is None:
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "GitHub sign-in unavailable")
        cookie = request.cookies.get("__Host-soldr-pair", "")
        if not state or not hmac.compare_digest(state.encode(), cookie.encode()):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "invalid GitHub state", _HEADERS)
        now = self.clock()
        for device_digest, pairing in self.pending.items():  # noqa: B007 - checked after exchange
            if pairing.state == state and pairing.expires_at > now:
                break
        else:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "expired GitHub sign-in", _HEADERS)
        verifier = pairing.verifier
        pairing.state = ""
        pairing.verifier = ""
        try:
            account = await asyncio.to_thread(self.github.identity, code, verifier)
        except (OSError, ValidationError) as exc:
            raise HTTPException(
                status.HTTP_502_BAD_GATEWAY, "GitHub sign-in failed", _HEADERS
            ) from exc
        if account.id != self.github.customer_id:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "account has no Soldr access", _HEADERS)
        if self.pending.get(device_digest) is not pairing or pairing.expires_at <= self.clock():
            raise HTTPException(status.HTTP_410_GONE, "pairing expired", _HEADERS)
        if pairing.account is not None:
            raise HTTPException(status.HTTP_409_CONFLICT, "pairing already approved", _HEADERS)
        pairing.account = account
        response = HTMLResponse(
            """<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Registered · Forge CI</title>
<main><h1>Registered</h1><p>You can return to your terminal. More coming soon.</p></main></html>""",
            headers=_HEADERS,
        )
        response.delete_cookie("__Host-soldr-pair", secure=True, httponly=True)
        return response


def install_pairing_routes(
    app: FastAPI, clock: Callable[[], float], static_dir: Path | None
) -> BrowserLogin:
    github = GitHubPairing.from_env()
    pairings = Pairings(clock, github)
    browser = BrowserLogin(github, clock)

    async def github_callback(request: Request, state: str, code: str) -> Response:
        if state.startswith(STATE_PREFIX):
            return await browser.finish(request, state, code)
        return await pairings.finish_github(request, state, code)

    app.post("/api/v1/soldr/pairings", status_code=status.HTTP_201_CREATED)(pairings.start)
    app.post("/api/v1/soldr/pairings/poll")(pairings.poll)
    app.get("/api/v1/soldr/session")(pairings.session)
    app.post("/api/v1/soldr/worker")(pairings.discover_worker)

    @app.get("/soldr/pair", response_model=None)
    async def pairing_form() -> Response:
        return pairings.form(static_dir)

    app.post("/soldr/pair")(pairings.begin_github)
    app.get("/soldr/pair/github")(github_callback)
    app.get("/login")(browser.begin)
    app.post("/logout")(browser.logout)
    return browser
