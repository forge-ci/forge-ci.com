import uPlot from "uplot";

import {
  stallCategories,
  type DiagnosticField,
  type Diagnostics,
  type HostInfo,
  type Sample,
} from "./api";
import { FrameCoalescer } from "./async-runtime";
import { bytes, pct, rate, ratio } from "./format";
import { stackStallReadout } from "./stack-stall-readout";
import { formatClock, fromUnixSeconds } from "./time";

const cpuLayers = [
  ["User", "cpu_user_pct", "--series-1"],
  ["System", "cpu_system_pct", "--series-2"],
  ["I/O wait", "cpu_iowait_pct", "--warning"],
  ["Steal", "cpu_steal_pct", "--stage-publish"],
  ["Idle", "cpu_idle_pct", "--axis"],
] as const satisfies readonly (readonly [string, DiagnosticField, string])[];

const stallLabels = [
  ["fsync", "--danger"],
  ["syncfs", "--series-3"],
  ["Btrfs transaction", "--stage-publish"],
  ["Btrfs metadata", "--stage-prepare"],
  ["Writeback throttle", "--stage-lock"],
  ["Discard / TRIM", "--stage-post"],
  ["Direct I/O / writeback", "--series-1"],
  ["Page fault / read", "--text-muted"],
  ["Other", "--axis"],
] as const;

const overlays = {
  disk_flush_await_ms: ["Physical flush latency", "ms"],
  disk_max_queue_depth: ["Max physical queue depth", "requests"],
} as const;
type Overlay = keyof typeof overlays;
type Layers = readonly (readonly [string, string])[];
type Point = number | null;

function cumulative(columns: readonly Point[][]): Point[][] {
  const totals = new Array<number>(columns[0]?.length ?? 0).fill(0);
  return columns.map((column) =>
    column.map((value, index) => {
      if (value === null) return null;
      const sum = (totals[index] ?? 0) + value;
      totals[index] = sum;
      return sum;
    }),
  );
}

interface ChartWindow {
  readonly samples: ReadonlyMap<string, Sample[]>;
  readonly start: number;
  readonly end: number;
}

function blockedThreads(diag: Diagnostics | undefined): number {
  return diag?.ioStalls?.d_threads_avg ?? diag?.counters.procs_blocked ?? 0;
}

function severity(sample: Sample): number {
  const diag = sample.diagnostics;
  return (diag?.counters.cpu_iowait_pct ?? 0) + blockedThreads(diag);
}

function stallReadout(stalls: NonNullable<Diagnostics["ioStalls"]>): string[] {
  const breakdown = stallCategories.flatMap((key, index) => {
    const value = stalls.categories[key];
    if (value === undefined || value <= 0) return [];
    const details = stalls.topOffenders
      .filter((offender) => offender.category === key)
      .map((offender) => {
        const metadata = [ratio(offender.d_threads_avg)];
        if (offender.o_direct_fds !== undefined)
          metadata.push(`${String(offender.o_direct_fds)} O_DIRECT fds`);
        if (offender.o_sync_fds !== undefined)
          metadata.push(`${String(offender.o_sync_fds)} O_SYNC/O_DSYNC fds`);
        if (offender.write_bps !== undefined)
          metadata.push(`${rate(offender.write_bps)} storage writes`);
        return `${offender.comm} (${metadata.join(", ")})`;
      });
    const label = stallLabels[index]?.[0] ?? key;
    return [`${label} ${ratio(value)} threads${details.length ? " · " + details.join(", ") : ""}`];
  });
  return [
    `Attribution source · ${stalls.source}`,
    `${ratio(stalls.d_threads_avg ?? 0)} average D-state threads`,
    ...breakdown,
  ];
}

function readout(sample: Sample): string {
  const diag = sample.diagnostics;
  if (diag === undefined) return "No diagnostics reported for this sample.";
  const counts = diag.counters;
  const format = (value: number | undefined, fn = ratio): string =>
    value === undefined ? "—" : fn(value);
  const cpu = [
    ...cpuLayers.map(([label, key]) => label + " " + format(counts[key], pct)),
    "Throttled " + format(counts.cpu_throttled_pct, pct),
    "R=" + format(counts.procs_running) + " / D=" + format(counts.procs_blocked),
  ];
  const disk = [
    `Flush ${format(counts.disk_flush_iops)} f/s (${format(counts.disk_flush_await_ms)} ms)`,
    `Discard ${format(counts.disk_discard_iops)} d/s (${format(counts.disk_discard_await_ms)} ms)`,
    `Queue ${format(counts.disk_max_queue_depth)}`,
    `Dirty ${format(diag.vm?.dirty_bytes, bytes)} (${format(diag.vm?.dirty_limit_pct, pct)} of limit)`,
    `Writeback ${format(diag.vm?.writeback_bytes, bytes)}`,
  ];
  return [
    formatClock(fromUnixSeconds(sample.ts)),
    cpu.join(" · "),
    disk.join(" · "),
    ...(diag.stackStalls === undefined
      ? diag.ioStalls === undefined
        ? []
        : stallReadout(diag.ioStalls)
      : stackStallReadout(diag.stackStalls)),
  ].join("\n");
}

function stallValue(sample: Sample | null, category: (typeof stallCategories)[number]): Point {
  const diag = sample?.diagnostics;
  if (diag?.ioStalls !== undefined) return diag.ioStalls.categories[category] ?? 0;
  const blocked = diag?.counters.procs_blocked;
  if (blocked === undefined) return null;
  return category === "other" ? blocked : 0;
}

const zeroBased: uPlot.Range.Function = (_plot, _min, max) => [0, Math.max(1, max)];

export class CpuStallChart {
  readonly element = document.createElement("section");
  private readonly host = document.createElement("select");
  private readonly overlay = document.createElement("select");
  private readonly severity = document.createElement("span");
  private readonly cpuMount = document.createElement("div");
  private readonly stallMount = document.createElement("div");
  private readonly cpuLegend = document.createElement("ul");
  private readonly stallLegend = document.createElement("ul");
  private readonly details = document.createElement("p");
  private readonly resizeFrame = new FrameCoalescer();
  private readonly hoverFrame = new FrameCoalescer();
  private readonly observer: ResizeObserver;
  private readonly root: HTMLElement;
  private readonly hosts: readonly HostInfo[];
  private lastWindow: ChartWindow | undefined;
  private rows: (Sample | null)[] = [];
  private plots: [uPlot, uPlot] | undefined;
  private key = "";
  private manualHost = false;

  constructor(root: HTMLElement, hosts: readonly HostInfo[]) {
    this.root = root;
    this.hosts = hosts;
    this.element.className = "chart-card cpu-stall-card";
    const title = document.createElement("h2");
    title.textContent = "CPU Utilization & Sync/Page-Bypass Stall Breakdown";
    title.id = "cpu-stall-title";
    this.element.setAttribute("aria-labelledby", title.id);
    const controls = document.createElement("div");
    controls.className = "ops-filters";
    this.host.setAttribute("aria-label", "CPU and stall host");
    this.host.append(...hosts.map((host) => new Option(host.label, host.id)));
    this.host.addEventListener("change", () => {
      this.manualHost = true;
      this.repaint();
    });
    this.overlay.setAttribute("aria-label", "Block device overlay");
    this.overlay.append(
      ...Object.entries(overlays).map(
        ([id, [label, unit]]) => new Option(label + " (" + unit + ")", id),
      ),
    );
    this.overlay.addEventListener("change", () => {
      this.repaint();
    });
    controls.append(this.host, this.overlay, this.severity);
    const cpuTitle = document.createElement("h3");
    cpuTitle.textContent = "CPU time (%)";
    const stallTitle = document.createElement("h3");
    stallTitle.textContent = "Blocked threads by kernel wait";
    this.cpuLegend.className = "legend";
    this.stallLegend.className = "legend";
    this.cpuMount.className = "cpu-stall-plot";
    this.stallMount.className = "cpu-stall-plot";
    this.details.className = "cpu-stall-details";
    this.element.append(
      title,
      controls,
      cpuTitle,
      this.cpuLegend,
      this.cpuMount,
      stallTitle,
      this.stallLegend,
      this.stallMount,
      this.details,
    );
    this.observer = new ResizeObserver(() => {
      this.resizeFrame.schedule(() => {
        const width = this.cpuMount.clientWidth;
        if (width <= 0) return;
        if (this.plots === undefined) this.repaint();
        else
          for (const plot of this.plots) {
            if (plot.width !== width) plot.setSize({ width, height: plot.height });
          }
      });
    });
    this.observer.observe(this.cpuMount);
  }

  update(samples: ChartWindow["samples"], start: number, end: number): void {
    this.lastWindow = { samples, start, end };
    this.repaint();
  }

  retheme(): void {
    this.key = "";
    if (this.cpuMount.clientWidth > 0) this.repaint();
  }

  destroy(): void {
    this.observer.disconnect();
    this.resizeFrame.dispose();
    this.hoverFrame.dispose();
    this.destroyPlots();
  }

  private destroyPlots(): void {
    this.hoverFrame.cancel();
    this.plots?.forEach((plot) => {
      plot.destroy();
    });
    this.plots = undefined;
  }

  private chooseHost(window: ChartWindow): void {
    if (this.manualHost) return;
    const dell = this.hosts.filter((host) => host.id.startsWith("dell-"));
    const candidates = dell.some(
      (host) => (window.samples.get(host.id)?.at(-1)?.ts ?? 0) >= window.start,
    )
      ? dell
      : this.hosts;
    let best = -1;
    for (const host of candidates) {
      const row = window.samples.get(host.id)?.at(-1);
      const score = row !== undefined && row.ts >= window.start ? severity(row) : -1;
      if (score > best) {
        best = score;
        this.host.value = host.id;
      }
    }
  }

  private showLatest(latest: Sample | undefined): void {
    const latestDiag = latest?.diagnostics;
    const severe =
      (latestDiag?.counters.cpu_iowait_pct ?? 0) >= 15 ||
      blockedThreads(latestDiag) >= 10 ||
      (latestDiag?.counters.disk_flush_await_ms ?? 0) >= 250;
    this.severity.className = severe ? "cpu-stall-warning" : "";
    this.severity.textContent = severe ? "Elevated I/O stalls" : "";
    this.details.textContent =
      latest === undefined ? "No observations in this window." : readout(latest);
  }

  private addGaps(rows: readonly Sample[]): number[] {
    const timestamps: number[] = [];
    this.rows = [];
    for (const row of rows) {
      const previous = timestamps.at(-1);
      if (previous !== undefined && row.ts - previous > 20) {
        timestamps.push((row.ts + previous) / 2);
        this.rows.push(null);
      }
      timestamps.push(row.ts);
      this.rows.push(row);
    }
    return timestamps;
  }

  private repaint(): void {
    const window = this.lastWindow;
    const width = this.cpuMount.clientWidth;
    if (window === undefined || width <= 0) return;
    this.chooseHost(window);
    const rows = (window.samples.get(this.host.value) ?? []).filter(
      (row) => row.ts >= window.start && row.ts <= window.end,
    );
    this.showLatest(rows.at(-1));
    const timestamps = this.addGaps(rows);
    const cpu = cpuLayers.filter(
      ([, key]) =>
        key !== "cpu_steal_pct" || rows.some((row) => (row.diagnostics?.counters[key] ?? 0) > 0),
    );
    const overlay =
      this.overlay.value === "disk_max_queue_depth"
        ? "disk_max_queue_depth"
        : "disk_flush_await_ms";
    const cpuData: uPlot.AlignedData = [
      timestamps,
      ...cumulative(
        cpu.map(([, field]) => this.rows.map((row) => row?.diagnostics?.counters[field] ?? null)),
      ),
      this.rows.map((row) => row?.diagnostics?.counters.cpu_throttled_pct ?? null),
    ];
    const stallData: uPlot.AlignedData = [
      timestamps,
      ...cumulative(
        stallCategories.map((category) => this.rows.map((row) => stallValue(row, category))),
      ),
      this.rows.map((row) => row?.diagnostics?.counters[overlay] ?? null),
    ];
    const key = [this.host.value, overlay, cpu.length].join("/");
    if (this.plots === undefined || this.key !== key) {
      this.key = key;
      this.destroyPlots();
      const cpuLabels = cpu.map(([label, , color]) => [label, color] as const);
      this.legend(this.cpuLegend, [...cpuLabels, ["Cgroup throttled", "--danger"]]);
      this.legend(this.stallLegend, [...stallLabels, [overlays[overlay][0], "--text-primary"]]);
      this.plots = [
        new uPlot(this.options(width, cpuLabels, true, overlay), cpuData, this.cpuMount),
        new uPlot(this.options(width, stallLabels, false, overlay), stallData, this.stallMount),
      ];
    } else {
      this.plots[0].setData(cpuData);
      this.plots[1].setData(stallData);
    }
    for (const plot of this.plots) plot.setScale("x", { min: window.start, max: window.end });
  }

  private legend(mount: HTMLElement, layers: Layers): void {
    const items = layers.map(([label, color]) => {
      const item = document.createElement("li");
      const key = document.createElement("span");
      key.className = "line-key";
      key.style.backgroundColor = "var(" + color + ")";
      item.append(key, label);
      return item;
    });
    mount.replaceChildren(...items);
  }

  private options(width: number, layers: Layers, cpu: boolean, overlay: Overlay): uPlot.Options {
    const css = getComputedStyle(this.root);
    const color = (token: string): string => css.getPropertyValue(token).trim();
    const axis = { stroke: color("--text-secondary"), grid: { stroke: color("--grid") } };
    const rightAxis: uPlot.Axis = {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment -- uPlot's Axis.Side is declaration-only.
      side: 1,
      size: 68,
      grid: { show: false },
      ...(cpu
        ? { stroke: color("--axis"), values: () => [], ticks: { show: false } }
        : {
            stroke: axis.stroke,
            scale: "overlay",
            values: (_plot, ticks) => ticks.map((tick) => ratio(tick)),
          }),
    };
    return {
      width,
      height: cpu ? 152 : 184,
      padding: [8, 6, 0, 0],
      legend: { show: false },
      cursor: {
        y: false,
        points: { show: false },
        drag: { x: false, y: false },
        sync: { key: "cpu-stall-time", scales: ["x", null], setSeries: false },
      },
      scales: {
        x: { time: true },
        y: { range: cpu ? [0, 100] : zeroBased },
        ...(cpu ? {} : { overlay: { range: zeroBased } }),
      },
      axes: [
        { ...axis, show: !cpu },
        {
          ...axis,
          size: 46,
          values: (_plot, ticks) => ticks.map((tick) => (cpu ? String(tick) + "%" : ratio(tick))),
        },
        rightAxis,
      ],
      series: [
        {},
        ...layers.map(([label, token], index) => ({
          label,
          stroke: color(token),
          width: 1,
          points: { show: false },
          ...(index === 0 ? { fill: color(token), fillTo: 0 } : {}),
        })),
        {
          label: cpu ? "Cgroup throttled" : overlays[overlay][0],
          scale: cpu ? "y" : "overlay",
          stroke: color(cpu ? "--danger" : "--text-primary"),
          width: 2,
          dash: [5, 4],
          points: { show: false },
        },
      ],
      bands: layers.slice(1).map(([, token], index) => ({
        series: [index + 2, index + 1],
        fill: color(token),
      })),
      hooks: { setCursor: [this.hover] },
    };
  }

  private readonly hover = (plot: uPlot): void => {
    const idx = plot.cursor.idx;
    this.hoverFrame.schedule(() => {
      const row =
        (idx === undefined || idx === null ? undefined : this.rows[idx]) ?? this.rows.at(-1);
      if (row !== null && row !== undefined) this.details.textContent = readout(row);
    });
  };
}
