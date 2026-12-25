import type { DirtyMode, HostInfo, HostPowerStatus, Sample } from "./api";
import {
  HOST_DOT,
  TOOLTIP_ROW,
  TOOLTIP_ROW_LEFT,
  TOOLTIP_ROW_NAME,
  TOOLTIP_SECTION,
  TOOLTIP_SECTION_HEAD,
} from "./chart-tooltip";
import { binaryBytes, celsius, gib, mhz, pct, ratio, watts } from "./format";
import { seriesColorVar } from "./series-color";
import { sampleTs, type HostSeries, type SampleList } from "./telemetry-store";

export type DashboardChartTab = "utilization" | "cpu" | "pressure";

export interface HostCpuAccounting {
  readonly hostId: string;
  readonly label: string;
  readonly colorVar: string;
  readonly totalPct: number;
  readonly ciJobsPct?: number;
  readonly attestationPct?: number;
  readonly systemOtherPct?: number;
  readonly iowaitPct?: number;
  readonly throttledPct?: number;
  readonly blockedThreads?: number;
  readonly flushAwaitMs?: number;
  readonly maxCorePct?: number;
  readonly busyCores?: number;
  readonly tempMaxC?: number;
}

export interface HostRunnerJobsPoint {
  readonly hostId: string;
  readonly label: string;
  readonly colorVar: string;
  readonly total: number;
  readonly ciJobs?: number;
  readonly attestations?: number;
}

export interface HostDiskFlushPoint {
  readonly hostId: string;
  readonly label: string;
  readonly colorVar: string;
  readonly flushIops: number;
  readonly flushAwaitMs?: number;
}

export interface HostWriteCachePoint {
  readonly hostId: string;
  readonly label: string;
  readonly colorVar: string;
  readonly utilPct: number;
  readonly writeCacheBytes?: number;
  readonly dirtyBytes?: number;
  readonly writebackBytes?: number;
  readonly bgLimitBytes?: number;
  readonly dirtyLimitBytes?: number;
  readonly dirtyLimitRamPct?: number;
  readonly writeCancelPct?: number;
  readonly dirtyMode?: DirtyMode;
  readonly dirtyRatio?: number;
  readonly dirtyExpireCentisecs?: number;
  readonly xfsSyncdCentisecs?: number;
}

export interface HostCpuPowerPoint {
  readonly hostId: string;
  readonly label: string;
  readonly colorVar: string;
  readonly cpuPowerW: number;
  readonly cpuCapW?: number;
  readonly baselineTdpW?: number;
  readonly tdpReductionPct?: number;
  readonly chassisPowerW?: number;
  readonly avgFreqMhz?: number;
  readonly profile?: HostPowerStatus["profile"];
}

/** Page-cache write-cache utilization (%) for a sample, falling back for legacy agents. */
export function sampleWriteCacheUtilPct(sample: Sample): number | null {
  const vm = sample.diagnostics?.vm;
  if (vm === undefined) return null;
  if (vm.write_cache_util_pct !== undefined) return vm.write_cache_util_pct;
  const cacheBytes =
    vm.write_cache_bytes ??
    (vm.dirty_bytes !== undefined ? vm.dirty_bytes + (vm.writeback_bytes ?? 0) : undefined);
  if (cacheBytes !== undefined && vm.dirty_limit_bytes !== undefined && vm.dirty_limit_bytes > 0) {
    return Math.min(100, (100 * cacheBytes) / vm.dirty_limit_bytes);
  }
  return vm.dirty_limit_pct ?? null;
}

/** `sampleWriteCacheUtilPct` read from a host's columns; NaN when the row reports no cache. */
export function seriesWriteCacheUtilPct(series: HostSeries, index: number): number {
  const utilPct = series.vm("write_cache_util_pct", index);
  if (!Number.isNaN(utilPct)) return utilPct;
  const dirtyBytes = series.vm("dirty_bytes", index);
  const writebackBytes = series.vm("writeback_bytes", index);
  const writeCacheBytes = series.vm("write_cache_bytes", index);
  const cacheBytes = !Number.isNaN(writeCacheBytes)
    ? writeCacheBytes
    : Number.isNaN(dirtyBytes)
      ? Number.NaN
      : dirtyBytes + (Number.isNaN(writebackBytes) ? 0 : writebackBytes);
  const limitBytes = series.vm("dirty_limit_bytes", index);
  if (!Number.isNaN(cacheBytes) && limitBytes > 0) {
    return Math.min(100, (100 * cacheBytes) / limitBytes);
  }
  return series.vm("dirty_limit_pct", index);
}

const NEAREST_SAMPLE_MAX_GAP_S = 20;

/** Concurrent active jobs handled by a host at one sample (CI jobs + attestations). */
export function sampleConcurrentJobs(sample: Sample): number | null {
  const counters = sample.diagnostics?.counters;
  if (counters?.jobs_total_running !== undefined) return counters.jobs_total_running;
  const ci =
    counters?.jobs_ci_running ??
    sample.runnerJobs?.count ??
    (sample.adminJobs === undefined ? undefined : sample.adminJobs.quickBusy);
  const attest = counters?.jobs_attestation_running ?? sample.attestation?.running;
  if (ci === undefined && attest === undefined) return null;
  return (ci ?? 0) + (attest ?? 0);
}

/**
 * `sampleConcurrentJobs` read from a host's columns; NaN when the row reports no job count.
 * The server derives these counters for every stored sample, so the cold-block fallbacks of
 * `sampleConcurrentJobs` are not needed here.
 */
export function seriesConcurrentJobs(series: HostSeries, index: number): number {
  const total = series.counter("jobs_total_running", index);
  if (!Number.isNaN(total)) return total;
  const ci = series.counter("jobs_ci_running", index);
  const attest = series.counter("jobs_attestation_running", index);
  if (Number.isNaN(ci) && Number.isNaN(attest)) return Number.NaN;
  return (Number.isNaN(ci) ? 0 : ci) + (Number.isNaN(attest) ? 0 : attest);
}

/** Nearest sample for one host within ``maxGapS`` seconds of ``timestamp`` (O(log N) binary search). */
export function nearestSampleAt(
  list: SampleList,
  timestamp: number,
  maxGapS: number = NEAREST_SAMPLE_MAX_GAP_S,
): Sample | undefined {
  if (list.length === 0) return undefined;
  let lo = 0;
  let hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sampleTs(list, mid) < timestamp) lo = mid + 1;
    else hi = mid;
  }
  // Only the winning row is built: a columnar series has no row objects to hand out.
  let best = -1;
  let bestDelta = maxGapS;
  const dPrev = Math.abs(sampleTs(list, lo - 1) - timestamp);
  if (dPrev <= bestDelta) {
    best = lo - 1;
    bestDelta = dPrev;
  }
  if (Math.abs(sampleTs(list, lo) - timestamp) <= bestDelta) best = lo;
  return best < 0 ? undefined : list.at(best);
}

export function summarizeCpuAccountingAt(
  hosts: readonly HostInfo[],
  samplesByHost: ReadonlyMap<string, SampleList>,
  timestamp: number,
): readonly HostCpuAccounting[] {
  const out: HostCpuAccounting[] = [];
  hosts.forEach((host, index) => {
    const sample = nearestSampleAt(samplesByHost.get(host.id) ?? [], timestamp);
    if (sample === undefined) return;
    const c = sample.diagnostics?.counters;
    const ciJobsPct = c?.cpu_ci_jobs_pct;
    const attestationPct = c?.cpu_attestation_pct ?? sample.attestation?.cpuPct;
    const systemOtherPct = c?.cpu_system_other_pct;
    const iowaitPct = c?.cpu_iowait_pct;
    const throttledPct = c?.cpu_throttled_pct;
    const blockedThreads = sample.diagnostics?.ioStalls?.d_threads_avg ?? c?.procs_blocked;
    const flushAwaitMs = c?.disk_flush_await_ms;
    const maxCorePct = c?.cpu_max_core_pct;
    const busyCores = c?.cpu_busy_cores;
    const tempMaxC = c?.cpu_temp_max_c;
    if (
      ciJobsPct === undefined &&
      attestationPct === undefined &&
      systemOtherPct === undefined &&
      iowaitPct === undefined &&
      throttledPct === undefined &&
      blockedThreads === undefined &&
      flushAwaitMs === undefined &&
      maxCorePct === undefined &&
      tempMaxC === undefined
    ) {
      return;
    }
    out.push({
      hostId: host.id,
      label: host.label,
      colorVar: seriesColorVar(index),
      totalPct: sample.cpu_pct,
      ...(ciJobsPct === undefined ? {} : { ciJobsPct }),
      ...(attestationPct === undefined ? {} : { attestationPct }),
      ...(systemOtherPct === undefined ? {} : { systemOtherPct }),
      ...(iowaitPct === undefined ? {} : { iowaitPct }),
      ...(throttledPct === undefined ? {} : { throttledPct }),
      ...(blockedThreads === undefined ? {} : { blockedThreads }),
      ...(flushAwaitMs === undefined ? {} : { flushAwaitMs }),
      ...(maxCorePct === undefined ? {} : { maxCorePct }),
      ...(busyCores === undefined ? {} : { busyCores }),
      ...(tempMaxC === undefined ? {} : { tempMaxC }),
    });
  });
  return out;
}

export function summarizeRunnerJobsAt(
  hosts: readonly HostInfo[],
  samplesByHost: ReadonlyMap<string, SampleList>,
  timestamp: number,
): readonly HostRunnerJobsPoint[] {
  const out: HostRunnerJobsPoint[] = [];
  hosts.forEach((host, index) => {
    const sample = nearestSampleAt(samplesByHost.get(host.id) ?? [], timestamp);
    if (sample === undefined) return;
    const total = sampleConcurrentJobs(sample);
    if (total === null) return;
    const c = sample.diagnostics?.counters;
    const ciJobs =
      c?.jobs_ci_running ??
      sample.runnerJobs?.count ??
      (sample.adminJobs === undefined ? undefined : sample.adminJobs.quickBusy);
    const attestations = c?.jobs_attestation_running ?? sample.attestation?.running;
    out.push({
      hostId: host.id,
      label: host.label,
      colorVar: seriesColorVar(index),
      total,
      ...(ciJobs === undefined ? {} : { ciJobs }),
      ...(attestations === undefined ? {} : { attestations }),
    });
  });
  return out;
}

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

export function formatCpuPeakLine(item: HostCpuAccounting): string {
  const parts: string[] = [];
  if (item.maxCorePct !== undefined) {
    const busySuffix =
      item.busyCores !== undefined && item.busyCores > 0 ? ` (${String(item.busyCores)}≥50%)` : "";
    parts.push(`Peak ${pct(item.maxCorePct)}${busySuffix}`);
  }
  if (item.tempMaxC !== undefined) parts.push(celsius(item.tempMaxC));
  return parts.join(" · ");
}

export function formatCpuSplitLine(item: HostCpuAccounting): string {
  const parts: string[] = [];
  if (item.ciJobsPct !== undefined) parts.push(`CI ${pct(item.ciJobsPct)}`);
  if (item.attestationPct !== undefined) parts.push(`Attest ${pct(item.attestationPct)}`);
  if (item.systemOtherPct !== undefined) parts.push(`Other ${pct(item.systemOtherPct)}`);
  if (item.iowaitPct !== undefined) {
    parts.push(`I/O ${pct(item.iowaitPct)}`);
  }
  if (item.throttledPct !== undefined) parts.push(`Throttled ${pct(item.throttledPct)}`);
  if (item.blockedThreads !== undefined) parts.push(`D=${ratio(item.blockedThreads)}`);
  if (item.flushAwaitMs !== undefined) parts.push(`f_await ${ratio(item.flushAwaitMs)} ms`);
  return parts.join(" · ");
}

export function formatCpuAccountingLine(item: HostCpuAccounting): string {
  return [formatCpuSplitLine(item), formatCpuPeakLine(item)].filter(Boolean).join(" · ");
}

export function buildCpuBreakdownTooltip(items: readonly HostCpuAccounting[]): HTMLElement | null {
  if (items.length === 0) return null;
  const section = el("div", TOOLTIP_SECTION);
  section.append(el("div", TOOLTIP_SECTION_HEAD, "CPU attribution & thermals"));
  for (const item of items) {
    const peak = formatCpuPeakLine(item);
    const split = formatCpuSplitLine(item);
    if (!peak && !split) continue;
    const entry = el(
      "div",
      "flex min-w-0 flex-col gap-px py-0.5 [&+&]:border-t [&+&]:border-[color-mix(in_srgb,var(--border)_60%,transparent)]",
    );
    const head = el("div", "flex min-w-0 items-center justify-between gap-2");
    const left = el("div", TOOLTIP_ROW_LEFT);
    const dot = el("span", HOST_DOT);
    dot.style.backgroundColor = `var(${item.colorVar})`;
    left.append(dot, el("span", TOOLTIP_ROW_NAME, item.label));
    head.append(left);
    if (peak)
      head.append(
        el("strong", "flex-none text-[10.5px] whitespace-nowrap text-ink tabular-nums", peak),
      );
    entry.append(head);
    if (split)
      entry.append(
        el(
          "div",
          "pl-3 text-[10.5px] leading-[1.3] wrap-anywhere whitespace-normal text-ink-secondary tabular-nums",
          split,
        ),
      );
    section.append(entry);
  }
  return section.children.length > 1 ? section : null;
}

export function buildRunnerJobsTooltip(items: readonly HostRunnerJobsPoint[]): HTMLElement | null {
  const detailed = items.filter(
    (item) => item.ciJobs !== undefined || item.attestations !== undefined,
  );
  if (detailed.length === 0) return null;
  const section = el("div", TOOLTIP_SECTION);
  section.append(el("div", TOOLTIP_SECTION_HEAD, "Active workload split"));
  for (const item of detailed) {
    const parts: string[] = [];
    if (item.ciJobs !== undefined) parts.push(`${String(item.ciJobs)} CI`);
    if (item.attestations !== undefined) parts.push(`${String(item.attestations)} attest`);
    const row = el("div", TOOLTIP_ROW);
    const left = el("div", TOOLTIP_ROW_LEFT);
    const dot = el("span", HOST_DOT);
    dot.style.backgroundColor = `var(${item.colorVar})`;
    left.append(dot, el("span", TOOLTIP_ROW_NAME, item.label));
    row.append(
      left,
      el(
        "strong",
        "flex-none text-right whitespace-nowrap text-ink tabular-nums",
        parts.join(" + "),
      ),
    );
    section.append(row);
  }
  return section;
}

export function summarizeDiskFlushAt(
  hosts: readonly HostInfo[],
  samplesByHost: ReadonlyMap<string, SampleList>,
  timestamp: number,
): readonly HostDiskFlushPoint[] {
  const out: HostDiskFlushPoint[] = [];
  hosts.forEach((host, index) => {
    const sample = nearestSampleAt(samplesByHost.get(host.id) ?? [], timestamp);
    if (sample === undefined) return;
    const c = sample.diagnostics?.counters;
    const flushIops = c?.disk_flush_iops;
    if (flushIops === undefined) return;
    const flushAwaitMs = c?.disk_flush_await_ms;
    out.push({
      hostId: host.id,
      label: host.label,
      colorVar: seriesColorVar(index),
      flushIops,
      ...(flushAwaitMs === undefined ? {} : { flushAwaitMs }),
    });
  });
  return out;
}

export function buildDiskFlushTooltip(items: readonly HostDiskFlushPoint[]): HTMLElement | null {
  const detailed = items.filter((item) => item.flushAwaitMs !== undefined);
  if (detailed.length === 0) return null;
  const section = el("div", TOOLTIP_SECTION);
  section.append(el("div", TOOLTIP_SECTION_HEAD, "Flush latency (f_await)"));
  for (const item of detailed) {
    if (item.flushAwaitMs === undefined) continue;
    const row = el("div", TOOLTIP_ROW);
    const left = el("div", TOOLTIP_ROW_LEFT);
    const dot = el("span", HOST_DOT);
    dot.style.backgroundColor = `var(${item.colorVar})`;
    left.append(dot, el("span", TOOLTIP_ROW_NAME, item.label));
    row.append(
      left,
      el(
        "strong",
        "flex-none text-right whitespace-nowrap text-ink tabular-nums",
        `${ratio(item.flushAwaitMs)} ms`,
      ),
    );
    section.append(row);
  }
  return section;
}

function formatCentisecs(centisecs: number): string {
  const seconds = centisecs / 100;
  return Number.isInteger(seconds) ? `${String(seconds)}s` : `${seconds.toFixed(1)}s`;
}

export function summarizeWriteCacheAt(
  hosts: readonly HostInfo[],
  samplesByHost: ReadonlyMap<string, SampleList>,
  timestamp: number,
): readonly HostWriteCachePoint[] {
  const out: HostWriteCachePoint[] = [];
  hosts.forEach((host, index) => {
    const sample = nearestSampleAt(samplesByHost.get(host.id) ?? [], timestamp);
    if (sample === undefined) return;
    const vm = sample.diagnostics?.vm;
    const utilPct = sampleWriteCacheUtilPct(sample);
    if (vm === undefined || utilPct === null) return;
    const writeCacheBytes =
      vm.write_cache_bytes ??
      (vm.dirty_bytes !== undefined ? vm.dirty_bytes + (vm.writeback_bytes ?? 0) : undefined);
    const dirtyLimitBytes = vm.dirty_limit_bytes;
    const dirtyLimitRamPct =
      vm.dirty_limit_ram_pct ??
      (dirtyLimitBytes !== undefined && sample.mem_total_bytes > 0
        ? Math.min(100, (100 * dirtyLimitBytes) / sample.mem_total_bytes)
        : undefined);
    out.push({
      hostId: host.id,
      label: host.label,
      colorVar: seriesColorVar(index),
      utilPct,
      ...(writeCacheBytes === undefined ? {} : { writeCacheBytes }),
      ...(vm.dirty_bytes === undefined ? {} : { dirtyBytes: vm.dirty_bytes }),
      ...(vm.writeback_bytes === undefined ? {} : { writebackBytes: vm.writeback_bytes }),
      ...(vm.dirty_background_limit_bytes === undefined
        ? {}
        : { bgLimitBytes: vm.dirty_background_limit_bytes }),
      ...(dirtyLimitBytes === undefined ? {} : { dirtyLimitBytes }),
      ...(dirtyLimitRamPct === undefined ? {} : { dirtyLimitRamPct }),
      ...(vm.write_cancel_pct === undefined ? {} : { writeCancelPct: vm.write_cancel_pct }),
      ...(vm.dirty_mode === undefined ? {} : { dirtyMode: vm.dirty_mode }),
      ...(vm.dirty_ratio === undefined ? {} : { dirtyRatio: vm.dirty_ratio }),
      ...(vm.dirty_expire_centisecs === undefined
        ? {}
        : { dirtyExpireCentisecs: vm.dirty_expire_centisecs }),
      ...(vm.xfs_syncd_centisecs === undefined
        ? {}
        : { xfsSyncdCentisecs: vm.xfs_syncd_centisecs }),
    });
  });
  return out;
}

export function formatWriteCacheHead(item: HostWriteCachePoint): string {
  if (item.writeCacheBytes !== undefined && item.dirtyLimitBytes !== undefined) {
    return `${gib(item.writeCacheBytes)} / ${gib(item.dirtyLimitBytes)}`;
  }
  if (item.writeCacheBytes !== undefined) return gib(item.writeCacheBytes);
  return "";
}

export function formatWriteCacheDetail(item: HostWriteCachePoint): string {
  const parts: string[] = [];
  if (item.dirtyBytes !== undefined && item.writebackBytes !== undefined) {
    parts.push(`Dirty ${binaryBytes(item.dirtyBytes)} + WB ${binaryBytes(item.writebackBytes)}`);
  } else if (item.dirtyBytes !== undefined) {
    parts.push(`Dirty ${binaryBytes(item.dirtyBytes)}`);
  }
  if (item.bgLimitBytes !== undefined) parts.push(`bg ${binaryBytes(item.bgLimitBytes)}`);
  if (item.dirtyLimitRamPct !== undefined) parts.push(`${pct(item.dirtyLimitRamPct)} RAM`);
  if (item.writeCancelPct !== undefined) parts.push(`cancel ${pct(item.writeCancelPct)}`);
  if (item.dirtyMode === "ratio") {
    parts.push(item.dirtyRatio !== undefined ? `${String(item.dirtyRatio)}% ratio` : "ratio");
  } else if (item.dirtyMode === "bytes") {
    parts.push("fixed");
  }
  if (item.dirtyExpireCentisecs !== undefined) {
    parts.push(`expire ${formatCentisecs(item.dirtyExpireCentisecs)}`);
  }
  if (item.xfsSyncdCentisecs !== undefined) {
    parts.push(`xfs syncd ${formatCentisecs(item.xfsSyncdCentisecs)}`);
  }
  return parts.join(" · ");
}

export function buildWriteCacheTooltip(items: readonly HostWriteCachePoint[]): HTMLElement | null {
  if (items.length === 0) return null;
  const section = el("div", TOOLTIP_SECTION);
  section.append(el("div", TOOLTIP_SECTION_HEAD, "Write-cache state & policy"));
  for (const item of items) {
    const headText = formatWriteCacheHead(item);
    const detailText = formatWriteCacheDetail(item);
    if (!headText && !detailText) continue;
    const entry = el(
      "div",
      "flex min-w-0 flex-col gap-px py-0.5 [&+&]:border-t [&+&]:border-[color-mix(in_srgb,var(--border)_60%,transparent)]",
    );
    const head = el("div", "flex min-w-0 items-center justify-between gap-2");
    const left = el("div", TOOLTIP_ROW_LEFT);
    const dot = el("span", HOST_DOT);
    dot.style.backgroundColor = `var(${item.colorVar})`;
    left.append(dot, el("span", TOOLTIP_ROW_NAME, item.label));
    head.append(left);
    if (headText) {
      head.append(
        el("strong", "flex-none text-[10.5px] whitespace-nowrap text-ink tabular-nums", headText),
      );
    }
    entry.append(head);
    if (detailText) {
      entry.append(
        el(
          "div",
          "pl-3 text-[10.5px] leading-[1.3] wrap-anywhere whitespace-normal text-ink-secondary tabular-nums",
          detailText,
        ),
      );
    }
    section.append(entry);
  }
  return section.children.length > 1 ? section : null;
}

export function summarizeCpuPowerAt(
  hosts: readonly HostInfo[],
  samplesByHost: ReadonlyMap<string, SampleList>,
  timestamp: number,
  latestPowers?: ReadonlyMap<string, HostPowerStatus>,
): readonly HostCpuPowerPoint[] {
  const out: HostCpuPowerPoint[] = [];
  hosts.forEach((host, index) => {
    const sample = nearestSampleAt(samplesByHost.get(host.id) ?? [], timestamp);
    if (sample === undefined) return;
    const c = sample.diagnostics?.counters;
    const samplePower = sample.power;
    const fallbackPower = latestPowers?.get(host.id);
    const cpuPowerW = c?.cpu_power_w ?? samplePower?.cpu_power_w ?? undefined;
    if (cpuPowerW === undefined) return;
    const cpuCapW =
      c?.cpu_power_cap_w ?? samplePower?.cpu_cap_w ?? fallbackPower?.cpu_cap_w ?? undefined;
    const baselineTdpW =
      samplePower?.cpu_baseline_tdp_w ?? fallbackPower?.cpu_baseline_tdp_w ?? undefined;
    const explicitReduction = samplePower?.tdp_reduction_pct ?? fallbackPower?.tdp_reduction_pct;
    const derivedReduction =
      baselineTdpW !== undefined && baselineTdpW > 0 && cpuCapW !== undefined
        ? Math.round(((baselineTdpW - cpuCapW) / baselineTdpW) * 1000) / 10
        : undefined;
    const tdpReductionPct = explicitReduction ?? derivedReduction;
    const chassisPowerW = c?.chassis_power_w ?? samplePower?.chassis_power_w ?? undefined;
    const avgFreqMhz = c?.cpu_freq_avg_mhz ?? samplePower?.avg_freq_mhz ?? undefined;
    const profile = samplePower?.profile ?? fallbackPower?.profile;
    out.push({
      hostId: host.id,
      label: host.label,
      colorVar: seriesColorVar(index),
      cpuPowerW,
      ...(cpuCapW === undefined ? {} : { cpuCapW }),
      ...(baselineTdpW === undefined ? {} : { baselineTdpW }),
      ...(tdpReductionPct === undefined ? {} : { tdpReductionPct }),
      ...(chassisPowerW === undefined ? {} : { chassisPowerW }),
      ...(avgFreqMhz === undefined ? {} : { avgFreqMhz }),
      ...(profile === undefined ? {} : { profile }),
    });
  });
  return out;
}

export function formatCpuPowerHead(item: HostCpuPowerPoint): string {
  if (item.cpuCapW !== undefined && item.baselineTdpW !== undefined) {
    return `${watts(item.cpuPowerW)} / ${watts(item.cpuCapW)} cap (TDP ${watts(item.baselineTdpW)})`;
  }
  if (item.cpuCapW !== undefined) {
    return `${watts(item.cpuPowerW)} / ${watts(item.cpuCapW)} cap`;
  }
  return watts(item.cpuPowerW);
}

export function formatCpuPowerDetail(item: HostCpuPowerPoint): string {
  const parts: string[] = [];
  if (item.profile !== undefined) parts.push(item.profile);
  if (item.tdpReductionPct !== undefined && item.tdpReductionPct > 0) {
    parts.push(`-${pct(item.tdpReductionPct)} TDP`);
  }
  if (item.avgFreqMhz !== undefined) parts.push(`avg ${mhz(item.avgFreqMhz)}`);
  if (item.chassisPowerW !== undefined) parts.push(`chassis ${watts(item.chassisPowerW)}`);
  return parts.join(" · ");
}

export function buildCpuPowerTooltip(items: readonly HostCpuPowerPoint[]): HTMLElement | null {
  if (items.length === 0) return null;
  const section = el("div", TOOLTIP_SECTION);
  section.append(el("div", TOOLTIP_SECTION_HEAD, "Power cap, clock & chassis draw"));
  for (const item of items) {
    const headText = formatCpuPowerHead(item);
    const detailText = formatCpuPowerDetail(item);
    const entry = el(
      "div",
      "flex min-w-0 flex-col gap-px py-0.5 [&+&]:border-t [&+&]:border-[color-mix(in_srgb,var(--border)_60%,transparent)]",
    );
    const head = el("div", "flex min-w-0 items-center justify-between gap-2");
    const left = el("div", TOOLTIP_ROW_LEFT);
    const dot = el("span", HOST_DOT);
    dot.style.backgroundColor = `var(${item.colorVar})`;
    left.append(dot, el("span", TOOLTIP_ROW_NAME, item.label));
    head.append(left);
    head.append(
      el("strong", "flex-none text-[10.5px] whitespace-nowrap text-ink tabular-nums", headText),
    );
    entry.append(head);
    if (detailText) {
      entry.append(
        el(
          "div",
          "pl-3 text-[10.5px] leading-[1.3] wrap-anywhere whitespace-normal text-ink-secondary tabular-nums",
          detailText,
        ),
      );
    }
    section.append(entry);
  }
  return section.children.length > 1 ? section : null;
}
