// The typed-array columns behind one host's history (#230): a fixed-capacity ring.
//
// `Float64Array` holds timestamps, byte counts and uptime; `Float32Array` holds rates,
// percentages, diagnostic scalars (one column per `DiagMetricId`, made when a host first
// reports it) and per-device values, with NaN for "not reported". Events that most samples
// do not carry sit in sparse maps keyed by a row's sequence number. telemetry-store.ts is
// the API the views use; this module and its two neighbours only move values.

import {
  DEVICE_KEYS,
  DIAGNOSTIC_KEYS,
  VM_KEYS,
  type DeviceField,
  type DiagnosticField,
  type IoStalls,
  type NetworkResource,
  type StackStalls,
} from "./api";
import { DiagMetricId } from "./generated/telemetry_pb";

/** Seconds of history a host keeps; the server's `HISTORY_MAX_S`. */
export const HISTORY_MAX_S = 2 * 60 * 60;
/** Rows a ring may grow to: one sample a second for the whole retention. */
export const MAX_CAPACITY = HISTORY_MAX_S;
/** Spare rows a new ring starts with, so sampling jitter does not regrow it. */
export const HEADROOM = 64;

export type VmField = (typeof VM_KEYS)[number];

export const CORE32 = [
  "cpu_pct",
  "cpu_count",
  "load1",
  "load5",
  "load15",
  "net_rx_bps",
  "net_tx_bps",
  "disk_read_bps",
  "disk_write_bps",
] as const;
export const CORE64 = [
  "mem_total_bytes",
  "mem_used_bytes",
  "swap_total_bytes",
  "swap_used_bytes",
  "uptime_s",
] as const;
export type Core32 = (typeof CORE32)[number];
export type Core64 = (typeof CORE64)[number];

const WIDE = new Set<string>(CORE64);

export function isCore64(name: string): name is Core64 {
  return WIDE.has(name);
}

// `DiagMetricId` names a flat counter by its upper-case name (`CPU_ON_PCT`) and a `vm`
// value by `VM_` and its upper-case name (`VM_DIRTY_BYTES`).
const IDS_BY_NAME: ReadonlyMap<string, number> = new Map(
  Object.entries(DiagMetricId).map(([name, id]) => [name.toLowerCase(), id]),
);

function metricIds<K extends string>(
  fields: readonly K[],
  prefix: string,
): readonly (readonly [K, number])[] {
  return fields.map((field) => {
    const id = IDS_BY_NAME.get(prefix + field);
    if (id === undefined) throw new Error(`telemetry.proto has no DiagMetricId for ${field}`);
    return [field, id] as const;
  });
}

/** The `DiagMetricId` of every flat diagnostic counter of the JSON API. */
export const COUNTER_IDS = metricIds<DiagnosticField>(DIAGNOSTIC_KEYS, "");
/** The `DiagMetricId` of every numeric `vm` diagnostic of the JSON API. */
export const VM_IDS = metricIds<VmField>(VM_KEYS, "vm_");
const COUNTER_ID: ReadonlyMap<string, number> = new Map(COUNTER_IDS);
const VM_ID: ReadonlyMap<string, number> = new Map(VM_IDS);

/** The `DiagMetricId` of a flat diagnostic counter: `cpu_on_pct` is `CPU_ON_PCT`. */
export function counterMetricId(field: DiagnosticField): number {
  return COUNTER_ID.get(field) ?? DiagMetricId.UNSPECIFIED;
}

/** The `DiagMetricId` of a `vm` diagnostic: `dirty_bytes` is `VM_DIRTY_BYTES`. */
export function vmMetricId(field: VmField): number {
  return VM_ID.get(field) ?? DiagMetricId.UNSPECIFIED;
}

export const NO_RESOURCES: readonly NetworkResource[] = [];

export interface DeviceColumns {
  isVirtual: boolean;
  readonly columns: Map<DeviceField, Float32Array>;
}

function nanColumn(capacity: number): Float32Array {
  return new Float32Array(capacity).fill(Number.NaN);
}

/** `column`'s rows, oldest first, at the start of `next`. */
function unrolled<T extends Float32Array | Float64Array>(
  column: T,
  next: T,
  head: number,
  length: number,
): T {
  const tail = Math.min(length, column.length - head);
  next.set(column.subarray(head, head + tail), 0);
  next.set(column.subarray(0, length - tail), tail);
  return next;
}

function core32(capacity: number): Record<Core32, Float32Array> {
  return {
    cpu_pct: new Float32Array(capacity),
    cpu_count: new Float32Array(capacity),
    load1: new Float32Array(capacity),
    load5: new Float32Array(capacity),
    load15: new Float32Array(capacity),
    net_rx_bps: new Float32Array(capacity),
    net_tx_bps: new Float32Array(capacity),
    disk_read_bps: new Float32Array(capacity),
    disk_write_bps: new Float32Array(capacity),
  };
}

function core64(capacity: number): Record<Core64, Float64Array> {
  return {
    mem_total_bytes: new Float64Array(capacity),
    mem_used_bytes: new Float64Array(capacity),
    swap_total_bytes: new Float64Array(capacity),
    swap_used_bytes: new Float64Array(capacity),
    uptime_s: new Float64Array(capacity),
  };
}

/**
 * A ring of rows stored as columns. Row `index` (0 is the oldest) lives in slot
 * `slot(index)` of every column, and `first + index` is its sequence number: it grows by
 * one per evicted row, so it names a row for as long as the ring lives.
 */
export class ColumnRing {
  capacity: number;
  head = 0;
  count = 0;
  first = 0;
  ts: Float64Array;
  core32: Record<Core32, Float32Array>;
  core64: Record<Core64, Float64Array>;
  readonly diag = new Map<number, Float32Array>();
  readonly devices = new Map<string, DeviceColumns>();
  readonly ioStalls = new Map<number, IoStalls>();
  readonly stackStalls = new Map<number, StackStalls>();
  readonly net = new Map<number, readonly NetworkResource[]>();

  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.min(MAX_CAPACITY, Math.ceil(capacity)));
    this.ts = new Float64Array(this.capacity);
    this.core32 = core32(this.capacity);
    this.core64 = core64(this.capacity);
  }

  slot(index: number): number {
    return (this.head + index) % this.capacity;
  }

  inside(index: number): boolean {
    return Number.isInteger(index) && index >= 0 && index < this.count;
  }

  /** Bytes held by the typed arrays. */
  get byteLength(): number {
    let total = this.ts.byteLength;
    for (const field of CORE32) total += this.core32[field].byteLength;
    for (const field of CORE64) total += this.core64[field].byteLength;
    for (const column of this.diag.values()) total += column.byteLength;
    for (const device of this.devices.values()) {
      for (const column of device.columns.values()) total += column.byteLength;
    }
    return total;
  }

  diagColumn(id: number): Float32Array {
    let column = this.diag.get(id);
    if (column === undefined) {
      column = nanColumn(this.capacity);
      this.diag.set(id, column);
    }
    return column;
  }

  device(name: string): DeviceColumns {
    let device = this.devices.get(name);
    if (device === undefined) {
      device = { isVirtual: false, columns: new Map() };
      this.devices.set(name, device);
    }
    return device;
  }

  deviceColumn(device: DeviceColumns, field: DeviceField): Float32Array {
    let column = device.columns.get(field);
    if (column === undefined) {
      column = nanColumn(this.capacity);
      device.columns.set(field, column);
    }
    return column;
  }

  /** Whether `device` reported any value in `slot`. */
  devicePresent(device: DeviceColumns, slot: number): boolean {
    for (const column of device.columns.values()) {
      if (!Number.isNaN(column[slot] ?? Number.NaN)) return true;
    }
    return false;
  }

  /** Mark every sparse column of `slot` as "not reported": it may hold an evicted row. */
  blank(slot: number): void {
    for (const column of this.diag.values()) column[slot] = Number.NaN;
    for (const device of this.devices.values()) {
      for (const column of device.columns.values()) column[slot] = Number.NaN;
    }
  }

  /** Drop the oldest row. Nothing moves: the ring's head steps over it. */
  evictFirst(): void {
    this.ioStalls.delete(this.first);
    this.stackStalls.delete(this.first);
    this.net.delete(this.first);
    this.head = (this.head + 1) % this.capacity;
    this.first += 1;
    this.count -= 1;
  }

  /** The slot for one more row, after evicting the oldest row or growing when full. */
  claimSlot(): number {
    if (this.count === this.capacity) {
      if (this.capacity >= MAX_CAPACITY) this.evictFirst();
      else this.grow();
    }
    return this.slot(this.count);
  }

  private grow(): void {
    const next = Math.min(MAX_CAPACITY, Math.max(this.capacity + HEADROOM, this.capacity * 2));
    const { head, count } = this;
    this.ts = unrolled(this.ts, new Float64Array(next), head, count);
    for (const field of CORE32) {
      this.core32[field] = unrolled(this.core32[field], new Float32Array(next), head, count);
    }
    for (const field of CORE64) {
      this.core64[field] = unrolled(this.core64[field], new Float64Array(next), head, count);
    }
    for (const [id, column] of this.diag) {
      this.diag.set(id, unrolled(column, nanColumn(next), head, count));
    }
    for (const device of this.devices.values()) {
      for (const [field, column] of device.columns) {
        device.columns.set(field, unrolled(column, nanColumn(next), head, count));
      }
    }
    this.head = 0;
    this.capacity = next;
  }
}

export { DEVICE_KEYS };
