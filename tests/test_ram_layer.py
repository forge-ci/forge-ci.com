"""forge-ci.com#247: the per-job RAM write layer record, version 1.

``fixtures/ram-layer.v1.json`` is the contract shared with the producer.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import cast

import pytest
from fastapi.testclient import TestClient

from forge_dash.app import create_app
from forge_dash.config import Settings
from forge_dash.models import IngestSample
from forge_dash.ram_layer import RETENTION_S, RamLayerReport, RamLayerStore, State
from forge_metrics_agent import (
    OPTIONAL_INGEST_FIELDS,
    RAM_LAYER_WIRE_BUDGET,
    attach_host_telemetry,
    encode_ingest_envelope,
    read_ram_layer,
)

FIXTURE = Path(__file__).parent / "fixtures" / "ram-layer.v1.json"
NOW = 1_798_228_000.0
HOST = "dell-fsx3mn2"


def _document() -> dict[str, object]:
    return cast("dict[str, object]", json.loads(FIXTURE.read_text()))


def _jobs(document: dict[str, object]) -> list[dict[str, object]]:
    return cast("list[dict[str, object]]", document["jobs"])


def _report(observed_at: float = NOW, **changes: object) -> RamLayerReport:
    return RamLayerReport.model_validate({**_document(), "observed_at": observed_at, **changes})


def test_contract_fixture_is_read_by_the_agent_and_accepted_by_ingest(tmp_path: Path) -> None:
    path = tmp_path / "ram-layer.json"
    path.write_text(FIXTURE.read_text())
    block = read_ram_layer(path, NOW)
    assert block is not None
    report = RamLayerReport.model_validate(block)
    assert report.model_dump() == RamLayerReport.model_validate(_document()).model_dump()
    states = {job.key: job.total.state for job in report.jobs}
    assert states == {
        "runner-1:101": State.IN_RAM,
        "runner-2:102": State.NEAR_FULL,
        "runner-3:103": State.SPILLING,
        "runner-4:104": State.BYPASSED,
        "runner-5:105": None,
        "runner-6:106": State.IN_RAM,
    }
    assert "ram_layer" in IngestSample.model_fields
    assert "ram_layer" in OPTIONAL_INGEST_FIELDS


def test_unknown_stays_unknown_and_zero_stays_zero(tmp_path: Path) -> None:
    path = tmp_path / "ram-layer.json"
    path.write_text(FIXTURE.read_text())
    report = RamLayerReport.model_validate(read_ram_layer(path, NOW))
    unknown = report.jobs[4]
    assert unknown.total.used_bytes is None
    assert unknown.total.spilled_bytes is None
    assert unknown.total.spill_target is None
    assert unknown.ssd_written_bytes is None
    assert unknown.build is None
    assert report.jobs[0].total.spilled_bytes == 0
    assert report.jobs[0].hdd_written_bytes == 0


def test_agent_drops_garbled_values_to_unknown(tmp_path: Path) -> None:
    document = _document()
    job = _jobs(document)[0]
    job["total"] = {"state": "floating", "used_bytes": -1, "peak_bytes": True}
    job["ssd_written_bytes"] = "12"
    document["jobs"] = [job, {"repo": "no key"}, "text"]
    path = tmp_path / "ram-layer.json"
    path.write_text(json.dumps(document))
    report = RamLayerReport.model_validate(read_ram_layer(path, NOW))
    assert [j.key for j in report.jobs] == ["runner-1:101"]
    assert report.jobs[0].total.state is None
    assert report.jobs[0].total.used_bytes is None
    assert report.jobs[0].total.peak_bytes is None
    assert report.jobs[0].ssd_written_bytes is None


@pytest.mark.parametrize("reason", ["no-ram-tier", "no-admission", "placer-bound"])
def test_the_producers_bypass_reasons_pass_unchanged(tmp_path: Path, reason: str) -> None:
    assert _bypass_reason_through_agent(tmp_path, reason) == reason


@pytest.mark.parametrize(
    ("sent", "kept"),
    [("some-newer-reason", "some-newer-reason"), ("x" * 500, "x" * 64), (7, None), ("  ", None)],
)
def test_a_newer_hosts_reason_never_fails_the_sample(
    tmp_path: Path, sent: object, kept: str | None
) -> None:
    assert _bypass_reason_through_agent(tmp_path, sent) == kept
    # An agent that forwards the block as it got it must not fail ingest either.
    document = _document()
    cast("dict[str, object]", _jobs(document)[3]["total"])["bypass_reason"] = sent
    report = RamLayerReport.model_validate(document)
    assert report.jobs[3].total.bypass_reason == kept


def _bypass_reason_through_agent(tmp_path: Path, reason: object) -> str | None:
    document = _document()
    cast("dict[str, object]", _jobs(document)[3]["total"])["bypass_reason"] = reason
    path = tmp_path / "ram-layer.json"
    path.write_text(json.dumps(document))
    return RamLayerReport.model_validate(read_ram_layer(path, NOW)).jobs[3].total.bypass_reason


def test_builds_waiting_for_ram_are_counted_apart_from_bypasses(tmp_path: Path) -> None:
    path = tmp_path / "ram-layer.json"
    path.write_text(FIXTURE.read_text())
    store = RamLayerStore()
    store.record(HOST, RamLayerReport.model_validate(read_ram_layer(path, NOW)), NOW)
    host, silent = store.summary([(HOST, "A"), ("dell-old", "B")], NOW).hosts
    assert host.builds_waiting_for_ram == 3
    assert host.bypassed_jobs_today == 1
    assert silent.builds_waiting_for_ram is None
    store.record(HOST, _report(NOW + 5, host={}), NOW + 5)
    assert store.summary([(HOST, "A")], NOW + 5).hosts[0].builds_waiting_for_ram is None


def test_agent_ignores_a_missing_stale_or_newer_document(tmp_path: Path) -> None:
    path = tmp_path / "ram-layer.json"
    assert read_ram_layer(path, NOW) is None
    path.write_text(FIXTURE.read_text())
    assert read_ram_layer(path, NOW + 3600) is None
    path.write_text(json.dumps({**_document(), "version": 2}))
    assert read_ram_layer(path, NOW) is None


def test_agent_keeps_running_jobs_within_the_wire_budget(tmp_path: Path) -> None:
    document = _document()
    running, ended = _jobs(document)[0], _jobs(document)[5]
    document["jobs"] = [{**ended, "key": f"ended-{n}"} for n in range(100)] + [
        {**running, "key": f"running-{n}"} for n in range(20)
    ]
    path = tmp_path / "ram-layer.json"
    path.write_text(json.dumps(document))
    block = read_ram_layer(path, NOW)
    assert block is not None
    assert len(json.dumps(block, separators=(",", ":"))) <= RAM_LAYER_WIRE_BUDGET + 1024
    report = RamLayerReport.model_validate(block)
    assert [j.key for j in report.jobs[:20]] == [f"running-{n}" for n in range(20)]
    assert report.omitted_jobs == 120 - len(report.jobs)
    assert report.omitted_jobs > 0


def test_envelope_carries_the_block(tmp_path: Path) -> None:
    path = tmp_path / "ram-layer.json"
    path.write_text(FIXTURE.read_text())
    values: dict[str, object] = {}
    attach_host_telemetry(values, NOW, ram_layer_path=path)
    assert "ram_layer" in values
    assert b"runner-3:103" in encode_ingest_envelope({**_sample(), **values})


def _sample() -> dict[str, object]:
    return {
        "cpu_pct": 1.0,
        "cpu_count": 8,
        "load1": 0.0,
        "load5": 0.0,
        "load15": 0.0,
        "mem_total_bytes": 100,
        "mem_used_bytes": 1,
        "swap_total_bytes": 0,
        "swap_used_bytes": 0,
        "net_rx_bps": 0.0,
        "net_tx_bps": 0.0,
        "disk_read_bps": 0.0,
        "disk_write_bps": 0.0,
        "uptime_s": 5.0,
    }


def test_summary_per_job_host_and_repository_with_alerts() -> None:
    store = RamLayerStore()
    store.record(HOST, _report(), NOW)
    summary = store.summary([(HOST, "Dell A"), ("dell-old", "Dell B")], NOW)
    host, old = summary.hosts
    assert host.reporting
    assert host.counts is not None
    assert host.counts.model_dump() == {
        "in_ram": 1,
        "near_full": 1,
        "spilling": 1,
        "bypassed": 1,
        "unknown": 1,
    }
    assert host.bypassed_with_room_jobs_today == 1
    # A host with an old agent reads as unknown, never as zero.
    assert not old.reporting
    assert old.counts is None
    assert old.bypassed_jobs_today is None
    assert old.ssd_written_today_bytes is None
    assert len(summary.jobs) == 6
    widgets = next(r for r in summary.repos if r.repo == "example-org/widgets")
    assert widgets.typical_peak_bytes == 7_000_000_000  # the one finished job
    assert (widgets.spilled_jobs, widgets.spill_known_jobs) == (0, 3)
    assert sorted(a.kind.value for a in summary.alerts) == ["hdd_spill", "skipped_with_room"]


def test_long_spill_alerts_and_clears() -> None:
    store = RamLayerStore()
    for offset in (*range(0, 300, 30), 301):  # agents report every few seconds
        store.record(HOST, _report(NOW + offset), NOW + offset)
    kinds = [a.kind.value for a in store.summary([(HOST, "A")], NOW + 301).alerts]
    assert "spilling" in kinds
    store.record(HOST, _report(NOW + 320, jobs=[]), NOW + 320)
    kinds = [a.kind.value for a in store.summary([(HOST, "A")], NOW + 320).alerts]
    assert "spilling" not in kinds


def test_records_are_kept_after_the_host_drops_them_and_then_expire() -> None:
    store = RamLayerStore()
    store.record(HOST, _report(), NOW)
    store.record(HOST, _report(NOW + 10, jobs=[]), NOW + 10)
    summary = store.summary([(HOST, "A")], NOW + 10)
    assert len(summary.jobs) == 6
    assert not any(job.current for job in summary.jobs)
    assert summary.hosts[0].counts is not None
    assert summary.hosts[0].counts.spilling == 0
    assert store.summary([(HOST, "A")], NOW + RETENTION_S + 60).jobs == []


def test_ssd_wear_keeps_one_value_per_day() -> None:
    store = RamLayerStore()
    store.record(HOST, _report(), NOW)
    next_day = {
        "day_started_at": 1_798_243_200.0,
        "ssd_written_today_bytes": 5,
        "ssd_life_used_pct": 9.6,
    }
    store.record(HOST, _report(NOW + 90_000, host=next_day), NOW + 90_000)
    days = store.summary([(HOST, "A")], NOW + 90_000).hosts[0].days
    assert [(d.ssd_written_bytes, d.ssd_life_used_pct) for d in days] == [
        (420_000_000_000, 9.5),
        (5, 9.6),
    ]


def test_http_ingest_and_admin_only_view() -> None:
    settings = Settings(
        legacy_ingest=True,
        token_hashes={HOST: hashlib.sha256(b"host-key").hexdigest()},
        admin_token_hashes={"ops": hashlib.sha256(b"admin-key").hexdigest()},
    )
    app, _ = create_app(settings, clock=lambda: NOW)
    client = TestClient(app, base_url="https://forge-ci.com")
    auth = {"Authorization": "Bearer host-key", "X-Forge-Host": HOST}
    response = client.post(
        "/api/ingest", json={**_sample(), "ram_layer": _document()}, headers=auth
    )
    assert response.status_code == 204, response.text
    assert client.get("/api/ram-layer").status_code == 401
    summary = client.get("/api/ram-layer", headers={"Authorization": "Bearer admin-key"})
    assert summary.status_code == 200
    assert "example-org/gadgets" in summary.text
    # Job names travel only on the admin endpoint, not in the host list or the stream.
    hosts = client.get("/api/hosts", headers={"Authorization": "Bearer admin-key"})
    assert "example-org" not in hosts.text
