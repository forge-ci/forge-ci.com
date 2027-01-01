"""Host janitor warnings and heartbeat: one entry per condition, silence is a warning."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import cast

import pytest
from fastapi.testclient import TestClient

from forge_dash.app import create_app
from forge_dash.config import Settings
from forge_dash.janitor_watch import (
    EntryStatus,
    HostState,
    JanitorConditionView,
    JanitorReport,
    JanitorStore,
    JanitorSummary,
)
from forge_dash.models import IngestSample
from forge_metrics_agent import JANITOR_WIRE, canonical_json, read_janitor

FIXTURE = Path(__file__).parent / "fixtures" / "janitor.v1.json"
NOW = 1798228000.0
HOST = "dell-a"
HOSTS = [(HOST, "A")]
NOBODY: frozenset[str] = frozenset()


def _document() -> dict[str, object]:
    return cast("dict[str, object]", json.loads(FIXTURE.read_text()))


def _sample(**blocks: object) -> dict[str, object]:
    zero = ("load1", "load5", "load15", "net_rx_bps", "net_tx_bps", "disk_read_bps")
    counts = ("swap_total_bytes", "swap_used_bytes", "disk_write_bps")
    return {
        **dict.fromkeys((*zero, *counts), 0),
        "cpu_pct": 12.0,
        "cpu_count": 8,
        "mem_total_bytes": 100,
        "mem_used_bytes": 1,
        "uptime_s": 5.0,
        **blocks,
    }


def _conditions(document: dict[str, object]) -> list[dict[str, object]]:
    return cast("list[dict[str, object]]", document["conditions"])


def _layer(**changes: object) -> dict[str, object]:
    return {**_conditions(_document())[0], **changes}


def _report(at: float, conditions: list[dict[str, object]], **fields: object) -> JanitorReport:
    return JanitorReport.model_validate(
        {
            "version": 1,
            "observed_at": at,
            "last_pass_at": at,
            "conditions": conditions,
            **fields,
        }
    )


def _beat(store: JanitorStore, at: float, report: JanitorReport | None = None) -> None:
    store.ingest(HOST, report, NOBODY, at)


def _entries(store: JanitorStore, at: float) -> list[JanitorConditionView]:
    return store.summary(HOSTS, NOBODY, at).hosts[0].conditions


def test_contract_fixture_passes_the_agent_and_the_server(tmp_path: Path) -> None:
    path = tmp_path / "janitor.json"
    path.write_text(FIXTURE.read_text())
    wire = read_janitor(path)
    assert wire is not None
    report = IngestSample.model_validate(_sample(janitor=wire)).janitor
    assert report is not None
    assert report.conditions is not None
    assert [c.kind for c in report.conditions] == ["ownerless_layer", "untouched_cache"]
    assert report.conditions[0].size_bytes == 7_400_000_000
    assert report.exceptions is not None
    assert report.exceptions[0].id == "C2"


def test_a_ten_hour_problem_is_one_entry_with_its_start() -> None:
    store = JanitorStore()
    start = NOW - 36_000
    for tick in range(0, 36_001, 60):
        at = start + tick
        _beat(store, at, _report(at, [_layer(since=start)]))
    (entry,) = _entries(store, NOW)
    assert (entry.status, entry.since) == (EntryStatus.OPEN, start)


def test_solved_with_an_action_is_healed_and_gone_without_one_is_ended() -> None:
    store = JanitorStore()
    other = _layer(id="layer-2", since=NOW)
    _beat(store, NOW, _report(NOW, [_layer(), other]))
    _beat(store, NOW + 60, _report(NOW + 60, [_layer(state="solved", action="reap")]))
    healed, ended = _entries(store, NOW + 60)
    assert (healed.id, healed.status, healed.action) == (
        "layer-3f2a9c",
        EntryStatus.HEALED,
        "reap",
    )
    assert (ended.id, ended.status, ended.closed_at) == ("layer-2", EntryStatus.ENDED, NOW + 60)
    # It comes back: the same entry opens again.
    _beat(store, NOW + 120, _report(NOW + 120, [_layer(id="layer-2", since=NOW + 110)]))
    again = [e for e in _entries(store, NOW + 120) if e.id == "layer-2"]
    assert [(e.status, e.since) for e in again] == [(EntryStatus.OPEN, NOW + 110)]


@pytest.mark.parametrize(
    "change",
    [
        {"omitted_conditions": 1},
        {"conditions": None},
        {"conditions": "nonsense"},
        {"last_pass_at": None},
        {"last_pass_at": NOW},
    ],
)
def test_an_incomplete_report_ends_nothing(change: dict[str, object]) -> None:
    store = JanitorStore()
    _beat(store, NOW, _report(NOW, [_layer()]))
    fields: dict[str, object] = {
        "version": 1,
        "observed_at": NOW + 60,
        "last_pass_at": NOW + 60,
        "conditions": [],
        **change,
    }
    _beat(store, NOW + 60, JanitorReport.model_validate(fields))
    assert [e.status for e in _entries(store, NOW + 60)] == [EntryStatus.OPEN]


def test_unknown_kinds_states_and_fields_are_kept_and_never_fail_the_sample(
    tmp_path: Path,
) -> None:
    document = _document()
    _conditions(document)[0].update(kind="leaked_volume", state="pondering", mood="grim")
    _conditions(document)[1].update(size_bytes="big", since=-4, owner=7)
    _conditions(document).append(cast("dict[str, object]", cast("object", "not a condition")))
    document["daemon_build"] = "abc123"
    path = tmp_path / "janitor.json"
    path.write_text(json.dumps(document))
    wire = read_janitor(path)
    for sent in (wire, document):
        report = IngestSample.model_validate(_sample(janitor=sent)).janitor
        assert report is not None
        assert report.conditions is not None
        first, second = report.conditions
        assert (first.kind, first.state, first.extra) == (
            "leaked_volume",
            "pondering",
            {"mood": "grim"},
        )
        assert (second.size_bytes, second.since, second.owner) == (None, None, None)
        assert report.omitted_conditions == 1
        assert report.extra == {"daemon_build": "abc123"}
    store = JanitorStore()
    assert report is not None
    _beat(store, NOW, report)
    assert _entries(store, NOW)[0].status is EntryStatus.OPEN


@pytest.mark.parametrize("sent", ["nonsense", 5, [], {"version": 2, "observed_at": NOW}, {}])
def test_an_unreadable_report_leaves_the_rest_of_the_sample(sent: object) -> None:
    sample = IngestSample.model_validate(_sample(janitor=sent))
    assert (sample.cpu_pct, sample.janitor) == (12.0, None)


def test_the_agent_forwards_a_stale_file_so_the_server_can_judge(tmp_path: Path) -> None:
    path = tmp_path / "janitor.json"
    assert read_janitor(path) is None
    path.write_text(FIXTURE.read_text())
    assert read_janitor(path) is not None
    path.write_text("{not json")
    assert read_janitor(path) is None


def test_the_agent_keeps_open_conditions_within_the_budget(tmp_path: Path) -> None:
    document = _document()
    document["conditions"] = [
        _layer(id=f"layer-{i}", state="solved" if i < 100 else "open", result="x" * 120)
        for i in range(200)
    ]
    path = tmp_path / "janitor.json"
    path.write_text(json.dumps(document))
    wire = read_janitor(path)
    assert wire is not None
    assert len(canonical_json(wire)) <= JANITOR_WIRE.budget_bytes + 256
    kept = wire.get("conditions")
    assert kept is not None
    assert kept[0].get("state") == "open"
    assert wire["omitted_conditions"] == 200 - len(kept)


def test_a_silent_janitor_becomes_a_warning_and_closes_when_it_returns() -> None:
    store = JanitorStore()
    stale = _report(NOW, [])
    _beat(store, NOW, stale)
    for tick in range(20, 301, 20):
        _beat(store, NOW + tick, stale)
    assert store.summary(HOSTS, NOBODY, NOW + 300).hosts[0].status is HostState.REPORTING
    _beat(store, NOW + 320, stale)
    host = store.summary(HOSTS, NOBODY, NOW + 320).hosts[0]
    assert host.status is HostState.SILENT
    assert [(e.kind, e.status, e.since) for e in host.conditions] == [
        ("janitor_silent", EntryStatus.OPEN, NOW)
    ]
    _beat(store, NOW + 400, _report(NOW + 400, []))
    host = store.summary(HOSTS, NOBODY, NOW + 400).hosts[0]
    assert host.status is HostState.REPORTING
    assert [(e.kind, e.status) for e in host.conditions] == [("janitor_silent", EntryStatus.ENDED)]


def test_a_host_in_its_night_power_off_is_off_not_silent_and_gets_a_grace_on_return() -> None:
    store = JanitorStore()
    _beat(store, NOW, _report(NOW, []))
    night = store.summary(HOSTS, frozenset({HOST}), NOW + 30_000).hosts[0]
    assert (night.status, night.conditions) == (HostState.OFF, [])
    assert night.last_contact_at == NOW
    # Back on: the agent reports before the janitor's first pass.
    _beat(store, NOW + 40_000)
    assert store.summary(HOSTS, NOBODY, NOW + 40_000).hosts[0].status is HostState.UNKNOWN
    for tick in range(20, 321, 20):
        _beat(store, NOW + 40_000 + tick)
    assert store.summary(HOSTS, NOBODY, NOW + 40_320).hosts[0].status is HostState.SILENT


def test_a_host_never_heard_from_is_unknown_and_an_unplanned_outage_is_silent() -> None:
    store = JanitorStore()
    host = store.summary(HOSTS, NOBODY, NOW).hosts[0]
    assert (host.status, host.exceptions, host.last_pass_at) == (HostState.UNKNOWN, None, None)
    assert host.last_contact_at is None
    _beat(store, NOW)
    assert store.summary(HOSTS, NOBODY, NOW + 3_600).hosts[0].status is HostState.UNKNOWN
    _beat(store, NOW + 3_600, _report(NOW + 3_600, []))
    assert store.summary(HOSTS, NOBODY, NOW + 4_000).hosts[0].status is HostState.SILENT


def test_closed_entries_expire_and_the_count_per_host_is_bounded() -> None:
    store = JanitorStore()
    _beat(store, NOW, _report(NOW, [_layer()]))
    _beat(store, NOW + 60, _report(NOW + 60, []))
    later = NOW + 8 * 86_400
    _beat(store, later, _report(later, []))
    assert _entries(store, later) == []
    at = later
    for batch in range(3):
        at = later + 60 * (batch + 1)
        many = [_layer(id=f"layer-{batch}-{i}") for i in range(150)]
        _beat(store, at, _report(at, many))
    assert len(_entries(store, at)) == 200


def test_endpoint_is_for_admins_and_the_sample_still_ingests() -> None:
    settings = Settings(
        legacy_ingest=True,
        token_hashes={"dell-fsx3mn2": hashlib.sha256(b"host-key").hexdigest()},
        admin_token_hashes={"ops": hashlib.sha256(b"admin-key").hexdigest()},
    )
    app, _ = create_app(settings, clock=lambda: NOW)
    client = TestClient(app, base_url="https://forge-ci.com")
    admin = {"Authorization": "Bearer admin-key"}
    sent = client.post(
        "/api/ingest",
        json=_sample(janitor=_document()),
        headers={"Authorization": "Bearer host-key", "X-Forge-Host": "dell-fsx3mn2"},
    )
    assert sent.status_code == 204, sent.text
    assert client.get("/api/janitor").status_code == 401
    response = client.get("/api/janitor", headers=admin)
    body = JanitorSummary.model_validate_json(response.content)
    host = next(h for h in body.hosts if h.host == "dell-fsx3mn2")
    assert host.status is HostState.REPORTING
    assert [c.status for c in host.conditions] == [EntryStatus.OPEN, EntryStatus.HEALED]
    assert body.open_conditions == 1
    assert "layer-3f2a9c" not in client.get("/api/hosts", headers=admin).text


def test_an_unreadable_or_cut_list_is_not_known_to_be_empty() -> None:
    store = JanitorStore()
    cases: tuple[tuple[float, dict[str, object], bool], ...] = (
        (NOW, {"conditions": []}, True),
        (NOW + 60, {"conditions": None}, False),
        (NOW + 120, {"conditions": [], "omitted_conditions": 2}, False),
    )
    for at, fields, known in cases:
        report = JanitorReport.model_validate(
            {"version": 1, "observed_at": at, "last_pass_at": at, **fields}
        )
        _beat(store, at, report)
        assert store.summary(HOSTS, NOBODY, at).hosts[0].conditions_known is known


def test_a_host_clock_that_jumps_back_does_not_freeze_its_reports() -> None:
    store = JanitorStore()
    _beat(store, NOW, _report(NOW + 50_000, []))
    _beat(store, NOW + 60, _report(NOW + 60, [_layer()]))
    assert [e.status for e in _entries(store, NOW + 60)] == [EntryStatus.OPEN]


def test_the_agent_bounds_the_exceptions_too(tmp_path: Path) -> None:
    document = _document()
    wide = {f"field{n}": "y" * 120 for n in range(30)}
    document["exceptions"] = [{"id": f"C{i}", **wide} for i in range(20)]
    path = tmp_path / "janitor.json"
    path.write_text(json.dumps(document))
    wire = read_janitor(path)
    assert wire is not None
    assert len(canonical_json(wire)) <= JANITOR_WIRE.budget_bytes
    assert wire.get("conditions")


def test_open_handle_warnings_keep_every_field_from_the_host_to_the_page(tmp_path: Path) -> None:
    """The file forge-janitord writes (forge-ci/gh-runner#2093), through the agent and the store."""
    raw = (FIXTURE.parent / "janitor-open-handles.v1.json").read_text()
    (tmp_path / "janitor.json").write_text(raw)
    written = _conditions(cast("dict[str, object]", json.loads(raw)))
    wire = read_janitor(tmp_path / "janitor.json")
    store = JanitorStore()
    _beat(store, NOW, JanitorReport.model_validate(wire))
    host = store.summary(HOSTS, NOBODY, NOW).hosts[0]
    assert (host.conditions_known, host.omitted_conditions) == (True, 0)
    assert host.extra["processes_unreadable"] == "2"
    assert len(host.conditions) == len(written)
    for shown, sent in zip(host.conditions, written, strict=True):
        known = {
            key: value for key, value in sent.items() if key in JanitorConditionView.model_fields
        }
        assert shown.model_dump(include=set(known)) == known
        assert shown.extra == {key: str(sent[key]) for key in sent.keys() - known.keys()}


def test_a_warning_that_becomes_critical_stays_one_entry() -> None:
    def near(severity: str) -> dict[str, object]:
        kind = "open_handles_near_limit"
        return {"kind": kind, "id": "builder[4123@88123]", "since": NOW, "severity": severity}

    store = JanitorStore()
    _beat(store, NOW, _report(NOW, [near("warning")]))
    _beat(store, NOW + 60, _report(NOW + 60, [near("critical")]))
    (entry,) = _entries(store, NOW + 60)
    assert (entry.status, entry.since, entry.extra["severity"]) == (
        EntryStatus.OPEN,
        NOW,
        "critical",
    )
    _beat(store, NOW + 120, _report(NOW + 120, []))
    assert _entries(store, NOW + 120)[0].status is EntryStatus.ENDED
