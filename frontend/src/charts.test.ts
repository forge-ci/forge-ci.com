// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import type { Sample } from "./api";
import { alignSeries, alignSeriesWithAxis, buildAlignedTimeAxis, type SeriesValue } from "./charts";
import { HostSeries } from "./telemetry-store";

const cpu: SeriesValue = (series, index) => series.metric("cpu_pct", index);
const load: SeriesValue = (series, index) => series.metric("load1", index);
const columns = (samples: readonly Sample[]): HostSeries => HostSeries.fromSamples(samples);

function makeSample(ts: number, cpuPct: number, load1 = 1): Sample {
  return {
    ts,
    cpu_pct: cpuPct,
    cpu_count: 8,
    load1,
    load5: load1,
    load15: load1,
    mem_total_bytes: 16 * 2 ** 30,
    mem_used_bytes: 4 * 2 ** 30,
    swap_total_bytes: 0,
    swap_used_bytes: 0,
    net_rx_bps: cpuPct * 100,
    net_tx_bps: 0,
    disk_read_bps: 0,
    disk_write_bps: 0,
    uptime_s: 3600,
  };
}

describe("buildAlignedTimeAxis and alignSeriesWithAxis", () => {
  it("computes one shared timestamp axis and interpolates identically to alignSeries", () => {
    const hostA = [
      makeSample(90, 5, 1), // outside window
      makeSample(100, 10, 2),
      makeSample(110, 30, 4),
      makeSample(150, 90, 8), // 40s gap (> CHART.gapS = 20s)
      makeSample(210, 99, 9), // outside window
    ];
    const hostB = [
      makeSample(105, 50, 5),
      makeSample(125, 70, 7), // 20s gap (<= CHART.gapS)
      makeSample(130, 80, 6),
    ];
    const hosts = [columns(hostA), columns(hostB)];

    const axis = buildAlignedTimeAxis(hosts, 100, 200);
    expect(axis.xs).toEqual([100, 105, 110, 125, 130, 150]);

    const cpuShared = alignSeriesWithAxis(axis, cpu);
    const loadShared = alignSeriesWithAxis(axis, load);

    // Same x-axis array reference is reused across metrics.
    expect(cpuShared[0]).toBe(axis.xs);
    expect(loadShared[0]).toBe(axis.xs);

    // Host A: exact at 100 (10), interpolated at 105 (20), exact at 110 (30),
    // null across 110..150 silence (>20s) at 125 & 130, exact at 150 (90).
    expect(cpuShared[1]).toEqual([10, 20, 30, null, null, 90]);
    // Host B: null before first sample (100), exact at 105 (50), interpolated at 110 (55),
    // exact at 125 (70), exact at 130 (80), null after last sample (150).
    expect(cpuShared[2]).toEqual([null, 50, 55, 70, 80, null]);

    // Parity with alignSeries() for both metrics.
    expect(cpuShared).toEqual(alignSeries(hosts, cpu, 100, 200));
    expect(loadShared).toEqual(alignSeries(hosts, load, 100, 200));
  });

  it("breaks interpolation when either bounding sample has no value", () => {
    const hostA = [makeSample(100, 10), makeSample(110, -1), makeSample(120, 30)];
    const hostB = [makeSample(105, 50), makeSample(115, 60)];
    const axis = buildAlignedTimeAxis([columns(hostA), columns(hostB)], 100, 120);

    const aligned = alignSeriesWithAxis(axis, (series, index) => {
      const value = series.metric("cpu_pct", index);
      return value < 0 ? Number.NaN : value;
    });
    expect(aligned[0]).toEqual([100, 105, 110, 115, 120]);
    // Both 105 (between 10 and null) and 115 (between null and 30) must be null.
    expect(aligned[1]).toEqual([10, null, null, null, 30]);
    expect(aligned[2]).toEqual([null, 50, 55, 60, null]);
  });

  it("handles empty windows cleanly", () => {
    const axis = buildAlignedTimeAxis([columns([makeSample(10, 1)]), columns([])], 100, 200);
    expect(axis.xs).toEqual([]);
    expect(alignSeriesWithAxis(axis, cpu)).toEqual([[], [], []]);
  });
});
