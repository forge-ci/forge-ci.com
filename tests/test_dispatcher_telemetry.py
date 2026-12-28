"""gh-runner#752 (PR 2): dispatcher lane-report telemetry (holds, materialize,
live_drift, revision/policy/knob drift, project_quotas) end-to-end."""

from __future__ import annotations

import hmac
import json
from typing import TYPE_CHECKING

import pytest
from fastapi.testclient import TestClient
from pydantic import TypeAdapter, ValidationError

from forge_dash.app import create_app
from forge_dash.config import Settings
from forge_dash.dispatcher_telemetry import (
    DispatcherTelemetry,
    MaterializeState,
    ProjectQuotaFsType,
    StaticLaneStatusKind,
)
from forge_dash.fleet_policy import FleetObservation, FleetPolicy, fleet_host
from forge_dash.git_ops_pool import SignalPool, SignalStatus
from forge_dash.models import HostStatus, IngestSample, Sample
from forge_dash.store import MetricsStore
from forge_metrics_agent import (
    OPTIONAL_INGEST_FIELDS,
    HostIngestPayload,
    IngestFieldFilter,
    IngestResponse,
    attach_host_telemetry,
    read_dispatcher_telemetry,
    send_sample,
)

if TYPE_CHECKING:
    from pathlib import Path

    from forge_dash.git_ops import PoolHost

NOW = 1_796_600_000
HOST_A = "dell-fsx3mn2"
HOST_B = "dell-jw22zc3"
SIGNING_KEY = "test-only-signing-key-" * 2
ORIGIN = "https://forge-ci.com"


def _owner_headers(monkeypatch: pytest.MonkeyPatch) -> dict[str, str]:
    monkeypatch.setenv("FORGE_SOLDR_GITHUB_CLIENT_ID", "test-client")
    monkeypatch.setenv("FORGE_SOLDR_GITHUB_CLIENT_SECRET", "test-secret")
    monkeypatch.setenv("FORGE_SOLDR_GITHUB_CUSTOMER_ID", "123")
    monkeypatch.setenv("FORGE_SOLDR_SIGNING_KEY", SIGNING_KEY)
    payload = f"123:{NOW + 60}"
    signature = hmac.digest(SIGNING_KEY.encode(), f"dashboard:{payload}".encode(), "sha256").hex()
    return {"Cookie": f"__Host-forge-session={payload}.{signature}", "Origin": ORIGIN}


def _full_lane_report(updated_at: float = NOW - 5.0) -> dict[str, object]:
    return {
        "updated_at": updated_at,
        "lanes": [],
        "gh_runner_revision": "abcdef1234567890",
        "policy_hash": "sha256:" + "1" * 64,
        "knob_hash": "sha256:" + "2" * 64,
        "holds": [
            {
                "lane": "forge-ci",
                "kind": "memory",
                "reason": "memory pressure > 90%",
                "started_at": updated_at - 120.0,
                "deadline": updated_at + 180.0,
            }
        ],
        "host_hold_reason": "janitor emergency on /var/lib/containers",
        "lane_hold_reasons": {"forge-ci": "memory pressure > 90%"},
        "materialize": [
            {
                "base": "rust/gen-42",
                "state": "running",
                "started_at": int(updated_at) - 45,
                "elapsed_s": 45.2,
                "timeout_s": 600,
                "attempts": 2,
                "last_error": "",
            },
            {
                "base": "python/gen-9",
                "state": "failed",
                "started_at": int(updated_at) - 300,
                "elapsed_s": 600.0,
                "timeout_s": 600,
                "attempts": 3,
                "last_error": "materialize-base timed out after 600s",
            },
        ],
        "live_drift": {
            "counts": {"not_applied": 2, "unmanaged": 1, "pending_reboot": 0},
            "enforce": True,
            "timestamp": int(updated_at) - 10,
            "elapsed_s": 0.42,
        },
        "project_quotas": {
            "timestamp": updated_at - 30.0,
            "fs_type": "xfs",
            "projects": {
                "containers": {
                    "id": 1001,
                    "used_bytes": 120 * (1 << 30),
                    "limit_bytes": 400 * (1 << 30),
                },
                "caches": {
                    "id": 1002,
                    "used_bytes": 50 * (1 << 30),
                },
            },
        },
    }


def test_read_dispatcher_telemetry_parses_bounds_and_checks_freshness(tmp_path: Path) -> None:
    path = tmp_path / "lane-report.json"
    assert read_dispatcher_telemetry(path, NOW) is None

    # Empty legacy report (no telemetry fields) returns None.
    path.write_text(json.dumps({"updated_at": NOW - 5, "lanes": []}), encoding="utf-8")
    assert read_dispatcher_telemetry(path, NOW) is None

    # Full report parses and validates cleanly against Pydantic model + IngestSample.
    raw = _full_lane_report()
    path.write_text(json.dumps(raw), encoding="utf-8")
    parsed = read_dispatcher_telemetry(path, NOW)
    assert parsed is not None
    assert parsed["observed_at"] == NOW - 5.0
    model = DispatcherTelemetry.model_validate(parsed)
    assert model.gh_runner_revision == "abcdef1234567890"
    assert len(model.holds) == 1
    assert model.holds[0].lane == "forge-ci"
    assert model.host_hold_reason == "janitor emergency on /var/lib/containers"
    assert model.lane_hold_reasons == {"forge-ci": "memory pressure > 90%"}
    assert len(model.materialize) == 2
    assert model.materialize[1].state is MaterializeState.FAILED
    assert model.live_drift is not None
    assert model.live_drift.counts.not_applied == 2
    assert model.project_quotas is not None
    assert model.project_quotas.fs_type is ProjectQuotaFsType.XFS
    assert model.project_quotas.projects["caches"].limit_bytes is None

    # Stale (> 300s) returns None.
    assert read_dispatcher_telemetry(path, NOW + 301) is None

    # Overlong strings are bounded and malformed entries are dropped without failing validation.
    noisy = _full_lane_report()
    noisy["host_hold_reason"] = "x" * 500
    noisy["holds"] = [
        {"lane": "bad"},  # missing fields
        {
            "lane": "l" * 100,
            "kind": "k" * 100,
            "reason": "r" * 400,
            "started_at": NOW - 10,
            "deadline": NOW + 10,
        },
    ]
    path.write_text(json.dumps(noisy), encoding="utf-8")
    bounded = read_dispatcher_telemetry(path, NOW)
    assert bounded is not None
    bounded_model = DispatcherTelemetry.model_validate(bounded)
    assert bounded_model.host_hold_reason == "x" * 240
    assert len(bounded_model.holds) == 1
    assert len(bounded_model.holds[0].reason) == 240

    # attach_host_telemetry wires dispatcher_telemetry from lane_report_path.
    values: dict[str, object] = {}
    attach_host_telemetry(
        values,
        NOW,
        btrfs_layers_path=tmp_path / "missing-btrfs.json",
        disk_janitor_path=tmp_path / "missing-janitor.json",
        deploy_mode_path=tmp_path / "missing-deploy.json",
        lane_report_path=path,
    )
    assert "dispatcher_telemetry" in values

    wire = HostIngestPayload(
        cpu_pct=1.0,
        cpu_count=4,
        load1=0.1,
        load5=0.1,
        load15=0.1,
        mem_total_bytes=1 << 30,
        mem_used_bytes=1 << 20,
        swap_total_bytes=0,
        swap_used_bytes=0,
        net_rx_bps=0.0,
        net_tx_bps=0.0,
        disk_read_bps=0.0,
        disk_write_bps=0.0,
        uptime_s=10.0,
        dispatcher_telemetry=parsed,
    ).to_wire()
    sample = IngestSample.model_validate(wire)
    assert sample.dispatcher_telemetry == model


def test_dispatcher_telemetry_extra_forbidden_and_n_minus_1_single_retry() -> None:
    assert "dispatcher_telemetry" in OPTIONAL_INGEST_FIELDS
    with pytest.raises(ValidationError):
        DispatcherTelemetry.model_validate({"observed_at": NOW, "unexpected_key": 1})

    seen: list[dict[str, object]] = []

    def n_minus_1_server(payload: dict[str, object]) -> IngestResponse:
        seen.append(dict(payload))
        if "dispatcher_telemetry" in payload:
            return IngestResponse(
                status=422,
                body=json.dumps(
                    {
                        "detail": [
                            {
                                "type": "extra_forbidden",
                                "loc": ["body", "dispatcher_telemetry"],
                                "msg": "Extra inputs are not permitted",
                            }
                        ]
                    }
                ).encode(),
            )
        return IngestResponse(status=204)

    payload: dict[str, object] = {
        "cpu_pct": 1.0,
        "dispatcher_telemetry": {"observed_at": NOW, "gh_runner_revision": "abc123"},
    }
    status = send_sample(n_minus_1_server, payload, IngestFieldFilter(), now_mono=100.0)
    assert status == 204
    assert len(seen) == 2
    assert "dispatcher_telemetry" in seen[0]
    assert "dispatcher_telemetry" not in seen[1]


def test_store_caches_dispatcher_telemetry_and_hosts_endpoint_exposes_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = MetricsStore([HOST_A], retention_s=3600)
    t1 = DispatcherTelemetry.model_validate({"observed_at": NOW - 20.0, "gh_runner_revision": "r1"})
    t_old = DispatcherTelemetry.model_validate(
        {"observed_at": NOW - 40.0, "gh_runner_revision": "r0"}
    )
    t2 = DispatcherTelemetry.model_validate({"observed_at": NOW - 5.0, "gh_runner_revision": "r2"})
    store.add(HOST_A, Sample.model_construct(ts=NOW - 15.0, dispatcher_telemetry=t1))
    assert store.latest_dispatcher_telemetry(HOST_A) == t1
    store.add(HOST_A, Sample.model_construct(ts=NOW - 10.0, dispatcher_telemetry=t_old))
    assert store.latest_dispatcher_telemetry(HOST_A) == t1
    store.add(HOST_A, Sample.model_construct(ts=NOW - 2.0, dispatcher_telemetry=t2))
    assert store.latest_dispatcher_telemetry(HOST_A) == t2

    headers = _owner_headers(monkeypatch)
    app, dashboard = create_app(Settings(legacy_ingest=True), clock=lambda: NOW)
    base_sample = Sample(
        ts=NOW - 2.0,
        cpu_pct=5.0,
        cpu_count=16,
        load1=0.5,
        load5=0.4,
        load15=0.3,
        mem_total_bytes=64 << 30,
        mem_used_bytes=16 << 30,
        swap_total_bytes=0,
        swap_used_bytes=0,
        net_rx_bps=0.0,
        net_tx_bps=0.0,
        disk_read_bps=0.0,
        disk_write_bps=0.0,
        uptime_s=1000.0,
    )
    dashboard.store.add(
        HOST_A, base_sample.model_copy(update={"ts": NOW - 10.0, "dispatcher_telemetry": t2})
    )
    dashboard.store.add(HOST_A, base_sample)
    with TestClient(app, base_url=ORIGIN) as client:
        resp = client.get("/api/hosts", headers=headers)
        assert resp.status_code == 200
        rows = TypeAdapter(list[HostStatus]).validate_json(resp.content)
        host_a = next(row for row in rows if row.host.id == HOST_A)
        assert host_a.dispatcher_telemetry is not None
        assert host_a.dispatcher_telemetry.gh_runner_revision == "r2"


def test_fleet_policy_exposes_dispatcher_telemetry_red_reasons_and_config_drift(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tel_a = DispatcherTelemetry.model_validate(
        {
            "observed_at": NOW - 5.0,
            "gh_runner_revision": "rev-aaa",
            "policy_hash": "sha256:" + "a" * 64,
            "knob_hash": "sha256:" + "1" * 64,
            "materialize": [
                {
                    "base": "rust/gen-1",
                    "state": "failed",
                    "started_at": NOW - 100,
                    "elapsed_s": 600.0,
                    "timeout_s": 600,
                    "attempts": 2,
                    "last_error": "timeout",
                },
                {
                    "base": "node/gen-2",
                    "state": "running",
                    "started_at": NOW - 50,
                    "elapsed_s": 50.0,
                    "timeout_s": 600,
                    "attempts": 3,
                    "last_error": "",
                },
            ],
            "live_drift": {
                "counts": {"not_applied": 1, "unmanaged": 2, "pending_reboot": 0},
                "enforce": True,
                "timestamp": NOW - 10,
                "elapsed_s": 0.5,
            },
        }
    )
    row_a = fleet_host(
        HOST_A,
        online=True,
        observation=FleetObservation(),
        now=NOW,
        dispatcher=None,
        dispatcher_telemetry=tel_a,
    )
    assert row_a.dispatcher_telemetry == tel_a
    assert any("materialize failed: rust/gen-1" in r for r in row_a.health_red_reasons)
    assert any("materialize looping: node/gen-2" in r for r in row_a.health_red_reasons)
    assert any("live drift: not_applied=1, unmanaged=2" in r for r in row_a.health_red_reasons)

    # Zero drift and ready materialize should not add red reasons.
    tel_b = DispatcherTelemetry.model_validate(
        {
            "observed_at": NOW - 5.0,
            "gh_runner_revision": "rev-bbb",
            "policy_hash": "sha256:" + "b" * 64,
            "knob_hash": "sha256:" + "2" * 64,
            "materialize": [
                {
                    "base": "rust/gen-1",
                    "state": "ready",
                    "started_at": NOW - 200,
                    "elapsed_s": 12.0,
                    "timeout_s": 600,
                    "attempts": 1,
                    "last_error": "",
                }
            ],
            "live_drift": {
                "counts": {"not_applied": 0, "unmanaged": 0, "pending_reboot": 0},
                "enforce": True,
            },
        }
    )
    row_b = fleet_host(
        HOST_B,
        online=True,
        observation=FleetObservation(),
        now=NOW,
        dispatcher=None,
        dispatcher_telemetry=tel_b,
    )
    assert row_b.health_red_reasons == []

    # End-to-end /api/git-ops/fleet config drift comparison across hosts.
    async def lanes(_pool: SignalPool) -> list[PoolHost]:
        return []

    async def ledger_hash(_ledger: SignalStatus) -> str:
        return "sha256:" + "a" * 64

    headers = _owner_headers(monkeypatch)
    monkeypatch.setattr(SignalPool, "lanes", lanes)
    monkeypatch.setattr(SignalStatus, "policy_hash", ledger_hash)
    app, dashboard = create_app(Settings(legacy_ingest=True), clock=lambda: NOW)
    dashboard.store.add(HOST_A, Sample.model_construct(ts=NOW - 3, dispatcher_telemetry=tel_a))
    dashboard.store.add(HOST_B, Sample.model_construct(ts=NOW - 3, dispatcher_telemetry=tel_b))
    with TestClient(app, base_url=ORIGIN) as client:
        resp = client.get("/api/git-ops/fleet", headers=headers)
        assert resp.status_code == 200
        policy = FleetPolicy.model_validate_json(resp.content)
        assert policy.config_drift is not None
        assert policy.config_drift.revision_drift is True
        assert policy.config_drift.policy_hash_drift is True
        assert policy.config_drift.knob_hash_drift is True
        assert policy.config_drift.revisions == {HOST_A: "rev-aaa", HOST_B: "rev-bbb"}


def test_read_dispatcher_telemetry_parses_and_bounds_static_lanes(tmp_path: Path) -> None:
    path = tmp_path / "lane-report.json"
    install_url = "https://github.com/apps/forge-quick-runners/installations/new"
    report = {
        "updated_at": NOW - 4.0,
        "lanes": [],
        "static_lanes": [
            {
                "lane": "twp",
                "org": "TechWatchProject",
                "cap": 8,
                "busy": 2,
                "idle": 4,
                "state": "exemption_stale",
                "blocker": "missing_github_app",
                "reason": "TechWatchProject has no dispatcher App",
                "preferred_path": "dynamic_jit",
                "install_url": install_url,
                "discovered_installation_id": 193439247,
            },
            {
                "lane": "acme-static",
                "org": "AcmeCorp",
                "count": 4,
                "online": 0,
                "status": "unprovisioned",
                "blocker": "missing_github_app",
                "reason": "x" * 400,
                "install_url": "javascript:alert(1)",
            },
            {
                "lane": "hardware-lab",
                "org": "HardwareOrg",
                "cap": 2,
                "busy": 0,
                "idle": 2,
                "state": "active",
                "blocker": "hardware_dedicated",
                "reason": "Dedicated USB fixture",
            },
            {"lane": "bad status", "status": "not-a-state"},
            {"org": "missing-lane"},
        ],
    }
    path.write_text(json.dumps(report), encoding="utf-8")

    parsed = read_dispatcher_telemetry(path, NOW)
    assert parsed is not None
    model = DispatcherTelemetry.model_validate(parsed)
    assert len(model.static_lanes) == 3

    twp, acme, hw = model.static_lanes
    assert twp.lane == "twp"
    assert twp.org == "TechWatchProject"
    assert twp.count == 8
    assert twp.online == 6
    assert twp.busy == 2
    assert twp.idle == 4
    assert twp.status is StaticLaneStatusKind.EXEMPTION_STALE
    assert twp.blocker == "missing_github_app"
    assert twp.reason == "TechWatchProject has no dispatcher App"
    assert twp.preferred_path == "dynamic_jit"
    assert twp.install_url == install_url
    assert twp.discovered_installation_id == 193439247

    assert acme.lane == "acme-static"
    assert acme.count == 4
    assert acme.online == 0
    assert acme.status is StaticLaneStatusKind.UNPROVISIONED
    assert len(acme.reason) == 240
    # Non-HTTPS install_url must be dropped.
    assert acme.install_url is None

    assert hw.lane == "hardware-lab"
    assert hw.status is StaticLaneStatusKind.STANDING
    assert hw.online == 2

    # Validates end-to-end through HostIngestPayload -> IngestSample.
    wire = HostIngestPayload(
        cpu_pct=1.0,
        cpu_count=4,
        load1=0.1,
        load5=0.1,
        load15=0.1,
        mem_total_bytes=1 << 30,
        mem_used_bytes=1 << 20,
        swap_total_bytes=0,
        swap_used_bytes=0,
        net_rx_bps=0.0,
        net_tx_bps=0.0,
        disk_read_bps=0.0,
        disk_write_bps=0.0,
        uptime_s=10.0,
        dispatcher_telemetry=parsed,
    ).to_wire()
    sample = IngestSample.model_validate(wire)
    assert sample.dispatcher_telemetry == model
