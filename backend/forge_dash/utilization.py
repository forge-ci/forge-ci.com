"""Join fresh dispatcher lanes with the dashboard's host metrics."""

from __future__ import annotations

from collections import defaultdict
from typing import TYPE_CHECKING

from pydantic import BaseModel, Field

from forge_dash.dispatcher_telemetry import (
    StaticLaneStatus,
    StaticLaneStatusKind,
)
from forge_dash.fleet_policy import DeployModePhase
from forge_dash.git_ops_pool import POOL_TIMING, DeferralReason, lane_visible

if TYPE_CHECKING:
    from forge_dash.git_ops_pool import (
        PoolDemand,
        PoolSnapshot,
        SignalPoolHost,
        StaticRunnerActivity,
    )
    from forge_dash.models import HostStatus, Sample

STATIC_TELEMETRY_FRESH_S = 300
_STATIC_STATUS_RANK: dict[StaticLaneStatusKind, int] = {
    StaticLaneStatusKind.STANDING: 0,
    StaticLaneStatusKind.UNPROVISIONED: 1,
    StaticLaneStatusKind.EXEMPTION_STALE: 2,
    StaticLaneStatusKind.READY_FOR_DYNAMIC_JIT: 3,
}


class LaneSlots(BaseModel):
    lane: str
    cap: int
    busy: int
    starting: int
    idle: int
    free: int
    queued: int
    room: int
    # Blocked slots are a subset of free slots. The reason can also explain a full lane.
    blocked: int
    blocked_reason: str | None


class StaticSlots(BaseModel):
    lane: str
    cap: int | None
    busy: int | None
    idle: int | None = None
    org: str | None = None
    online: int | None = None
    status: StaticLaneStatusKind | None = None
    blocker: str | None = None
    reason: str | None = None
    preferred_path: str | None = None
    install_url: str | None = None
    discovered_installation_id: int | None = None


class HostSlots(BaseModel):
    host: str
    dynamic_cap: int | None
    busy: int
    starting: int
    idle: int
    free: int | None
    lanes: list[LaneSlots]
    static: StaticSlots | None
    static_lanes: list[StaticSlots] = Field(default_factory=list)
    mem_available_bytes: int | None
    memory_psi_pct: float | None
    io_psi_pct: float | None


class FleetLane(BaseModel):
    lane: str
    busy: int | None
    queued: int | None
    static: bool | None = None
    static_status: StaticLaneStatusKind | None = None
    blocker: str | None = None
    reason: str | None = None
    install_url: str | None = None


class SlotBreakdown(BaseModel):
    hosts: list[HostSlots]
    fleet: list[FleetLane]


def _available(cap: int, busy: int, starting: int, idle: int) -> int:
    return max(0, cap - busy - starting - idle)


def _hold_reason(lane: SignalPoolHost, status: HostStatus | None, now: float) -> str | None:
    if lane.hold is not None:
        return lane.hold.reason
    telemetry = status.dispatcher_telemetry if status is not None else None
    if telemetry is not None and 0 <= now - telemetry.observed_at <= POOL_TIMING.host_fresh_s:
        return telemetry.lane_hold_reasons.get(lane.lane) or telemetry.host_hold_reason
    return None


DEFERRAL_LABELS = {
    DeferralReason.MEM_UNREADABLE: "Available memory unreadable",
    DeferralReason.PSI_UNREADABLE: "Memory PSI unreadable",
    DeferralReason.MEMORY_PSI: "Memory PSI brake",
    DeferralReason.HOST_MEMORY_BUDGET: "Host memory budget",
    DeferralReason.LIVE_MEMORY_HEADROOM: "Insufficient available memory",
    DeferralReason.IO_HOLD: "I/O hold",
    DeferralReason.DRAIN: "Draining",
    DeferralReason.CAP: "Cap reached",
    DeferralReason.HOLD: "Admission hold",
}


def _reason(
    lane: SignalPoolHost,
    free: int,
    host_free: int | None,
    status: HostStatus | None,
    now: float,
) -> str:
    if reason := _hold_reason(lane, status, now):
        return reason
    deploy = status.deploy_mode if status is not None else None
    if (
        deploy is not None
        and deploy.phase is DeployModePhase.DRAINING
        and 0 <= now - deploy.updated_at <= POOL_TIMING.host_fresh_s
    ):
        return "Draining"
    if lane.io_state in {"red", "latched", "recovering"}:
        return f"I/O hold ({lane.io_state})"
    if free == 0 or host_free == 0:
        return "Cap reached"
    if lane.last_deferral_reason is not None:
        return DEFERRAL_LABELS[lane.last_deferral_reason]
    return "Awaiting admission" if lane.room > 0 else "No admission room"


def _lane_slots(
    lane: SignalPoolHost,
    host_free: int | None,
    status: HostStatus | None,
    now: float,
    demand: PoolDemand | None,
) -> LaneSlots:
    free = _available(lane.max, lane.busy, lane.starting, lane.idle)
    # Signal leaves demand unplaced when a lane has no room. Explain the
    # restriction without counting those jobs as queued on this host.
    has_unplaced = demand is not None and demand.unplaced > 0
    waiting = lane.starting == 0 and (lane.queued > 0 or (has_unplaced and lane.room == 0))
    reason = _reason(lane, free, host_free, status, now) if waiting else None
    return LaneSlots(
        lane=lane.lane,
        cap=lane.max,
        busy=lane.busy,
        starting=lane.starting,
        idle=lane.idle,
        free=free,
        queued=lane.queued,
        room=lane.room,
        blocked=min(free, lane.queued, lane.room or free) if reason is not None else 0,
        blocked_reason=reason,
    )


def _static_capacity(
    sample: Sample | None, dynamic_cap: int | None, now: float
) -> StaticSlots | None:
    if sample is None:
        return None
    observed = sample.gh_runner_slots_updated_at
    total = sample.gh_runner_slots
    if observed is None or total is None or not 0 <= now - observed <= POOL_TIMING.host_fresh_s:
        return None
    for lane in sample.gh_lanes or []:
        if lane.name == "twp":
            return StaticSlots(
                lane=lane.name,
                cap=lane.max,
                busy=lane.busy,
                status=StaticLaneStatusKind.STANDING,
            )
    # Older agents report combined capacity but don't include a twp lane.
    if dynamic_cap is not None and total >= dynamic_cap:
        cap = total - dynamic_cap
        return StaticSlots(
            lane="twp",
            cap=cap,
            busy=0 if cap == 0 else None,
            status=StaticLaneStatusKind.STANDING,
        )
    return None


def _static_slots(
    sample: Sample | None,
    dynamic_cap: int | None,
    now: float,
    activity: StaticRunnerActivity | None,
) -> StaticSlots | None:
    capacity = _static_capacity(sample, dynamic_cap, now)
    if activity is None:
        return capacity
    return StaticSlots(
        lane="twp",
        cap=None if capacity is None else capacity.cap,
        busy=activity.busy,
        idle=activity.idle,
        status=StaticLaneStatusKind.STANDING,
    )


def _fresh_static_telemetry(status: HostStatus | None, now: float) -> list[StaticLaneStatus] | None:
    if status is None or not status.online or status.dispatcher_telemetry is None:
        return None
    telemetry = status.dispatcher_telemetry
    if not 0 <= now - telemetry.observed_at <= STATIC_TELEMETRY_FRESH_S:
        return None
    if not telemetry.static_lanes:
        return None
    return telemetry.static_lanes


def _sample_lane_lookup(sample: Sample | None, now: float) -> dict[str, tuple[int, int]]:
    if sample is None:
        return {}
    observed = sample.gh_runner_slots_updated_at
    if observed is None or not 0 <= now - observed <= POOL_TIMING.host_fresh_s:
        return {}
    return {lane.name: (lane.max, lane.busy) for lane in sample.gh_lanes or []}


def _static_slots_from_telemetry(
    entries: list[StaticLaneStatus],
    sample: Sample | None,
    now: float,
    activity: StaticRunnerActivity | None,
) -> list[StaticSlots]:
    sample_lanes = _sample_lane_lookup(sample, now)
    result: list[StaticSlots] = []
    for entry in entries:
        sample_cap, sample_busy = sample_lanes.get(entry.lane, (None, None))
        cap = entry.count if entry.count is not None else sample_cap
        busy = entry.busy
        idle = entry.idle
        if entry.lane == "twp" and activity is not None:
            if busy is None:
                busy = activity.busy
            if idle is None:
                idle = activity.idle
        if busy is None:
            busy = sample_busy
        online = entry.online
        if online is None and busy is not None and idle is not None:
            online = busy + idle
        result.append(
            StaticSlots(
                lane=entry.lane,
                cap=cap,
                busy=busy,
                idle=idle,
                org=entry.org,
                online=online,
                status=entry.status,
                blocker=entry.blocker,
                reason=entry.reason or None,
                preferred_path=entry.preferred_path,
                install_url=entry.install_url,
                discovered_installation_id=entry.discovered_installation_id,
            )
        )
    return result


def _host_static_slots(
    status: HostStatus | None,
    sample: Sample | None,
    dynamic_cap: int | None,
    now: float,
    activity: StaticRunnerActivity | None,
) -> tuple[StaticSlots | None, list[StaticSlots]]:
    telemetry_lanes = _fresh_static_telemetry(status, now)
    if telemetry_lanes is not None:
        slots = _static_slots_from_telemetry(telemetry_lanes, sample, now, activity)
        return (slots[0] if slots else None, slots)
    legacy = _static_slots(sample, dynamic_cap, now, activity)
    if legacy is None:
        return (None, [])
    visible = [legacy] if legacy.cap != 0 else []
    return (legacy, visible)


def _host_slots(
    lanes: list[SignalPoolHost],
    status: HostStatus | None,
    dynamic_cap: int | None,
    now: float,
    demand: dict[str, PoolDemand],
) -> HostSlots:
    busy = sum(lane.busy for lane in lanes)
    starting = sum(lane.starting for lane in lanes)
    idle = sum(lane.idle for lane in lanes)
    free = None if dynamic_cap is None else _available(dynamic_cap, busy, starting, idle)
    sample = status.latest if status is not None and status.online else None
    diagnostics = sample.diagnostics if sample is not None else None
    observed = min(
        (lane for lane in lanes if lane.twp is not None), key=lambda lane: lane.age_s, default=None
    )
    primary_static, static_lanes = _host_static_slots(
        status, sample, dynamic_cap, now, observed.twp if observed is not None else None
    )
    return HostSlots(
        host=lanes[0].host,
        dynamic_cap=dynamic_cap,
        busy=busy,
        starting=starting,
        idle=idle,
        free=free,
        lanes=[
            _lane_slots(lane, free, status, now, demand.get(lane.lane))
            for lane in sorted(lanes, key=lambda lane: lane.lane)
        ],
        static=primary_static,
        static_lanes=static_lanes,
        # The metrics agent calculates used memory as total minus MemAvailable.
        mem_available_bytes=None
        if sample is None
        else max(0, sample.mem_total_bytes - sample.mem_used_bytes),
        memory_psi_pct=None if diagnostics is None else diagnostics.psi_memory_some_pct,
        io_psi_pct=None if diagnostics is None else diagnostics.psi_io_some_pct,
    )


def _lane_demand(snapshot: PoolSnapshot) -> dict[str, PoolDemand]:
    # Org totals include jobs Signal hasn't placed on a host. Attribute them
    # when the org maps to a single lane.
    demand: dict[str, PoolDemand] = {}
    for org in snapshot.orgs.values():
        dispatcher = org.dispatcher
        if dispatcher is None or dispatcher.demand is None or dispatcher.demand.state != "ok":
            continue
        names = {lane.lane for lane in dispatcher.hosts}
        if len(names) == 1:
            demand[next(iter(names))] = dispatcher.demand
    return demand


def _host_visible_static(host: HostSlots) -> list[StaticSlots]:
    if host.static_lanes:
        return [
            lane
            for lane in host.static_lanes
            if lane.cap != 0
            or (lane.status is not None and lane.status is not StaticLaneStatusKind.STANDING)
        ]
    if host.static is not None and host.static.cap != 0:
        return [host.static]
    return []


def _fleet_summary(hosts: list[HostSlots], demand: dict[str, PoolDemand]) -> list[FleetLane]:
    busy: defaultdict[str, int] = defaultdict(int)
    queued: defaultdict[str, int] = defaultdict(int)
    for host in hosts:
        for lane in host.lanes:
            busy[lane.lane] += lane.busy
            queued[lane.lane] += lane.queued
    fleet = [
        FleetLane(
            lane=lane,
            busy=busy[lane],
            queued=demand[lane].queued if lane in demand else queued[lane],
            static=False,
        )
        for lane in sorted(busy)
    ]
    static_by_lane: defaultdict[str, list[StaticSlots]] = defaultdict(list)
    for host in hosts:
        for static_lane in _host_visible_static(host):
            static_by_lane[static_lane.lane].append(static_lane)
    for lane_name in sorted(static_by_lane):
        entries = static_by_lane[lane_name]
        running = [entry.busy for entry in entries if entry.busy is not None]
        lead = max(
            entries,
            key=lambda entry: _STATIC_STATUS_RANK.get(
                entry.status or StaticLaneStatusKind.STANDING, 0
            ),
        )
        fleet.append(
            FleetLane(
                lane=lane_name,
                busy=sum(running) if len(running) == len(entries) else None,
                queued=None,
                static=True,
                static_status=lead.status or StaticLaneStatusKind.STANDING,
                blocker=lead.blocker,
                reason=lead.reason,
                install_url=lead.install_url,
            )
        )
    return fleet


def _static_lane_names_by_host(statuses: dict[str, HostStatus], now: float) -> dict[str, set[str]]:
    result: dict[str, set[str]] = {}
    for host_id, status in statuses.items():
        telemetry_lanes = _fresh_static_telemetry(status, now)
        if telemetry_lanes is not None:
            result[host_id] = {entry.lane for entry in telemetry_lanes}
    return result


def slot_breakdown(
    snapshot: PoolSnapshot | None, statuses: list[HostStatus], now: float
) -> SlotBreakdown:
    if snapshot is None:
        return SlotBreakdown(hosts=[], fleet=[])
    latest = {status.host.id: status for status in statuses}
    static_names = _static_lane_names_by_host(latest, now)
    by_host: defaultdict[str, list[SignalPoolHost]] = defaultdict(list)
    for lane in snapshot.lanes_at(now):
        excluded = static_names.get(lane.host, {"twp"})
        status = latest.get(lane.host)
        if (
            lane.host.startswith("dell-")
            and lane_visible(lane, metrics_online=status is not None and status.online)
            and lane.lane not in excluded
        ):
            by_host[lane.host].append(lane)
    caps = snapshot.desired_caps
    demand = _lane_demand(snapshot)
    hosts = [
        _host_slots(lanes, latest.get(host), caps.dynamic_cap(host) if caps else None, now, demand)
        for host, lanes in sorted(by_host.items())
    ]
    return SlotBreakdown(hosts=hosts, fleet=_fleet_summary(hosts, demand))
