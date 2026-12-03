import { describe, expect, it } from "vitest";

import {
  buildHostGroupSummaryView,
  buildRuntimeEtaView,
  buildRuntimeMetricView,
  buildSlotsSummaryView,
} from "./git-ops-view";

describe("buildHostGroupSummaryView", () => {
  it("deduplicates host heartbeat across org lanes and sorts lanes deterministically", () => {
    const view = buildHostGroupSummaryView("dell-fsx3mn2", 20, [
      {
        host: "dell-fsx3mn2",
        lane: "talos-hq",
        age_s: 19,
        busy: 5,
        starting: 1,
        max: 12,
        queued: 2,
      },
      {
        host: "dell-fsx3mn2",
        lane: "forge-ci",
        age_s: 17,
        busy: 14,
        starting: 4,
        max: 24,
        queued: 0,
      },
      {
        host: "dell-jw22zc3",
        lane: "forge-ci",
        age_s: 5,
        busy: 1,
        max: 24,
        queued: 0,
      },
    ]);

    expect(view.host).toBe("dell-fsx3mn2");
    expect(view.isDell).toBe(true);
    expect(view.runningCount).toBe(20);
    expect(view.heartbeatAgeS).toBe(17);
    expect(view.heartbeatState).toBe("fresh");
    expect(view.holdReason).toBeNull();
    expect(view.lanes.map((lane) => lane.lane)).toEqual(["forge-ci", "talos-hq"]);
    expect(view.lanes[0]?.slotsLabel).toBe("14/24 slots");
    expect(view.lanes[0]?.starting).toBe(4);
    expect(view.lanes[0]?.queued).toBe(0);
    expect(view.lanes[1]?.slotsLabel).toBe("5/12 slots");
    expect(view.lanes[1]?.queued).toBe(2);
    expect(view.lanes[1]?.tooltip).toContain("per-org concurrency limits");
  });

  it("marks stale heartbeats, draining holds, and unavailable capacity", () => {
    const draining = buildHostGroupSummaryView("dell-jw22zc3", 1, [
      {
        host: "dell-jw22zc3",
        lane: "talos-hq",
        age_s: 45,
        busy: 1,
        max: 16,
        queued: 0,
        hold: { reason: "drain", age_s: 1590 },
      },
    ]);
    expect(draining.heartbeatState).toBe("stale");
    expect(draining.holdReason).toBe("draining");

    const expired = buildHostGroupSummaryView("dell-jw22zc3", 1, [
      { host: "dell-jw22zc3", lane: "forge-ci", age_s: 121, busy: 1, max: 24, queued: 0 },
    ]);
    expect(expired.heartbeatState).toBe("unavailable");
    expect(expired.lanes).toHaveLength(0);

    // Mixed fresh (10s) and stale (55s) lanes report the worst stale age, never "10s (stale)".
    const mixed = buildHostGroupSummaryView("dell-jw22zc3", 2, [
      { host: "dell-jw22zc3", lane: "forge-ci", age_s: 10, busy: 1, max: 24, queued: 0 },
      { host: "dell-jw22zc3", lane: "talos-hq", age_s: 55, busy: 1, max: 16, queued: 0 },
    ]);
    expect(mixed.heartbeatState).toBe("stale");
    expect(mixed.heartbeatAgeS).toBe(55);
  });
});

describe("buildRuntimeMetricView", () => {
  it("computes distinct p50 and p95 marker positions and band classification", () => {
    const normal = buildRuntimeMetricView({ elapsedS: 600, p50S: 900, p95S: 1800, samples: 12 });
    expect(normal.band).toBe("normal");
    expect(normal.statusTag).toBeNull();
    expect(normal.baselineText).toBe("p50 15m · p95 30m");
    expect(normal.p50Pct).not.toBeNull();
    expect(normal.p95Pct).not.toBeNull();
    expect(normal.p95Pct).toBeGreaterThan(normal.p50Pct ?? 0);

    const elevated = buildRuntimeMetricView({ elapsedS: 1200, p50S: 900, p95S: 1800, samples: 12 });
    expect(elevated.band).toBe("elevated");
    expect(elevated.statusTag).toBeNull();

    // High-variance job past 2x p50 but still within p95 stays elevated, not alarming below p95.
    const highVarianceWithinP95 = buildRuntimeMetricView({
      elapsedS: 1260,
      p50S: 600,
      p95S: 1500,
      samples: 12,
    });
    expect(highVarianceWithinP95.band).toBe("elevated");
    expect(highVarianceWithinP95.statusTag).toBeNull();

    const overP95 = buildRuntimeMetricView({ elapsedS: 1700, p50S: 900, p95S: 1500, samples: 12 });
    expect(overP95.band).toBe("over_p95");
    expect(overP95.statusTag).toBe(">p95");

    const overTypical = buildRuntimeMetricView({
      elapsedS: 2640,
      p50S: 1080,
      p95S: 2520,
      samples: 14,
    });
    expect(overTypical.band).toBe("over_typical");
    expect(overTypical.statusTag).toBe(">2× p50");
    expect(overTypical.tooltip).toContain("14 recent runs");
  });

  it("handles missing baseline and single-sample p50-only baselines gracefully", () => {
    const missing = buildRuntimeMetricView({ elapsedS: 3840, p50S: null, p95S: null, samples: 0 });
    expect(missing.band).toBe("no_baseline");
    expect(missing.primaryText).toBe("1h 4m");
    expect(missing.baselineText).toBe("no baseline");
    expect(missing.scaleMaxS).toBeNull();

    const single = buildRuntimeMetricView({ elapsedS: 40, p50S: 40, p95S: 40, samples: 1 });
    expect(single.band).toBe("normal");
    expect(single.p50Pct).toBe(40);
    expect(single.p95Pct).toBeNull();
    expect(single.baselineText).toBe("p50 40s");
  });
});

describe("buildSlotsSummaryView", () => {
  it("reports active busy slots without summing overlapping lane caps and splits draining load", () => {
    const summary = buildSlotsSummaryView([
      { host: "dell-fsx3mn2", lane: "forge-ci", age_s: 10, busy: 14, max: 24, queued: 2 },
      { host: "dell-fsx3mn2", lane: "talos-hq", age_s: 10, busy: 5, max: 12, queued: 1 },
      {
        host: "dell-jw22zc3",
        lane: "talos-hq",
        age_s: 12,
        busy: 1,
        max: 16,
        queued: 0,
        hold: { reason: "drain", age_s: 600 },
      },
    ]);
    expect(summary.display).toBe("20");
    expect(summary.caption).toBe("19 serving · 1 draining");
    expect(summary.display).not.toContain("/");
  });
});

describe("buildRuntimeEtaView", () => {
  it("formats normal remaining, wide range, overdue past p95, and queued wait+run ETAs", () => {
    const normal = buildRuntimeEtaView({
      basis: "step_profile",
      confidence: "high",
      remaining_p50_s: 840,
      remaining_p95_s: 1100,
      finish_at_p50: 1_800_000_840,
      finish_at_p95: 1_800_001_100,
      matched_steps: 4,
      total_remaining_steps: 4,
      samples: 12,
    });
    expect(normal?.text).toBe("~14m left");
    expect(normal?.tone).toBe("normal");
    expect(normal?.tooltip).toContain("step profile");

    const wide = buildRuntimeEtaView({
      basis: "job_survival",
      confidence: "medium",
      remaining_p50_s: 600,
      remaining_p95_s: 1500,
      finish_at_p50: 1_800_000_600,
      finish_at_p95: 1_800_001_500,
      samples: 6,
    });
    expect(wide?.text).toBe("~10m–25m left");

    const overdue = buildRuntimeEtaView({
      basis: "job_survival",
      confidence: "low",
      remaining_p50_s: null,
      remaining_p95_s: null,
      finish_at_p50: null,
      finish_at_p95: null,
      overdue_s: 480,
      samples: 8,
    });
    expect(overdue?.text).toBe("past p95 (+8m)");
    expect(overdue?.tone).toBe("overdue");

    const queued = buildRuntimeEtaView({
      basis: "queue_plus_job",
      confidence: "medium",
      remaining_p50_s: 1080,
      remaining_p95_s: 1500,
      finish_at_p50: 1_800_001_080,
      finish_at_p95: 1_800_001_500,
      queue_wait_p50_s: 120,
      samples: 10,
    });
    expect(queued?.text).toBe("~2m wait + ~16m run");
  });
});
