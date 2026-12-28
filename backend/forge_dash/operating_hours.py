"""Shared Pydantic models for host operating-hours schedules (forge-ci.com#221, #222)."""

from __future__ import annotations

from enum import Enum
from typing import ClassVar

from pydantic import BaseModel, ConfigDict, Field


class ScheduleState(Enum):
    ALWAYS_ON = "always_on"
    ACTIVE = "active"
    DRAINING = "draining"
    FORCE_KILL = "force_kill"
    SCHEDULED_OFF = "scheduled_off"


class ScheduleMode(Enum):
    ALWAYS_ON = "always_on"
    SCHEDULED = "scheduled"


class WakeMode(Enum):
    MANUAL = "manual"
    RTC = "rtc"
    IDRAC = "idrac"


class OperatingHoursEvaluation(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(frozen=True)

    state: ScheduleState = ScheduleState.ALWAYS_ON
    is_non_24_7: bool = False
    override_active: bool = False
    next_transition_at_ms: int | None = None
    cycle_key: str | None = None
    force_kill_at_ms: int | None = None
    resume_at_ms: int | None = None
    summary: str | None = None


class HostOperatingHoursSummary(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(frozen=True)

    mode: ScheduleMode = ScheduleMode.ALWAYS_ON
    timezone: str = "UTC"
    days_mask: int = 127
    drain_start_local: str | None = None
    force_kill_local: str | None = None
    resume_local: str | None = None
    poweroff_on_drain: bool = True
    wake_mode: WakeMode = WakeMode.MANUAL
    alarm_on_missed_wake: bool = False
    override_until_ms: int | None = None
    revision: int = 0
    evaluation: OperatingHoursEvaluation = Field(default_factory=OperatingHoursEvaluation)
