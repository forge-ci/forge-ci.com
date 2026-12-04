from __future__ import annotations

import asyncio

from forge_dash.fleet_policy import DeployModeStatus
from forge_dash.models import (
    AdminJobs,
    BtrfsLayerAccounting,
    BtrfsLayerFilesystem,
    BtrfsLayerSummary,
    DiskJanitorStatus,
    Sample,
)
from forge_dash.store import MetricsStore, StreamEvent


def _sample(ts: float) -> Sample:
    return Sample(
        ts=ts,
        cpu_pct=1.0,
        cpu_count=1,
        load1=0.0,
        load5=0.0,
        load15=0.0,
        mem_total_bytes=1,
        mem_used_bytes=0,
        swap_total_bytes=0,
        swap_used_bytes=0,
        net_rx_bps=0.0,
        net_tx_bps=0.0,
        disk_read_bps=0.0,
        disk_write_bps=0.0,
        uptime_s=0.0,
    )


def test_publish_reaches_every_subscriber() -> None:
    store = MetricsStore(["a"], retention_s=60)
    one, two = store.subscribe(), store.subscribe()
    store.publish("sample", "hello")
    assert one.get_nowait() == StreamEvent(1, "sample", "hello")
    assert two.get_nowait() == StreamEvent(1, "sample", "hello")
    store.unsubscribe(one)
    assert store.subscriber_count == 1


def test_slow_subscriber_is_dropped_with_a_sentinel() -> None:
    store = MetricsStore(["a"], retention_s=60)
    slow = store.subscribe()
    for i in range(300):
        store.publish("sample", str(i))
    assert store.subscriber_count == 0
    drained: list[StreamEvent | None] = []
    while True:
        try:
            drained.append(slow.get_nowait())
        except asyncio.QueueEmpty:
            break
    assert drained[-1] is None


def test_latest_and_retention() -> None:
    store = MetricsStore(["a"], retention_s=10)
    assert store.latest("a") is None
    for ts in (0.0, 5.0, 11.0, 16.0):
        store.add("a", _sample(ts))
    latest = store.latest("a")
    assert latest is not None
    assert latest.ts == 16.0
    assert store.history("a", 0).ts == [11.0, 16.0]


def test_admin_snapshot_survives_missing_samples_and_rejects_older_observations() -> None:
    store = MetricsStore(["admin-droplet"], retention_s=10)
    jobs = AdminJobs(observed_at=100, units=[], quick_online=16, quick_busy=2)

    def report(ts: float, snapshot: AdminJobs) -> None:
        sample = Sample.model_validate(_sample(ts).model_dump() | {"admin_jobs": snapshot})
        store.add("admin-droplet", sample)

    report(100, jobs)
    store.add("admin-droplet", _sample(112))
    report(114, jobs.model_copy(update={"observed_at": 99}))
    report(115, jobs.model_copy(update={"observed_at": 10_000}))
    assert store.latest_admin_jobs("admin-droplet") == jobs
    newer = jobs.model_copy(update={"observed_at": 118})
    report(120, newer)
    assert store.latest_admin_jobs("admin-droplet") == newer


def test_host_telemetry_snapshots_survive_omission_and_reject_stale_or_future() -> None:
    store = MetricsStore(["dell-jw22zc3"], retention_s=60)
    btrfs = BtrfsLayerAccounting(
        observed_at=100.0,
        filesystem=BtrfsLayerFilesystem(path="/", total_bytes=1000, used_bytes=400, free_bytes=600),
        layers={},
        summary=BtrfsLayerSummary(free_bytes=600, over_budget=False),
    )
    janitor = DiskJanitorStatus(observed_at=100.0, overall_state="ok")
    deploy = DeployModeStatus(phase="draining", updated_at=100.0, deploy_id="dm-1", reason="wait")

    first = Sample.model_validate(
        _sample(105.0).model_dump()
        | {"btrfs_layers": btrfs, "disk_janitor": janitor, "deploy_mode": deploy}
    )
    store.add("dell-jw22zc3", first)
    # Subsequent sample without telemetry retains last valid snapshots.
    store.add("dell-jw22zc3", _sample(110.0))
    # Older and far-future observations are ignored.
    stale = Sample.model_validate(
        _sample(115.0).model_dump()
        | {
            "btrfs_layers": btrfs.model_copy(update={"observed_at": 90.0}),
            "disk_janitor": janitor.model_copy(update={"observed_at": 5000.0}),
            "deploy_mode": deploy.model_copy(update={"updated_at": 95.0, "phase": "idle"}),
        }
    )
    store.add("dell-jw22zc3", stale)
    assert store.latest_btrfs_layers("dell-jw22zc3") == btrfs
    assert store.latest_disk_janitor("dell-jw22zc3") == janitor
    assert store.latest_deploy_mode("dell-jw22zc3") == deploy

    # Same-second deploy phase transition updates cleanly.
    switched = deploy.model_copy(update={"phase": "switching"})
    store.add(
        "dell-jw22zc3",
        Sample.model_validate(_sample(120.0).model_dump() | {"deploy_mode": switched}),
    )
    assert store.latest_deploy_mode("dell-jw22zc3") == switched
