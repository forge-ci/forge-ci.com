// What a host card and its table row show, derived from the latest sample.
import type { HostInfo, Sample } from "../../api";
import { celsius, duration, gib, pct, rate, ratio } from "../../format";
import type { Hardware } from "../../hardware";
import type { HostTelemetrySnapshot } from "../../host-telemetry";
import { formatRelativeAge } from "../../time";

/** A host counts as live while its last sample is at most this old. */
export const ONLINE_AFTER_S = 20;

export interface HostStatusView {
  readonly kind: "live" | "stale" | "none";
  readonly text: string;
}

export function hostStatus(last: Sample | undefined, now: number): HostStatusView {
  if (last === undefined) return { kind: "none", text: "No data yet" };
  const age = now - last.ts;
  if (age <= ONLINE_AFTER_S) return { kind: "live", text: "Live" };
  return { kind: "stale", text: `Silent for ${duration(age)}` };
}

export interface HostView {
  readonly info: HostInfo;
  readonly latest: Sample | undefined;
  readonly hardware: Hardware | undefined;
  readonly telemetry: HostTelemetrySnapshot;
}

export interface TileView {
  readonly label: string;
  readonly value: string;
  readonly detail?: string;
}

export function hostTiles(s: Sample): TileView[] {
  const counters = s.diagnostics?.counters;
  const cpu = [`${String(s.cpu_count)} cores`];
  if (counters?.cpu_max_core_pct !== undefined) cpu.push(`peak ${pct(counters.cpu_max_core_pct)}`);
  if (counters?.cpu_temp_max_c !== undefined) cpu.push(celsius(counters.cpu_temp_max_c));
  return [
    { label: "CPU", value: pct(s.cpu_pct), detail: cpu.join(" · ") },
    {
      label: "Memory",
      value: pct((100 * s.mem_used_bytes) / s.mem_total_bytes),
      detail: `${gib(s.mem_used_bytes)} of ${gib(s.mem_total_bytes)}`,
    },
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
  ];
}

export const TABLE_COLUMNS = [
  "Host",
  "CPU",
  "Memory",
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
  if (s === undefined) return ["—", "—", "—", "—", "—", "—", "—", "—", "never"];
  return [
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
}
