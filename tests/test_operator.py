"""Operator authorization, policy proposals and Signal routing."""

import base64
import json
from typing import cast

import httpx2
import pytest
from fastapi.testclient import TestClient

from forge_dash.app import create_app
from forge_dash.config import Settings
from forge_dash.viewer import SESSION_COOKIE, Viewer

_BASE = "a" * 40
_ORIGIN = {"Origin": "https://forge-ci.com"}
_SOURCE = "lane_cap: 3\nscope: forge-ci\n"


def operator_client(monkeypatch: pytest.MonkeyPatch, actor: int = 42) -> TestClient:
    monkeypatch.setenv("FORGE_VIEWER_SESSION_KEY", "x" * 32)
    monkeypatch.setenv("FORGE_SIGNAL_READER_TOKENS", '{"forge-ci":"viewer-fixture"}')
    monkeypatch.setenv("FORGE_OPERATOR_IDS", "42")
    monkeypatch.setenv("FORGE_SIGNAL_OPERATOR_TOKENS", '{"42":"routing-fixture"}')
    viewer = Viewer.from_env(lambda: 100)
    app, _ = create_app(Settings(), clock=viewer.clock)
    return TestClient(
        app,
        base_url="https://forge-ci.com",
        cookies={SESSION_COOKIE: viewer.seal("viewer", f"{actor}:forge-ci", 100)},
    )


def test_operator_page_and_apis_deny_viewer(monkeypatch: pytest.MonkeyPatch) -> None:
    with operator_client(monkeypatch, actor=17) as client:
        assert client.get("/api/run-views/orgs").json() == ["forge-ci"]
        for path in ("/v2/operator", "/api/operator/policy", "/api/operator/toggles"):
            assert client.get(path).status_code == 403
        assert client.post("/api/operator/toggles", json={}, headers=_ORIGIN).status_code == 403


@pytest.mark.parametrize(
    ("fields", "invalid"),
    [({"expires_ms": 200_000}, "reason"), ({"reason": "maintenance"}, "expires_ms")],
)
def test_toggle_requires_reason_and_expiry(
    monkeypatch: pytest.MonkeyPatch, fields: dict[str, int | str], invalid: str
) -> None:
    with operator_client(monkeypatch) as client:
        result = client.post(
            "/api/operator/toggles", headers=_ORIGIN, json={"kind": "drain", **fields}
        )
        assert result.status_code == 422
        assert result.json()["detail"][0]["loc"] == ["body", invalid]


def test_toggle_uses_attributed_signal_credential(monkeypatch: pytest.MonkeyPatch) -> None:
    command = {"kind": "drain", "reason": "maintenance", "expires_ms": 200_000}
    entry = {**command, "id": 1, "actor": "github:42", "created_ms": 100_000, "active": True}

    def respond(request: httpx2.Request) -> httpx2.Response:
        assert request.url.host == "signal.forge-ci.com"
        assert request.url.path == "/v2/toggles"
        assert request.headers["Authorization"] == "Bearer routing-fixture"
        if request.method == "POST":
            body = cast("dict[str, object]", json.loads(request.content))
            assert all(body[field] == value for field, value in command.items())
            return httpx2.Response(201, json=entry)
        return httpx2.Response(200, json=[entry])

    def make_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(respond))

    monkeypatch.setattr("forge_dash.operator.http_client", make_client)
    with operator_client(monkeypatch) as client:
        assert client.post("/api/operator/toggles", json=command).status_code == 403
        result = client.post("/api/operator/toggles", headers=_ORIGIN, json=command)
        assert result.status_code == 201
        assert result.json()["actor"] == "github:42"
        audit = cast(
            "dict[str, list[dict[str, object]]]", client.get("/api/operator/toggles").json()
        )
        assert audit["entries"][0]["reason"] == "maintenance"


def test_policy_validation_preview_and_draft(monkeypatch: pytest.MonkeyPatch) -> None:  # noqa: C901
    mutations: list[str] = []

    def respond(request: httpx2.Request) -> httpx2.Response:  # noqa: PLR0911
        path = request.url.path
        assert request.headers["Authorization"] == "Bearer app-fixture"
        if request.method != "GET":
            mutations.append(request.method)
        if path.endswith("/git/ref/heads/main"):
            return httpx2.Response(200, json={"object": {"sha": _BASE}})
        if path.endswith("/fleet.schema.json"):
            assert request.url.params["ref"] == _BASE
            return httpx2.Response(
                200,
                json={
                    "type": "object",
                    "properties": {
                        "lane_cap": {"type": "integer", "minimum": 0},
                        "scope": {"enum": ["forge-ci"]},
                    },
                },
            )
        if path.endswith("/fleet.yaml"):
            if request.method == "PUT":
                body = cast("dict[str, str]", json.loads(request.content))
                assert base64.b64decode(body["content"]).decode() == _SOURCE
                assert body["branch"].startswith("forge-policy/")
                return httpx2.Response(200)
            assert request.url.params["ref"] == _BASE
            if request.headers["Accept"] == "application/vnd.github.raw+json":
                return httpx2.Response(200, text=_SOURCE.replace("3", "2"))
            return httpx2.Response(200, json={"sha": "b" * 40})
        if path.endswith("/git/refs"):
            return httpx2.Response(201)
        assert path.endswith("/pulls")
        body = cast("dict[str, object]", json.loads(request.content))
        assert body["base"] == "main"
        assert body["draft"] is True
        return httpx2.Response(
            201, json={"html_url": "https://github.com/forge-ci/gh-runner/pull/1"}
        )

    def make_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(respond))

    async def app_headers(_client: httpx2.AsyncClient) -> dict[str, str]:
        return {"Authorization": "Bearer app-fixture", "Accept": "application/vnd.github+json"}

    monkeypatch.setattr("forge_dash.operator.http_client", make_client)
    monkeypatch.setattr("forge_dash.policy_pr.app_headers", app_headers)
    with operator_client(monkeypatch) as client:
        invalid = client.post(
            "/api/operator/policy",
            headers=_ORIGIN,
            json={"base": _BASE, "source": "lane_cap: -1\nscope: wrong", "publish": True},
        )
        assert invalid.status_code == 422
        errors = cast("list[dict[str, list[str]]]", invalid.json()["detail"])
        assert {entry["loc"][-1] for entry in errors} == {"lane_cap", "scope"}
        preview = client.post(
            "/api/operator/policy", headers=_ORIGIN, json={"base": _BASE, "source": _SOURCE}
        )
        assert preview.status_code == 200
        assert "+lane_cap: 3" in preview.json()["diff"]
        assert not mutations
        published = client.post(
            "/api/operator/policy",
            headers=_ORIGIN,
            json={"base": _BASE, "source": _SOURCE, "publish": True},
        )
        assert published.status_code == 200
        assert published.json()["url"] == "https://github.com/forge-ci/gh-runner/pull/1"
        assert mutations == ["POST", "PUT", "POST"]
