from __future__ import annotations

import ast
import dataclasses
import json
import sys
import types
import typing
from enum import Enum
from pathlib import Path
from typing import Annotated, Literal, cast, get_args, get_origin

import pytest
from google.protobuf.descriptor import FieldDescriptor

import forge_metrics_agent as agent_mod
from forge_dash import dispatcher_telemetry, fleet_policy, models
from forge_dash.generated import telemetry_pb2 as pb
from forge_dash.ingest_v2 import envelope_values
from forge_dash.models import (
    AttestationOutputLine,
    AttestationRequest,
    DiskHardware,
    FilesystemHardware,
    IngestSample,
    RunnerLane,
)
from forge_metrics_agent import (
    EXTRA_FORBIDDEN_COOLDOWN_S,
    OPTIONAL_INGEST_FIELDS,
    AttestationStage,
    BtrfsLayerSource,
    DeployModePhase,
    DirtyMode,
    DiskJanitorState,
    DiskKind,
    FilesystemType,
    HostIngestPayload,
    IngestFieldFilter,
    IngestResponse,
    MaterializeState,
    NetworkResourceSource,
    OutputStream,
    PowerProfile,
    ProjectQuotaFsType,
    RedeployMode,
    RequestKind,
    SeedMode,
    StaticLaneStatusKind,
    describe_failure,
    parse_extra_forbidden_fields,
    parse_rejected_optional_fields,
    read_host_id,
    send_sample,
)


def test_host_identity_comes_from_the_host_hostname(tmp_path: Path) -> None:
    hostname = tmp_path / "hostname"
    hostname.write_text("dell-fsx3mn2\n")
    assert read_host_id(hostname) == "dell-fsx3mn2"
    assert read_host_id(tmp_path / "missing") is None
    (tmp_path / "blank").write_text("\n")
    assert read_host_id(tmp_path / "blank") is None


def test_ingest_failures_have_fixed_messages() -> None:
    assert "401" in describe_failure(401)
    assert "claimed host" in describe_failure(403)
    assert describe_failure(500) == "ingest failed: HTTP 500"
    assert describe_failure(0) == "ingest failed: connection error"


def test_parse_extra_forbidden_fields_only_matches_optional_fields() -> None:
    body = json.dumps(
        {
            "detail": [
                {"type": "extra_forbidden", "loc": ["btrfs_layers"], "msg": "Extra inputs"},
                {"type": "extra_forbidden", "loc": ["body", "disk_janitor"], "msg": "Extra inputs"},
                {"type": "extra_forbidden", "loc": ["deploy_mode"], "msg": "Extra inputs"},
                {"type": "extra_forbidden", "loc": ["cpu_pct"], "msg": "Extra inputs"},
                {"type": "missing", "loc": ["btrfs_layers"], "msg": "Field required"},
            ]
        }
    ).encode()
    assert parse_extra_forbidden_fields(body) == {"btrfs_layers", "disk_janitor", "deploy_mode"}
    assert parse_extra_forbidden_fields(b"not-json") == set()


def test_send_sample_degrades_on_422_extra_forbidden_and_reprobes_after_cooldown() -> None:
    seen: list[set[str]] = []
    backend_upgraded = False

    def sender(payload: dict[str, object]) -> tuple[int, bytes]:
        seen.append(set(payload))
        if not backend_upgraded:
            unknown = [k for k in ("btrfs_layers", "disk_janitor", "deploy_mode") if k in payload]
            if unknown:
                detail = [{"type": "extra_forbidden", "loc": [k]} for k in unknown]
                return 422, json.dumps({"detail": detail}).encode()
        return 202, b'{"ok":true}'

    filt = IngestFieldFilter(cooldown_s=EXTRA_FORBIDDEN_COOLDOWN_S)
    sample: dict[str, object] = {
        "cpu_pct": 12.5,
        "btrfs_layers": {"summary": {}},
        "disk_janitor": {"overall_state": "ok"},
        "deploy_mode": {"phase": "idle"},
    }

    # Initial send hits 422 on older backend, strips rejected optional fields, retries -> 202.
    assert send_sample(sender, sample, filt, now_mono=100.0) == 202
    assert len(seen) == 2
    assert {"btrfs_layers", "disk_janitor", "deploy_mode"} <= seen[0]
    assert seen[1] == {"cpu_pct"}
    assert filt.active == frozenset({"btrfs_layers", "disk_janitor", "deploy_mode"})

    # Within cooldown, suppressed fields are omitted cleanly in one request.
    assert send_sample(sender, sample, filt, now_mono=200.0) == 202
    assert len(seen) == 3
    assert seen[2] == {"cpu_pct"}

    # Once backend upgrades and cooldown elapses, fields are automatically re-probed and accepted.
    backend_upgraded = True
    assert send_sample(sender, sample, filt, now_mono=100.0 + EXTRA_FORBIDDEN_COOLDOWN_S) == 202
    assert len(seen) == 4
    assert {"cpu_pct", "btrfs_layers", "disk_janitor", "deploy_mode"} == seen[3]
    assert filt.active == frozenset()


def _extract_literal_values(annotation: object) -> frozenset[str]:
    """Unwrap Optional/Union/Annotated/Literal/StrEnum annotations into their string values."""
    origin = cast("object", get_origin(annotation))
    args = cast("tuple[object, ...]", get_args(annotation))
    union_origin = cast("object", getattr(typing, "Union", types.UnionType))
    if origin is Literal:
        return frozenset(cast("str", arg) for arg in args)
    if origin is Annotated:
        return _extract_literal_values(args[0])
    if origin in {union_origin, types.UnionType}:
        values: set[str] = set()
        for arg in args:
            if arg is type(None):
                continue
            values.update(_extract_literal_values(arg))
        return frozenset(values)
    if isinstance(annotation, type) and issubclass(annotation, Enum):
        return frozenset(cast("str", member.value) for member in annotation)
    msg = f"unsupported literal/enum annotation: {annotation!r}"
    raise TypeError(msg)


def test_agent_wire_enums_optional_fields_and_schema_parity() -> None:
    # (a) OPTIONAL_INGEST_FIELDS matches every optional top-level field of IngestSample,
    # and HostIngestPayload matches every top-level field of IngestSample.
    expected_optional = {
        name for name, field in IngestSample.model_fields.items() if not field.is_required()
    }
    assert expected_optional == OPTIONAL_INGEST_FIELDS
    assert {f.name for f in dataclasses.fields(HostIngestPayload)} == set(IngestSample.model_fields)

    # (b) Every agent Enum matches its corresponding Pydantic Literal/Enum in backend.
    enum_pairs: tuple[tuple[type[Enum], object], ...] = (
        (SeedMode, RunnerLane.model_fields["seed_mode"].annotation),
        (AttestationStage, models.AttestationStage),
        (OutputStream, AttestationOutputLine.model_fields["stream"].annotation),
        (DiskKind, DiskHardware.model_fields["kind"].annotation),
        (FilesystemType, FilesystemHardware.model_fields["type"].annotation),
        (NetworkResourceSource, models.NetworkResourceSource),
        (BtrfsLayerSource, models.BtrfsLayerSource),
        (DiskJanitorState, models.DiskJanitorState),
        (MaterializeState, dispatcher_telemetry.MaterializeState),
        (ProjectQuotaFsType, dispatcher_telemetry.ProjectQuotaFsType),
        (StaticLaneStatusKind, dispatcher_telemetry.StaticLaneStatusKind),
        (DeployModePhase, fleet_policy.DeployModePhase),
        (RedeployMode, fleet_policy.RedeployMode),
        (RequestKind, AttestationRequest.model_fields["kind"].annotation),
        (DirtyMode, models.DirtyMode),
        (PowerProfile, models.PowerProfile),
    )
    for agent_enum, backend_type in enum_pairs:
        agent_values = frozenset(member.value for member in agent_enum)
        backend_values = _extract_literal_values(backend_type)
        assert agent_values == backend_values, (
            f"parity mismatch for {agent_enum.__name__}: "
            f"agent={sorted(agent_values)} backend={sorted(backend_values)}"
        )

    # (c) schemas/ingest-sample.v1.json is up-to-date with IngestSample.model_json_schema().
    schema_path = Path(__file__).resolve().parent.parent / "schemas" / "ingest-sample.v1.json"
    expected_text = json.dumps(IngestSample.model_json_schema(), indent=2, sort_keys=True) + "\n"
    assert schema_path.read_text(encoding="utf-8") == expected_text


def test_parse_rejected_optional_fields_and_send_sample_multi_retry(
    capsys: pytest.CaptureFixture[str],
) -> None:
    # (d) parse_rejected_optional_fields handles literal_error, nested diagnostics.*
    # extra_forbidden, nested validation errors, and ignores required core fields.
    body = json.dumps(
        {
            "detail": [
                {
                    "type": "extra_forbidden",
                    "loc": ["diagnostics", "cpu_temp_max_c"],
                    "msg": "Extra inputs",
                },
                {
                    "type": "literal_error",
                    "loc": ["body", "deploy_mode", "phase"],
                    "msg": "Input should be ...",
                },
                {
                    "type": "literal_error",
                    "loc": ["diagnostics", "net_resources", 0, "source"],
                    "msg": "Input should be ...",
                },
                {
                    "type": "string_pattern_mismatch",
                    "loc": ["admin_jobs", "units", 0, "name"],
                    "msg": "String should match pattern",
                },
                {
                    "type": "less_than_equal",
                    "loc": ["cpu_pct"],
                    "msg": "Input should be <= 100",
                },
            ]
        }
    ).encode()
    assert parse_rejected_optional_fields(body) == {
        "diagnostics.cpu_temp_max_c",
        "diagnostics.net_resources",
        "deploy_mode",
        "admin_jobs",
    }

    # Sequential 422s across 2 retries:
    # Attempt 1: diagnostics.cpu_temp_max_c extra_forbidden -> stripped while keeping other diag.
    # Attempt 2 (retry 1): deploy_mode.phase literal_error -> deploy_mode stripped.
    # Attempt 3 (retry 2): accepted (204).
    seen_payloads: list[dict[str, object]] = []

    def sequential_sender(payload: dict[str, object]) -> IngestResponse:
        seen_payloads.append(payload)
        diag = payload.get("diagnostics")
        if isinstance(diag, dict) and "cpu_temp_max_c" in diag:
            return IngestResponse(
                status=422,
                body=json.dumps(
                    {
                        "detail": [
                            {
                                "type": "extra_forbidden",
                                "loc": ["diagnostics", "cpu_temp_max_c"],
                            }
                        ]
                    }
                ).encode(),
            )
        if "deploy_mode" in payload:
            return IngestResponse(
                status=422,
                body=json.dumps(
                    {
                        "detail": [
                            {
                                "type": "literal_error",
                                "loc": ["deploy_mode", "phase"],
                            }
                        ]
                    }
                ).encode(),
            )
        return IngestResponse(status=204)

    filt = IngestFieldFilter(cooldown_s=EXTRA_FORBIDDEN_COOLDOWN_S)
    sample: dict[str, object] = {
        "cpu_pct": 25.0,
        "diagnostics": {"cpu_on_pct": 20.0, "cpu_temp_max_c": 71.5},
        "deploy_mode": {"phase": "resetting", "updated_at": 1_800_000_000.0},
    }
    assert send_sample(sequential_sender, sample, filt, now_mono=50.0) == 204
    assert len(seen_payloads) == 3
    # Original sample dict was not mutated.
    assert "cpu_temp_max_c" in cast("dict[str, object]", sample["diagnostics"])
    assert "deploy_mode" in sample
    # Final accepted payload kept diagnostics.cpu_on_pct while stripping the rejected leaf & block.
    assert seen_payloads[2] == {"cpu_pct": 25.0, "diagnostics": {"cpu_on_pct": 20.0}}
    assert filt.active == frozenset({"diagnostics.cpu_temp_max_c", "deploy_mode"})

    # Persistent 422 after 2 retries stops retrying and logs a clear warning.
    persistent_calls = 0

    def always_422(payload: dict[str, object]) -> tuple[int, bytes]:
        nonlocal persistent_calls
        persistent_calls += 1
        for key in ("btrfs_layers", "disk_janitor", "fleet"):
            if key in payload:
                return 422, json.dumps(
                    {"detail": [{"type": "extra_forbidden", "loc": [key]}]}
                ).encode()
        return 422, b'{"detail":[{"type":"less_than_equal","loc":["cpu_pct"]}]}'

    capsys.readouterr()
    persistent_filter = IngestFieldFilter(cooldown_s=EXTRA_FORBIDDEN_COOLDOWN_S)
    persistent_sample: dict[str, object] = {
        "cpu_pct": 120.0,
        "btrfs_layers": {},
        "disk_janitor": {},
        "fleet": {},
    }
    assert send_sample(always_422, persistent_sample, persistent_filter, now_mono=10.0) == 422
    # 1 initial attempt + 2 retries = 3 total calls (stops before stripping 3rd field).
    assert persistent_calls == 3
    stderr = capsys.readouterr().err
    assert "warning: ingest still returned 422 after 2 retry(s)" in stderr
    assert "fleet" in stderr


_HOT_SAMPLE: dict[str, object] = {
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
    "uptime_s": 3600.5,
    "gh_runner_slots": 0,
    "gh_jobs_running": 6,
    "gh_jobs_updated_at": 1_795_580_099.5,
    "diagnostics": {
        "cpu_on_pct": 42.5,
        "cpu_steal_pct": 0.0,
        "procs_running": 8,
        "cpu_power_w": 190.25,
        "jobs_ci_running": 6,
        "psi_io_some_pct": 3.5,
        "disk_flush_iops": 12.0,
        "vm": {"dirty_bytes": 123_456_789_012, "dirty_mode": "bytes", "pswpout_ps": 1.5},
        "io_stalls": {
            "source": "stack",
            "samples": 10,
            "d_threads_avg": 1.25,
            "d_threads_max": 3,
            "categories": {"fsync": 0.5, "btrfs_tx_commit": 0.25},
            "top_offenders": [
                {"comm": "rustc", "category": "btrfs_tx_commit", "d_threads_avg": 0.25}
            ],
        },
        "stack_stalls": {
            "source": "ebpf",
            "categories": {"fsync": 10, "other": 3},
            "cgroups": [
                {"id": "18446744073709551615", "name": "dyn-1.scope", "categories": {"fsync": 4}}
            ],
        },
        "devices": {
            "nvme0n1": {"busy_pct": 15.25, "queue_depth": 2.125, "read_bps": 0.0, "write_bps": 2e6},
            "sda": {"busy_pct": 1.0, "queue_depth": 0.0, "read_bps": 0.0, "write_bps": 4096.0},
        },
        "net_resources": [
            {"resource": "deb.debian.org", "rx_bps": 12.5, "cached_bps": 0.0, "source": "apt-cache"}
        ],
    },
    "gh_lanes": [
        {"name": "ci", "max": 6, "busy": 5, "seed_mode": "warm", "seed_compile_s": 42},
        {"name": "attest", "max": 2, "busy": 0},
    ],
}


_POWER: dict[str, object] = {
    "observed_at": 1_795_580_090.0,
    "profile": "balanced",
    "cpu_power_w": 181.5,
    "socket_watts": [90.5, 91.0],
    "governor": "schedutil",
    "boost_enabled": False,
    "policy_drift": True,
}


_FLEET: dict[str, object] = {
    "drain": {"owner": "operator", "reason": "maintenance", "expires_at": 1_795_580_220},
    "deploy": {"step": "draining", "ref": "309abc"},
}


def _busy_sample() -> dict[str, object]:
    """A steady-state Dell tick: a small hot sample and the cold blocks at their real sizes."""
    return {
        **_HOT_SAMPLE,
        "fleet": _FLEET,
        "power": _POWER,
        "btrfs_layers": {"observed_at": 1_795_580_000.0, "layers": {"delta_uppers": "x" * 900}},
        # About 14 KB and 17 KB, as the Dells report them.
        "disk_janitor": {"observed_at": 1_795_580_000.0, "warnings": ["w" * 100] * 135},
        "dispatcher_telemetry": {"observed_at": 1_795_580_000.0, "holds": ["h" * 100] * 165},
    }


def _wire_bytes(values: dict[str, object]) -> int:
    return len(json.dumps(values).encode())


def test_cold_gate_omits_unchanged_blocks_after_the_first_acknowledged_tick() -> None:
    gate = agent_mod.ColdTelemetryGate()
    sample = _busy_sample()
    cold = ("disk_janitor", "dispatcher_telemetry", "fleet", "btrfs_layers", "power")

    first = gate.apply(sample, 100.0)
    assert first == sample
    # Not acknowledged yet: the server may not hold the blocks, so they travel again.
    assert gate.apply(sample, 105.0) == sample
    gate.settle(204, 105.0)

    steady = gate.apply(_busy_sample(), 110.0)
    assert not set(cold) & set(steady)
    assert steady == {name: value for name, value in sample.items() if name not in cold}
    # The hot sample, the runner lanes and the diagnostics still travel on every tick.
    assert steady["gh_lanes"] == sample["gh_lanes"]
    assert _wire_bytes(steady) <= 0.3 * _wire_bytes(first)
    # The input is never modified: the caller's sample keeps its blocks.
    assert set(cold) <= set(sample)


def test_cold_gate_resends_a_block_when_its_content_changes() -> None:
    gate = agent_mod.ColdTelemetryGate()
    gate.apply(_busy_sample(), 100.0)
    gate.settle(204, 100.0)

    changed = _busy_sample()
    changed["power"] = {**_POWER, "cpu_power_w": 150.0}
    sent = gate.apply(changed, 105.0)
    assert sent["power"] == changed["power"]
    assert "disk_janitor" not in sent
    gate.settle(204, 105.0)
    assert "power" not in gate.apply(changed, 110.0)
    gate.settle(204, 110.0)

    # A block that went away and came back is sent, even with the content it had before.
    without = {name: value for name, value in changed.items() if name != "fleet"}
    assert "fleet" not in gate.apply(without, 115.0)
    gate.settle(204, 115.0)
    assert gate.apply(changed, 120.0)["fleet"] == _FLEET


@pytest.mark.parametrize("status", [0, 400, 401, 413, 422, 429, 500, 503])
def test_cold_gate_resends_everything_after_an_ingest_error(status: int) -> None:
    gate = agent_mod.ColdTelemetryGate()
    sample = _busy_sample()
    gate.apply(sample, 100.0)
    gate.settle(204, 100.0)
    assert "disk_janitor" not in gate.apply(sample, 105.0)

    gate.settle(status, 105.0)
    assert gate.apply(sample, 110.0) == sample
    gate.settle(204, 110.0)
    assert "disk_janitor" not in gate.apply(sample, 115.0)


def test_cold_gate_resends_everything_every_resync_interval() -> None:
    gate = agent_mod.ColdTelemetryGate()
    assert agent_mod.COLD_RESYNC_S == 60.0
    sample = _busy_sample()
    gate.apply(sample, 100.0)
    gate.settle(204, 100.0)
    for now in (105.0, 130.0, 159.9):
        assert "dispatcher_telemetry" not in gate.apply(sample, now)
        gate.settle(204, now)

    assert gate.apply(sample, 160.0) == sample
    gate.settle(204, 160.0)
    assert "dispatcher_telemetry" not in gate.apply(sample, 219.9)
    gate.settle(204, 219.9)
    assert gate.apply(sample, 220.0) == sample


def test_cold_gate_resends_everything_when_the_server_build_changes() -> None:
    gate = agent_mod.ColdTelemetryGate()
    sample = _busy_sample()
    gate.apply(sample, 100.0)
    gate.settle(204, 100.0, "build-a")
    assert "power" not in gate.apply(sample, 105.0)
    # A server without the header says nothing about its build.
    gate.settle(204, 105.0, None)
    assert "power" not in gate.apply(sample, 110.0)

    # The new build answered a sample without cold blocks, so it holds none of them.
    gate.settle(204, 110.0, "build-b")
    assert gate.apply(sample, 115.0) == sample
    gate.settle(204, 115.0, "build-b")
    assert "power" not in gate.apply(sample, 120.0)


_PB_SCALAR_KINDS = {
    FieldDescriptor.TYPE_FLOAT: "float",
    FieldDescriptor.TYPE_DOUBLE: "double",
    FieldDescriptor.TYPE_UINT32: "uint32",
    FieldDescriptor.TYPE_UINT64: "uint64",
    FieldDescriptor.TYPE_INT64: "int64",
    FieldDescriptor.TYPE_BOOL: "bool",
    FieldDescriptor.TYPE_STRING: "string",
    FieldDescriptor.TYPE_BYTES: "bytes",
    FieldDescriptor.TYPE_FIXED64: "fixed64",
}


_PB_HASH_FIELDS = ("content_hash", "hardware_hash")


if typing.TYPE_CHECKING:
    from google.protobuf.internal.containers import RepeatedCompositeFieldContainer
    from google.protobuf.message import Message


def _pb_child(message: Message, name: str) -> Message:
    return cast("Message", getattr(message, name))


def test_agent_schema_table_matches_the_generated_bindings_field_for_field() -> None:
    messages: dict[str, tuple[agent_mod.PbField, ...]] = {}
    enums: dict[str, dict[str, int]] = {}

    def walk(message: type[Message]) -> None:
        descriptor = message.DESCRIPTOR
        if descriptor.name in messages:
            return
        fields: list[agent_mod.PbField] = []
        children: list[type[Message]] = []
        for field in descriptor.fields:
            if field.message_type is not None:
                kind = field.message_type.name
                children.append(cast("type[Message]", getattr(pb, kind)))
            elif field.enum_type is not None:
                kind = field.enum_type.name
                prefix = field.enum_type.values_by_number[0].name.removesuffix("UNSPECIFIED")
                enums[kind] = {
                    value.name.removeprefix(prefix): value.number
                    for value in field.enum_type.values
                    if value.number
                }
            else:
                kind = _PB_SCALAR_KINDS[field.type]
            scalar_presence = field.has_presence and field.message_type is None
            label = "*" if field.is_repeated else "?" if scalar_presence else ""
            fields.append(agent_mod.PbField(field.name, field.number, kind, label))
        messages[descriptor.name] = tuple(fields)
        for child in children:
            walk(child)

    walk(pb.IngestEnvelope)
    assert messages == agent_mod.PB_MESSAGES
    assert enums == agent_mod.PB_ENUM_NUMBERS


def _scalar_value(name: str, field_type: int, number: int) -> object:
    """A value of the field's type that differs from its default and from its neighbours'."""
    by_type: dict[int, object] = {
        FieldDescriptor.TYPE_FLOAT: number + 0.25,
        FieldDescriptor.TYPE_DOUBLE: number + 0.25,
        FieldDescriptor.TYPE_BOOL: True,
        FieldDescriptor.TYPE_STRING: f"{name}{number}",
        FieldDescriptor.TYPE_BYTES: f'{{"k":{number}}}'.encode(),
    }
    return by_type.get(field_type, number)


def _populate(message: Message, seed: int) -> None:
    """Set every field of ``message``, and of the messages below it, to a value of its own."""
    for field in message.DESCRIPTOR.fields:
        name, number = field.name, seed + field.number
        if name in _PB_HASH_FIELDS or name == "ts_ms":
            continue  # The agent computes the hashes; the server stamps the time.
        if field.message_type is None:
            if field.is_repeated:
                cast("list[float]", getattr(message, name)).extend([number + 0.5, number + 1.5])
            elif field.enum_type is not None:
                setattr(message, name, 1 + number % (len(field.enum_type.values) - 1))
            else:
                setattr(message, name, _scalar_value(name, field.type, number))
        elif field.is_repeated:
            container = cast("RepeatedCompositeFieldContainer[Message]", getattr(message, name))
            for index in range(2):
                _populate(container.add(), number + 10 * index)
        else:
            child = _pb_child(message, name)
            child.SetInParent()
            _populate(child, number)


def _without_hashes(envelope: pb.IngestEnvelope) -> pb.IngestEnvelope:
    """``envelope`` without its content hashes, after checking that every block has one."""
    out = pb.IngestEnvelope()
    out.CopyFrom(envelope)
    assert out.hardware_hash
    out.ClearField("hardware_hash")
    for field in out.DESCRIPTOR.fields:
        if field.message_type is not None and "content_hash" in field.message_type.fields_by_name:
            block = _pb_child(out, field.name)
            assert cast("int", getattr(block, "content_hash")), field.name  # noqa: B009
            block.ClearField("content_hash")
    return out


def test_agent_envelope_encoder_round_trips_every_field_of_the_schema() -> None:
    expected = pb.IngestEnvelope()
    _populate(expected, 1)
    # Every field of every message an envelope holds is set, so none escapes the comparison.
    assert expected.sample.diagnostics.stack_stalls.cgroups[1].categories.other
    assert expected.power_status.status.socket_watts

    values = envelope_values(expected.SerializeToString())
    encoded = agent_mod.encode_ingest_envelope(values)

    decoded = pb.IngestEnvelope.FromString(encoded)
    assert _without_hashes(decoded) == expected
    # The server reads back exactly the sample the agent encoded.
    assert envelope_values(encoded) == values


_ENVELOPE_SAMPLE: dict[str, object] = {
    **_HOT_SAMPLE,
    "power": _POWER,
    "fleet": _FLEET,
    "hardware": {"cpu": {"model": "EPYC"}},
}


def test_agent_envelope_encoder_decodes_with_the_generated_bindings() -> None:
    envelope = pb.IngestEnvelope.FromString(agent_mod.encode_ingest_envelope(_ENVELOPE_SAMPLE))

    sample = envelope.sample
    assert sample.ts_ms == 0
    assert (sample.cpu_pct, sample.cpu_count, sample.uptime_s) == (42.5, 64, 3600.5)
    assert sample.mem_total_bytes == 128 * 2**30
    # An optional field keeps a zero; a field that is None stays unset.
    assert sample.HasField("gh_runner_slots")
    assert sample.gh_runner_slots == 0
    assert not sample.HasField("gh_runner_slots_updated_at")
    assert sample.gh_jobs_updated_at == 1_795_580_099.5
    diagnostics = sample.diagnostics
    assert diagnostics.cpu.cpu_on_pct == 42.5
    assert diagnostics.cpu.HasField("cpu_steal_pct")
    assert not diagnostics.cpu.HasField("cpu_user_pct")
    assert diagnostics.cpu.procs_running == 8
    assert diagnostics.power.cpu_power_w == 190.25
    assert diagnostics.jobs.ci_running == 6
    assert diagnostics.psi.io_some_pct == 3.5
    assert diagnostics.disk.flush_iops == 12.0
    assert diagnostics.vm.dirty_bytes == 123_456_789_012
    assert diagnostics.vm.dirty_mode == pb.DIRTY_MODE_BYTES
    assert diagnostics.io_stalls.source == pb.IO_STALL_SOURCE_STACK
    assert diagnostics.io_stalls.categories.btrfs_tx_commit == 0.25
    assert diagnostics.io_stalls.top_offenders[0].category == pb.IO_STALL_CATEGORY_BTRFS_TX_COMMIT
    assert diagnostics.stack_stalls.cgroups[0].cgroup_id == 2**64 - 1
    assert diagnostics.stack_stalls.cgroups[0].categories.fsync == 4
    assert [disk.device for disk in diagnostics.disks] == ["nvme0n1", "sda"]
    assert diagnostics.disks[0].write_bps == 2e6
    assert not diagnostics.disks[0].HasField("await_ms")
    assert diagnostics.net_resources.resources[0].source == pb.NETWORK_RESOURCE_SOURCE_APT_CACHE


def test_agent_envelope_encoder_carries_the_cold_blocks() -> None:
    envelope = pb.IngestEnvelope.FromString(agent_mod.encode_ingest_envelope(_ENVELOPE_SAMPLE))
    lanes = envelope.gh_lanes.lanes.lanes
    assert [(lane.name, lane.max_slots, lane.busy) for lane in lanes] == [
        ("ci", 6, 5),
        ("attest", 2, 0),
    ]
    assert lanes[0].seed_mode == pb.SEED_MODE_WARM
    assert not lanes[1].HasField("seed_mode")
    power = envelope.power_status.status
    assert power.profile == pb.POWER_PROFILE_BALANCED
    assert list(power.socket_watts) == [90.5, 91.0]
    assert power.HasField("boost_enabled")
    assert not power.boost_enabled
    assert power.policy_drift
    assert json.loads(envelope.fleet.json) == _FLEET
    assert json.loads(envelope.hardware_json) == {"cpu": {"model": "EPYC"}}
    assert envelope.fleet.content_hash == int.from_bytes(
        agent_mod.content_digest(agent_mod.canonical_json(_FLEET)), "little"
    )
    # A block that the sample does not carry is absent, and an empty list is not None.
    assert not envelope.HasField("disk_janitor")
    empty = pb.IngestEnvelope.FromString(
        agent_mod.encode_ingest_envelope({**_HOT_SAMPLE, "gh_lanes": []})
    )
    assert empty.gh_lanes.HasField("lanes")
    assert not empty.gh_lanes.lanes.lanes
    assert not empty.HasField("power_status")

    # The server maps the envelope back onto the sample the legacy endpoint validates.
    decoded = envelope_values(envelope.SerializeToString())
    assert decoded.pop("hardware") == {"cpu": {"model": "EPYC"}}
    hot = {name: value for name, value in _ENVELOPE_SAMPLE.items() if name != "hardware"}
    assert IngestSample.model_validate(decoded) == IngestSample.model_validate(hot)


@typing.final
class _Transport:
    """Stands in for the HTTPS POST: answers each URL with the status the test set."""

    def __init__(self, v2_status: int = 204) -> None:
        self.v2_status = v2_status
        self.json_status = 204
        self.build: str | None = "build-a"
        self.calls: list[tuple[str, str, bytes]] = []

    def __call__(
        self, url: str, token: str, body: bytes, content_type: str, host: str | None
    ) -> IngestResponse:
        assert (token, host) == ("secret", "dell-jw22zc3")
        self.calls.append((url, content_type, body))
        if self.json_status == 0:
            raise OSError
        v2 = url.endswith("/api/v2/ingest")
        return IngestResponse(status=self.v2_status if v2 else self.json_status, build=self.build)

    def bodies(self) -> list[dict[str, object]]:
        return [cast("dict[str, object]", json.loads(body)) for _, _, body in self.calls]


_INGEST_URL = "https://forge-ci.example/api/ingest"


def _sender(transport: _Transport, ingest_format: str = "json") -> agent_mod.IngestSender:
    return agent_mod.IngestSender(
        _INGEST_URL, "secret", "dell-jw22zc3", ingest_format=ingest_format, transport=transport
    )


def test_ingest_sender_posts_json_unless_protobuf_is_asked_for() -> None:
    transport = _Transport()
    sender = _sender(transport)
    assert not sender.protobuf
    assert sender(dict(_HOT_SAMPLE)).status == 204
    assert sender.build == "build-a"
    assert transport.calls == [(_INGEST_URL, "application/json", json.dumps(_HOT_SAMPLE).encode())]

    transport = _Transport()
    sender = _sender(transport, "protobuf")
    assert sender.protobuf
    assert sender(dict(_HOT_SAMPLE)).status == 204
    ((url, content_type, body),) = transport.calls
    assert url == "https://forge-ci.example/api/v2/ingest"
    assert content_type == "application/x-protobuf"
    assert body == agent_mod.encode_ingest_envelope(_HOT_SAMPLE)
    assert len(body) < len(json.dumps(_HOT_SAMPLE)) / 2

    assert agent_mod.ingest_v2_url("https://h.example:8443/base/api/ingest?x=1") == (
        "https://h.example:8443/base/api/v2/ingest?x=1"
    )
    assert agent_mod.ingest_v2_url("https://h.example/elsewhere") is None
    assert agent_mod.build_sender(_INGEST_URL, "secret", None, "msgpack") is None
    built = agent_mod.build_sender(_INGEST_URL, "secret", None, " Protobuf ")
    assert built is not None
    assert built.protobuf


@pytest.mark.parametrize("status", [404, 415])
def test_ingest_sender_falls_back_to_json_when_the_server_lacks_protobuf(status: int) -> None:
    transport = _Transport(v2_status=status)
    sender = _sender(transport, "protobuf")

    assert sender(dict(_HOT_SAMPLE)).status == 204
    # The same sample went out again as JSON, within the same tick.
    assert [(url.rsplit("/api/", 1)[1], kind) for url, kind, _ in transport.calls] == [
        ("v2/ingest", "application/x-protobuf"),
        ("ingest", "application/json"),
    ]
    assert json.loads(transport.calls[1][2]) == _HOT_SAMPLE
    assert not sender.protobuf
    assert sender(dict(_HOT_SAMPLE)).status == 204
    assert len(transport.calls) == 3
    assert transport.calls[2][1] == "application/json"


def test_ingest_sender_keeps_protobuf_through_other_errors() -> None:
    transport = _Transport(v2_status=503)
    sender = _sender(transport, "protobuf")
    assert sender(dict(_HOT_SAMPLE)).status == 503
    assert sender.protobuf
    assert len(transport.calls) == 1

    # A sample the encoder cannot express still arrives, as JSON.
    broken = {**_HOT_SAMPLE, "cpu_count": "many"}
    assert sender(broken).status == 204
    assert not sender.protobuf
    assert json.loads(transport.calls[-1][2]) == broken


def test_push_sample_gates_cold_blocks_on_the_server_acknowledgement() -> None:
    transport = _Transport()
    sender = _sender(transport)
    gate = agent_mod.ColdTelemetryGate()
    filt = IngestFieldFilter()
    sample = _busy_sample()

    assert agent_mod.push_sample(sender, gate, filt, sample) == 204
    assert agent_mod.push_sample(sender, gate, filt, sample) == 204
    transport.json_status = 500
    assert agent_mod.push_sample(sender, gate, filt, sample) == 500
    transport.json_status = 0
    assert agent_mod.push_sample(sender, gate, filt, sample) == 0
    transport.json_status = 204
    assert agent_mod.push_sample(sender, gate, filt, sample) == 204
    assert agent_mod.push_sample(sender, gate, filt, sample) == 204
    transport.build = "build-b"
    assert agent_mod.push_sample(sender, gate, filt, sample) == 204
    assert agent_mod.push_sample(sender, gate, filt, sample) == 204

    # Full, hot, hot (rejected), full (unreachable), full, hot, hot (new build), full.
    assert ["disk_janitor" in body for body in transport.bodies()] == [
        True,
        False,
        False,
        True,
        True,
        False,
        False,
        True,
    ]
    assert transport.bodies()[0] == sample


def test_agent_imports_only_the_standard_library() -> None:
    agent_path = Path(agent_mod.__file__ or "")
    pkg_dir = agent_path.with_name("forge_metrics")
    pkg_files = sorted(pkg_dir.glob("*.py"))
    assert pkg_files
    targets: list[tuple[Path, frozenset[str]]] = [
        (agent_path, frozenset({"_env", "forge_metrics", "remote_gates_snapshot"})),
        (agent_path.with_name("remote_gates_snapshot.py"), frozenset({"_env"})),
        (agent_path.with_name("_env.py"), frozenset[str]()),
        *[
            (mod_path, frozenset({"_env", "forge_metrics", "remote_gates_snapshot"}))
            for mod_path in pkg_files
        ],
    ]
    for path, allowed_local in targets:
        source = path.read_text(encoding="utf-8")
        imported: set[str] = set()
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.Import):
                imported.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                assert node.level == 0
                imported.add((node.module or "").split(".")[0])
        assert imported
        assert imported <= (sys.stdlib_module_names | allowed_local)


def test_ingest_field_filter_keys_suppression_on_forge_build_and_resets_on_deploy() -> None:
    seen: list[set[str]] = []
    status_422_count = 0
    current_build = "build-a"

    def sender(payload: dict[str, object]) -> IngestResponse:
        nonlocal status_422_count
        seen.append(set(payload))
        if current_build == "build-a" and "mem_guard" in payload:
            status_422_count += 1
            detail = [{"type": "extra_forbidden", "loc": ["mem_guard"]}]
            return IngestResponse(
                status=422,
                body=json.dumps({"detail": detail}).encode(),
                build=current_build,
            )
        return IngestResponse(status=204, build=current_build)

    filt = IngestFieldFilter(cooldown_s=EXTRA_FORBIDDEN_COOLDOWN_S)
    sample: dict[str, object] = {
        "cpu_pct": 15.0,
        "mem_guard": {"level": "normal"},
    }

    # Initial 422 on build-a strips mem_guard and retries -> 204.
    assert send_sample(sender, sample, filt, now_mono=100.0) == 204
    assert status_422_count == 1
    assert seen == [{"cpu_pct", "mem_guard"}, {"cpu_pct"}]
    assert filt.active == frozenset({"mem_guard"})

    # Past 301s and well past 3600s with constant X-Forge-Build: build-a -> zero duplicate 422s.
    assert send_sample(sender, sample, filt, now_mono=401.0) == 204
    assert send_sample(sender, sample, filt, now_mono=10_000.0) == 204
    assert status_422_count == 1
    assert seen[-2:] == [{"cpu_pct"}, {"cpu_pct"}]
    assert filt.active == frozenset({"mem_guard"})

    # Backend deploys build-b: observing build-b immediately clears suppression.
    current_build = "build-b"
    assert send_sample(sender, sample, filt, now_mono=10_005.0) == 204
    assert filt.active == frozenset()

    # Very next sample immediately sends mem_guard to build-b and succeeds.
    assert send_sample(sender, sample, filt, now_mono=10_010.0) == 204
    assert status_422_count == 1
    assert seen[-1] == {"cpu_pct", "mem_guard"}
    assert filt.active == frozenset()


def test_push_sample_422_build_filter_end_to_end_with_ingest_sender() -> None:
    transport_build = "build-a"
    rejects = 0
    seen: list[set[str]] = []

    def fake_transport(
        _url: str, _token: str, body: bytes, _content_type: str, _host: str | None
    ) -> IngestResponse:
        nonlocal rejects
        payload = cast("dict[str, object]", json.loads(body))
        seen.append(set(payload))
        if transport_build == "build-a" and "mem_guard" in payload:
            rejects += 1
            detail = [{"type": "extra_forbidden", "loc": ["mem_guard"]}]
            return IngestResponse(
                status=422,
                body=json.dumps({"detail": detail}).encode(),
                build=transport_build,
            )
        return IngestResponse(status=204, build=transport_build)

    sender = agent_mod.IngestSender(
        _INGEST_URL,
        "secret",
        "dell-jw22zc3",
        transport=fake_transport,
    )
    gate = agent_mod.ColdTelemetryGate()
    filt = IngestFieldFilter()
    sample: dict[str, object] = {**_HOT_SAMPLE, "mem_guard": {"level": "normal"}}

    assert agent_mod.push_sample(sender, gate, filt, sample) == 204
    assert rejects == 1
    assert filt.active == frozenset({"mem_guard"})
    assert sender.build == "build-a"

    # Next tick on same build omits mem_guard cleanly.
    assert agent_mod.push_sample(sender, gate, filt, sample) == 204
    assert rejects == 1
    assert "mem_guard" not in seen[-1]

    # Backend deploys build-b: filter clears immediately on observing build-b,
    # and the following tick includes mem_guard.
    transport_build = "build-b"
    assert agent_mod.push_sample(sender, gate, filt, sample) == 204
    assert filt.active == frozenset()
    assert agent_mod.push_sample(sender, gate, filt, sample) == 204
    assert "mem_guard" in seen[-1]
    assert rejects == 1


def test_ingest_field_filter_exponential_backoff_when_build_header_absent() -> None:
    seen: list[set[str]] = []
    accept_mem_guard = False

    def sender(payload: dict[str, object]) -> IngestResponse:
        seen.append(set(payload))
        if not accept_mem_guard and "mem_guard" in payload:
            detail = [{"type": "extra_forbidden", "loc": ["mem_guard"]}]
            return IngestResponse(
                status=422, body=json.dumps({"detail": detail}).encode(), build=""
            )
        return IngestResponse(status=204, build=None)

    filt = IngestFieldFilter(cooldown_s=300.0)
    sample: dict[str, object] = {"cpu_pct": 10.0, "mem_guard": {"level": "normal"}}

    # 1st rejection -> 300s backoff.
    t = 100.0
    assert send_sample(sender, sample, filt, now_mono=t) == 204
    assert len(seen) == 2
    assert send_sample(sender, sample, filt, now_mono=t + 299.0) == 204
    assert seen[-1] == {"cpu_pct"}

    # 2nd rejection at +300s -> 600s backoff.
    t += 300.0
    assert send_sample(sender, sample, filt, now_mono=t) == 204
    assert seen[-2] == {"cpu_pct", "mem_guard"}
    assert seen[-1] == {"cpu_pct"}
    assert send_sample(sender, sample, filt, now_mono=t + 599.0) == 204
    assert seen[-1] == {"cpu_pct"}

    # 3rd rejection at +600s -> 1200s backoff.
    t += 600.0
    assert send_sample(sender, sample, filt, now_mono=t) == 204
    assert seen[-2] == {"cpu_pct", "mem_guard"}
    assert send_sample(sender, sample, filt, now_mono=t + 1199.0) == 204
    assert seen[-1] == {"cpu_pct"}

    # 4th rejection at +1200s -> 2400s backoff.
    t += 1200.0
    assert send_sample(sender, sample, filt, now_mono=t) == 204
    assert seen[-2] == {"cpu_pct", "mem_guard"}
    assert send_sample(sender, sample, filt, now_mono=t + 2399.0) == 204
    assert seen[-1] == {"cpu_pct"}

    # 5th rejection at +2400s -> capped at 3600s backoff.
    t += 2400.0
    assert send_sample(sender, sample, filt, now_mono=t) == 204
    assert seen[-2] == {"cpu_pct", "mem_guard"}
    assert send_sample(sender, sample, filt, now_mono=t + 3599.0) == 204
    assert seen[-1] == {"cpu_pct"}

    # 6th attempt at +3600s re-probes and succeeds when backend accepts it.
    accept_mem_guard = True
    t += 3600.0
    assert send_sample(sender, sample, filt, now_mono=t) == 204
    assert seen[-1] == {"cpu_pct", "mem_guard"}
    assert filt.active == frozenset()


def test_push_sample_logs_connection_error_class_without_leaking_secrets(
    capsys: pytest.CaptureFixture[str],
) -> None:
    def failing_transport(
        _url: str, _token: str, _body: bytes, _content_type: str, _host: str | None
    ) -> IngestResponse:
        msg = "Bearer super-secret-token-xyz response_body=sensitive-data"
        raise TimeoutError(msg)

    sender = agent_mod.IngestSender(
        _INGEST_URL,
        "super-secret-token-xyz",
        "dell-jw22zc3",
        transport=failing_transport,
    )
    gate = agent_mod.ColdTelemetryGate()
    filt = IngestFieldFilter()

    capsys.readouterr()
    assert agent_mod.push_sample(sender, gate, filt, _busy_sample()) == 0
    stderr = capsys.readouterr().err
    assert "TimeoutError" in stderr
    assert "super-secret-token-xyz" not in stderr
    assert "Bearer" not in stderr
    assert "sensitive-data" not in stderr
