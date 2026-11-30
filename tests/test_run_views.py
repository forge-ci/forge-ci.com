"""Verify Signal's reader and resume headers survive the same-origin hop."""

from __future__ import annotations

from typing import TYPE_CHECKING

import httpx2
from fastapi.testclient import TestClient

from forge_dash.app import create_app

if TYPE_CHECKING:
    import pytest


def test_run_explorer_stream_proxy(monkeypatch: pytest.MonkeyPatch) -> None:
    def respond(request: httpx2.Request) -> httpx2.Response:
        assert str(request.url) == "https://signal.forge-ci.com/v2/events"
        assert request.headers["Authorization"] == "Bearer reader-fixture"
        assert request.headers["Last-Event-ID"] == "last-fixture"
        return httpx2.Response(200, content=b"data: {}\n\n", headers={"x-event-id": "next-fixture"})

    upstream = httpx2.AsyncClient(transport=httpx2.MockTransport(respond))

    def make_client(**_kwargs: object) -> httpx2.AsyncClient:
        return upstream

    app, _ = create_app()
    with TestClient(app) as client:
        monkeypatch.setattr(httpx2, "AsyncClient", make_client)
        assert client.get("/api/run-views/events").status_code == 401
        response = client.get(
            "/api/run-views/events",
            headers={"Authorization": "Bearer reader-fixture", "Last-Event-ID": "last-fixture"},
        )
    assert response.content == b"data: {}\n\n"
    assert response.headers["Content-Type"].startswith("text/event-stream")
    assert response.headers["X-Event-ID"] == "next-fixture"
    assert response.headers["Cache-Control"] == "no-store"
    assert upstream.is_closed
