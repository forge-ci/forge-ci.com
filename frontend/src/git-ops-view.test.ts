import { describe, expect, it } from "vitest";

import {
  buildEnhancedJobRowView,
  buildHostGroupSummaryView,
  buildHostOrgSubgroups,
  buildOrgGroupViews,
  buildRuntimeEtaView,
  buildRuntimeMetricView,
  buildSlotsSummaryView,
  buildStepProgressView,
  type JobViewInput,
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

    // Fewer than 3 historical samples must stay elevated, never alarming red/amber.
    const twoSamplesSlow = buildRuntimeMetricView({
      elapsedS: 1800,
      p50S: 300,
      p95S: 400,
      samples: 2,
    });
    expect(twoSamplesSlow.band).toBe("elevated");
    expect(twoSamplesSlow.statusTag).toBeNull();

    const threeSamplesSlow = buildRuntimeMetricView({
      elapsedS: 1800,
      p50S: 300,
      p95S: 400,
      samples: 3,
    });
    expect(threeSamplesSlow.band).toBe("over_typical");
    expect(threeSamplesSlow.statusTag).toBe(">2× p50");
  });
});

describe("buildSlotsSummaryView", () => {
  it("reports busy/N physical worker capacity across hosts without summing overlapping lane caps and splits quick/admin vs worker rows", () => {
    const summary = buildSlotsSummaryView(
      [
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
      ],
      { busy: 3, total: 16 },
    );
    // Physical capacity: max(24, 12) on fsx3mn2 + 16 on jw22zc3 = 40 (not 52).
    expect(summary.totalCapacity).toBe(40);
    expect(summary.display).toBe("20/40");
    expect(summary.quickDisplay).toBe("3/16");
    expect(summary.workerDisplay).toBe("20/40");
    expect(summary.rows).toEqual([
      { label: "Quick/admin", value: "3/16" },
      { label: "Workers", value: "20/40" },
    ]);
    expect(summary.caption).toBe("19 serving · 1 draining");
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

describe("buildOrgGroupViews & buildEnhancedJobRowView", () => {
  const baseJob: JobViewInput = {
    id: 1,
    run_id: 10,
    repo: "FastLED/FastLED",
    workflow: "CI",
    name: "Compile",
    branch: "main",
    conclusion: null,
    runner_name: "dell-fsx3mn2-dyn-fastled-3-jit-0123456789abcdef",
    runner: null,
    placement: "Dell",
    html_url: null,
    head_sha: "abcdef1234567890",
    actor: "zackees",
    pr_number: 99,
    labels: ["forge-pool"],
    ref: "pr",
    state: "running",
    host: "dell-fsx3mn2",
    stale: false,
    completed_at: null,
    waited_s: 45,
    runtime_s: 1500,
    typical_s: 600,
    p95_s: 1200,
    baseline_samples: 10,
    eta: {
      basis: "step_profile",
      confidence: "high",
      remaining_p50_s: 300,
      remaining_p95_s: 420,
      finish_at_p50: 1_800_000_300,
      finish_at_p95: 1_800_000_420,
      samples: 10,
    },
    steps: [
      ["Checkout", "completed", "success"],
      ["Compile", "in_progress", null],
      ["Test", "queued", null],
    ],
  };

  it("matches org lanes case-insensitively, sorts orgs by active count, and computes step progress", () => {
    const step = buildStepProgressView(baseJob);
    expect(step.kind).toBe("running");
    if (step.kind === "running") {
      expect(step.counterText).toBe("2/3");
      expect(step.stepText).toBe("Compile");
    }

    const row = buildEnhancedJobRowView(baseJob, { groupMode: "org", nowS: 1_800_000_000 });
    expect(row.repoDisplay).toBe("FastLED");
    expect(row.tone).toBe("running_over_typical");
    expect(row.notableWait?.text).toBe("waited 45s");

    const groups = buildOrgGroupViews(
      [
        baseJob,
        {
          ...baseJob,
          id: 2,
          repo: "forge-ci/soldr",
          state: "queued",
          runtime_s: null,
          waited_s: 90,
        },
        {
          ...baseJob,
          id: 3,
          repo: "forge-ci/reld",
          state: "running",
          runtime_s: 300,
          typical_s: 600,
          p95_s: 900,
        },
      ],
      [
        { host: "dell-fsx3mn2", lane: "fastled", age_s: 8, busy: 2, max: 8, queued: 0 },
        { host: "dell-fsx3mn2", lane: "forge-ci", age_s: 8, busy: 14, max: 24, queued: 1 },
      ],
      1_800_000_000,
    );
    expect(groups.map((g) => g.org)).toEqual(["forge-ci", "FastLED"]);
    expect(groups[0]?.rows[0]?.state).toBe("queued");
    expect(groups[0]?.lanes[0]?.ratioText).toBe("14/24");
    expect(groups[1]?.lanes[0]?.ratioText).toBe("2/8");
    expect(groups[1]?.health?.kind).toBe("slow");
    expect(groups[1]?.etaSummaryText).toBe("~5m left");

    // Overdue job takes precedence over sibling remaining ETA in org header summary.
    const mixedOverdueGroups = buildOrgGroupViews(
      [
        {
          ...baseJob,
          id: 10,
          eta: {
            basis: "job_survival",
            confidence: "low",
            remaining_p50_s: null,
            remaining_p95_s: null,
            finish_at_p50: null,
            finish_at_p95: null,
            overdue_s: 300,
            samples: 6,
          },
        },
        {
          ...baseJob,
          id: 11,
          eta: {
            basis: "step_profile",
            confidence: "high",
            remaining_p50_s: 120,
            remaining_p95_s: 180,
            finish_at_p50: 1_800_000_120,
            finish_at_p95: 1_800_000_180,
            samples: 10,
          },
        },
      ],
      [],
      1_800_000_000,
    );
    expect(mixedOverdueGroups[0]?.etaSummaryText).toBe("past p95");
  });

  it("deduplicates queued wait signals on org headers and flags >24h waits as severe", () => {
    const queued8m: JobViewInput = {
      ...baseJob,
      id: 21,
      repo: "obs-rust/obs-studio",
      state: "queued",
      runtime_s: null,
      waited_s: 480,
      eta: null,
    };
    const queued106d: JobViewInput = {
      ...baseJob,
      id: 22,
      repo: "forge-ci/soldr",
      state: "queued",
      runtime_s: null,
      waited_s: 106 * 86_400 + 16 * 3600,
      eta: null,
    };
    const groups = buildOrgGroupViews([queued8m, queued106d], [], 1_800_000_000);
    const forge = groups.find((g) => g.org === "forge-ci");
    const obs = groups.find((g) => g.org === "obs-rust");
    expect(obs?.health?.kind).toBe("waiting");
    if (obs?.health?.kind === "waiting") {
      expect(obs.health.severe).toBe(false);
      expect(obs.health.text).toBe("oldest wait 8m");
    }
    expect(obs?.metricText).toBeNull();
    expect(forge?.health?.kind).toBe("waiting");
    if (forge?.health?.kind === "waiting") {
      expect(forge.health.severe).toBe(true);
      expect(forge.health.text).toContain("stale wait");
    }
    expect(forge?.metricText).toBeNull();
  });

  it("groups running jobs inside a runner host by repo org with lane slot metadata", () => {
    const subgroups = buildHostOrgSubgroups(
      "dell-fsx3mn2",
      [
        { ...baseJob, id: 31, repo: "forge-ci/soldr", runtime_s: 300 },
        { ...baseJob, id: 32, repo: "forge-ci/reld", runtime_s: 900 },
        { ...baseJob, id: 33, repo: "talos-hq/clud", runtime_s: 450 },
      ],
      [
        { host: "dell-fsx3mn2", lane: "forge-ci", age_s: 8, busy: 14, max: 24, queued: 1 },
        { host: "dell-fsx3mn2", lane: "talos-hq", age_s: 8, busy: 5, max: 12, queued: 0 },
      ],
      1_800_000_000,
    );
    expect(subgroups.map((s) => s.org)).toEqual(["forge-ci", "talos-hq"]);
    expect(subgroups[0]?.laneLabel).toBe("14/24 slots");
    expect(subgroups[0]?.rows.map((r) => r.repoDisplay)).toEqual(["reld", "soldr"]);
    expect(subgroups[1]?.laneLabel).toBe("5/12 slots");
    expect(subgroups[1]?.rows.map((r) => r.repoDisplay)).toEqual(["clud"]);
  });
});
