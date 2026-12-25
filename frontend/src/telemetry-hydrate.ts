// A `/api/v2/history` host series copied into a `ColumnRing` (#230): column to column, with
// no row object in between.

import type { DeviceField } from "./api";
import type { DeviceColumnSeries, HostColumnSeries } from "./generated/telemetry_pb";
import { ioStallsFromProto, networkResource, stackStallsFromProto } from "./telemetry-codec";
import { ColumnRing, HEADROOM, MAX_CAPACITY, NO_RESOURCES } from "./telemetry-columns";

/** A history payload whose columns do not describe one rectangular series. */
export class TelemetryDecodeError extends Error {
  override name = "TelemetryDecodeError";
}

const DEVICE_COLUMNS = [
  ["busy_pct", "busyPct"],
  ["queue_depth", "queueDepth"],
  ["await_ms", "awaitMs"],
  ["read_bps", "readBps"],
  ["write_bps", "writeBps"],
  ["read_iops", "readIops"],
  ["write_iops", "writeIops"],
  ["read_await_ms", "readAwaitMs"],
  ["write_await_ms", "writeAwaitMs"],
  ["flush_iops", "flushIops"],
  ["flush_await_ms", "flushAwaitMs"],
  ["discard_iops", "discardIops"],
  ["discard_bps", "discardBps"],
  ["discard_await_ms", "discardAwaitMs"],
  ["in_flight", "inFlight"],
] as const satisfies readonly (readonly [DeviceField, keyof DeviceColumnSeries])[];

/** The delta-encoded timestamps of a series, in Unix seconds. */
function decodeTimestamps(message: HostColumnSeries): Float64Array {
  const stamps = new Float64Array(message.tsDeltaMs.length);
  let stampMs = Number(message.baseTsMs);
  let previous = -Infinity;
  message.tsDeltaMs.forEach((delta, i) => {
    stampMs += Number(delta);
    if (stampMs <= previous) throw new TelemetryDecodeError("history timestamps do not increase");
    previous = stampMs;
    stamps[i] = stampMs / 1000;
  });
  return stamps;
}

/** Copies the rows from `from` on of a wire column into a typed array. */
type Copy = (
  target: Float32Array | Float64Array,
  source: readonly (number | bigint)[],
  what: string,
) => void;

function copier(rows: number, from: number): Copy {
  return (target, source, what) => {
    if (source.length !== rows) {
      throw new TelemetryDecodeError(
        `history column ${what}: ${String(source.length)} values for ${String(rows)} rows`,
      );
    }
    for (let i = from; i < rows; i += 1) target[i - from] = Number(source[i]);
  };
}

function copyCore(ring: ColumnRing, message: HostColumnSeries, copy: Copy): void {
  copy(ring.core32.cpu_pct, message.cpuPct, "cpu_pct");
  copy(ring.core32.cpu_count, message.cpuCount, "cpu_count");
  copy(ring.core32.load1, message.load1, "load1");
  copy(ring.core32.load5, message.load5, "load5");
  copy(ring.core32.load15, message.load15, "load15");
  copy(ring.core32.net_rx_bps, message.netRxBps, "net_rx_bps");
  copy(ring.core32.net_tx_bps, message.netTxBps, "net_tx_bps");
  copy(ring.core32.disk_read_bps, message.diskReadBps, "disk_read_bps");
  copy(ring.core32.disk_write_bps, message.diskWriteBps, "disk_write_bps");
  copy(ring.core64.mem_total_bytes, message.memTotalBytes, "mem_total_bytes");
  copy(ring.core64.mem_used_bytes, message.memUsedBytes, "mem_used_bytes");
  copy(ring.core64.swap_total_bytes, message.swapTotalBytes, "swap_total_bytes");
  copy(ring.core64.swap_used_bytes, message.swapUsedBytes, "swap_used_bytes");
  copy(ring.core64.uptime_s, message.uptimeS, "uptime_s");
}

function copyDevices(
  ring: ColumnRing,
  message: HostColumnSeries,
  strings: readonly string[],
  copy: Copy,
): void {
  for (const series of message.devices) {
    const name = strings[series.device];
    if (name === undefined) throw new TelemetryDecodeError("history device name is missing");
    const device = ring.device(name);
    if (series.isVirtual !== undefined) device.isVirtual = series.isVirtual;
    for (const [field, key] of DEVICE_COLUMNS) {
      // A device that never reported a field sends no column for it.
      const values = series[key];
      if (values.length > 0) copy(ring.deviceColumn(device, field), values, `${name}.${field}`);
    }
  }
}

/** Sparse stalls and network resources; `from` rows were dropped from the front. */
function copyEvents(
  ring: ColumnRing,
  message: HostColumnSeries,
  strings: readonly string[],
  from: number,
): void {
  for (const stall of message.stalls) {
    const row = stall.index - from;
    if (!ring.inside(row)) continue;
    const io = ioStallsFromProto(stall.ioStalls);
    if (io !== undefined) ring.ioStalls.set(row, io);
    const stacks = stackStallsFromProto(stall.stackStalls);
    if (stacks !== undefined) ring.stackStalls.set(row, stacks);
  }
  for (const entry of message.net) {
    const row = entry.index - from;
    if (!ring.inside(row)) continue;
    const resources = entry.resources.flatMap((item) => {
      const resource = networkResource({ ...item, resource: strings[item.resource] ?? "" });
      return resource === undefined ? [] : [resource];
    });
    // An entry without resources is `net_resources: []`; no entry is an absent list.
    ring.net.set(row, resources.length === 0 ? NO_RESOURCES : resources);
  }
}

/** A ring holding the rows of `message` at or after `cutoff` (Unix seconds). */
export function ringFromColumnar(
  message: HostColumnSeries,
  strings: readonly string[],
  cutoff: number,
): ColumnRing {
  const stamps = decodeTimestamps(message);
  const rows = stamps.length;
  // The newest rows win when a host reports faster than the ring can hold.
  let from = Math.max(0, rows - MAX_CAPACITY);
  while (from < rows && (stamps[from] ?? cutoff) < cutoff) from += 1;
  const ring = new ColumnRing(rows - from + HEADROOM);
  ring.count = rows - from;
  ring.ts.set(stamps.subarray(from));
  const copy = copier(rows, from);
  copyCore(ring, message, copy);
  for (const [id, column] of Object.entries(message.diagColumns)) {
    copy(ring.diagColumn(Number(id)), column.values, `diag ${id}`);
  }
  copyDevices(ring, message, strings, copy);
  copyEvents(ring, message, strings, from);
  return ring;
}
