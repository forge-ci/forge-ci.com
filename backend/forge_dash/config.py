"""Static fleet inventory and environment-driven settings."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING

from pydantic import TypeAdapter, ValidationError

from forge_dash import _env
from forge_dash._env import EnvKey
from forge_dash.admin_keys import parse_admin_token_hashes
from forge_dash.models import HostInfo

if TYPE_CHECKING:
    from collections.abc import Mapping

_TOKEN_MAP = TypeAdapter(dict[str, str])

# The hosts the dashboard shows, in display order. Display order is also the
# chart colour order, so a host keeps its colour when another goes offline.
HOSTS: tuple[HostInfo, ...] = (
    HostInfo(
        id="dell-jw22zc3",
        label="dell-jw22zc3",
        role="Dell VxRail E640 (PowerEdge R640): self-hosted GitHub Actions runner pool",
        location="on-prem",
    ),
    HostInfo(
        id="dell-fsx3mn2",
        label="dell-fsx3mn2",
        role="Dell VxRail E640 (PowerEdge R640): self-hosted GitHub Actions runner pool",
        location="on-prem",
    ),
    HostInfo(
        id="admin-droplet",
        label="Admin droplet",
        role="DigitalOcean droplet: signal.forge-ci.com, warm-pool spawner, /v1/pool",
        location="DigitalOcean nyc1",
    ),
    HostInfo(
        id="dell-jw09673",
        label="dell-jw09673",
        role="Dell PowerEdge R640: self-hosted GitHub Actions runner pool",
        location="on-prem",
    ),
)

_SHA256_HEX = re.compile(r"^[0-9a-f]{64}$")
_HOST_ID = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")


class ConfigError(ValueError):
    """Raised when the environment holds an invalid setting."""


def default_host_info(host_id: str) -> HostInfo:
    """Build default metadata for a host configured only via FORGE_INGEST_TOKEN_SHA256."""
    role = (
        "Dell PowerEdge: self-hosted GitHub Actions runner pool"
        if host_id.startswith("dell-")
        else "Self-hosted Forge CI host"
    )
    return HostInfo(id=host_id, label=host_id, role=role, location="on-prem")


def resolve_hosts(token_hashes: Mapping[str, str]) -> tuple[HostInfo, ...]:
    """Return seed hosts followed by any additional hosts configured in token_hashes."""
    known = {host.id for host in HOSTS}
    extra = tuple(
        default_host_info(host_id) for host_id in sorted(token_hashes) if host_id not in known
    )
    return (*HOSTS, *extra)


def parse_token_hashes(raw: str) -> dict[str, str]:
    """Parse ``FORGE_INGEST_TOKEN_SHA256``: a JSON object of host id -> sha256 hex.

    Only hashes are configured on the server; the plaintext token lives on the host.
    """
    if not raw.strip():
        return {}
    try:
        data = _TOKEN_MAP.validate_json(raw)
    except ValidationError as exc:
        msg = "FORGE_INGEST_TOKEN_SHA256 must be a JSON object of host id -> hex string"
        raise ConfigError(msg) from exc
    result: dict[str, str] = {}
    for host_id, digest in data.items():
        if not _HOST_ID.match(host_id):
            msg = f"FORGE_INGEST_TOKEN_SHA256 has invalid host id {host_id!r}"
            raise ConfigError(msg)
        if not _SHA256_HEX.match(digest):
            msg = f"FORGE_INGEST_TOKEN_SHA256[{host_id!r}] must be 64 lowercase hex digits"
            raise ConfigError(msg)
        result[host_id] = digest
    return result


@dataclass(frozen=True)
class Settings:
    token_hashes: dict[str, str] = field(default_factory=dict)
    retention_s: int = 2 * 60 * 60
    online_after_s: float = 20.0
    min_interval_s: float = 1.0
    static_dir: Path | None = None
    legacy_ingest: bool = False
    artifacts_url: str = ""
    artifacts_admin_token: str = field(default="", repr=False)
    signal_url: str = "https://signal.forge-ci.com"
    signal_git_ops_token: str = field(default="", repr=False)
    # Deprecated plaintext key. Hashes go in `admin_token_hashes`.
    admin_key: str = field(default="", repr=False)
    admin_token_hashes: dict[str, str] = field(default_factory=dict, repr=False)
    build_commit: str = ""

    def configured_hosts(self) -> tuple[HostInfo, ...]:
        return resolve_hosts(self.token_hashes)

    @classmethod
    def from_env(cls) -> Settings:
        static = _env.get(EnvKey.FORGE_STATIC_DIR, "frontend/dist")
        static_path = Path(static)
        signal_url = _env.get(EnvKey.FORGE_SIGNAL_URL, "https://signal.forge-ci.com").strip()
        return cls(
            token_hashes=parse_token_hashes(_env.get(EnvKey.FORGE_INGEST_TOKEN_SHA256, "")),
            static_dir=static_path if static_path.is_dir() else None,
            legacy_ingest=_env.flag(EnvKey.FORGE_ENABLE_LEGACY_INGEST),
            artifacts_url=_env.get(EnvKey.FORGE_ARTIFACTS_URL, "").strip().rstrip("/"),
            artifacts_admin_token=_env.get(EnvKey.FORGE_ARTIFACTS_ADMIN_TOKEN, "").strip(),
            signal_url=signal_url.rstrip("/"),
            signal_git_ops_token=_env.get(EnvKey.FORGE_SIGNAL_GIT_OPS_TOKEN, "").strip(),
            admin_key=_env.get(EnvKey.FORGE_ADMIN_KEY, ""),
            admin_token_hashes=parse_admin_token_hashes(
                _env.get(EnvKey.FORGE_ADMIN_TOKEN_SHA256, "")
            ),
            build_commit=_env.get(EnvKey.RENDER_GIT_COMMIT, ""),
        )
