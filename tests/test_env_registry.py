"""Registry parity, canonical env-flag parsing, and anti-hazard ratchets (forge-ci/ci.yml#772)."""

from __future__ import annotations

import ast
import importlib.util
import json
import sys
from enum import Enum
from pathlib import Path
from typing import cast

import pytest

from forge_dash import _env
from forge_dash._env import EnvKey, EnvMap
from forge_dash.config import Settings

REPO_ROOT = Path(__file__).resolve().parent.parent
PROD_DIRS = ("backend", "agent", "deploy")


def _load_env_enum(path: Path, mod_name: str) -> type[Enum]:
    spec = importlib.util.spec_from_file_location(mod_name, path)
    assert spec is not None
    assert spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    spec.loader.exec_module(mod)
    enum_cls = getattr(mod, "EnvKey", None)
    assert isinstance(enum_cls, type)
    assert issubclass(enum_cls, Enum)
    return enum_cls


def test_env_json_and_all_env_adapters_are_in_sync() -> None:
    raw = cast(
        "dict[str, object]", json.loads((REPO_ROOT / "docs" / "env.json").read_text("utf-8"))
    )
    entries = cast("list[dict[str, object]]", raw["keys"])
    names = [cast("str", entry["name"]) for entry in entries]
    assert names == sorted(names), "docs/env.json keys must stay sorted by name"
    assert len(names) == len(set(names)), "docs/env.json must not contain duplicate keys"
    expected = set(names)

    backend_keys = {member.value for member in EnvKey}
    assert backend_keys == expected
    assert not issubclass(EnvKey, str), "EnvKey must be a plain Enum, not StrEnum"

    agent_enum = _load_env_enum(REPO_ROOT / "agent" / "_env.py", "_test_agent_env")
    deploy_enum = _load_env_enum(REPO_ROOT / "deploy" / "_env.py", "_test_deploy_env")
    assert {cast("str", member.value) for member in agent_enum} == expected
    assert {cast("str", member.value) for member in deploy_enum} == expected
    assert not issubclass(agent_enum, str)
    assert not issubclass(deploy_enum, str)


def test_no_raw_os_environ_outside_env_adapters() -> None:
    violations: list[str] = []
    for directory in PROD_DIRS:
        for path in sorted((REPO_ROOT / directory).rglob("*.py")):
            if "generated" in path.parts or path.name == "_env.py":
                continue
            tree = ast.parse(path.read_text(encoding="utf-8"), str(path))
            for node in ast.walk(tree):
                if (
                    isinstance(node, ast.Attribute)
                    and isinstance(node.value, ast.Name)
                    and node.value.id == "os"
                    and node.attr in {"environ", "getenv"}
                ):
                    rel = path.relative_to(REPO_ROOT)
                    violations.append(f"{rel}:{node.lineno}: os.{node.attr}")
    assert violations == [], f"Raw os.environ/os.getenv outside _env.py: {violations}"


def test_no_strenum_or_multi_member_literal_in_production_code() -> None:
    violations: list[str] = []
    for directory in PROD_DIRS:
        for path in sorted((REPO_ROOT / directory).rglob("*.py")):
            if "generated" in path.parts:
                continue
            tree = ast.parse(path.read_text(encoding="utf-8"), str(path))
            for node in ast.walk(tree):
                if isinstance(node, ast.ClassDef):
                    bases = [ast.unparse(b) for b in node.bases]
                    if any("StrEnum" in b for b in bases) or (
                        "str" in bases and any("Enum" in b for b in bases)
                    ):
                        rel = path.relative_to(REPO_ROOT)
                        violations.append(f"{rel}:{node.lineno}: class {node.name}")
                elif isinstance(node, ast.Subscript) and (
                    (isinstance(node.value, ast.Name) and node.value.id == "Literal")
                    or (isinstance(node.value, ast.Attribute) and node.value.attr == "Literal")
                ):
                    sl = node.slice
                    n_elems = len(sl.elts) if isinstance(sl, ast.Tuple) else 1
                    if n_elems >= 2:
                        rel = path.relative_to(REPO_ROOT)
                        violations.append(f"{rel}:{node.lineno}: {ast.unparse(node)}")
    assert violations == [], f"STR-06 violations: {violations}"


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("1", True),
        ("true", True),
        ("TRUE", True),
        (" yes ", True),
        ("On", True),
        ("0", False),
        ("false", False),
        ("no", False),
        ("off", False),
        ("", False),
        ("2", False),
        ("enabled", False),
    ],
)
def test_canonical_flag_parsing_and_legacy_ingest_setting(
    monkeypatch: pytest.MonkeyPatch, raw: str, *, expected: bool
) -> None:
    assert _env.flag_value(raw) is expected
    monkeypatch.setenv(EnvKey.FORGE_ENABLE_LEGACY_INGEST.value, raw)
    assert _env.flag(EnvKey.FORGE_ENABLE_LEGACY_INGEST) is expected
    assert Settings.from_env().legacy_ingest is expected


def test_env_helpers_and_child_env() -> None:
    assert _env.is_off_value("0")
    assert _env.is_off_value(" FALSE ")
    assert not _env.is_off_value("")
    assert _env.foreign_flag_value("anything")
    assert not _env.foreign_flag_value("off")
    assert not _env.foreign_flag_value("   ")

    base = EnvMap({"FORGE_HOST_ID": "dell-a", "FORGE_INTERVAL_S": "5"})
    assert base.get_key(EnvKey.FORGE_HOST_ID) == "dell-a"
    assert base.flag(EnvKey.FORGE_ENABLE_LEGACY_INGEST) is False

    child = _env.child_env(
        base,
        values={EnvKey.FORGE_ENABLE_LEGACY_INGEST: "yes"},
        remove=(EnvKey.FORGE_INTERVAL_S,),
    )
    assert child.get_key(EnvKey.FORGE_HOST_ID) == "dell-a"
    assert child.get_key(EnvKey.FORGE_INTERVAL_S) is None
    assert child.flag(EnvKey.FORGE_ENABLE_LEGACY_INGEST) is True

    with _env.patch({EnvKey.FORGE_HOST_ID: "patched-host"}):
        assert _env.is_set(EnvKey.FORGE_HOST_ID)
        assert _env.require(EnvKey.FORGE_HOST_ID) == "patched-host"
