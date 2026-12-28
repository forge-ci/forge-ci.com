"""Typed environment access for forge-ci.com (forge-ci/ci.yml#772).

Every read or write of the process environment, and every child environment
handed to ``subprocess``, goes through :class:`EnvKey`. The key set mirrors
``docs/env.json`` so documentation and runtime code agree on spelling and
ownership.

This module is the reviewed adapter: it is the only place in
``backend/forge_dash/`` where raw ``os.environ`` access is permitted.
"""

from __future__ import annotations

import os
from enum import Enum
from typing import TYPE_CHECKING, overload

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping
    from contextlib import AbstractContextManager

__all__ = [
    "EnvKey",
    "EnvMap",
    "child_env",
    "delete",
    "flag",
    "flag_value",
    "foreign_flag",
    "foreign_flag_value",
    "get",
    "install_snapshot",
    "is_off_value",
    "is_set",
    "patch",
    "require",
    "set_value",
    "snapshot",
    "unset",
]

# Canonical boolean environment-flag spellings, matching soldr's
# `crates/soldr-core/src/core/env_flag.rs` (soldr#2740, soldr#5131).
_OWNED_ON: frozenset[str] = frozenset({"1", "true", "yes", "on"})
_EXPLICIT_OFF: frozenset[str] = frozenset({"0", "false", "no", "off"})


class EnvKey(Enum):
    """Every registered environment variable; the value is its exact name."""

    FORGE_ADMIN_KEY = "FORGE_ADMIN_KEY"
    FORGE_ADMIN_TOKEN_SHA256 = "FORGE_ADMIN_TOKEN_SHA256"  # noqa: S105
    FORGE_ARTIFACTS_ADMIN_TOKEN = "FORGE_ARTIFACTS_ADMIN_TOKEN"  # noqa: S105
    FORGE_ARTIFACTS_URL = "FORGE_ARTIFACTS_URL"
    FORGE_ATTESTATION_LIVE_DIR = "FORGE_ATTESTATION_LIVE_DIR"
    FORGE_ATTESTATION_STATS_ORIGIN = "FORGE_ATTESTATION_STATS_ORIGIN"
    FORGE_ATTESTATION_STATS_READ_TOKEN = "FORGE_ATTESTATION_STATS_READ_TOKEN"  # noqa: S105
    FORGE_BTRFS_LAYERS_SNAPSHOT = "FORGE_BTRFS_LAYERS_SNAPSHOT"
    FORGE_CGROUP_ROOT = "FORGE_CGROUP_ROOT"
    FORGE_CI_RENDER_DEPLOY_HOOK = "FORGE_CI_RENDER_DEPLOY_HOOK"
    FORGE_CI_RENDER_SERVICE_ID = "FORGE_CI_RENDER_SERVICE_ID"
    FORGE_DEPLOY_MODE_STATUS = "FORGE_DEPLOY_MODE_STATUS"
    FORGE_DISK_JANITOR_SNAPSHOT = "FORGE_DISK_JANITOR_SNAPSHOT"
    FORGE_DISK_LABELS = "FORGE_DISK_LABELS"
    FORGE_ENABLE_LEGACY_INGEST = "FORGE_ENABLE_LEGACY_INGEST"
    FORGE_GIT_OPS_INGEST_URL = "FORGE_GIT_OPS_INGEST_URL"
    FORGE_HOSTNAME_FILE = "FORGE_HOSTNAME_FILE"
    FORGE_HOST_ID = "FORGE_HOST_ID"
    FORGE_INGEST_FORMAT = "FORGE_INGEST_FORMAT"
    FORGE_INGEST_TOKEN_FILE = "FORGE_INGEST_TOKEN_FILE"  # noqa: S105
    FORGE_INGEST_TOKEN_SHA256 = "FORGE_INGEST_TOKEN_SHA256"  # noqa: S105
    FORGE_INGEST_URL = "FORGE_INGEST_URL"
    FORGE_INTERVAL_S = "FORGE_INTERVAL_S"
    FORGE_IO_STALL_SNAPSHOT = "FORGE_IO_STALL_SNAPSHOT"
    FORGE_JANITOR_SNAPSHOT = "FORGE_JANITOR_SNAPSHOT"
    FORGE_MEM_GUARD_SNAPSHOT = "FORGE_MEM_GUARD_SNAPSHOT"
    FORGE_NET_FETCH_SNAPSHOT = "FORGE_NET_FETCH_SNAPSHOT"
    FORGE_NGINX_LOG_DIR = "FORGE_NGINX_LOG_DIR"
    FORGE_OPERATOR_IDS = "FORGE_OPERATOR_IDS"
    FORGE_POLICY_APP_ID = "FORGE_POLICY_APP_ID"
    FORGE_POLICY_APP_INSTALLATION_ID = "FORGE_POLICY_APP_INSTALLATION_ID"
    FORGE_POLICY_APP_PRIVATE_KEY = "FORGE_POLICY_APP_PRIVATE_KEY"
    FORGE_POWER_SNAPSHOT = "FORGE_POWER_SNAPSHOT"
    FORGE_PROC_ROOT = "FORGE_PROC_ROOT"
    FORGE_RAM_LAYER_SNAPSHOT = "FORGE_RAM_LAYER_SNAPSHOT"
    FORGE_REMOTE_GATES_SNAPSHOT = "FORGE_REMOTE_GATES_SNAPSHOT"
    FORGE_SIGNAL_GIT_OPS_TOKEN = "FORGE_SIGNAL_GIT_OPS_TOKEN"  # noqa: S105
    FORGE_SIGNAL_GIT_OPS_TOKEN_FILE = "FORGE_SIGNAL_GIT_OPS_TOKEN_FILE"  # noqa: S105
    FORGE_SIGNAL_GIT_OPS_URL = "FORGE_SIGNAL_GIT_OPS_URL"
    FORGE_SIGNAL_OPERATOR_TOKENS = "FORGE_SIGNAL_OPERATOR_TOKENS"
    FORGE_SIGNAL_READER_TOKENS = "FORGE_SIGNAL_READER_TOKENS"
    FORGE_SIGNAL_TENANT_WRITE_TOKENS = "FORGE_SIGNAL_TENANT_WRITE_TOKENS"
    FORGE_SIGNAL_URL = "FORGE_SIGNAL_URL"
    FORGE_SOLDR_GITHUB_CLIENT_ID = "FORGE_SOLDR_GITHUB_CLIENT_ID"
    FORGE_SOLDR_GITHUB_CLIENT_SECRET = "FORGE_SOLDR_GITHUB_CLIENT_SECRET"  # noqa: S105
    FORGE_SOLDR_GITHUB_CUSTOMER_ID = "FORGE_SOLDR_GITHUB_CUSTOMER_ID"
    FORGE_SOLDR_SIGNING_KEY = "FORGE_SOLDR_SIGNING_KEY"
    FORGE_SOLDR_WORKER_KEY = "FORGE_SOLDR_WORKER_KEY"
    FORGE_SOLDR_WORKER_ORIGIN = "FORGE_SOLDR_WORKER_ORIGIN"
    FORGE_STATIC_DIR = "FORGE_STATIC_DIR"
    FORGE_SYS_NET = "FORGE_SYS_NET"
    FORGE_SYS_ROOT = "FORGE_SYS_ROOT"
    FORGE_TENANT_APP_SLUG = "FORGE_TENANT_APP_SLUG"
    FORGE_VIEWER_GITHUB_CLIENT_ID = "FORGE_VIEWER_GITHUB_CLIENT_ID"
    FORGE_VIEWER_GITHUB_CLIENT_SECRET = "FORGE_VIEWER_GITHUB_CLIENT_SECRET"  # noqa: S105
    FORGE_VIEWER_SESSION_KEY = "FORGE_VIEWER_SESSION_KEY"
    RENDER_API_KEY = "RENDER_API_KEY"
    RENDER_DEPLOY_HOOK = "RENDER_DEPLOY_HOOK"
    RENDER_GIT_COMMIT = "RENDER_GIT_COMMIT"


@overload
def get(key: EnvKey) -> str | None: ...


@overload
def get(key: EnvKey, default: str) -> str: ...


@overload
def get(key: EnvKey, default: None) -> str | None: ...


@overload
def get[T](key: EnvKey, default: T) -> str | T: ...


def get(key: EnvKey, default: object = None) -> object:
    """``os.environ.get(key, default)``."""
    return os.environ.get(key.value, default)


def require(key: EnvKey) -> str:
    """``os.environ[key]``: raises ``KeyError`` when unset."""
    return os.environ[key.value]


def is_set(key: EnvKey) -> bool:
    """``key in os.environ``."""
    return key.value in os.environ


def flag_value(value: str) -> bool:
    """True iff ``value`` is an owned-switch 'on' spelling.

    Trimmed, case-insensitive allowlist of ``{"1", "true", "yes", "on"}``.
    Unrecognized values default off.
    """
    return value.strip().lower() in _OWNED_ON


def is_off_value(value: str) -> bool:
    """True iff ``value`` is an explicit 'off' spelling.

    Trimmed, case-insensitive ``{"0", "false", "no", "off"}``. Empty is absent,
    not explicitly off.
    """
    return value.strip().lower() in _EXPLICIT_OFF


def foreign_flag_value(value: str) -> bool:
    """True iff ``value`` enables a foreign env var (non-empty and not explicit off)."""
    return bool(value.strip()) and not is_off_value(value)


def flag(key: EnvKey, env: Mapping[str, str] | None = None) -> bool:
    """Read an owned boolean switch (absent or unrecognized is off)."""
    raw = os.environ.get(key.value) if env is None else env.get(key.value)
    return raw is not None and flag_value(raw)


def foreign_flag(key: EnvKey, env: Mapping[str, str] | None = None) -> bool:
    """Read a foreign boolean switch (absent is off; unrecognized is on)."""
    raw = os.environ.get(key.value) if env is None else env.get(key.value)
    return raw is not None and foreign_flag_value(raw)


def set_value(key: EnvKey, value: str) -> None:
    """``os.environ[key] = value``."""
    os.environ[key.value] = value


def unset(key: EnvKey) -> str | None:
    """``os.environ.pop(key, None)``: returns the removed value, if any."""
    return os.environ.pop(key.value, None)


def delete(key: EnvKey) -> None:
    """``del os.environ[key]``: raises ``KeyError`` when unset."""
    del os.environ[key.value]


class EnvMap(dict[str, str]):
    """A process environment: a mutable name -> value map, not a record."""

    @overload
    def get_key(self, key: EnvKey) -> str | None: ...

    @overload
    def get_key(self, key: EnvKey, default: str) -> str: ...

    @overload
    def get_key(self, key: EnvKey, default: None) -> str | None: ...

    @overload
    def get_key[T](self, key: EnvKey, default: T) -> str | T: ...

    def get_key(self, key: EnvKey, default: object = None) -> object:
        """Read ``key`` from this environment snapshot."""
        return self.get(key.value, default)

    def set_key(self, key: EnvKey, value: str) -> None:
        """Write ``key`` in this environment snapshot."""
        self[key.value] = value

    def flag(self, key: EnvKey) -> bool:
        """Read an owned boolean switch from this snapshot."""
        return flag(key, self)

    def as_process_env(self) -> EnvMap:
        """Return a detached environment mapping for the subprocess edge."""
        return EnvMap(self)


def snapshot() -> EnvMap:
    """A mutable copy of the whole process environment (a fresh ``dict``)."""
    return EnvMap(os.environ)


def child_env(
    base: Mapping[str, str] | None = None,
    *,
    values: Mapping[EnvKey, str] | None = None,
    remove: Iterable[EnvKey] = (),
) -> EnvMap:
    """A child-process environment with typed ``values`` set and ``remove`` keys dropped."""
    env = EnvMap(os.environ if base is None else base)
    for key, value in (values or {}).items():
        env[key.value] = value
    for key in remove:
        _ = env.pop(key.value, None)
    return env


def install_snapshot(environment: EnvMap) -> None:
    """Replace the host process environment with an isolated snapshot."""
    os.environ.clear()
    os.environ.update(environment)


def patch(
    values: Mapping[EnvKey, str] | None = None,
    *,
    remove: Iterable[EnvKey] = (),
    clear: bool = False,
) -> AbstractContextManager[object]:
    """Patch test inputs temporarily, restoring even mutations made by the test."""
    from unittest import mock  # noqa: PLC0415

    removed = tuple(remove)
    if removed:
        changes = child_env({} if clear else None, values=values, remove=removed)
        return mock.patch.dict(os.environ, changes, clear=True)
    return mock.patch.dict(os.environ, child_env({}, values=values), clear=clear)
