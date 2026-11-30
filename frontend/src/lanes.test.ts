import { describe, expect, it } from "vitest";

import { parseSample } from "./api";
import { laneBreakdown } from "./lanes";

const base = {
  ts: 1,
  cpu_pct: 1,
  cpu_count: 64,
  load1: 1,
  load5: 1,
  load15: 1,
  mem_total_bytes: 1,
  mem_used_bytes: 1,
  swap_total_bytes: 0,
  swap_used_bytes: 0,
  net_rx_bps: 0,
  net_tx_bps: 0,
  disk_read_bps: 0,
  disk_write_bps: 0,
  uptime_s: 1,
};

describe("lanes", () => {
  it("parses lanes and renders the breakdown with the host total", () => {
    const sample = parseSample({
      ...base,
      gh_lanes: [
        { name: "obs-rust", max: 6, busy: 4 },
        { name: "forge-ci", max: 6, busy: 0 },
        { name: "fastled", max: 2, busy: 0 },
        { name: "talos-hq", max: 2, busy: 0 },
        { name: 3, max: 1, busy: 0 },
      ],
    });
    expect(sample.runnerLanes?.length).toBe(4);
    expect(laneBreakdown(sample.runnerLanes ?? [], 4, 16)).toBe(
      "obs-rust 4/6 · forge-ci 0/6 · fastled 0/2 · talos-hq 0/2 · host 4/16",
    );
  });

  it("shows compiled-seed warmth and compile seconds", () => {
    const sample = parseSample({
      ...base,
      gh_lanes: [
        { name: "obs-rust", max: 6, busy: 4, seed_mode: "warm", seed_compile_s: 207 },
        { name: "forge-ci", max: 6, busy: 0, seed_mode: "bogus", seed_compile_s: -1 },
        { name: "fastled", max: 2, busy: 0, seed_mode: "cold" },
      ],
    });
    expect(laneBreakdown(sample.runnerLanes ?? [], 4, 14)).toBe(
      "obs-rust 4/6 (seed warm, compile 207s) · forge-ci 0/6 · fastled 0/2 (seed cold) · host 4/14",
    );
  });

  it("omits lanes when none are reported", () => {
    expect(parseSample(base).runnerLanes).toBeUndefined();
  });
});

describe("admin jobs", () => {
  it("parses the latest run and accepts legacy samples", () => {
    expect(parseSample(base).adminJobs).toBeUndefined();
    const sample = parseSample({
      ...base,
      admin_jobs: {
        observed_at: 30,
        quick_online: 16,
        quick_busy: 2,
        units: [
          {
            name: "forge-pool-watch.service",
            active: "failed",
            sub: "failed",
            oneshot: true,
            last_run: { finished_at: 25, duration_s: 2.5, result: "exit-code", exit_status: 7 },
          },
        ],
      },
    });
    expect(sample.adminJobs).toEqual({
      observedAt: 30,
      quickOnline: 16,
      quickBusy: 2,
      units: [
        {
          name: "forge-pool-watch.service",
          active: "failed",
          sub: "failed",
          oneshot: true,
          lastRun: { finishedAt: 25, durationS: 2.5, result: "exit-code", exitStatus: 7 },
        },
      ],
    });
  });
});
