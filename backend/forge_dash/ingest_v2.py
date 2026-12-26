"""Protobuf ingest behind ``POST /api/v2/ingest`` (forge-ci.com#231).

An agent may post a ``forge.telemetry.v1.IngestEnvelope`` in place of the JSON of
``/api/ingest``. The envelope is turned back into that JSON here, so both endpoints share
one validation (``IngestSample``) and one way into the store.

This is the inverse of the mapping that ``forge_dash.stream_v2`` applies and that the top of
``schemas/telemetry.proto`` documents:

* An ``optional`` field that is unset, and a sub-message that is absent, is None.
* An enum is its lower-cased value name without the enum's prefix; ``*_UNSPECIFIED`` is None.
* A ``float`` field holds float32, so a value comes back rounded to seven significant digits.
* A cold block without its payload (only ``content_hash``) is a block that the agent left out
  because it did not change: the store keeps the one it holds.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Final, cast

from google.protobuf.message import DecodeError

from forge_dash.generated import telemetry_pb2 as pb

if TYPE_CHECKING:
    from collections.abc import Iterable

    from google.protobuf.message import Message

# Proto fields whose Pydantic field has another name.
_MODEL_NAMES: Final = {"cgroup_id": "id", "max_slots": "max"}
# Diagnostics sub-messages that hold its scalar fields, and the prefix their names drop.
_DIAGNOSTIC_GROUPS: Final = (
    ("cpu", ""),
    ("psi", "psi_"),
    ("power", ""),
    ("jobs", "jobs_"),
    ("disk", "disk_"),
)
_DIAGNOSTIC_MESSAGES: Final = ("vm", "io_stalls", "stack_stalls", "net_resources")
# Messages that only keep an empty list apart from None.
_LIST_MESSAGES: Final = frozenset({"RunnerLaneList", "NetworkResourceList"})
# Enums whose literals are written with dashes ("apt-cache").
_DASHED_ENUMS: Final = frozenset({"NetworkResourceSource"})
# Model fields that hold a number as its decimal string.
_TEXT_NUMBERS: Final = frozenset({"cgroup_id"})
# IngestEnvelope blocks that carry the JSON of their IngestSample field of the same name.
_JSON_BLOCKS: Final = (
    "attestation",
    "admin_jobs",
    "fleet",
    "btrfs_layers",
    "disk_janitor",
    "deploy_mode",
    "deploy_status",
    "dispatcher_telemetry",
    "ram_layer",
    "janitor",
    "mem_guard",
)


class EnvelopeError(ValueError):
    """The body is not an ``IngestEnvelope`` that maps to an ingest sample."""


def _literal(enum_name: str, number: int) -> str | None:
    """The model's string of an enum value; None for 0 and for a number the schema lacks."""
    enum = pb.DESCRIPTOR.enum_types_by_name[enum_name]
    value = enum.values_by_number.get(number)
    if value is None or number == 0:
        return None
    prefix = enum.values_by_number[0].name.removesuffix("UNSPECIFIED")
    literal = value.name.removeprefix(prefix).lower()
    return literal.replace("_", "-") if enum_name in _DASHED_ENUMS else literal


def _items(messages: object) -> list[object]:
    return [_read(item) for item in cast("Iterable[Message]", messages)]


def _child(child: Message) -> object:
    name = child.DESCRIPTOR.name
    if name == "Diagnostics":
        return _diagnostics(cast("pb.Diagnostics", child))
    if name in _LIST_MESSAGES:
        return _items(cast("object", getattr(child, child.DESCRIPTOR.fields[0].name)))
    return _read(child)


def _read(message: Message, prefix: str = "") -> dict[str, object]:
    """The JSON of the Pydantic model that ``message`` mirrors field for field."""
    out: dict[str, object] = {}
    for field in message.DESCRIPTOR.fields:
        name = field.name
        key = prefix + _MODEL_NAMES.get(name, name)
        value = cast("object", getattr(message, name))
        if field.message_type is not None:
            if field.is_repeated:
                out[key] = _items(value)
            elif message.HasField(name):
                out[key] = _child(cast("Message", value))
        elif field.is_repeated:
            out[key] = list(cast("Iterable[object]", value))
        elif field.has_presence and not message.HasField(name):
            continue
        elif field.enum_type is not None:
            literal = _literal(field.enum_type.name, cast("int", value))
            if literal is not None:
                out[key] = literal
        else:
            out[key] = str(value) if name in _TEXT_NUMBERS else value
    return out


def _diagnostics(message: pb.Diagnostics) -> dict[str, object]:
    out: dict[str, object] = {}
    for group, prefix in _DIAGNOSTIC_GROUPS:
        if message.HasField(group):
            out.update(_read(cast("Message", getattr(message, group)), prefix))
    for name in _DIAGNOSTIC_MESSAGES:
        if message.HasField(name):
            out[name] = _child(cast("Message", getattr(message, name)))
    devices: dict[str, object] = {}
    for disk in message.disks:
        point = _read(disk)
        devices[str(point.pop("device"))] = point
    if devices:
        out["devices"] = devices
    return out


def _loads(name: str, encoded: bytes) -> object:
    try:
        return cast("object", json.loads(encoded))
    except ValueError as exc:
        msg = f"{name} is not JSON"
        raise EnvelopeError(msg) from exc


def envelope_values(body: bytes) -> dict[str, object]:
    """The ``IngestSample`` JSON object that a serialized ``IngestEnvelope`` stands for."""
    try:
        envelope = pb.IngestEnvelope.FromString(body)
    except DecodeError as exc:
        msg = "not an IngestEnvelope"
        raise EnvelopeError(msg) from exc
    values = _read(envelope.sample)
    # The server stamps the receive time; an agent's ts_ms is 0.
    del values["ts_ms"]
    if envelope.HasField("hardware_json"):
        values["hardware"] = _loads("hardware_json", envelope.hardware_json)
    if envelope.power_status.HasField("status"):
        values["power"] = _read(envelope.power_status.status)
    if envelope.gh_lanes.HasField("lanes"):
        values["gh_lanes"] = _child(envelope.gh_lanes.lanes)
    for name in _JSON_BLOCKS:
        block = cast("pb.ColdJsonBlock", getattr(envelope, name))
        if block.HasField("json"):
            values[name] = _loads(name, block.json)
    return values


def envelope_json(body: bytes) -> bytes:
    """A serialized ``IngestEnvelope`` as the JSON body ``/api/ingest`` validates."""
    try:
        return json.dumps(envelope_values(body), allow_nan=False).encode()
    except ValueError as exc:
        if isinstance(exc, EnvelopeError):
            raise
        msg = "the envelope holds a number that is not finite"
        raise EnvelopeError(msg) from exc
