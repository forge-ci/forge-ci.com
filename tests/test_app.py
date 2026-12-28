from __future__ import annotations

import asyncio
import base64
import hashlib
import json
from contextlib import aclosing
from typing import TYPE_CHECKING, cast, final

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator
    from pathlib import Path

    from google.protobuf.message import Message
    from starlette.responses import StreamingResponse

import pytest
from fastapi import Request
from fastapi.testclient import TestClient
from google.protobuf.json_format import MessageToDict
from pydantic import TypeAdapter

import forge_metrics_agent as agent_mod
from forge_dash.app import (
    MAX_INGEST_BYTES,
    STREAM_VERSION_HEADER,
    Dashboard,
    DashboardSnapshot,
    create_app,
)
from forge_dash.browser_login import BrowserLogin
from forge_dash.config import ConfigError, Settings, parse_token_hashes
from forge_dash.fleet_policy import DeployModePhase
from forge_dash.generated import telemetry_pb2 as pb
from forge_dash.models import (
    DirtyMode,
    DiskJanitorState,
    History,
    HostStatus,
    StackStallSource,
)

_HOSTS = TypeAdapter(list[HostStatus])

TOKEN = "e640-test-token"  # noqa: S105 - test fixture
DROPLET_TOKEN = "droplet-test-token"  # noqa: S105


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def sample(**overrides: float) -> dict[str, float]:
    base: dict[str, float] = {
        "cpu_pct": 42.5,
        "cpu_count": 64,
        "load1": 12.0,
        "load5": 10.0,
        "load15": 8.0,
        "mem_total_bytes": 128 * 2**30,
        "mem_used_bytes": 70 * 2**30,
        "swap_total_bytes": 0,
        "swap_used_bytes": 0,
        "net_rx_bps": 1000.0,
        "net_tx_bps": 2000.0,
        "disk_read_bps": 0.0,
        "disk_write_bps": 4096.0,
        "uptime_s": 3600.0,
    }
    base.update(overrides)
    return base


@final
class Clock:
    def __init__(self) -> None:
        self.now = 1_000_000.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def client(clock: Clock) -> TestClient:
    settings = Settings(
        legacy_ingest=True,
        token_hashes={"dell-jw22zc3": _hash(TOKEN), "admin-droplet": _hash(DROPLET_TOKEN)},
    )
    app, _ = create_app(settings, clock=clock)
    return TestClient(app)


def post(client: TestClient, token: str | None, body: object) -> int:
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    return client.post("/api/ingest", content=json.dumps(body), headers=headers).status_code


def host_map(client: TestClient) -> dict[str, HostStatus]:
    return {h.host.id: h for h in _HOSTS.validate_json(client.get("/api/hosts").content)}


def test_new_dell_metrics_history_and_runner_events(clock: Clock) -> None:
    host = "dell-jw09673"
    hashes = parse_token_hashes(json.dumps({host: _hash(TOKEN)}))
    app, _ = create_app(Settings(legacy_ingest=True, token_hashes=hashes), clock=clock)
    client = TestClient(app)
    assert not host_map(client)[host].online
    assert post(client, TOKEN, sample(cpu_count=80)) == 204
    current = host_map(client)[host]
    assert current.online
    assert current.latest is not None
    assert current.latest.cpu_count == 80
    history = History.model_validate_json(
        client.get("/api/history", params={"seconds": 60}).content
    )
    assert history.hosts[host].ts == [clock.now]
    headers = {"Authorization": f"Bearer {TOKEN}", "X-Forge-Host": host}
    event = {
        "id": "cursor-1",
        "runner": "dyn-forge-ci-1",
        "job": "build",
        "phase": "started",
        "observed_at": clock.now,
    }
    assert client.post("/api/git-ops/runner-event", json=event, headers=headers).status_code == 204
    headers["X-Forge-Host"] = "dell-fsx3mn2"
    assert client.post("/api/git-ops/runner-event", json=event, headers=headers).status_code == 403


def test_ingest_requires_a_known_token(client: TestClient) -> None:
    assert post(client, None, sample()) == 401
    assert post(client, "wrong", sample()) == 401
    assert post(client, TOKEN, sample()) == 204


def test_token_decides_the_host(client: TestClient, clock: Clock) -> None:
    assert post(client, DROPLET_TOKEN, sample(cpu_pct=7.0)) == 204
    hosts = host_map(client)
    droplet = hosts["admin-droplet"]
    assert droplet.online
    assert droplet.latest is not None
    assert droplet.latest.cpu_pct == 7.0
    assert droplet.latest.ts == clock.now
    assert not hosts["dell-jw22zc3"].online
    assert hosts["dell-jw22zc3"].latest is None


def test_host_goes_offline_after_silence(client: TestClient, clock: Clock) -> None:
    assert post(client, TOKEN, sample()) == 204
    clock.now += 21
    e640 = host_map(client)["dell-jw22zc3"]
    assert not e640.online
    assert e640.last_seen == clock.now - 21


def test_rejects_invalid_samples(client: TestClient) -> None:
    assert post(client, TOKEN, sample(cpu_pct=101.0)) == 422
    assert post(client, TOKEN, {**sample(), "extra": 1}) == 422
    assert post(client, TOKEN, sample(mem_used_bytes=2**40, mem_total_bytes=2**30)) == 422
    response = client.post(
        "/api/ingest",
        content=b"{" + b" " * MAX_INGEST_BYTES + b"}",
        headers={"Authorization": f"Bearer {TOKEN}"},
    )
    assert response.status_code == 413


def test_rate_limits_a_chatty_agent(client: TestClient, clock: Clock) -> None:
    assert post(client, TOKEN, sample()) == 204
    clock.now += 0.5
    assert post(client, TOKEN, sample()) == 429
    clock.now += 1
    assert post(client, TOKEN, sample()) == 204


def test_history_is_columnar_and_windowed(client: TestClient, clock: Clock) -> None:
    for cpu in (10.0, 20.0, 30.0):
        assert post(client, TOKEN, sample(cpu_pct=cpu)) == 204
        clock.now += 5
    body = History.model_validate_json(client.get("/api/history", params={"seconds": 12}).content)
    e640 = body.hosts["dell-jw22zc3"]
    assert e640.columns["cpu_pct"] == [20.0, 30.0]
    assert len(e640.ts) == 2
    assert body.hosts["admin-droplet"].ts == []
    assert client.get("/api/history", params={"seconds": 5}).status_code == 422


def test_history_retains_io_stall_diagnostics(client: TestClient) -> None:
    diagnostics = {
        "cpu_iowait_pct": 43,
        "vm": {"dirty_bytes": 4096},
        "io_stalls": {
            "source": "stack",
            "samples": 5,
            "d_threads_avg": 48,
            "d_threads_max": 50,
            "categories": {"fsync": 48},
            "top_offenders": [{"comm": "soldr-daemon", "category": "fsync", "d_threads_avg": 48}],
        },
        "devices": {
            "nvme0n1": {
                "busy_pct": 75,
                "queue_depth": 890,
                "read_bps": 0,
                "write_bps": 0,
                "flush_await_ms": 2340,
            }
        },
    }
    assert post(client, TOKEN, {**sample(), "diagnostics": diagnostics}) == 204
    history = History.model_validate_json(client.get("/api/history").content)
    row = history.hosts["dell-jw22zc3"].diagnostics[0]
    assert row is not None
    assert row.io_stalls is not None
    assert row.io_stalls.top_offenders[0].comm == "soldr-daemon"
    assert row.devices["nvme0n1"].flush_await_ms == 2340
    assert row.vm is not None
    assert row.vm.dirty_bytes == 4096


def test_ingest_retains_ebpf_cgroup_attribution(client: TestClient) -> None:
    stacks = {
        "source": "ebpf",
        "categories": {"fsync": 7, "direct_io": 2, "journal": 1},
        "cgroups": [{"id": "4294967298", "name": "runner.scope", "categories": {"fsync": 7}}],
    }
    assert post(client, TOKEN, {**sample(), "diagnostics": {"stack_stalls": stacks}}) == 204
    history = History.model_validate_json(client.get("/api/history").content)
    row = history.hosts["dell-jw22zc3"].diagnostics[0]
    assert row is not None
    assert row.stack_stalls is not None
    assert row.stack_stalls.source is StackStallSource.EBPF
    assert row.stack_stalls.categories.direct_io == 2
    assert row.stack_stalls.cgroups[0].id == "4294967298"
    assert row.stack_stalls.cgroups[0].categories.fsync == 7


def test_retention_drops_old_samples(clock: Clock) -> None:
    settings = Settings(
        legacy_ingest=True, token_hashes={"dell-jw22zc3": _hash(TOKEN)}, retention_s=10
    )
    app, dash = create_app(settings, clock=clock)
    client = TestClient(app)
    for _ in range(4):
        assert post(client, TOKEN, sample()) == 204
        clock.now += 5
    assert len(dash.store.history("dell-jw22zc3", 0).ts) == 3


def test_security_headers(client: TestClient) -> None:
    response = client.get("/healthz")
    assert response.status_code == 200
    assert "frame-ancestors 'none'" in response.headers["content-security-policy"]
    assert response.headers["x-content-type-options"] == "nosniff"


@pytest.mark.parametrize(
    "path", ["/api/hosts", "/api/history", "/api/git-ops", "/api/artifacts/status"]
)
def test_admin_bearer_key(monkeypatch: pytest.MonkeyPatch, path: str) -> None:
    def signed_out(_browser: BrowserLogin, _request: Request) -> bool:
        return False

    monkeypatch.setattr(BrowserLogin, "signed_in", signed_out)
    monkeypatch.setenv("FORGE_ENABLE_LEGACY_INGEST", "1")
    monkeypatch.setenv("FORGE_ADMIN_KEY", "fixture-key")
    app, _ = create_app()
    client = TestClient(app)
    for headers in ({}, {"Authorization": "Bearer wrong"}, {"Authorization": "Basic fixture-key"}):
        denied = client.get(path, params={"key": "fixture-key"}, headers=headers)
        assert denied.status_code == 401
        assert denied.headers["cache-control"] == "private, no-store"

    accepted = client.get(path, headers={"Authorization": "Bearer fixture-key"})
    assert accepted.status_code == 200
    assert accepted.headers["cache-control"] == "private, no-store"

    monkeypatch.delenv("FORGE_ADMIN_KEY")
    app, _ = create_app()
    assert (
        TestClient(app).get(path, headers={"Authorization": "Bearer fixture-key"}).status_code
        == 401
    )


def test_token_hash_config_is_validated() -> None:
    assert parse_token_hashes("") == {}
    assert parse_token_hashes(json.dumps({"dell-jw22zc3": "a" * 64})) == {"dell-jw22zc3": "a" * 64}
    assert parse_token_hashes(json.dumps({"dell-new9999": "b" * 64})) == {"dell-new9999": "b" * 64}
    for bad_id in ("", "BAD-HOST", "../escape", "has space", "-leading"):
        with pytest.raises(ConfigError):
            parse_token_hashes(json.dumps({bad_id: "a" * 64}))
    with pytest.raises(ConfigError):
        parse_token_hashes(json.dumps({"dell-jw22zc3": "not-hex"}))
    with pytest.raises(ConfigError):
        parse_token_hashes("[1]")


def test_dynamic_hosts_auto_register_from_token_hashes(clock: Clock) -> None:
    dell_host = "dell-new9999"
    other_host = "builder-arm1"
    other_token = "arm-test-token"  # noqa: S105 - test fixture
    hashes = parse_token_hashes(
        json.dumps({dell_host: _hash(TOKEN), other_host: _hash(other_token)})
    )
    app, _ = create_app(Settings(legacy_ingest=True, token_hashes=hashes), clock=clock)
    client = TestClient(app)

    initial = host_map(client)
    assert dell_host in initial
    assert other_host in initial
    assert initial[dell_host].host.label == dell_host
    assert initial[dell_host].host.location == "on-prem"
    assert not initial[dell_host].online

    assert post(client, TOKEN, sample(cpu_count=64)) == 204
    assert post(client, other_token, sample(cpu_count=16)) == 204
    after = host_map(client)
    assert after[dell_host].online
    dell_latest = after[dell_host].latest
    assert dell_latest is not None
    assert dell_latest.cpu_count == 64
    assert after[other_host].online
    other_latest = after[other_host].latest
    assert other_latest is not None
    assert other_latest.cpu_count == 16

    history = History.model_validate_json(
        client.get("/api/history", params={"seconds": 60}).content
    )
    assert history.hosts[dell_host].ts == [clock.now]
    assert history.hosts[other_host].ts == [clock.now]

    event = {
        "id": "cursor-dyn-1",
        "runner": "dyn-forge-ci-1",
        "job": "build",
        "phase": "started",
        "observed_at": clock.now,
    }
    dell_headers = {"Authorization": f"Bearer {TOKEN}", "X-Forge-Host": dell_host}
    assert (
        client.post("/api/git-ops/runner-event", json=event, headers=dell_headers).status_code
        == 204
    )
    other_headers = {"Authorization": f"Bearer {other_token}", "X-Forge-Host": other_host}
    assert (
        client.post("/api/git-ops/runner-event", json=event, headers=other_headers).status_code
        == 403
    )


def test_e640_inventory_tracks_both_hosts_independently(clock: Clock) -> None:
    first, second = "dell-jw22zc3", "dell-fsx3mn2"
    app, _ = create_app(
        Settings(
            legacy_ingest=True, token_hashes={first: _hash(TOKEN), second: _hash(DROPLET_TOKEN)}
        ),
        clock=clock,
    )
    with TestClient(app) as client:
        hosts = host_map(client)
        assert {first, second, "admin-droplet"} <= hosts.keys()
        for hostname in (first, second):
            assert hosts[hostname].host.label == hostname
            assert hosts[hostname].latest is None
            assert not hosts[hostname].online

        assert post(client, TOKEN, sample()) == 204
        clock.now += 21
        assert post(client, DROPLET_TOKEN, sample()) == 204
        hosts = host_map(client)
        assert hosts[first].latest is not None
        assert not hosts[first].online
        assert hosts[second].online


def test_latest_runner_jobs_preserve_observation_timestamp(
    client: TestClient, clock: Clock
) -> None:
    assert post(client, TOKEN, sample()) == 204
    legacy = host_map(client)["dell-jw22zc3"].latest
    assert legacy is not None
    assert legacy.gh_jobs_running is None
    clock.now += 5
    for count in (2, 0):
        observed = clock.now - 3
        payload = {**sample(), "gh_jobs_running": count, "gh_jobs_updated_at": observed}
        assert post(client, TOKEN, payload) == 204
        latest = host_map(client)["dell-jw22zc3"].latest
        assert latest is not None
        assert latest.gh_jobs_running == count
        assert latest.gh_jobs_updated_at == observed
        assert latest.ts == clock.now
        clock.now += 5


def test_diagnostic_history_preserves_legacy_gaps(client: TestClient, clock: Clock) -> None:
    assert post(client, TOKEN, sample()) == 204
    clock.now += 5
    diagnostic = {
        "cpu_on_pct": 17,
        "psi_io_some_pct": 42,
        "devices": {
            "sda": {
                "busy_pct": 92,
                "queue_depth": 4,
                "await_ms": None,
                "read_bps": 1200,
                "write_bps": 8200,
            }
        },
    }
    assert post(client, TOKEN, {**sample(), "diagnostics": diagnostic}) == 204
    history = History.model_validate_json(client.get("/api/history").text)
    before, after = history.hosts["dell-jw22zc3"].diagnostics
    assert before is None
    assert after is not None
    assert after.psi_io_some_pct == 42
    assert after.devices["sda"].await_ms is None


def claim(client: TestClient, token: str, host: str, body: object) -> tuple[int, str]:
    response = client.post(
        "/api/ingest",
        content=json.dumps(body),
        headers={"Authorization": f"Bearer {token}", "X-Forge-Host": host},
    )
    return response.status_code, response.text


def test_claimed_host_must_own_the_token(client: TestClient) -> None:
    # A token copied onto the wrong machine must never post as its owner.
    code, text = claim(client, TOKEN, "dell-fsx3mn2", sample(cpu_pct=9.0))
    assert code == 403
    assert "token does not belong to claimed host" in text
    assert host_map(client)["dell-jw22zc3"].latest is None
    assert claim(client, TOKEN, "not-a-host", sample())[0] == 403
    assert claim(client, "wrong", "dell-jw22zc3", sample())[0] == 401
    assert claim(client, TOKEN, "dell-jw22zc3", sample(cpu_pct=4.0))[0] == 204
    latest = host_map(client)["dell-jw22zc3"].latest
    assert latest is not None
    assert latest.cpu_pct == 4.0


def test_legacy_agents_without_a_claim_are_counted(clock: Clock) -> None:
    app, dash = create_app(
        Settings(legacy_ingest=True, token_hashes={"dell-jw22zc3": _hash(TOKEN)}), clock=clock
    )
    assert post(TestClient(app), TOKEN, sample()) == 204
    assert dash.legacy_ingests == 1


def test_admin_jobs_ingest_and_legacy_samples(client: TestClient, clock: Clock) -> None:
    jobs = {
        "observed_at": clock.now - 1,
        "quick_online": 16,
        "quick_busy": 2,
        "units": [
            {
                "name": f"forge-task-{index}.service",
                "active": "inactive",
                "sub": "dead",
                "oneshot": True,
                "last_run": {
                    "finished_at": clock.now - 10,
                    "duration_s": 2.5,
                    "result": "success",
                    "exit_status": 0,
                },
            }
            for index in range(24)
        ],
    }
    payload = {**sample(), "admin_jobs": jobs}
    assert len(json.dumps(payload)) > 4096
    assert post(client, DROPLET_TOKEN, payload) == 204
    assert post(client, TOKEN, sample()) == 204
    hosts = host_map(client)
    latest = hosts["admin-droplet"].latest
    assert latest is not None
    assert latest.admin_jobs is not None
    assert latest.admin_jobs.model_dump() == jobs
    dell = hosts["dell-jw22zc3"].latest
    assert dell is not None
    assert dell.admin_jobs is None


@pytest.fixture(autouse=True)
def legacy_admin(monkeypatch: pytest.MonkeyPatch) -> None:
    def signed_in(_browser: BrowserLogin, _request: object) -> bool:
        return True

    monkeypatch.setattr(BrowserLogin, "signed_in", signed_in)


def test_hosts_seed_admin_snapshot_after_a_sample_omits_it(
    client: TestClient, clock: Clock
) -> None:
    jobs: dict[str, object] = {
        "observed_at": clock.now,
        "units": [],
        "quick_online": 16,
        "quick_busy": 2,
    }
    assert post(client, DROPLET_TOKEN, {**sample(), "admin_jobs": jobs}) == 204
    clock.now += 25
    assert post(client, DROPLET_TOKEN, sample()) == 204

    admin = host_map(client)["admin-droplet"]
    assert admin.latest is not None
    assert admin.latest.admin_jobs is None
    assert admin.admin_jobs is not None
    assert admin.admin_jobs.model_dump() == jobs


def test_ingest_and_history_preserve_network_resources(client: TestClient) -> None:
    diagnostic: dict[str, object] = {
        "devices": {},
        "net_resources": [
            {
                "resource": "crates.io",
                "rx_bps": 14_500_000.0,
                "cached_bps": 2_000_000.0,
                "requests": 18,
                "source": "url-cache",
            },
            {
                "resource": "archive.ubuntu.com",
                "rx_bps": 6_200_000.0,
                "cached_bps": 0.0,
                "source": "apt-cache",
            },
        ],
    }
    assert post(client, TOKEN, {**sample(), "diagnostics": diagnostic}) == 204
    history = History.model_validate_json(client.get("/api/history").text)
    diag = history.hosts["dell-jw22zc3"].diagnostics[0]
    assert diag is not None
    assert diag.net_resources is not None
    assert [item.resource for item in diag.net_resources] == ["crates.io", "archive.ubuntu.com"]
    assert diag.net_resources[0].rx_bps == 14_500_000.0
    assert diag.net_resources[0].cached_bps == 2_000_000.0
    assert diag.net_resources[0].requests == 18

    # Control characters or spaces in resource names are rejected.
    bad: dict[str, object] = {
        **sample(),
        "diagnostics": {
            "devices": {},
            "net_resources": [{"resource": "bad resource\n", "rx_bps": 100.0}],
        },
    }
    assert post(client, TOKEN, bad) == 422


def test_ingest_and_hosts_serve_btrfs_janitor_and_deploy_mode(
    client: TestClient, clock: Clock
) -> None:
    btrfs_layers: dict[str, object] = {
        "observed_at": clock.now - 10,
        "filesystem": {
            "path": "/var/lib/forge-build",
            "total_bytes": 1_000_000_000_000,
            "used_bytes": 350_000_000_000,
            "free_bytes": 650_000_000_000,
        },
        "layers": {
            "delta_uppers": {
                "source": "btrfs",
                "total_bytes": 12_000_000_000,
                "exclusive_bytes": 9_000_000_000,
                "shared_bytes": 3_000_000_000,
            }
        },
        "summary": {
            "total_bytes": 12_000_000_000,
            "exclusive_bytes": 9_000_000_000,
            "shared_bytes": 3_000_000_000,
            "free_bytes": 650_000_000_000,
            "cache_budget_bytes": 800_000_000_000,
            "over_budget": False,
        },
    }
    disk_janitor: dict[str, object] = {
        "observed_at": clock.now - 5,
        "overall_state": "warn",
        "dry_run": False,
        "mounts": [
            {
                "path": "/",
                "tier": "ssd",
                "fs_type": "btrfs",
                "present": True,
                "state": "warn",
                "used_pct": 76.5,
            }
        ],
        "gates_squota": {
            "path": "/var/lib/soldr-dist/state/gates",
            "present": True,
            "state": "ok",
            "source": "squota",
            "used_gib": 30.0,
            "limit_gib": 96.0,
            "used_pct": 31.3,
            "budget_pct": 60.0,
        },
        "last_reclaim_bytes": {"docker_builder": 2_048},
        "total_reclaimed_bytes": 2_048,
        "actions_count": 2,
        "skipped_locked": 1,
        "warnings": ["mount / (ssd) at 76.5% [warn]"],
        "errors": [],
    }
    deploy_mode: dict[str, object] = {
        "phase": "draining",
        "updated_at": clock.now - 2,
        "deploy_id": "dm-20261202-01",
        "ref": "abcdef1234567",
        "redeploy_mode": "auto",
        "cold_reset_components": [],
        "needs_reboot": False,
        "held_external_drain": False,
        "clear_probes": 1,
        "switch_attempts": 0,
        "rollback_attempts": 0,
        "reason": "waiting for 1 active job",
        "started_at": clock.now - 60,
    }

    payload: dict[str, object] = {
        **sample(),
        "btrfs_layers": btrfs_layers,
        "disk_janitor": disk_janitor,
        "deploy_mode": deploy_mode,
    }
    assert post(client, TOKEN, payload) == 204

    # Subsequent sample from an older agent omitting optional fields stays backwards-compatible,
    # while HostStatus retains the latest validated telemetry snapshots.
    clock.now += 5
    assert post(client, TOKEN, sample()) == 204
    host = host_map(client)["dell-jw22zc3"]
    assert host.latest is not None
    assert host.latest.btrfs_layers is None
    assert host.latest.disk_janitor is None
    assert host.latest.deploy_mode is None
    assert host.btrfs_layers is not None
    assert host.btrfs_layers.layers["delta_uppers"].exclusive_bytes == 9_000_000_000
    assert host.disk_janitor is not None
    assert host.disk_janitor.overall_state is DiskJanitorState.WARN
    assert host.disk_janitor.total_reclaimed_bytes == 2_048
    assert host.deploy_mode is not None
    assert host.deploy_mode.phase is DeployModePhase.DRAINING
    assert host.deploy_mode.deploy_id == "dm-20261202-01"

    # Invalid extra fields or bad enums are rejected cleanly with 422.
    clock.now += 5
    assert (
        post(client, TOKEN, {**sample(), "deploy_mode": {**deploy_mode, "phase": "bogus"}}) == 422
    )
    assert post(client, TOKEN, {**sample(), "disk_janitor": {**disk_janitor, "extra": 1}}) == 422
    assert (
        post(
            client,
            TOKEN,
            {
                **sample(),
                "btrfs_layers": {
                    **btrfs_layers,
                    "filesystem": {
                        "path": "relative/path",
                        "total_bytes": 1,
                        "used_bytes": 0,
                        "free_bytes": 1,
                    },
                },
            },
        )
        == 422
    )


def test_cpu_accounting_and_runner_job_history_round_trip(client: TestClient, clock: Clock) -> None:
    # Full new-agent diagnostics including cgroup breakdown, hot core, and package temp.
    full_payload: dict[str, object] = {
        **sample(cpu_pct=34.0),
        "gh_jobs_running": 6,
        "gh_jobs_updated_at": clock.now - 2.0,
        "attestation": {
            "running": 2,
            "cpu_pct": 11.5,
            "observed_at": clock.now - 1.0,
            "requests": [],
        },
        "diagnostics": {
            "cpu_on_pct": 33.5,
            "cpu_iowait_pct": 9.2,
            "cpu_steal_pct": 0.0,
            "cpu_ci_jobs_pct": 18.0,
            "cpu_attestation_pct": 12.0,
            "cpu_system_other_pct": 4.0,
            "cpu_max_core_pct": 94.5,
            "cpu_busy_cores": 9,
            "cpu_temp_max_c": 88.0,
        },
    }
    assert post(client, TOKEN, full_payload) == 204

    # Legacy agent payload without diagnostics still populates job counts & attestation CPU.
    clock.now += 5.0
    legacy_payload: dict[str, object] = {
        **sample(cpu_pct=15.0),
        "gh_jobs_running": 4,
        "gh_jobs_updated_at": clock.now - 3.0,
        "attestation": {
            "running": 1,
            "cpu_pct": 6.25,
            "observed_at": clock.now - 1.0,
            "requests": [],
        },
    }
    assert post(client, TOKEN, legacy_payload) == 204

    # Stale job observation (>30s) is not recorded as active jobs in history.
    clock.now += 5.0
    stale_payload: dict[str, object] = {
        **sample(cpu_pct=5.0),
        "gh_jobs_running": 9,
        "gh_jobs_updated_at": clock.now - 45.0,
    }
    assert post(client, TOKEN, stale_payload) == 204

    # Admin droplet quick_busy maps to jobs_ci_running and jobs_total_running.
    admin_payload: dict[str, object] = {
        **sample(cpu_pct=8.0),
        "admin_jobs": {
            "observed_at": clock.now - 2.0,
            "quick_online": 16,
            "quick_busy": 3,
            "units": [],
        },
    }
    assert post(client, DROPLET_TOKEN, admin_payload) == 204

    history = History.model_validate_json(client.get("/api/history?seconds=60").content)
    d0, d1, d2 = history.hosts["dell-jw22zc3"].diagnostics
    assert d0 is not None
    assert d0.cpu_ci_jobs_pct == 18.0
    assert d0.cpu_attestation_pct == 12.0
    assert d0.cpu_system_other_pct == 4.0
    assert d0.cpu_max_core_pct == 94.5
    assert d0.cpu_busy_cores == 9
    assert d0.cpu_temp_max_c == 88.0
    assert d0.jobs_ci_running == 6
    assert d0.jobs_attestation_running == 2
    assert d0.jobs_total_running == 8

    assert d1 is not None
    assert d1.jobs_ci_running == 4
    assert d1.jobs_attestation_running == 1
    assert d1.jobs_total_running == 5
    assert d1.cpu_attestation_pct == 6.25

    assert d2 is None

    admin_diag = history.hosts["admin-droplet"].diagnostics[0]
    assert admin_diag is not None
    assert admin_diag.jobs_ci_running == 3
    assert admin_diag.jobs_total_running == 3

    # Compact history serialization omits None diagnostic fields while keeping null list entries.
    raw_history = cast(
        "dict[str, object]", json.loads(client.get("/api/history?seconds=60").content)
    )
    raw_hosts = cast("dict[str, dict[str, object]]", raw_history["hosts"])
    raw_dell_diags = cast(
        "list[dict[str, object] | None]", raw_hosts["dell-jw22zc3"]["diagnostics"]
    )
    assert raw_dell_diags[2] is None
    assert raw_dell_diags[1] is not None
    assert "cpu_temp_max_c" not in raw_dell_diags[1]
    assert "cpu_ci_jobs_pct" not in raw_dell_diags[1]
    assert raw_dell_diags[1]["jobs_total_running"] == 5

    # Stale admin_jobs (>60s) is not recorded as active quick-runner jobs in history.
    clock.now += 5.0
    stale_admin_payload: dict[str, object] = {
        **sample(cpu_pct=6.0),
        "admin_jobs": {
            "observed_at": clock.now - 120.0,
            "quick_online": 16,
            "quick_busy": 7,
            "units": [],
        },
    }
    assert post(client, DROPLET_TOKEN, stale_admin_payload) == 204
    history_after_stale_admin = History.model_validate_json(
        client.get("/api/history?seconds=60").content
    )
    assert history_after_stale_admin.hosts["admin-droplet"].diagnostics[-1] is None

    # Out-of-bounds thermal / core counters are rejected.
    clock.now += 5.0
    assert post(client, TOKEN, {**sample(), "diagnostics": {"cpu_temp_max_c": 200.0}}) == 422
    assert post(client, TOKEN, {**sample(), "diagnostics": {"cpu_max_core_pct": 105.0}}) == 422


def test_build_id_header_and_sse_event_emitted_from_static_index(tmp_path: Path) -> None:
    index_html = b'<!doctype html><script src="/assets/dashboard-abc123.js"></script>'
    (tmp_path / "index.html").write_bytes(index_html)
    (tmp_path / "assets").mkdir()
    settings = Settings(legacy_ingest=True, token_hashes={}, static_dir=tmp_path)
    app, dash = create_app(settings=settings)
    assert dash.build_id is not None
    assert len(dash.build_id) == 16

    with TestClient(app) as tc:
        hosts_resp = tc.get("/api/hosts")
        assert hosts_resp.status_code == 200
        assert hosts_resp.headers.get("X-Forge-Build") == dash.build_id

        with tc.stream("GET", "/api/stream") as stream_resp:
            assert stream_resp.status_code == 200
            assert stream_resp.headers.get("X-Forge-Build") == dash.build_id
            lines: list[str] = []
            for line in stream_resp.iter_lines():
                lines.append(line)
                if len(lines) >= 8:
                    break
            assert "event: build" in lines
            assert f'data: {{"id":"{dash.build_id}"}}' in lines


def test_stream_snapshots_cached_state_and_resumes_from_last_event_id(clock: Clock) -> None:
    settings = Settings(legacy_ingest=True, token_hashes={"dell-fsx3mn2": _hash(TOKEN)})
    app, dash = create_app(settings, clock=clock)
    with TestClient(app) as client:
        assert post(client, TOKEN, sample(cpu_pct=21.0)) == 204
        cursor = client.get("/api/hosts").headers[STREAM_VERSION_HEADER]
        assert client.get("/api/history").headers[STREAM_VERSION_HEADER] == cursor

        async def read_frames(last_id: str | None, count: int) -> list[str]:
            request = Request(
                {
                    "type": "http",
                    "headers": [] if last_id is None else [(b"last-event-id", last_id.encode())],
                }
            )
            response = await dash.stream(request)
            iterator = cast("AsyncGenerator[str, None]", response.body_iterator)
            async with aclosing(iterator):
                assert (await anext(iterator)).startswith("retry:")
                return [await anext(iterator) for _ in range(count)]

        def assert_snapshot(frame: str, event_id: str, cpu_pct: float) -> None:
            header, event, data = frame.splitlines()[:3]
            assert header == f"id: {event_id}"
            assert event == "event: snapshot"
            payload = DashboardSnapshot.model_validate_json(data.removeprefix("data: "))
            assert payload.version == event_id
            assert str(payload.seq) == event_id.rpartition(":")[2]
            assert payload.gitops_version == dash.store.gitops_version
            host = next(status for status in payload.hosts if status.host.id == "dell-fsx3mn2")
            assert host.latest is not None
            assert host.latest.cpu_pct == cpu_pct

        assert_snapshot(asyncio.run(read_frames(None, 1))[0], cursor, 21.0)
        clock.now += 5
        assert post(client, TOKEN, sample(cpu_pct=37.0)) == 204
        next_cursor = dash.store.cursor()
        dash.store.publish("gitops", '{"type":"gitops"}')
        frames = asyncio.run(read_frames(cursor, 3))
        assert frames[0].startswith("event: snapshot\n")
        resumed = DashboardSnapshot.model_validate_json(frames[0].splitlines()[1][6:])
        assert resumed.version == dash.store.cursor()
        assert frames[1].startswith(f"id: {next_cursor}\nevent: sample\n")
        assert '"cpu_pct":37.0' in frames[1]
        assert frames[2].startswith(f"id: {dash.store.cursor()}\nevent: gitops\n")
        assert f'"seq":{resumed.seq}' in frames[2]

        # A gap older than retained deltas, or a different worker epoch, resumes via snapshot.
        for _ in range(300):
            dash.store.publish("gitops", "{}")
        for old_id in (cursor, "otherworker:1"):
            assert_snapshot(asyncio.run(read_frames(old_id, 1))[0], dash.store.cursor(), 37.0)
        assert dash.store.subscriber_count == 0


def test_ingest_vm_write_cache_fields_and_legacy_compatibility(client: TestClient) -> None:
    full_vm = {
        "dirty_bytes": 10 * 2**30,
        "writeback_bytes": 512 * 2**20,
        "dirty_limit_bytes": 25 * 2**30,
        "dirty_limit_pct": 40.0,
        "dirty_background_limit_bytes": 12 * 2**30,
        "dirty_background_pct": 87.5,
        "write_cache_bytes": 10 * 2**30 + 512 * 2**20,
        "write_cache_util_pct": 42.0,
        "dirty_limit_ram_pct": 19.53,
        "write_cancel_pct": 64.25,
        "dirty_mode": "ratio",
        "dirty_ratio": 20,
        "dirty_background_ratio": 10,
        "dirty_expire_centisecs": 3000,
        "xfs_syncd_centisecs": 6000,
    }
    assert post(client, TOKEN, {**sample(), "diagnostics": {"vm": full_vm}}) == 204
    host = host_map(client)["dell-jw22zc3"]
    assert host.latest is not None
    assert host.latest.diagnostics is not None
    assert host.latest.diagnostics.vm is not None
    vm = host.latest.diagnostics.vm
    assert vm.write_cache_util_pct == 42.0
    assert vm.dirty_background_pct == 87.5
    assert vm.dirty_limit_ram_pct == 19.53
    assert vm.write_cancel_pct == 64.25
    assert vm.dirty_mode is DirtyMode.RATIO
    assert vm.dirty_ratio == 20
    assert vm.dirty_background_ratio == 10
    assert vm.dirty_expire_centisecs == 3000
    assert vm.xfs_syncd_centisecs == 6000

    # Legacy agent omitting all 11 new fields remains accepted.
    legacy_vm = {
        "dirty_bytes": 2 * 2**30,
        "writeback_bytes": 0,
        "dirty_limit_bytes": 32 * 2**30,
        "dirty_limit_pct": 6.25,
    }
    assert post(client, DROPLET_TOKEN, {**sample(), "diagnostics": {"vm": legacy_vm}}) == 204
    legacy_host = host_map(client)["admin-droplet"]
    assert legacy_host.latest is not None
    assert legacy_host.latest.diagnostics is not None
    assert legacy_host.latest.diagnostics.vm is not None
    assert legacy_host.latest.diagnostics.vm.dirty_limit_pct == 6.25
    assert legacy_host.latest.diagnostics.vm.write_cache_util_pct is None
    assert legacy_host.latest.diagnostics.vm.dirty_mode is None

    # Invalid values and extra unknown keys fail closed (422).
    assert (
        post(client, TOKEN, {**sample(), "diagnostics": {"vm": {"dirty_mode": "percent"}}}) == 422
    )
    assert (
        post(client, TOKEN, {**sample(), "diagnostics": {"vm": {"write_cache_util_pct": 100.1}}})
        == 422
    )
    assert post(client, TOKEN, {**sample(), "diagnostics": {"vm": {"dirty_ratio": 101}}}) == 422
    assert (
        post(
            client,
            TOKEN,
            {**sample(), "diagnostics": {"vm": {"dirty_expire_centisecs": 3_600_001}}},
        )
        == 422
    )
    assert post(client, TOKEN, {**sample(), "diagnostics": {"vm": {"unknown_key": 1}}}) == 422


# --- /api/v2/stream: base64 Protobuf StreamFrame events (#232) -------------------------------

STREAM_HOST = "dell-fsx3mn2"
_DIAGNOSTIC_GROUPS = (
    ("cpu", ""),
    ("psi", "psi_"),
    ("power", ""),
    ("jobs", "jobs_"),
    ("disk", "disk_"),
)
_COLD_JSON_BLOCKS = ("btrfs_layers", "disk_janitor", "deploy_mode")
_STREAM_DIAGNOSTICS: dict[str, object] = {
    "cpu_on_pct": 42.57,
    "cpu_user_pct": 35.0,
    "cpu_system_pct": 5.0,
    "cpu_iowait_pct": 2.5,
    "cpu_steal_pct": 0.0,
    "cpu_idle_pct": 57.43,
    "cpu_throttled_pct": 0.01,
    "cgroup_throttled_periods_pct": 0.0,
    "cgroup_throttled_units": 3,
    "procs_running": 8,
    "procs_blocked": 1,
    "cpu_ci_jobs_pct": 34.0,
    "cpu_attestation_pct": 1.0,
    "cpu_system_other_pct": 7.5,
    "cpu_max_core_pct": 95.0,
    "cpu_busy_cores": 28,
    "cpu_temp_max_c": 74.1,
    "cpu_power_w": 190.3,
    "cpu_power_cap_w": 190.0,
    "chassis_power_w": 310.0,
    "cpu_freq_avg_mhz": 2400.5,
    "jobs_ci_running": 6,
    "jobs_attestation_running": 1,
    "jobs_total_running": 7,
    "psi_cpu_some_pct": 1.2,
    "psi_cpu_full_pct": 0.1,
    "psi_io_some_pct": 3.4,
    "psi_io_full_pct": 2.1,
    "psi_memory_some_pct": 0.0,
    "psi_memory_full_pct": 0.0,
    "disk_flush_iops": 12.0,
    "disk_flush_await_ms": 1.5,
    "disk_discard_iops": 0.0,
    "disk_discard_await_ms": 0.0,
    "disk_max_queue_depth": 4.125,
    "vm": {
        "dirty_bytes": 123_456_789_012,
        "writeback_bytes": 10_000_000,
        "dirty_limit_bytes": 12_000_000_000,
        "dirty_limit_pct": 1.25,
        "dirty_mode": "bytes",
        "dirty_ratio": 10,
        "pswpout_ps": 1.5,
        "pgscan_direct_ps": 12.5,
    },
    "io_stalls": {
        "source": "stack",
        "samples": 10,
        "d_threads_avg": 1.2,
        "d_threads_max": 3,
        "categories": {"fsync": 0.5, "syncfs": 0.1, "btrfs_tx_commit": 0.4, "other": 0.2},
        "top_offenders": [
            {
                "comm": "btrfs-transacti",
                "category": "btrfs_tx_commit",
                "d_threads_avg": 0.4,
                "o_sync_fds": 2,
                "write_bps": 1234.5,
            },
            {"comm": "rustc", "category": "fsync", "d_threads_avg": 0.3},
        ],
    },
    "stack_stalls": {
        "source": "ebpf",
        "categories": {"fsync": 10, "direct_io": 2, "writeback": 5, "journal": 1, "other": 3},
        "cgroups": [
            {
                "id": "18446744073709551615",
                "name": "dyn-fastled-1.scope",
                "categories": {"fsync": 4, "writeback": 1},
            }
        ],
    },
    "devices": {
        "nvme0n1": {
            "busy_pct": 15.25,
            "queue_depth": 2.125,
            "await_ms": 1.2,
            "read_bps": 123_456_789.1,
            "write_bps": 20e6,
            "read_iops": 500.0,
            "write_iops": 800.0,
            "in_flight": 2,
            "is_virtual": False,
        },
        "sda": {"busy_pct": 1.0, "queue_depth": 0.0, "read_bps": 0.0, "write_bps": 4096.0},
    },
    "net_resources": [
        {
            "resource": "crates.io/pkg-1",
            "rx_bps": 1_234_567.8,
            "cached_bps": 5e5,
            "requests": 10,
            "source": "url-cache",
        },
        {"resource": "ghcr.io", "rx_bps": 12.5},
    ],
}


def _stream_sample(clock: Clock, *, cpu_cap_w: float = 190.0, **core: float) -> dict[str, object]:
    """A sample as a busy Dell posts it: diagnostics plus cold blocks."""
    return {
        **sample(**core),
        "gh_runner_slots": 8,
        "gh_runner_slots_updated_at": clock.now - 1,
        "gh_jobs_running": 6,
        "gh_jobs_updated_at": clock.now - 1,
        "diagnostics": _STREAM_DIAGNOSTICS,
        "power": {
            "observed_at": 999_990.0,
            "profile": "balanced",
            "cpu_power_w": 181.5,
            "cpu_cap_w": cpu_cap_w,
            "circuit_name": "rack-a.1",
            "socket_watts": [90.5, 91.0],
            "governor": "schedutil",
            "boost_enabled": True,
            "cap_utilization_pct": 95.5,
        },
        "gh_lanes": [
            {"name": "ci", "max": 6, "busy": 5, "seed_mode": "warm", "seed_compile_s": 42},
            {"name": "attest", "max": 2, "busy": 1},
        ],
        "btrfs_layers": {
            "observed_at": 999_990.0,
            "filesystem": {
                "path": "/var/lib/forge-build",
                "total_bytes": 1_000_000_000_000,
                "used_bytes": 350_000_000_000,
                "free_bytes": 650_000_000_000,
            },
            "layers": {
                "delta_uppers": {
                    "source": "btrfs",
                    "total_bytes": 12_000_000_000,
                    "exclusive_bytes": 9_000_000_000,
                    "shared_bytes": 3_000_000_000,
                }
            },
            "summary": {
                "total_bytes": 12_000_000_000,
                "exclusive_bytes": 9_000_000_000,
                "shared_bytes": 3_000_000_000,
                "free_bytes": 650_000_000_000,
                "cache_budget_bytes": 800_000_000_000,
                "over_budget": False,
            },
        },
        "disk_janitor": {
            "observed_at": 999_990.0,
            "overall_state": "warn",
            "dry_run": False,
            "mounts": [
                {
                    "path": "/",
                    "tier": "ssd",
                    "fs_type": "btrfs",
                    "present": True,
                    "state": "warn",
                    "used_pct": 76.5,
                }
            ],
            "gates_squota": {
                "path": "/var/lib/soldr-dist/state/gates",
                "present": True,
                "state": "ok",
                "source": "squota",
                "used_gib": 30.0,
                "limit_gib": 96.0,
                "used_pct": 31.3,
                "budget_pct": 60.0,
            },
            "last_reclaim_bytes": {"docker_builder": 2_048},
            "total_reclaimed_bytes": 2_048,
            "actions_count": 2,
            "skipped_locked": 1,
            "warnings": ["mount / (ssd) at 76.5% [warn]"],
            "errors": [],
        },
        "deploy_mode": {
            "phase": "draining",
            "updated_at": 999_990.0,
            "deploy_id": "dm-20261202-01",
            "ref": "abcdef1234567",
            "redeploy_mode": "auto",
            "cold_reset_components": [],
            "needs_reboot": False,
            "held_external_drain": False,
            "clear_probes": 1,
            "switch_attempts": 0,
            "rollback_attempts": 0,
            "reason": "waiting for 1 active job",
            "started_at": 999_900.0,
        },
    }


def _stream_dash(clock: Clock) -> tuple[TestClient, Dashboard]:
    settings = Settings(legacy_ingest=True, token_hashes={STREAM_HOST: _hash(TOKEN)})
    app, dash = create_app(settings, clock=clock)
    return TestClient(app), dash


def _read_chunks(dash: Dashboard, path: str, last_id: str | None, count: int) -> list[str]:
    """The first ``count`` chunks after ``retry:`` of a stream resumed from ``last_id``."""

    async def read() -> list[str]:
        headers = [] if last_id is None else [(b"last-event-id", last_id.encode())]
        request = Request({"type": "http", "headers": headers})
        response: StreamingResponse = await (
            dash.stream_v2(request) if path == "/api/v2/stream" else dash.stream(request)
        )
        if path == "/api/v2/stream":
            assert response.headers[STREAM_VERSION_HEADER] == dash.store.cursor()
            assert response.headers["cache-control"] == "private, no-store"
        iterator = cast("AsyncGenerator[str, None]", response.body_iterator)
        async with aclosing(iterator):
            assert (await anext(iterator)).startswith("retry:")
            return [await anext(iterator) for _ in range(count)]

    return asyncio.run(read())


def _frames(chunk: str) -> list[tuple[str | None, pb.StreamFrame]]:
    """The ``(id, StreamFrame)`` of every server-sent event in a v2 chunk."""
    out: list[tuple[str | None, pb.StreamFrame]] = []
    for event in chunk.removesuffix("\n\n").split("\n\n"):
        fields = dict(line.split(": ", 1) for line in event.splitlines())
        assert fields["event"] == "frame"
        frame = pb.StreamFrame.FromString(base64.b64decode(fields["data"], validate=True))
        out.append((fields.get("id"), frame))
    return out


def _legacy_event(chunk: str) -> dict[str, object]:
    return cast("dict[str, object]", json.loads(chunk.splitlines()[2].removeprefix("data: ")))


def _obj(value: object) -> dict[str, object]:
    assert isinstance(value, dict)
    return cast("dict[str, object]", value)


def _items(value: object) -> list[object]:
    assert isinstance(value, list)
    return cast("list[object]", value)


def _as_dict(message: Message) -> dict[str, object]:
    return cast(
        "dict[str, object]",
        MessageToDict(
            message,
            preserving_proto_field_name=True,
            always_print_fields_with_no_presence=True,
        ),
    )


def _assert_same(decoded: object, legacy: object, path: str = "") -> None:
    """A decoded Protobuf value against the legacy JSON value it has to equal.

    Integers, timestamps and strings are exact; a float field is within float32 precision.
    """
    if isinstance(legacy, dict):
        ours, theirs = _obj(decoded), _obj(cast("object", legacy))
        assert sorted(ours) == sorted(theirs), path
        for key, value in theirs.items():
            _assert_same(ours[key], value, f"{path}.{key}")
    elif isinstance(legacy, list):
        ours_list, theirs_list = _items(decoded), _items(cast("object", legacy))
        assert len(ours_list) == len(theirs_list), path
        for index, value in enumerate(theirs_list):
            _assert_same(ours_list[index], value, f"{path}[{index}]")
    elif isinstance(legacy, bool):
        assert decoded is legacy, path
    elif isinstance(legacy, int):
        # Protobuf JSON writes a 64-bit integer as a decimal string.
        assert isinstance(decoded, (int, str)), path
        assert int(decoded) == legacy, path
    elif isinstance(legacy, float):
        assert isinstance(decoded, (int, float)), path
        assert decoded == pytest.approx(legacy, rel=1e-6, abs=1e-9), path
    else:
        assert isinstance(legacy, str)
        assert isinstance(decoded, str), path
        # An enum is PREFIX_<LITERAL>.
        enum_name = "_" + legacy.upper().replace("-", "_")
        assert decoded == legacy or decoded.endswith(enum_name), path


def _legacy_shape(point: pb.SamplePoint) -> dict[str, object]:
    """A decoded SamplePoint laid out as the hot fields of the legacy sample JSON."""
    out = _as_dict(point)
    diagnostics = _obj(out["diagnostics"])
    flat: dict[str, object] = {}
    for group, prefix in _DIAGNOSTIC_GROUPS:
        for name, value in _obj(diagnostics.pop(group)).items():
            flat[prefix + name] = value
    devices = [_obj(disk) for disk in _items(diagnostics.pop("disks"))]
    flat["devices"] = {str(disk.pop("device")): disk for disk in devices}
    flat["net_resources"] = _obj(diagnostics.pop("net_resources"))["resources"]
    for cgroup in _items(_obj(diagnostics["stack_stalls"])["cgroups"]):
        _obj(cgroup)["id"] = _obj(cgroup).pop("cgroup_id")
    out["diagnostics"] = {**diagnostics, **flat}
    return out


@pytest.mark.parametrize("path", ["/api/stream", "/api/v2/stream"])
def test_v2_stream_requires_the_admin_login_of_the_legacy_stream(
    monkeypatch: pytest.MonkeyPatch, path: str
) -> None:
    def signed_out(_browser: BrowserLogin, _request: Request) -> bool:
        return False

    monkeypatch.setattr(BrowserLogin, "signed_in", signed_out)
    monkeypatch.setenv("FORGE_ENABLE_LEGACY_INGEST", "1")
    monkeypatch.setenv("FORGE_ADMIN_KEY", "fixture-key")
    app, _ = create_app()
    with TestClient(app) as client:
        for headers in (
            {},
            {"Authorization": "Bearer wrong"},
            {"Authorization": "Basic fixture-key"},
        ):
            denied = client.get(path, params={"key": "fixture-key"}, headers=headers)
            assert denied.status_code == 401
            assert denied.headers["cache-control"] == "private, no-store"

        accepted = {"Authorization": "Bearer fixture-key"}
        with client.stream("GET", path, headers=accepted) as response:
            assert response.status_code == 200
            assert response.headers["content-type"].startswith("text/event-stream")
            assert response.headers["cache-control"] == "private, no-store"
            assert next(response.iter_lines()) == "retry: 3000"


def test_v2_stream_frames_decode_to_the_values_of_the_legacy_stream(clock: Clock) -> None:
    client, dash = _stream_dash(clock)
    with client:
        start = dash.store.cursor()
        assert post(client, TOKEN, _stream_sample(clock, cpu_pct=37.25)) == 204
        sample_id = dash.store.cursor()
        dash.store.publish("gitops", '{"type":"gitops"}')

        legacy = _legacy_event(_read_chunks(dash, "/api/stream", start, 2)[1])
        posted = _obj(legacy["sample"])
        # The resumed stream opens with the host's cold state, then replays what was missed.
        cold_chunk, sample_chunk, gitops_chunk = _read_chunks(dash, "/api/v2/stream", start, 3)

        ((event_id, frame),) = _frames(sample_chunk)
        assert event_id == sample_id
        assert frame.seq == legacy["seq"]
        assert frame.WhichOneof("payload") == "sample"
        assert frame.sample.host_id == legacy["host"] == STREAM_HOST
        point = frame.sample.sample
        assert point.ts_ms == round(clock.now * 1000)
        assert point.cpu_pct == 37.25
        assert point.mem_used_bytes == 70 * 2**30
        decoded = _legacy_shape(point)
        assert int(cast("str", decoded.pop("ts_ms"))) == round(cast("float", posted["ts"]) * 1000)
        cold_names = {"power", "gh_lanes", *_COLD_JSON_BLOCKS}
        hot = {k: v for k, v in posted.items() if k != "ts" and k not in cold_names}
        _assert_same(decoded, hot)

        ((cold_id, cold_frame),) = _frames(cold_chunk)
        assert cold_id is None
        cold = cold_frame.cold_state
        assert cold.host_id == STREAM_HOST
        _assert_same(_as_dict(cold.power), posted["power"])
        lanes = [_obj(lane) for lane in _items(_as_dict(cold.gh_lanes)["lanes"])]
        for lane in lanes:
            lane["max"] = lane.pop("max_slots")
        _assert_same(lanes, posted["gh_lanes"])
        assert sorted(cold.json_blocks) == sorted(_COLD_JSON_BLOCKS)
        for name in _COLD_JSON_BLOCKS:
            assert json.loads(cold.json_blocks[name]) == posted[name]

        ((gitops_id, gitops),) = _frames(gitops_chunk)
        assert gitops_id == dash.store.cursor()
        assert gitops.WhichOneof("payload") == "git_ops"
        assert gitops.seq == gitops.git_ops.revision == dash.store.sequence
    assert dash.store.subscriber_count == 0


def test_v2_stream_sends_a_cold_block_once_and_again_when_it_changes(clock: Clock) -> None:
    client, dash = _stream_dash(clock)
    with client:
        start = dash.store.cursor()
        for cpu_cap_w in (190.0, 190.0, 150.0):
            clock.now += 5
            assert post(client, TOKEN, _stream_sample(clock, cpu_cap_w=cpu_cap_w)) == 204

        # A new connection gets the whole cold state and the latest sample, once.
        cold_chunk, latest_chunk = _read_chunks(dash, "/api/v2/stream", None, 2)
        ((cold_id, cold_frame),) = _frames(cold_chunk)
        assert cold_id == dash.store.cursor()
        assert cold_frame.cold_state.power.cpu_cap_w == 150.0
        assert len(cold_frame.cold_state.gh_lanes.lanes) == 2
        assert sorted(cold_frame.cold_state.json_blocks) == sorted(_COLD_JSON_BLOCKS)
        ((_, latest),) = _frames(latest_chunk)
        assert latest.sample.sample.ts_ms == round(clock.now * 1000)

        chunks = _read_chunks(dash, "/api/v2/stream", start, 4)
        first, second, third = (_frames(chunk) for chunk in chunks[1:])
        # The connection holds the newest power block, so the replayed older one is a change.
        assert [frame.WhichOneof("payload") for _, frame in first] == ["sample", "cold_state"]
        assert first[1][1].cold_state.power.cpu_cap_w == 190.0
        # Unchanged on the next tick: only the hot sample travels.
        assert [frame.WhichOneof("payload") for _, frame in second] == ["sample"]
        # Changed: the one block that differs follows its sample, under the same cursor.
        assert [frame.WhichOneof("payload") for _, frame in third] == ["sample", "cold_state"]
        changed = third[1][1].cold_state
        assert third[0][0] == third[1][0] == dash.store.cursor()
        assert changed.host_id == STREAM_HOST
        assert changed.power.cpu_cap_w == 150.0
        assert not changed.HasField("gh_lanes")
        assert not changed.json_blocks


def test_v2_stream_steady_state_tick_is_a_fifth_of_the_legacy_event(clock: Clock) -> None:
    client, dash = _stream_dash(clock)
    with client:
        start = dash.store.cursor()
        for _ in range(2):
            clock.now += 5
            assert post(client, TOKEN, _stream_sample(clock)) == 204

        legacy_tick = _read_chunks(dash, "/api/stream", start, 3)[2]
        v2_tick = _read_chunks(dash, "/api/v2/stream", start, 3)[2]
        assert [frame.WhichOneof("payload") for _, frame in _frames(v2_tick)] == ["sample"]
        assert legacy_tick.startswith(f"id: {dash.store.cursor()}\nevent: sample\n")
        # At least 80% smaller, counting the whole server-sent event of the same sample.
        assert len(v2_tick.encode()) <= 0.2 * len(legacy_tick.encode()), (
            len(v2_tick.encode()),
            len(legacy_tick.encode()),
        )


def test_v2_stream_announces_the_build_and_the_git_ops_revision(tmp_path: Path) -> None:
    (tmp_path / "index.html").write_bytes(b"<!doctype html>")
    (tmp_path / "assets").mkdir()
    settings = Settings(legacy_ingest=True, token_hashes={}, static_dir=tmp_path)
    _, dash = create_app(settings=settings)
    dash.store.publish("gitops", '{"type":"gitops"}')
    dash.store.publish("unknown", "{}")

    ping_chunk, build_chunk = _read_chunks(dash, "/api/v2/stream", None, 2)
    ((ping_id, ping),) = _frames(ping_chunk)
    assert ping_id == dash.store.cursor()
    assert (ping.seq, ping.git_ops.revision) == (2, 1)
    ((build_id, build),) = _frames(build_chunk)
    assert build_id is None
    assert build.build_id == dash.build_id


# ---- Protobuf ingest and hash-gated cold telemetry (forge-ci.com#231) ----

_V2_INGEST = "/api/v2/ingest"
_PROTOBUF = "application/x-protobuf"
_FLEET_BLOCK: dict[str, object] = {
    "drain": {"owner": "operator", "reason": "maintenance", "expires_at": 1_000_600},
    "deploy": {"step": "draining", "ref": "309abc"},
}
_DEPLOY_STATUS_BLOCK: dict[str, object] = {
    "observed_at": 999_990,
    "active_jobs": 2,
    "drain": {"present": True, "owner": "operator"},
}


def post_v2(
    client: TestClient,
    token: str | None,
    values: dict[str, object] | bytes,
    *,
    host: str | None = None,
    content_type: str = _PROTOBUF,
) -> int:
    body = values if isinstance(values, bytes) else agent_mod.encode_ingest_envelope(values)
    headers = {"Content-Type": content_type}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if host:
        headers["X-Forge-Host"] = host
    return client.post(_V2_INGEST, content=body, headers=headers).status_code


def _full_sample(clock: Clock, **core: float) -> dict[str, object]:
    return {
        **_stream_sample(clock, **core),
        "fleet": _FLEET_BLOCK,
        "deploy_status": _DEPLOY_STATUS_BLOCK,
    }


def test_v2_ingest_enforces_the_token_and_host_claim_of_the_legacy_ingest(
    client: TestClient, clock: Clock
) -> None:
    values: dict[str, object] = dict(sample())
    assert post_v2(client, None, values) == 401
    assert post_v2(client, "wrong", values) == 401
    # A token copied onto the wrong machine must never post as its owner.
    assert post_v2(client, DROPLET_TOKEN, values, host="dell-jw22zc3") == 403
    assert post_v2(client, TOKEN, values, host="admin-droplet") == 403
    assert host_map(client)["dell-jw22zc3"].latest is None

    assert post_v2(client, TOKEN, values, host="dell-jw22zc3") == 204
    # One rate limit for both endpoints: the host posted this sample already.
    clock.now += 0.5
    assert post_v2(client, TOKEN, values) == 429
    assert post(client, TOKEN, sample()) == 429
    clock.now += 1
    assert post_v2(client, TOKEN, values) == 204
    clock.now += 0.5
    assert post_v2(client, DROPLET_TOKEN, values, host="admin-droplet") == 204
    hosts = host_map(client)
    assert hosts["dell-jw22zc3"].last_seen == clock.now - 0.5
    assert hosts["admin-droplet"].last_seen == clock.now


def test_v2_ingest_rejects_what_the_legacy_ingest_rejects(client: TestClient) -> None:
    values: dict[str, object] = dict(sample())
    # Only a Protobuf body is read as an envelope.
    assert post_v2(client, TOKEN, values, content_type="application/json") == 415
    assert post_v2(client, TOKEN, json.dumps(values).encode(), content_type="text/plain") == 415
    assert post_v2(client, TOKEN, values, content_type=f"{_PROTOBUF}; charset=binary") == 204

    assert post_v2(client, TOKEN, b"\xff\xff\xff") == 422
    assert post_v2(client, TOKEN, b"") == 422  # An empty envelope has no cpu_count.
    assert post_v2(client, TOKEN, dict(sample(cpu_pct=101.0))) == 422
    too_much: dict[str, object] = dict(sample(mem_used_bytes=2**40, mem_total_bytes=2**30))
    assert post_v2(client, TOKEN, too_much) == 422
    assert post_v2(client, TOKEN, {**values, "disk_janitor": {"overall_state": "nope"}}) == 422
    not_json = pb.IngestEnvelope.FromString(agent_mod.encode_ingest_envelope(values))
    not_json.fleet.json = b"{"
    assert post_v2(client, TOKEN, not_json.SerializeToString()) == 422
    not_finite = pb.IngestEnvelope.FromString(agent_mod.encode_ingest_envelope(values))
    not_finite.sample.load1 = float("nan")
    assert post_v2(client, TOKEN, not_finite.SerializeToString()) == 422

    oversized = pb.IngestEnvelope.FromString(agent_mod.encode_ingest_envelope(values))
    oversized.disk_janitor.json = b" " * MAX_INGEST_BYTES
    assert post_v2(client, TOKEN, oversized.SerializeToString()) == 413


def test_v2_ingest_is_retired_together_with_the_legacy_ingest(clock: Clock) -> None:
    settings = Settings(token_hashes={"dell-jw22zc3": _hash(TOKEN)})
    app, _ = create_app(settings, clock=clock)
    with TestClient(app) as retired:
        assert post(retired, TOKEN, sample()) == 410
        # The agent reads 404 as "no Protobuf endpoint" and falls back to JSON.
        assert post_v2(retired, TOKEN, dict(sample())) == 404


def test_v2_ingest_updates_the_store_like_the_legacy_ingest(clock: Clock) -> None:
    legacy_client, legacy = _stream_dash(clock)
    v2_client, v2 = _stream_dash(clock)
    with legacy_client, v2_client:
        starts = legacy.store.cursor(), v2.store.cursor()
        for cpu_pct in (37.25, 61.5):
            clock.now += 5
            values = _full_sample(clock, cpu_pct=cpu_pct)
            assert post(legacy_client, TOKEN, values) == 204
            assert post_v2(v2_client, TOKEN, values, host=STREAM_HOST) == 204

        ours, theirs = v2.store.latest(STREAM_HOST), legacy.store.latest(STREAM_HOST)
        assert ours is not None
        assert theirs is not None
        assert ours.ts == theirs.ts == clock.now
        _assert_same(
            ours.model_dump(mode="json", exclude_none=True),
            theirs.model_dump(mode="json", exclude_none=True),
        )
        # A cold block travels as its JSON, so it is exact; power is float32.
        assert ours.fleet == theirs.fleet
        assert ours.fleet is not None
        assert ours.deploy_status == theirs.deploy_status
        assert ours.deploy_status is not None
        store, expected = v2.store, legacy.store
        assert store.latest_btrfs_layers(STREAM_HOST) == expected.latest_btrfs_layers(STREAM_HOST)
        assert store.latest_disk_janitor(STREAM_HOST) == expected.latest_disk_janitor(STREAM_HOST)
        assert store.latest_deploy_mode(STREAM_HOST) == expected.latest_deploy_mode(STREAM_HOST)
        power, expected_power = store.latest_power(STREAM_HOST), expected.latest_power(STREAM_HOST)
        assert power is not None
        assert expected_power is not None
        _assert_same(
            power.model_dump(mode="json", exclude_none=True),
            expected_power.model_dump(mode="json", exclude_none=True),
        )

        # Both stores publish the same events, and keep the same history.
        for index in (1, 2):
            event = _legacy_event(_read_chunks(v2, "/api/stream", starts[1], 3)[index])
            reference = _legacy_event(_read_chunks(legacy, "/api/stream", starts[0], 3)[index])
            _assert_same(event, reference)
        _assert_same(
            v2.store.history(STREAM_HOST, 0.0).model_dump(mode="json", exclude_none=True),
            legacy.store.history(STREAM_HOST, 0.0).model_dump(mode="json", exclude_none=True),
        )


def test_hot_only_samples_keep_the_cold_state_and_publish_only_the_hot_sample(
    clock: Clock,
) -> None:
    client, dash = _stream_dash(clock)
    gate = agent_mod.ColdTelemetryGate()
    gated = ("power", "fleet", "deploy_status", *_COLD_JSON_BLOCKS)
    with client:
        start = dash.store.cursor()
        sent: list[dict[str, object]] = []
        for tick in range(3):
            clock.now += 5
            payload = gate.apply(_full_sample(clock), clock.now)
            # Odd ticks go to the legacy endpoint: the gate works with either format.
            status = post(client, TOKEN, payload) if tick % 2 else post_v2(client, TOKEN, payload)
            assert status == 204
            gate.settle(status, clock.now)
            sent.append(payload)
        assert set(gated) <= set(sent[0])
        assert not set(gated) & set(sent[1])
        assert not set(gated) & set(sent[2])

        # The newest sample holds no cold block; the store still does.
        latest = dash.store.latest(STREAM_HOST)
        assert latest is not None
        assert latest.power is None
        assert latest.disk_janitor is None
        power = dash.store.latest_power(STREAM_HOST)
        assert power is not None
        assert power.cpu_cap_w == 190.0
        assert dash.store.latest_disk_janitor(STREAM_HOST) is not None
        assert dash.store.latest_btrfs_layers(STREAM_HOST) is not None
        assert dash.store.latest_deploy_mode(STREAM_HOST) is not None
        assert dash.store.latest_fleet(STREAM_HOST, clock.now) is not None
        assert dash.store.latest_deploy_status(STREAM_HOST, clock.now) is not None
        status_now = next(s for s in dash.host_statuses(clock.now) if s.host.id == STREAM_HOST)
        assert status_now.power == power
        assert status_now.disk_janitor is not None

        # Legacy stream: the unchanged cold JSON is not broadcast again.
        first, second, third = (
            _obj(_legacy_event(chunk)["sample"])
            for chunk in _read_chunks(dash, "/api/stream", start, 4)[1:]
        )
        assert set(gated) <= set(first)
        for hot in (second, third):
            assert not set(gated) & set(hot)
            assert hot["cpu_pct"] == 42.5
            assert "diagnostics" in hot
            assert "gh_lanes" in hot
        hot_bytes, full_bytes = len(json.dumps(third)), len(json.dumps(first))
        assert hot_bytes < full_bytes

        # Protobuf stream: only the hot SampleDelta, and a new connection gets the cold state.
        chunks = _read_chunks(dash, "/api/v2/stream", start, 4)
        for chunk in chunks[2:]:
            assert [frame.WhichOneof("payload") for _, frame in _frames(chunk)] == ["sample"]
        cold_chunk, _ = _read_chunks(dash, "/api/v2/stream", None, 2)
        ((_, cold_frame),) = _frames(cold_chunk)
        assert cold_frame.cold_state.power.cpu_cap_w == 190.0
        assert set(_COLD_JSON_BLOCKS) <= set(cold_frame.cold_state.json_blocks)
