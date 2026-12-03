// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";

import { parseHistory, parseSample, type HostInfo, type Sample } from "./api";
import {
  buildCpuBreakdownTooltip,
  buildRunnerJobsTooltip,
  formatCpuAccountingLine,
  nearestSampleAt,
  sampleConcurrentJobs,
  summarizeCpuAccountingAt,
  summarizeRunnerJobsAt,
} from "./cpu-accounting";
import { celsius, celsiusTicks, count, integerTicks } from "./format";

function makeSample(overrides: Partial<Sample> = {}): Sample {
  return {
    ts: 1_000,
    cpu_pct: 12.5,
    cpu_count: 64,
    load1: 18.0,
    load5: 14.0,
    load15: 10.0,
    mem_total_bytes: 128 * 2 ** 30,
    mem_used_bytes: 40 * 2 ** 30,
    swap_total_bytes: 0,
    swap_used_bytes: 0,
    net_rx_bps: 0,
    net_tx_bps: 0,
    disk_read_bps: 0,
    disk_write_bps: 0,
    uptime_s: 3600,
    ...overrides,
  };
}

const HOSTS: readonly HostInfo[] = [
  { id: "dell-fsx3mn2", label: "dell-fsx3mn2", role: "runner", location: "lab" },
  { id: "dell-jw22zc3", label: "dell-jw22zc3", role: "runner", location: "lab" },
  { id: "admin-droplet", label: "admin-droplet", role: "admin", location: "do" },
];

describe("CPU accounting & concurrent jobs formatters", () => {
  it("formats counts, integer ticks, and Celsius readings cleanly", () => {
    expect(count(4.2)).toBe("4");
    expect(integerTicks([0, 0.5, 1, 1.5, 2])).toEqual(["0", "", "1", "", "2"]);
    expect(celsius(88.0)).toBe("88.0 °C");
    expect(celsius(102.4)).toBe("102 °C");
    expect(celsiusTicks([40, 60, 80])).toEqual(["40 °C", "60 °C", "80 °C"]);
  });
});

describe("API parsing of CPU workload and job-count diagnostics", () => {
  it("parses new diagnostic counters from samples and columnar history", () => {
    const rawSample = {
      ts: 1000,
      cpu_pct: 15.5,
      cpu_count: 64,
      load1: 20,
      load5: 15,
      load15: 10,
      mem_total_bytes: 1000,
      mem_used_bytes: 500,
      swap_total_bytes: 0,
      swap_used_bytes: 0,
      net_rx_bps: 0,
      net_tx_bps: 0,
      disk_read_bps: 0,
      disk_write_bps: 0,
      uptime_s: 100,
      diagnostics: {
        cpu_ci_jobs_pct: 5.5,
        cpu_attestation_pct: 7.0,
        cpu_system_other_pct: 3.0,
        cpu_max_core_pct: 93.1,
        cpu_busy_cores: 5,
        cpu_temp_max_c: 88.0,
        jobs_ci_running: 4,
        jobs_attestation_running: 2,
        jobs_total_running: 6,
        devices: {},
      },
    };
    const parsed = parseSample(rawSample);
    expect(parsed.diagnostics?.counters).toEqual({
      cpu_ci_jobs_pct: 5.5,
      cpu_attestation_pct: 7.0,
      cpu_system_other_pct: 3.0,
      cpu_max_core_pct: 93.1,
      cpu_busy_cores: 5,
      cpu_temp_max_c: 88.0,
      jobs_ci_running: 4,
      jobs_attestation_running: 2,
      jobs_total_running: 6,
    });

    const history = parseHistory({
      now: 1010,
      hosts: {
        "dell-fsx3mn2": {
          ts: [1000],
          columns: {
            cpu_pct: [15.5],
            cpu_count: [64],
            load1: [20],
            load5: [15],
            load15: [10],
            mem_total_bytes: [1000],
            mem_used_bytes: [500],
            swap_total_bytes: [0],
            swap_used_bytes: [0],
            net_rx_bps: [0],
            net_tx_bps: [0],
            disk_read_bps: [0],
            disk_write_bps: [0],
            uptime_s: [100],
          },
          diagnostics: [rawSample.diagnostics],
        },
      },
    });
    const histSample = history.hosts.get("dell-fsx3mn2")?.[0];
    expect(histSample?.diagnostics?.counters.jobs_total_running).toBe(6);
    expect(histSample?.diagnostics?.counters.cpu_temp_max_c).toBe(88.0);
  });
});

describe("Concurrent runner jobs & CPU breakdown summaries", () => {
  it("resolves concurrent jobs from diagnostics or live sample fallbacks", () => {
    expect(sampleConcurrentJobs(makeSample())).toBeNull();
    expect(
      sampleConcurrentJobs(
        makeSample({
          diagnostics: {
            counters: { jobs_ci_running: 5, jobs_attestation_running: 2, jobs_total_running: 7 },
            devices: new Map(),
          },
        }),
      ),
    ).toBe(7);
    expect(
      sampleConcurrentJobs(
        makeSample({
          runnerJobs: { count: 3, observedAt: 999 },
          attestation: { running: 1, cpuPct: 4.5, observedAt: 999, requests: [] },
        }),
      ),
    ).toBe(4);
    expect(
      sampleConcurrentJobs(
        makeSample({
          adminJobs: { observedAt: 999, quickOnline: 16, quickBusy: 2, units: [] },
        }),
      ),
    ).toBe(2);
  });

  it("summarizes CPU attribution and builds tooltip DOM sections", () => {
    const samplesByHost = new Map<string, Sample[]>([
      [
        "dell-fsx3mn2",
        [
          makeSample({
            ts: 1000,
            cpu_pct: 15.0,
            diagnostics: {
              counters: {
                cpu_ci_jobs_pct: 5.0,
                cpu_attestation_pct: 7.5,
                cpu_system_other_pct: 2.5,
                cpu_iowait_pct: 11.9,
                cpu_max_core_pct: 93.1,
                cpu_busy_cores: 5,
                cpu_temp_max_c: 88.0,
                jobs_ci_running: 3,
                jobs_attestation_running: 2,
                jobs_total_running: 5,
              },
              devices: new Map(),
            },
          }),
        ],
      ],
      [
        "admin-droplet",
        [
          makeSample({
            ts: 1002,
            cpu_pct: 4.0,
            diagnostics: {
              counters: {
                jobs_ci_running: 2,
                jobs_total_running: 2,
              },
              devices: new Map(),
            },
          }),
        ],
      ],
    ]);

    const cpuItems = summarizeCpuAccountingAt(HOSTS, samplesByHost, 1001);
    expect(cpuItems).toHaveLength(1);
    const fsx = cpuItems[0];
    expect(fsx).toBeDefined();
    if (fsx !== undefined) {
      expect(formatCpuAccountingLine(fsx)).toBe(
        "CI 5.0% · Attest 7.5% · Other 2.5% · I/O 12% · Peak 93% (5≥50%) · 88.0 °C",
      );
    }

    const cpuTooltip = buildCpuBreakdownTooltip(cpuItems);
    expect(cpuTooltip?.textContent).toContain("CPU attribution & thermals");
    expect(cpuTooltip?.textContent).toContain("dell-fsx3mn2");
    expect(cpuTooltip?.textContent).toContain("Peak 93% (5≥50%) · 88.0 °C");
    expect(cpuTooltip?.textContent).toContain("CI 5.0% · Attest 7.5% · Other 2.5% · I/O 12%");

    const jobItems = summarizeRunnerJobsAt(HOSTS, samplesByHost, 1001);
    expect(jobItems).toHaveLength(2);
    const jobTooltip = buildRunnerJobsTooltip(jobItems);
    expect(jobTooltip?.textContent).toContain("Active workload split");
    expect(jobTooltip?.textContent).toContain("3 CI + 2 attest");
    expect(jobTooltip?.textContent).toContain("2 CI");
  });
});

describe("nearestSampleAt binary search", () => {
  it("handles empty, single-element, boundary, tie-break, gap, and large sorted series", () => {
    expect(nearestSampleAt([], 1000)).toBeUndefined();

    const single = [makeSample({ ts: 500, cpu_pct: 42 })];
    expect(nearestSampleAt(single, 500)?.cpu_pct).toBe(42);
    expect(nearestSampleAt(single, 520)?.cpu_pct).toBe(42);
    expect(nearestSampleAt(single, 521)).toBeUndefined();
    expect(nearestSampleAt(single, 480)?.cpu_pct).toBe(42);
    expect(nearestSampleAt(single, 479)).toBeUndefined();

    const series = Array.from({ length: 1440 }, (_, i) =>
      makeSample({ ts: 10_000 + i * 5, cpu_pct: i }),
    );
    expect(nearestSampleAt(series, 9_980)?.ts).toBe(10_000);
    expect(nearestSampleAt(series, 9_979)).toBeUndefined();
    expect(nearestSampleAt(series, 10_000 + 700 * 5)?.cpu_pct).toBe(700);
    expect(nearestSampleAt(series, 10_000 + 700 * 5 + 2)?.cpu_pct).toBe(700);
    expect(nearestSampleAt(series, 10_000 + 700 * 5 + 3)?.cpu_pct).toBe(701);
    // Equidistant between ts=10010 and ts=10020 prefers the later sample (matching linear scan).
    const gapped = [
      makeSample({ ts: 10_010, cpu_pct: 10 }),
      makeSample({ ts: 10_020, cpu_pct: 20 }),
      makeSample({ ts: 10_100, cpu_pct: 99 }),
    ];
    expect(nearestSampleAt(gapped, 10_015)?.cpu_pct).toBe(20);
    // Midpoint inside a silence > maxGapS returns undefined.
    expect(nearestSampleAt(gapped, 10_060, 20)).toBeUndefined();
    expect(nearestSampleAt(gapped, 10_080, 20)?.cpu_pct).toBe(99);
  });
});
