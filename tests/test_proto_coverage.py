"""schemas/telemetry.proto covers every field of the legacy JSON telemetry models.

The mapping is the one documented at the top of the schema. A field added to one of these
Pydantic models fails here until the schema carries it too.
"""

from __future__ import annotations

from enum import Enum
from typing import TYPE_CHECKING, cast, get_args

from forge_dash import models, operating_hours
from forge_dash.generated import telemetry_pb2

if TYPE_CHECKING:
    from google.protobuf.message import Message
    from pydantic import BaseModel

_NESTED_DIAGNOSTICS = {
    "vm": "vm",
    "io_stalls": "io_stalls",
    "stack_stalls": "stack_stalls",
    "devices": "disks",
    "net_resources": "net_resources",
}
# IngestSample fields outside SamplePoint, by their IngestEnvelope field.
_COLD_FIELDS = {
    "hardware": "hardware_json",
    "power": "power_status",
    "gh_lanes": "gh_lanes",
    "attestation": "attestation",
    "admin_jobs": "admin_jobs",
    "fleet": "fleet",
    "btrfs_layers": "btrfs_layers",
    "disk_janitor": "disk_janitor",
    "deploy_mode": "deploy_mode",
    "deploy_status": "deploy_status",
    "dispatcher_telemetry": "dispatcher_telemetry",
    "ram_layer": "ram_layer",
    "janitor": "janitor",
    "mem_guard": "mem_guard",
}


def _proto_fields(message: type[Message]) -> list[str]:
    return [field.name for field in message.DESCRIPTOR.fields]


def _model_fields(model: type[BaseModel]) -> list[str]:
    return list(model.model_fields)


def _literals(alias: object) -> tuple[str, ...]:
    if isinstance(alias, type) and issubclass(alias, Enum):
        return tuple(cast("str", member.value) for member in alias)
    return cast("tuple[str, ...]", get_args(alias))


def _diagnostics_scalars() -> list[str]:
    return [name for name in _model_fields(models.Diagnostics) if name not in _NESTED_DIAGNOSTICS]


def test_field_for_field_messages_match_their_models() -> None:
    pairs: tuple[tuple[type[BaseModel], type[Message], dict[str, str]], ...] = (
        (models.VmDiagnostics, telemetry_pb2.VmDiagnostics, {}),
        (models.IoStallCategories, telemetry_pb2.IoStallAverages, {}),
        (models.IoStallOffender, telemetry_pb2.IoStallOffender, {}),
        (models.IoStallDiagnostics, telemetry_pb2.IoStallDiagnostics, {}),
        (models.StackStallCategories, telemetry_pb2.StackStallCounts, {}),
        (models.CgroupStackStalls, telemetry_pb2.CgroupStackStall, {"id": "cgroup_id"}),
        (models.StackStallDiagnostics, telemetry_pb2.StackStallDiagnostics, {}),
        (models.NetworkResource, telemetry_pb2.NetworkResourcePoint, {}),
        (models.HostPowerStatus, telemetry_pb2.PowerStatus, {}),
        (models.RunnerLane, telemetry_pb2.RunnerLane, {"max": "max_slots"}),
    )
    for model, message, renamed in pairs:
        expected = [renamed.get(name, name) for name in _model_fields(model)]
        assert _proto_fields(message) == expected, model.__name__


def test_disk_point_is_the_device_name_plus_disk_diagnostics() -> None:
    expected = ["device", *_model_fields(models.DiskDiagnostics)]
    assert _proto_fields(telemetry_pb2.DiskPoint) == expected
    # The columnar series has one column per numeric field; is_virtual is constant.
    assert _proto_fields(telemetry_pb2.DeviceColumnSeries) == expected


def test_diagnostics_scalars_are_split_over_the_sub_messages() -> None:
    carried = [
        *_proto_fields(telemetry_pb2.CpuDiagnostics),
        *(f"psi_{name}" for name in _proto_fields(telemetry_pb2.PsiDiagnostics)),
        *_proto_fields(telemetry_pb2.PowerPoint),
        *(f"jobs_{name}" for name in _proto_fields(telemetry_pb2.JobCounts)),
        *(f"disk_{name}" for name in _proto_fields(telemetry_pb2.DiskTotals)),
    ]
    assert sorted(carried) == sorted(_diagnostics_scalars())
    assert _proto_fields(telemetry_pb2.Diagnostics) == [
        "cpu",
        "psi",
        "power",
        "jobs",
        "disk",
        *_NESTED_DIAGNOSTICS.values(),
    ]


def test_diag_metric_ids_name_every_scalar_diagnostic() -> None:
    ids = dict(telemetry_pb2.DiagMetricId.items())
    prefix = "DIAG_METRIC_ID_"
    expected = {f"{prefix}UNSPECIFIED": 0}
    for number, name in enumerate(_diagnostics_scalars(), start=1):
        expected[f"{prefix}{name.upper()}"] = number
    for number, name in enumerate(_model_fields(models.VmDiagnostics), start=64):
        expected[f"{prefix}VM_{name.upper()}"] = number
    assert ids == expected


def test_ingest_sample_is_the_sample_point_plus_cold_blocks() -> None:
    hot = [name for name in _model_fields(models.IngestSample) if name not in _COLD_FIELDS]
    sample = _proto_fields(telemetry_pb2.SamplePoint)
    assert sample[0] == "ts_ms"
    assert sorted(sample[1:]) == sorted(hot)
    assert sample[1:15] == list(models.METRIC_FIELDS)
    envelope = _proto_fields(telemetry_pb2.IngestEnvelope)
    assert sorted(envelope) == sorted(["sample", "hardware_hash", *_COLD_FIELDS.values()])


def test_string_literals_have_an_enum_value_each() -> None:
    enums = {
        "DIRTY_MODE": (telemetry_pb2.DirtyMode, _literals(models.DirtyMode)),
        "IO_STALL_SOURCE": (telemetry_pb2.IoStallSource, _literals(models.IoStallSource)),
        "IO_STALL_CATEGORY": (
            telemetry_pb2.IoStallCategory,
            _literals(models.IoStallCategory),
        ),
        "STACK_STALL_SOURCE": (telemetry_pb2.StackStallSource, _literals(models.StackStallSource)),
        "NETWORK_RESOURCE_SOURCE": (
            telemetry_pb2.NetworkResourceSource,
            _literals(models.NetworkResourceSource),
        ),
        "POWER_PROFILE": (telemetry_pb2.PowerProfile, _literals(models.PowerProfile)),
        "SCHEDULE_STATE": (
            telemetry_pb2.ScheduleState,
            _literals(operating_hours.ScheduleState),
        ),
        "SEED_MODE": (telemetry_pb2.SeedMode, _literals(models.SeedMode)),
    }
    for prefix, (enum, literals) in enums.items():
        names = [f"{prefix}_{literal.upper().replace('-', '_')}" for literal in literals]
        assert enum.keys() == [f"{prefix}_UNSPECIFIED", *names]
        assert enum.values() == list(range(len(literals) + 1))
