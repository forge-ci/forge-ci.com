"""Viewer sign-in and tenant-scoped snapshots, streams and logs."""

from __future__ import annotations

from typing import TYPE_CHECKING
from urllib.parse import parse_qs, urlparse

import httpx2
import pytest
from fastapi.testclient import TestClient

from forge_dash.app import create_app
from forge_dash.config import Settings

if TYPE_CHECKING:
    from pathlib import Path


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
        assert request.url.path in {"/v2/orgs/alpha/repos", "/v2/jobs/7/log"}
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
        state = parse_qs(urlparse(begin.headers["location"]).query)["state"][0]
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
                assert stream.content == b"data: {}\n\n"
                assert stream.headers["Content-Type"].startswith("text/event-stream")
