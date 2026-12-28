"""RED->GREEN tests for dynamic dashboard.* fleet_settings consumption (Phase 2 of #220)."""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime

from fastapi.testclient import TestClient
from pydantic import TypeAdapter

from forge_dash.app import create_app
from forge_dash.artifacts_client import ArtifactCacheServiceStatus, normalize_summary
from forge_dash.config import Settings
from forge_dash.efficiency import fleet_efficiency_summary
from forge_dash.fleet_policy import DeployStatus, DeployStatusDrain, DeployStatusPhase, fleet_host
from forge_dash.git_ops_pool import PoolSnapshot, SignalPool
from forge_dash.models import (
    Attestation,
    FleetEfficiencySummary,
    History,
    HostInfo,
    HostPowerStatus,
    HostStatus,
    PowerProfile,
    Sample,
    derive_sample_diagnostics,
)


def _pool_with_settings(fleet_settings: dict[str, object]) -> SignalPool:
    pool = SignalPool()
    pool.snapshot = PoolSnapshot(
        generated_at=datetime.now(UTC),
        ttl_s=10.0,
        orgs={},
        fleet_settings=fleet_settings,
    )
    pool.expires_at = float("inf")
    return pool


def _sample(ts: float, *, attestation: Attestation | None = None) -> Sample:
    return Sample(
        ts=ts,
        cpu_pct=10.0,
        cpu_count=16,
        load1=1.0,
        load5=0.8,
        load15=0.5,
        mem_total_bytes=64 * 1024**3,
        mem_used_bytes=16 * 1024**3,
        swap_total_bytes=0,
        swap_used_bytes=0,
        net_rx_bps=0.0,
        net_tx_bps=0.0,
        disk_read_bps=0.0,
        disk_write_bps=0.0,
        uptime_s=1000.0,
        attestation=attestation,
    )


def test_dashboard_runtime_settings_parsing_and_bounds() -> None:
    defaults = Settings(online_after_s=20.0)
    pool = _pool_with_settings(
        {
            "dashboard.online_after_s": 45,
            "dashboard.deploy_status_stale_s": 120,
            "dashboard.attestation_fresh_s": 90,
            "dashboard.artifact_spool_degraded_pct": 70,
            "dashboard.circuit_headroom_warn_pct": 30,
            "dashboard.default_window_s": 3600,
            "dashboard.default_timezone": "America/New_York",
        }
    )
    cfg = pool.dashboard_settings(defaults)
    assert cfg.online_after_s == 45.0
    assert cfg.deploy_status_stale_s == 120
    assert cfg.attestation_fresh_s == 90
    assert cfg.artifact_spool_degraded_pct == 70.0
    assert cfg.circuit_headroom_warn_pct == 30.0
    assert cfg.default_window_s == 3600
    assert cfg.default_timezone == "America/New_York"

    # Out-of-bounds or invalid values safely fall back to defaults.
    bad_pool = _pool_with_settings(
        {
            "dashboard.online_after_s": 1,
            "dashboard.deploy_status_stale_s": 999999,
            "dashboard.attestation_fresh_s": True,
            "dashboard.artifact_spool_degraded_pct": 10,
            "dashboard.circuit_headroom_warn_pct": 99,
            "dashboard.default_window_s": 1234,
            "dashboard.default_timezone": "Mars/Olympus_Mons",
        }
    )
    safe = bad_pool.dashboard_settings(defaults)
    assert safe.online_after_s == 20.0
    assert safe.deploy_status_stale_s == 600
    assert safe.attestation_fresh_s == 30
    assert safe.artifact_spool_degraded_pct == 85.0
    assert safe.circuit_headroom_warn_pct == 20.0
    assert safe.default_window_s == 900
    assert safe.default_timezone == "America/Los_Angeles"


def test_dynamic_thresholds_affect_fleet_policy_attestation_artifacts_and_efficiency() -> None:
    now = 1_798_000_000.0
    ds = DeployStatus(
        observed_at=int(now),
        phase=DeployStatusPhase.IDLE,
        active_jobs=0,
        drain=DeployStatusDrain(present=False),
        status_updated_at=int(now - 200),
    )
    # 200s old deploy status is fine under default 600s, red under dynamic 120s override.
    h_default = fleet_host(
        "dell-jw22zc3",
        online=True,
        observation=None,
        now=now,
        dispatcher=None,
        deploy_status=ds,
    )
    assert not any("deploy controller stale" in r for r in h_default.health_red_reasons)
    h_tight = fleet_host(
        "dell-jw22zc3",
        online=True,
        observation=None,
        now=now,
        dispatcher=None,
        deploy_status=ds,
        deploy_status_stale_s=120,
    )
    assert any("deploy controller stale" in r for r in h_tight.health_red_reasons)

    # 60s old attestation heartbeat is stale under default 30s, fresh under dynamic 90s override.
    sample = _sample(now, attestation=Attestation(observed_at=now - 60, running=2, cpu_pct=12.5))
    d_default = derive_sample_diagnostics(sample, attestation_fresh_s=30)
    assert d_default.jobs_attestation_running is None
    d_wide = derive_sample_diagnostics(sample, attestation_fresh_s=90)
    assert d_wide.jobs_attestation_running == 2
    assert d_wide.cpu_attestation_pct == 12.5

    # 75% spool utilization is online under default 85%, degraded under dynamic 70% override.
    art_default = normalize_summary(
        "https://artifacts.example", {"status": "online", "spool_utilization_pct": 75.0}, now
    )
    assert art_default.status is ArtifactCacheServiceStatus.ONLINE
    art_tight = normalize_summary(
        "https://artifacts.example",
        {"status": "online", "spool_utilization_pct": 75.0},
        now,
        degraded_spool_pct=70.0,
    )
    assert art_tight.status is ArtifactCacheServiceStatus.DEGRADED

    # 25% circuit headroom is OK under default 20%, warn under dynamic 30% override.
    status = HostStatus(
        host=HostInfo(id="dell-jw22zc3", label="dell-jw22zc3", role="runner", location="us-west"),
        online=True,
        last_seen=now,
        latest=None,
        power=HostPowerStatus(
            observed_at=now,
            profile=PowerProfile.BALANCED,
            chassis_power_w=1080.0,
            circuit_max_continuous_w=1440.0,
        ),
    )
    eff_default = fleet_efficiency_summary([status], now, circuit_headroom_warn_pct=20.0)
    assert eff_default.circuit_headroom_pct == 25.0
    assert eff_default.circuit_headroom_warn is False
    eff_tight = fleet_efficiency_summary([status], now, circuit_headroom_warn_pct=30.0)
    assert eff_tight.circuit_headroom_warn_pct == 30.0
    assert eff_tight.circuit_headroom_warn is True


def test_http_endpoints_reflect_dynamic_fleet_settings_live() -> None:
    now = 1_798_000_000.0
    pool = _pool_with_settings(
        {
            "dashboard.online_after_s": 60,
            "dashboard.default_window_s": 3600,
            "dashboard.circuit_headroom_warn_pct": 35,
        }
    )
    admin_key = "fcadm_test_admin_key"
    settings = Settings(
        online_after_s=20.0,
        token_hashes={"dell-jw22zc3": hashlib.sha256(b"tok-jw22").hexdigest()},
        admin_token_hashes={"test": hashlib.sha256(admin_key.encode()).hexdigest()},
        legacy_ingest=True,
        min_interval_s=0.0,
    )
    app, dash = create_app(settings, clock=lambda: now)
    dash.signal_pool = pool
    dash.store.add("dell-jw22zc3", _sample(now - 40))

    headers = {"Authorization": f"Bearer {admin_key}"}
    hosts_adapter = TypeAdapter(list[HostStatus])
    with TestClient(app) as client:
        # 40s-old sample is online because dashboard.online_after_s=60 overrides static 20s.
        hosts = hosts_adapter.validate_python(client.get("/api/hosts", headers=headers).json())
        assert hosts[0].online is True

        # /api/history defaults to dashboard.default_window_s=3600 when seconds is omitted.
        history = History.model_validate(client.get("/api/history", headers=headers).json())
        assert history.seconds == 3600

        # /api/efficiency projects dashboard.circuit_headroom_warn_pct=35.
        eff = FleetEfficiencySummary.model_validate(client.get("/api/efficiency").json())
        assert eff.circuit_headroom_warn_pct == 35.0

        # Dynamically update fleet_settings without restarting app.
        pool.snapshot = PoolSnapshot(
            generated_at=datetime.now(UTC),
            ttl_s=10.0,
            orgs={},
            fleet_settings={
                "dashboard.online_after_s": 15,
                "dashboard.default_window_s": 900,
                "dashboard.circuit_headroom_warn_pct": 20,
            },
        )
        hosts2 = hosts_adapter.validate_python(client.get("/api/hosts", headers=headers).json())
        assert hosts2[0].online is False
        history2 = History.model_validate(client.get("/api/history", headers=headers).json())
        assert history2.seconds == 900
        eff2 = FleetEfficiencySummary.model_validate(client.get("/api/efficiency").json())
        assert eff2.circuit_headroom_warn_pct == 20.0
