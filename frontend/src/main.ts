import "./styles/layers.css";
import "./styles/tokens.css";
import "./styles/primitives.css";
import "./style.css";
import "./styles/attestations.css";
import "./styles/net-downloads.css";
import "./styles/artifacts.css";
import "./styles/host-telemetry.css";

import {
  type AdminJobs,
  type Attestation,
  type BtrfsLayerAccounting,
  type DeployModeStatus,
  type DiskJanitorStatus,
  fetchHistory,
  fetchHosts,
  parseSampleEvent,
  parseStreamSnapshot,
  parseStreamVersion,
  setBuildHeaderObserver,
  type DiagnosticField,
  type HostInfo,
  type HostStatus,
  type Sample,
  type StreamVersion,
} from "./api";
import {
  type AttestationPanelHandle,
  type HostAttestationView,
  mountAttestationStats,
} from "./attestation-stats";
import { ArtifactCacheCard } from "./artifacts";
import { AsyncLoop, ManagedEventSource, runChunked, SingleFlightTask } from "./async-runtime";
import { BuildVersionTracker, parseBuildEvent } from "./build-version";
import { buildAlignedTimeAxis, LiveChart, type ChartSpec, type SeriesSpec } from "./charts";
import {
  buildCpuBreakdownTooltip,
  buildRunnerJobsTooltip,
  type DashboardChartTab,
  sampleConcurrentJobs,
  summarizeCpuAccountingAt,
  summarizeRunnerJobsAt,
} from "./cpu-accounting";
import {
  DashboardHistoryController,
  renderHistoryControls,
  type DashboardTabId,
} from "./dashboard-history";
import { mountTabs, type TabsController } from "./dashboard-tabs";
import { DeviceChart } from "./device-chart";
import { CpuStallChart } from "./cpu-stall-chart";
import { formatDateTime, formatRelativeAge, fromUnixSeconds } from "./time";
import {
  celsius,
  celsiusTicks,
  count,
  duration,
  gib,
  integerTicks,
  pct,
  rate,
  rateTicks,
  ratio,
} from "./format";
import { type GitOpsHandle, mountGitOps } from "./git-ops";
import { type Hardware, hardwareDetail, hardwareSummary } from "./hardware";
import { renderDeployModePill, renderHostTelemetry } from "./host-telemetry";
import { laneBreakdown, type RunnerLane } from "./lanes";
import { morph, UpdateGate } from "./live-dom";
import { summarizeDownloadsAt } from "./net-downloads";
import {
  buildTooltipDownloadsSection,
  NetworkDownloadsDisclosure,
  NetworkDownloadsSummaryCache,
} from "./net-downloads-ui";

const KEEP_S = 2 * 60 * 60;
// Charts are canvases and cheap to redraw; text panels change less often and
// are patched in place on a slower cadence so they stay readable and copyable.
const CHART_TICK_MS = 2000;
const TEXT_TICK_MS = 5000;
const ONLINE_AFTER_S = 20;
const ADMIN_CLOCK_SKEW_S = 5;
const CAPACITY_AFTER_S = 5 * 60;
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
    value: (sample) => sample.diagnostics?.counters[field] ?? null,
  };
}

const CHARTS: readonly DashboardChartSpec[] = [
  {
    id: "runner_jobs",
    tab: "utilization",
    title: "Concurrent jobs per runner",
    description:
      "Active CI jobs plus running attestations handled concurrently by each host over time. Hover to see CI vs attestation counts.",
    value: sampleConcurrentJobs,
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
    value: (s) => s.cpu_pct,
    format: pct,
    fixedMax: 100,
  },
  {
    id: "mem",
    tab: "utilization",
    title: "Memory in use",
    description: "Total minus MemAvailable: page cache that can be reclaimed is not counted.",
    value: (s) => (100 * s.mem_used_bytes) / s.mem_total_bytes,
    format: pct,
    fixedMax: 100,
  },
  {
    id: "load",
    tab: "utilization",
    title: "Linux load per logical CPU",
    description:
      "1-minute average of runnable and uninterruptible tasks, divided by logical CPUs. 1.0 is one task per CPU on average. I/O waits can raise load while CPUs are idle.",
    value: (s) => s.load1 / s.cpu_count,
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
    value: (s) => s.disk_read_bps + s.disk_write_bps,
    format: rate,
    formatTicks: rateTicks,
  },
  {
    id: "net",
    tab: "utilization",
    title: "Network throughput",
    description: "Bytes in plus out per second on physical interfaces.",
    value: (s) => s.net_rx_bps + s.net_tx_bps,
    format: rate,
    formatTicks: rateTicks,
  },
  {
    id: "cpu_temp",
    tab: "utilization",
    title: "CPU package temperature",
    description:
      "Peak CPU socket package temperature from Linux hwmon (coretemp/k10temp). Chassis fans ramp sharply above ~75–85 °C.",
    value: (s) => s.diagnostics?.counters.cpu_temp_max_c ?? null,
    format: celsius,
    formatTicks: celsiusTicks,
    minMax: 100,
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
    value: (sample) => sample.diagnostics?.vm?.dirty_limit_pct ?? null,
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
    value: (sample) => sample.diagnostics?.vm?.[field] ?? null,
    format: (value) => `${ratio(value)}/s`,
    tab: "pressure",
  })),
];

// ---------------------------------------------------------------- state

const runnerHosts = ["dell-jw22zc3", "dell-fsx3mn2"];
const runnerSamples = new Map<string, Sample>();

function updateRunnerSample(host: string, sample: Sample): void {
  if (runnerHosts.includes(host) && sample.ts > (runnerSamples.get(host)?.ts ?? 0)) {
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
  if (ageS > CAPACITY_AFTER_S) return null;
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

const samples = new Map<string, Sample[]>();
let hosts: HostInfo[] = [];
const hardware = new Map<string, Hardware>();
const btrfsLayers = new Map<string, BtrfsLayerAccounting>();
const diskJanitors = new Map<string, DiskJanitorStatus>();
const deployModes = new Map<string, DeployModeStatus>();

function cacheHostTelemetry(
  hostId: string,
  layers: BtrfsLayerAccounting | undefined,
  janitor: DiskJanitorStatus | undefined,
  deployMode: DeployModeStatus | undefined,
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
}
let windowSeconds: number = WINDOWS[1].seconds;
let clockOffset = 0; // server time minus browser time, in seconds
let connected = false;
let charts: { readonly chart: LiveChart; readonly panel: HTMLElement; themeDirty: boolean }[] = [];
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
let streamVersion: StreamVersion | null = null;
let hostVersion: StreamVersion | null = null;
let historyVersion: StreamVersion | null = null;
let gitOpsVersion: string | null = null;

const serverNow = (): number => Date.now() / 1000 + clockOffset;

function addSample(hostId: string, sample: Sample): void {
  const list = samples.get(hostId) ?? [];
  const last = list.at(-1);
  if (last !== undefined && sample.ts <= last.ts) return;
  list.push(sample);
  const cutoff = sample.ts - KEEP_S;
  let drop = 0;
  while (drop < list.length && (list[drop]?.ts ?? cutoff) < cutoff) drop += 1;
  if (drop > 0) list.splice(0, drop);
  samples.set(hostId, list);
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
const connection = el("span", "pill");
const freshness = el("span", "freshness");
const pauseButton = el("button", "pause-toggle", "Pause updates");
const reloadButton = el("button", "update-reload", "Update available · Reload");
reloadButton.type = "button";
reloadButton.hidden = true;
reloadButton.addEventListener("click", () => {
  window.location.reload();
});
const buildVersion = new BuildVersionTracker({
  onUpdateAvailable: (): void => {
    reloadButton.hidden = false;
  },
  onReload: (): void => {
    window.location.reload();
  },
});
const gate = new UpdateGate(root);
const utilizationPanel = el("div");
const runnerSummary = el("section", "host-card");
const hostGrid = el("section", "hosts");
const chartGrid = el("section", "charts");
const cpuTimingDrawer = el("section", "host-card cpu-timing-drawer");
cpuTimingDrawer.id = "cpu-timing-drawer";
cpuTimingDrawer.setAttribute("aria-label", "CPU timing breakdown");
cpuTimingDrawer.hidden = true;
const cpuGrid = el("section", "charts");
const pressureGrid = el("section", "charts");
const devicesPanel = el("div");
const hostsPanel = el("div");
const attestationsPanel = el("div");
const tableBody = el("tbody");

const CPU_DRILLDOWN_IDS = new Set(["cpu", "cpu_ci_jobs_pct", "cpu_attestation_pct"]);
let cpuTimingOpen = false;
let cpuTimingChartsBuilt = false;
let cpuTimingToggles: HTMLButtonElement[] = [];
let dashboardHistoryRef: DashboardHistoryController | undefined;

function isChartPanelVisible(panel: HTMLElement): boolean {
  return panel.hidden === false && panel.closest("[hidden]") === null;
}

function syncCpuTimingToggleState(): void {
  const expanded = String(cpuTimingOpen);
  const label = cpuTimingOpen ? "Hide timing ▴" : "Timing details ▾";
  for (const btn of cpuTimingToggles) {
    btn.setAttribute("aria-expanded", expanded);
    btn.textContent = label;
  }
}

function buildChartEntry(
  spec: DashboardChartSpec,
  series: readonly SeriesSpec[],
): { readonly chart: LiveChart; readonly panel: HTMLElement; themeDirty: boolean } {
  const card = el("article", "chart-card");
  card.setAttribute("aria-label", spec.title);
  const head = el("div", "chart-head");
  const heading = el("h2", undefined, spec.title);
  let chartSpec: ChartSpec = spec;
  let netDisclosure: NetworkDownloadsDisclosure | undefined;
  if (spec.id === "net") {
    const disclosure = new NetworkDownloadsDisclosure(card, heading, netSummaryCache);
    disclosure.attachWorkerHover(utilizationPanel, runnerSummary);
    netDownloads = disclosure;
    netDisclosure = disclosure;
    head.append(disclosure.headingGroup);
    chartSpec = {
      ...spec,
      tooltipExtra: (ts): HTMLElement | null =>
        buildTooltipDownloadsSection(summarizeDownloadsAt(hosts, samples, ts)),
      onTooltipShow: (): void => {
        disclosure.hideHoverCard();
      },
    };
  } else if (CPU_DRILLDOWN_IDS.has(spec.id)) {
    const titleGroup = el("div", "chart-head-title");
    const toggle = el(
      "button",
      "cpu-timing-toggle",
      cpuTimingOpen ? "Hide timing ▴" : "Timing details ▾",
    );
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(cpuTimingOpen));
    toggle.setAttribute("aria-controls", cpuTimingDrawer.id);
    toggle.title = "Show or hide per-core peak, system/other, on-CPU, I/O wait, and steal charts";
    toggle.addEventListener("click", () => {
      setCpuTimingOpen(!cpuTimingOpen, { syncHistory: true, scrollIntoView: !cpuTimingOpen });
    });
    cpuTimingToggles.push(toggle);
    titleGroup.append(heading, toggle);
    head.append(titleGroup);
    if (spec.id === "cpu") {
      chartSpec = {
        ...spec,
        tooltipExtra: (ts): HTMLElement | null =>
          buildCpuBreakdownTooltip(summarizeCpuAccountingAt(hosts, samples, ts)),
      };
    }
  } else if (spec.id === "runner_jobs") {
    head.append(heading);
    chartSpec = {
      ...spec,
      tooltipExtra: (ts): HTMLElement | null =>
        buildRunnerJobsTooltip(summarizeRunnerJobsAt(hosts, samples, ts)),
    };
  } else {
    head.append(heading);
  }
  const legend = el("ul", "legend");
  series.forEach((s, index) => {
    const item = el("li");
    const key = el("span", "line-key");
    key.style.backgroundColor = `var(${s.colorVar})`;
    item.append(key, el("span", undefined, s.label));
    const hostInfo = hosts[index];
    if (netDisclosure !== undefined && hostInfo !== undefined) {
      netDisclosure.bindLegendHost(item, hostInfo);
    }
    legend.append(item);
  });
  head.append(legend);
  card.append(head, el("p", "chart-desc", spec.description));
  const grid = spec.tab === "pressure" ? pressureGrid : spec.tab === "cpu" ? cpuGrid : chartGrid;
  const panel =
    spec.tab === "pressure"
      ? pressureGrid
      : spec.tab === "cpu"
        ? cpuTimingDrawer
        : utilizationPanel;
  grid.append(card);
  return { chart: new LiveChart(root, card, chartSpec, series), panel, themeDirty: false };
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
      cpuTimingDrawer.classList.remove("cpu-timing-drawer-enter");
      requestAnimationFrame(() => {
        cpuTimingDrawer.classList.add("cpu-timing-drawer-enter");
      });
      cpuTimingDrawer.addEventListener(
        "animationend",
        () => {
          cpuTimingDrawer.classList.remove("cpu-timing-drawer-enter");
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
  return hosts.map((h, i) => ({ id: h.id, label: h.label, colorVar: `--series-${String(i + 1)}` }));
}

function buildShell(): void {
  const header = el("header", "top");
  const titles = el("div");
  titles.append(
    el("h1", undefined, "forge-ci"),
    el("p", "subtitle", "GitHub Actions and runner fleet"),
  );
  const actions = el("nav", "dashboard-actions");
  actions.setAttribute("aria-label", "Dashboard actions");
  const runs = el("a", undefined, "Run explorer");
  runs.href = "/v2";
  const connect = el("a", undefined, "Connect Soldr");
  connect.href = "/soldr/pair";
  const logout = el("form");
  logout.method = "post";
  logout.action = "/logout";
  const signOut = el("button", undefined, "Sign out");
  signOut.type = "submit";
  logout.append(signOut);
  freshness.setAttribute("aria-live", "off");
  pauseButton.type = "button";
  pauseButton.setAttribute("aria-pressed", "false");
  pauseButton.addEventListener("click", () => {
    paused = !paused;
    pauseButton.setAttribute("aria-pressed", String(paused));
    pauseButton.textContent = paused ? "Resume updates" : "Pause updates";
    if (!paused) {
      redraw();
      gitOpsPanel?.notify();
    }
    renderFreshness();
  });
  actions.append(freshness, reloadButton, pauseButton, connection, runs, connect, logout);
  header.append(titles, actions);

  const controls = el("div", "controls");
  const group = el("div", "segmented");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Time window");
  for (const w of WINDOWS) {
    const button = el("button", undefined, w.label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(w.seconds === windowSeconds));
    button.addEventListener("click", () => {
      windowSeconds = w.seconds;
      for (const b of group.querySelectorAll("button")) {
        b.setAttribute("aria-pressed", String(b === button));
      }
      redraw();
    });
    group.append(button);
  }
  controls.append(el("span", "controls-label", "Window"), group);

  const details = el("details", "table-view");
  const summary = el("summary", undefined, "Latest values as a table");
  const table = el("table");
  const head = el("thead");
  const headRow = el("tr");
  for (const name of ["Host", "CPU", "Memory", "Load (1m)", "Network in", "Network out"]) {
    headRow.append(el("th", undefined, name));
  }
  for (const name of ["Disk read", "Disk write", "Uptime", "Last sample"]) {
    headRow.append(el("th", undefined, name));
  }
  head.append(headRow);
  table.append(head, tableBody);
  details.append(summary, table);

  const footer = el("footer");
  footer.append(
    el(
      "span",
      undefined,
      "Host agents push metrics every 5s · GitHub Actions sync runs separately. ",
    ),
  );
  const source = el("a", undefined, "Source");
  source.href = "https://github.com/forge-ci/forge-ci.com";
  source.rel = "noopener";
  footer.append(source);

  const gitOps = el("div");
  const dashboardHistory = new DashboardHistoryController();
  dashboardHistoryRef = dashboardHistory;
  const initialRoute = dashboardHistory.currentRoute();
  cpuTimingOpen = initialRoute.tab === "utilization" && initialRoute.params.get("cpu") === "timing";
  cpuTimingDrawer.hidden = !cpuTimingOpen;

  const cpuDrawerHead = el("div", "cpu-timing-drawer-head");
  const cpuDrawerTitles = el("div");
  cpuDrawerTitles.append(
    el("h2", undefined, "CPU timing breakdown"),
    el(
      "p",
      "chart-desc",
      "Per-core peak busy %, system & kernel overhead, on-CPU execution, I/O wait, and steal time.",
    ),
  );
  const cpuDrawerClose = el("button", "cpu-timing-close", "Hide CPU timing");
  cpuDrawerClose.type = "button";
  cpuDrawerClose.dataset["cpuTimingClose"] = "true";
  cpuDrawerClose.addEventListener("click", () => {
    setCpuTimingOpen(false, { syncHistory: true });
  });
  cpuDrawerHead.append(cpuDrawerTitles, cpuDrawerClose);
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
    runnerSummary,
    chartGrid,
    cpuTimingDrawer,
    artifactCache.summaryElement,
  );
  deviceChart = new DeviceChart(root, hosts);
  devicesPanel.replaceChildren(deviceChart.element);
  hostsPanel.replaceChildren(el("h2", undefined, "Runner fleet"), hostGrid, details);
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
  ];
  const historyControls = renderHistoryControls(dashboardHistory);
  let mainTabs: TabsController | undefined;
  let lastGitOpsView = initialRoute.gitOpsView;
  let lastGitOpsParams = new URLSearchParams(initialRoute.params);

  const activateTabSideEffects = (tabId: string): void => {
    if (tabId !== "attestations") attestationPanel?.onHide();
    if (!paused) void drawCharts();
    const needsTextFlush =
      (tabId === "utilization" && runnerJobsDirty) ||
      (tabId === "attestations" && attestationsDirty) ||
      (tabId === "hosts" && hostsDirty);
    if (needsTextFlush) renderText();
  };

  dashboardHistory.subscribe((event) => {
    if (event.route.tab === "git-ops") {
      lastGitOpsView = event.route.gitOpsView;
      lastGitOpsParams = new URLSearchParams(event.route.params);
    }
    if (mainTabs !== undefined && mainTabs.activeId() !== event.route.tab) {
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

  root.replaceChildren(
    header,
    mountTabs(tabs, controls, {
      initialId: initialRoute.tab,
      leading: historyControls.element,
      onReady: (ctrl) => {
        mainTabs = ctrl;
      },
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
    }),
    controls,
    ...tabs.map((tab) => tab.panel),
    footer,
  );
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
  for (const entry of charts) entry.chart.destroy();
  cpuStallChart?.destroy();
  cpuStallChart?.element.remove();
  cpuStallChart = new CpuStallChart(root, hosts);
  cpuTimingToggles = [];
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

interface Status {
  readonly kind: "live" | "stale" | "none";
  readonly text: string;
}

function hostStatus(id: string, now: number): Status {
  const last = samples.get(id)?.at(-1);
  if (last === undefined) return { kind: "none", text: "No data yet" };
  const age = now - last.ts;
  if (age <= ONLINE_AFTER_S) return { kind: "live", text: "Live" };
  return { kind: "stale", text: `Silent for ${duration(age)}` };
}

function tile(label: string, value: string, detail?: string): HTMLElement {
  const t = el("div", "tile");
  t.append(el("div", "tile-label", label), el("div", "tile-value", value));
  if (detail !== undefined) t.append(el("div", "tile-detail", detail));
  return t;
}

const HARDWARE_REFRESH_MS = 60_000;
const ARTIFACTS_REFRESH_MS = 15_000;

/** One-line machine summary; the full model strings and disk roles show on hover. */
function hardwareLine(id: string): HTMLElement {
  const hw = hardware.get(id);
  if (hw === undefined) return el("p", "host-hw host-hw-missing", "Hardware not reported yet");
  const line = el("p", "host-hw", hardwareSummary(hw));
  line.title = hardwareDetail(hw).join("\n");
  return line;
}

function hardwareList(id: string): HTMLElement | undefined {
  const hw = hardware.get(id);
  if (hw === undefined) return undefined;
  const list = el("ul", "host-hw-detail");
  for (const line of hardwareDetail(hw)) list.append(el("li", undefined, line));
  return list;
}

function renderHosts(now: number): void {
  const cards = hosts.map((h, i) => {
    const card = el("article", "host-card");
    const head = el("div", "host-head");
    const name = el("h2");
    const key = el("span", "line-key");
    key.style.backgroundColor = `var(--series-${String(i + 1)})`;
    name.append(key, el("span", undefined, h.label));
    const status = hostStatus(h.id, now);
    const pill = el("span", `status status-${status.kind}`);
    pill.append(
      el("span", "status-icon", status.kind === "live" ? "●" : status.kind === "stale" ? "▲" : "○"),
      el("span", undefined, status.text),
    );
    head.append(name, pill);
    card.append(head, el("p", "host-role", `${h.role} · ${h.location}`), hardwareLine(h.id));
    const detail = hardwareList(h.id);
    if (detail !== undefined) card.append(detail);

    const s = samples.get(h.id)?.at(-1);
    const tiles = el("div", "tiles");
    if (s === undefined) {
      tiles.append(el("p", "empty", "Waiting for the first sample from this host's agent."));
    } else {
      const counters = s.diagnostics?.counters;
      const cpuDetailParts = [`${String(s.cpu_count)} cores`];
      if (counters?.cpu_max_core_pct !== undefined) {
        cpuDetailParts.push(`peak ${pct(counters.cpu_max_core_pct)}`);
      }
      if (counters?.cpu_temp_max_c !== undefined) {
        cpuDetailParts.push(celsius(counters.cpu_temp_max_c));
      }
      tiles.append(
        tile("CPU", pct(s.cpu_pct), cpuDetailParts.join(" · ")),
        tile(
          "Memory",
          pct((100 * s.mem_used_bytes) / s.mem_total_bytes),
          `${gib(s.mem_used_bytes)} of ${gib(s.mem_total_bytes)}`,
        ),
        tile("Load (1m)", s.load1.toFixed(1), `${ratio(s.load1 / s.cpu_count)} per core`),
        tile("Network", rate(s.net_rx_bps + s.net_tx_bps), `in ${rate(s.net_rx_bps)}`),
        tile("Disk", rate(s.disk_read_bps + s.disk_write_bps), `write ${rate(s.disk_write_bps)}`),
        tile("Uptime", duration(s.uptime_s)),
      );
    }
    card.append(tiles);
    const layers = btrfsLayers.get(h.id);
    const janitor = diskJanitors.get(h.id);
    const deployMode = deployModes.get(h.id);
    const telemetry = renderHostTelemetry(
      {
        ...(layers === undefined ? {} : { btrfs_layers: layers }),
        ...(janitor === undefined ? {} : { disk_janitor: janitor }),
        ...(deployMode === undefined ? {} : { deploy_mode: deployMode }),
      },
      now,
    );
    if (telemetry.length > 0) card.append(...telemetry);
    return card;
  });
  morph(hostGrid, ...cards);
}

function renderTable(now: number): void {
  const rows = hosts.map((h) => {
    const tr = el("tr");
    tr.append(el("th", undefined, h.label));
    const s = samples.get(h.id)?.at(-1);
    const cells =
      s === undefined
        ? ["—", "—", "—", "—", "—", "—", "—", "—", "never"]
        : [
            pct(s.cpu_pct),
            `${gib(s.mem_used_bytes)} / ${gib(s.mem_total_bytes)}`,
            s.load1.toFixed(2),
            rate(s.net_rx_bps),
            rate(s.net_tx_bps),
            rate(s.disk_read_bps),
            rate(s.disk_write_bps),
            duration(s.uptime_s),
            formatRelativeAge(now - s.ts),
          ];
    for (const c of cells) tr.append(el("td", undefined, c));
    return tr;
  });
  morph(tableBody, ...rows);
}

function renderConnection(): void {
  connection.className = `pill ${connected ? "status-live" : "status-stale"}`;
  morph(
    connection,
    el("span", "status-icon", connected ? "●" : "▲"),
    el("span", undefined, connected ? "Streaming" : "Reconnecting…"),
  );
}

const ATTESTATION_AFTER_S = 30;
const MAX_LISTED_REQUESTS = 6;

function attestationOf(sample: Sample | undefined, now: number): Attestation | undefined {
  const a = sample?.attestation;
  return a !== undefined && now - a.observedAt <= ATTESTATION_AFTER_S ? a : undefined;
}

function adminJobsCard(
  jobs: AdminJobs | undefined,
  detail: string | undefined,
): { summary: HTMLElement; breakdown: HTMLElement } {
  const units = jobs?.units ?? [];
  const running = units.filter((unit) => unit.oneshot && unit.active === "activating");
  const services = units.filter(
    (unit) => unit.name.endsWith(".service") && unit.active === "active",
  );
  const timers = units.filter((unit) => unit.name.endsWith(".timer") && unit.active === "active");
  const failed = units.filter((unit) => unit.active === "failed");
  const summary = tile(
    "Admin jobs running",
    jobs === undefined ? "—" : String(running.length + jobs.quickBusy),
    detail ?? "—",
  );
  summary.classList.add("admin-jobs-summary");
  if (detail !== undefined) summary.title = detail;

  const stats = el("dl", "admin-job-counts");
  const counts = [
    [
      "Quick runners",
      jobs === undefined ? "—" : `${String(jobs.quickBusy)} / ${String(jobs.quickOnline)}`,
    ],
    ["Services up", jobs === undefined ? "—" : String(services.length)],
    ["Timers active", jobs === undefined ? "—" : String(timers.length)],
    ["Failed", jobs === undefined ? "—" : String(failed.length)],
  ] as const;
  for (const [label, value] of counts) {
    const stat = el("div");
    stat.append(
      el("dt", "tile-label", label),
      el("dd", label === "Failed" && failed.length > 0 ? "admin-failed" : undefined, value),
    );
    stats.append(stat);
  }
  const age = Math.max(0, serverNow() - (jobs?.observedAt ?? 0));
  const freshness =
    jobs === undefined
      ? "Awaiting admin snapshot"
      : `${age > ONLINE_AFTER_S ? "Stale · " : ""}Last observed ${formatRelativeAge(age)}`;
  const trigger = el("button", "admin-details-button", "View details");
  trigger.type = "button";
  trigger.setAttribute("popovertarget", "admin-job-inventory");

  const inventory = el("div", "admin-inventory");
  inventory.id = "admin-job-inventory";
  inventory.popover = "auto";
  inventory.setAttribute("role", "dialog");
  inventory.setAttribute("aria-labelledby", "admin-job-inventory-title");

  const title = el("h3", undefined, "Admin droplet details");
  title.id = "admin-job-inventory-title";
  const close = el("button", "admin-details-button", "Close");
  close.type = "button";
  close.autofocus = true;
  close.setAttribute("aria-label", "Close details");
  close.setAttribute("popovertarget", inventory.id);
  close.setAttribute("popovertargetaction", "hide");
  const header = el("div", "admin-inventory-header");
  header.append(title, close);

  const block = el("div", "admin-jobs");
  block.append(stats, el("p", "host-lanes admin-jobs-age", freshness), trigger, inventory);

  const breakdown = el("div", "admin-job-details");
  inventory.append(header, breakdown);
  if (jobs === undefined) breakdown.append(el("p", "host-lanes", "Awaiting admin snapshot"));
  if (failed.length > 0) {
    breakdown.append(
      el("p", "host-lanes admin-failed", `Failed · ${failed.map((unit) => unit.name).join(", ")}`),
    );
  }
  if (running.length > 0) {
    breakdown.append(
      el("p", "host-lanes", `Running now · ${running.map((unit) => unit.name).join(", ")}`),
    );
  }
  if (services.length > 0) {
    breakdown.append(
      el("p", "host-lanes", `Services up · ${services.map((unit) => unit.name).join(", ")}`),
    );
  }
  if (timers.length > 0) {
    breakdown.append(
      el("p", "host-lanes", `Active timers · ${timers.map((unit) => unit.name).join(", ")}`),
    );
  }
  const runs = units
    .flatMap((unit) => (unit.lastRun === null ? [] : [{ name: unit.name, run: unit.lastRun }]))
    .sort((a, b) => b.run.finishedAt - a.run.finishedAt);
  const list = el("ul", "admin-runs");
  for (const { name, run } of runs) {
    const status =
      run.exitStatus === null || run.exitStatus === 0
        ? run.result
        : `${run.result} (exit ${String(run.exitStatus)})`;
    const finished = formatDateTime(fromUnixSeconds(run.finishedAt));
    const elapsed = run.durationS < 10 ? `${run.durationS.toFixed(2)}s` : duration(run.durationS);
    list.append(
      el(
        "li",
        run.result === "success" ? undefined : "admin-failed",
        `${name} · ${status} · ${elapsed} · ${finished}`,
      ),
    );
  }
  if (runs.length > 0) breakdown.append(el("h4", "tile-label", "Last runs"), list);
  return { summary, breakdown: block };
}

/** One host: CI build load and attestation work side by side. */
function hostLoad(
  id: string,
  label: string,
  ci: string,
  detail: string | undefined,
  attestation: Attestation | undefined,
  lanes: string | undefined,
  adminJobs: AdminJobs | undefined,
  now: number,
  colorVar: string,
): HTMLElement {
  const row = el("div", "host-load");
  const head = el("div", "host-load-head");
  const title = el("h3", "host-load-name", label);
  const netSummary = netSummaryCache.get(hosts, samples, now, windowSeconds, id);
  if (netSummary.hasTelemetry) {
    head.dataset["workerDownloads"] = id;
    head.classList.add("host-load-head-interactive");
    title.classList.add("net-chart-title");
    const active = netSummary.hoverMode === "live" || netSummary.hoverMode === "recent";
    const pill = el("button", active ? "worker-dl-pill worker-dl-pill-active" : "worker-dl-pill");
    pill.type = "button";
    pill.dataset["workerDownloadsTrigger"] = id;
    pill.setAttribute("aria-haspopup", "dialog");
    const dot = el("span", "net-host-dot");
    dot.setAttribute("aria-hidden", "true");
    dot.style.backgroundColor = `var(${colorVar})`;
    const text = active
      ? netSummary.live.totalRxBps > 0
        ? `↓ ${rate(netSummary.live.totalRxBps)}`
        : `↓ ${rate(netSummary.live.totalCachedBps)} cache`
      : "↓ Idle";
    pill.setAttribute("aria-label", `${label} network downloads: ${text}`);
    pill.append(dot, el("span", undefined, text));
    head.append(title, pill);
  } else {
    head.append(title);
  }
  const hostDeployMode = deployModes.get(id);
  if (hostDeployMode !== undefined && hostDeployMode.phase !== "idle") {
    const pill = renderDeployModePill(hostDeployMode, "Deploy");
    const details = [hostDeployMode.ref, hostDeployMode.reason, hostDeployMode.last_error].filter(
      (part): part is string => part !== null,
    );
    if (details.length > 0) pill.title = details.join(" · ");
    head.append(pill);
  }
  row.append(head, hardwareLine(id));
  const pair = el("div", "host-load-pair");
  const admin = id === "admin-droplet" ? adminJobsCard(adminJobs, detail) : undefined;
  pair.append(
    admin?.summary ?? tile("CI build load", ci, detail),
    tile(
      "Attestations",
      attestation === undefined ? "None" : String(attestation.running),
      attestation === undefined
        ? "No paired worker reporting"
        : `CPU ${pct(attestation.cpuPct)} of host`,
    ),
  );
  row.append(pair);
  if (admin?.breakdown !== undefined) row.append(admin.breakdown);
  if (lanes !== undefined) {
    const line = el("p", "host-lanes", lanes);
    line.title =
      "Busy / max slots per dispatcher lane, from the running dispatcher's config. Host capacity is min(cap, sum of lane max).";
    row.append(line);
  }
  const list = el("ul", "attestation-requests");
  const allRequests = attestation?.requests ?? [];
  for (const request of allRequests.slice(0, MAX_LISTED_REQUESTS)) {
    const item = el("li");
    item.append(
      el("span", "request-crate", request.crate ?? "—"),
      el("code", "request-command", request.command),
      el("span", "request-meta", `${duration(request.elapsedS)} · CPU ${pct(request.cpuPct)}`),
    );
    list.append(item);
  }
  if (allRequests.length > MAX_LISTED_REQUESTS) {
    const overflow = el(
      "li",
      "request-overflow",
      `+${String(allRequests.length - MAX_LISTED_REQUESTS)} more in Attestations tab`,
    );
    list.append(overflow);
  }
  if (list.childElementCount > 0) row.append(list);
  return row;
}

function renderAttestationsPanel(now: number): void {
  if (attestationPanel === undefined) return;
  const views: HostAttestationView[] = [];
  for (const host of hosts) {
    if (!runnerHosts.includes(host.id)) continue;
    const latest = runnerSamples.get(host.id) ?? samples.get(host.id)?.at(-1);
    const online = latest !== undefined && now - latest.ts <= ONLINE_AFTER_S;
    views.push({
      id: host.id,
      label: host.label,
      online,
      lastSeen: latest?.ts ?? null,
      attestation: latest?.attestation,
    });
  }
  attestationPanel.updateLive(views, now);
}

function renderRunnerJobs(now: number): void {
  const counts = runnerHosts.map((host) => {
    const jobs = runnerSamples.get(host)?.runnerJobs;
    const age = now - (jobs?.observedAt ?? 0);
    return jobs !== undefined && age >= 0 && age <= 30 ? jobs.count : null;
  });
  const reported = counts.filter((count) => count !== null);
  const total = reported.reduce((sum, count) => sum + count, 0);
  const label =
    reported.length === 0
      ? "Unavailable"
      : reported.length === runnerHosts.length
        ? String(total)
        : `${String(total)} (partial, ${String(reported.length)} of ${String(runnerHosts.length)} hosts)`;
  const tiles = el("div", "host-loads");
  for (const [hostIndex, host] of hosts.entries()) {
    const index = runnerHosts.indexOf(host.id);
    const capacity = runnerSamples.get(host.id)?.runnerCapacity;
    const age = now - (capacity?.observedAt ?? 0);
    const slots =
      capacity !== undefined && age >= 0 && age <= CAPACITY_AFTER_S ? capacity.slots : null;
    const running = counts[index] ?? null;
    const count =
      slots === null
        ? String(running ?? "Unavailable")
        : `${String(running ?? "—")} / ${String(slots)}`;
    const sample = samples.get(host.id)?.at(-1);
    const live = sample !== undefined && now - sample.ts <= ONLINE_AFTER_S ? sample : undefined;
    const counters = live?.diagnostics?.counters;
    const split =
      counters?.cpu_on_pct !== undefined && counters.cpu_iowait_pct !== undefined
        ? ` (busy ${pct(counters.cpu_on_pct)} · iowait ${pct(counters.cpu_iowait_pct)})`
        : "";
    const peakCore =
      counters?.cpu_max_core_pct === undefined
        ? ""
        : ` · Peak core ${pct(counters.cpu_max_core_pct)}`;
    const pkgTemp =
      counters?.cpu_temp_max_c === undefined ? "" : ` · ${celsius(counters.cpu_temp_max_c)}`;
    const detail =
      live === undefined
        ? undefined
        : `CPU ${pct(live.cpu_pct)}${split}${peakCore}${pkgTemp} · Load ${ratio(live.load1 / live.cpu_count)} per CPU`;
    const reportedLanes: readonly RunnerLane[] | undefined = (runnerSamples.get(host.id) ?? live)
      ?.runnerLanes;
    const lanes =
      reportedLanes === undefined || reportedLanes.length === 0
        ? undefined
        : laneBreakdown(reportedLanes, running, slots);
    tiles.append(
      hostLoad(
        host.id,
        host.label,
        count,
        detail,
        attestationOf(runnerSamples.get(host.id) ?? live, now),
        lanes,
        latestAdminJobs,
        now,
        `--series-${String(hostIndex + 1)}`,
      ),
    );
  }
  morph(
    runnerSummary,
    el("h2", undefined, `GitHub Actions jobs running on Dell runners: ${label}`),
    el(
      "p",
      "chart-desc",
      "CI build load is running jobs / configured slots; pool reservations and routing can reduce availability. Attestations are soldr paired-worker requests (e.g. cargo clippy for a crate) running on the same host, with their share of host CPU.",
    ),
    tiles,
  );
}

async function drawCharts(): Promise<void> {
  await chartDrawTask.run(async (signal) => {
    const now = serverNow();
    const start = now - windowSeconds;
    const visibleCharts = charts.filter((entry) => isChartPanelVisible(entry.panel));
    if (visibleCharts.length > 0) {
      const series = hosts.map((h) => samples.get(h.id) ?? []);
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
      renderTable(now);
      hostsDirty = false;
    }
    renderConnection();
    lastRender = Date.now();
  });
  renderFreshness();
}

function renderFreshness(): void {
  const age = lastRender === 0 ? null : Math.max(0, (Date.now() - lastRender) / 1000);
  const text = paused
    ? "Updates paused"
    : gate.deferred
      ? "Update held while you select"
      : age === null
        ? "Loading…"
        : `Updated ${formatRelativeAge(age)}`;
  if (freshness.textContent !== text) freshness.textContent = text;
}

const live = (): boolean => !paused && document.visibilityState === "visible";

function redraw(): void {
  void drawCharts();
  renderText();
}

// ---------------------------------------------------------------- data flow

function isNewer(version: StreamVersion, previous: StreamVersion | null): boolean {
  return version.epoch !== previous?.epoch || version.sequence > previous.sequence;
}

function acceptDelta(eventId: string): StreamVersion | null {
  const version = parseStreamVersion(eventId);
  if (
    version === null ||
    (streamVersion !== null && version.epoch !== streamVersion.epoch) ||
    !isNewer(version, streamVersion)
  ) {
    return null;
  }
  streamVersion = version;
  return version;
}

async function loadHistory(): Promise<void> {
  await historyTask.run(async (signal) => {
    const history = await fetchHistory(KEEP_S, signal);
    const version = history.version;
    if (
      signal.aborted ||
      (version !== null &&
        ((streamVersion !== null && version.epoch !== streamVersion.epoch) ||
          !isNewer(version, historyVersion)))
    ) {
      return;
    }
    historyVersion = version;
    clockOffset = history.now - Date.now() / 1000;
    for (const [id, list] of history.hosts) {
      // A snapshot or live sample can arrive while the history request is in flight.
      const merged = new Map(list.map((sample) => [sample.ts, sample]));
      for (const sample of samples.get(id) ?? []) merged.set(sample.ts, sample);
      samples.set(
        id,
        [...merged.values()]
          .filter((sample) => sample.ts >= history.now - KEEP_S)
          .sort((a, b) => a.ts - b.ts),
      );
    }
  }, "abort-previous");
}

function connect(): void {
  eventSource?.dispose();
  const managed = new ManagedEventSource({
    url: "/api/stream",
    onOpen: (): void => {
      connected = true;
      renderConnection();
    },
    onError: (): void => {
      connected = false;
      renderConnection();
    },
    listeners: {
      snapshot: (data: string, eventId: string): void => {
        try {
          const version = parseStreamVersion(eventId);
          if (version === null || !isNewer(version, streamVersion)) return;
          const snapshot = parseStreamSnapshot(data);
          const recovering = streamVersion !== null;
          const changedEpoch = hostVersion !== null && hostVersion.epoch !== version.epoch;
          streamVersion = version;
          clockOffset = snapshot.now - Date.now() / 1000;
          if (changedEpoch) {
            for (const cache of [
              samples,
              runnerSamples,
              hardware,
              btrfsLayers,
              diskJanitors,
              deployModes,
            ]) {
              cache.clear();
            }
            latestAdminJobs = undefined;
          }
          if (isNewer(version, hostVersion)) {
            hostVersion = version;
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
          if (
            recovering ||
            (historyVersion !== null &&
              (historyVersion.epoch !== version.epoch ||
                historyVersion.sequence < version.sequence))
          ) {
            void loadHistory().then(redraw, reportError);
          }
          redraw();
        } catch (error: unknown) {
          reportError(error);
        }
      },
      sample: (data: string, eventId: string): void => {
        try {
          const { host, sample, hardware: hostHardware } = parseSampleEvent(data);
          const version = acceptDelta(eventId);
          if (version === null) return;
          if (isNewer(version, hostVersion)) {
            hostVersion = version;
            if (hostHardware !== undefined) hardware.set(host, hostHardware);
            updateRunnerSample(host, sample);
            cacheAdminJobs(host, sample.adminJobs, sample.ts);
            cacheHostTelemetry(host, sample.btrfs_layers, sample.disk_janitor, sample.deploy_mode);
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
        if (acceptDelta(eventId) === null) return;
        gitOpsVersion = eventId;
        gitOpsPanel?.notify(eventId);
      },
      resync: (): void => {
        // The server dropped us for falling behind: reconnect with fresh history.
        connected = false;
        renderConnection();
        managed.reconnect(1000);
      },
    },
  });
  eventSource = managed;
  managed.connect();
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
}: HostStatus): void {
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
  );
}

async function refreshRunnerJobs(): Promise<void> {
  await runnerJobsTask.run(async (signal) => {
    const { hosts: statuses, version } = await fetchHosts(signal);
    if (
      signal.aborted ||
      (version !== null &&
        ((streamVersion !== null && version.epoch !== streamVersion.epoch) ||
          (hostVersion !== null &&
            version.epoch === hostVersion.epoch &&
            version.sequence < hostVersion.sequence)))
    ) {
      return;
    }
    hostVersion = version ?? hostVersion;
    lastHardwareRefreshMs = Date.now();
    for (const status of statuses) applyStatus(status);
  }, "abort-previous");
}

async function main(): Promise<void> {
  setBuildHeaderObserver((buildId) => {
    buildVersion.observe(buildId);
  });
  const { hosts: statuses, version } = await fetchHosts();
  hostVersion = version;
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
      intervalMs: CHART_TICK_MS,
      isPaused: (): boolean => paused,
      run: (): Promise<void> => drawCharts(),
      onError: reportError,
    }),
    new AsyncLoop({
      intervalMs: TEXT_TICK_MS,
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
    el("p", "fatal", "The dashboard could not load its data. Reload to try again."),
  );
});
