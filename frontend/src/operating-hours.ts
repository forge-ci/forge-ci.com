// Shared operating-hours types, valibot parser, and conditional display helpers (forge-ci.com#222).
import * as v from "valibot";

export const ScheduleStateSchema = v.picklist([
  "always_on",
  "active",
  "draining",
  "force_kill",
  "scheduled_off",
]);
export const ScheduleModeSchema = v.picklist(["always_on", "scheduled"]);
export const WakeModeSchema = v.picklist(["manual", "rtc", "idrac"]);

export type ScheduleState = v.InferOutput<typeof ScheduleStateSchema>;
export type ScheduleMode = v.InferOutput<typeof ScheduleModeSchema>;
export type WakeMode = v.InferOutput<typeof WakeModeSchema>;

export const OperatingHoursEvaluationSchema = v.object({
  state: v.optional(ScheduleStateSchema, "always_on"),
  is_non_24_7: v.optional(v.boolean(), false),
  override_active: v.optional(v.boolean(), false),
  next_transition_at_ms: v.optional(v.nullable(v.number()), null),
  cycle_key: v.optional(v.nullable(v.string()), null),
  force_kill_at_ms: v.optional(v.nullable(v.number()), null),
  resume_at_ms: v.optional(v.nullable(v.number()), null),
  summary: v.optional(v.nullable(v.string()), null),
});

export const HostOperatingHoursSchema = v.object({
  mode: v.optional(ScheduleModeSchema, "always_on"),
  timezone: v.optional(v.string(), "UTC"),
  days_mask: v.optional(v.number(), 127),
  drain_start_local: v.optional(v.nullable(v.string()), null),
  force_kill_local: v.optional(v.nullable(v.string()), null),
  resume_local: v.optional(v.nullable(v.string()), null),
  poweroff_on_drain: v.optional(v.boolean(), true),
  wake_mode: v.optional(WakeModeSchema, "manual"),
  alarm_on_missed_wake: v.optional(v.boolean(), false),
  override_until_ms: v.optional(v.nullable(v.number()), null),
  revision: v.optional(v.number(), 0),
  evaluation: v.optional(OperatingHoursEvaluationSchema, () => ({
    state: "always_on" as const,
    is_non_24_7: false,
    override_active: false,
    next_transition_at_ms: null,
    cycle_key: null,
    force_kill_at_ms: null,
    resume_at_ms: null,
    summary: null,
  })),
});

export type OperatingHoursEvaluation = v.InferOutput<typeof OperatingHoursEvaluationSchema>;
export type HostOperatingHours = v.InferOutput<typeof HostOperatingHoursSchema>;

export function parseOperatingHours(value: unknown): HostOperatingHours | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = v.safeParse(HostOperatingHoursSchema, value);
  if (!parsed.success) return undefined;
  const out = parsed.output;
  if (out.mode === "scheduled" && !out.evaluation.is_non_24_7) {
    return { ...out, evaluation: { ...out.evaluation, is_non_24_7: true } };
  }
  return out;
}

/** True ONLY when the host is configured with a non-24/7 operating-hours schedule. */
export function isNon24x7(oh: HostOperatingHours | null | undefined): oh is HostOperatingHours {
  return oh?.evaluation.is_non_24_7 === true;
}

/** True when an offline host is intentionally off under its quiet-hours / manual-wake schedule. */
export function isScheduledOffNow(oh: HostOperatingHours | null | undefined): boolean {
  if (!isNon24x7(oh)) return false;
  if (
    oh.evaluation.state === "scheduled_off" ||
    oh.evaluation.state === "force_kill" ||
    oh.evaluation.state === "draining"
  ) {
    return true;
  }
  return oh.wake_mode === "manual" && !oh.alarm_on_missed_wake;
}

export function isScheduledDraining(oh: HostOperatingHours | null | undefined): boolean {
  return (
    isNon24x7(oh) && (oh.evaluation.state === "draining" || oh.evaluation.state === "force_kill")
  );
}

/**
 * Compact display text for abnormal (non-24/7) operating hours.
 * Returns `null` for normal 24/7 hosts so zero UI chrome is rendered for them.
 */
export function formatOperatingHoursBadge(
  oh: HostOperatingHours | null | undefined,
): string | null {
  if (!isNon24x7(oh)) return null;
  const summary = oh.evaluation.summary;
  if (summary !== null && summary !== "") {
    return oh.evaluation.override_active ? `${summary} · awake override` : summary;
  }
  const drain = oh.drain_start_local ?? "22:00";
  const kill = oh.force_kill_local ?? "23:30";
  const resume = oh.resume_local;
  const base =
    resume !== null
      ? `${resume}–${drain} ${oh.timezone} (kill ${kill})`
      : `Drain ${drain} · kill ${kill} ${oh.timezone}`;
  return oh.evaluation.override_active ? `${base} · awake override` : base;
}

export function parseWakeMode(raw: string): WakeMode {
  if (raw === "rtc" || raw === "idrac") return raw;
  return "manual";
}
