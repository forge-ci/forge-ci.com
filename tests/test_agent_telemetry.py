from __future__ import annotations

import json
from pathlib import Path
from typing import cast

import jsonschema
import pytest

import forge_metrics_agent as agent_mod
from forge_dash import fleet_policy, models
from forge_dash.models import (
    IngestSample,
)
from forge_metrics_agent import (
    MAX_TELEMETRY_JSON_BYTES,
    AdminJobsSnapshot,
    AdminRun,
    AdminUnit,
    AttestationStage,
    BlockDevice,
    BtrfsLayerFilesystem,
    BtrfsLayerSource,
    BtrfsLayersTelemetry,
    BtrfsLayerSummary,
    BtrfsLayerUsage,
    CpuInfo,
    DeployMarker,
    DeployModePhase,
    DeployModeTelemetry,
    DiskJanitorGatesSquota,
    DiskJanitorMount,
    DiskJanitorState,
    DiskJanitorTelemetry,
    DiskKind,
    DiskSample,
    DrainIntent,
    Filesystem,
    FilesystemType,
    FleetObservation,
    Hardware,
    HostIngestPayload,
    HostPowerTelemetry,
    Lane,
    MaterializeState,
    NetworkFetchMonitor,
    NetworkResourceSource,
    OutputStream,
    PowerProfile,
    ProjectQuotaFsType,
    RedeployMode,
    RequestKind,
    SeedMode,
    parse_actions_cache_line,
    parse_apt_cache_line,
    parse_url_cache_line,
    read_btrfs_layers,
    read_disk_janitor,
    read_net_fetch_snapshot,
    sanitize_net_resource,
)


def test_network_fetch_parsers_and_sanitizer() -> None:
    assert sanitize_net_resource(
        "https://user:secret@github.com/forge-ci/soldr?token=abc#frag"
    ) == ("github.com/forge-ci/soldr")
    assert sanitize_net_resource("   ") is None
    assert parse_url_cache_line('1700000001.123 172.17.0.2 pypi MISS 50000 "48000"') == (
        "pypi.org",
        48000,
        0,
    )
    assert parse_url_cache_line('1700000001.200 172.17.0.2 npm HIT 90000 "-"') == (
        "registry.npmjs.org",
        0,
        90000,
    )
    assert parse_url_cache_line('1700000001.300 172.17.0.2 crates - 120000 "120000"') == (
        "crates.io",
        120000,
        0,
    )
    assert parse_url_cache_line('1700000001.400 172.17.0.2 - - 250000 "250000"') == (
        "github.com/releases",
        250000,
        0,
    )
    assert parse_apt_cache_line(
        '1700000001.500 172.17.0.2 archive.ubuntu.com MISS 200 400000 "400000"'
    ) == ("archive.ubuntu.com", 400000, 0)
    assert parse_apt_cache_line(
        '1700000001.600 172.17.0.2 security.ubuntu.com HIT 200 80000 "-"'
    ) == ("security.ubuntu.com", 0, 80000)
    assert parse_actions_cache_line("1700000001.700 archive GET 200 1000000") == (
        "actions-cache",
        1000000,
        0,
    )
    assert parse_actions_cache_line("1700000001.800 github_lookup POST 502 500") is None


def test_network_fetch_monitor_tails_logs_rotation_and_snapshot(tmp_path: Path) -> None:
    log_dir = tmp_path / "nginx"
    log_dir.mkdir()
    url_log = log_dir / "forge-url-cache.log"
    apt_log = log_dir / "forge-apt-cache.log"
    snapshot = tmp_path / "net-fetch.json"

    # Pre-existing lines before startup are skipped when start_at_end=True.
    url_log.write_text('1700000000.000 172.17.0.2 pypi MISS 999999 "999999"\n', encoding="utf-8")
    monitor = NetworkFetchMonitor(log_dir, snapshot, start_at_end=True)
    assert monitor.sample(5.0, 1700000005.0) == []

    # Append new downloads across url-cache and apt-cache.
    with url_log.open("a", encoding="utf-8") as handle:
        handle.write('1700000006.100 172.17.0.2 crates - 500000 "500000"\n')
        handle.write('1700000007.200 172.17.0.2 pypi HIT 300000 "-"\n')
    apt_log.write_text(
        '1700000008.000 172.17.0.2 archive.ubuntu.com MISS 200 250000 "250000"\n',
        encoding="utf-8",
    )
    snapshot.write_text(
        json.dumps(
            {
                "observed_at": 1700000009.0,
                "resources": [
                    {
                        "resource": "https://github.com/forge-ci/soldr?token=secret",
                        "rx_bps": 200000.0,
                        "requests": 2,
                        "source": "proxy",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    items = monitor.sample(5.0, 1700000010.0)
    assert items == [
        {
            "resource": "github.com/forge-ci/soldr",
            "rx_bps": 200000.0,
            "cached_bps": 0.0,
            "source": "proxy",
            "requests": 2,
        },
        {
            "resource": "crates.io",
            "rx_bps": 100000.0,
            "cached_bps": 0.0,
            "source": "url-cache",
            "requests": 1,
        },
        {
            "resource": "archive.ubuntu.com",
            "rx_bps": 50000.0,
            "cached_bps": 0.0,
            "source": "apt-cache",
            "requests": 1,
        },
        {
            "resource": "pypi.org",
            "rx_bps": 0.0,
            "cached_bps": 60000.0,
            "source": "url-cache",
            "requests": 1,
        },
    ]

    # Log truncation / rotation resets offset cleanly; stale snapshot is ignored.
    url_log.write_text('1700000050.000 172.17.0.2 npm MISS 100000 "100000"\n', encoding="utf-8")
    after_rotate = monitor.sample(5.0, 1700000060.0)
    assert after_rotate == [
        {
            "resource": "registry.npmjs.org",
            "rx_bps": 20000.0,
            "cached_bps": 0.0,
            "source": "url-cache",
            "requests": 1,
        }
    ]
    assert read_net_fetch_snapshot(snapshot, 1700000060.0) is None
    assert (
        NetworkFetchMonitor(tmp_path / "missing", tmp_path / "missing.json").sample(5.0, 100.0)
        is None
    )


def test_read_btrfs_layers_bounds_and_fails_open(tmp_path: Path) -> None:
    path = tmp_path / "btrfs-layer-accounting.json"
    now = 1_796_232_000.0  # 2026-12-02T17:20:00Z
    assert read_btrfs_layers(path, now) is None

    report = {
        "schema": 1,
        "type": "btrfs_layer_accounting",
        "timestamp": "2026-12-02T17:10:00Z",
        "filesystem": {
            "path": "/var/lib/forge-build",
            "total_bytes": 1_000_000_000_000,
            "used_bytes": 400_000_000_000,
            "free_bytes": 600_000_000_000,
            "total_gib": 931.32,
        },
        "layers": {
            "delta_uppers": {
                "source": "btrfs",
                "total_bytes": 20_000_000_000,
                "exclusive_bytes": 15_000_000_000,
                "shared_bytes": 5_000_000_000,
                "roots": [{"path": "/var/lib/obs-runner/dyn", "exists": True}],
            },
            "gates": {
                "source": "unavailable",
                "total_bytes": None,
                "exclusive_bytes": None,
                "shared_bytes": None,
            },
            "bad key!": {
                "source": "btrfs",
                "total_bytes": 1,
                "exclusive_bytes": 1,
                "shared_bytes": 0,
            },
        },
        "summary": {
            "total_bytes": 20_000_000_000,
            "exclusive_bytes": 15_000_000_000,
            "shared_bytes": 5_000_000_000,
            "free_bytes": 600_000_000_000,
            "cache_budget_bytes": 800_000_000_000,
            "over_budget": False,
        },
    }
    path.write_text(json.dumps(report), encoding="utf-8")
    parsed = read_btrfs_layers(path, now)
    assert parsed == {
        "observed_at": 1_796_231_400.0,
        "filesystem": {
            "path": "/var/lib/forge-build",
            "total_bytes": 1_000_000_000_000,
            "used_bytes": 400_000_000_000,
            "free_bytes": 600_000_000_000,
        },
        "layers": {
            "delta_uppers": {
                "source": "btrfs",
                "total_bytes": 20_000_000_000,
                "exclusive_bytes": 15_000_000_000,
                "shared_bytes": 5_000_000_000,
            },
            "gates": {
                "source": "unavailable",
                "total_bytes": None,
                "exclusive_bytes": None,
                "shared_bytes": None,
            },
        },
        "summary": {
            "total_bytes": 20_000_000_000,
            "exclusive_bytes": 15_000_000_000,
            "shared_bytes": 5_000_000_000,
            "free_bytes": 600_000_000_000,
            "cache_budget_bytes": 800_000_000_000,
            "over_budget": False,
        },
    }

    # Stale (>2h), future-skewed, malformed, wrong schema, or oversized snapshots fail open.
    assert read_btrfs_layers(path, 1_796_231_400.0 + 7201.0) is None
    assert read_btrfs_layers(path, 1_796_231_400.0 - 120.0) is None
    path.write_text(json.dumps({**report, "schema": 2}), encoding="utf-8")
    assert read_btrfs_layers(path, now) is None
    path.write_text("{not-json", encoding="utf-8")
    assert read_btrfs_layers(path, now) is None
    path.write_bytes(b" " * (MAX_TELEMETRY_JSON_BYTES + 10))
    assert read_btrfs_layers(path, now) is None


def test_read_disk_janitor_scrubs_secrets_and_fails_open(tmp_path: Path) -> None:
    path = tmp_path / "disk-janitor.json"
    now = 1_796_232_000.0
    assert read_disk_janitor(path, now) is None

    report = {
        "schema": 1,
        "timestamp": "2026-12-02T17:15:00Z",
        "host": "dell-jw22zc3",
        "dry_run": False,
        "overall_state": "warn",
        "mounts": [
            {
                "path": "/",
                "tier": "ssd",
                "fs_type": "btrfs",
                "present": True,
                "total_gib": 931.32,
                "used_gib": 710.0,
                "avail_gib": 221.32,
                "used_pct": 76.2,
                "state": "warn",
                "btrfs_unallocated_gib": 120.5,
                "btrfs_unallocated_pct": 12.9,
            },
            {
                "path": "/var/lib/docker-jobs",
                "tier": "tmpfs",
                "fs_type": "tmpfs",
                "present": False,
                "state": "ok",
            },
        ],
        "gates_squota": {
            "path": "/var/lib/soldr-dist/state/gates",
            "present": True,
            "source": "squota",
            "used_gib": 42.5,
            "limit_gib": 96.0,
            "used_pct": 44.3,
            "budget_pct": 60.0,
            "state": "ok",
        },
        "last_reclaim_bytes": {
            "soldr_gates": 2_000_000_000,
            "docker_builder": 500_000_000,
            "bad-key": 100,
        },
        "actions": [{"subsystem": "docker", "action": "delete", "path": "/secret/path"}] * 3,
        "skipped_locked": 2,
        "warnings": ["mount / (ssd) at 76.2% [warn] Bearer supersecret123456"],
        "errors": ["GITHUB_TOKEN=ghp_1234567890abcdef failed"],
    }
    path.write_text(json.dumps(report), encoding="utf-8")
    parsed = read_disk_janitor(path, now)
    assert parsed is not None
    assert parsed["observed_at"] == 1_796_231_700.0
    assert parsed["overall_state"] == "warn"
    assert parsed["actions_count"] == 3
    assert parsed["skipped_locked"] == 2
    assert parsed["last_reclaim_bytes"] == {
        "soldr_gates": 2_000_000_000,
        "docker_builder": 500_000_000,
    }
    assert parsed["total_reclaimed_bytes"] == 2_500_000_000
    assert parsed["warnings"] == ["mount / (ssd) at 76.2% [warn] Bearer [REDACTED]"]
    assert parsed["errors"] == ["GITHUB_TOKEN=[REDACTED] failed"]
    assert "supersecret" not in json.dumps(parsed)
    assert "ghp_" not in json.dumps(parsed)

    assert read_disk_janitor(path, 1_796_231_700.0 + 3601.0) is None
    path.write_text(json.dumps({**report, "overall_state": "panic"}), encoding="utf-8")
    assert read_disk_janitor(path, now) is None


def test_full_host_ingest_payload_with_all_optional_blocks_validates() -> None:
    # (e) Full sample with every optional block populated validates against IngestSample
    # and against schemas/ingest-sample.v1.json.
    now = 1_796_232_000.0
    disk_diag = DiskSample(
        busy_pct=18.5,
        queue_depth=0.42,
        await_ms=3.1,
        read_bps=12_345.0,
        write_bps=67_890.0,
    )
    payload = HostIngestPayload(
        cpu_pct=42.5,
        cpu_count=64,
        load1=4.2,
        load5=3.8,
        load15=3.1,
        mem_total_bytes=128 * (1 << 30),
        mem_used_bytes=48 * (1 << 30),
        swap_total_bytes=8 * (1 << 30),
        swap_used_bytes=0,
        net_rx_bps=1_250_000.0,
        net_tx_bps=500_000.0,
        disk_read_bps=12_345.0,
        disk_write_bps=67_890.0,
        uptime_s=86_400.5,
        diagnostics={
            "cpu_on_pct": 40.0,
            "cpu_iowait_pct": 1.5,
            "cpu_steal_pct": 0.0,
            "cpu_ci_jobs_pct": 25.0,
            "cpu_attestation_pct": 12.5,
            "cpu_system_other_pct": 5.0,
            "cpu_max_core_pct": 91.0,
            "cpu_busy_cores": 18,
            "cpu_temp_max_c": 74.5,
            "psi_cpu_some_pct": 1.2,
            "psi_io_some_pct": 0.8,
            "psi_io_full_pct": 0.2,
            "psi_memory_some_pct": 0.0,
            "devices": {"nvme0n1": disk_diag.to_wire()},
            "net_resources": [
                {
                    "resource": "crates.io",
                    "rx_bps": 100_000.0,
                    "cached_bps": 250_000.0,
                    "requests": 14,
                    "source": NetworkResourceSource.URL_CACHE.value,
                }
            ],
        },
        gh_runner_slots=16,
        gh_runner_slots_updated_at=now - 2.0,
        gh_jobs_running=5,
        gh_jobs_updated_at=now - 1.0,
        attestation={
            "running": 1,
            "cpu_pct": 12.5,
            "observed_at": now,
            "requests": [
                {
                    "command": "soldr cargo clippy -p clud",
                    "crate": "clud",
                    "elapsed_s": 12.0,
                    "cpu_pct": 12.5,
                    "session": "sess-0001",
                    "kind": RequestKind.PAIRED.value,
                    "action": "lint",
                    "stage": AttestationStage.COMMAND.value,
                    "output_tail": [
                        {"stream": OutputStream.STDOUT.value, "text": "Checking clud", "t_ms": 50}
                    ],
                }
            ],
        },
        hardware=Hardware(
            cpu=CpuInfo(model="Intel Xeon Gold 6142", sockets=2, cores=32, threads=64),
            mem_total_bytes=128 * (1 << 30),
            disks=(
                BlockDevice(
                    name="nvme0n1",
                    model="SPCC M.2 PCIe SSD",
                    size_bytes=1 << 40,
                    kind=DiskKind.NVME,
                    labels=("forge-build",),
                    mounts=("/var/lib/forge-build",),
                ),
            ),
            filesystems=(
                Filesystem(
                    type=FilesystemType.BTRFS,
                    label="fleet",
                    profile="raid1",
                    disks=("nvme0n1",),
                ),
            ),
        ),
        gh_lanes=(
            Lane(
                name="obs-rust",
                max=6,
                busy=3,
                seed_mode=SeedMode.WARM,
                seed_compile_s=180,
            ),
        ),
        admin_jobs=AdminJobsSnapshot(
            observed_at=now - 3.0,
            units=(
                AdminUnit(
                    name="forge-pool-watch.service",
                    active="active",
                    sub="running",
                    oneshot=False,
                    last_run=AdminRun(
                        finished_at=now - 60.0,
                        duration_s=1.25,
                        result="success",
                        exit_status=0,
                    ),
                ),
            ),
            quick_online=2,
            quick_busy=1,
        ),
        fleet=FleetObservation(
            drain=DrainIntent(
                owner="operator",
                reason="rolling update",
                rollout_id="rollout-42",
                expires_at=now + 600.0,
            ),
            deploy=DeployMarker(owner="forge-deploy-mode", step="draining", ref="main"),
        ),
        btrfs_layers=BtrfsLayersTelemetry(
            observed_at=now - 10.0,
            filesystem=BtrfsLayerFilesystem(
                path="/var/lib/forge-build",
                total_bytes=1_000_000_000_000,
                used_bytes=400_000_000_000,
                free_bytes=600_000_000_000,
            ),
            layers={
                "delta_uppers": BtrfsLayerUsage(
                    source=BtrfsLayerSource.BTRFS,
                    total_bytes=20_000_000_000,
                    exclusive_bytes=15_000_000_000,
                    shared_bytes=5_000_000_000,
                )
            },
            summary=BtrfsLayerSummary(
                total_bytes=20_000_000_000,
                exclusive_bytes=15_000_000_000,
                shared_bytes=5_000_000_000,
                free_bytes=600_000_000_000,
                cache_budget_bytes=800_000_000_000,
                over_budget=False,
            ),
        ),
        disk_janitor=DiskJanitorTelemetry(
            observed_at=now - 5.0,
            overall_state=DiskJanitorState.OK,
            dry_run=False,
            mounts=(
                DiskJanitorMount(
                    path="/",
                    tier="ssd",
                    fs_type="btrfs",
                    present=True,
                    state=DiskJanitorState.OK,
                    used_pct=42.0,
                ),
            ),
            gates_squota=DiskJanitorGatesSquota(
                path="/var/lib/soldr-dist/state/gates",
                present=True,
                state=DiskJanitorState.OK,
                source="squota",
                used_gib=12.5,
                limit_gib=96.0,
                used_pct=13.0,
                budget_pct=60.0,
            ),
            last_reclaim_bytes={"docker_builder": 1024},
            total_reclaimed_bytes=1024,
            actions_count=1,
            skipped_locked=0,
            warnings=(),
            errors=(),
        ),
        deploy_mode=DeployModeTelemetry(
            phase=DeployModePhase.VERIFYING,
            updated_at=now - 2.0,
            needs_reboot=False,
            held_external_drain=False,
            clear_probes=2,
            switch_attempts=1,
            rollback_attempts=0,
            deploy_id="dm-603",
            ref="main",
            redeploy_mode=RedeployMode.WARM,
            cold_reset_components=("docker_cache",),
            reason="verifying local health",
            started_at=now - 120.0,
        ),
        deploy_status={"observed_at": int(now), "active_jobs": 0, "drain": {"present": False}},
        dispatcher_telemetry={
            "observed_at": now - 1.0,
            "gh_runner_revision": "abcdef123456",
            "policy_hash": "sha256:" + "a" * 64,
            "knob_hash": "sha256:" + "b" * 64,
            "holds": [
                {
                    "lane": "forge-ci",
                    "kind": "memory",
                    "reason": "high pressure",
                    "started_at": now - 30.0,
                    "deadline": now + 90.0,
                }
            ],
            "host_hold_reason": "janitor prune",
            "lane_hold_reasons": {"forge-ci": "high pressure"},
            "materialize": [
                {
                    "base": "rust/gen-1",
                    "state": MaterializeState.READY.value,
                    "started_at": int(now) - 60,
                    "elapsed_s": 12.5,
                    "timeout_s": 600,
                    "attempts": 1,
                    "last_error": "",
                }
            ],
            "live_drift": {
                "counts": {"not_applied": 0, "unmanaged": 0, "pending_reboot": 0},
                "enforce": True,
                "timestamp": int(now) - 10,
                "elapsed_s": 0.25,
            },
            "project_quotas": {
                "timestamp": now - 15.0,
                "fs_type": ProjectQuotaFsType.XFS.value,
                "projects": {
                    "containers": {"id": 1001, "used_bytes": 1 << 30, "limit_bytes": 10 << 30}
                },
            },
        },
        power=HostPowerTelemetry(
            observed_at=now - 1.0,
            profile=PowerProfile.ECO,
            policy_drift=False,
            socket_watts=(96.1, 96.3),
            cpu_power_w=192.4,
            cpu_cap_w=190.0,
            cpu_short_term_cap_w=220.0,
            cpu_baseline_tdp_w=300.0,
            chassis_power_w=324.0,
            chassis_cap_w=392.0,
            circuit_name="lab-15a-west",
            circuit_max_continuous_w=1440.0,
            avg_freq_mhz=2380.0,
            governor="performance",
            boost_enabled=True,
            c_states_enabled=True,
            cap_utilization_pct=100.0,
            tdp_reduction_pct=36.7,
        ),
        ram_layer={"version": 1, "observed_at": now - 1.0, "jobs": [{"key": "runner-1:1"}]},
        janitor={"version": 1, "observed_at": now - 1.0, "conditions": []},
        mem_guard={"observed_at": now - 1.0, "mode": "enforce", "host": {}},
    )

    wire = payload.to_wire()
    assert set(wire) == set(IngestSample.model_fields)

    validated = IngestSample.model_validate(wire)
    assert validated.admin_jobs is not None
    assert validated.admin_jobs.quick_online == 2
    assert validated.btrfs_layers is not None
    assert validated.disk_janitor is not None
    assert validated.deploy_mode is not None
    assert validated.deploy_mode.redeploy_mode is fleet_policy.RedeployMode.WARM
    assert validated.fleet is not None
    assert validated.hardware is not None
    assert validated.gh_lanes is not None
    assert validated.gh_lanes[0].seed_mode is models.SeedMode.WARM
    assert validated.diagnostics is not None
    assert validated.diagnostics.net_resources is not None
    assert validated.diagnostics.net_resources[0].source is models.NetworkResourceSource.URL_CACHE

    schema_path = Path(__file__).resolve().parent.parent / "schemas" / "ingest-sample.v1.json"
    schema = cast("dict[str, object]", json.loads(schema_path.read_text(encoding="utf-8")))
    jsonschema.validate(instance=wire, schema=schema)


DRAIN_NOW = 1_800_000_000.0


BOOT = "11111111-2222-3333-4444-555555555555"


def _fleet_dirs(tmp_path: Path, drain: object | None) -> tuple[Path, Path]:
    drain_dir = tmp_path / "run-gh-runner"
    deploy_dir = tmp_path / "deploy"
    drain_dir.mkdir(exist_ok=True)
    deploy_dir.mkdir(exist_ok=True)
    (drain_dir / "drain").unlink(missing_ok=True)
    if drain is not None:
        body = drain if isinstance(drain, str) else json.dumps(drain)
        (drain_dir / "drain").write_text(body, encoding="utf-8")
    return drain_dir, deploy_dir


def _request(owner: str, until: int | None, rollout_id: str = "r1") -> dict[str, object]:
    return {"owner": owner, "rollout_id": rollout_id, "until": until, "generation": 1}


def _drain_body(*requests: dict[str, object]) -> dict[str, object]:
    leads = [r for r in requests if r["until"] is None] or sorted(
        requests, key=lambda r: cast("int", r["until"])
    )
    lead = leads[-1]
    body: dict[str, object] = {
        "version": 1,
        "owner": lead["owner"],
        "rollout_id": lead["rollout_id"],
    }
    if lead["until"] is not None:
        body["expires_at"] = lead["until"]
    body["requests"] = list(requests)
    return body


def _lane_report(
    tmp_path: Path,
    state: str = "draining",
    *,
    age: float = 5.0,
    boot_id: str = BOOT,
    block: object | None = None,
) -> Path:
    progress = (
        block
        if block is not None
        else {
            "state": state,
            "boot_id": boot_id,
            "generation": 7,
            "owner": "rollout",
            "rollout_id": "r1",
            "dynamic": {"busy": 1, "idle": 0},
            "static": {"busy": 0},
            "in_flight": 1,
        }
    )
    path = tmp_path / "lane-report.json"
    path.write_text(
        json.dumps({"updated_at": DRAIN_NOW - age, "drain_progress": progress}), encoding="utf-8"
    )
    return path


def _observe(tmp_path: Path, drain: object | None, report: Path | None = None) -> object:
    drain_dir, deploy_dir = _fleet_dirs(tmp_path, drain)
    return agent_mod.fleet_observation(
        drain_dir, deploy_dir, now=DRAIN_NOW, lane_report=report, boot_id=BOOT
    )


def _live_wire(until: int) -> dict[str, object]:
    return {"drain": {"owner": "rollout", "rollout_id": "r1", "expires_at": until}}


def test_fleet_drain_file_live_request_is_draining(tmp_path: Path) -> None:
    body = _drain_body(_request("rollout", int(DRAIN_NOW) + 300))
    assert _observe(tmp_path, body) == _live_wire(int(DRAIN_NOW) + 300)


def test_fleet_drain_file_expired_request_is_not_draining(tmp_path: Path) -> None:
    body = _drain_body(_request("rollout", int(DRAIN_NOW) - 1))
    assert _observe(tmp_path, body) == {}


def test_fleet_drain_file_expiry_is_per_request(tmp_path: Path) -> None:
    body = _drain_body(
        _request("old-rollout", int(DRAIN_NOW) - 30, "old"),
        _request("operator", int(DRAIN_NOW) + 60, "new"),
    )
    assert _observe(tmp_path, body) == {
        "drain": {"owner": "operator", "rollout_id": "new", "expires_at": int(DRAIN_NOW) + 60}
    }


def test_fleet_drain_file_request_without_deadline_never_expires(tmp_path: Path) -> None:
    body = _drain_body(_request("old", int(DRAIN_NOW) - 30), _request("hand", None))
    assert _observe(tmp_path, body) == {"drain": {"owner": "hand", "rollout_id": "r1"}}


def test_fleet_drain_file_legacy_body_applies_expires_at(tmp_path: Path) -> None:
    lapsed = {
        "version": 1,
        "owner": "rollout",
        "rollout_id": "r1",
        "expires_at": int(DRAIN_NOW) - 5,
    }
    live = {**lapsed, "expires_at": int(DRAIN_NOW) + 5}
    assert _observe(tmp_path, lapsed) == {}
    assert _observe(tmp_path, live) == _live_wire(int(DRAIN_NOW) + 5)


def test_fleet_drain_file_unreadable_body_is_still_a_hold(tmp_path: Path) -> None:
    assert _observe(tmp_path, "not json") == {"drain": {}}


def test_fleet_drain_missing_file_is_not_draining(tmp_path: Path) -> None:
    assert _observe(tmp_path, None) == {}
    assert _observe(tmp_path, None, tmp_path / "absent.json") == {}


def test_fleet_drain_fresh_progress_none_wins_over_a_live_file(tmp_path: Path) -> None:
    body = _drain_body(_request("rollout", int(DRAIN_NOW) + 300))
    assert _observe(tmp_path, body, _lane_report(tmp_path, "none")) == {}


@pytest.mark.parametrize("state", ["cordoned", "draining", "drained"])
def test_fleet_drain_fresh_progress_active_reports_the_drain(tmp_path: Path, state: str) -> None:
    body = _drain_body(_request("rollout", int(DRAIN_NOW) + 300))
    assert _observe(tmp_path, body, _lane_report(tmp_path, state)) == _live_wire(
        int(DRAIN_NOW) + 300
    )


def test_fleet_drain_progress_cannot_outlive_an_expired_request(tmp_path: Path) -> None:
    body = _drain_body(_request("rollout", int(DRAIN_NOW) - 1))
    assert _observe(tmp_path, body, _lane_report(tmp_path, "draining")) == {}


def test_fleet_drain_progress_without_file_is_not_draining(tmp_path: Path) -> None:
    assert _observe(tmp_path, None, _lane_report(tmp_path, "draining")) == {}


_OTHER_BOOT = "99999999-0000-0000-0000-000000000000"


_NONE_BLOCK = {"state": "none", "boot_id": BOOT, "in_flight": 0}


@pytest.mark.parametrize(
    ("age", "boot_id", "block"),
    [
        pytest.param(121.0, BOOT, None, id="too-old"),
        pytest.param(-61.0, BOOT, None, id="from-the-future"),
        pytest.param(5.0, _OTHER_BOOT, None, id="other-boot"),
        pytest.param(5.0, BOOT, "draining", id="block-not-an-object"),
        pytest.param(5.0, BOOT, {**_NONE_BLOCK, "state": "weird"}, id="bad-state"),
        pytest.param(5.0, BOOT, {"state": "none", "boot_id": BOOT}, id="no-in-flight"),
        pytest.param(5.0, BOOT, {**_NONE_BLOCK, "in_flight": -1}, id="negative"),
        pytest.param(5.0, BOOT, {**_NONE_BLOCK, "in_flight": True}, id="bool"),
    ],
)
def test_fleet_drain_stale_or_bad_progress_falls_back_to_the_file(
    tmp_path: Path, age: float, boot_id: str, block: object | None
) -> None:
    # Progress says "none", the file says live: only a trusted block may override the file.
    path = _lane_report(tmp_path, "none", age=age, boot_id=boot_id, block=block)
    live = _drain_body(_request("rollout", int(DRAIN_NOW) + 300))
    assert _observe(tmp_path, live, path) == _live_wire(int(DRAIN_NOW) + 300)


def test_fleet_drain_stale_progress_still_applies_file_expiry(tmp_path: Path) -> None:
    path = _lane_report(tmp_path, "draining", boot_id="another-boot")
    assert _observe(tmp_path, _drain_body(_request("rollout", int(DRAIN_NOW) - 1)), path) == {}


@pytest.mark.parametrize("content", ["", "{", "[]", '{"updated_at": 1}', '{"updated_at": "x"}'])
def test_fleet_drain_malformed_lane_report_falls_back_to_the_file(
    tmp_path: Path, content: str
) -> None:
    path = tmp_path / "lane-report.json"
    path.write_text(content, encoding="utf-8")
    assert _observe(tmp_path, _drain_body(_request("rollout", int(DRAIN_NOW) - 1)), path) == {}
    live = _drain_body(_request("rollout", int(DRAIN_NOW) + 9))
    assert _observe(tmp_path, live, path) == _live_wire(int(DRAIN_NOW) + 9)


def test_fleet_drain_unknown_boot_id_distrusts_progress(tmp_path: Path) -> None:
    drain_dir, deploy_dir = _fleet_dirs(
        tmp_path, _drain_body(_request("rollout", int(DRAIN_NOW) + 9))
    )
    report = _lane_report(tmp_path, "none")
    got = agent_mod.fleet_observation(
        drain_dir, deploy_dir, now=DRAIN_NOW, lane_report=report, boot_id=None
    )
    assert got is not None
    assert "drain" in got


def test_read_boot_id(tmp_path: Path) -> None:
    path = tmp_path / "boot_id"
    path.write_text(BOOT + "\n", encoding="ascii")
    assert agent_mod.read_boot_id(path) == BOOT
    assert agent_mod.read_boot_id(tmp_path / "missing") is None
