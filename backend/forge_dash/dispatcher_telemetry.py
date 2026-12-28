"""Dispatcher lane-report telemetry wire models (gh-runner#752)."""

from __future__ import annotations

from enum import Enum
from typing import Annotated, ClassVar

from pydantic import BaseModel, ConfigDict, Field

_MAX_EPOCH = 2**40
_MAX_BYTES = 1 << 50  # 1 PiB
_MAX_ELAPSED_S = 30.0 * 86_400.0


class MaterializeState(Enum):
    RUNNING = "running"
    READY = "ready"
    FAILED = "failed"


class ProjectQuotaFsType(Enum):
    XFS = "xfs"
    BTRFS = "btrfs"


class StaticLaneStatusKind(Enum):
    STANDING = "standing"
    UNPROVISIONED = "unprovisioned"
    READY_FOR_DYNAMIC_JIT = "ready_for_dynamic_jit"
    EXEMPTION_STALE = "exemption_stale"


_MAX_SAFE_INT = (1 << 53) - 1

_LaneKey = Annotated[str, Field(min_length=1, max_length=64)]
_HoldReason = Annotated[str, Field(min_length=1, max_length=240)]
_ProjectName = Annotated[str, Field(pattern=r"^[A-Za-z][A-Za-z0-9_.-]{0,63}$")]
_HttpsUrl = Annotated[str, Field(min_length=1, max_length=240, pattern=r"^https://[^\s<>\"']+$")]


class DispatcherHold(BaseModel):
    """One active host or lane hold persisted by the dispatcher (gh-runner#752 gap 10)."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    lane: str = Field(min_length=1, max_length=64)
    kind: str = Field(min_length=1, max_length=64)
    reason: str = Field(default="", max_length=240)
    started_at: float = Field(ge=0, lt=_MAX_EPOCH, allow_inf_nan=False)
    deadline: float = Field(ge=0, lt=_MAX_EPOCH, allow_inf_nan=False)


class MaterializeBaseStatus(BaseModel):
    """Shared-base materialize progress or timeout entry (gh-runner#752 gap 2)."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    base: str = Field(min_length=1, max_length=128)
    state: MaterializeState
    started_at: int = Field(strict=True, ge=0, lt=_MAX_EPOCH)
    elapsed_s: float = Field(default=0.0, ge=0, le=_MAX_ELAPSED_S, allow_inf_nan=False)
    timeout_s: int = Field(strict=True, ge=1, le=86_400)
    attempts: int = Field(strict=True, ge=1, le=100_000)
    last_error: str = Field(default="", max_length=300)


class LiveDriftCounts(BaseModel):
    """Counts from ``/run/forge/live-drift.json`` (gh-runner#750/#752 gap 6)."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    not_applied: int = Field(strict=True, ge=0, le=100_000)
    unmanaged: int = Field(strict=True, ge=0, le=100_000)
    pending_reboot: int = Field(strict=True, ge=0, le=100_000)


class LiveDriftSummary(BaseModel):
    """Compact summary of live system drift vs target NixOS closure."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    counts: LiveDriftCounts
    enforce: bool
    timestamp: int | None = Field(default=None, strict=True, ge=0, lt=_MAX_EPOCH)
    elapsed_s: float | None = Field(default=None, ge=0, le=86_400.0, allow_inf_nan=False)


class ProjectQuotaEntry(BaseModel):
    """One project quota row from XFS or btrfs quota accounting (gh-runner#709/#752 gap 12)."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    id: int = Field(strict=True, ge=0, le=2**32 - 1)
    used_bytes: int = Field(default=0, strict=True, ge=0, le=_MAX_BYTES)
    limit_bytes: int | None = Field(default=None, strict=True, ge=0, le=_MAX_BYTES)


class ProjectQuotaStatus(BaseModel):
    """Per-project filesystem quota snapshot."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    timestamp: float = Field(ge=0, lt=_MAX_EPOCH, allow_inf_nan=False)
    fs_type: ProjectQuotaFsType
    projects: dict[_ProjectName, ProjectQuotaEntry] = Field(default_factory=dict, max_length=32)


class StaticLaneStatus(BaseModel):
    """One standing/static runner lane reported by the host dispatcher (gh-runner#1513)."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    lane: str = Field(min_length=1, max_length=64)
    org: str | None = Field(default=None, min_length=1, max_length=128)
    count: int | None = Field(default=None, strict=True, ge=0, le=1024)
    online: int | None = Field(default=None, strict=True, ge=0, le=1024)
    busy: int | None = Field(default=None, strict=True, ge=0, le=1024)
    idle: int | None = Field(default=None, strict=True, ge=0, le=1024)
    status: StaticLaneStatusKind = StaticLaneStatusKind.STANDING
    blocker: str | None = Field(default=None, min_length=1, max_length=64)
    reason: str = Field(default="", max_length=240)
    preferred_path: str | None = Field(default=None, min_length=1, max_length=64)
    install_url: _HttpsUrl | None = None
    discovered_installation_id: int | None = Field(
        default=None, strict=True, ge=1, le=_MAX_SAFE_INT
    )


class DispatcherTelemetry(BaseModel):
    """Bounded operational telemetry extracted from ``/run/forge/lane-report.json``."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    observed_at: float = Field(gt=0, lt=_MAX_EPOCH, allow_inf_nan=False)
    gh_runner_revision: str | None = Field(default=None, min_length=1, max_length=64)
    policy_hash: str | None = Field(default=None, min_length=1, max_length=80)
    knob_hash: str | None = Field(default=None, min_length=1, max_length=80)
    holds: list[DispatcherHold] = Field(default_factory=list, max_length=32)
    host_hold_reason: str | None = Field(default=None, min_length=1, max_length=240)
    lane_hold_reasons: dict[_LaneKey, _HoldReason] = Field(default_factory=dict, max_length=32)
    materialize: list[MaterializeBaseStatus] = Field(default_factory=list, max_length=32)
    live_drift: LiveDriftSummary | None = None
    project_quotas: ProjectQuotaStatus | None = None
    static_lanes: list[StaticLaneStatus] = Field(default_factory=list, max_length=32)
