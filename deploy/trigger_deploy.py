#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = ["keyring>=25"]
# ///
"""Trigger or inspect a manual Render deploy for forge-ci.com.

forge-ci.com sets ``autoDeploy: false`` on Render so pushing to ``main`` does
not rebuild the Docker gate image or wipe the in-process sample store on every
commit. Run this script when you intentionally want to ship ``main``:

    uv run deploy/trigger_deploy.py --status
    uv run deploy/trigger_deploy.py --dry-run
    uv run deploy/trigger_deploy.py
    uv run deploy/trigger_deploy.py --wait --clear-cache
"""

from __future__ import annotations

import argparse
import importlib
import json
import sys
import time
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, cast

import _env
from _env import EnvKey

if TYPE_CHECKING:
    from http.client import HTTPResponse

DEFAULT_SERVICE_ID = "srv-dc0lte4s728c73am787g"
KEYRING_SERVICE = "forge-ci/render"
KEYRING_API_USER = "forge-ci-com"
KEYRING_HOOK_USER = "deploy-hook"
RENDER_API_BASE = "https://api.render.com/v1"
TERMINAL_STATUSES = frozenset(
    {"live", "deactivated", "build_failed", "update_failed", "canceled", "pre_deploy_failed"}
)


@dataclass(frozen=True)
class DeployAuth:
    kind: str  # "hook" or "api_key"
    secret: str
    source: str
    service_id: str


MIN_QUOTED_LEN = 2


def _parse_env_file(path: Path) -> dict[str, str]:
    if not path.is_file():
        return {}
    values: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        cleaned = value.strip()
        if (
            len(cleaned) >= MIN_QUOTED_LEN
            and cleaned[0] == cleaned[-1]
            and cleaned[0] in {"'", '"'}
        ):
            cleaned = cleaned[1:-1]
        values[key.strip()] = cleaned
    return values


def _env_search_paths() -> list[Path]:
    home = Path.home()
    return [
        home / ".config" / "forge-ci" / "render-deploy.env",
        home / "dev" / "keyz" / "forge-ci" / "render-deploy.env",
        home / "dev" / "hermes" / ".env",
    ]


def _read_keyring(user: str) -> str | None:
    try:
        keyring_mod = importlib.import_module("keyring")
    except ImportError:
        return None
    get_password = getattr(keyring_mod, "get_password", None)
    if not callable(get_password):
        return None
    try:
        value = get_password(KEYRING_SERVICE, user)
    except Exception:  # noqa: BLE001
        return None
    return value.strip() if isinstance(value, str) and value else None


def _resolve_service_id(
    explicit_service_id: str | None, file_entries: list[tuple[Path, dict[str, str]]]
) -> str:
    if explicit_service_id:
        return explicit_service_id
    if env_val := _env.get(EnvKey.FORGE_CI_RENDER_SERVICE_ID, "").strip():
        return env_val
    for _, data in file_entries:
        if candidate := data.get(EnvKey.FORGE_CI_RENDER_SERVICE_ID.value, "").strip():
            return candidate
    return DEFAULT_SERVICE_ID


def _resolve_hook(
    file_entries: list[tuple[Path, dict[str, str]]], service_id: str
) -> DeployAuth | None:
    for env_key in (EnvKey.FORGE_CI_RENDER_DEPLOY_HOOK, EnvKey.RENDER_DEPLOY_HOOK):
        if hook := _env.get(env_key, "").strip():
            return DeployAuth("hook", hook, f"env:{env_key.value}", service_id)
    if hook := _read_keyring(KEYRING_HOOK_USER):
        return DeployAuth(
            "hook", hook, f"keyring:{KEYRING_SERVICE}/{KEYRING_HOOK_USER}", service_id
        )
    for path, data in file_entries:
        for env_key in (EnvKey.FORGE_CI_RENDER_DEPLOY_HOOK, EnvKey.RENDER_DEPLOY_HOOK):
            if hook := data.get(env_key.value, "").strip():
                return DeployAuth("hook", hook, f"{path} ({env_key.value})", service_id)
    return None


def _resolve_api_key(
    file_entries: list[tuple[Path, dict[str, str]]], service_id: str
) -> DeployAuth | None:
    if api_key := _env.get(EnvKey.RENDER_API_KEY, "").strip():
        return DeployAuth("api_key", api_key, f"env:{EnvKey.RENDER_API_KEY.value}", service_id)
    if api_key := _read_keyring(KEYRING_API_USER):
        return DeployAuth(
            "api_key", api_key, f"keyring:{KEYRING_SERVICE}/{KEYRING_API_USER}", service_id
        )
    for path, data in file_entries:
        if api_key := data.get(EnvKey.RENDER_API_KEY.value, "").strip():
            return DeployAuth(
                "api_key", api_key, f"{path} ({EnvKey.RENDER_API_KEY.value})", service_id
            )
    return None


def resolve_auth(explicit_service_id: str | None) -> DeployAuth:
    file_entries = [(path, _parse_env_file(path)) for path in _env_search_paths()]
    service_id = _resolve_service_id(explicit_service_id, file_entries)
    if auth := _resolve_hook(file_entries, service_id) or _resolve_api_key(
        file_entries, service_id
    ):
        return auth
    msg = (
        "No Render deploy credential found. Expected RENDER_DEPLOY_HOOK or RENDER_API_KEY in "
        f"env, keyring ({KEYRING_SERVICE}/{KEYRING_API_USER}), "
        "~/.config/forge-ci/render-deploy.env, ~/dev/keyz/forge-ci/render-deploy.env, "
        "or ~/dev/hermes/.env."
    )
    raise SystemExit(msg)


@dataclass(frozen=True, slots=True)
class _RenderService:
    name: object = None
    service_id: object = None
    branch: object = None
    auto_deploy: object = None
    auto_deploy_trigger: object = None


@dataclass(frozen=True, slots=True)
class _RenderDeploy:
    deploy_id: str = ""
    status: str = "unknown"
    commit_sha: str = ""
    created_at: object = None


def _render_request(
    method: str,
    url: str,
    *,
    api_key: str | None = None,
    payload: dict[str, str] | None = None,
) -> object:
    if not url.startswith("https://api.render.com/"):
        msg = f"Refusing non-Render HTTPS URL: {url.split('?', 1)[0]}"
        raise SystemExit(msg)
    headers = {"Accept": "application/json"}
    if api_key is not None:
        headers["Authorization"] = f"Bearer {api_key}"
    body: bytes | None = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers=headers, method=method)  # noqa: S310
    with cast("HTTPResponse", urllib.request.urlopen(req, timeout=30)) as resp:  # noqa: S310
        raw = resp.read().decode("utf-8")
    return cast("object", json.loads(raw)) if raw.strip() else {}


def _field(mapping: object, key: str, default: object = None) -> object:
    if not isinstance(mapping, dict):
        return default
    return cast("dict[object, object]", mapping).get(key, default)


def _parse_service(value: object) -> _RenderService:
    return _RenderService(
        name=_field(value, "name"),
        service_id=_field(value, "id"),
        branch=_field(value, "branch"),
        auto_deploy=_field(value, "autoDeploy"),
        auto_deploy_trigger=_field(value, "autoDeployTrigger"),
    )


def _parse_deploy(value: object) -> _RenderDeploy:
    inner = _field(value, "deploy", value)
    commit = _field(inner, "commit")
    deploy_id_raw = _field(inner, "id", "")
    status_raw = _field(inner, "status", "unknown")
    commit_raw = _field(commit, "id", "")
    return _RenderDeploy(
        deploy_id=str(deploy_id_raw) if deploy_id_raw is not None else "",
        status=str(status_raw) if status_raw is not None else "unknown",
        commit_sha=str(commit_raw)[:10] if commit_raw is not None else "",
        created_at=_field(inner, "createdAt"),
    )


def _print_status(auth: DeployAuth) -> int:
    if auth.kind != "api_key":
        print(f"Configured via deploy hook ({auth.source}); --status requires RENDER_API_KEY.")
        return 1
    svc = _parse_service(
        _render_request("GET", f"{RENDER_API_BASE}/services/{auth.service_id}", api_key=auth.secret)
    )
    deploys_raw = _render_request(
        "GET", f"{RENDER_API_BASE}/services/{auth.service_id}/deploys?limit=3", api_key=auth.secret
    )
    print(
        f"service={svc.name} id={svc.service_id} branch={svc.branch}",
        f"autoDeploy={svc.auto_deploy} trigger={svc.auto_deploy_trigger}",
    )
    if isinstance(deploys_raw, list):
        for entry in cast("list[object]", deploys_raw):
            dep = _parse_deploy(entry)
            print(
                f"  deploy={dep.deploy_id} status={dep.status}",
                f"commit={dep.commit_sha} created={dep.created_at}",
            )
    return 0


def _wait_deploy(auth: DeployAuth, deploy_id: str, timeout_s: int) -> int:
    deadline = time.monotonic() + timeout_s
    last_status = ""
    while time.monotonic() < deadline:
        dep = _parse_deploy(
            _render_request(
                "GET",
                f"{RENDER_API_BASE}/services/{auth.service_id}/deploys/{deploy_id}",
                api_key=auth.secret,
            )
        )
        status = dep.status
        if status != last_status:
            print(f"deploy={deploy_id} status={status}")
            last_status = status
        if status in TERMINAL_STATUSES:
            return 0 if status == "live" else 1
        time.sleep(10)
    print(f"Timed out waiting for deploy {deploy_id} (last status: {last_status})", file=sys.stderr)
    return 1


class _CliArgs(argparse.Namespace):
    service_id: str | None = None
    status: bool = False
    dry_run: bool = False
    clear_cache: bool = False
    wait: bool = False
    timeout_s: int = 1200


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--service-id", default=None, help="Override FORGE_CI_RENDER_SERVICE_ID.")
    parser.add_argument("--status", action="store_true", help="Print service and recent deploys.")
    parser.add_argument(
        "--dry-run", action="store_true", help="Verify auth source without deploying."
    )
    parser.add_argument("--clear-cache", action="store_true", help="Clear Render build cache.")
    parser.add_argument(
        "--wait", action="store_true", help="Poll until deploy reaches live/failed."
    )
    parser.add_argument("--timeout-s", type=int, default=1200, help="Wait timeout in seconds.")
    args = parser.parse_args(argv, namespace=_CliArgs())

    auth = resolve_auth(args.service_id)
    if args.status:
        return _print_status(auth)
    if args.dry_run:
        print(f"dry-run ok: kind={auth.kind} service_id={auth.service_id} source={auth.source}")
        return 0

    if auth.kind == "hook":
        url = auth.secret
        if args.clear_cache:
            sep = "&" if "?" in url else "?"
            url = f"{url}{sep}clearCache=clear"
        _render_request("POST", url)
        print(f"Triggered Render deploy via hook ({auth.source}).")
        return 0

    payload: dict[str, str] = {"clearCache": "clear" if args.clear_cache else "do_not_clear"}
    dep = _parse_deploy(
        _render_request(
            "POST",
            f"{RENDER_API_BASE}/services/{auth.service_id}/deploys",
            api_key=auth.secret,
            payload=payload,
        )
    )
    deploy_id = dep.deploy_id
    print(
        f"Triggered Render deploy id={deploy_id} status={dep.status}",
        f"service={auth.service_id} source={auth.source}",
    )
    if args.wait and deploy_id:
        return _wait_deploy(auth, deploy_id, args.timeout_s)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
