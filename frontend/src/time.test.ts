import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

import {
  formatClock,
  formatClockRange,
  formatDate,
  formatDateTime,
  formatDateTimeTooltip,
  formatLocalDay,
  formatRelativeAge,
  formatShortClock,
  formatTimeZoneLabel,
  fromUnixSeconds,
  parseLocalDateTimeInput,
  parseUtcTimestampMs,
  toWireIsoUtc,
} from "./time";

// 2026-12-03T02:15:30Z ->
//   America/Los_Angeles (PST, UTC-8): Wed, Dec 2, 2026, 18:15:30
//   UTC:                              Thu, Dec 3, 2026, 02:15:30
//   Asia/Tokyo (JST, UTC+9):          Thu, Dec 3, 2026, 11:15:30
const SAMPLE_MS = Date.UTC(2026, 11, 3, 2, 15, 30);

describe("blessed time-display API (src/time.ts)", () => {
  it("renders clocks consistently in explicit viewer timezones without 24:00 midnight bugs", () => {
    expect(formatClock(SAMPLE_MS, { locale: "en-US", timeZone: "America/Los_Angeles" })).toBe(
      "18:15:30 PST",
    );
    expect(
      formatClock(SAMPLE_MS, {
        locale: "en-US",
        timeZone: "America/Los_Angeles",
        includeTimeZone: false,
      }),
    ).toBe("18:15:30");
    expect(formatClock(SAMPLE_MS, { locale: "en-US", timeZone: "UTC" })).toBe("02:15:30 UTC");
    expect(formatClock(SAMPLE_MS, { locale: "en-US", timeZone: "Asia/Tokyo" })).toMatch(
      /^11:15:30 (?:JST|GMT\+9)$/,
    );

    // Midnight in America/Los_Angeles must format as 00:00:00, never 24:00:00
    const midnightLa = Date.UTC(2026, 11, 3, 8, 0, 0);
    expect(formatClock(midnightLa, { locale: "en-US", timeZone: "America/Los_Angeles" })).toBe(
      "00:00:00 PST",
    );
    expect(formatShortClock(midnightLa, { locale: "en-US", timeZone: "America/Los_Angeles" })).toBe(
      "00:00",
    );
  });

  it("renders clock ranges with one shared timezone label and handles DST transitions", () => {
    const endMs = SAMPLE_MS + 32_000;
    expect(
      formatClockRange(SAMPLE_MS, endMs, { locale: "en-US", timeZone: "America/Los_Angeles" }),
    ).toBe("18:15:30 → 18:16:02 PST");

    // Fall-back DST transition in America/Los_Angeles: 2026-11-01 08:59:50Z (01:59:50 PDT) -> 09:00:10Z (01:00:10 PST)
    const beforeFallBack = Date.UTC(2026, 10, 1, 8, 59, 50);
    const afterFallBack = Date.UTC(2026, 10, 1, 9, 0, 10);
    expect(
      formatClockRange(beforeFallBack, afterFallBack, {
        locale: "en-US",
        timeZone: "America/Los_Angeles",
      }),
    ).toBe("01:59:50 PDT → 01:00:10 PST");
  });

  it("renders dates, full datetimes, tooltips, and timezone labels in viewer timezones", () => {
    expect(formatDate(SAMPLE_MS, { locale: "en-US", timeZone: "America/Los_Angeles" })).toBe(
      "Dec 2, 2026",
    );
    expect(formatDate(SAMPLE_MS, { locale: "en-US", timeZone: "UTC" })).toBe("Dec 3, 2026");

    expect(formatDateTime(SAMPLE_MS, { locale: "en-US", timeZone: "America/Los_Angeles" })).toBe(
      "Dec 2, 2026, 18:15:30 PST",
    );
    expect(formatDateTime(SAMPLE_MS, { locale: "en-US", timeZone: "UTC" })).toBe(
      "Dec 3, 2026, 02:15:30 UTC",
    );

    expect(
      formatDateTimeTooltip(SAMPLE_MS, { locale: "en-US", timeZone: "America/Los_Angeles" }),
    ).toBe("Wed, Dec 2, 2026, 18:15:30 Pacific Standard Time");
    expect(formatDateTimeTooltip(SAMPLE_MS, { locale: "en-US", timeZone: "UTC" })).toBe(
      "Thu, Dec 3, 2026, 02:15:30 Coordinated Universal Time",
    );

    expect(
      formatTimeZoneLabel(SAMPLE_MS, { locale: "en-US", timeZone: "America/Los_Angeles" }),
    ).toBe("PST");
    expect(
      formatTimeZoneLabel(Date.UTC(2026, 6, 1, 12, 0, 0), {
        locale: "en-US",
        timeZone: "America/Los_Angeles",
      }),
    ).toBe("PDT");
    expect(formatTimeZoneLabel(SAMPLE_MS, { locale: "en-US", timeZone: "UTC" })).toBe("UTC");
  });

  it("buckets local calendar days in the viewer timezone rather than UTC", () => {
    expect(formatLocalDay(SAMPLE_MS, { timeZone: "America/Los_Angeles" })).toBe("2026-12-02");
    expect(formatLocalDay(SAMPLE_MS, { timeZone: "UTC" })).toBe("2026-12-03");
    expect(formatLocalDay(SAMPLE_MS, { timeZone: "Asia/Tokyo" })).toBe("2026-12-03");
  });

  it("parses UTC ISO timestamps safely including naive timestamps missing Z", () => {
    expect(parseUtcTimestampMs("2026-12-03T02:15:30Z")).toBe(SAMPLE_MS);
    expect(parseUtcTimestampMs("2026-12-03T02:15:30.000Z")).toBe(SAMPLE_MS);
    expect(parseUtcTimestampMs("2026-12-03T02:15:30.250Z")).toBe(SAMPLE_MS + 250);
    // Naive ISO and SQLite space-separated timestamps MUST be interpreted as UTC, never local
    expect(parseUtcTimestampMs("2026-12-03T02:15:30")).toBe(SAMPLE_MS);
    expect(parseUtcTimestampMs("2026-12-03 02:15:30")).toBe(SAMPLE_MS);
    // Explicit offsets
    expect(parseUtcTimestampMs("2026-12-02T18:15:30-08:00")).toBe(SAMPLE_MS);
    expect(parseUtcTimestampMs("2026-12-03T11:15:30+09:00")).toBe(SAMPLE_MS);
    expect(parseUtcTimestampMs("2026-12-03T11:15:30+0900")).toBe(SAMPLE_MS);
    // Date-only
    expect(parseUtcTimestampMs("2026-12-03")).toBe(Date.UTC(2026, 11, 3, 0, 0, 0));
    // Invalid / malformed / calendar rollover
    expect(parseUtcTimestampMs(null)).toBeNull();
    expect(parseUtcTimestampMs(undefined)).toBeNull();
    expect(parseUtcTimestampMs("")).toBeNull();
    expect(parseUtcTimestampMs("not-a-timestamp")).toBeNull();
    expect(parseUtcTimestampMs("2026-02-30T12:00:00Z")).toBeNull();
    expect(parseUtcTimestampMs("2026-12-03T25:00:00Z")).toBeNull();
  });

  it("parses HTML datetime-local inputs strictly in local time and rejects invalid values", () => {
    const parsed = parseLocalDateTimeInput("2026-12-03T14:30");
    expect(parsed).not.toBeNull();
    if (parsed !== null) {
      expect(formatLocalDay(parsed)).toBe("2026-12-03");
      expect(formatClock(parsed, { includeTimeZone: false })).toBe("14:30:00");
    }

    const withSeconds = parseLocalDateTimeInput("2026-12-03T14:30:45");
    expect(withSeconds).not.toBeNull();
    if (withSeconds !== null) {
      expect(formatClock(withSeconds, { includeTimeZone: false })).toBe("14:30:45");
    }

    expect(parseLocalDateTimeInput("")).toBeNull();
    expect(parseLocalDateTimeInput("2026-02-30T12:00")).toBeNull();
    expect(parseLocalDateTimeInput("2026-12-03")).toBeNull();
    expect(parseLocalDateTimeInput("2026-12-03T14:30Z")).toBeNull();
  });

  it("handles Unix seconds conversion, relative ages, wire ISO, and non-finite inputs gracefully", () => {
    expect(fromUnixSeconds(1_800_000_000)).toBe(1_800_000_000_000);
    expect(Number.isNaN(fromUnixSeconds(Number.NaN))).toBe(true);
    expect(Number.isNaN(fromUnixSeconds(Number.POSITIVE_INFINITY))).toBe(true);

    expect(formatRelativeAge(42)).toBe("42s ago");
    expect(formatRelativeAge(-5)).toBe("0s ago");
    expect(formatRelativeAge(Number.NaN)).toBe("—");

    expect(toWireIsoUtc(SAMPLE_MS)).toBe("2026-12-03T02:15:30Z");
    expect(toWireIsoUtc(SAMPLE_MS + 125)).toBe("2026-12-03T02:15:30.125Z");
    expect(toWireIsoUtc(Number.NaN)).toBe("");

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(formatClock(bad)).toBe("—");
      expect(formatShortClock(bad)).toBe("—");
      expect(formatDate(bad)).toBe("—");
      expect(formatDateTime(bad)).toBe("—");
      expect(formatDateTimeTooltip(bad)).toBe("—");
      expect(formatLocalDay(bad)).toBe("—");
      expect(formatClockRange(bad, bad)).toBe("—");
      expect(formatTimeZoneLabel(bad)).toBe("");
    }
  });
});

describe("ESLint enforcement: forge-time/use-blessed-time-api", () => {
  const frontendRoot = new URL("..", import.meta.url).pathname;
  const nonBlessedFile = new URL("./format.ts", import.meta.url).pathname;
  const blessedFile = new URL("./time.ts", import.meta.url).pathname;
  const eslint = new ESLint({ cwd: frontendRoot });

  async function timeRuleErrors(code: string, filePath = nonBlessedFile): Promise<string[]> {
    const [result] = await eslint.lintText(code, { filePath });
    return (result?.messages ?? [])
      .filter((msg) => msg.ruleId === "forge-time/use-blessed-time-api")
      .map((msg) => msg.message);
  }

  it("RED: rejects raw Date display, calendar getters, Date.parse, new Date(str), and Intl.DateTimeFormat outside src/time.ts", async () => {
    const forbiddenSnippets = [
      "export function f(x: number): string { return new Date(x).toLocaleTimeString(); }\n",
      "export function f(x: number): string { return new Date(x).toLocaleDateString(); }\n",
      "export function f(x: number): string { return new Date(x).toLocaleString(); }\n",
      "export function f(x: number): string { const d = new Date(x); return d.toLocaleString(); }\n",
      "export function f(x: number): string { return new Date(x).toISOString(); }\n",
      "export function f(x: number): string { return new Date(x).toUTCString(); }\n",
      "export function f(x: number): number { const d = new Date(x); return d.getUTCHours(); }\n",
      "export function f(s: string): number { return Date.parse(s); }\n",
      'export function f(): number { return new Date("2026-12-03T02:00:00").getTime(); }\n',
      "export function f(x: number): string { return new Intl.DateTimeFormat().format(x); }\n",
    ];

    for (const snippet of forbiddenSnippets) {
      const errors = await timeRuleErrors(snippet);
      expect(errors.length, `Expected lint error for: ${snippet}`).toBeGreaterThan(0);
      expect(errors[0]).toContain("src/time.ts");
    }
  }, 15_000);

  it("GREEN: allows blessed src/time.ts callers, number.toLocaleString, Date.now(), Date.UTC(), and internal src/time.ts implementation", async () => {
    const allowedSnippets = [
      'import { formatClock, formatDateTime } from "./time";\nexport function f(x: number): string { return `${formatClock(x)} ${formatDateTime(x)}`; }\n',
      'export function f(v: number): string { return v.toLocaleString("en-US", { maximumFractionDigits: 1 }); }\n',
      "export function f(): number { return Date.now() - Date.UTC(2026, 11, 3, 0, 0, 0); }\n",
    ];

    for (const snippet of allowedSnippets) {
      const errors = await timeRuleErrors(snippet);
      expect(errors, `Unexpected lint error for: ${snippet}`).toEqual([]);
    }

    // Blessed module itself is permitted to use raw Date / Intl.DateTimeFormat
    const internalErrors = await timeRuleErrors(
      "export function f(x: number): string { return new Intl.DateTimeFormat().format(new Date(x)); }\n",
      blessedFile,
    );
    expect(internalErrors).toEqual([]);
  });
});
