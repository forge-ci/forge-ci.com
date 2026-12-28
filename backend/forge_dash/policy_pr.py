"""Read the canonical fleet policy and propose changes through a GitHub App."""

from __future__ import annotations

import base64
import difflib
import hashlib
import json
import time
from typing import TYPE_CHECKING
from uuid import uuid4

import jwt
import yaml
from fastapi import HTTPException
from jsonschema import Draft202012Validator
from pydantic import BaseModel, JsonValue, TypeAdapter

from forge_dash import _env
from forge_dash._env import EnvKey

if TYPE_CHECKING:
    import httpx2

_REPO = "https://api.github.com/repos/forge-ci/gh-runner"
_SOURCE = "policy/fleet.yaml"
_SCHEMA = "policy/fleet.schema.json"
_DOCUMENT = TypeAdapter(dict[str, JsonValue])


class RefObject(BaseModel):
    sha: str


class Ref(BaseModel):
    object: RefObject


class InstallationToken(BaseModel):
    token: str


class PullRequest(BaseModel):
    html_url: str


class FieldError(BaseModel):
    loc: list[str | int]
    msg: str


def parse_policy(source: str) -> dict[str, JsonValue]:
    try:
        return _DOCUMENT.validate_python(yaml.safe_load(source))
    except (yaml.YAMLError, ValueError, RecursionError) as exc:
        raise HTTPException(
            422,
            [FieldError(loc=["body", "source"], msg="Enter a valid YAML mapping.").model_dump()],
        ) from exc


def validate_policy(doc: dict[str, JsonValue], schema: dict[str, JsonValue]) -> None:
    errors = [
        FieldError(loc=["body", *error.absolute_path], msg=error.message).model_dump()  # pyright: ignore[reportAny]
        for error in Draft202012Validator(  # pyright: ignore[reportAny, reportUnknownMemberType]
            schema,
            format_checker=Draft202012Validator.FORMAT_CHECKER,  # pyright: ignore[reportAny]
        ).iter_errors(doc)
    ]
    if errors:
        raise HTTPException(422, errors)


def policy_hash(doc: dict[str, JsonValue]) -> str:
    host_policy = {key: value for key, value in doc.items() if key != "fallback_cache"}
    canonical = json.dumps(host_policy, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return "sha256:" + hashlib.sha256(canonical.encode()).hexdigest()


def policy_diff(original: str, proposed: str) -> str:
    return "".join(
        difflib.unified_diff(
            original.splitlines(keepends=True),
            proposed.splitlines(keepends=True),
            fromfile=f"a/{_SOURCE}",
            tofile=f"b/{_SOURCE}",
        )
    )


async def app_headers(client: httpx2.AsyncClient) -> dict[str, str]:
    app_id = _env.get(EnvKey.FORGE_POLICY_APP_ID, "")
    installation = _env.get(EnvKey.FORGE_POLICY_APP_INSTALLATION_ID, "")
    key = _env.get(EnvKey.FORGE_POLICY_APP_PRIVATE_KEY, "")
    if not app_id or not installation.isdecimal() or not key:
        raise HTTPException(503, "The fleet policy GitHub App installation is not configured.")
    now = int(time.time())
    assertion = jwt.encode(
        {"iat": now - 30, "exp": now + 300, "iss": app_id}, key, algorithm="RS256"
    )
    response = await client.post(
        f"https://api.github.com/app/installations/{installation}/access_tokens",
        headers={"Authorization": f"Bearer {assertion}"},
    )
    response.raise_for_status()
    token = InstallationToken.model_validate_json(response.content)
    return {"Authorization": f"Bearer {token.token}", "Accept": "application/vnd.github+json"}


async def main_sha(client: httpx2.AsyncClient, headers: dict[str, str]) -> str:
    response = await client.get(f"{_REPO}/git/ref/heads/main", headers=headers)
    response.raise_for_status()
    return Ref.model_validate_json(response.content).object.sha


async def file_at(client: httpx2.AsyncClient, headers: dict[str, str], path: str, base: str) -> str:
    response = await client.get(
        f"{_REPO}/contents/{path}",
        headers={**headers, "Accept": "application/vnd.github.raw+json"},
        params={"ref": base},
    )
    response.raise_for_status()
    return response.text


async def load_policy(
    client: httpx2.AsyncClient, headers: dict[str, str], base: str
) -> tuple[str, dict[str, JsonValue]]:
    source = await file_at(client, headers, _SOURCE, base)
    schema = await file_at(client, headers, _SCHEMA, base)
    return source, _DOCUMENT.validate_json(schema)


async def propose_policy(
    client: httpx2.AsyncClient, headers: dict[str, str], base: str, source: str, actor: str
) -> PullRequest:
    branch = f"forge-policy/{uuid4().hex}"
    refs = await client.post(
        f"{_REPO}/git/refs", headers=headers, json={"ref": f"refs/heads/{branch}", "sha": base}
    )
    refs.raise_for_status()
    blob = await client.get(f"{_REPO}/contents/{_SOURCE}", headers=headers, params={"ref": base})
    blob.raise_for_status()
    update = await client.put(
        f"{_REPO}/contents/{_SOURCE}",
        headers=headers,
        json={
            "message": "Propose fleet policy update",
            "branch": branch,
            "content": base64.b64encode(source.encode()).decode(),
            "sha": RefObject.model_validate_json(blob.content).sha,
        },
    )
    update.raise_for_status()
    pr = await client.post(
        f"{_REPO}/pulls",
        headers=headers,
        json={
            "head": branch,
            "base": "main",
            "title": "Update fleet policy",
            "draft": True,
            "body": (
                f"Requested by GitHub account ID `{actor}` through Forge CI.\n\n"
                "Run `uv run scripts/policy.py validate` and `uv run scripts/policy.py render` "
                "in gh-runner and commit the generated files before marking this ready for review."
            ),
        },
    )
    pr.raise_for_status()
    return PullRequest.model_validate_json(pr.content)
