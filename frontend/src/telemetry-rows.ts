// Rows of a `ColumnRing` as `Sample` objects, and back (#230). A row object exists only
// while a view asks for one: the ring itself never keeps them.

import type {
  DeviceField,
  DeviceValues,
  DiagnosticField,
  Diagnostics,
  Sample,
  VmDiagnostics,
} from "./api";
import { DiagMetricId, DirtyMode } from "./generated/telemetry_pb";
import {
  CORE32,
  CORE64,
  COUNTER_IDS,
  DEVICE_KEYS,
  NO_RESOURCES,
  VM_IDS,
  type ColumnRing,
  type VmField,
} from "./telemetry-columns";

/** The reported values of `ids` in `slot`, by field name; a NaN is left out. */
function reported<K extends string>(
  ring: ColumnRing,
  ids: readonly (readonly [K, number])[],
  slot: number,
): Partial<Record<K, number>> {
  const out: Partial<Record<K, number>> = {};
  for (const [field, id] of ids) {
    const value = ring.diag.get(id)?.[slot];
    if (value !== undefined && !Number.isNaN(value)) out[field] = value;
  }
  return out;
}

function vmAt(ring: ColumnRing, slot: number): VmDiagnostics | undefined {
  const numbers: Partial<Record<VmField, number>> = reported(ring, VM_IDS, slot);
  const mode = ring.diag.get(DiagMetricId.VM_DIRTY_MODE)?.[slot];
  if (mode === DirtyMode.BYTES) return { ...numbers, dirty_mode: "bytes" };
  if (mode === DirtyMode.RATIO) return { ...numbers, dirty_mode: "ratio" };
  return Object.keys(numbers).length === 0 ? undefined : numbers;
}

function devicesAt(ring: ColumnRing, slot: number): Map<string, DeviceValues> {
  const devices = new Map<string, DeviceValues>();
  for (const [name, device] of ring.devices) {
    if (!ring.devicePresent(device, slot)) continue;
    const values: Partial<Record<DeviceField, number>> = {};
    for (const [field, column] of device.columns) {
      const value = column[slot];
      if (value !== undefined && !Number.isNaN(value)) values[field] = value;
    }
    devices.set(name, { ...values, isVirtual: device.isVirtual });
  }
  return devices;
}

/** `diagnostics` of row `row`, or undefined when the row reported none. */
function diagnosticsAt(ring: ColumnRing, row: number, slot: number): Diagnostics | undefined {
  const seq = ring.first + row;
  const counters: Partial<Record<DiagnosticField, number>> = reported(ring, COUNTER_IDS, slot);
  const sparse = {
    netResources: ring.net.get(seq),
    vm: vmAt(ring, slot),
    ioStalls: ring.ioStalls.get(seq),
    stackStalls: ring.stackStalls.get(seq),
  };
  const devices = devicesAt(ring, slot);
  const present = Object.entries(sparse).filter(([, value]) => value !== undefined);
  if (Object.keys(counters).length === 0 && devices.size === 0 && present.length === 0) {
    return undefined;
  }
  return { counters, devices, ...Object.fromEntries(present) };
}

function cell(column: Float32Array | Float64Array, slot: number): number {
  return column[slot] ?? 0;
}

/** Row `row` of the ring as a `Sample`. The caller checks that the row exists. */
export function readRow(ring: ColumnRing, row: number): Sample {
  const slot = ring.slot(row);
  const { core32, core64 } = ring;
  const sample: Sample = {
    ts: cell(ring.ts, slot),
    cpu_pct: cell(core32.cpu_pct, slot),
    cpu_count: cell(core32.cpu_count, slot),
    load1: cell(core32.load1, slot),
    load5: cell(core32.load5, slot),
    load15: cell(core32.load15, slot),
    mem_total_bytes: cell(core64.mem_total_bytes, slot),
    mem_used_bytes: cell(core64.mem_used_bytes, slot),
    swap_total_bytes: cell(core64.swap_total_bytes, slot),
    swap_used_bytes: cell(core64.swap_used_bytes, slot),
    net_rx_bps: cell(core32.net_rx_bps, slot),
    net_tx_bps: cell(core32.net_tx_bps, slot),
    disk_read_bps: cell(core32.disk_read_bps, slot),
    disk_write_bps: cell(core32.disk_write_bps, slot),
    uptime_s: cell(core64.uptime_s, slot),
  };
  const diagnostics = diagnosticsAt(ring, row, slot);
  return diagnostics === undefined ? sample : { ...sample, diagnostics };
}

function writeVm(ring: ColumnRing, vm: VmDiagnostics, slot: number): void {
  for (const [field, id] of VM_IDS) {
    const value = vm[field];
    if (value !== undefined) ring.diagColumn(id)[slot] = value;
  }
  if (vm.dirty_mode !== undefined) {
    ring.diagColumn(DiagMetricId.VM_DIRTY_MODE)[slot] =
      vm.dirty_mode === "bytes" ? DirtyMode.BYTES : DirtyMode.RATIO;
  }
}

function writeDevices(ring: ColumnRing, devices: Diagnostics["devices"], slot: number): void {
  for (const [name, values] of devices) {
    const device = ring.device(name);
    if (values.isVirtual !== undefined) device.isVirtual = values.isVirtual;
    for (const field of DEVICE_KEYS) {
      const value = values[field];
      if (value !== undefined) ring.deviceColumn(device, field)[slot] = value;
    }
  }
}

function writeDiagnostics(ring: ColumnRing, diagnostics: Diagnostics, slot: number): void {
  const seq = ring.first + ring.count;
  for (const [field, id] of COUNTER_IDS) {
    const value = diagnostics.counters[field];
    if (value !== undefined) ring.diagColumn(id)[slot] = value;
  }
  if (diagnostics.vm !== undefined) writeVm(ring, diagnostics.vm, slot);
  writeDevices(ring, diagnostics.devices, slot);
  if (diagnostics.ioStalls !== undefined) ring.ioStalls.set(seq, diagnostics.ioStalls);
  if (diagnostics.stackStalls !== undefined) ring.stackStalls.set(seq, diagnostics.stackStalls);
  const resources = diagnostics.netResources;
  if (resources !== undefined) ring.net.set(seq, resources.length === 0 ? NO_RESOURCES : resources);
}

/** Add `sample` as the newest row. The caller checks that it is newer than the last one. */
export function writeRow(ring: ColumnRing, sample: Sample): void {
  const slot = ring.claimSlot();
  ring.ts[slot] = sample.ts;
  for (const field of CORE32) ring.core32[field][slot] = sample[field];
  for (const field of CORE64) ring.core64[field][slot] = sample[field];
  ring.blank(slot);
  if (sample.diagnostics !== undefined) writeDiagnostics(ring, sample.diagnostics, slot);
  ring.count += 1;
}
