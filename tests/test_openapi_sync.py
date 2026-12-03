"""Verify schemas/openapi.v1.json stays in sync with live FastAPI models."""

from __future__ import annotations

from forge_dash.export_openapi import DEFAULT_OPENAPI_PATH, render_openapi_json


def test_openapi_schema_is_in_sync() -> None:
    """Fail if FastAPI routes or Pydantic models drift from schemas/openapi.v1.json."""
    assert DEFAULT_OPENAPI_PATH.exists(), (
        f"Missing {DEFAULT_OPENAPI_PATH}. Run `uv run python -m forge_dash.export_openapi`."
    )
    committed = DEFAULT_OPENAPI_PATH.read_text(encoding="utf-8")
    generated = render_openapi_json()
    assert committed == generated, (
        "schemas/openapi.v1.json is out of date with FastAPI app.openapi(). "
        "Run `PYTHONPATH=backend uv run python -m forge_dash.export_openapi` and "
        "`cd frontend && npm run gen:api-types`."
    )
