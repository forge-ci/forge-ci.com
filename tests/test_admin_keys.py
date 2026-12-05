"""Hashed, named admin keys: configuration, matching, audit and read-only reach."""

from __future__ import annotations

import io
import json
import logging
from typing import TYPE_CHECKING

import pytest
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

from forge_dash import admin_keys
from forge_dash.admin_keys import (
    KEY_PREFIX,
    PLAINTEXT_NAME,
    AdminKeyConfigError,
    AdminKeys,
    digest,
    new_key,
    parse_admin_token_hashes,
)
from forge_dash.app import create_app
from forge_dash.browser_login import BrowserLogin
from forge_dash.config import Settings

if TYPE_CHECKING:
    from fastapi import Request


def _signed_out(monkeypatch: pytest.MonkeyPatch) -> None:
    def signed_out(_browser: BrowserLogin, _request: Request) -> bool:
        return False

    monkeypatch.setattr(BrowserLogin, "signed_in", signed_out)


def _bearer(key: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {key}"}


def test_hash_map_is_validated() -> None:
    assert parse_admin_token_hashes("") == {}
    assert parse_admin_token_hashes(json.dumps({"operator": "a" * 64})) == {"operator": "a" * 64}
    for raw in (
        "not json",
        "[]",
        json.dumps({"operator": "A" * 64}),
        json.dumps({"operator": "a" * 63}),
        json.dumps({"Operator": "a" * 64}),
        json.dumps({"": "a" * 64}),
        json.dumps({PLAINTEXT_NAME: "a" * 64}),
        json.dumps({"x" * 33: "a" * 64}),
    ):
        with pytest.raises(AdminKeyConfigError):
            parse_admin_token_hashes(raw)


def test_a_bad_hash_map_stops_the_server_from_starting(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FORGE_ADMIN_TOKEN_SHA256", '{"operator": "plaintext-by-mistake"}')
    with pytest.raises(AdminKeyConfigError) as raised:
        Settings.from_env()
    assert "plaintext-by-mistake" not in str(raised.value)


def test_new_keys_are_prefixed_and_long() -> None:
    first, second = new_key(), new_key()
    assert first.startswith(KEY_PREFIX)
    assert first != second
    assert len(first) >= len(KEY_PREFIX) + 43


def test_keys_are_matched_by_name_and_stored_only_as_hashes() -> None:
    operator, agent = new_key(), new_key()
    keys = AdminKeys.configured({"operator": digest(operator), "agent": digest(agent)})
    assert keys.name_of(operator) == "operator"
    assert keys.name_of(agent) == "agent"
    assert keys.name_of(digest(operator)) is None
    assert keys.name_of("") is None
    assert operator not in repr(keys)
    assert digest(operator) not in repr(keys)


def test_each_key_opens_the_read_apis_and_is_revoked_alone(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    _signed_out(monkeypatch)
    operator, agent = new_key(), new_key()
    hashes = {"operator": digest(operator), "agent": digest(agent)}
    app, _ = create_app(Settings(legacy_ingest=True, admin_token_hashes=hashes))
    client = TestClient(app)
    with caplog.at_level(logging.INFO, logger="uvicorn.error.forge_dash.admin"):
        for key in (operator, agent):
            accepted = client.get("/api/hosts", headers=_bearer(key))
            assert accepted.status_code == 200
            assert accepted.headers["cache-control"] == "private, no-store"
        for headers in (
            {},
            _bearer("wrong"),
            _bearer(digest(operator)),
            {"Authorization": f"Basic {operator}"},
            {"Authorization": "Bearer"},
        ):
            assert client.get("/api/hosts", headers=headers).status_code == 401
        assert client.get("/api/hosts", params={"key": operator}).status_code == 401
    # The audit names the key and the request. The key itself is never logged.
    audit = [record.getMessage() for record in caplog.records]
    assert audit == ["admin key operator: GET /api/hosts", "admin key agent: GET /api/hosts"]
    assert operator not in caplog.text
    assert agent not in caplog.text

    del hashes["agent"]
    app, _ = create_app(Settings(legacy_ingest=True, admin_token_hashes=hashes))
    client = TestClient(app)
    assert client.get("/api/hosts", headers=_bearer(agent)).status_code == 401
    assert client.get("/api/hosts", headers=_bearer(operator)).status_code == 200


def test_the_plaintext_key_keeps_working_during_rotation(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    _signed_out(monkeypatch)
    replacement = new_key()
    monkeypatch.setenv("FORGE_ENABLE_LEGACY_INGEST", "1")
    monkeypatch.setenv("FORGE_ADMIN_KEY", "old-plaintext-key")
    monkeypatch.setenv("FORGE_ADMIN_TOKEN_SHA256", json.dumps({"operator": digest(replacement)}))
    with caplog.at_level(logging.INFO, logger="uvicorn.error.forge_dash.admin"):
        app, _ = create_app()
        client = TestClient(app)
        assert client.get("/api/hosts", headers=_bearer("old-plaintext-key")).status_code == 200
        assert client.get("/api/hosts", headers=_bearer(replacement)).status_code == 200
    messages = [record.getMessage() for record in caplog.records]
    assert messages[0].startswith("FORGE_ADMIN_KEY is deprecated")
    assert messages[1:] == [
        f"admin key {PLAINTEXT_NAME}: GET /api/hosts",
        "admin key operator: GET /api/hosts",
    ]
    assert "old-plaintext-key" not in caplog.text

    # Step three of the rotation: the plaintext variable is removed.
    monkeypatch.delenv("FORGE_ADMIN_KEY")
    app, _ = create_app()
    client = TestClient(app)
    assert client.get("/api/hosts", headers=_bearer("old-plaintext-key")).status_code == 401
    assert client.get("/api/hosts", headers=_bearer(replacement)).status_code == 200


def test_a_key_opens_no_route_that_writes() -> None:
    """Keys are read-only by construction: every route behind the admin check is a GET."""
    app, _ = create_app(Settings(legacy_ingest=True))
    guarded = [
        route
        for route in app.routes
        if isinstance(route, APIRoute)
        and any(
            getattr(dependency.call, "__name__", "") == "require_admin"
            for dependency in route.dependant.dependencies
        )
    ]
    assert {route.path for route in guarded} >= {"/api/hosts", "/api/history", "/api/git-ops"}
    for route in guarded:
        assert route.methods == {"GET"}, route.path


def test_the_command_line_mints_a_key_and_prints_only_its_hash(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    assert admin_keys.main(["new"]) == 0
    key = capsys.readouterr().out.strip()
    assert key.startswith(KEY_PREFIX)

    monkeypatch.setattr("sys.stdin", io.StringIO(key + "\n"))
    assert admin_keys.main(["entry", "operator"]) == 0
    printed = capsys.readouterr()
    assert json.loads(printed.out) == {"operator": digest(key)}
    assert key not in printed.out + printed.err

    monkeypatch.setattr("sys.stdin", io.StringIO(""))
    assert admin_keys.main(["entry", "operator"]) == 1
    assert admin_keys.main(["entry", "Bad Name"]) == 2
    assert admin_keys.main([]) == 2
