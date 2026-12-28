from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

import pytest
from fastapi.testclient import TestClient

from forge_dash.admin_keys import digest, new_key
from forge_dash.app import create_app
from forge_dash.config import HOSTS, Settings
from forge_dash.dispatcher_telemetry import (
    DispatcherTelemetry,
    StaticLaneStatus,
    StaticLaneStatusKind,
)
from forge_dash.git_ops import PoolHostHold
from forge_dash.git_ops_pool import PoolSnapshot, SignalPool, SignalPoolHost
from forge_dash.models import Diagnostics, HostStatus, Sample
from forge_dash.utilization import SlotBreakdown, slot_breakdown

if TYPE_CHECKING:
    from collections.abc import Callable

POOL_PATH = Path(__file__).parent / "fixtures" / "signal-pool.json"


@pytest.fixture
def snapshot() -> PoolSnapshot:
    return PoolSnapshot.model_validate_json(POOL_PATH.read_bytes())


def _status(now: float) -> HostStatus:
    latest = Sample(
        ts=now,
        cpu_pct=1,
        cpu_count=64,
        load1=1,
        load5=1,
        load15=1,
        mem_total_bytes=128 * 2**30,
        mem_used_bytes=70 * 2**30,
        swap_total_bytes=0,
        swap_used_bytes=0,
        net_rx_bps=0,
        net_tx_bps=0,
        disk_read_bps=0,
        disk_write_bps=0,
        uptime_s=1,
        gh_runner_slots=24,
        gh_runner_slots_updated_at=now,
        diagnostics=Diagnostics(psi_memory_some_pct=0.2, psi_io_some_pct=1.9),
    )
    return HostStatus(host=HOSTS[0], online=True, last_seen=now, latest=latest)


def test_recorded_pool_uses_shared_cap_and_org_demand(snapshot: PoolSnapshot) -> None:
    now = snapshot.generated_at.timestamp()
    report = slot_breakdown(snapshot, [_status(now)], now)
    fsx, jw22 = report.hosts
    assert (jw22.host, jw22.dynamic_cap, jw22.busy, jw22.free) == ("dell-jw22zc3", 16, 10, 6)
    assert (fsx.dynamic_cap, fsx.busy, fsx.free) == (16, 7, 9)
    assert jw22.static is not None
    assert (jw22.static.lane, jw22.static.cap, jw22.static.busy) == ("twp", 8, None)
    assert jw22.mem_available_bytes == 58 * 2**30
    assert (jw22.memory_psi_pct, jw22.io_psi_pct) == (0.2, 1.9)
    fastled = jw22.lanes[0]
    assert (fastled.lane, fastled.free, fastled.blocked, fastled.blocked_reason) == (
        "fastled",
        6,
        2,
        "Awaiting admission",
    )
    assert [(lane.lane, lane.busy, lane.queued) for lane in report.fleet] == [
        ("fastled", 4, 77),
        ("forge-ci", 11, 27),
        ("obs-rust", 0, 0),
        ("talos-hq", 2, 100),
        ("twp", None, None),
    ]


@pytest.mark.parametrize(
    ("change", "reason", "blocked"),
    [
        ({"hold": PoolHostHold(reason="host-memory-budget", age_s=1)}, "host-memory-budget", 2),
        ({"hold": PoolHostHold(reason="drain", age_s=1), "room": 0}, "drain", 2),
        ({"io_state": "latched"}, "I/O hold (latched)", 2),
        ({"max": 2, "room": 0}, "Cap reached", 0),
        ({"max": 2, "room": 0, "queued": 0}, "Cap reached", 0),
        ({"starting": 1, "idle": 1}, None, 0),
        ({"queued": 0, "io_state": "red"}, None, 0),
    ],
)
def test_slot_reason(
    snapshot: PoolSnapshot, change: dict[str, object], reason: str | None, blocked: int
) -> None:
    dispatcher = snapshot.orgs["FastLED"].dispatcher
    assert dispatcher is not None
    dispatcher.hosts[0] = SignalPoolHost.model_validate(
        {**dispatcher.hosts[0].model_dump(), **change}
    )
    report = slot_breakdown(snapshot, [], snapshot.generated_at.timestamp())
    lane = report.hosts[1].lanes[0]
    assert lane.blocked_reason == reason
    assert lane.blocked == blocked
    assert lane.free == max(0, lane.cap - lane.idle - lane.starting - lane.busy)


@pytest.mark.parametrize("with_metrics", [False, True])
def test_dispatcher_deferral_and_twp_activity(
    snapshot: PoolSnapshot, *, with_metrics: bool
) -> None:
    dispatcher = snapshot.orgs["FastLED"].dispatcher
    assert dispatcher is not None
    dispatcher.hosts[0] = SignalPoolHost.model_validate(
        {
            **dispatcher.hosts[0].model_dump(),
            "deferrals_5m": {"memory-psi": 3},
            "last_deferral_reason": "memory-psi",
            "twp": {"busy": 3, "idle": 4},
        }
    )
    now = snapshot.generated_at.timestamp()
    report = slot_breakdown(snapshot, [_status(now)] if with_metrics else [], now)
    host = report.hosts[1]
    assert host.lanes[0].blocked_reason == "Memory PSI brake"
    assert host.static is not None
    assert (host.static.cap, host.static.busy, host.static.idle) == (
        8 if with_metrics else None,
        3,
        4,
    )
    assert report.fleet[-1].lane == "twp"
    assert report.fleet[-1].busy == 3


def test_unrecognized_optional_telemetry_keeps_lane(snapshot: PoolSnapshot) -> None:
    dispatcher = snapshot.orgs["FastLED"].dispatcher
    assert dispatcher is not None
    dispatcher.hosts[0] = SignalPoolHost.model_validate(
        {
            **dispatcher.hosts[0].model_dump(),
            "last_deferral_reason": "future-reason",
            "twp": {"busy": -1},
        }
    )
    report = slot_breakdown(snapshot, [], snapshot.generated_at.timestamp())
    assert report.hosts[1].lanes[0].blocked_reason == "Awaiting admission"
    assert report.hosts[1].static is None


def test_live_dell_keeps_slots_between_minute_reports(snapshot: PoolSnapshot) -> None:
    now = snapshot.generated_at.timestamp() + 55
    report = slot_breakdown(snapshot, [_status(now)], now)
    assert [host.host for host in report.hosts] == [HOSTS[0].id]
    assert not slot_breakdown(snapshot, [_status(now + 60)], now + 60).hosts


def test_stale_lanes_are_excluded(snapshot: PoolSnapshot) -> None:
    assert slot_breakdown(snapshot, [], snapshot.generated_at.timestamp() + 31) == SlotBreakdown(
        hosts=[], fleet=[]
    )


def test_admin_api_uses_shared_cache(
    snapshot: PoolSnapshot, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0

    async def fetch(_pool: SignalPool) -> PoolSnapshot:
        nonlocal calls
        calls += 1
        return snapshot

    monkeypatch.setattr(SignalPool, "_fetch", fetch)
    clock: Callable[[], float] = snapshot.generated_at.timestamp
    key = new_key()
    settings = Settings(legacy_ingest=True, admin_token_hashes={"operator": digest(key)})
    app, _ = create_app(settings, clock=clock)
    with TestClient(app) as client:
        path = "/api/utilization/slots"
        headers = {"Authorization": f"Bearer {key}"}
        assert client.get(path).status_code == 401
        response = client.get(path, headers=headers)
        assert response.status_code == 200
        assert len(SlotBreakdown.model_validate_json(response.content).hosts) == 2
        assert client.get(path, headers=headers).status_code == 200
    assert calls == 1


def test_slot_breakdown_exposes_generic_static_lanes_and_metadata(snapshot: PoolSnapshot) -> None:
    now = snapshot.generated_at.timestamp()
    install_url = "https://github.com/apps/forge-quick-runners/installations/new"
    telemetry = DispatcherTelemetry(
        observed_at=now - 5.0,
        static_lanes=[
            StaticLaneStatus(
                lane="acme-static",
                org="AcmeCorp",
                count=4,
                online=0,
                busy=0,
                idle=0,
                status=StaticLaneStatusKind.UNPROVISIONED,
                blocker="missing_github_app",
                reason="AcmeCorp has not installed forge-quick-runners",
                preferred_path="dynamic_jit",
                install_url=install_url,
            ),
            StaticLaneStatus(
                lane="twp",
                org="TechWatchProject",
                count=8,
                online=6,
                busy=2,
                idle=4,
                status=StaticLaneStatusKind.READY_FOR_DYNAMIC_JIT,
                blocker="missing_github_app",
                reason="App installed; ready to graduate",
                preferred_path="dynamic_jit",
                install_url=install_url,
                discovered_installation_id=193439247,
            ),
        ],
    )
    status = _status(now).model_copy(update={"dispatcher_telemetry": telemetry})
    report = slot_breakdown(snapshot, [status], now)
    jw22 = next(host for host in report.hosts if host.host == "dell-jw22zc3")
    assert [lane.lane for lane in jw22.static_lanes] == ["acme-static", "twp"]
    assert jw22.static is not None
    assert jw22.static.lane == "acme-static"
    assert jw22.static.status is StaticLaneStatusKind.UNPROVISIONED
    assert jw22.static.blocker == "missing_github_app"
    assert jw22.static.install_url == install_url

    twp_slot = jw22.static_lanes[1]
    assert (twp_slot.cap, twp_slot.busy, twp_slot.idle, twp_slot.online) == (8, 2, 4, 6)
    assert twp_slot.status is StaticLaneStatusKind.READY_FOR_DYNAMIC_JIT
    assert twp_slot.discovered_installation_id == 193439247

    fleet_static = {lane.lane: lane for lane in report.fleet if lane.static}
    assert set(fleet_static) == {"acme-static", "twp"}
    assert fleet_static["acme-static"].static_status is StaticLaneStatusKind.UNPROVISIONED
    assert fleet_static["acme-static"].busy == 0
    assert fleet_static["twp"].static_status is StaticLaneStatusKind.READY_FOR_DYNAMIC_JIT
    assert fleet_static["twp"].busy == 2
    assert fleet_static["twp"].reason == "App installed; ready to graduate"
