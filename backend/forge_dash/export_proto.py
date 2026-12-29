"""Deterministic Python bindings for schemas/telemetry.proto (forge-ci.com#228).

``protoc`` comes from the pinned ``grpcio-tools`` package, never from the system. It writes
the typed stub (``telemetry_pb2.pyi``) and the file descriptor; this module wraps the
descriptor in a small runtime module (``telemetry_pb2.py``) and tightens the stub, so both
files pass the repository's ruff and pyrighter settings without an exclusion.
"""

from __future__ import annotations

import base64
import re
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path

from google.protobuf import descriptor_pb2

REPO_ROOT = Path(__file__).resolve().parents[2]
PROTO_PATH = REPO_ROOT / "schemas" / "telemetry.proto"
GENERATED_DIR = Path(__file__).resolve().parent / "generated"

_MODULE = "telemetry_pb2"
_HEADER = "Generated from schemas/telemetry.proto by forge_dash.export_proto. Do not edit."
_BASE64_WIDTH = 88
# protoc leaves the mapping form of a message argument and `__slots__` untyped.
_BARE_MAPPING = re.compile(r"(?<!as )\b_Mapping\b(?!\[)")
_BARE_SLOTS = re.compile(r"^(\s+)__slots__ = ", re.MULTILINE)


class ProtoCodegenError(RuntimeError):
    """A code generation tool failed."""


def _run(args: list[str], *, stdin: str | None = None) -> str:
    # The commands are this interpreter's own modules with paths of this repository.
    done = subprocess.run(  # noqa: S603
        [sys.executable, "-m", *args],
        cwd=REPO_ROOT,
        input=stdin,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if done.returncode != 0:
        message = f"{shlex.join(args)} failed ({done.returncode}): {done.stderr.strip()}"
        raise ProtoCodegenError(message)
    return done.stdout


def _tidy(name: str, source: str) -> str:
    """Apply the repository's ruff fixes and formatting, as a file of the generated package."""
    path = str(GENERATED_DIR / name)
    fixed = _run(["ruff", "check", "--quiet", "--fix-only", "--stdin-filename", path], stdin=source)
    return _run(["ruff", "format", "--quiet", "--stdin-filename", path], stdin=fixed)


def _runtime_module(serialized: bytes) -> str:
    encoded = base64.b64encode(serialized).decode("ascii")
    chunks = [encoded[i : i + _BASE64_WIDTH] for i in range(0, len(encoded), _BASE64_WIDTH)]
    literal = "\n".join(f'    "{chunk}",' for chunk in chunks)
    return (
        f'"""{_HEADER}"""\n\n'
        "import base64\n\n"
        "from google.protobuf import descriptor_pool\n"
        "from google.protobuf.internal import builder\n\n"
        "# The FileDescriptorProto of schemas/telemetry.proto, base64 encoded.\n"
        f"_SERIALIZED: tuple[str, ...] = (\n{literal}\n)\n\n"
        "DESCRIPTOR = descriptor_pool.Default().AddSerializedFile(\n"
        '    base64.b64decode("".join(_SERIALIZED))\n'
        ")\n"
        "builder.BuildMessageAndEnumDescriptors(DESCRIPTOR, globals())\n"
        "builder.BuildTopDescriptorsAndMessages(DESCRIPTOR, __name__, globals())\n"
    )


def _stub_module(stub: str) -> str:
    typed = _BARE_MAPPING.sub("_Mapping[str, object]", stub)
    typed = _BARE_SLOTS.sub(r"\1__slots__: tuple[str, ...] = ", typed)
    return f"# {_HEADER}\n\n{typed}"


def render_proto_bindings() -> dict[str, str]:
    """Return the generated files of ``forge_dash.generated`` by file name."""
    with tempfile.TemporaryDirectory() as raw:
        out = Path(raw)
        descriptor_path = out / "telemetry.binpb"
        _run(
            [
                "grpc_tools.protoc",
                f"--proto_path={PROTO_PATH.parent}",
                f"--pyi_out={out}",
                f"--descriptor_set_out={descriptor_path}",
                str(PROTO_PATH),
            ]
        )
        descriptors = descriptor_pb2.FileDescriptorSet.FromString(descriptor_path.read_bytes())
        stub = (out / f"{_MODULE}.pyi").read_text(encoding="utf-8")
    (descriptor,) = descriptors.file
    return {
        f"{_MODULE}.py": _tidy(f"{_MODULE}.py", _runtime_module(descriptor.SerializeToString())),
        f"{_MODULE}.pyi": _tidy(f"{_MODULE}.pyi", _stub_module(stub)),
    }


def main() -> None:
    """Write backend/forge_dash/generated from schemas/telemetry.proto."""
    GENERATED_DIR.mkdir(parents=True, exist_ok=True)
    for name, source in render_proto_bindings().items():
        _ = (GENERATED_DIR / name).write_text(source, encoding="utf-8")


if __name__ == "__main__":
    main()
