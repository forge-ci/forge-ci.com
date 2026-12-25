import type { DeviceField, HostInfo } from "./api";
import { CHART_CARD, CHART_DESC, FILTERS, H2, NATIVE_SELECT } from "./app/ui/dashboard";
import { LiveChart, type ChartSpec } from "./charts";
import { pct, rate, rateTicks, ratio } from "./format";
import type { HostSeries } from "./telemetry-store";

const milliseconds = (value: number): string => `${ratio(value)} ms`;
const iops = (value: number): string => `${ratio(value)}/s`;

const metrics = {
  busy_pct: ["Device busy time", "Share of the interval the kernel accounted as doing I/O.", pct],
  queue_depth: ["Average queue depth", "Average number of I/O requests outstanding.", ratio],
  await_ms: [
    "Read/write latency",
    "Average time in queue and service per completed read or write.",
    milliseconds,
  ],
  read_bps: ["Read throughput", "Bytes read per second.", rate],
  write_bps: ["Write throughput", "Bytes written per second.", rate],
  read_iops: ["Read rate", "Completed reads per second.", iops],
  write_iops: ["Write rate", "Completed writes per second.", iops],
  read_await_ms: ["Read latency", "Average latency per completed read.", milliseconds],
  write_await_ms: ["Write latency", "Average latency per completed write.", milliseconds],
  flush_iops: ["Flush rate (f/s)", "Completed flushes per second.", iops],
  flush_await_ms: ["Flush latency (f_await)", "Average latency per completed flush.", milliseconds],
  discard_iops: ["Discard rate (d/s)", "Completed discards per second.", iops],
  discard_bps: ["Discard throughput", "Bytes discarded per second.", rate],
  discard_await_ms: [
    "Discard latency (d_await)",
    "Average latency per completed discard.",
    milliseconds,
  ],
  in_flight: ["In-flight I/Os", "Outstanding I/O requests at sampling time.", ratio],
} as const satisfies Record<DeviceField, readonly [string, string, (value: number) => string]>;

export class DeviceChart {
  readonly element = document.createElement("section");
  private readonly host = document.createElement("select");
  private readonly metric = document.createElement("select");
  private readonly description = document.createElement("p");
  private readonly plot = document.createElement("div");
  private chart: LiveChart | undefined;
  private key = "";
  private lastWindow:
    | {
        readonly samples: ReadonlyMap<string, HostSeries>;
        readonly start: number;
        readonly end: number;
      }
    | undefined;

  private readonly root: HTMLElement;

  private readonly onSelectChange = (): void => {
    if (this.lastWindow !== undefined) {
      this.update(this.lastWindow.samples, this.lastWindow.start, this.lastWindow.end);
    }
  };

  constructor(root: HTMLElement, hosts: readonly HostInfo[]) {
    this.root = root;
    this.element.className = CHART_CARD;
    this.element.dataset["ui"] = "chart-card";
    const title = document.createElement("h2");
    title.className = H2;
    title.textContent = "Block device diagnostics";
    const controls = document.createElement("div");
    controls.className = FILTERS;
    this.host.className = NATIVE_SELECT;
    this.metric.className = NATIVE_SELECT;
    this.host.setAttribute("aria-label", "Device host");
    this.metric.setAttribute("aria-label", "Device metric");
    this.host.append(...hosts.map((host) => new Option(host.label, host.id)));
    if (hosts.some((host) => host.id === "dell-fsx3mn2")) this.host.value = "dell-fsx3mn2";
    this.metric.append(
      ...Object.entries(metrics).map(([field, [name]]) => new Option(name, field)),
    );
    this.host.addEventListener("change", this.onSelectChange);
    this.metric.addEventListener("change", this.onSelectChange);
    controls.append(this.host, this.metric);
    this.description.className = CHART_DESC;
    this.element.append(title, controls, this.description, this.plot);
  }

  update(samples: ReadonlyMap<string, HostSeries>, start: number, end: number): void {
    this.lastWindow = { samples, start, end };
    const rows = samples.get(this.host.value);
    const [lo, hi] = rows?.window(start, end) ?? [0, 0];
    const names = rows?.deviceNames(lo, hi) ?? [];
    const field = this.metric.value as DeviceField;
    const [title, description, format] = metrics[field];
    const key = JSON.stringify([this.host.value, field, names]);
    if (key !== this.key) {
      this.key = key;
      this.chart?.destroy();
      this.chart = undefined;
      if (names.length === 0) {
        this.description.textContent = "No whole-disk observations in this window.";
        return;
      }
      this.description.textContent = `${description} Whole disks only. Hover for per-device values.`;
      const series = names.map((name, i) => ({
        id: name,
        label: rows?.deviceIsVirtual(name) === true ? `${name} (virtual)` : name,
        colorVar: `--series-${String((i % 3) + 1)}`,
      }));
      const spec: ChartSpec = {
        id: field,
        title,
        description,
        format,
        value: () => Number.NaN,
        ...(field.endsWith("_bps") ? { formatTicks: rateTicks } : {}),
        ...(field === "busy_pct" ? { fixedMax: 100 } : {}),
      };
      const mount = document.createElement("div");
      this.plot.replaceChildren(mount);
      this.chart = new LiveChart(this.root, mount, spec, series);
    }
    if (rows === undefined) return;
    this.chart?.updateSeries(
      names.map((name) => {
        const points: (readonly [number, number | null])[] = [];
        for (let i = lo; i < hi; i += 1) {
          const value = rows.deviceValue(name, field, i);
          points.push([rows.tsAt(i), Number.isNaN(value) ? null : value]);
        }
        return points;
      }),
      start,
      end,
    );
  }

  retheme(): void {
    this.chart?.retheme();
  }

  destroy(): void {
    this.host.removeEventListener("change", this.onSelectChange);
    this.metric.removeEventListener("change", this.onSelectChange);
    this.chart?.destroy();
    this.chart = undefined;
    this.lastWindow = undefined;
  }
}
