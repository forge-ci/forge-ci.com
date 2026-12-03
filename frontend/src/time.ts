// Blessed time-display and timestamp-parsing module for the Forge CI dashboard.
//
// ALL user-facing dates, clocks, chart ticks, day buckets, and tooltips across
// the frontend MUST go through this module so timestamps render consistently in
// the viewer's local timezone with explicit timezone context. Direct raw Date
// formatting outside this file is forbidden by ESLint (`forge-time/use-blessed-time-api`).

import { duration } from "./format";

export interface TimeFormatOptions {
  /** Override locale (defaults to the viewer's browser locale). Primarily for tests. */
  readonly locale?: string;
  /** Override IANA time zone (defaults to the viewer's local time zone). Primarily for tests. */
  readonly timeZone?: string;
}

export interface ClockFormatOptions extends TimeFormatOptions {
  /** Include the short timezone abbreviation (e.g. `PST`, `UTC`). Defaults to `true`. */
  readonly includeTimeZone?: boolean;
}

const DASH = "—";

const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|z|[+-]\d{2}(?::?\d{2})?)?$/;
const LOCAL_INPUT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

function buildFormatter(
  base: Intl.DateTimeFormatOptions,
  options?: TimeFormatOptions,
): Intl.DateTimeFormat {
  const fullOptions: Intl.DateTimeFormatOptions =
    options?.timeZone !== undefined ? { ...base, timeZone: options.timeZone } : base;
  return new Intl.DateTimeFormat(options?.locale, fullOptions);
}

// Cached default formatters for the hot paths (viewer's browser locale & local timezone).
const defaultClockWithTz = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "short",
});

const defaultClockNoTz = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

const defaultShortClock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const defaultDate = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
});

const defaultDateTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "short",
});

const defaultDateTimeTooltip = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "long",
});

const defaultLocalDay = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  numberingSystem: "latn",
});

const defaultTimeZonePart = new Intl.DateTimeFormat(undefined, {
  timeZoneName: "short",
});

function hasOverrides(options?: TimeFormatOptions): boolean {
  return options?.locale !== undefined || options?.timeZone !== undefined;
}

/** Convert Unix epoch seconds to Unix epoch milliseconds. */
export function fromUnixSeconds(unixSeconds: number): number {
  return Number.isFinite(unixSeconds) ? unixSeconds * 1000 : Number.NaN;
}

/**
 * Parse a server/wire ISO-8601 or RFC-3339 timestamp string to UTC epoch milliseconds.
 *
 * Naive ISO datetimes (missing `Z` or `±HH:MM`, including SQLite `YYYY-MM-DD HH:MM:SS`)
 * are explicitly interpreted as UTC rather than browser-local time.
 * Returns `null` for empty, malformed, or calendar-invalid strings.
 */
export function parseUtcTimestampMs(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  const dateOnly = ISO_DATE_ONLY_RE.exec(trimmed);
  if (dateOnly !== null) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const ms = Date.UTC(year, month - 1, day);
    const check = new Date(ms);
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      return null;
    }
    return ms;
  }

  const dt = ISO_DATETIME_RE.exec(trimmed);
  if (dt !== null) {
    const year = Number(dt[1]);
    const month = Number(dt[2]);
    const day = Number(dt[3]);
    const hour = Number(dt[4]);
    const minute = Number(dt[5]);
    const second = dt[6] !== undefined ? Number(dt[6]) : 0;
    const fracRaw = dt[7] ?? "";
    const tz = dt[8];

    if (hour > 23 || minute > 59 || second > 59) return null;
    // Validate the wall-clock calendar date before applying any offset.
    const calCheck = new Date(Date.UTC(year, month - 1, day));
    if (
      calCheck.getUTCFullYear() !== year ||
      calCheck.getUTCMonth() !== month - 1 ||
      calCheck.getUTCDate() !== day
    ) {
      return null;
    }

    const millis = fracRaw.length > 0 ? Number(fracRaw.slice(0, 3).padEnd(3, "0")) : 0;
    const baseUtc = Date.UTC(year, month - 1, day, hour, minute, second, millis);
    if (tz === undefined || tz === "Z" || tz === "z") {
      return baseUtc;
    }

    const sign = tz.startsWith("-") ? -1 : 1;
    const digits = tz.slice(1).replace(":", "");
    const offHours = Number(digits.slice(0, 2));
    const offMins = digits.length >= 4 ? Number(digits.slice(2, 4)) : 0;
    if (offHours > 23 || offMins > 59) return null;
    return baseUtc - sign * (offHours * 60 + offMins) * 60_000;
  }

  return null;
}

/**
 * Parse an HTML `<input type="datetime-local">` value (`YYYY-MM-DDTHH:mm[:ss[.sss]]`)
 * strictly in the viewer's local timezone into UTC epoch milliseconds.
 * Returns `null` for empty, malformed, or calendar-invalid values.
 */
export function parseLocalDateTimeInput(value: string): number | null {
  const trimmed = value.trim();
  const match = LOCAL_INPUT_RE.exec(trimmed);
  if (match === null) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const ms = match[7] !== undefined ? Number(match[7].padEnd(3, "0")) : 0;

  if (hour > 23 || minute > 59 || second > 59) return null;

  const local = new Date(year, month - 1, day, hour, minute, second, ms);
  if (
    local.getFullYear() !== year ||
    local.getMonth() !== month - 1 ||
    local.getDate() !== day ||
    local.getHours() !== hour ||
    local.getMinutes() !== minute ||
    local.getSeconds() !== second
  ) {
    return null;
  }
  return local.getTime();
}

/** Short viewer timezone abbreviation at the given instant (e.g. `PST`, `PDT`, `UTC`, `GMT+9`). */
export function formatTimeZoneLabel(unixMs?: number, options?: TimeFormatOptions): string {
  const ms = unixMs ?? Date.now();
  if (!Number.isFinite(ms)) return "";
  const formatter = hasOverrides(options)
    ? buildFormatter({ timeZoneName: "short" }, options)
    : defaultTimeZonePart;
  const tzPart = formatter.formatToParts(new Date(ms)).find((part) => part.type === "timeZoneName");
  return tzPart?.value ?? formatter.resolvedOptions().timeZone;
}

/** Local 24-hour clock with seconds (e.g. `18:15:30 PST`, or `18:15:30` if `includeTimeZone: false`). */
export function formatClock(unixMs: number, options?: ClockFormatOptions): string {
  if (!Number.isFinite(unixMs)) return DASH;
  const includeTimeZone = options?.includeTimeZone ?? true;
  if (!hasOverrides(options)) {
    return (includeTimeZone ? defaultClockWithTz : defaultClockNoTz).format(new Date(unixMs));
  }
  return buildFormatter(
    {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      ...(includeTimeZone ? { timeZoneName: "short" } : {}),
    },
    options,
  ).format(new Date(unixMs));
}

/** Local clock range (e.g. `18:15:30 → 18:16:02 PST`; shows both zones across DST shifts). */
export function formatClockRange(
  startMs: number,
  endMs: number,
  options?: TimeFormatOptions,
): string {
  const startValid = Number.isFinite(startMs);
  const endValid = Number.isFinite(endMs);
  if (!startValid && !endValid) return DASH;
  if (!startValid) return `${DASH} → ${formatClock(endMs, options)}`;
  if (!endValid) return `${formatClock(startMs, options)} → ${DASH}`;
  const startZone = formatTimeZoneLabel(startMs, options);
  const endZone = formatTimeZoneLabel(endMs, options);
  if (startZone === endZone) {
    return `${formatClock(startMs, { ...options, includeTimeZone: false })} → ${formatClock(endMs, options)}`;
  }
  return `${formatClock(startMs, options)} → ${formatClock(endMs, options)}`;
}

/** Compact local 24-hour clock (`HH:mm`) for dense chart X-axis ticks. */
export function formatShortClock(unixMs: number, options?: TimeFormatOptions): string {
  if (!Number.isFinite(unixMs)) return DASH;
  if (!hasOverrides(options)) {
    return defaultShortClock.format(new Date(unixMs));
  }
  return buildFormatter({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }, options).format(
    new Date(unixMs),
  );
}

/** Local calendar date (e.g. `Dec 2, 2026`). */
export function formatDate(unixMs: number, options?: TimeFormatOptions): string {
  if (!Number.isFinite(unixMs)) return DASH;
  if (!hasOverrides(options)) {
    return defaultDate.format(new Date(unixMs));
  }
  return buildFormatter({ month: "short", day: "numeric", year: "numeric" }, options).format(
    new Date(unixMs),
  );
}

/** Local date + 24-hour clock + short timezone abbreviation (e.g. `Dec 2, 2026, 18:15:30 PST`). */
export function formatDateTime(unixMs: number, options?: TimeFormatOptions): string {
  if (!Number.isFinite(unixMs)) return DASH;
  if (!hasOverrides(options)) {
    return defaultDateTime.format(new Date(unixMs));
  }
  return buildFormatter(
    {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    },
    options,
  ).format(new Date(unixMs));
}

/**
 * Full local date, time, and long timezone name for hover tooltips (`title` attributes),
 * e.g. `Wed, Dec 2, 2026, 18:15:30 Pacific Standard Time`.
 */
export function formatDateTimeTooltip(unixMs: number, options?: TimeFormatOptions): string {
  if (!Number.isFinite(unixMs)) return DASH;
  if (!hasOverrides(options)) {
    return defaultDateTimeTooltip.format(new Date(unixMs));
  }
  return buildFormatter(
    {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "long",
    },
    options,
  ).format(new Date(unixMs));
}

/**
 * Sortable local calendar day (`YYYY-MM-DD`) in the viewer's local timezone.
 * Used for bucketing and displaying incidents by local day.
 */
export function formatLocalDay(unixMs: number, options?: TimeFormatOptions): string {
  if (!Number.isFinite(unixMs)) return DASH;
  const formatter =
    options?.timeZone !== undefined
      ? new Intl.DateTimeFormat("en-US", {
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          numberingSystem: "latn",
          timeZone: options.timeZone,
        })
      : defaultLocalDay;
  const parts = formatter.formatToParts(new Date(unixMs));
  const year = parts.find((part) => part.type === "year")?.value ?? "";
  const month = parts.find((part) => part.type === "month")?.value ?? "";
  const day = parts.find((part) => part.type === "day")?.value ?? "";
  return year !== "" && month !== "" && day !== "" ? `${year}-${month}-${day}` : DASH;
}

/** Relative age label from elapsed seconds (e.g. `12s ago`, `3m ago`, `2h 10m ago`). */
export function formatRelativeAge(ageSeconds: number): string {
  if (!Number.isFinite(ageSeconds)) return DASH;
  return `${duration(Math.max(0, ageSeconds))} ago`;
}

/**
 * Machine-readable UTC ISO-8601 serializer for wire payloads, `<time datetime>` attributes,
 * and test fixtures ONLY. Never render this string as visible UI text.
 */
export function toWireIsoUtc(unixMs: number): string {
  if (!Number.isFinite(unixMs)) return "";
  return new Date(unixMs).toISOString().replace(/\.000Z$/, "Z");
}
