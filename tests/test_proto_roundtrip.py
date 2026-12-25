"""Cross-language round trip of the telemetry messages (Python <-> TypeScript).

Every case has three committed files in schemas/fixtures/telemetry: ``<Message>.json``
(the message in Protobuf JSON, written by hand), ``<Message>.py.bin`` (its Python encoding)
and ``<Message>.es.bin`` (its TypeScript encoding, written by the frontend test
``src/telemetry-proto.test.ts``). Encodings are compared as bytes, so NaN columns count.
"""

from __future__ import annotations

import math

import pytest

from forge_dash.generated import telemetry_pb2
from forge_dash.proto_fixtures import FIXTURE_DIR, ROUNDTRIP_MESSAGES, encode, load_fixture


@pytest.mark.parametrize("name", sorted(ROUNDTRIP_MESSAGES))
def test_python_encoding_matches_committed_fixture(name: str) -> None:
    committed = (FIXTURE_DIR / f"{name}.py.bin").read_bytes()
    assert committed, f"{name}.py.bin is empty"
    assert encode(load_fixture(name)) == committed, (
        f"{name}.py.bin is out of date. "
        "Run `PYTHONPATH=backend uv run python -m forge_dash.proto_fixtures`."
    )


@pytest.mark.parametrize("name", sorted(ROUNDTRIP_MESSAGES))
def test_python_decodes_typescript_encoding(name: str) -> None:
    decoded = ROUNDTRIP_MESSAGES[name].FromString((FIXTURE_DIR / f"{name}.es.bin").read_bytes())
    assert encode(decoded) == (FIXTURE_DIR / f"{name}.py.bin").read_bytes()


def test_roundtrip_covers_the_wire_messages() -> None:
    assert sorted(ROUNDTRIP_MESSAGES) == [
        "ColumnarHistoryResponse",
        "IngestEnvelope",
        "SamplePoint",
        "StreamFrame",
    ]


def test_typescript_columnar_history_decodes_into_typed_columns() -> None:
    history = telemetry_pb2.ColumnarHistoryResponse.FromString(
        (FIXTURE_DIR / "ColumnarHistoryResponse.es.bin").read_bytes()
    )
    host = history.hosts[0]
    assert history.strings[host.host] == "dell-a"
    assert list(host.ts_delta_ms) == [0, 5000, 5001, -2]
    assert list(host.mem_used_bytes) == [1 << 40, 2, 3, 4]
    iowait = host.diag_columns[telemetry_pb2.DIAG_METRIC_ID_CPU_IOWAIT_PCT].values
    assert math.isnan(iowait[1])
    assert [iowait[0], iowait[2], iowait[3]] == [0.5, 1.5, 2.5]
    assert host.devices[0].is_virtual is False
    assert history.strings[host.net[0].resources[0].resource] == "ghcr.io"


def test_typescript_sample_keeps_optional_presence() -> None:
    sample = telemetry_pb2.SamplePoint.FromString((FIXTURE_DIR / "SamplePoint.es.bin").read_bytes())
    cpu = sample.diagnostics.cpu
    assert cpu.HasField("cpu_steal_pct")
    assert cpu.cpu_steal_pct == 0.0
    assert not cpu.HasField("cpu_idle_pct")
    assert sample.diagnostics.HasField("net_resources")
    assert not sample.HasField("gh_jobs_running")
    assert sample.diagnostics.vm.dirty_mode == telemetry_pb2.DIRTY_MODE_BYTES


def test_typescript_stream_frame_and_envelope_decode() -> None:
    frame = telemetry_pb2.StreamFrame.FromString((FIXTURE_DIR / "StreamFrame.es.bin").read_bytes())
    assert frame.WhichOneof("payload") == "cold_state"
    assert frame.cold_state.schedule_state == telemetry_pb2.SCHEDULE_STATE_DRAINING
    assert frame.cold_state.json_blocks["fleet"] == b'{"draining":true}'
    envelope = telemetry_pb2.IngestEnvelope.FromString(
        (FIXTURE_DIR / "IngestEnvelope.es.bin").read_bytes()
    )
    assert envelope.hardware_hash == 0xFFFFFFFFFFFFFFFF
    assert not envelope.HasField("hardware_json")
    assert not envelope.attestation.HasField("json")
    assert envelope.gh_lanes.lanes.lanes[0].max_slots == 8
    assert envelope.power_status.status.profile == telemetry_pb2.POWER_PROFILE_ECO
