// What a host card and its table row show, derived from the latest sample.
import type { HostInfo, HostPowerStatus, Sample } from "../../api";
import { celsius, duration, gib, pct, rate, ratio, watts } from "../../format";
import type { Hardware } from "../../hardware";
import type { HostTelemetrySnapshot } from "../../host-telemetry";
import {
  isScheduledDraining,
  isScheduledOffNow,
  type HostOperatingHours,
} from "../../operating-hours";
import { formatRelativeAge } from "../../time";
import { powerProfileLabel } from "./telemetry-model";

/** A host counts as live while its last sample is at most this old. */
export const ONLINE_AFTER_S = 20;

export interface HostStatusView {
  readonly kind: "live" | "stale" | "none";
  readonly text: string;
}

export function hostStatus(
  last: Sample | undefined,
  now: number,
  operatingHours?: HostOperatingHours,
): HostStatusView {
  if (last === undefined) {
    if (isScheduledOffNow(operatingHours)) return { kind: "none", text: "Scheduled off" };
    return { kind: "none", text: "No data yet" };
  }
  const age = now - last.ts;
  if (age <= ONLINE_AFTER_S) {
    if (isScheduledDraining(operatingHours)) return { kind: "live", text: "Scheduled drain" };
    return { kind: "live", text: "Live" };
  }
  if (isScheduledOffNow(operatingHours)) return { kind: "none", text: "Scheduled off" };
  return { kind: "stale", text: `Silent for ${duration(age)}` };
}

export interface HostView {
  readonly info: HostInfo;
  readonly latest: Sample | undefined;
  readonly hardware: Hardware | undefined;
  readonly telemetry: HostTelemetrySnapshot;
  readonly operatingHours?: HostOperatingHours;
}

export interface TileView {
  readonly label: string;
  readonly value: string;
  readonly detail?: string;
}

interface WriteCacheSummary {
  readonly utilPct?: number;
  readonly cacheBytes?: number;
  readonly limitBytes?: number;
  readonly limitRamPct?: number;
  readonly dirtyMode?: "ratio" | "bytes";
  readonly dirtyRatio?: number;
}

function resolveWriteCacheBytes(
  vm: NonNullable<NonNullable<Sample["diagnostics"]>["vm"]>,
): number | undefined {
  if (vm.write_cache_bytes !== undefined) return vm.write_cache_bytes;
  if (vm.dirty_bytes === undefined) return undefined;
  return vm.dirty_bytes + (vm.writeback_bytes ?? 0);
}

function resolveWriteCacheUtilPct(
  vm: NonNullable<NonNullable<Sample["diagnostics"]>["vm"]>,
  cacheBytes: number | undefined,
): number | undefined {
  if (vm.write_cache_util_pct !== undefined) return vm.write_cache_util_pct;
  if (cacheBytes !== undefined && vm.dirty_limit_bytes !== undefined && vm.dirty_limit_bytes > 0) {
    return Math.min(100, (100 * cacheBytes) / vm.dirty_limit_bytes);
  }
  return vm.dirty_limit_pct;
}

function resolveDirtyLimitRamPct(
  vm: NonNullable<NonNullable<Sample["diagnostics"]>["vm"]>,
  memTotalBytes: number,
): number | undefined {
  if (vm.dirty_limit_ram_pct !== undefined) return vm.dirty_limit_ram_pct;
  if (vm.dirty_limit_bytes === undefined || memTotalBytes <= 0) return undefined;
  return Math.min(100, (100 * vm.dirty_limit_bytes) / memTotalBytes);
}

function summarizeWriteCache(s: Sample): WriteCacheSummary {
  const vm = s.diagnostics?.vm;
  if (vm === undefined) return {};
  const cacheBytes = resolveWriteCacheBytes(vm);
  const utilPct = resolveWriteCacheUtilPct(vm, cacheBytes);
  const limitRamPct = resolveDirtyLimitRamPct(vm, s.mem_total_bytes);
  return {
    ...(utilPct === undefined ? {} : { utilPct }),
    ...(cacheBytes === undefined ? {} : { cacheBytes }),
    ...(vm.dirty_limit_bytes === undefined ? {} : { limitBytes: vm.dirty_limit_bytes }),
    ...(limitRamPct === undefined ? {} : { limitRamPct }),
    ...(vm.dirty_mode === undefined ? {} : { dirtyMode: vm.dirty_mode }),
    ...(vm.dirty_ratio === undefined ? {} : { dirtyRatio: vm.dirty_ratio }),
  };
}

function writeCacheTile(s: Sample): TileView {
  const wc = summarizeWriteCache(s);
  const detailParts: string[] = [];
  if (wc.cacheBytes !== undefined && wc.limitBytes !== undefined) {
    detailParts.push(`${gib(wc.cacheBytes)} / ${gib(wc.limitBytes)}`);
  } else if (wc.cacheBytes !== undefined) {
    detailParts.push(gib(wc.cacheBytes));
  }
  const modeLabel =
    wc.dirtyMode === "ratio"
      ? wc.dirtyRatio !== undefined
        ? `${String(wc.dirtyRatio)}% ratio`
        : "ratio"
      : wc.dirtyMode === "bytes"
        ? "fixed"
        : undefined;
  if (modeLabel !== undefined && wc.limitRamPct !== undefined) {
    detailParts.push(`${modeLabel} (${pct(wc.limitRamPct)} RAM)`);
  } else if (modeLabel !== undefined) {
    detailParts.push(modeLabel);
  } else if (wc.limitRamPct !== undefined) {
    detailParts.push(`${pct(wc.limitRamPct)} RAM`);
  }
  return {
    label: "Write cache",
    value: wc.utilPct === undefined ? "—" : pct(wc.utilPct),
    ...(detailParts.length > 0 ? { detail: detailParts.join(" · ") } : {}),
  };
}

function writeCacheCell(s: Sample): string {
  const wc = summarizeWriteCache(s);
  if (wc.utilPct === undefined) return "—";
  if (wc.cacheBytes !== undefined && wc.limitBytes !== undefined) {
    return `${pct(wc.utilPct)} (${gib(wc.cacheBytes)} / ${gib(wc.limitBytes)})`;
  }
  return pct(wc.utilPct);
}

function powerCapDetail(capW: number, reduction: number | null | undefined): string {
  const suffix =
    reduction !== undefined && reduction !== null && reduction > 0
      ? ` (-${String(Math.round(reduction))}%)`
      : "";
  return `${watts(capW)} cap${suffix}`;
}

function powerTile(s: Sample, power?: HostPowerStatus): TileView | undefined {
  const effective = power ?? s.power;
  const cpuPowerW = effective?.cpu_power_w ?? s.diagnostics?.counters.cpu_power_w;
  if (effective === undefined && cpuPowerW === undefined) return undefined;
  const detailParts: string[] = [];
  if (effective !== undefined) detailParts.push(powerProfileLabel(effective.profile));
  const capW = effective?.cpu_cap_w ?? s.diagnostics?.counters.cpu_power_cap_w;
  if (capW !== undefined) detailParts.push(powerCapDetail(capW, effective?.tdp_reduction_pct));
  return {
    label: "Power",
    value: cpuPowerW === undefined ? "—" : watts(cpuPowerW),
    ...(detailParts.length > 0 ? { detail: detailParts.join(" · ") } : {}),
  };
}

export function hostTiles(s: Sample, power?: HostPowerStatus): TileView[] {
  const counters = s.diagnostics?.counters;
  const cpu = [`${String(s.cpu_count)} cores`];
  if (counters?.cpu_max_core_pct !== undefined) cpu.push(`peak ${pct(counters.cpu_max_core_pct)}`);
  if (counters?.cpu_temp_max_c !== undefined) cpu.push(celsius(counters.cpu_temp_max_c));
  const powerEntry = powerTile(s, power);
  return [
    { label: "CPU", value: pct(s.cpu_pct), detail: cpu.join(" · ") },
    {
      label: "Memory",
      value: pct((100 * s.mem_used_bytes) / s.mem_total_bytes),
      detail: `${gib(s.mem_used_bytes)} of ${gib(s.mem_total_bytes)}`,
    },
    writeCacheTile(s),
    {
      label: "Load (1m)",
      value: s.load1.toFixed(1),
      detail: `${ratio(s.load1 / s.cpu_count)} per core`,
    },
    {
      label: "Network",
      value: rate(s.net_rx_bps + s.net_tx_bps),
      detail: `in ${rate(s.net_rx_bps)}`,
    },
    {
      label: "Disk",
      value: rate(s.disk_read_bps + s.disk_write_bps),
      detail: `write ${rate(s.disk_write_bps)}`,
    },
    { label: "Uptime", value: duration(s.uptime_s) },
    ...(powerEntry === undefined ? [] : [powerEntry]),
  ];
}

export const TABLE_COLUMNS = [
  "Host",
  "CPU",
  "Memory",
  "Write cache",
  "Load (1m)",
  "Network in",
  "Network out",
  "Disk read",
  "Disk write",
  "Uptime",
  "Last sample",
] as const;

/** The cells after the host name, in `TABLE_COLUMNS` order. */
export function tableCells(s: Sample | undefined, now: number): string[] {
  if (s === undefined) return ["—", "—", "—", "—", "—", "—", "—", "—", "—", "never"];
  return [
    pct(s.cpu_pct),
    `${gib(s.mem_used_bytes)} / ${gib(s.mem_total_bytes)}`,
    writeCacheCell(s),
    s.load1.toFixed(2),
    rate(s.net_rx_bps),
    rate(s.net_tx_bps),
    rate(s.disk_read_bps),
    rate(s.disk_write_bps),
    duration(s.uptime_s),
    formatRelativeAge(now - s.ts),
  ];
}
