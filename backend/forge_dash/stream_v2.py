"""Protobuf framing of the live stream behind ``/api/v2/stream`` (forge-ci.com#232).

The legacy ``/api/stream`` and this stream read the same published events. A legacy
``sample`` event is the JSON of the whole sample, cold blocks included, on every tick. Here
it becomes a ``forge.telemetry.v1.StreamFrame`` with the hot ``SampleDelta``, followed by a
``HostColdStateDelta`` frame only for the cold blocks whose content the connection does not
hold yet. A ``gitops`` event becomes a ``GitOpsPing``.

Every frame travels as one server-sent event named ``frame`` whose ``data:`` is the base64
of the serialized ``StreamFrame``. Frames of one published event share its ``id:`` cursor.

Cold blocks:

* ``power`` and ``gh_lanes`` are the typed ``PowerStatus`` and ``RunnerLaneList``.
* Every other block is the UTF-8 JSON the legacy stream carries, in ``json_blocks`` under
  its ``IngestSample`` or ``HostStatus`` field name.
* A block that an event does not carry is unchanged: the receiver keeps what it holds.
"""

from __future__ import annotations

import base64
import json
from dataclasses import dataclass
from functools import cache, lru_cache
from hashlib import blake2b
from typing import TYPE_CHECKING, ClassVar, Final, cast, final

from google.protobuf.descriptor import FieldDescriptor
from pydantic import BaseModel, ConfigDict, Field

from forge_dash.generated import telemetry_pb2 as pb

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping

    from google.protobuf.internal.containers import RepeatedCompositeFieldContainer
    from google.protobuf.message import Message

    from forge_dash.models import HostStatus
    from forge_dash.store import StreamEvent

type JsonObject = Mapping[str, object]


class _PublishedSamplePayload(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="ignore", frozen=True)

    host: str = ""
    sample: dict[str, object] = Field(default_factory=dict)
    hardware: object | None = None


@dataclass(frozen=True, slots=True)
class _HostColdState:
    latest: JsonObject | None
    cold: tuple[ColdBlock, ...]


FRAME_EVENT: Final = "frame"
# IngestSample fields that are cold state, as the legacy sample event carries them.
SAMPLE_COLD_FIELDS: Final = (
    "power",
    "gh_lanes",
    "attestation",
    "admin_jobs",
    "fleet",
    "btrfs_layers",
    "disk_janitor",
    "deploy_mode",
    "deploy_status",
    "dispatcher_telemetry",
)
# HostStatus fields that hold the latest accepted cold block of a host.
_STATUS_COLD_FIELDS: Final = (
    "admin_jobs",
    "hardware",
    "btrfs_layers",
    "disk_janitor",
    "deploy_mode",
    "dispatcher_telemetry",
    "power",
    "operating_hours",
)
_TYPED_BLOCKS: Final = frozenset({"power", "gh_lanes"})
# Proto fields whose Pydantic field has another name.
_MODEL_NAMES: Final = {"cgroup_id": "id", "max_slots": "max"}
_INT_LIMITS: Final = {
    FieldDescriptor.CPPTYPE_UINT32: 2**32 - 1,
    FieldDescriptor.CPPTYPE_UINT64: 2**64 - 1,
}
# Diagnostics sub-messages that hold its scalar fields, and the prefix their names drop.
_DIAGNOSTIC_GROUPS: Final = (
    ("cpu", ""),
    ("psi", "psi_"),
    ("power", ""),
    ("jobs", "jobs_"),
    ("disk", "disk_"),
)
_DIAGNOSTIC_MESSAGES: Final = ("vm", "io_stalls", "stack_stalls", "net_resources")
_TRANSLATED_EVENTS: Final = 32
_DIGEST_BYTES: Final = 8


def _dumps(value: object) -> str:
    return json.dumps(value, separators=(",", ":"))


@cache
def _enum_numbers(enum: str) -> dict[str, int]:
    """Number of every value of a schema enum, by its name without the enum's prefix."""
    descriptor = pb.DESCRIPTOR.enum_types_by_name[enum]
    prefix = descriptor.values_by_number[0].name.removesuffix("UNSPECIFIED")
    return {value.name.removeprefix(prefix): value.number for value in descriptor.values}


def _scalar(enum: str | None, cpp_type: int, value: object) -> object:
    """``value`` as its field takes it; None when the field has to stay unset."""
    if enum is not None:
        # "apt-cache" of NetworkResourceSource is NETWORK_RESOURCE_SOURCE_APT_CACHE.
        return _enum_numbers(enum).get(str(value).upper().replace("-", "_"))
    limit = _INT_LIMITS.get(cpp_type)
    if limit is not None and isinstance(value, (int, float, str)):
        # The models allow a 20-digit cgroup id, which is more than a uint64 holds.
        return min(max(int(value), 0), limit)
    return value


def _child(message: Message, name: str) -> Message:
    child = cast("Message", getattr(message, name))
    child.SetInParent()
    return child


def _fill_items(message: Message, name: str, items: object) -> None:
    container = cast("RepeatedCompositeFieldContainer[Message]", getattr(message, name))
    for item in cast("list[JsonObject]", items):
        _fill(container.add(), item)


def _fill(message: Message, values: JsonObject, *, prefix: str = "") -> None:
    """Copy the JSON of a Pydantic model into the message that mirrors it field for field.

    A key that is absent (None in the model) leaves its field unset.
    """
    for field in message.DESCRIPTOR.fields:
        name = field.name
        value = values.get(prefix + _MODEL_NAMES.get(name, name))
        if value is None:
            continue
        if field.message_type is None:
            if field.is_repeated:
                cast("list[object]", getattr(message, name)).extend(cast("list[object]", value))
                continue
            enum = field.enum_type
            scalar = _scalar(None if enum is None else enum.name, field.cpp_type, value)
            if scalar is not None:
                setattr(message, name, scalar)
        elif field.is_repeated:
            _fill_items(message, name, value)
        elif isinstance(value, list):
            # A list message (RunnerLaneList, NetworkResourceList) keeps [] apart from None.
            child = _child(message, name)
            _fill_items(child, child.DESCRIPTOR.fields[0].name, cast("list[object]", value))
        else:
            _fill(_child(message, name), cast("JsonObject", value))


def _fill_diagnostics(out: pb.Diagnostics, values: JsonObject) -> None:
    out.SetInParent()
    for group, prefix in _DIAGNOSTIC_GROUPS:
        # A group stays absent until one of its fields is set.
        _fill(cast("Message", getattr(out, group)), values, prefix=prefix)
    _fill(out, {name: values[name] for name in _DIAGNOSTIC_MESSAGES if name in values})
    devices = cast("Mapping[str, JsonObject]", values.get("devices") or {})
    for device, point in devices.items():
        _fill(out.disks.add(device=device), point)


def sample_point(values: JsonObject) -> pb.SamplePoint:
    """The hot part of a ``Sample.model_dump(mode="json", exclude_none=True)``."""
    point = pb.SamplePoint()
    _fill(point, {name: value for name, value in values.items() if name != "diagnostics"})
    ts = values.get("ts")
    if isinstance(ts, (int, float)):
        point.ts_ms = round(ts * 1000)
    diagnostics = values.get("diagnostics")
    if diagnostics is not None:
        _fill_diagnostics(point.diagnostics, cast("JsonObject", diagnostics))
    return point


@dataclass(frozen=True, slots=True)
class ColdBlock:
    """One cold block of a host: its JSON and the hash that tells a change."""

    name: str
    digest: bytes
    encoded: bytes


def cold_blocks(values: JsonObject) -> tuple[ColdBlock, ...]:
    out: list[ColdBlock] = []
    for name, value in values.items():
        encoded = _dumps(value).encode()
        out.append(ColdBlock(name, blake2b(encoded, digest_size=_DIGEST_BYTES).digest(), encoded))
    return tuple(out)


def _encoded(frame: pb.StreamFrame) -> str:
    return base64.b64encode(frame.SerializeToString()).decode("ascii")


def _sse(data: str, event_id: str | None) -> str:
    head = "" if event_id is None else f"id: {event_id}\n"
    return f"{head}event: {FRAME_EVENT}\ndata: {data}\n\n"


def frame_event(frame: pb.StreamFrame, event_id: str | None = None) -> str:
    """One server-sent event carrying ``frame``; ``event_id`` moves the reader's cursor."""
    return _sse(_encoded(frame), event_id)


@dataclass(frozen=True, slots=True)
class _Translated:
    # Base64 of the hot frame; None for an event the Protobuf stream does not carry.
    data: str | None
    host_id: str
    cold: tuple[ColdBlock, ...]


@lru_cache(maxsize=_TRANSLATED_EVENTS)
def _translate(event: StreamEvent) -> _Translated:
    """Parse a published event once, however many connections stream it."""
    if event.name == "gitops":
        ping = pb.StreamFrame(seq=event.sequence, git_ops=pb.GitOpsPing(revision=event.sequence))
        return _Translated(_encoded(ping), "", ())
    if event.name != "sample":
        return _Translated(None, "", ())
    payload = _PublishedSamplePayload.model_validate_json(event.data)
    host_id = payload.host
    sample = payload.sample
    frame = pb.StreamFrame(
        seq=event.sequence,
        sample=pb.SampleDelta(host_id=host_id, sample=sample_point(sample)),
    )
    cold = {name: sample[name] for name in SAMPLE_COLD_FIELDS if name in sample}
    if "hardware" in payload.model_fields_set:
        cold["hardware"] = payload.hardware
    return _Translated(_encoded(frame), host_id, cold_blocks(cold))


def _host_state(status: HostStatus) -> _HostColdState:
    """The latest sample of a host and every cold block the server holds for it."""
    latest = (
        None
        if status.latest is None
        else cast("JsonObject", status.latest.model_dump(mode="json", exclude_none=True))
    )
    cold: dict[str, object] = {
        name: latest[name] for name in SAMPLE_COLD_FIELDS if latest and name in latest
    }
    for name in _STATUS_COLD_FIELDS:
        block = cast("BaseModel | None", getattr(status, name))
        if block is not None:
            # The store keeps the newest accepted block, which outlives the latest sample's.
            cold[name] = block.model_dump(mode="json", exclude_none=True)
    return _HostColdState(latest=latest, cold=cold_blocks(cold))


@final
class StreamEncoder:
    """Frames of one connection: remembers the cold blocks it already sent."""

    def __init__(self) -> None:
        self._sent: dict[tuple[str, str], bytes] = {}

    def cold_delta(self, host_id: str, blocks: Iterable[ColdBlock]) -> pb.HostColdStateDelta | None:
        """The blocks this connection does not hold yet, or None when it holds them all."""
        delta = pb.HostColdStateDelta(host_id=host_id)
        changed = False
        for block in blocks:
            key = (host_id, block.name)
            if self._sent.get(key) == block.digest:
                continue
            self._sent[key] = block.digest
            changed = True
            if block.name in _TYPED_BLOCKS:
                _fill(delta, {block.name: cast("object", json.loads(block.encoded))})
            else:
                delta.json_blocks[block.name] = block.encoded
        return delta if changed else None

    def event_frames(self, event: StreamEvent, event_id: str) -> str:
        """The server-sent events of one published event; empty when it has no frame."""
        translated = _translate(event)
        if translated.data is None:
            return ""
        out = _sse(translated.data, event_id)
        delta = self.cold_delta(translated.host_id, translated.cold)
        if delta is not None:
            out += frame_event(pb.StreamFrame(seq=event.sequence, cold_state=delta), event_id)
        return out

    def connect_frames(
        self,
        statuses: Iterable[HostStatus],
        *,
        seq: int,
        event_id: str | None,
        latest: bool,
    ) -> list[str]:
        """Every host's cold state and, with ``latest``, its newest sample.

        A resumed connection replays the samples it missed, so it passes ``latest=False``.
        """
        frames: list[str] = []
        for status in statuses:
            state = _host_state(status)
            delta = self.cold_delta(status.host.id, state.cold)
            if delta is not None:
                frames.append(frame_event(pb.StreamFrame(seq=seq, cold_state=delta), event_id))
            if latest and state.latest is not None:
                hot = pb.SampleDelta(host_id=status.host.id, sample=sample_point(state.latest))
                frames.append(frame_event(pb.StreamFrame(seq=seq, sample=hot), event_id))
        return frames
