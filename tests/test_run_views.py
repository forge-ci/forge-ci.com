"""Viewer sign-in and tenant-scoped snapshots, streams and logs."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, cast, override
from urllib.parse import parse_qs, urlparse

import httpx2
import pytest
from fastapi import Request
from fastapi.responses import StreamingResponse
from fastapi.testclient import TestClient

from forge_dash import run_views
from forge_dash.app import create_app
from forge_dash.config import Settings

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator
    from pathlib import Path


@pytest.mark.parametrize("session_key", [None, "short-fixture"])
def test_viewer_unavailable(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, session_key: str | None
) -> None:
    config = {
        "FORGE_VIEWER_GITHUB_CLIENT_ID": "client-fixture",
        "FORGE_VIEWER_GITHUB_CLIENT_SECRET": "secret-fixture",
        "FORGE_VIEWER_SESSION_KEY": session_key,
        "FORGE_SIGNAL_READER_TOKENS": '{"alpha":"reader-fixture"}',
    }
    for name, value in config.items():
        if session_key is None or value is None:
            monkeypatch.delenv(name, raising=False)
        else:
            monkeypatch.setenv(name, value)

    app, _ = create_app(Settings())
    with TestClient(app, base_url="https://forge-ci.com", follow_redirects=False) as client:
        response = client.get("/viewer/login")
    assert response.status_code == 503
    assert response.headers["content-type"].startswith("text/html")
    assert response.headers["cache-control"] == "private, no-store"
    assert "Contact your Forge CI administrator" in response.text
    diagnostics = [
        record.getMessage() for record in caplog.records if record.name == "forge_dash.viewer"
    ]
    assert len(diagnostics) == 1
    for name, value in config.items():
        assert name not in response.text
        assert (name in diagnostics[0]) == (session_key is None or value == session_key)
        if value is not None:
            assert value not in diagnostics[0]
            assert value not in response.text


@pytest.mark.parametrize("member", [False, True])
def test_viewer_flow(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, *, member: bool) -> None:
    monkeypatch.setenv("FORGE_VIEWER_GITHUB_CLIENT_ID", "client-fixture")
    monkeypatch.setenv("FORGE_VIEWER_GITHUB_CLIENT_SECRET", "secret-fixture")
    monkeypatch.setenv("FORGE_VIEWER_SESSION_KEY", "x" * 32)
    monkeypatch.setenv("FORGE_SIGNAL_READER_TOKENS", '{"alpha":"alpha-token","beta":"beta-token"}')
    (tmp_path / "assets").mkdir()
    (tmp_path / "v2.html").write_text("viewer", encoding="utf-8")
    (tmp_path / "splash.html").write_text("splash", encoding="utf-8")

    def respond(request: httpx2.Request) -> httpx2.Response:
        if request.url.host == "github.com":
            assert request.url.path == "/login/oauth/access_token"
            return httpx2.Response(200, json={"access_token": "github-token"})
        if request.url.host == "api.github.com":
            assert request.headers["Authorization"] == "Bearer github-token"
            return httpx2.Response(
                200 if member and request.url.path.endswith("/alpha") else 404,
                json={"state": "active"},
            )
        assert request.url.host == "signal.forge-ci.com"
        assert request.headers["Authorization"] == "Bearer alpha-token"
        if request.url.path == "/v2/events":
            assert request.headers["Last-Event-ID"] == "last-fixture"
            return httpx2.Response(200, content=b"data: {}\n\n")
        assert request.url.path in {"/v2/orgs/alpha/repos", "/v2/jobs/7/log", "/v2/jobs/7"}
        return httpx2.Response(200, json={"fixture": True}, headers={"X-Event-ID": "next-fixture"})

    def make_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(respond))

    settings = Settings(static_dir=tmp_path)
    app, _ = create_app(settings)
    with TestClient(app, base_url="https://forge-ci.com", follow_redirects=False) as client:
        assert client.get("/").text == "splash"
        for endpoint in ("/api/ingest", "/api/git-ops/ingest", "/api/git-ops/runner-event"):
            assert client.post(endpoint).status_code == 410
        assert client.get("/v2/alpha").status_code == 303
        assert (
            client.get(
                "/api/run-views/alpha/events", headers={"Authorization": "Bearer alpha-token"}
            ).status_code
            == 401
        )
        begin = client.get("/viewer/login")
        assert begin.status_code == 302
        location = urlparse(begin.headers["location"])
        assert (location.scheme, location.netloc, location.path) == (
            "https",
            "github.com",
            "/login/oauth/authorize",
        )
        state = parse_qs(location.query)["state"][0]
        monkeypatch.setattr("forge_dash.viewer.http_client", make_client)
        monkeypatch.setattr("forge_dash.run_views.http_client", make_client)
        # The OAuth callback can land on a different replica.
        replacement, _ = create_app(settings)
        with TestClient(
            replacement, base_url="https://forge-ci.com", follow_redirects=False
        ) as other:
            other.cookies.update(client.cookies)
            finish = other.get("/viewer/callback", params={"state": state, "code": "code"})
            assert finish.status_code == (303 if member else 403)
            if member:
                assert other.get("/v2/alpha").status_code == 200
                assert other.get("/api/run-views/orgs").json() == ["alpha"]
                assert other.get("/api/run-views/beta/jobs/7/log").status_code == 403
                assert other.get("/api/run-views/alpha/orgs/beta/repos").status_code == 403
                snapshot = other.get("/api/run-views/alpha/orgs/alpha/repos")
                assert snapshot.json() == {"fixture": True}
                assert snapshot.headers["X-Event-ID"] == "next-fixture"
                assert other.get("/api/run-views/alpha/jobs/7/log?from=0").json() == {
                    "fixture": True
                }
                stream = other.get(
                    "/api/run-views/alpha/events", headers={"Last-Event-ID": "last-fixture"}
                )
                _assert_stream_snapshot(stream)
                _assert_stream_snapshot(
                    other.get(
                        "/api/run-views/alpha/events?snapshot=jobs/7",
                        headers={"Last-Event-ID": "last-fixture"},
                    )
                )


def _assert_stream_snapshot(response: httpx2.Response) -> None:
    assert response.content == (
        b'event: snapshot\ndata: {"seq": "next-fixture", '
        b'"state": {"fixture": true}}\n\ndata: {}\n\n'
    )
    assert response.headers["Content-Type"].startswith("text/event-stream")


def test_admin_key_reads_run_views(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """The dashboard admin key reads every organization, and nothing else changes."""
    monkeypatch.setenv("FORGE_VIEWER_GITHUB_CLIENT_ID", "client-fixture")
    monkeypatch.setenv("FORGE_VIEWER_GITHUB_CLIENT_SECRET", "secret-fixture")
    monkeypatch.setenv("FORGE_VIEWER_SESSION_KEY", "x" * 32)
    monkeypatch.setenv("FORGE_SIGNAL_READER_TOKENS", '{"alpha":"alpha-token","beta":"beta-token"}')
    (tmp_path / "assets").mkdir()
    (tmp_path / "v2.html").write_text("viewer", encoding="utf-8")
    (tmp_path / "splash.html").write_text("splash", encoding="utf-8")
    seen: list[tuple[str, str]] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        seen.append((request.url.path, request.headers["Authorization"]))
        return httpx2.Response(200, json={"fixture": True})

    def make_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(respond))

    monkeypatch.setattr("forge_dash.run_views.http_client", make_client)
    app, _ = create_app(Settings(static_dir=tmp_path, admin_key="fixture-key"))
    admin = {"Authorization": "Bearer fixture-key"}
    with TestClient(app, base_url="https://forge-ci.com", follow_redirects=False) as client:
        for headers in (
            {},
            {"Authorization": "Bearer wrong"},
            {"Authorization": "Basic fixture-key"},
        ):
            assert client.get("/api/run-views/orgs", headers=headers).status_code == 401
            assert client.get("/api/run-views/alpha/jobs/7", headers=headers).status_code == 401
            assert client.get("/v2/alpha", headers=headers).status_code == 303
        assert client.get("/api/run-views/orgs", params={"key": "fixture-key"}).status_code == 401

        orgs = client.get("/api/run-views/orgs", headers=admin)
        assert orgs.json() == ["alpha", "beta"]
        assert orgs.headers["cache-control"] == "private, no-store"
        assert client.get("/v2/beta", headers=admin).status_code == 200
        assert client.get("/v2/gamma", headers=admin).status_code == 403
        assert client.get("/api/run-views/gamma/jobs/7", headers=admin).status_code == 403
        assert client.get("/api/run-views/alpha/orgs/beta/repos", headers=admin).status_code == 403
        assert client.get("/api/run-views/beta/jobs/7", headers=admin).json() == {"fixture": True}
        # Signal receives the organization's reader token, never the admin key.
        assert seen == [("/v2/jobs/7", "Bearer beta-token")]
        # The key opens reads only: there is no write route to open.
        assert client.post("/api/run-views/beta/jobs/7", headers=admin).status_code == 405
        # It is not a viewer session, so the tenant and operator consoles stay closed.
        assert client.get("/api/operator/access", headers=admin).status_code in {401, 403}


def _idle_signal(monkeypatch: pytest.MonkeyPatch, status: int) -> tuple[asyncio.Event, list[str]]:
    """Signal answers snapshots at once and holds an event stream until `release` is set."""
    release = asyncio.Event()
    closed: list[str] = []

    async def respond(request: httpx2.Request) -> httpx2.Response:
        if request.url.path != "/v2/events":
            return httpx2.Response(200, json={"repos": []}, headers={"X-Event-ID": "seq-1"})
        await release.wait()
        return httpx2.Response(status, content=b": heartbeat\n\n")

    class Client(httpx2.AsyncClient):
        @override
        async def aclose(self) -> None:
            closed.append("closed")
            await super().aclose()

    def make_client(**_kwargs: object) -> httpx2.AsyncClient:
        return Client(transport=httpx2.MockTransport(respond))

    monkeypatch.setattr(run_views, "http_client", make_client)
    monkeypatch.setattr(run_views, "upstream_grace_seconds", 0.01)
    return release, closed


def _events_request() -> Request:
    return Request({"type": "http", "method": "GET", "headers": [], "query_string": b""})


async def _open_events() -> AsyncGenerator[bytes]:
    response = await asyncio.wait_for(
        run_views.signal(_events_request(), "events", "alpha-token", "orgs/alpha/repos"), 2
    )
    assert isinstance(response, StreamingResponse)
    assert response.status_code == 200
    assert response.media_type == "text/event-stream"
    stream = cast("AsyncGenerator[bytes]", response.body_iterator)
    first = await asyncio.wait_for(anext(stream), 2)
    assert first == b'event: snapshot\ndata: {"seq": "seq-1", "state": {"repos": []}}\n\n'
    return stream


def test_event_stream_starts_before_an_idle_signal_answers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An organization without events gets its snapshot at once (#178)."""

    async def exercise() -> None:
        release, closed = _idle_signal(monkeypatch, 200)
        stream = await _open_events()
        # Signal has still sent nothing; its stream is attached when it does.
        release.set()
        assert [chunk async for chunk in stream] == [b": heartbeat\n\n"]
        assert closed == ["closed"]

    asyncio.run(exercise())


def test_event_stream_breaks_when_signal_refuses_it_late(monkeypatch: pytest.MonkeyPatch) -> None:
    """A late refusal must not look like an empty stream."""

    async def exercise() -> None:
        release, closed = _idle_signal(monkeypatch, 503)
        stream = await _open_events()
        release.set()
        with pytest.raises(run_views.SignalStreamError):
            await anext(stream)
        assert closed == ["closed"]

    asyncio.run(exercise())


def test_event_stream_releases_signal_when_the_browser_leaves_first(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def exercise() -> None:
        _release, closed = _idle_signal(monkeypatch, 200)
        stream = await _open_events()
        await stream.aclose()
        assert closed == ["closed"]

    asyncio.run(exercise())
