// The series of the CPU and stall chart: a label and the CSS variable of its color.
import type { DiagnosticField, VmDiagnostics } from "./api";
import { bytes, pct } from "./format";

export const cpuLayers = [
  ["User", "cpu_user_pct", "--series-1"],
  ["System", "cpu_system_pct", "--series-2"],
  ["I/O wait", "cpu_iowait_pct", "--warning"],
  ["Steal", "cpu_steal_pct", "--stage-publish"],
  ["Idle", "cpu_idle_pct", "--axis"],
] as const satisfies readonly (readonly [string, DiagnosticField, string])[];

export const stallLabels = [
  ["fsync", "--danger"],
  ["syncfs", "--series-3"],
  ["Btrfs transaction", "--stage-publish"],
  ["Btrfs metadata", "--stage-prepare"],
  ["XFS metadata / dquot / log", "--warning"],
  ["Writeback throttle", "--stage-lock"],
  ["Discard / TRIM", "--stage-post"],
  ["Direct I/O / writeback", "--series-1"],
  ["Page fault / read", "--text-muted"],
  ["Other", "--axis"],
] as const;

export const overlays = {
  disk_flush_await_ms: ["Physical flush latency", "ms"],
  disk_flush_iops: ["Physical flush rate", "f/s"],
  disk_max_queue_depth: ["Max physical queue depth", "requests"],
} as const;
export type Overlay = keyof typeof overlays;
export type Layers = readonly (readonly [string, string])[];

export function parseOverlay(value: string): Overlay {
  if (value === "disk_flush_iops" || value === "disk_max_queue_depth") return value;
  return "disk_flush_await_ms";
}

export function vmStallReadoutParts(vm: VmDiagnostics | undefined): string[] {
  const parts: string[] = [];
  if (vm?.write_cache_util_pct !== undefined) {
    parts.push(`Write cache ${pct(vm.write_cache_util_pct)}`);
  }
  if (vm?.dirty_background_limit_bytes !== undefined) {
    parts.push(`bg limit ${bytes(vm.dirty_background_limit_bytes)}`);
  }
  if (vm?.write_cancel_pct !== undefined) {
    parts.push(`Write cancel ${pct(vm.write_cancel_pct)}`);
  }
  return parts;
}
