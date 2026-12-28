"""RED -> GREEN tests for DB-backed Settings BFF (#221) and operating-hours projection (#222)."""

from __future__ import annotations

import hashlib
import hmac
import json
import time
from typing import TYPE_CHECKING, Self

import httpx2
from fastapi.testclient import TestClient

from forge_dash import settings_api
from forge_dash.app import create_app
from forge_dash.config import Settings
from forge_dash.fleet_policy import FleetHostState, compute_fleet_config_drift, fleet_host
from forge_dash.operating_hours import (
    HostOperatingHoursSummary,
    OperatingHoursEvaluation,
    ScheduleMode,
    ScheduleState,
    WakeMode,
)

if TYPE_CHECKING:
    import pytest


def _sha(secret: str) -> str:
    return hashlib.sha256(secret.encode()).hexdigest()


def _make_settings(monkeypatch: pytest.MonkeyPatch) -> Settings:
    monkeypatch.setenv("FORGE_ENABLE_LEGACY_INGEST", "1")
    monkeypatch.setenv("FORGE_ADMIN_TOKEN_SHA256", json.dumps({"ro-bot": _sha("fcadm_readonly")}))
    monkeypatch.setenv("FORGE_INGEST_TOKEN_SHA256", json.dumps({"dell-jw22zc3": _sha("tok-jw2")}))
    monkeypatch.setenv("FORGE_OPERATOR_IDS", "6856673")
    monkeypatch.setenv("FORGE_SIGNAL_OPERATOR_TOKENS", json.dumps({"6856673": "fgop_" + "a" * 64}))
    monkeypatch.setenv("FORGE_SOLDR_GITHUB_CUSTOMER_ID", "6856673")
    monkeypatch.setenv("FORGE_SOLDR_GITHUB_CLIENT_ID", "cid")
    monkeypatch.setenv("FORGE_SOLDR_GITHUB_CLIENT_SECRET", "csec")
    monkeypatch.setenv("FORGE_SOLDR_SIGNING_KEY", "test-signing-key-32-bytes-minimum!!")
    monkeypatch.setenv("FORGE_VIEWER_GITHUB_CLIENT_ID", "vcid")
    monkeypatch.setenv("FORGE_VIEWER_GITHUB_CLIENT_SECRET", "vcsec")
    monkeypatch.setenv("FORGE_VIEWER_SESSION_KEY", "viewer-signing-key-32-bytes-minimum!!")
    monkeypatch.setenv("FORGE_SIGNAL_READER_TOKENS", json.dumps({"forge-ci": "reader-tok"}))
    return Settings.from_env()


def test_fleet_host_marks_scheduled_off_and_excludes_from_config_drift() -> None:
    oh_off = HostOperatingHoursSummary(
        mode=ScheduleMode.SCHEDULED,
        timezone="America/Los_Angeles",
        days_mask=127,
        drain_start_local="22:00",
        force_kill_local="23:30",
        resume_local="08:00",
        poweroff_on_drain=True,
        wake_mode=WakeMode.MANUAL,
        alarm_on_missed_wake=False,
        revision=1,
        evaluation=OperatingHoursEvaluation(
            state=ScheduleState.SCHEDULED_OFF,
            is_non_24_7=True,
            override_active=False,
            summary="08:00-22:00 PT (kill 23:30)",
        ),
    )
    h_off = fleet_host(
        "dell-jw22zc3",
        online=False,
        observation=None,
        now=1000.0,
        dispatcher=None,
        operating_hours=oh_off,
    )
    assert h_off.state is FleetHostState.SCHEDULED_OFF
    assert h_off.operating_hours is not None
    assert h_off.operating_hours.evaluation.is_non_24_7 is True

    h_unscheduled = fleet_host(
        "dell-jw09673",
        online=False,
        observation=None,
        now=1000.0,
        dispatcher=None,
        operating_hours=None,
    )
    assert h_unscheduled.state is FleetHostState.OFFLINE

    drift = compute_fleet_config_drift([h_off, h_unscheduled], signal_policy_hash="abc123")
    assert drift is None


def test_settings_api_auth_csrf_validation_and_proxy(  # noqa: C901
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = _make_settings(monkeypatch)
    app, _dash = create_app(settings)
    client = TestClient(app, base_url="https://forge-ci.com")

    put_payload: dict[str, object] = {
        "mode": "scheduled",
        "timezone": "America/Los_Angeles",
        "days_mask": 127,
        "drain_start_local": "22:00",
        "force_kill_local": "23:30",
        "resume_local": "08:00",
        "poweroff_on_drain": True,
        "wake_mode": "manual",
        "alarm_on_missed_wake": False,
        "reason": "Nightly schedule",
    }
    resp = client.put(
        "/api/settings/operating-hours/dell-jw22zc3",
        headers={"Authorization": "Bearer fcadm_readonly", "Origin": "https://forge-ci.com"},
        json=put_payload,
    )
    assert resp.status_code in (401, 403)

    calls: list[tuple[str, str, object]] = []

    class _FakeResp:
        def __init__(self, status_code: int, payload: object) -> None:
            self.status_code: int = status_code
            self._payload: object = payload

        def json(self) -> object:
            return self._payload

        def raise_for_status(self) -> None:
            if self.status_code >= 400:
                msg = "upstream error"
                raise httpx2.HTTPStatusError(
                    msg,
                    request=httpx2.Request("GET", "https://signal.forge-ci.com"),
                    response=httpx2.Response(self.status_code),
                )

    class _FakeClient:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(self, url: str, headers: dict[str, str] | None = None) -> _FakeResp:
            _ = headers
            calls.append(("GET", url, None))
            if url.endswith("/v2/settings"):
                return _FakeResp(
                    200,
                    {
                        "generated_at_ms": 1000,
                        "operating_hours": {},
                        "fleet_settings": {},
                        "schema": [],
                    },
                )
            if "/v2/settings/audit" in url:
                return _FakeResp(200, [])
            return _FakeResp(404, {})

        async def put(
            self,
            url: str,
            headers: dict[str, str] | None = None,
            json: object = None,
        ) -> _FakeResp:
            _ = headers
            calls.append(("PUT", url, json))
            return _FakeResp(
                200,
                {
                    "host": "dell-jw22zc3",
                    **put_payload,
                    "revision": 1,
                    "updated_by": "6856673",
                    "updated_at_ms": 2000,
                    "evaluation": {
                        "state": "draining",
                        "is_non_24_7": True,
                        "override_active": False,
                        "summary": "08:00-22:00 PT (kill 23:30)",
                    },
                },
            )

    def _make_client(**_kw: object) -> _FakeClient:
        return _FakeClient()

    monkeypatch.setattr(settings_api, "http_client", _make_client)

    exp = int(time.time()) + 3600
    payload = f"6856673:{exp}"
    key = b"test-signing-key-32-bytes-minimum!!"
    sig = hmac.new(key, f"dashboard:{payload}".encode(), "sha256").hexdigest()
    client.cookies.set("__Host-forge-session", f"{payload}.{sig}")

    resp_no_origin = client.put("/api/settings/operating-hours/dell-jw22zc3", json=put_payload)
    assert resp_no_origin.status_code == 403

    resp_ok = client.put(
        "/api/settings/operating-hours/dell-jw22zc3",
        headers={"Origin": "https://forge-ci.com"},
        json=put_payload,
    )
    assert resp_ok.status_code == 200
    assert resp_ok.json()["evaluation"]["is_non_24_7"] is True

    resp_bad = client.put(
        "/api/settings/fleet/FORGE_ADMIN_KEY",
        headers={"Origin": "https://forge-ci.com"},
        json={"value": "x", "reason": "bad"},
    )
    assert resp_bad.status_code == 422
