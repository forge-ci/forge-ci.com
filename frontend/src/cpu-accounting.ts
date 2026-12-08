import type { HostInfo, Sample } from "./api";
import {
  HOST_DOT,
  TOOLTIP_ROW,
  TOOLTIP_ROW_LEFT,
  TOOLTIP_ROW_NAME,
  TOOLTIP_SECTION,
  TOOLTIP_SECTION_HEAD,
} from "./chart-tooltip";
import { celsius, pct, ratio } from "./format";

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

/** Nearest sample for one host within ``maxGapS`` seconds of ``timestamp`` (O(log N) binary search). */
export function nearestSampleAt(
  list: readonly Sample[],
  timestamp: number,
  maxGapS: number = NEAREST_SAMPLE_MAX_GAP_S,
): Sample | undefined {
  if (list.length === 0) return undefined;
  let lo = 0;
  let hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const item = list[mid];
    if (item !== undefined && item.ts < timestamp) lo = mid + 1;
    else hi = mid;
  }
  const prev = list[lo - 1];
  const curr = list[lo];
  let best: Sample | undefined;
  let bestDelta = maxGapS;
  if (prev !== undefined) {
    const dPrev = Math.abs(prev.ts - timestamp);
    if (dPrev <= bestDelta) {
      best = prev;
      bestDelta = dPrev;
    }
  }
  if (curr !== undefined) {
    const dCurr = Math.abs(curr.ts - timestamp);
    if (dCurr <= bestDelta) {
      best = curr;
    }
  }
  return best;
}

export function summarizeCpuAccountingAt(
  hosts: readonly HostInfo[],
  samplesByHost: ReadonlyMap<string, readonly Sample[]>,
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
      colorVar: `--series-${String(index + 1)}`,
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
  samplesByHost: ReadonlyMap<string, readonly Sample[]>,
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
      colorVar: `--series-${String(index + 1)}`,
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
  samplesByHost: ReadonlyMap<string, readonly Sample[]>,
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
      colorVar: `--series-${String(index + 1)}`,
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
