"""Python side of the cross-language telemetry round-trip fixtures (forge-ci.com#228).

``schemas/fixtures/telemetry/<Message>.json`` is the message in Protobuf JSON. Running this
module writes its Python encoding beside it as ``<Message>.py.bin``; the frontend writes
``<Message>.es.bin`` (``npm run gen:proto-fixtures``). Each side's tests decode the other's.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from google.protobuf import json_format

from forge_dash.export_proto import REPO_ROOT
from forge_dash.generated import telemetry_pb2

if TYPE_CHECKING:
    from google.protobuf.message import Message

FIXTURE_DIR = REPO_ROOT / "schemas" / "fixtures" / "telemetry"
ROUNDTRIP_MESSAGES: dict[str, type[Message]] = {
    "ColumnarHistoryResponse": telemetry_pb2.ColumnarHistoryResponse,
    "IngestEnvelope": telemetry_pb2.IngestEnvelope,
    "SamplePoint": telemetry_pb2.SamplePoint,
    "StreamFrame": telemetry_pb2.StreamFrame,
}


def load_fixture(name: str) -> Message:
    """Parse ``<name>.json`` into its message."""
    text = (FIXTURE_DIR / f"{name}.json").read_text(encoding="utf-8")
    return json_format.Parse(text, ROUNDTRIP_MESSAGES[name]())


def encode(message: Message) -> bytes:
    """Encode with map entries in key order, so the bytes do not depend on insertion order."""
    return message.SerializeToString(deterministic=True)


def main() -> None:
    """Write the Python encoding of every fixture."""
    for name in ROUNDTRIP_MESSAGES:
        _ = (FIXTURE_DIR / f"{name}.py.bin").write_bytes(encode(load_fixture(name)))


if __name__ == "__main__":
    main()
