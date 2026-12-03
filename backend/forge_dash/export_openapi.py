"""Deterministic FastAPI OpenAPI schema exporter for frontend TypeScript codegen."""

from __future__ import annotations

import json
from pathlib import Path
from typing import cast

from forge_dash.app import create_app
from forge_dash.config import Settings

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_OPENAPI_PATH = REPO_ROOT / "schemas" / "openapi.v1.json"


def export_openapi_schema() -> dict[str, object]:
    """Build the FastAPI app with full route registration and return its OpenAPI dict."""
    app, _ = create_app(Settings(legacy_ingest=True))
    return cast("dict[str, object]", app.openapi())


def render_openapi_json() -> str:
    """Serialize the OpenAPI schema deterministically with sorted keys."""
    return f"{json.dumps(export_openapi_schema(), indent=2, sort_keys=True)}\n"


def main() -> None:
    """Write schemas/openapi.v1.json from the live FastAPI route definitions."""
    DEFAULT_OPENAPI_PATH.parent.mkdir(parents=True, exist_ok=True)
    _ = DEFAULT_OPENAPI_PATH.write_text(render_openapi_json(), encoding="utf-8")


if __name__ == "__main__":
    main()
