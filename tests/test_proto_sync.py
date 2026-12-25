"""Verify the committed Python bindings stay in sync with schemas/telemetry.proto."""

from __future__ import annotations

from forge_dash.export_proto import GENERATED_DIR, PROTO_PATH, render_proto_bindings


def test_proto_bindings_are_in_sync() -> None:
    """Fail if schemas/telemetry.proto drifts from backend/forge_dash/generated."""
    assert PROTO_PATH.exists(), f"Missing {PROTO_PATH}."
    rendered = render_proto_bindings()
    assert sorted(rendered) == ["telemetry_pb2.py", "telemetry_pb2.pyi"]
    for name, generated in rendered.items():
        path = GENERATED_DIR / name
        assert path.exists(), (
            f"Missing {path}. Run `PYTHONPATH=backend uv run python -m forge_dash.export_proto`."
        )
        assert path.read_text(encoding="utf-8") == generated, (
            f"{path} is out of date with schemas/telemetry.proto. "
            "Run `PYTHONPATH=backend uv run python -m forge_dash.export_proto` and "
            "`cd frontend && npm run gen:proto-types`."
        )
