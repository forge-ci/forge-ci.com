import "./app/styles/dashboard.css";

import {
  type AdminJobs,
  type BtrfsLayerAccounting,
  type DeployModeStatus,
  type DiskJanitorStatus,
  type DispatcherTelemetry,
  type HostPowerStatus,
  fetchHistory,
  fetchHosts,
  fetchSlotBreakdown,
  parseSampleEvent,
  parseStreamSnapshot,
  setBuildHeaderObserver,
  type DiagnosticField,
  type HostInfo,
  type HostStatus,
  type Sample,
  type SlotBreakdown,
} from "./api";
import { streamStore } from "./app/stream/store";
import {
  type AttestationPanelHandle,
  type HostAttestationView,
  mountAttestationStats,
} from "./attestation-stats";
import { ArtifactCacheCard } from "./app/artifacts/card";
import { AsyncLoop, ManagedEventSource, runChunked, SingleFlightTask } from "./async-runtime";
import { BuildVersionTracker, parseBuildEvent } from "./build-version";
import { buildAlignedTimeAxis, LiveChart, type ChartSpec, type SeriesSpec } from "./charts";
import {
  buildCpuBreakdownTooltip,
  buildCpuPowerTooltip,
  buildDiskFlushTooltip,
  buildRunnerJobsTooltip,
  buildWriteCacheTooltip,
  type DashboardChartTab,
  seriesConcurrentJobs,
  seriesWriteCacheUtilPct,
  summarizeCpuAccountingAt,
  summarizeCpuPowerAt,
  summarizeDiskFlushAt,
  summarizeRunnerJobsAt,
  summarizeWriteCacheAt,
} from "./cpu-accounting";
import { DashboardHistoryController, type DashboardTabId } from "./dashboard-history";
import { DeviceChart } from "./device-chart";
import { CpuStallChart } from "./cpu-stall-chart";
import { formatRelativeAge } from "./time";
import {
  celsius,
  celsiusTicks,
  count,
  flushRate,
  flushRateTicks,
  integerTicks,
  pct,
  rate,
  rateTicks,
  ratio,
  watts,
  wattsTicks,
} from "./format";
import { HostsPanel } from "./app/hosts/host-cards";
import { ONLINE_AFTER_S } from "./app/hosts/model";
import { mountIsland } from "./app/island";
import { ChartHead } from "./app/shell/chart-head";
import { CpuDrawerHead, Footer, Header, WindowControl } from "./app/shell/chrome";
import { mainNavLeading } from "./app/shell/history-controls";
import { mountTabs, type TabsController } from "./app/shell/tabs";
import {
  CARD,
  CHART_CARD,
  CHART_DESC,
  CHART_GRID,
  CHART_HEAD,
  CONTROLS,
  CPU_DRAWER,
  CPU_DRAWER_ENTER,
  CPU_DRAWER_HEAD,
  FATAL,
  FOOTER,
  PAGE_HEADER,
} from "./app/ui/dashboard";
import { RunnerSummary } from "./app/utilization/runner-summary";
import { JanitorPanel } from "./app/janitor/view";
import { RamLayerPanel } from "./app/ram-layer/view";
import { SettingsPanel } from "./app/settings/settings-panel";
import { isScheduledOffNow, type HostOperatingHours } from "./operating-hours";
import { STALE_AFTER, isDellRunner, runnerSummary } from "./app/utilization/runner-summary-model";
import { type GitOpsHandle, mountGitOps } from "./git-ops";
import type { Hardware } from "./hardware";
import { UpdateGate } from "./live-dom";
import { seriesColorVar } from "./series-color";
import { summarizeDownloadsAt } from "./net-downloads";
import { coldBlocksFromDelta, sampleFromPoint } from "./telemetry-codec";
import { HISTORY_MAX_S, HostSeries, TelemetryStore, type HostColdState } from "./telemetry-store";
import {
  decodeStreamFrame,
  fetchTelemetryHistory,
  FRAME_EVENT,
  STREAM_V1_PATH,
  STREAM_V2_PATH,
  StreamFrameGate,
} from "./telemetry-wire";
import {
  buildTooltipDownloadsSection,
  NetworkDownloadsDisclosure,
  NetworkDownloadsSummaryCache,
} from "./net-downloads-ui";

const KEEP_S = HISTORY_MAX_S;
// Charts are canvases and cheap to redraw; text panels change less often and
// are patched in place on a slower cadence so they stay readable and copyable.
const REFRESH = Object.freeze({
  chartTickMs: 2000,
  textTickMs: 5000,
} as const);
const ADMIN_CLOCK_SKEW_S = 5;
const WINDOWS = [
  { seconds: 5 * 60, label: "5 min" },
  { seconds: 15 * 60, label: "15 min" },
  { seconds: 60 * 60, label: "1 hour" },
  { seconds: 2 * 60 * 60, label: "2 hours" },
] as const;

type DashboardChartSpec = ChartSpec & { readonly tab: DashboardChartTab };

function diagnosticChart(
  field: DiagnosticField,
  title: string,
  description: string,
  tab: DashboardChartTab,
): DashboardChartSpec {
  return {
    id: field,
    tab,
    title,
    description,
    fixedMax: 100,
    format: pct,
    value: (series, index) => series.counter(field, index),
  };
}

const CHARTS: readonly DashboardChartSpec[] = [
  {
    id: "runner_jobs",
    tab: "utilization",
    title: "Concurrent jobs per runner",
    description:
      "Active CI jobs plus running attestations handled concurrently by each host over time. Hover to see CI vs attestation counts.",
    value: seriesConcurrentJobs,
    format: count,
    formatTicks: integerTicks,
    minMax: 4,
    integerAxis: true,
  },
  {
    id: "cpu",
    tab: "utilization",
    title: "CPU busy time",
    description:
      "Percent of aggregate logical CPU time spent busy across all threads (idle and I/O-wait excluded). Hover for cgroup workload split, hottest core, and package temperature.",
    value: (series, index) => series.metric("cpu_pct", index),
    format: pct,
    fixedMax: 100,
  },
  {
    id: "mem",
    tab: "utilization",
    title: "Memory in use",
    description: "Total minus MemAvailable: page cache that can be reclaimed is not counted.",
    value: (series, index) =>
      (100 * series.metric("mem_used_bytes", index)) / series.metric("mem_total_bytes", index),
    format: pct,
    fixedMax: 100,
  },
  {
    id: "write_cache_util_pct",
    tab: "utilization",
    title: "Write-cache utilization",
    description:
      "Share of the kernel dirty-page limit filled by Dirty + Writeback pages. Hover for cache bytes, background threshold, write cancellation, and active writeback policy.",
    value: seriesWriteCacheUtilPct,
    format: pct,
    fixedMax: 100,
  },
  {
    id: "load",
    tab: "utilization",
    title: "Linux load per logical CPU",
    description:
      "1-minute average of runnable and uninterruptible tasks, divided by logical CPUs. 1.0 is one task per CPU on average. I/O waits can raise load while CPUs are idle.",
    value: (series, index) => series.metric("load1", index) / series.metric("cpu_count", index),
    format: ratio,
  },
  diagnosticChart(
    "cpu_ci_jobs_pct",
    "CI jobs CPU",
    "Host-wide CPU share burned inside GitHub Actions runner cgroup slices (gh-lane-*.slice / forge-quick.slice).",
    "utilization",
  ),
  diagnosticChart(
    "cpu_attestation_pct",
    "Attestation CPU",
    "Host-wide CPU share burned by soldr paired workers and remote-gate attestations (exact cgroup v2 accounting including short-lived compilers).",
    "utilization",
  ),
  {
    id: "disk",
    tab: "utilization",
    title: "Disk throughput",
    description: "Bytes read plus written per second across whole disks.",
    value: (series, index) =>
      series.metric("disk_read_bps", index) + series.metric("disk_write_bps", index),
    format: rate,
    formatTicks: rateTicks,
  },
  {
    id: "disk_flush_iops",
    tab: "utilization",
    title: "Disk flush rate",
    description:
      "Completed disk flushes per second (f/s) across whole disks. Hover for average flush latency (f_await).",
    value: (series, index) => series.counter("disk_flush_iops", index),
    format: flushRate,
    formatTicks: flushRateTicks,
  },
  {
    id: "net",
    tab: "utilization",
    title: "Network throughput",
    description: "Bytes in plus out per second on physical interfaces.",
    value: (series, index) =>
      series.metric("net_rx_bps", index) + series.metric("net_tx_bps", index),
    format: rate,
    formatTicks: rateTicks,
  },
  {
    id: "cpu_temp",
    tab: "utilization",
    title: "CPU package temperature",
    description:
      "Peak CPU socket package temperature from Linux hwmon (coretemp/k10temp). Chassis fans ramp sharply above ~75–85 °C.",
    value: (series, index) => series.counter("cpu_temp_max_c", index),
    format: celsius,
    formatTicks: celsiusTicks,
    minMax: 100,
  },
  {
    id: "cpu_power",
    tab: "utilization",
    title: "CPU package power",
    description:
      "Total CPU socket package draw (RAPL) in watts. Hover for power cap, baseline TDP reduction, average clock, and chassis wall draw.",
    value: (series, index) => series.counter("cpu_power_w", index),
    format: watts,
    formatTicks: wattsTicks,
    minMax: 200,
  },
  diagnosticChart(
    "cpu_max_core_pct",
    "Hottest CPU core",
    "Peak busy time of the single busiest logical CPU core. Turbo-boosted single- or few-core builds spike fans here even when 64-thread aggregate CPU looks low.",
    "cpu",
  ),
  diagnosticChart(
    "cpu_system_other_pct",
    "System & other CPU",
    "Remaining host busy CPU outside CI jobs and attestations (kernel, btrfs, dockerd, dispatcher, nix, unaccounted).",
    "cpu",
  ),
  diagnosticChart(
    "cpu_on_pct",
    "On-CPU time",
    "CPU time spent executing work, including interrupts. Steal is excluded.",
    "cpu",
  ),
  diagnosticChart(
    "cpu_iowait_pct",
    "CPU I/O wait",
    "CPU accounting time spent idle with outstanding I/O. Compare with I/O task stalls to see how much work is blocked.",
    "cpu",
  ),
  diagnosticChart(
    "cpu_steal_pct",
    "CPU steal",
    "CPU time a hypervisor took away from this guest.",
    "cpu",
  ),
  diagnosticChart(
    "psi_cpu_some_pct",
    "CPU contention",
    "10-second Linux PSI. Share of wall time when at least one runnable task was waiting for a CPU.",
    "pressure",
  ),
  diagnosticChart(
    "psi_io_some_pct",
    "I/O stalls",
    "10-second Linux PSI. Share of wall time when at least one task stalled on I/O.",
    "pressure",
  ),
  diagnosticChart(
    "psi_io_full_pct",
    "I/O stalls across all active tasks",
    "10-second Linux PSI. Share of wall time when all non-idle tasks stalled on I/O together.",
    "pressure",
  ),
  diagnosticChart(
    "psi_memory_some_pct",
    "Memory stalls",
    "10-second Linux PSI. Share of wall time when at least one task stalled on memory pressure.",
    "pressure",
  ),
  diagnosticChart(
    "psi_cpu_full_pct",
    "CPU pressure across all active tasks",
    "10-second Linux CPU PSI full average. The host-wide value is typically zero.",
    "pressure",
  ),
  diagnosticChart(
    "psi_memory_full_pct",
    "Memory pressure across all active tasks",
    "10-second Linux PSI. Share of wall time when all non-idle tasks stalled on memory together.",
    "pressure",
  ),
  {
    id: "dirty_limit_pct",
    title: "Page-cache dirty limit",
    description: "Share of the kernel dirty-page threshold consumed by dirty pages.",
    value: (series, index) => series.vm("dirty_limit_pct", index),
    format: pct,
    fixedMax: 100,
    tab: "pressure",
  },
  ...(
    [
      ["allocstall_ps", "Direct reclaim stalls"],
      ["pgmajfault_ps", "Major page faults"],
      ["pswpin_ps", "Swap pages read"],
      ["pswpout_ps", "Swap pages written"],
    ] as const
  ).map(([field, title]): DashboardChartSpec => ({
    id: field,
    title,
    description: "Kernel events per second.",
    value: (series, index) => series.vm(field, index),
    format: (value) => `${ratio(value)}/s`,
    tab: "pressure",
  })),
];

// ---------------------------------------------------------------- state

let slotBreakdown: SlotBreakdown | undefined;
const runnerSamples = new Map<string, Sample>();

function updateRunnerSample(host: string, sample: Sample): void {
  if (isDellRunner(host) && sample.ts > (runnerSamples.get(host)?.ts ?? 0)) {
    runnerSamples.set(host, sample);
  }
}

let latestAdminJobs: AdminJobs | undefined;

function currentQuickSlots(): {
  readonly busy: number;
  readonly total: number;
  readonly stale: boolean;
} | null {
  if (latestAdminJobs === undefined) return null;
  const ageS = Math.max(0, serverNow() - latestAdminJobs.observedAt);
  if (ageS > STALE_AFTER.capacityS) return null;
  return {
    busy: latestAdminJobs.quickBusy,
    total: latestAdminJobs.quickOnline,
    stale: ageS > 90,
  };
}

function cacheAdminJobs(host: string, jobs: AdminJobs | undefined, receivedAt: number): void {
  if (
    host === "admin-droplet" &&
    jobs !== undefined &&
    jobs.observedAt > 0 &&
    jobs.observedAt <= receivedAt + ADMIN_CLOCK_SKEW_S &&
    (latestAdminJobs === undefined || jobs.observedAt > latestAdminJobs.observedAt)
  ) {
    latestAdminJobs = jobs;
    gitOpsPanel?.refreshSlots();
  }
}

// Two hours of every host as typed-array columns; no per-sample objects are kept (#230).
const telemetry = new TelemetryStore(KEEP_S);
const samples = telemetry.series;
const NO_SERIES = new HostSeries(1);
// null until the first history load tells whether the server speaks Protobuf. Opening the
// dashboard with `?telemetry=json` keeps the page on the JSON history and stream.
let protobufTelemetry: boolean | null =
  new URLSearchParams(window.location.search).get("telemetry") === "json" ? false : null;
const frameGate = new StreamFrameGate();
let hosts: HostInfo[] = [];
const hardware = new Map<string, Hardware>();
const btrfsLayers = new Map<string, BtrfsLayerAccounting>();
const diskJanitors = new Map<string, DiskJanitorStatus>();
const deployModes = new Map<string, DeployModeStatus>();
const dispatcherTelemetries = new Map<string, DispatcherTelemetry>();
const hostPowers = new Map<string, HostPowerStatus>();
const hostOperatingHours = new Map<string, HostOperatingHours>();

function cacheHostTelemetry(
  hostId: string,
  layers: BtrfsLayerAccounting | undefined,
  janitor: DiskJanitorStatus | undefined,
  deployMode: DeployModeStatus | undefined,
  dispatcherTelemetry: DispatcherTelemetry | undefined,
  power: HostPowerStatus | undefined,
): void {
  if (layers !== undefined) {
    const prev = btrfsLayers.get(hostId);
    if (prev === undefined || layers.observed_at >= prev.observed_at) {
      btrfsLayers.set(hostId, layers);
    }
  }
  if (janitor !== undefined) {
    const prev = diskJanitors.get(hostId);
    if (prev === undefined || janitor.observed_at >= prev.observed_at) {
      diskJanitors.set(hostId, janitor);
    }
  }
  if (deployMode !== undefined) {
    const prev = deployModes.get(hostId);
    if (prev === undefined || deployMode.updated_at >= prev.updated_at) {
      deployModes.set(hostId, deployMode);
    }
  }
  if (dispatcherTelemetry !== undefined) {
    const prev = dispatcherTelemetries.get(hostId);
    if (prev === undefined || dispatcherTelemetry.observed_at >= prev.observed_at) {
      dispatcherTelemetries.set(hostId, dispatcherTelemetry);
    }
  }
  if (power !== undefined) {
    const prev = hostPowers.get(hostId);
    if (prev === undefined || power.observed_at >= prev.observed_at) {
      hostPowers.set(hostId, power);
    }
  }
}
let windowSeconds: number = WINDOWS[1].seconds;
let clockOffset = 0; // server time minus browser time, in seconds
let connected = false;
interface ChartEntry {
  readonly chart: LiveChart;
  readonly panel: HTMLElement;
  themeDirty: boolean;
  /** Render the card's head again, after its toggle or trigger state changed. */
  readonly renderHead: () => void;
  readonly unmountHead: () => void;
}
let charts: ChartEntry[] = [];
let deviceChartThemeDirty = false;
const netSummaryCache = new NetworkDownloadsSummaryCache();
let netDownloads: NetworkDownloadsDisclosure | undefined;
let deviceChart: DeviceChart | undefined;
let cpuStallChart: CpuStallChart | undefined;
let attestationPanel: AttestationPanelHandle | undefined;
let gitOpsPanel: GitOpsHandle | undefined;
let artifactCache: ArtifactCacheCard | undefined;
let paused = false;
let lastRender = 0; // browser ms of the last applied text update
let lastHardwareRefreshMs = 0;
let runnerJobsDirty = true;
let attestationsDirty = true;
let hostsDirty = true;
const chartDrawTask = new SingleFlightTask();
const historyTask = new SingleFlightTask();
const runnerJobsTask = new SingleFlightTask();
let eventSource: ManagedEventSource | undefined;
let gitOpsVersion: string | null = null;

const serverNow = (): number => Date.now() / 1000 + clockOffset;

function addSample(hostId: string, sample: Sample): void {
  telemetry.append(hostId, sample);
}

// ---------------------------------------------------------------- DOM helpers

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function requireElement(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`#${id} missing from index.html`);
  return node;
}

// ---------------------------------------------------------------- layout

const root = requireElement("app");
const header = el("header", PAGE_HEADER);
header.dataset["ui"] = "header";
const headerView = mountIsland(header, Header);
let updateAvailable = false;
const buildVersion = new BuildVersionTracker({
  onUpdateAvailable: (): void => {
    updateAvailable = true;
    renderHeader();
  },
  onReload: (): void => {
    window.location.reload();
  },
});
const gate = new UpdateGate(root);
const utilizationPanel = el("div");
const runnerSummaryCard = el("section", CARD);
runnerSummaryCard.dataset["ui"] = "card";
const runnerSummaryView = mountIsland(runnerSummaryCard, RunnerSummary);
const chartGrid = el("section", CHART_GRID);
chartGrid.dataset["ui"] = "charts";
const cpuTimingDrawer = el("section", CPU_DRAWER);
cpuTimingDrawer.dataset["ui"] = "card";
cpuTimingDrawer.id = "cpu-timing-drawer";
cpuTimingDrawer.setAttribute("aria-label", "CPU timing breakdown");
cpuTimingDrawer.hidden = true;
const cpuGrid = el("section", CHART_GRID);
cpuGrid.dataset["ui"] = "charts";
const pressureGrid = el("section", CHART_GRID);
pressureGrid.dataset["ui"] = "charts";
const devicesPanel = el("div");
const hostsPanel = el("div");
const attestationsPanel = el("div");
const hostsView = mountIsland(hostsPanel, HostsPanel);

const CPU_DRILLDOWN_IDS = new Set(["cpu", "cpu_ci_jobs_pct", "cpu_attestation_pct"]);
let cpuTimingOpen = false;
let cpuTimingChartsBuilt = false;
let dashboardHistoryRef: DashboardHistoryController | undefined;

function isChartPanelVisible(panel: HTMLElement): boolean {
  return panel.hidden === false && panel.closest("[hidden]") === null;
}

function syncCpuTimingToggleState(): void {
  for (const entry of charts) entry.renderHead();
}

function buildChartEntry(spec: DashboardChartSpec, series: readonly SeriesSpec[]): ChartEntry {
  const card = el("article", CHART_CARD);
  card.dataset["ui"] = "chart-card";
  card.setAttribute("aria-label", spec.title);
  const head = el("div", CHART_HEAD);
  head.dataset["ui"] = "chart-head";
  const headView = mountIsland(head, ChartHead);
  const legend = series.map((entry, index) => ({
    label: entry.label,
    colorVar: entry.colorVar,
    hostId: hosts[index]?.id,
  }));
  let chartSpec: ChartSpec = spec;
  let disclosure: NetworkDownloadsDisclosure | undefined;
  const renderHead = (): void => {
    headView.render({
      title: spec.title,
      legend,
      net: disclosure?.headState(),
      cpuTiming: CPU_DRILLDOWN_IDS.has(spec.id)
        ? {
            open: cpuTimingOpen,
            drawerId: cpuTimingDrawer.id,
            onToggle: (): void => {
              setCpuTimingOpen(!cpuTimingOpen, {
                syncHistory: true,
                scrollIntoView: !cpuTimingOpen,
              });
            },
          }
        : undefined,
    });
  };
  if (spec.id === "net") {
    const net = new NetworkDownloadsDisclosure(card, netSummaryCache, renderHead);
    net.attachWorkerHover(utilizationPanel, runnerSummaryCard);
    netDownloads = net;
    disclosure = net;
    chartSpec = {
      ...spec,
      tooltipExtra: (ts): HTMLElement | null =>
        buildTooltipDownloadsSection(summarizeDownloadsAt(hosts, samples, ts)),
      onTooltipShow: (): void => {
        net.hideHoverCard();
      },
    };
  } else if (spec.id === "cpu") {
    chartSpec = {
      ...spec,
      tooltipExtra: (ts): HTMLElement | null =>
        buildCpuBreakdownTooltip(summarizeCpuAccountingAt(hosts, samples, ts)),
    };
  } else if (spec.id === "disk_flush_iops") {
    chartSpec = {
      ...spec,
      tooltipExtra: (ts): HTMLElement | null =>
        buildDiskFlushTooltip(summarizeDiskFlushAt(hosts, samples, ts)),
    };
  } else if (spec.id === "write_cache_util_pct") {
    chartSpec = {
      ...spec,
      tooltipExtra: (ts): HTMLElement | null =>
        buildWriteCacheTooltip(summarizeWriteCacheAt(hosts, samples, ts)),
    };
  } else if (spec.id === "runner_jobs") {
    chartSpec = {
      ...spec,
      tooltipExtra: (ts): HTMLElement | null =>
        buildRunnerJobsTooltip(summarizeRunnerJobsAt(hosts, samples, ts)),
    };
  } else if (spec.id === "cpu_power") {
    chartSpec = {
      ...spec,
      tooltipExtra: (ts): HTMLElement | null =>
        buildCpuPowerTooltip(summarizeCpuPowerAt(hosts, samples, ts, hostPowers)),
    };
  }
  renderHead();
  const description = el("p", CHART_DESC, spec.description);
  description.dataset["ui"] = "chart-desc";
  card.append(head, description);
  const grid = spec.tab === "pressure" ? pressureGrid : spec.tab === "cpu" ? cpuGrid : chartGrid;
  const panel =
    spec.tab === "pressure"
      ? pressureGrid
      : spec.tab === "cpu"
        ? cpuTimingDrawer
        : utilizationPanel;
  grid.append(card);
  return {
    chart: new LiveChart(root, card, chartSpec, series),
    panel,
    themeDirty: false,
    renderHead,
    unmountHead: (): void => {
      headView.unmount();
    },
  };
}

function ensureCpuTimingCharts(): void {
  if (cpuTimingChartsBuilt) return;
  cpuTimingChartsBuilt = true;
  const series = seriesSpecs();
  const cpuEntries = CHARTS.filter((spec) => spec.tab === "cpu").map((spec) =>
    buildChartEntry(spec, series),
  );
  charts = [...charts, ...cpuEntries];
}

function setCpuTimingOpen(
  open: boolean,
  options?: { readonly syncHistory?: boolean; readonly scrollIntoView?: boolean },
): void {
  const changed = cpuTimingOpen !== open;
  cpuTimingOpen = open;
  cpuTimingDrawer.hidden = !open;
  syncCpuTimingToggleState();
  if (open) {
    ensureCpuTimingCharts();
    if (changed) {
      cpuTimingDrawer.classList.remove(...CPU_DRAWER_ENTER);
      requestAnimationFrame(() => {
        cpuTimingDrawer.classList.add(...CPU_DRAWER_ENTER);
      });
      cpuTimingDrawer.addEventListener(
        "animationend",
        () => {
          cpuTimingDrawer.classList.remove(...CPU_DRAWER_ENTER);
        },
        { once: true },
      );
    }
    void drawCharts();
    if (options?.scrollIntoView === true) {
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      cpuTimingDrawer.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "nearest" });
    }
  }
  if (options?.syncHistory === true && dashboardHistoryRef !== undefined) {
    dashboardHistoryRef.navigate(
      {
        tab: "utilization",
        gitOpsView: "jobs",
        params: open ? new URLSearchParams("cpu=timing") : new URLSearchParams(),
      },
      "push",
    );
  }
}

function seriesSpecs(): SeriesSpec[] {
  return hosts.map((h, i) => ({ id: h.id, label: h.label, colorVar: seriesColorVar(i) }));
}

function syncHosts(nextHosts: readonly HostInfo[]): void {
  const same =
    nextHosts.length === hosts.length &&
    nextHosts.every((host, idx) => {
      const current = hosts[idx];
      if (current === undefined) return false;
      return (
        host.id === current.id &&
        host.label === current.label &&
        host.role === current.role &&
        host.location === current.location
      );
    });
  if (same) return;
  hosts = [...nextHosts];
  if (deviceChart !== undefined) {
    deviceChart.destroy();
    deviceChart = new DeviceChart(root, hosts);
    devicesPanel.replaceChildren(deviceChart.element);
  }
  buildCharts();
}

function buildShell(): void {
  renderHeader();
  const controls = el("div", CONTROLS);
  controls.dataset["ui"] = "controls";
  const windowView = mountIsland(controls, WindowControl);
  const renderWindow = (): void => {
    windowView.render({
      windows: WINDOWS,
      seconds: windowSeconds,
      onSelect: (seconds) => {
        windowSeconds = seconds;
        renderWindow();
        redraw();
      },
    });
  };
  renderWindow();

  const footer = el("footer", FOOTER);
  mountIsland(footer, Footer).render({});

  const gitOps = el("div");
  const settingsPanel = el("div");
  let settingsMounted = false;
  const ensureSettingsMounted = (): void => {
    if (settingsMounted) return;
    settingsMounted = true;
    mountIsland(settingsPanel, SettingsPanel).render({});
  };
  const ramLayerPanel = el("div");
  const janitorPanel = el("div");
  const dashboardHistory = new DashboardHistoryController();
  dashboardHistoryRef = dashboardHistory;
  const initialRoute = dashboardHistory.currentRoute();
  if (initialRoute.tab === "settings") ensureSettingsMounted();
  cpuTimingOpen = initialRoute.tab === "utilization" && initialRoute.params.get("cpu") === "timing";
  cpuTimingDrawer.hidden = !cpuTimingOpen;

  const cpuDrawerHead = el("div", CPU_DRAWER_HEAD);
  cpuDrawerHead.dataset["ui"] = "cpu-timing-drawer-head";
  mountIsland(cpuDrawerHead, CpuDrawerHead).render({
    onClose: () => {
      setCpuTimingOpen(false, { syncHistory: true });
    },
  });
  cpuTimingDrawer.replaceChildren(cpuDrawerHead, cpuGrid);

  artifactCache = new ArtifactCacheCard({
    onOpenFull: (): void => {
      dashboardHistory.navigate(
        { tab: "git-ops", gitOpsView: "jobs", params: new URLSearchParams() },
        "push",
      );
      requestAnimationFrame(() => {
        const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        artifactCache?.element.scrollIntoView({
          behavior: reduced ? "auto" : "smooth",
          block: "nearest",
        });
      });
    },
  });
  utilizationPanel.replaceChildren(
    runnerSummaryCard,
    chartGrid,
    cpuTimingDrawer,
    artifactCache.summaryElement,
  );
  deviceChart = new DeviceChart(root, hosts);
  devicesPanel.replaceChildren(deviceChart.element);
  const tabs: readonly {
    readonly id: DashboardTabId;
    readonly label: string;
    readonly panel: HTMLElement;
    readonly timeWindow?: boolean;
  }[] = [
    { id: "utilization", label: "Utilization", panel: utilizationPanel, timeWindow: true },
    { id: "pressure", label: "Pressure", panel: pressureGrid, timeWindow: true },
    { id: "devices", label: "Block devices", panel: devicesPanel, timeWindow: true },
    { id: "git-ops", label: "GitOps", panel: gitOps },
    { id: "attestations", label: "Attestations", panel: attestationsPanel },
    { id: "hosts", label: "Hosts", panel: hostsPanel },
    { id: "ram-layer", label: "RAM layer", panel: ramLayerPanel },
    { id: "warnings", label: "Warnings", panel: janitorPanel },
    { id: "settings", label: "Settings", panel: settingsPanel },
  ];
  let lastGitOpsView = initialRoute.gitOpsView;
  let lastGitOpsParams = new URLSearchParams(initialRoute.params);

  const activateTabSideEffects = (tabId: string): void => {
    if (tabId === "settings") ensureSettingsMounted();
    if (tabId !== "attestations") attestationPanel?.onHide();
    if (!paused) void drawCharts();
    const needsTextFlush =
      (tabId === "utilization" && runnerJobsDirty) ||
      (tabId === "attestations" && attestationsDirty) ||
      (tabId === "hosts" && hostsDirty);
    if (needsTextFlush) renderText();
  };

  const mainTabs: TabsController = mountTabs(tabs, controls, {
    initialId: initialRoute.tab,
    leading: () => mainNavLeading(dashboardHistory),
    onSelect: (tabId) => {
      const nextTab = tabs.find((t) => t.id === tabId)?.id ?? "utilization";
      dashboardHistory.navigate(
        nextTab === "git-ops"
          ? {
              tab: "git-ops",
              gitOpsView: lastGitOpsView,
              params: new URLSearchParams(lastGitOpsParams),
            }
          : nextTab === "utilization" && cpuTimingOpen
            ? {
                tab: "utilization",
                gitOpsView: "jobs",
                params: new URLSearchParams("cpu=timing"),
              }
            : { tab: nextTab, gitOpsView: "jobs", params: new URLSearchParams() },
        "push",
      );
      activateTabSideEffects(nextTab);
    },
  });
  dashboardHistory.subscribe((event) => {
    if (event.route.tab === "git-ops") {
      lastGitOpsView = event.route.gitOpsView;
      lastGitOpsParams = new URLSearchParams(event.route.params);
    }
    mainTabs.refresh();
    if (mainTabs.activeId() !== event.route.tab) {
      mainTabs.selectById(event.route.tab, { notify: false, direction: event.direction });
      activateTabSideEffects(event.route.tab);
    }
    if (event.route.tab === "utilization") {
      const wantCpuTiming = event.route.params.get("cpu") === "timing";
      if (wantCpuTiming !== cpuTimingOpen) {
        setCpuTimingOpen(wantCpuTiming, { syncHistory: false });
      }
    }
  });

  root.replaceChildren(header, mainTabs.element, controls, ...tabs.map((tab) => tab.panel), footer);
  mountIsland(ramLayerPanel, RamLayerPanel).render({
    isActive: () => ramLayerPanel.hidden === false && !paused,
    onAlerts: (alerts) => {
      mainTabs.setTab("ram-layer", {
        label: alerts === 0 ? "RAM layer" : `RAM layer (${String(alerts)})`,
      });
    },
  });
  mountIsland(janitorPanel, JanitorPanel).render({
    isActive: () => janitorPanel.hidden === false && !paused,
    onOpen: (open) => {
      mainTabs.setTab("warnings", {
        label: open === 0 ? "Warnings" : `Warnings (${String(open)})`,
      });
    },
  });
  gitOpsPanel = mountGitOps(gitOps, {
    isPaused: () => paused,
    history: dashboardHistory,
    artifactCacheElement: artifactCache.element,
    getQuickSlots: currentQuickSlots,
  });
  attestationPanel = mountAttestationStats(attestationsPanel);
}

function windowLabel(): string {
  return WINDOWS.find((w) => w.seconds === windowSeconds)?.label ?? "15 min";
}

function buildCharts(): void {
  netDownloads?.destroy();
  netDownloads = undefined;
  for (const entry of charts) {
    entry.chart.destroy();
    entry.unmountHead();
  }
  cpuStallChart?.destroy();
  cpuStallChart?.element.remove();
  cpuStallChart = new CpuStallChart(root, hosts);
  cpuTimingChartsBuilt = false;
  cpuGrid.replaceChildren();
  const series = seriesSpecs();
  charts = CHARTS.filter((spec) => spec.tab !== "cpu").map((spec) => {
    const entry = buildChartEntry(spec, series);
    if (spec.id === "cpu" && cpuStallChart !== undefined) chartGrid.append(cpuStallChart.element);
    return entry;
  });
  if (cpuTimingOpen) ensureCpuTimingCharts();
}

// ---------------------------------------------------------------- host cards

const HARDWARE_REFRESH_MS = 60_000;
const ARTIFACTS_REFRESH_MS = 15_000;

function renderHosts(now: number): void {
  const views = hosts.map((info) => {
    const layers = btrfsLayers.get(info.id);
    const janitor = diskJanitors.get(info.id);
    const deployMode = deployModes.get(info.id);
    const dispatcherTelemetry = dispatcherTelemetries.get(info.id);
    const power = hostPowers.get(info.id);
    const operatingHours = hostOperatingHours.get(info.id);
    return {
      info,
      latest: samples.get(info.id)?.at(-1),
      hardware: hardware.get(info.id),
      telemetry: {
        ...(layers === undefined ? {} : { btrfs_layers: layers }),
        ...(janitor === undefined ? {} : { disk_janitor: janitor }),
        ...(deployMode === undefined ? {} : { deploy_mode: deployMode }),
        ...(dispatcherTelemetry === undefined ? {} : { dispatcher_telemetry: dispatcherTelemetry }),
        ...(power === undefined ? {} : { power }),
      },
      ...(operatingHours === undefined ? {} : { operatingHours }),
    };
  });
  hostsView.render({ hosts: views, now });
}

function renderConnection(): void {
  renderHeader();
}

function renderAttestationsPanel(now: number): void {
  if (attestationPanel === undefined) return;
  const views: HostAttestationView[] = [];
  for (const host of hosts) {
    if (!isDellRunner(host.id)) continue;
    const latest = runnerSamples.get(host.id) ?? samples.get(host.id)?.at(-1);
    const online = latest !== undefined && now - latest.ts <= ONLINE_AFTER_S;
    const oh = hostOperatingHours.get(host.id);
    views.push({
      id: host.id,
      label: host.label,
      online,
      lastSeen: latest?.ts ?? null,
      attestation: latest?.attestation,
      scheduledOff: isScheduledOffNow(oh),
    });
  }
  attestationPanel.updateLive(views, now);
}

function openGitOpsFromSummary(): void {
  dashboardHistoryRef?.navigate(
    { tab: "git-ops", gitOpsView: "jobs", params: new URLSearchParams() },
    "push",
  );
}

function renderRunnerJobs(now: number): void {
  runnerSummaryView.render({
    ...runnerSummary({
      hosts,
      runnerSamples,
      slotBreakdown,
      samples,
      hardware,
      deployModes,
      powers: hostPowers,
      operatingHours: hostOperatingHours,
      adminJobs: latestAdminJobs,
      downloads: (hostId) => netSummaryCache.get(hosts, samples, now, windowSeconds, hostId),
      now,
    }),
    onOpenGitOps: openGitOpsFromSummary,
  });
}

async function drawCharts(): Promise<void> {
  await chartDrawTask.run(async (signal) => {
    const now = serverNow();
    const start = now - windowSeconds;
    const visibleCharts = charts.filter((entry) => isChartPanelVisible(entry.panel));
    if (visibleCharts.length > 0) {
      const series = hosts.map((h) => samples.get(h.id) ?? NO_SERIES);
      const axis = buildAlignedTimeAxis(series, start, now);
      const completed = await runChunked(
        visibleCharts,
        (entry) => {
          if (!isChartPanelVisible(entry.panel)) return;
          if (entry.themeDirty) {
            entry.chart.retheme();
            entry.themeDirty = false;
          }
          entry.chart.updateWithAxis(axis);
        },
        { budgetMs: 8, minBatch: 1, signal },
      );
      if (!completed || signal.aborted) return;
    }
    if (utilizationPanel.hidden === false) {
      cpuStallChart?.update(samples, start, now);
      netDownloads?.update(hosts, samples, now, windowSeconds, windowLabel());
    }
    if (devicesPanel.hidden === false && deviceChart !== undefined) {
      if (deviceChartThemeDirty) {
        deviceChart.retheme();
        deviceChartThemeDirty = false;
      }
      deviceChart.update(samples, start, now);
    }
  }, "abort-previous");
}

function renderText(): void {
  gate.run(() => {
    const now = serverNow();
    if (utilizationPanel.hidden !== false) {
      runnerJobsDirty = true;
    } else {
      renderRunnerJobs(now);
      runnerJobsDirty = false;
    }
    if (attestationsPanel.hidden !== false) {
      attestationsDirty = true;
    } else {
      renderAttestationsPanel(now);
      attestationsDirty = false;
    }
    if (hostsPanel.hidden !== false) {
      hostsDirty = true;
    } else {
      renderHosts(now);
      hostsDirty = false;
    }
    renderConnection();
    lastRender = Date.now();
  });
  renderFreshness();
}

function freshnessText(): string {
  if (paused) return "Updates paused";
  if (gate.deferred) return "Update held while you select";
  if (lastRender === 0) return "Loading…";
  return `Updated ${formatRelativeAge(Math.max(0, (Date.now() - lastRender) / 1000))}`;
}

function renderHeader(): void {
  headerView.render({
    freshness: freshnessText(),
    updateAvailable,
    paused,
    connected,
    onTogglePause: () => {
      paused = !paused;
      if (!paused) {
        redraw();
        gitOpsPanel?.notify();
      }
      renderHeader();
    },
    onReload: () => {
      window.location.reload();
    },
  });
}

function renderFreshness(): void {
  renderHeader();
}

const live = (): boolean => !paused && document.visibilityState === "visible";

function redraw(): void {
  void drawCharts();
  renderText();
}

// ---------------------------------------------------------------- data flow

// Version cursors live in the stream store; every accept, reset and staleness
// decision goes through its reducer (src/app/stream/version.ts).
const stream = streamStore.getState();

async function loadJsonHistory(signal: AbortSignal): Promise<void> {
  const history = await fetchHistory(KEEP_S, signal);
  if (signal.aborted) return;
  clockOffset = history.now - Date.now() / 1000;
  telemetry.hydrateSamples(history.hosts, history.now);
}

async function loadHistory(): Promise<void> {
  await historyTask.run(async (signal) => {
    const loaded = await fetchTelemetryHistory(KEEP_S, signal, {
      protobuf: protobufTelemetry !== false,
      onProtobufError: reportError,
    });
    if (signal.aborted) return;
    if (loaded.format === "protobuf") protobufTelemetry = true;
    else if (loaded.protobuf === "unsupported") protobufTelemetry = false;
    if (!stream.adoptHistory(loaded.version)) return;
    if (loaded.format === "protobuf") {
      // Columns go from the wire into the typed arrays: no per-sample object is built.
      try {
        clockOffset = telemetry.hydrateColumnar(loaded.history) - Date.now() / 1000;
        return;
      } catch (error: unknown) {
        // Columns that do not fit together: show the JSON history instead of no charts.
        reportError(error);
      }
      await loadJsonHistory(signal);
      return;
    }
    clockOffset = loaded.history.now - Date.now() / 1000;
    telemetry.hydrateSamples(loaded.history.hosts, loaded.history.now);
  }, "abort-previous");
}

// A Protobuf stream that never opened falls back to the JSON stream for the rest of the
// page's life; the Protobuf history keeps being used.
let streamEverOpened = false;
let protobufStreamFailed = false;

function applyColdState(hostId: string, state: HostColdState, applyHosts: boolean): void {
  const latest = telemetry.latest(hostId);
  const cold = state.sample;
  if (applyHosts) {
    if (state.hardware !== undefined) hardware.set(hostId, state.hardware);
    if (state.operatingHours !== undefined) hostOperatingHours.set(hostId, state.operatingHours);
    cacheAdminJobs(hostId, cold.adminJobs, latest?.ts ?? serverNow());
    cacheHostTelemetry(
      hostId,
      cold.btrfs_layers,
      cold.disk_janitor,
      cold.deploy_mode,
      cold.dispatcher_telemetry,
      cold.power,
    );
  }
  if (latest === undefined) return;
  // The newest sample is the one row that shows cold blocks: give it the changed ones.
  const merged: Sample = { ...latest, ...cold };
  samples.get(hostId)?.adoptLatest(merged);
  if (applyHosts && isDellRunner(hostId) && merged.ts >= (runnerSamples.get(hostId)?.ts ?? 0)) {
    runnerSamples.set(hostId, merged);
  }
}

/** One `/api/v2/stream` frame: a base64 `forge.telemetry.v1.StreamFrame`. */
function receiveFrame(data: string, eventId: string): void {
  const { payload } = decodeStreamFrame(data);
  if (payload.case === undefined) return;
  if (payload.case === "buildId") {
    buildVersion.observe(payload.value);
    return;
  }
  // The server sends a cold block once per connection, so it is kept whatever the verdict.
  const coldState =
    payload.case === "coldState"
      ? telemetry.applyColdBlocks(payload.value.hostId, coldBlocksFromDelta(payload.value))
      : undefined;
  const decision = frameGate.admit(
    eventId,
    payload.case === "gitOps" ? "gitops" : "sample",
    stream.receive,
  );
  const version = decision.version;
  if (version === null) return;
  if (decision.resetSamples) telemetry.clear();
  if (decision.reloadHistory) void loadHistory().then(redraw, reportError);
  if (payload.case === "gitOps") {
    const next = `${version.epoch}:${payload.value.revision.toString()}`;
    if (next !== gitOpsVersion) {
      gitOpsVersion = next;
      gitOpsPanel?.notify(next);
    }
    return;
  }
  if (payload.case === "coldState") {
    if (coldState !== undefined)
      applyColdState(payload.value.hostId, coldState, decision.applyHosts);
    return;
  }
  const point = payload.value.sample;
  if (point === undefined) return;
  const host = payload.value.hostId;
  const sample: Sample = { ...sampleFromPoint(point), ...telemetry.cold.get(host)?.sample };
  if (decision.applyHosts) {
    updateRunnerSample(host, sample);
    cacheAdminJobs(host, sample.adminJobs, sample.ts);
    cacheHostTelemetry(
      host,
      sample.btrfs_layers,
      sample.disk_janitor,
      sample.deploy_mode,
      sample.dispatcher_telemetry,
      sample.power,
    );
  }
  addSample(host, sample);
}

function connect(): void {
  eventSource?.dispose();
  // The Protobuf stream is used once the server has shown it serves Protobuf history.
  const url = protobufTelemetry === true && !protobufStreamFailed ? STREAM_V2_PATH : STREAM_V1_PATH;
  const managed = new ManagedEventSource({
    url,
    onOpen: (): void => {
      streamEverOpened = true;
      frameGate.opened();
      setConnected(true);
    },
    onError: (): void => {
      setConnected(false);
      if (url === STREAM_V2_PATH && !streamEverOpened) {
        // The Protobuf stream never opened: this server only has the JSON stream.
        protobufStreamFailed = true;
        connect();
      }
    },
    // Both framings are always handled, so the page follows whichever one the server sends.
    listeners: {
      [FRAME_EVENT]: (data: string, eventId: string): void => {
        try {
          receiveFrame(data, eventId);
        } catch (error: unknown) {
          reportError(error);
        }
      },
      snapshot: (data: string, eventId: string): void => {
        try {
          const snapshot = parseStreamSnapshot(data);
          const decision = stream.receive({ kind: "snapshot", id: snapshot.version ?? eventId });
          const version = decision.version;
          if (version === null) return;
          if (snapshot.buildId !== null) buildVersion.observe(snapshot.buildId);
          const changedEpoch = decision.resetSamples;
          clockOffset = snapshot.now - Date.now() / 1000;
          if (changedEpoch) telemetry.clear();
          if (decision.applyHosts) {
            syncHosts(snapshot.hosts.map((status) => status.host));
            for (const cache of [
              runnerSamples,
              hardware,
              btrfsLayers,
              diskJanitors,
              deployModes,
              dispatcherTelemetries,
              hostPowers,
            ]) {
              cache.clear();
            }
            latestAdminJobs = undefined;
            for (const status of snapshot.hosts) {
              applyStatus(status);
              if (status.latest !== null) addSample(status.host.id, status.latest);
            }
          }
          if (changedEpoch || snapshot.gitOpsVersion !== gitOpsVersion) {
            gitOpsVersion = snapshot.gitOpsVersion;
            gitOpsPanel?.notify(gitOpsVersion);
          }
          gitOpsPanel?.applySnapshot(snapshot.gitOpsJobs, version);
          if (decision.reloadHistory) void loadHistory().then(redraw, reportError);
          redraw();
        } catch (error: unknown) {
          reportError(error);
        }
      },
      sample: (data: string, eventId: string): void => {
        try {
          const { host, sample, hardware: hostHardware } = parseSampleEvent(data);
          const decision = stream.receive({ kind: "sample", id: eventId });
          if (decision.version === null) return;
          if (decision.applyHosts) {
            if (hostHardware !== undefined) hardware.set(host, hostHardware);
            updateRunnerSample(host, sample);
            cacheAdminJobs(host, sample.adminJobs, sample.ts);
            cacheHostTelemetry(
              host,
              sample.btrfs_layers,
              sample.disk_janitor,
              sample.deploy_mode,
              sample.dispatcher_telemetry,
              sample.power,
            );
          }
          addSample(host, sample);
        } catch (error: unknown) {
          reportError(error);
        }
      },
      build: (data: string): void => {
        try {
          buildVersion.observe(parseBuildEvent(data));
        } catch (error: unknown) {
          reportError(error);
        }
      },
      gitops: (_data: string, eventId: string): void => {
        if (stream.receive({ kind: "gitops", id: eventId }).version === null) return;
        gitOpsVersion = eventId;
        gitOpsPanel?.notify(eventId);
      },
      resync: (): void => {
        // The server dropped us for falling behind: reconnect with fresh history.
        setConnected(false);
        managed.reconnect(1000);
      },
    },
  });
  eventSource = managed;
  managed.connect();
}

function setConnected(next: boolean): void {
  connected = next;
  stream.setConnected(next);
  renderConnection();
}

function reportError(error: unknown): void {
  console.error("forge-ci dashboard:", error);
}

function applyStatus({
  host,
  lastSeen,
  latest,
  adminJobs,
  hardware: hw,
  btrfs_layers: layers,
  disk_janitor: janitor,
  deploy_mode: deployMode,
  dispatcher_telemetry: dispatcherTelemetry,
  power,
  operating_hours: operatingHours,
}: HostStatus): void {
  if (operatingHours !== undefined) {
    hostOperatingHours.set(host.id, operatingHours);
  } else {
    hostOperatingHours.delete(host.id);
  }
  if (latest !== null) {
    cacheAdminJobs(host.id, adminJobs ?? latest.adminJobs, latest.ts);
    updateRunnerSample(host.id, latest);
  } else if (adminJobs !== undefined) {
    cacheAdminJobs(host.id, adminJobs, lastSeen ?? adminJobs.observedAt);
  }
  if (hw !== undefined) hardware.set(host.id, hw);
  cacheHostTelemetry(
    host.id,
    layers ?? latest?.btrfs_layers,
    janitor ?? latest?.disk_janitor,
    deployMode ?? latest?.deploy_mode,
    dispatcherTelemetry ?? latest?.dispatcher_telemetry,
    power ?? latest?.power,
  );
}

async function refreshRunnerJobs(): Promise<void> {
  await runnerJobsTask.run(async (signal) => {
    const { hosts: statuses, version } = await fetchHosts(signal);
    if (signal.aborted || !stream.adoptHosts(version)) return;
    lastHardwareRefreshMs = Date.now();
    syncHosts(statuses.map((status) => status.host));
    for (const status of statuses) applyStatus(status);
  }, "abort-previous");
}

async function main(): Promise<void> {
  setBuildHeaderObserver((buildId) => {
    buildVersion.observe(buildId);
  });
  const { hosts: statuses, version } = await fetchHosts();
  stream.adoptHosts(version);
  lastHardwareRefreshMs = Date.now();
  hosts = statuses.map((s) => s.host);
  for (const status of statuses) applyStatus(status);
  buildShell();
  buildCharts();
  await loadHistory();
  redraw();
  void artifactCache?.refresh();
  connect();
  const loops = [
    new AsyncLoop({
      intervalMs: REFRESH.chartTickMs,
      isPaused: (): boolean => paused,
      run: (): Promise<void> => drawCharts(),
      onError: reportError,
    }),
    new AsyncLoop({
      intervalMs: REFRESH.textTickMs,
      isPaused: (): boolean => paused,
      run: (): void => {
        renderText();
      },
      onError: reportError,
    }),
    new AsyncLoop({
      intervalMs: ARTIFACTS_REFRESH_MS,
      isPaused: (): boolean => paused,
      run: async (): Promise<void> => {
        await artifactCache?.refresh();
      },
      onError: reportError,
    }),
    new AsyncLoop({
      intervalMs: 1000,
      run: (): void => {
        renderFreshness();
      },
    }),
    new AsyncLoop({
      intervalMs: 5000,
      immediate: true,
      isVisible: (): boolean =>
        document.visibilityState === "visible" && isChartPanelVisible(utilizationPanel),
      run: async (signal): Promise<void> => {
        const next = await fetchSlotBreakdown(signal);
        if (signal.aborted) return;
        slotBreakdown = next;
        renderRunnerJobs(serverNow());
      },
      onError: (): void => {
        slotBreakdown = { hosts: [], fleet: [] };
        if (isChartPanelVisible(utilizationPanel)) renderRunnerJobs(serverNow());
      },
    }),
    // Periodically reconcile details with the server cache.
    new AsyncLoop({
      intervalMs: HARDWARE_REFRESH_MS,
      run: (): Promise<void> => refreshRunnerJobs(),
      onError: reportError,
    }),
  ];
  const onVisibilityChange = (): void => {
    buildVersion.onVisibilityChange();
    if (document.visibilityState === "visible") {
      if (Date.now() - lastHardwareRefreshMs >= HARDWARE_REFRESH_MS) {
        refreshRunnerJobs().catch(reportError);
      }
      if (live()) redraw();
      else renderFreshness();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  const colorScheme = window.matchMedia("(prefers-color-scheme: dark)");
  const onColorSchemeChange = (): void => {
    cpuStallChart?.retheme();
    for (const entry of charts) {
      if (!isChartPanelVisible(entry.panel)) {
        entry.themeDirty = true;
      } else {
        entry.chart.retheme();
        entry.themeDirty = false;
      }
    }
    if (deviceChart !== undefined) {
      if (devicesPanel.hidden !== false) {
        deviceChartThemeDirty = true;
      } else {
        deviceChart.retheme();
        deviceChartThemeDirty = false;
      }
    }
  };
  colorScheme.addEventListener("change", onColorSchemeChange);
  window.addEventListener("pagehide", () => {
    for (const loop of loops) loop.dispose();
    chartDrawTask.dispose();
    historyTask.dispose();
    runnerJobsTask.dispose();
    eventSource?.dispose();
    gate.dispose();
    artifactCache?.dispose();
    hostsView.unmount();
    runnerSummaryView.unmount();
    headerView.unmount();
    for (const entry of charts) entry.unmountHead();
    deviceChart?.destroy();
    cpuStallChart?.destroy();
    netDownloads?.destroy();
    attestationPanel?.dispose();
    gitOpsPanel?.dispose();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    colorScheme.removeEventListener("change", onColorSchemeChange);
  });
}

main().catch((error: unknown) => {
  reportError(error);
  root.replaceChildren(
    el("p", FATAL, "The dashboard could not load its data. Reload to try again."),
  );
});
