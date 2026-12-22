"""Shared Pydantic models for host operating-hours schedules (forge-ci.com#221, #222)."""

from __future__ import annotations

from typing import ClassVar, Literal

from pydantic import BaseModel, ConfigDict, Field

ScheduleState = Literal["always_on", "active", "draining", "force_kill", "scheduled_off"]
ScheduleMode = Literal["always_on", "scheduled"]
WakeMode = Literal["manual", "rtc", "idrac"]


class OperatingHoursEvaluation(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(frozen=True)

    state: ScheduleState = "always_on"
    is_non_24_7: bool = False
    override_active: bool = False
    next_transition_at_ms: int | None = None
    cycle_key: str | None = None
    force_kill_at_ms: int | None = None
    resume_at_ms: int | None = None
    summary: str | None = None


class HostOperatingHoursSummary(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(frozen=True)

    mode: ScheduleMode = "always_on"
    timezone: str = "UTC"
    days_mask: int = 127
    drain_start_local: str | None = None
    force_kill_local: str | None = None
    resume_local: str | None = None
    poweroff_on_drain: bool = True
    wake_mode: WakeMode = "manual"
    alarm_on_missed_wake: bool = False
    override_until_ms: int | None = None
    revision: int = 0
    evaluation: OperatingHoursEvaluation = Field(default_factory=OperatingHoursEvaluation)
