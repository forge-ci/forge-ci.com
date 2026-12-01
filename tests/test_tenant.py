"""Tenant boundaries exercised through the real routes and a mock Signal."""

from urllib.parse import parse_qs, urlparse

import httpx2
import pytest
from fastapi.testclient import TestClient
from pydantic import TypeAdapter

from forge_dash import tenant, viewer
from forge_dash.app import create_app

_ORIGIN = "https://forge-ci.com"
_ALPHA = "/api/tenant/alpha"
_RESET = f"{_ALPHA}/scopes/build/reset"


def test_tenant_onboarding_and_audited_reset(monkeypatch: pytest.MonkeyPatch) -> None:  # noqa: C901, PLR0915
    monkeypatch.setenv("FORGE_VIEWER_GITHUB_CLIENT_ID", "client-fixture")
    monkeypatch.setenv("FORGE_VIEWER_GITHUB_CLIENT_SECRET", "secret-fixture")
    monkeypatch.setenv("FORGE_VIEWER_SESSION_KEY", "x" * 32)
    monkeypatch.setenv("FORGE_TENANT_APP_SLUG", "forge-ci-fixture")
    monkeypatch.setenv("FORGE_SIGNAL_READER_TOKENS", '{"alpha":"alpha-read","beta":"beta-read"}')
    monkeypatch.setenv("FORGE_SIGNAL_TENANT_WRITE_TOKENS", '{"alpha":"alpha-write"}')
    installed = False
    enabled = False
    scopes = {"build": 1024, "other": 2048}
    audit: list[tenant.Audit] = []

    def respond(request: httpx2.Request) -> httpx2.Response:  # noqa: PLR0911
        nonlocal installed, enabled
        path = request.url.path
        if path == "/login/oauth/access_token":
            return httpx2.Response(200, json={"access_token": "github-fixture"})
        if path == "/user":
            return httpx2.Response(200, json={"id": 42})
        if path.startswith("/user/memberships/orgs/"):
            return httpx2.Response(
                200 if path.endswith("/alpha") else 404, json={"state": "active", "role": "admin"}
            )
        assert request.url.host == "signal.forge-ci.com"
        assert path.startswith("/v2/orgs/alpha/tenant")
        if request.method == "GET":
            assert request.headers["Authorization"] == "Bearer alpha-read"
            return httpx2.Response(
                200,
                json={
                    "installation_id": 7 if installed else None,
                    "repositories": [
                        {
                            "name": "sample",
                            "enabled": enabled,
                            "labels": ["forge-quick"],
                            "minutes": 3,
                            "cache_bytes": scopes["build"],
                            "latest_run_id": 12 if enabled else None,
                            "latest_job_id": 87 if enabled else None,
                        }
                    ]
                    if installed
                    else [],
                    "scopes": [
                        {"id": name, "repositories": ["sample"], "bytes": size, "quota_bytes": 4096}
                        for name, size in scopes.items()
                    ],
                    "period": "December 2026",
                },
            )
        assert request.headers["Authorization"] == "Bearer alpha-write"
        body = TypeAdapter(dict[str, str | int | bool]).validate_json(request.content)
        if path.endswith("/installation"):
            if body != {"installation_id": 7, "actor": "github:42"}:
                return httpx2.Response(404)
            installed = True
            return httpx2.Response(204)
        if path.endswith("/repos/sample"):
            assert installed
            assert request.method == "PUT"
            assert body in (
                {"enabled": True, "actor": "github:42"},
                {"enabled": False, "actor": "github:42"},
            )
            enabled = body == {"enabled": True, "actor": "github:42"}
            return httpx2.Response(204)
        if path.endswith("/scopes/beta-only/reset"):
            return httpx2.Response(404)
        assert path.endswith("/scopes/build/reset")
        assert body == {"confirmation": "build", "actor": "github:42"}
        scopes["build"] = 0
        audit.append(tenant.Audit(id="reset-1", scope="build", actor="github:42"))
        return httpx2.Response(200, json=audit[-1].model_dump())

    def mock_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(respond))

    monkeypatch.setattr(viewer, "http_client", mock_client)
    monkeypatch.setattr(tenant, "http_client", mock_client)
    app, _ = create_app()
    with TestClient(app, base_url=_ORIGIN, follow_redirects=False) as client:
        login = client.get("/viewer/login")
        state = parse_qs(urlparse(login.headers["location"]).query)["state"][0]
        assert (
            client.get("/viewer/callback", params={"state": state, "code": "fixture"}).status_code
            == 303
        )
        assert client.get("/api/tenant/orgs").json() == ["alpha"]
        assert client.get("/api/tenant/beta/console").status_code == 403
        initial = client.get(f"{_ALPHA}/console")
        assert initial.json()["installation_id"] is None
        assert initial.json()["owner"] is True
        install = client.get(f"{_ALPHA}/install")
        target = urlparse(install.headers["location"])
        assert target.netloc == "github.com"
        assert target.path == "/apps/forge-ci-fixture/installations/new"
        state = parse_qs(target.query)["state"][0]
        callback = "/tenant/install/callback"
        assert (
            client.get(callback, params={"state": "wrong", "installation_id": 7}).status_code == 400
        )
        assert (
            client.get(callback, params={"state": state, "installation_id": 99}).status_code == 404
        )
        assert (
            client.get(callback, params={"state": state, "installation_id": 7}).headers["location"]
            == "/tenant?org=alpha"
        )
        assert (
            client.get(callback, params={"state": state, "installation_id": 7}).status_code == 400
        )
        assert client.get(f"{_ALPHA}/console").json()["installation_id"] == 7

        headers = {"Origin": _ORIGIN}
        repo = f"{_ALPHA}/repos/sample"
        assert client.post(repo, headers=headers, json={"enabled": True}).status_code == 204
        snapshot = tenant.Console.model_validate_json(client.get(f"{_ALPHA}/console").content)
        assert snapshot.repositories[0].latest_job_id == 87
        assert snapshot.repositories[0].minutes == 3
        assert snapshot.repositories[0].cache_bytes == 1024
        assert client.post(repo, headers=headers, json={"enabled": False}).status_code == 204
        assert (
            client.post(
                "/api/tenant/beta/scopes/build/reset",
                headers=headers,
                json={"confirmation": "build"},
            ).status_code
            == 403
        )
        assert (
            client.post(
                f"{_ALPHA}/scopes/beta-only/reset",
                headers=headers,
                json={"confirmation": "beta-only"},
            ).status_code
            == 404
        )
        assert client.post(_RESET, json={"confirmation": "build"}).status_code == 403
        assert client.post(_RESET, headers=headers, json={}).status_code == 422
        assert (
            client.post(_RESET, headers=headers, json={"confirmation": "wrong"}).status_code == 422
        )
        assert not audit
        reset = client.post(_RESET, headers=headers, json={"confirmation": "build"})
        assert reset.json() == {"id": "reset-1", "scope": "build", "actor": "github:42"}
        assert scopes == {"build": 0, "other": 2048}
        assert len(audit) == 1
        client.cookies.delete(viewer.OWNER_COOKIE)
        assert client.get(f"{_ALPHA}/console").json()["owner"] is False
        assert (
            client.post(_RESET, headers=headers, json={"confirmation": "build"}).status_code == 403
        )
