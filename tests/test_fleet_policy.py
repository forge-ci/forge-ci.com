from __future__ import annotations

import hmac
import json
from typing import TYPE_CHECKING

from fastapi.testclient import TestClient

from forge_dash.app import create_app
from forge_dash.config import Settings
from forge_dash.fleet_policy import ActionReceipt, FleetObservation, FleetPolicy, fleet_host
from forge_dash.git_ops import PoolHost
from forge_dash.git_ops_pool import SignalPool, SignalStatus
from forge_dash.models import Sample
from forge_metrics_agent import fleet_observation

if TYPE_CHECKING:
    from pathlib import Path

    import pytest

NOW = 1_795_580_100
HOST = "dell-jw22zc3"
SIGNING_KEY = "test-only-signing-key-" * 2
ORIGIN = "https://forge-ci.com"
PATH = "/api/git-ops/fleet"


def owner_headers(monkeypatch: pytest.MonkeyPatch) -> dict[str, str]:
    monkeypatch.setenv("FORGE_SOLDR_GITHUB_CLIENT_ID", "test-client")
    monkeypatch.setenv("FORGE_SOLDR_GITHUB_CLIENT_SECRET", "test-secret")
    monkeypatch.setenv("FORGE_SOLDR_GITHUB_CUSTOMER_ID", "123")
    monkeypatch.setenv("FORGE_SOLDR_SIGNING_KEY", SIGNING_KEY)
    payload = f"123:{NOW + 60}"
    signature = hmac.digest(SIGNING_KEY.encode(), f"dashboard:{payload}".encode(), "sha256").hex()
    return {"Cookie": f"__Host-forge-session={payload}.{signature}", "Origin": ORIGIN}


def test_marker_observation(tmp_path: Path) -> None:
    drain = tmp_path / "run"
    deploy = tmp_path / "deploy"
    assert fleet_observation(drain, deploy) is None
    drain.mkdir()
    deploy.mkdir()
    assert fleet_observation(drain, deploy) == {}
    (drain / "drain").write_text("malformed", encoding="utf-8")
    assert fleet_observation(drain, deploy) == {"drain": {}}
    intent = {"owner": "manual", "reason": "upgrade", "expires_at": NOW + 60}
    (drain / "drain").write_text(json.dumps(intent), encoding="utf-8")
    (deploy / "lock").write_text(
        '{"state":"switching","ref":"main","owner":"operator"}', encoding="utf-8"
    )
    assert fleet_observation(drain, deploy) == {
        "drain": intent,
        "deploy": {"step": "switching", "ref": "main", "owner": "operator"},
    }


def test_old_drains_expire_and_lock_phase_is_respected() -> None:
    observation = FleetObservation.model_validate(
        {
            "drain": {"expires_at": NOW},
            "deploy": {"step": "switching", "ref": "309abc"},
        }
    )
    row = fleet_host(HOST, online=True, observation=observation, now=NOW, dispatcher=None)
    assert row.state == "deploying"
    assert row.drain is None
    assert row.deploy is not None
    assert row.deploy.ref == "309abc"

    assert (
        fleet_host(
            HOST, online=True, observation=FleetObservation(), now=NOW, dispatcher=None
        ).state
        == "serving"
    )
    assert (
        fleet_host(HOST, online=True, observation=None, now=NOW, dispatcher=None).state == "unknown"
    )
    assert (
        fleet_host(HOST, online=False, observation=observation, now=NOW, dispatcher=None).state
        == "offline"
    )


async def capacity(_pool: SignalPool) -> list[PoolHost]:
    return [PoolHost(host=HOST, lane="forge-ci", age_s=5, busy=1, max=24, queued=2)]


async def policy_hash(_ledger: SignalStatus) -> str:
    return "sha256:test-policy"


def test_fleet_feed_and_requests(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    headers = owner_headers(monkeypatch)
    monkeypatch.setattr(SignalPool, "hosts", capacity)
    monkeypatch.setattr(SignalStatus, "policy_hash", policy_hash)
    app, dashboard = create_app(Settings(legacy_ingest=True), clock=lambda: NOW)
    dashboard.store.add(
        HOST,
        Sample.model_construct(
            ts=NOW - 3,
            fleet=FleetObservation.model_validate(
                {
                    "drain": {
                        "owner": "operator",
                        "reason": "maintenance",
                        "expires_at": NOW + 120,
                    },
                    "deploy": {"step": "draining", "ref": "309abc"},
                }
            ),
        ),
    )
    request_path = f"{PATH}/{HOST}/requests"
    body = {"action": "drain", "reason": "  Prepare upgrade  ", "deadline_minutes": 90}
    with TestClient(app, base_url=ORIGIN) as client:
        assert client.get(PATH).status_code == 401
        assert client.post(request_path, json=body, headers={"Origin": ORIGIN}).status_code == 401
        assert (
            client.post(
                request_path, json=body, headers={**headers, "Origin": "https://elsewhere.test"}
            ).status_code
            == 403
        )
        assert (
            client.post(request_path, json=body, headers={"Cookie": headers["Cookie"]}).status_code
            == 403
        )
        assert (
            client.post(f"{PATH}/admin-droplet/requests", json=body, headers=headers).status_code
            == 404
        )
        assert (
            client.post(
                request_path, json={**body, "deadline_minutes": 361}, headers=headers
            ).status_code
            == 422
        )
        assert (
            client.post(request_path, json={**body, "reason": " "}, headers=headers).status_code
            == 422
        )
        assert (
            client.post(
                request_path, json={**body, "actor": "spoofed"}, headers=headers
            ).status_code
            == 422
        )
        response = client.get(PATH, headers=headers)
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == "private, no-store"
        policy = FleetPolicy.model_validate_json(response.content)
        assert policy.always_drain_before_update
        assert policy.signal_policy_hash == "sha256:test-policy"
        assert {row.host: row.state for row in policy.hosts} == {
            HOST: "draining",
            "dell-fsx3mn2": "offline",
        }
        host = next(row for row in policy.hosts if row.host == HOST)
        assert (host.busy, host.capacity, host.queued) == (1, 24, 2)
        assert host.deploy is not None
        assert host.deploy.ref == "309abc"
        response = client.post(request_path, json=body, headers=headers)
        assert response.status_code == 202
        receipt = ActionReceipt.model_validate_json(response.content)
        assert (receipt.status, receipt.actor, receipt.reason) == (
            "requested",
            "github:123",
            "Prepare upgrade",
        )
        assert receipt.expires_at == NOW + 90 * 60
        assert f"fleet_action_requested {receipt.model_dump_json()}" in caplog.messages
        response = client.post(
            request_path, json={"action": "undrain", "reason": "update cancelled"}, headers=headers
        )
        assert response.status_code == 202
        assert ActionReceipt.model_validate_json(response.content).expires_at is None
        assert FleetPolicy.model_validate_json(client.get(PATH, headers=headers).content) == policy
