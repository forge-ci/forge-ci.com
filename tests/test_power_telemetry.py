"""Tests for power telemetry ingestion, agent snapshot parsing, and /api/efficiency."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING, cast

from fastapi.testclient import TestClient

from forge_dash.app import create_app
from forge_dash.config import Settings
from forge_dash.models import FleetEfficiencySummary, IngestSample, PowerProfile
from forge_metrics_agent import attach_host_telemetry, parse_power_status, read_power_status

if TYPE_CHECKING:
    from pathlib import Path

_NOW = 1_797_324_000.0

_FULL_POWER_SNAPSHOT: dict[str, object] = {
    "observed_at": _NOW - 2.0,
    "profile": "eco",
    "cpu_power_w": 192.4,
    "cpu_cap_w": 190.0,
    "cpu_short_term_cap_w": 220.0,
    "cpu_baseline_tdp_w": 300.0,
    "chassis_power_w": 324.0,
    "chassis_cap_w": 392.0,
    "circuit_name": "lab-15a-west",
    "circuit_max_continuous_w": 1440.0,
    "socket_watts": [96.1, 96.3],
    "avg_freq_mhz": 2380.0,
    "governor": "performance",
    "boost_enabled": True,
    "c_states_enabled": True,
    "cap_utilization_pct": 100.0,
    "tdp_reduction_pct": 36.7,
    "policy_drift": False,
}


def _base_sample(extra: dict[str, object] | None = None) -> dict[str, object]:
    payload: dict[str, object] = {
        "cpu_pct": 42.5,
        "cpu_count": 64,
        "load1": 12.0,
        "load5": 11.0,
        "load15": 10.0,
        "mem_total_bytes": 128 * 1024**3,
        "mem_used_bytes": 48 * 1024**3,
        "swap_total_bytes": 0,
        "swap_used_bytes": 0,
        "net_rx_bps": 10_000.0,
        "net_tx_bps": 5_000.0,
        "disk_read_bps": 20_000.0,
        "disk_write_bps": 40_000.0,
        "uptime_s": 86_400.0,
    }
    if extra is not None:
        payload.update(extra)
    return payload


def _make_client(clock_ref: list[float]) -> TestClient:
    tokens = {
        "dell-fsx3mn2": hashlib.sha256(b"tok-fsx").hexdigest(),
        "dell-jw22zc3": hashlib.sha256(b"tok-jw22").hexdigest(),
    }
    admin_key = "fcadm_test_admin_key"
    settings = Settings(
        token_hashes=tokens,
        admin_token_hashes={"test": hashlib.sha256(admin_key.encode()).hexdigest()},
        legacy_ingest=True,
        min_interval_s=0.0,
    )
    app, _ = create_app(settings, clock=lambda: clock_ref[0])
    return TestClient(app)


def test_agent_reads_fresh_power_snapshot_and_attaches_diagnostics(tmp_path: Path) -> None:
    power_file = tmp_path / "power.json"
    power_file.write_text(json.dumps(_FULL_POWER_SNAPSHOT), encoding="utf-8")

    parsed = parse_power_status(power_file, _NOW)
    assert parsed is not None
    assert parsed.profile.value == "eco"
    assert parsed.cpu_power_w == 192.4
    assert parsed.socket_watts == (96.1, 96.3)

    values = _base_sample({"diagnostics": {"cpu_temp_max_c": 78.5, "devices": {}}})
    attach_host_telemetry(
        values,
        _NOW,
        btrfs_layers_path=tmp_path / "missing-btrfs.json",
        disk_janitor_path=tmp_path / "missing-janitor.json",
        deploy_mode_path=tmp_path / "missing-deploy.json",
        lane_report_path=tmp_path / "missing-lane.json",
        power_path=power_file,
    )
    validated = IngestSample.model_validate(values)
    assert validated.power is not None
    assert validated.power.profile is PowerProfile.ECO
    assert validated.power.circuit_name == "lab-15a-west"
    assert validated.diagnostics is not None
    assert validated.diagnostics.cpu_power_w == 192.4
    assert validated.diagnostics.cpu_power_cap_w == 190.0
    assert validated.diagnostics.chassis_power_w == 324.0
    assert validated.diagnostics.cpu_freq_avg_mhz == 2380.0
    assert validated.diagnostics.cpu_temp_max_c == 78.5


def test_agent_handles_stale_missing_malformed_and_nullable_power_snapshots(tmp_path: Path) -> None:
    missing = tmp_path / "does-not-exist.json"
    assert read_power_status(missing, _NOW) is None

    stale = tmp_path / "stale.json"
    stale.write_text(json.dumps({**_FULL_POWER_SNAPSHOT, "observed_at": _NOW - 31.0}), "utf-8")
    assert read_power_status(stale, _NOW) is None

    malformed = tmp_path / "malformed.json"
    malformed.write_text("{not valid json", encoding="utf-8")
    assert read_power_status(malformed, _NOW) is None

    bad_profile = tmp_path / "bad-profile.json"
    bad_profile.write_text(json.dumps({**_FULL_POWER_SNAPSHOT, "profile": "turbo"}), "utf-8")
    assert read_power_status(bad_profile, _NOW) is None

    bad_drift = tmp_path / "bad-drift.json"
    bad_drift.write_text(json.dumps({**_FULL_POWER_SNAPSHOT, "policy_drift": "no"}), "utf-8")
    assert read_power_status(bad_drift, _NOW) is None

    bad_sockets = tmp_path / "bad-sockets.json"
    bad_sockets.write_text(json.dumps({**_FULL_POWER_SNAPSHOT, "socket_watts": ["bad"]}), "utf-8")
    assert read_power_status(bad_sockets, _NOW) is None

    nullable = tmp_path / "nullable.json"
    nullable.write_text(
        json.dumps(
            {
                "observed_at": _NOW - 5.0,
                "profile": "unmanaged",
                "cpu_power_w": None,
                "cpu_cap_w": None,
                "cpu_short_term_cap_w": None,
                "cpu_baseline_tdp_w": None,
                "chassis_power_w": None,
                "chassis_cap_w": None,
                "circuit_name": None,
                "circuit_max_continuous_w": None,
                "socket_watts": [],
                "avg_freq_mhz": None,
                "governor": None,
                "boost_enabled": None,
                "c_states_enabled": None,
                "cap_utilization_pct": None,
                "tdp_reduction_pct": None,
                "policy_drift": False,
            }
        ),
        encoding="utf-8",
    )
    wire = read_power_status(nullable, _NOW)
    assert wire == {
        "observed_at": _NOW - 5.0,
        "profile": "unmanaged",
        "socket_watts": [],
        "policy_drift": False,
    }


def test_backend_power_ingest_history_and_public_efficiency_endpoint() -> None:
    clock = [_NOW]
    with _make_client(clock) as client:
        # Public endpoint before any samples reports zero hosts without requiring auth.
        empty_resp = client.get("/api/efficiency")
        assert empty_resp.status_code == 200
        empty_summary = FleetEfficiencySummary.model_validate(empty_resp.json())
        assert empty_summary.reporting_hosts == 0
        assert empty_summary.total_cpu_power_w == 0.0
        assert empty_summary.circuit_headroom_pct is None

        sample_a = _base_sample(
            {
                "diagnostics": {
                    "cpu_temp_max_c": 76.0,
                    "cpu_power_w": 192.4,
                    "cpu_power_cap_w": 190.0,
                    "chassis_power_w": 324.0,
                    "cpu_freq_avg_mhz": 2380.0,
                },
                "power": _FULL_POWER_SNAPSHOT,
            }
        )
        sample_b = _base_sample(
            {
                "diagnostics": {
                    "cpu_temp_max_c": 80.0,
                    "cpu_power_w": 238.6,
                    "cpu_power_cap_w": 240.0,
                    "chassis_power_w": 396.0,
                    "cpu_freq_avg_mhz": 2650.0,
                },
                "power": {
                    **_FULL_POWER_SNAPSHOT,
                    "profile": "balanced",
                    "cpu_power_w": 238.6,
                    "cpu_cap_w": 240.0,
                    "chassis_power_w": 396.0,
                    "chassis_cap_w": 480.0,
                    "tdp_reduction_pct": 20.0,
                },
            }
        )

        r1 = client.post(
            "/api/ingest",
            headers={"Authorization": "Bearer tok-fsx", "X-Forge-Host": "dell-fsx3mn2"},
            json=sample_a,
        )
        assert r1.status_code == 204
        r2 = client.post(
            "/api/ingest",
            headers={"Authorization": "Bearer tok-jw22", "X-Forge-Host": "dell-jw22zc3"},
            json=sample_b,
        )
        assert r2.status_code == 204

        admin_headers = {"Authorization": "Bearer fcadm_test_admin_key"}
        hosts_resp = client.get("/api/hosts", headers=admin_headers)
        assert hosts_resp.status_code == 200
        hosts_payload = cast("list[dict[str, object]]", hosts_resp.json())
        hosts_by_id = {
            cast("dict[str, str]", entry["host"])["id"]: entry for entry in hosts_payload
        }
        assert cast("dict[str, object]", hosts_by_id["dell-fsx3mn2"]["power"])["profile"] == "eco"
        assert (
            cast("dict[str, object]", hosts_by_id["dell-jw22zc3"]["power"])["profile"] == "balanced"
        )

        hist_resp = client.get("/api/history?seconds=300", headers=admin_headers)
        assert hist_resp.status_code == 200
        hist_payload = cast(
            "dict[str, dict[str, dict[str, list[dict[str, object]]]]]", hist_resp.json()
        )
        fsx_diag = hist_payload["hosts"]["dell-fsx3mn2"]["diagnostics"][0]
        assert fsx_diag["cpu_power_w"] == 192.4
        assert fsx_diag["cpu_power_cap_w"] == 190.0
        assert fsx_diag["chassis_power_w"] == 324.0
        assert fsx_diag["cpu_freq_avg_mhz"] == 2380.0

        # Public /api/efficiency aggregates both hosts and deduplicates shared circuit lab-15a-west.
        eff_resp = client.get("/api/efficiency")
        assert eff_resp.status_code == 200
        eff = FleetEfficiencySummary.model_validate(eff_resp.json())
        assert eff.reporting_hosts == 2
        assert eff.total_cpu_power_w == 431.0
        assert eff.total_cpu_cap_w == 430.0
        assert eff.total_baseline_tdp_w == 600.0
        assert eff.watts_saved_w == 170.0
        assert eff.avg_tdp_reduction_pct == 28.4
        assert eff.total_chassis_power_w == 720.0
        assert eff.circuit_max_continuous_w == 1440.0
        assert eff.circuit_headroom_pct == 50.0
        assert eff.avg_peak_cpu_temp_c == 78.0
        assert eff.profiles == {PowerProfile.BALANCED: 1, PowerProfile.ECO: 1}

        # Sanitization check: no host IDs, IPs, circuit names, or private identifiers leaked.
        raw_text = eff_resp.text
        for forbidden in ("dell-fsx3mn2", "dell-jw22zc3", "192.168.", "lab-15a-west", "forge-ci"):
            assert forbidden not in raw_text

        # Advance clock past online threshold: stale/offline hosts drop out cleanly.
        clock[0] = _NOW + 120.0
        stale_eff = FleetEfficiencySummary.model_validate(client.get("/api/efficiency").json())
        assert stale_eff.reporting_hosts == 0
