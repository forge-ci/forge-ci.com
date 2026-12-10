// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";

import { parseHistory, parseSample, stallCategories, type HostInfo, type Sample } from "./api";
import {
  buildCpuBreakdownTooltip,
  buildDiskFlushTooltip,
  buildRunnerJobsTooltip,
  buildWriteCacheTooltip,
  formatCpuAccountingLine,
  formatWriteCacheDetail,
  formatWriteCacheHead,
  nearestSampleAt,
  sampleConcurrentJobs,
  sampleWriteCacheUtilPct,
  summarizeCpuAccountingAt,
  summarizeDiskFlushAt,
  summarizeRunnerJobsAt,
  summarizeWriteCacheAt,
} from "./cpu-accounting";
import { readout } from "./cpu-stall-chart";
import { parseOverlay, stallLabels } from "./cpu-stall-series";
import { celsius, celsiusTicks, count, flushRate, flushRateTicks, integerTicks } from "./format";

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

  it("formats disk flush rates and axis ticks in flushes per second (f/s)", () => {
    expect(flushRate(0)).toBe("0 f/s");
    expect(flushRate(-1)).toBe("0 f/s");
    expect(flushRate(Number.NaN)).toBe("0 f/s");
    expect(flushRate(0.04)).toBe("0.04 f/s");
    expect(flushRate(0.2)).toBe("0.2 f/s");
    expect(flushRate(12.4)).toBe("12.4 f/s");
    expect(flushRate(412)).toBe("412 f/s");
    expect(flushRate(1250)).toBe("1.3k f/s");
    expect(flushRate(150_000)).toBe("150k f/s");
    expect(flushRate(2_500_000)).toBe("2.5M f/s");

    expect(flushRateTicks([0, 0.2, 0.4, 0.6, 0.8, 1])).toEqual([
      "0.0 f/s",
      "0.2 f/s",
      "0.4 f/s",
      "0.6 f/s",
      "0.8 f/s",
      "1.0 f/s",
    ]);
    expect(flushRateTicks([0, 100, 200, 300])).toEqual(["0 f/s", "100 f/s", "200 f/s", "300 f/s"]);
    expect(flushRateTicks([0, 1000, 2000])).toEqual(["0 f/s", "1k f/s", "2k f/s"]);
    expect(flushRateTicks([0, 2500, 5000])).toEqual(["0 f/s", "2.5k f/s", "5.0k f/s"]);
    expect(flushRateTicks([0, 100, Number.NaN])).toEqual(["0 f/s", "100 f/s", "0 f/s"]);
    expect(flushRateTicks([0, 1e-7, 2e-7])).toEqual(["0.000 f/s", "0.000 f/s", "0.000 f/s"]);
    expect(flushRateTicks([0])).toEqual(["0 f/s"]);

    expect(parseOverlay("disk_flush_iops")).toBe("disk_flush_iops");
    expect(parseOverlay("disk_max_queue_depth")).toBe("disk_max_queue_depth");
    expect(parseOverlay("disk_flush_await_ms")).toBe("disk_flush_await_ms");
    expect(parseOverlay("unknown")).toBe("disk_flush_await_ms");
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

  it("summarizes disk flush rate and latency tooltip sections", () => {
    const samplesByHost = new Map<string, Sample[]>([
      [
        "dell-fsx3mn2",
        [
          makeSample({
            ts: 1000,
            diagnostics: {
              counters: { disk_flush_iops: 0 },
              devices: new Map(),
            },
          }),
        ],
      ],
      [
        "dell-jw22zc3",
        [
          makeSample({
            ts: 1002,
            diagnostics: {
              counters: { disk_flush_iops: 412, disk_flush_await_ms: 2340 },
              devices: new Map(),
            },
          }),
        ],
      ],
    ]);

    const items = summarizeDiskFlushAt(HOSTS, samplesByHost, 1001);
    expect(items).toEqual([
      {
        hostId: "dell-fsx3mn2",
        label: "dell-fsx3mn2",
        colorVar: "--series-1",
        flushIops: 0,
      },
      {
        hostId: "dell-jw22zc3",
        label: "dell-jw22zc3",
        colorVar: "--series-2",
        flushIops: 412,
        flushAwaitMs: 2340,
      },
    ]);

    const tooltip = buildDiskFlushTooltip(items);
    expect(tooltip?.textContent).toContain("Flush latency (f_await)");
    expect(tooltip?.textContent).toContain("dell-jw22zc3");
    expect(tooltip?.textContent).toContain("2340.00 ms");
    expect(tooltip?.textContent).not.toContain("dell-fsx3mn2");

    expect(buildDiskFlushTooltip(items.slice(0, 1))).toBeNull();
  });

  it("summarizes write-cache utilization, policy tooltips, and legacy fallbacks", () => {
    const GIB = 2 ** 30;
    const MIB = 2 ** 20;
    const samplesByHost = new Map<string, Sample[]>([
      [
        "dell-fsx3mn2",
        [
          makeSample({
            ts: 1000,
            diagnostics: {
              counters: {},
              devices: new Map(),
              vm: {
                dirty_bytes: Math.round(10.2 * GIB),
                writeback_bytes: 300 * MIB,
                write_cache_bytes: Math.round(10.5 * GIB),
                dirty_background_limit_bytes: Math.round(12.5 * GIB),
                dirty_limit_bytes: 25 * GIB,
                write_cache_util_pct: 42,
                dirty_limit_ram_pct: 19.5,
                write_cancel_pct: 64,
                dirty_mode: "ratio",
                dirty_ratio: 20,
                dirty_expire_centisecs: 3000,
                xfs_syncd_centisecs: 6000,
              },
            },
          }),
        ],
      ],
      [
        "dell-jw22zc3",
        [
          makeSample({
            ts: 1002,
            diagnostics: {
              counters: {},
              devices: new Map(),
              vm: {
                dirty_bytes: Math.round(2.4 * GIB),
                dirty_limit_bytes: 32 * GIB,
                dirty_limit_pct: 7.5,
              },
            },
          }),
        ],
      ],
    ]);

    expect(sampleWriteCacheUtilPct(samplesByHost.get("dell-fsx3mn2")?.[0] ?? makeSample())).toBe(
      42,
    );
    expect(
      sampleWriteCacheUtilPct(samplesByHost.get("dell-jw22zc3")?.[0] ?? makeSample()),
    ).toBeCloseTo(7.5, 2);
    expect(sampleWriteCacheUtilPct(makeSample())).toBeNull();

    const items = summarizeWriteCacheAt(HOSTS, samplesByHost, 1001);
    expect(items).toHaveLength(2);
    const fsx = items[0];
    const jw = items[1];
    expect(fsx).toBeDefined();
    expect(jw).toBeDefined();
    if (fsx !== undefined) {
      expect(formatWriteCacheHead(fsx)).toBe("10.5 GiB / 25.0 GiB");
      expect(formatWriteCacheDetail(fsx)).toBe(
        "Dirty 10.2 GiB + WB 300 MiB · bg 12.5 GiB · 20% RAM · cancel 64% · 20% ratio · expire 30s · xfs syncd 60s",
      );
    }
    if (jw !== undefined) {
      expect(formatWriteCacheHead(jw)).toBe("2.4 GiB / 32.0 GiB");
      expect(formatWriteCacheDetail(jw)).toBe("Dirty 2.4 GiB · 25% RAM");
    }

    const tooltip = buildWriteCacheTooltip(items);
    expect(tooltip?.textContent).toContain("Write-cache state & policy");
    expect(tooltip?.textContent).toContain("dell-fsx3mn2");
    expect(tooltip?.textContent).toContain("10.5 GiB / 25.0 GiB");
    expect(tooltip?.textContent).toContain("cancel 64%");
    expect(tooltip?.textContent).toContain("20% ratio");
    expect(tooltip?.textContent).toContain("expire 30s");
    expect(tooltip?.textContent).toContain("dell-jw22zc3");
    expect(buildWriteCacheTooltip([])).toBeNull();

    // Parse full VM diagnostics (including dirty_mode) through parseSample.
    const parsed = parseSample({
      ts: 1000,
      cpu_pct: 10,
      cpu_count: 64,
      load1: 1,
      load5: 1,
      load15: 1,
      mem_total_bytes: 128 * GIB,
      mem_used_bytes: 40 * GIB,
      swap_total_bytes: 0,
      swap_used_bytes: 0,
      net_rx_bps: 0,
      net_tx_bps: 0,
      disk_read_bps: 0,
      disk_write_bps: 0,
      uptime_s: 3600,
      diagnostics: {
        devices: {},
        vm: {
          write_cache_util_pct: 15,
          dirty_mode: "bytes",
          dirty_ratio: 0,
          dirty_expire_centisecs: 1500,
        },
      },
    });
    expect(parsed.diagnostics?.vm?.dirty_mode).toBe("bytes");
    expect(parsed.diagnostics?.vm?.write_cache_util_pct).toBe(15);
    expect(parsed.diagnostics?.vm?.dirty_expire_centisecs).toBe(1500);
  });

  it("includes write-cache util, bg limit, and write cancel in stall readout when present", () => {
    const rich = readout(
      makeSample({
        diagnostics: {
          counters: { disk_flush_iops: 12, disk_flush_await_ms: 4.5 },
          devices: new Map(),
          vm: {
            dirty_bytes: 2_400_000_000,
            writeback_bytes: 100_000_000,
            dirty_limit_pct: 7.5,
            dirty_background_limit_bytes: 12_000_000_000,
            write_cache_util_pct: 42,
            write_cancel_pct: 64,
          },
        },
      }),
    );
    expect(rich).toContain("Write cache 42%");
    expect(rich).toContain("bg limit 12.0 GB");
    expect(rich).toContain("Write cancel 64%");

    const legacy = readout(
      makeSample({
        diagnostics: {
          counters: {},
          devices: new Map(),
          vm: { dirty_bytes: 2_400_000_000, dirty_limit_pct: 7.5 },
        },
      }),
    );
    expect(legacy).not.toContain("Write cache");
    expect(legacy).not.toContain("bg limit");
    expect(legacy).not.toContain("Write cancel");
  });

  it("renders xfs_meta_log stall breakdown and keeps stallCategories aligned with stallLabels", () => {
    expect(stallCategories).toHaveLength(stallLabels.length);
    const xfsIdx = stallCategories.indexOf("xfs_meta_log");
    expect(xfsIdx).toBeGreaterThanOrEqual(0);
    expect(stallLabels[xfsIdx]?.[0]).toBe("XFS metadata / dquot / log");

    const text = readout(
      makeSample({
        diagnostics: {
          counters: {},
          devices: new Map(),
          ioStalls: {
            source: "stack",
            samples: 5,
            d_threads_avg: 75,
            d_threads_max: 75,
            categories: { xfs_meta_log: 75 },
            topOffenders: [{ comm: "kworker/58:16", category: "xfs_meta_log", d_threads_avg: 75 }],
          },
        },
      }),
    );
    expect(text).toContain("XFS metadata / dquot / log 75.00 threads");
    expect(text).toContain("kworker/58:16");

    // Backward-compatible: older agents omitting xfs_meta_log still render cleanly.
    const legacyText = readout(
      makeSample({
        diagnostics: {
          counters: {},
          devices: new Map(),
          ioStalls: {
            source: "wchan",
            samples: 1,
            d_threads_avg: 2,
            d_threads_max: 2,
            categories: { fsync: 2 },
            topOffenders: [],
          },
        },
      }),
    );
    expect(legacyText).toContain("fsync 2.00 threads");
    expect(legacyText).not.toContain("XFS metadata / dquot / log");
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
