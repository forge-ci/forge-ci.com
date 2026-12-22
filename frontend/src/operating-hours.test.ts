import { describe, expect, it } from "vitest";

import { hostStatus } from "./app/hosts/model";
import { evaluateHost, evaluateSystemHealth } from "./attestation-model";
import {
  formatOperatingHoursBadge,
  isNon24x7,
  isScheduledOffNow,
  type HostOperatingHours,
} from "./operating-hours";

const SCHEDULED_OFF: HostOperatingHours = {
  mode: "scheduled",
  timezone: "America/Los_Angeles",
  days_mask: 127,
  drain_start_local: "22:00",
  force_kill_local: "23:30",
  resume_local: "08:00",
  poweroff_on_drain: true,
  wake_mode: "manual",
  alarm_on_missed_wake: false,
  override_until_ms: null,
  revision: 1,
  evaluation: {
    state: "scheduled_off",
    is_non_24_7: true,
    override_active: false,
    next_transition_at_ms: null,
    cycle_key: null,
    force_kill_at_ms: null,
    resume_at_ms: null,
    summary: "08:00–22:00 PT (kill 23:30)",
  },
};

const ALWAYS_ON: HostOperatingHours = {
  mode: "always_on",
  timezone: "UTC",
  days_mask: 127,
  drain_start_local: null,
  force_kill_local: null,
  resume_local: null,
  poweroff_on_drain: false,
  wake_mode: "manual",
  alarm_on_missed_wake: false,
  override_until_ms: null,
  revision: 0,
  evaluation: {
    state: "always_on",
    is_non_24_7: false,
    override_active: false,
    next_transition_at_ms: null,
    cycle_key: null,
    force_kill_at_ms: null,
    resume_at_ms: null,
    summary: null,
  },
};

describe("operating-hours display and quiet-hours suppression (#222)", () => {
  it("hides operating hours badge completely for 24/7 hosts and shows it only when non-24/7", () => {
    expect(isNon24x7(undefined)).toBe(false);
    expect(isNon24x7(ALWAYS_ON)).toBe(false);
    expect(formatOperatingHoursBadge(undefined)).toBeNull();
    expect(formatOperatingHoursBadge(ALWAYS_ON)).toBeNull();

    expect(isNon24x7(SCHEDULED_OFF)).toBe(true);
    expect(formatOperatingHoursBadge(SCHEDULED_OFF)).toBe("08:00–22:00 PT (kill 23:30)");
  });

  it("renders Scheduled off instead of Silent for scheduled-off hosts while keeping 24/7 hosts alarming", () => {
    expect(isScheduledOffNow(SCHEDULED_OFF)).toBe(true);
    expect(hostStatus(undefined, 1000, SCHEDULED_OFF)).toEqual({
      kind: "none",
      text: "Scheduled off",
    });
    expect(hostStatus(undefined, 1000, ALWAYS_ON)).toEqual({
      kind: "none",
      text: "No data yet",
    });
  });

  it("excludes scheduled-off workers from attestation unreachable/degraded alarms", () => {
    const offWorker = evaluateHost(
      {
        id: "dell-jw22zc3",
        label: "dell-jw22zc3",
        online: false,
        lastSeen: null,
        attestation: undefined,
        scheduledOff: true,
      },
      1000,
    );
    expect(offWorker.state).toBe("scheduled-off");

    const liveWorker = evaluateHost(
      {
        id: "dell-jw09673",
        label: "dell-jw09673",
        online: true,
        lastSeen: 999,
        attestation: {
          observedAt: 999,
          running: 0,
          cpuPct: 0,
          requests: [],
        },
        scheduledOff: false,
      },
      1000,
    );
    expect(liveWorker.state).toBe("reporting");

    const verdict = evaluateSystemHealth("ok", null, [offWorker, liveWorker], [], []);
    expect(verdict.level).toBe("nominal");
    expect(verdict.findings.some((f) => f.text.includes("unreachable"))).toBe(false);
  });
});
