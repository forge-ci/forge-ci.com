import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";

import { LINE_KEY, PLOT } from "./app/ui/dashboard";
import { FrameCoalescer } from "./async-runtime";
import type { HostSeries } from "./telemetry-store";
import { formatClock, fromUnixSeconds } from "./time";
import {
  TOOLTIP,
  TOOLTIP_LABEL,
  TOOLTIP_SERIES,
  TOOLTIP_SERIES_WIDE,
  TOOLTIP_TIME,
  TOOLTIP_TIME_WIDE,
  TOOLTIP_VALUE,
  TOOLTIP_WIDE,
} from "./chart-tooltip";

/**
 * One chart value of row `index` of a host, read straight from the host's columns. NaN
 * means the row has no value: the line breaks there.
 */
export type SeriesValue = (series: HostSeries, index: number) => number;

/** A line chart of one metric, one series per host, on a single y axis. */
export interface ChartSpec {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly value: SeriesValue;
  readonly format: (v: number) => string;
  readonly formatTicks?: (ticks: readonly number[]) => string[];
  /** Fixed upper bound (percentages); otherwise the axis fits the data from 0. */
  readonly fixedMax?: number;
  /** Minimum upper bound when auto-scaling from 0 (e.g. 100 °C or 4 jobs). */
  readonly minMax?: number;
  /** Restrict auto-scaled Y ticks and range ceiling to whole integers. */
  readonly integerAxis?: boolean;
  /** Optional progressive-disclosure breakdown appended to the hover tooltip. */
  readonly tooltipExtra?: (timestamp: number) => HTMLElement | null;
  /** Called whenever this chart's hover tooltip becomes visible. */
  readonly onTooltipShow?: () => void;
}

export interface SeriesSpec {
  readonly id: string;
  readonly label: string;
  /** CSS custom property holding the series colour, e.g. `--series-1`. */
  readonly colorVar: string;
}

interface Theme {
  readonly series: readonly string[];
  readonly text: string;
  readonly muted: string;
  readonly grid: string;
  readonly axis: string;
}

const CHART = Object.freeze({
  /** A host silent for longer than this breaks its line instead of bridging. */
  gapS: 20,
  height: 200,
  labelGutter: 150,
} as const);

function readTheme(root: HTMLElement, series: readonly SeriesSpec[]): Theme {
  const css = getComputedStyle(root);
  const v = (name: string): string => css.getPropertyValue(name).trim();
  return {
    series: series.map((s) => v(s.colorVar)),
    text: v("--text-secondary"),
    muted: v("--text-muted"),
    grid: v("--grid"),
    axis: v("--axis"),
  };
}

export interface AlignedHostMapping {
  readonly series: HostSeries;
  /**
   * Sequence number of the first row inside the window. `indexA` and `indexB` count rows
   * from it, so they still name the same rows after the ring evicts or appends.
   */
  readonly baseSeq: number;
  readonly indexA: Int32Array;
  readonly indexB: Int32Array;
  readonly weight: Float64Array;
}

export interface AlignedTimeAxis {
  readonly start: number;
  readonly end: number;
  readonly xs: number[];
  readonly hosts: readonly AlignedHostMapping[];
}

/** Precompute the union sorted timestamp axis and per-host interpolation mapping once per tick. */
export function buildAlignedTimeAxis(
  hosts: readonly HostSeries[],
  start: number,
  end: number,
): AlignedTimeAxis {
  const windows = hosts.map((series) => series.window(start, end));
  const tsSet = new Set<number>();
  hosts.forEach((series, h) => {
    const [lo, hi] = windows[h] ?? [0, 0];
    for (let i = lo; i < hi; i += 1) tsSet.add(series.tsAt(i));
  });
  const xs = [...tsSet].sort((a, b) => a - b);
  const len = xs.length;
  const mappings: AlignedHostMapping[] = hosts.map((series, h) => {
    const [lo, hi] = windows[h] ?? [0, 0];
    const rows = hi - lo;
    const indexA = new Int32Array(len);
    const indexB = new Int32Array(len);
    const weight = new Float64Array(len);
    let k = 0;
    for (let j = 0; j < len; j += 1) {
      const x = xs[j] ?? 0;
      while (k + 1 < rows && series.tsAt(lo + k + 1) <= x) k += 1;
      const a = k < rows ? series.tsAt(lo + k) : Number.NaN;
      const b = k + 1 < rows ? series.tsAt(lo + k + 1) : Number.NaN;
      if (Number.isNaN(a) || x < a) {
        indexA[j] = -1;
        indexB[j] = -1;
      } else if (x === a) {
        indexA[j] = k;
        indexB[j] = -1;
      } else if (b - a <= CHART.gapS) {
        indexA[j] = k;
        indexB[j] = k + 1;
        weight[j] = (x - a) / (b - a);
      } else {
        indexA[j] = -1;
        indexB[j] = -1;
      }
    }
    return { series, baseSeq: series.firstSeq + lo, indexA, indexB, weight };
  });
  return { start, end, xs, hosts: mappings };
}

/** Extract and interpolate one metric across every host using a precomputed `AlignedTimeAxis`. */
export function alignSeriesWithAxis(axis: AlignedTimeAxis, value: SeriesValue): uPlot.AlignedData {
  const len = axis.xs.length;
  const ys = axis.hosts.map((mapping) => {
    const { series } = mapping;
    // Rows the ring evicted since the axis was built read as gaps.
    const base = mapping.baseSeq - series.firstSeq;
    const read = (offset: number): number | null => {
      const index = base + offset;
      if (index < 0) return null;
      const v = value(series, index);
      return Number.isFinite(v) ? v : null;
    };
    const out = new Array<number | null>(len);
    for (let j = 0; j < len; j += 1) {
      const ia = mapping.indexA[j] ?? -1;
      if (ia < 0) {
        out[j] = null;
        continue;
      }
      const va = read(ia);
      const ib = mapping.indexB[j] ?? -1;
      if (ib < 0) {
        out[j] = va;
      } else {
        const vb = read(ib);
        out[j] = va !== null && vb !== null ? va + (vb - va) * (mapping.weight[j] ?? 0) : null;
      }
    }
    return out;
  });
  return [axis.xs, ...ys];
}

/** Align every host's samples on one shared x axis (the union of sample times).
 *
 * At another host's sample time a line takes the value interpolated between its
 * own neighbouring samples, provided they are at most CHART.gapS apart; anywhere else
 * (before its first sample, after its last, inside a silence) it is `null`, so
 * uPlot breaks the line exactly across the silence. No `undefined` is emitted:
 * uPlot measures a gap between neighbouring x positions, and with `undefined`
 * those neighbours can belong to another host, shrinking the gap to nothing. */
export function alignSeries(
  hosts: readonly HostSeries[],
  value: SeriesValue,
  start: number,
  end: number,
): uPlot.AlignedData {
  return alignSeriesWithAxis(buildAlignedTimeAxis(hosts, start, end), value);
}

function alignPoints(
  points: readonly (readonly (readonly [number, number | null])[])[],
): uPlot.AlignedData {
  const xs = [...new Set(points.flatMap((p) => p.map(([x]) => x)))].sort((a, b) => a - b);
  const ys = points.map((pts) => {
    const out: (number | null)[] = [];
    let k = 0;
    for (const x of xs) {
      while (k + 1 < pts.length && (pts[k + 1]?.[0] ?? Infinity) <= x) k += 1;
      const a = pts[k];
      const b = pts[k + 1];
      if (a === undefined || x < a[0]) out.push(null);
      else if (x === a[0]) out.push(a[1]);
      else if (a[1] !== null && b !== undefined && b[1] !== null && b[0] - a[0] <= CHART.gapS) {
        out.push(a[1] + ((b[1] - a[1]) * (x - a[0])) / (b[0] - a[0]));
      } else out.push(null);
    }
    return out;
  });
  return [xs, ...ys];
}

function nearestValue(u: uPlot, seriesIdx: number, idx: number): number | null {
  const y = u.data[seriesIdx]?.[idx];
  return typeof y === "number" ? y : null;
}

export class LiveChart {
  private plot: uPlot | null = null;
  private theme: Theme;
  private readonly plotEl: HTMLDivElement;
  private readonly tooltip: HTMLDivElement;
  private readonly resize: ResizeObserver;
  private readonly resizeFrame = new FrameCoalescer();
  private readonly tooltipFrame = new FrameCoalescer();
  private window: [number, number] = [0, 1];

  private readonly root: HTMLElement;
  private readonly card: HTMLElement;
  private readonly spec: ChartSpec;
  private readonly series: readonly SeriesSpec[];

  constructor(
    root: HTMLElement,
    card: HTMLElement,
    spec: ChartSpec,
    series: readonly SeriesSpec[],
  ) {
    this.root = root;
    this.card = card;
    this.spec = spec;
    this.series = series;
    this.theme = readTheme(root, series);
    this.plotEl = document.createElement("div");
    this.plotEl.className = PLOT;
    this.tooltip = document.createElement("div");
    this.tooltip.className = TOOLTIP;
    this.tooltip.dataset["tooltip"] = "";
    this.tooltip.setAttribute("role", "status");
    this.tooltip.hidden = true;
    this.plotEl.append(this.tooltip);
    card.append(this.plotEl);
    this.plotEl.addEventListener("pointerleave", () => {
      this.tooltipFrame.cancel();
      this.tooltip.hidden = true;
    });
    this.resize = new ResizeObserver((entries) => {
      const entryWidth = entries[0]?.contentRect.width;
      if (entryWidth !== undefined && entryWidth <= 0) return;
      this.resizeFrame.schedule(() => {
        if (this.plot === null || this.plotEl.clientWidth <= 0) return;
        this.plot.setSize({ width: this.width(), height: CHART.height });
      });
    });
    this.resize.observe(this.plotEl);
  }

  private width(): number {
    return Math.max(280, Math.floor(this.plotEl.clientWidth));
  }

  /** Re-read colours (after a light/dark switch) and rebuild the plot. */
  retheme(): void {
    this.theme = readTheme(this.root, this.series);
    this.tooltipFrame.cancel();
    this.tooltip.hidden = true;
    const data = this.plot?.data;
    this.plot?.destroy();
    this.plot = null;
    if (data !== undefined) this.draw(data);
  }

  update(hosts: readonly HostSeries[], start: number, end: number, axis?: AlignedTimeAxis): void {
    this.window = [start, end];
    const resolved = axis ?? buildAlignedTimeAxis(hosts, start, end);
    this.draw(alignSeriesWithAxis(resolved, this.spec.value));
  }

  updateWithAxis(axis: AlignedTimeAxis): void {
    this.window = [axis.start, axis.end];
    this.draw(alignSeriesWithAxis(axis, this.spec.value));
  }

  updateSeries(
    points: readonly (readonly (readonly [number, number | null])[])[],
    start: number,
    end: number,
  ): void {
    this.window = [start, end];
    this.draw(alignPoints(points));
  }

  private draw(data: uPlot.AlignedData): void {
    if (this.plot === null) {
      this.plot = new uPlot(this.options(), data, this.plotEl);
      this.plotEl.append(this.tooltip);
    } else {
      this.plot.setData(data);
    }
  }

  private options(): uPlot.Options {
    const t = this.theme;
    const fmt = this.spec.format;
    const fixedMax = this.spec.fixedMax;
    const minMax = this.spec.minMax;
    const integerAxis = this.spec.integerAxis === true;
    const axis: uPlot.Axis = {
      stroke: t.muted,
      grid: { stroke: t.grid, width: 1 },
      ticks: { stroke: t.axis, width: 1, size: 4 },
      font: "11px system-ui, -apple-system, 'Segoe UI', sans-serif",
    };
    return {
      width: this.width(),
      height: CHART.height,
      padding: [12, CHART.labelGutter, 0, 0],
      legend: { show: false },
      cursor: { drag: { x: false, y: false }, points: { size: 8 } },
      scales: {
        x: { time: true, range: (): uPlot.Range.MinMax => this.window },
        y: {
          range: (_u, _min, max): uPlot.Range.MinMax => {
            if (fixedMax !== undefined) return [0, fixedMax];
            const scaled = max > 0 ? max * 1.15 : (minMax ?? 1);
            const bounded = Math.max(scaled, minMax ?? 1);
            return [0, integerAxis ? Math.ceil(bounded) : bounded];
          },
        },
      },
      axes: [
        { ...axis },
        {
          ...axis,
          size: 64,
          ...(integerAxis ? { incrs: [1, 2, 5, 10, 20, 50, 100, 200, 500] } : {}),
          values: (_u, splits): string[] =>
            this.spec.formatTicks?.(splits) ?? splits.map((v) => fmt(v)),
        },
      ],
      series: [
        {},
        ...this.series.map((s, i): uPlot.Series => ({
          label: s.label,
          stroke: t.series[i] ?? t.text,
          width: 2,
          spanGaps: false,
          points: { show: false },
        })),
      ],
      hooks: {
        draw: [
          (u): void => {
            this.drawDirectLabels(u);
          },
        ],
        setCursor: [
          (u): void => {
            this.showTooltip(u);
          },
        ],
      },
    };
  }

  /** Name and latest value at the right end of each line, nudged apart. */
  private drawDirectLabels(u: uPlot): void {
    const ctx = u.ctx;
    const dpr = devicePixelRatio;
    const right = u.bbox.left + u.bbox.width;
    const labels: { y: number; text: string; color: string }[] = [];
    const xs = u.data[0];
    const liveAfter = this.window[1] - CHART.gapS;
    this.series.forEach((s, i) => {
      const ys = u.data[i + 1];
      if (ys === undefined) return;
      for (let j = ys.length - 1; j >= 0; j--) {
        const y = ys[j];
        if (typeof y !== "number") continue;
        // Label only a host that is still reporting; a stale line ends unlabelled.
        if ((xs[j] ?? 0) < liveAfter) return;
        labels.push({
          y: u.valToPos(y, "y", true),
          text: `${s.label} ${this.spec.format(y)}`,
          color: this.theme.series[i] ?? this.theme.text,
        });
        return;
      }
    });
    labels.sort((a, b) => a.y - b.y);
    const minGap = 14 * dpr;
    for (let i = 1; i < labels.length; i++) {
      const prev = labels[i - 1];
      const cur = labels[i];
      if (prev !== undefined && cur !== undefined && cur.y - prev.y < minGap) {
        cur.y = prev.y + minGap;
      }
    }
    ctx.save();
    ctx.font = `${String(11 * dpr)}px system-ui, -apple-system, 'Segoe UI', sans-serif`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left"; // uPlot leaves the context right-aligned after its axes
    for (const label of labels) {
      ctx.strokeStyle = label.color;
      ctx.lineWidth = 2 * dpr;
      ctx.beginPath();
      ctx.moveTo(right + 6 * dpr, label.y);
      ctx.lineTo(right + 14 * dpr, label.y);
      ctx.stroke();
      ctx.fillStyle = this.theme.text;
      ctx.fillText(label.text, right + 18 * dpr, label.y);
    }
    ctx.restore();
  }

  private showTooltip(u: uPlot): void {
    const idx = u.cursor.idx;
    const left = u.cursor.left;
    const x = idx === null || idx === undefined ? undefined : u.data[0][idx];
    // uPlot snaps to the nearest sample however far away it is; only show a
    // readout when that sample is close to where the pointer actually is.
    if (
      idx === null ||
      idx === undefined ||
      x === undefined ||
      left === undefined ||
      left < 0 ||
      Math.abs(u.posToVal(left, "x") - x) > CHART.gapS
    ) {
      this.tooltipFrame.cancel();
      this.tooltip.hidden = true;
      return;
    }
    const extra = this.spec.tooltipExtra?.(x) ?? null;
    const wide = extra !== null;
    const rows = this.series.map((s, i) => {
      const value = nearestValue(u, i + 1, idx);
      const row = document.createElement("div");
      row.className = wide ? TOOLTIP_SERIES_WIDE : TOOLTIP_SERIES;
      const key = document.createElement("span");
      key.className = LINE_KEY;
      key.style.backgroundColor = this.theme.series[i] ?? this.theme.text;
      const strong = document.createElement("strong");
      strong.className = TOOLTIP_VALUE;
      strong.textContent = value === null ? "no sample" : this.spec.format(value);
      const name = document.createElement("span");
      name.className = TOOLTIP_LABEL;
      name.textContent = s.label;
      row.append(key, strong, name);
      return row;
    });
    const time = document.createElement("div");
    time.className = wide ? TOOLTIP_TIME_WIDE : TOOLTIP_TIME;
    time.textContent = formatClock(fromUnixSeconds(x));
    this.tooltip.className = wide ? TOOLTIP_WIDE : TOOLTIP;
    if (extra !== null) {
      this.tooltip.replaceChildren(time, ...rows, extra);
    } else {
      this.tooltip.replaceChildren(time, ...rows);
    }
    this.tooltip.hidden = false;
    this.spec.onTooltipShow?.();
    const plotLeft = u.bbox.left / devicePixelRatio;
    const plotWidth = u.bbox.width / devicePixelRatio;
    const flip = left > plotWidth * (extra !== null ? 0.5 : 0.6);
    const anchor = plotLeft + left;
    this.tooltipFrame.schedule(() => {
      if (this.tooltip.hidden !== false) return;
      const tipWidth = this.tooltip.offsetWidth;
      const containerWidth = this.plotEl.clientWidth;
      let tipLeft = flip ? anchor - 12 - tipWidth : anchor + 12;
      if (tipLeft + tipWidth > containerWidth - 4) tipLeft = containerWidth - tipWidth - 4;
      if (tipLeft < 4) tipLeft = 4;
      this.tooltip.style.left = `${String(Math.round(tipLeft))}px`;
      this.tooltip.style.transform = "none";
    });
  }

  destroy(): void {
    this.resizeFrame.dispose();
    this.tooltipFrame.dispose();
    this.resize.disconnect();
    this.plot?.destroy();
    this.plotEl.remove();
    this.card.remove();
  }
}
