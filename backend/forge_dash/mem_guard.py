"""The host memory guard's snapshot, as the metrics agent forwards it.

``None`` is "unknown" everywhere and is never turned into 0.
"""

from __future__ import annotations

from enum import Enum
from typing import Annotated, ClassVar

from pydantic import BaseModel, ConfigDict, Field

_Bytes = Annotated[int, Field(ge=0, le=1 << 50)] | None
_Psi = Annotated[float, Field(ge=0, le=100, allow_inf_nan=False)] | None
_Count = Annotated[int, Field(ge=0, le=1 << 40)]


class _Record(BaseModel):
    # A newer producer may add keys without changing the version.
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="ignore", frozen=True)


class MemGuardHost(_Record):
    mem_total_bytes: _Bytes = None
    mem_available_bytes: _Bytes = None
    shmem_bytes: _Bytes = None
    swap_total_bytes: _Bytes = None
    swap_free_bytes: _Bytes = None
    swap_used_bytes: _Bytes = None
    psi_some_avg10: _Psi = None
    psi_full_avg10: _Psi = None
    psi_full_avg60: _Psi = None


class MemGuardJob(_Record):
    lane: str = Field(max_length=200)
    scope: str = Field(max_length=200)
    memory_bytes: Annotated[int, Field(ge=0, le=1 << 50)]
    anon_bytes: _Bytes = None
    shmem_bytes: _Bytes = None
    reclaimable_file_bytes: _Bytes = None
    slab_bytes: _Bytes = None
    swap_bytes: _Bytes = None
    pids: _Count = 0
    psi_full_avg60: _Psi = None
    frozen: bool = False
    frozen_by_guard: bool = False
    freeze_count: _Count = 0


class MemGuardMode(Enum):
    ENFORCE = "enforce"
    OBSERVE = "observe"


class MemGuardReport(_Record):
    observed_at: float = Field(gt=0, allow_inf_nan=False)
    mode: MemGuardMode
    host: MemGuardHost
    jobs: list[MemGuardJob] = Field(default_factory=list, max_length=64)
    counters: dict[str, _Count] = Field(default_factory=dict, max_length=64)
