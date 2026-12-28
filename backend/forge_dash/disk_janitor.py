"""Disk janitor watermark and reclamation wire models (gh-runner#561)."""

from __future__ import annotations

from enum import Enum
from typing import Annotated, ClassVar

from pydantic import BaseModel, ConfigDict, Field

_MAX_BYTES = 1 << 50  # 1 PiB
_MAX_GIB = float(_MAX_BYTES) / (1024.0**3)

_Percent = Annotated[float, Field(ge=0, le=100)]
_BoundedBytes = Annotated[int, Field(strict=True, ge=0, le=_MAX_BYTES)]
_BoundedGiB = Annotated[float, Field(ge=0, le=_MAX_GIB, allow_inf_nan=False)]
_SafeKey = Annotated[str, Field(pattern=r"^[a-z0-9_]{1,64}$")]
_SafeTag = Annotated[str, Field(pattern=r"^[a-z0-9_-]{1,32}$")]
_SafePath = Annotated[str, Field(min_length=1, max_length=128, pattern=r"^/[\x20-\x7e]*$")]
_JanitorMessage = Annotated[str, Field(min_length=1, max_length=200)]


class DiskJanitorState(Enum):
    OK = "ok"
    WARN = "warn"
    PRUNE = "prune"
    EMERGENCY = "emergency"


class DiskJanitorMount(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    path: _SafePath
    tier: _SafeTag
    fs_type: _SafeTag
    present: bool
    state: DiskJanitorState
    total_gib: _BoundedGiB | None = None
    used_gib: _BoundedGiB | None = None
    avail_gib: _BoundedGiB | None = None
    used_pct: _Percent | None = None
    target_pct: _Percent | None = None
    btrfs_unallocated_gib: _BoundedGiB | None = None
    btrfs_unallocated_pct: _Percent | None = None
    error: _JanitorMessage | None = None


class DiskJanitorGatesSquota(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    path: _SafePath
    present: bool
    state: DiskJanitorState
    source: _SafeTag | None = None
    used_gib: _BoundedGiB | None = None
    limit_gib: _BoundedGiB | None = None
    used_pct: _Percent | None = None
    budget_pct: _Percent | None = None


class DiskJanitorStatus(BaseModel):
    """Host disk janitor watermark and reclamation status (gh-runner#561)."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    observed_at: float = Field(gt=0, allow_inf_nan=False)
    overall_state: DiskJanitorState
    dry_run: bool = False
    mounts: list[DiskJanitorMount] = Field(default_factory=list, max_length=16)
    gates_squota: DiskJanitorGatesSquota | None = None
    last_reclaim_bytes: dict[_SafeKey, _BoundedBytes] = Field(default_factory=dict, max_length=16)
    total_reclaimed_bytes: _BoundedBytes = 0
    actions_count: int = Field(default=0, strict=True, ge=0, le=100_000)
    skipped_locked: int = Field(default=0, strict=True, ge=0, le=100_000)
    warnings: list[_JanitorMessage] = Field(default_factory=list, max_length=12)
    errors: list[_JanitorMessage] = Field(default_factory=list, max_length=12)
