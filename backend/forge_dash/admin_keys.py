"""Bearer keys for headless, read-only access to the dashboard.

The server stores only SHA-256 hashes, one per named key, so a key can be
added or revoked on its own and a leaked environment does not leak a key.
Every route a key opens is a GET.

Mint a key and print the entry for ``FORGE_ADMIN_TOKEN_SHA256``; the key itself
goes to the system keyring, never to the terminal::

    PYTHONPATH=backend uv run python -m forge_dash.admin_keys new | keyring set forge-ci.com admin
    keyring get forge-ci.com admin | PYTHONPATH=backend uv run python -m forge_dash.admin_keys entry operator
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import re
import secrets
import sys
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from pydantic import TypeAdapter, ValidationError

if TYPE_CHECKING:
    from fastapi import Request

# GitHub secret scanning and a reader can both recognize a leaked key by it.
KEY_PREFIX = "fcadm_"
# Name reported for the plaintext FORGE_ADMIN_KEY. Configured names are lowercase,
# so it cannot collide with one.
PLAINTEXT_NAME = "FORGE_ADMIN_KEY"

_NAME = re.compile(r"[a-z0-9][a-z0-9_-]{0,31}")
_SHA256_HEX = re.compile(r"[0-9a-f]{64}")
_HASH_MAP = TypeAdapter(dict[str, str])
_audit = logging.getLogger("uvicorn.error.forge_dash.admin")


class AdminKeyConfigError(ValueError):
    """Raised when FORGE_ADMIN_TOKEN_SHA256 is not a map of key name to SHA-256 hash."""


def digest(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


def new_key() -> str:
    return KEY_PREFIX + secrets.token_urlsafe(32)


def parse_admin_token_hashes(raw: str) -> dict[str, str]:
    """Parse ``FORGE_ADMIN_TOKEN_SHA256``: a JSON object of key name -> sha256 hex."""
    if not raw.strip():
        return {}
    try:
        data = _HASH_MAP.validate_json(raw)
    except ValidationError as exc:
        msg = "FORGE_ADMIN_TOKEN_SHA256 must be a JSON object of key name -> hex string"
        raise AdminKeyConfigError(msg) from exc
    for name, value in data.items():
        if not _NAME.fullmatch(name):
            msg = f"FORGE_ADMIN_TOKEN_SHA256 key name {name!r} must match {_NAME.pattern}"
            raise AdminKeyConfigError(msg)
        if not _SHA256_HEX.fullmatch(value):
            msg = f"FORGE_ADMIN_TOKEN_SHA256[{name!r}] must be 64 lowercase hex digits"
            raise AdminKeyConfigError(msg)
    return data


@dataclass(frozen=True)
class AdminKeys:
    """The keys this server accepts, by name. Holds hashes only."""

    hashes: dict[str, str] = field(default_factory=dict, repr=False)

    @classmethod
    def configured(cls, hashes: dict[str, str], plaintext: str = "") -> AdminKeys:
        """Combine the hashed keys with the deprecated plaintext key, if one is set."""
        if not plaintext:
            return cls(dict(hashes))
        _audit.warning("FORGE_ADMIN_KEY is deprecated: use FORGE_ADMIN_TOKEN_SHA256 and remove it")
        return cls({**hashes, PLAINTEXT_NAME: digest(plaintext)})

    def name_of(self, credential: str) -> str | None:
        """Name of the key `credential` is, or None."""
        presented = digest(credential)
        match: str | None = None
        for name, expected in self.hashes.items():
            # Compare against every entry so timing does not reveal which key matched.
            if hmac.compare_digest(presented, expected):
                match = name
        return match

    def admits(self, request: Request) -> bool:
        """Whether the request carries one of the keys. Logs the key's name, never the key."""
        scheme, _, credential = request.headers.get("Authorization", "").partition(" ")
        if not self.hashes or scheme.lower() != "bearer" or not credential:
            return False
        name = self.name_of(credential)
        if name is None:
            return False
        _audit.info("admin key %s: %s %s", name, request.method, request.url.path)
        return True


def main(argv: list[str]) -> int:
    if argv == ["new"]:
        sys.stdout.write(new_key() + "\n")
        return 0
    if len(argv) == 2 and argv[0] == "entry" and _NAME.fullmatch(argv[1]):  # noqa: PLR2004
        key = sys.stdin.readline().strip()
        if not key:
            sys.stderr.write("No key on standard input.\n")
            return 1
        sys.stdout.write(json.dumps({argv[1]: digest(key)}) + "\n")
        return 0
    sys.stderr.write("usage: python -m forge_dash.admin_keys new | entry <name> < key\n")
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
