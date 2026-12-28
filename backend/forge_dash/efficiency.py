"""Sanitized public fleet power and thermal efficiency aggregation."""

from __future__ import annotations

from typing import TYPE_CHECKING

from forge_dash.models import FleetEfficiencySummary, HostPowerStatus, HostStatus, PowerProfile

if TYPE_CHECKING:
    from collections.abc import Sequence

_POWER_FRESH_MAX_AGE_S = 60.0
_POWER_FUTURE_SKEW_S = 60.0
_MAX_WATTS = 10_000.0


def _fresh_power(status: HostStatus, now: float) -> HostPowerStatus | None:
    if not status.online:
        return None
    power = status.power or (status.latest.power if status.latest is not None else None)
    if power is None:
        return None
    age = now - power.observed_at
    if not -_POWER_FUTURE_SKEW_S <= age <= _POWER_FRESH_MAX_AGE_S:
        return None
    return power


def _sum_optional(values: list[float]) -> float | None:
    if not values:
        return None
    return round(min(_MAX_WATTS, sum(values)), 1)


def _compute_tdp_savings(
    powers: list[HostPowerStatus],
) -> tuple[float | None, float | None]:
    saved_pairs = [
        (p.cpu_baseline_tdp_w, p.cpu_cap_w)
        for p in powers
        if p.cpu_baseline_tdp_w is not None and p.cpu_cap_w is not None
    ]
    watts_saved = (
        round(min(_MAX_WATTS, sum(max(0.0, base - cap) for base, cap in saved_pairs)), 1)
        if saved_pairs
        else None
    )
    explicit_pcts = [p.tdp_reduction_pct for p in powers if p.tdp_reduction_pct is not None]
    if explicit_pcts:
        avg_pct = round(sum(explicit_pcts) / len(explicit_pcts), 1)
        return watts_saved, max(-100.0, min(100.0, avg_pct))
    total_base = sum(base for base, _ in saved_pairs)
    if saved_pairs and total_base > 0.0:
        derived = 100.0 * sum(base - cap for base, cap in saved_pairs) / total_base
        return watts_saved, round(max(-100.0, min(100.0, derived)), 1)
    return watts_saved, None


def _compute_circuit_budget(
    powers: list[HostPowerStatus],
) -> tuple[float | None, float | None]:
    limits: dict[str, float] = {}
    draws: dict[str, float] = {}
    for index, power in enumerate(powers):
        limit = power.circuit_max_continuous_w
        if limit is None or limit <= 0.0:
            continue
        key = power.circuit_name if power.circuit_name is not None else f"__host_{index}"
        limits[key] = max(limits.get(key, 0.0), limit)
        draw = power.chassis_power_w if power.chassis_power_w is not None else power.cpu_power_w
        if draw is not None:
            draws[key] = draws.get(key, 0.0) + draw
    if not limits:
        return None, None
    total_limit = round(min(_MAX_WATTS, sum(limits.values())), 1)
    if not draws or total_limit <= 0.0:
        return total_limit, None
    headroom = 100.0 * (total_limit - sum(draws.values())) / total_limit
    return total_limit, round(max(-100.0, min(100.0, headroom)), 1)


def fleet_efficiency_summary(
    statuses: Sequence[HostStatus],
    now: float,
    *,
    circuit_headroom_warn_pct: float = 20.0,
) -> FleetEfficiencySummary:
    """Aggregate live, sanitized power & thermal efficiency across online hosts."""
    active: list[tuple[HostStatus, HostPowerStatus]] = []
    for status in statuses:
        power = _fresh_power(status, now)
        if power is not None:
            active.append((status, power))

    observed_at = round(max(0.0, now), 3)
    if not active:
        return FleetEfficiencySummary(
            observed_at=observed_at,
            reporting_hosts=0,
            circuit_headroom_warn_pct=circuit_headroom_warn_pct,
        )

    powers = [power for _, power in active]
    cpu_watts = [p.cpu_power_w for p in powers if p.cpu_power_w is not None]
    cpu_caps = [p.cpu_cap_w for p in powers if p.cpu_cap_w is not None]
    baselines = [p.cpu_baseline_tdp_w for p in powers if p.cpu_baseline_tdp_w is not None]
    chassis_watts = [p.chassis_power_w for p in powers if p.chassis_power_w is not None]
    watts_saved, avg_tdp_reduction = _compute_tdp_savings(powers)
    circuit_max_w, circuit_headroom = _compute_circuit_budget(powers)

    temps = [
        status.latest.diagnostics.cpu_temp_max_c
        for status, _ in active
        if status.latest is not None
        and status.latest.diagnostics is not None
        and status.latest.diagnostics.cpu_temp_max_c is not None
    ]
    avg_temp = round(sum(temps) / len(temps), 1) if temps else None

    profile_counts: dict[PowerProfile, int] = {}
    for power in powers:
        profile_counts[power.profile] = profile_counts.get(power.profile, 0) + 1
    ordered_profiles: dict[PowerProfile, int] = dict(
        sorted(profile_counts.items(), key=lambda item: item[0].value)
    )

    return FleetEfficiencySummary(
        observed_at=observed_at,
        reporting_hosts=len(active),
        total_cpu_power_w=round(min(_MAX_WATTS, sum(cpu_watts)), 1),
        total_cpu_cap_w=_sum_optional(cpu_caps),
        total_baseline_tdp_w=_sum_optional(baselines),
        watts_saved_w=watts_saved,
        avg_tdp_reduction_pct=avg_tdp_reduction,
        total_chassis_power_w=_sum_optional(chassis_watts),
        circuit_max_continuous_w=circuit_max_w,
        circuit_headroom_pct=circuit_headroom,
        circuit_headroom_warn_pct=circuit_headroom_warn_pct,
        circuit_headroom_warn=(
            circuit_headroom is not None and circuit_headroom < circuit_headroom_warn_pct
        ),
        avg_peak_cpu_temp_c=avg_temp,
        profiles=ordered_profiles,
    )
