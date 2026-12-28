from __future__ import annotations

import hashlib
import hmac
import json
from typing import TYPE_CHECKING

import pytest
from fastapi.testclient import TestClient

from forge_dash.app import create_app
from forge_dash.config import Settings
from forge_dash.dispatcher_telemetry import (
    DispatcherTelemetry,
    StaticLaneStatus,
    StaticLaneStatusKind,
)
from forge_dash.fleet_policy import (
    ActionReceipt,
    DeployModePhase,
    DeployModeStatus,
    DeployStatus,
    FleetHost,
    FleetHostState,
    FleetObservation,
    FleetPolicy,
    StaticLaneBlocker,
    UnblockCheckKind,
    fleet_host,
    parse_justified_standing,
)
from forge_dash.git_ops import PoolHost
from forge_dash.git_ops_pool import SignalPool, SignalStatus
from forge_dash.models import DiskJanitorMount, DiskJanitorState, DiskJanitorStatus, Sample
from forge_metrics_agent import ColdTelemetryGate, encode_ingest_envelope, fleet_observation

if TYPE_CHECKING:
    from pathlib import Path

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
    assert fleet_observation(drain, deploy, now=float(NOW)) == {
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
    assert row.state is FleetHostState.DEPLOYING
    assert row.drain is None
    assert row.deploy is not None
    assert row.deploy.ref == "309abc"

    assert (
        fleet_host(
            HOST, online=True, observation=FleetObservation(), now=NOW, dispatcher=None
        ).state
        is FleetHostState.SERVING
    )
    assert (
        fleet_host(HOST, online=True, observation=None, now=NOW, dispatcher=None).state
        is FleetHostState.UNKNOWN
    )
    assert (
        fleet_host(HOST, online=False, observation=observation, now=NOW, dispatcher=None).state
        is FleetHostState.OFFLINE
    )


async def capacity(_pool: SignalPool) -> list[PoolHost]:
    return [PoolHost(host=HOST, lane="forge-ci", age_s=5, busy=1, max=24, queued=2)]


async def policy_hash(_ledger: SignalStatus) -> str:
    return "sha256:test-policy"


def test_fleet_feed_and_requests(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    headers = owner_headers(monkeypatch)
    monkeypatch.setattr(SignalPool, "lanes", capacity)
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
            HOST: FleetHostState.DRAINING,
            "dell-fsx3mn2": FleetHostState.OFFLINE,
            "dell-jw09673": FleetHostState.OFFLINE,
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


def test_fleet_host_integrates_autonomous_deploy_mode_status(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    draining = DeployModeStatus(
        phase=DeployModePhase.DRAINING,
        updated_at=NOW - 2,
        deploy_id="dm-42",
        ref="abcdef1234567",
        reason="waiting for 2 jobs",
    )
    row = fleet_host(
        HOST, online=True, observation=None, now=NOW, dispatcher=None, deploy_mode=draining
    )
    assert row.state is FleetHostState.DRAINING
    assert row.drain is not None
    assert row.drain.owner == "forge-deploy-mode"
    assert row.drain.reason == "waiting for 2 jobs"
    assert row.drain.rollout_id == "dm-42"
    assert row.deploy is not None
    assert row.deploy.step == "draining"
    assert row.deploy.ref == "abcdef1234567"
    assert row.deploy_mode == draining

    switching = draining.model_copy(update={"phase": DeployModePhase.SWITCHING})
    assert (
        fleet_host(
            HOST, online=True, observation=None, now=NOW, dispatcher=None, deploy_mode=switching
        ).state
        is FleetHostState.DEPLOYING
    )
    idle = DeployModeStatus(phase=DeployModePhase.IDLE, updated_at=NOW - 2)
    assert (
        fleet_host(
            HOST, online=True, observation=None, now=NOW, dispatcher=None, deploy_mode=idle
        ).state
        is FleetHostState.SERVING
    )
    offline = fleet_host(
        HOST, online=False, observation=None, now=NOW, dispatcher=None, deploy_mode=draining
    )
    assert offline.state is FleetHostState.OFFLINE
    assert offline.deploy_mode is None

    # End-to-end through /api/git-ops/fleet.
    headers = owner_headers(monkeypatch)
    monkeypatch.setattr(SignalPool, "lanes", capacity)
    monkeypatch.setattr(SignalStatus, "policy_hash", policy_hash)
    app, dashboard = create_app(Settings(legacy_ingest=True), clock=lambda: NOW)
    dashboard.store.add(HOST, Sample.model_construct(ts=NOW - 2, deploy_mode=draining))
    with TestClient(app, base_url=ORIGIN) as client:
        response = client.get(PATH, headers=headers)
        assert response.status_code == 200
        feed = FleetPolicy.model_validate_json(response.content)
        host = next(entry for entry in feed.hosts if entry.host == HOST)
        assert host.state is FleetHostState.DRAINING
        assert host.deploy_mode == draining
        assert host.drain is not None
        assert host.drain.reason == "waiting for 2 jobs"


def test_live_dell_keeps_fleet_lanes_between_minute_reports(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    host = "dell-jw09673"

    async def lanes(_pool: SignalPool) -> list[PoolHost]:
        return [
            PoolHost(host=host, lane="forge-ci", age_s=55, busy=1, max=10, queued=0),
            PoolHost(host=host, lane="expired", age_s=120, busy=1, max=10, queued=0),
        ]

    headers = owner_headers(monkeypatch)
    monkeypatch.setattr(SignalPool, "lanes", lanes)
    monkeypatch.setattr(SignalStatus, "policy_hash", policy_hash)
    app, dashboard = create_app(Settings(legacy_ingest=True), clock=lambda: NOW)
    dashboard.store.add(host, Sample.model_construct(ts=NOW - 2))
    with TestClient(app, base_url=ORIGIN) as client:
        feed = FleetPolicy.model_validate_json(client.get(PATH, headers=headers).content)
        row = next(entry for entry in feed.hosts if entry.host == host)
        assert [lane.lane for lane in row.lanes] == ["forge-ci"]


def test_fleet_policy_returns_all_org_lanes_per_host(monkeypatch: pytest.MonkeyPatch) -> None:
    async def multi_lane(_pool: SignalPool) -> list[PoolHost]:
        return [
            PoolHost(host=HOST, lane="talos-hq", age_s=8, busy=5, max=12, queued=1, starting=1),
            PoolHost(host=HOST, lane="forge-ci", age_s=9, busy=14, max=24, queued=2, starting=3),
            PoolHost(host=HOST, lane="stale-org", age_s=999, busy=4, max=8, queued=0),
        ]

    headers = owner_headers(monkeypatch)
    monkeypatch.setattr(SignalPool, "lanes", multi_lane)
    monkeypatch.setattr(SignalStatus, "policy_hash", policy_hash)
    app, _ = create_app(Settings(legacy_ingest=True), clock=lambda: NOW)
    with TestClient(app, base_url=ORIGIN) as client:
        response = client.get(PATH, headers=headers)
        assert response.status_code == 200
        policy = FleetPolicy.model_validate_json(response.content)
        host = next(entry for entry in policy.hosts if entry.host == HOST)
        assert [(lane.lane, lane.busy, lane.max, lane.queued) for lane in host.lanes] == [
            ("forge-ci", 14, 24, 2),
            ("talos-hq", 5, 12, 1),
        ]
        assert host.busy == 19
        assert host.capacity == 24
        assert host.queued == 3


def test_fleet_host_janitor_and_health_red_reasons() -> None:
    ok_janitor = DiskJanitorStatus(
        observed_at=NOW - 10,
        overall_state=DiskJanitorState.OK,
        mounts=[
            DiskJanitorMount(
                path="/var/lib/containers",
                tier="fast",
                fs_type="xfs",
                present=True,
                state=DiskJanitorState.OK,
                used_pct=42.0,
                target_pct=75.0,
            )
        ],
    )
    ok_row = fleet_host(
        HOST,
        online=True,
        observation=FleetObservation(),
        now=NOW,
        dispatcher=None,
        disk_janitor=ok_janitor,
    )
    assert ok_row.disk_janitor == ok_janitor
    assert ok_row.health_red_reasons == []

    prune_janitor = DiskJanitorStatus(
        observed_at=NOW - 10,
        overall_state=DiskJanitorState.PRUNE,
        mounts=[
            DiskJanitorMount(
                path="/",
                tier="root",
                fs_type="ext4",
                present=True,
                state=DiskJanitorState.WARN,
                used_pct=81.0,
                target_pct=80.0,
            ),
            DiskJanitorMount(
                path="/var/lib/containers",
                tier="fast",
                fs_type="xfs",
                present=True,
                state=DiskJanitorState.PRUNE,
                used_pct=88.4,
                target_pct=75.0,
            ),
        ],
    )
    failed_mode = DeployModeStatus(
        phase=DeployModePhase.FAILED,
        updated_at=NOW - 20,
        deploy_id="dm-99",
        last_error="switch timed out",
    )
    stale_status = DeployStatus.model_validate(
        {
            "observed_at": NOW - 5,
            "active_jobs": 0,
            "drain": {"present": False},
            "phase": "idle",
            "status_updated_at": NOW - 605,
        }
    )
    red_row = fleet_host(
        HOST,
        online=True,
        observation=FleetObservation(),
        now=NOW,
        dispatcher=None,
        deploy_mode=failed_mode,
        deploy_status=stale_status,
        disk_janitor=prune_janitor,
    )
    assert red_row.disk_janitor == prune_janitor
    assert red_row.health_red_reasons == [
        "disk janitor prune: /var/lib/containers 88%/75%",
        "deploy-mode failed: switch timed out",
        "deploy controller stale (10m since update)",
    ]

    # Boundary: exactly 600s is not stale.
    boundary_status = DeployStatus.model_validate(
        {
            "observed_at": NOW,
            "active_jobs": 0,
            "drain": {"present": False},
            "phase": "idle",
            "status_updated_at": NOW - 600,
        }
    )
    boundary_row = fleet_host(
        HOST,
        online=True,
        observation=FleetObservation(),
        now=NOW,
        dispatcher=None,
        deploy_status=boundary_status,
    )
    assert boundary_row.health_red_reasons == []

    # Rolled back deploy_mode also triggers a red reason.
    rolled_back = DeployModeStatus(
        phase=DeployModePhase.ROLLED_BACK, updated_at=NOW - 5, deploy_id="dm-100"
    )
    rb_row = fleet_host(
        HOST,
        online=True,
        observation=FleetObservation(),
        now=NOW,
        dispatcher=None,
        deploy_mode=rolled_back,
    )
    assert rb_row.health_red_reasons == ["deploy-mode rolled_back (dm-100)"]

    # Offline hides cached janitor and red reasons.
    offline_row = fleet_host(
        HOST,
        online=False,
        observation=FleetObservation(),
        now=NOW,
        dispatcher=None,
        deploy_mode=failed_mode,
        deploy_status=stale_status,
        disk_janitor=prune_janitor,
    )
    assert offline_row.disk_janitor is None
    assert offline_row.health_red_reasons == []


def test_fleet_endpoint_exposes_cached_disk_janitor_and_red_reasons(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers = owner_headers(monkeypatch)
    monkeypatch.setattr(SignalPool, "lanes", capacity)
    monkeypatch.setattr(SignalStatus, "policy_hash", policy_hash)
    app, dashboard = create_app(Settings(legacy_ingest=True), clock=lambda: NOW)
    janitor = DiskJanitorStatus(
        observed_at=NOW - 20,
        overall_state=DiskJanitorState.EMERGENCY,
        mounts=[
            DiskJanitorMount(
                path="/var/lib/containers",
                tier="fast",
                fs_type="xfs",
                present=True,
                state=DiskJanitorState.EMERGENCY,
                used_pct=94.2,
                target_pct=75.0,
            )
        ],
    )
    # First sample carries disk_janitor; subsequent sample omits it (60s cadence vs 5s sample).
    dashboard.store.add(HOST, Sample.model_construct(ts=NOW - 20, disk_janitor=janitor))
    dashboard.store.add(HOST, Sample.model_construct(ts=NOW - 2, fleet=FleetObservation()))
    with TestClient(app, base_url=ORIGIN) as client:
        response = client.get(PATH, headers=headers)
        assert response.status_code == 200
        policy = FleetPolicy.model_validate_json(response.content)
        host = next(entry for entry in policy.hosts if entry.host == HOST)
        assert host.disk_janitor == janitor
        assert host.health_red_reasons == ["disk janitor emergency: /var/lib/containers 94%/75%"]


def test_fleet_policy_exposes_static_lanes_and_parses_justified_standing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    install_url = "https://github.com/apps/forge-quick-runners/installations/new"
    static_lane = StaticLaneStatus(
        lane="twp",
        org="TechWatchProject",
        count=8,
        online=0,
        status=StaticLaneStatusKind.EXEMPTION_STALE,
        blocker="missing_github_app",
        reason="TechWatchProject has no dispatcher App",
        preferred_path="dynamic_jit",
        install_url=install_url,
        discovered_installation_id=193439247,
    )
    telemetry = DispatcherTelemetry(observed_at=NOW - 4.0, static_lanes=[static_lane])
    row = fleet_host(
        HOST,
        online=True,
        observation=FleetObservation(),
        now=NOW,
        dispatcher=None,
        dispatcher_telemetry=telemetry,
    )
    assert row.static_lanes == [static_lane]
    # Static-runner guardrails are non-blocking warnings, not red health errors.
    assert row.health_red_reasons == []

    offline_row = fleet_host(
        HOST,
        online=False,
        observation=FleetObservation(),
        now=NOW,
        dispatcher=None,
        dispatcher_telemetry=telemetry,
    )
    assert offline_row.static_lanes == []

    # Structured + legacy justified_standing parsing from fleet.yaml documents.
    parsed = parse_justified_standing(
        {
            "justified_standing": [
                {
                    "host": "dell-fsx3mn2",
                    "lane": "twp",
                    "blocker": "missing_github_app",
                    "unblock_check": {
                        "kind": "github_app_installed",
                        "app_slug": "forge-quick-runners",
                        "org": "TechWatchProject",
                    },
                    "preferred_path": "dynamic_jit",
                    "reason": "TechWatchProject has no dispatcher App",
                },
                {
                    "host": "dell-jw22zc3",
                    "lane": "legacy-lab",
                    "reason": "Legacy free-text entry",
                },
            ]
        }
    )
    assert len(parsed) == 2
    assert parsed[0].blocker is StaticLaneBlocker.MISSING_GITHUB_APP
    assert parsed[0].unblock_check is not None
    assert parsed[0].unblock_check.kind is UnblockCheckKind.GITHUB_APP_INSTALLED
    assert parsed[0].unblock_check.org == "TechWatchProject"
    assert parsed[1].lane == "legacy-lab"
    assert parsed[1].blocker is None

    # End-to-end through /api/git-ops/fleet.
    headers = owner_headers(monkeypatch)
    monkeypatch.setattr(SignalPool, "lanes", capacity)
    monkeypatch.setattr(SignalStatus, "policy_hash", policy_hash)
    app, dashboard = create_app(Settings(legacy_ingest=True), clock=lambda: NOW)
    dashboard.store.add(HOST, Sample.model_construct(ts=NOW - 4, dispatcher_telemetry=telemetry))
    with TestClient(app, base_url=ORIGIN) as client:
        response = client.get(PATH, headers=headers)
        assert response.status_code == 200
        policy = FleetPolicy.model_validate_json(response.content)
        host = next(entry for entry in policy.hosts if entry.host == HOST)
        assert host.static_lanes == [static_lane]


def test_fleet_policy_auto_includes_dynamic_dell_hosts(monkeypatch: pytest.MonkeyPatch) -> None:
    configured_dell = "dell-tok0001"
    signal_dell = "dell-sig0002"

    async def lanes(_pool: SignalPool) -> list[PoolHost]:
        return [
            PoolHost(host=configured_dell, lane="forge-ci", age_s=5, busy=2, max=16, queued=0),
            PoolHost(host=signal_dell, lane="obs-rust", age_s=5, busy=1, max=8, queued=0),
        ]

    headers = owner_headers(monkeypatch)
    monkeypatch.setattr(SignalPool, "lanes", lanes)
    monkeypatch.setattr(SignalStatus, "policy_hash", policy_hash)
    app, dashboard = create_app(
        Settings(legacy_ingest=True, token_hashes={configured_dell: "a" * 64}),
        clock=lambda: NOW,
    )
    dashboard.store.add(
        configured_dell, Sample.model_construct(ts=NOW - 2, fleet=FleetObservation())
    )
    body = {"action": "drain", "reason": "maintenance", "deadline_minutes": 30}
    with TestClient(app, base_url=ORIGIN) as client:
        policy = FleetPolicy.model_validate_json(client.get(PATH, headers=headers).content)
        rows = {entry.host: entry for entry in policy.hosts}
        assert configured_dell in rows
        assert rows[configured_dell].state is FleetHostState.SERVING
        assert rows[configured_dell].busy == 2
        assert signal_dell in rows
        assert rows[signal_dell].busy == 1
        assert (
            client.post(
                f"{PATH}/{configured_dell}/requests", json=body, headers=headers
            ).status_code
            == 202
        )
        assert (
            client.post(f"{PATH}/{signal_dell}/requests", json=body, headers=headers).status_code
            == 404
        )


_INGEST_TOKEN = "fleet-ingest-token"  # noqa: S105 - test fixture
_HOT: dict[str, object] = {
    "cpu_pct": 12.5,
    "cpu_count": 64,
    "load1": 1.0,
    "load5": 1.0,
    "load15": 1.0,
    "mem_total_bytes": 128 * 2**30,
    "mem_used_bytes": 2**30,
    "swap_total_bytes": 0,
    "swap_used_bytes": 0,
    "net_rx_bps": 0.0,
    "net_tx_bps": 0.0,
    "disk_read_bps": 0.0,
    "disk_write_bps": 0.0,
    "uptime_s": 3600.0,
}
_COLD: dict[str, object] = {
    "fleet": {
        "drain": {"owner": "operator", "reason": "maintenance", "expires_at": NOW + 600},
        "deploy": {"step": "draining", "ref": "309abc"},
    },
    "deploy_status": {"observed_at": NOW - 3, "active_jobs": 2, "drain": {"present": True}},
    "deploy_mode": {"phase": "draining", "updated_at": NOW - 2, "deploy_id": "dm-42"},
}


@pytest.mark.parametrize("protobuf", [False, True])
def test_fleet_feed_keeps_cold_blocks_across_hot_only_samples(
    monkeypatch: pytest.MonkeyPatch, *, protobuf: bool
) -> None:
    headers = owner_headers(monkeypatch)
    monkeypatch.setattr(SignalPool, "lanes", capacity)
    monkeypatch.setattr(SignalStatus, "policy_hash", policy_hash)
    clock = [float(NOW)]
    settings = Settings(
        legacy_ingest=True,
        token_hashes={HOST: hashlib.sha256(_INGEST_TOKEN.encode()).hexdigest()},
    )
    app, _ = create_app(settings, clock=lambda: clock[0])
    gate = ColdTelemetryGate()
    auth = {"Authorization": f"Bearer {_INGEST_TOKEN}", "X-Forge-Host": HOST}
    with TestClient(app, base_url=ORIGIN) as client:

        def tick() -> dict[str, object]:
            """One agent tick: the cold blocks travel only while the server lacks them."""
            payload = gate.apply({**_HOT, **_COLD}, clock[0])
            if protobuf:
                response = client.post(
                    "/api/v2/ingest",
                    content=encode_ingest_envelope(payload),
                    headers={**auth, "Content-Type": "application/x-protobuf"},
                )
            else:
                response = client.post("/api/ingest", json=payload, headers=auth)
            assert response.status_code == 204
            gate.settle(response.status_code, clock[0])
            return payload

        def row() -> FleetHost:
            feed = FleetPolicy.model_validate_json(client.get(PATH, headers=headers).content)
            return next(entry for entry in feed.hosts if entry.host == HOST)

        assert set(_COLD) <= set(tick())
        first = row()
        assert first.state is FleetHostState.DRAINING
        assert first.drain is not None
        assert first.drain.owner == "operator"
        assert first.deploy is not None
        assert first.deploy.ref == "309abc"
        assert first.deploy_status == DeployStatus.model_validate(_COLD["deploy_status"])
        assert first.deploy_mode == DeployModeStatus.model_validate(_COLD["deploy_mode"])

        for _ in range(3):
            clock[0] += 5
            assert not set(_COLD) & set(tick())
            assert row() == first
