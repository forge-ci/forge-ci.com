// Columnar client history: one fixed-capacity ring of typed arrays per host (#230).
//
// The dashboard used to keep two hours of history as `Sample[]`, one object graph per
// sample. Here a host's history is a set of typed-array columns (telemetry-columns.ts).
// Charts index the columns directly; a `Sample` object exists only while a view asks for
// one row (`HostSeries.at`), plus the newest sample of each host, which also carries the
// cold blocks (attestation, lanes, power) that older rows never had.

import {
  parseSampleCold,
  type DeviceField,
  type DiagnosticField,
  type IoStalls,
  type MetricName,
  type NetworkResource,
  type Sample,
  type SampleCold,
  type StackStalls,
} from "./api";
import type { ColumnarHistoryResponse, HostColumnSeries } from "./generated/telemetry_pb";
import { type Hardware, parseHardware } from "./hardware";
import { type HostOperatingHours, parseOperatingHours } from "./operating-hours";
import {
  ColumnRing,
  counterMetricId,
  HEADROOM,
  HISTORY_MAX_S,
  isCore64,
  vmMetricId,
  type VmField,
} from "./telemetry-columns";
import { ringFromColumnar, TelemetryDecodeError } from "./telemetry-hydrate";
import { readRow, writeRow } from "./telemetry-rows";

export { counterMetricId, HISTORY_MAX_S, vmMetricId } from "./telemetry-columns";
export { TelemetryDecodeError } from "./telemetry-hydrate";

/**
 * What the views read a host's history through. A plain `Sample[]` satisfies it, so the
 * summaries stay testable with literal samples.
 */
export interface SampleList {
  readonly length: number;
  at(index: number): Sample | undefined;
}

/** Timestamp of row `index`, or NaN outside the list, without building a row for it. */
export function sampleTs(list: SampleList, index: number): number {
  if (list instanceof HostSeries) return list.tsAt(index);
  return (index < 0 ? undefined : list.at(index))?.ts ?? Number.NaN;
}

/** `diagnostics.netResources` of row `index`, without building a row for it. */
export function sampleNetResources(
  list: SampleList,
  index: number,
): readonly NetworkResource[] | undefined {
  if (list instanceof HostSeries) return list.netResourcesAt(index);
  return (index < 0 ? undefined : list.at(index))?.diagnostics?.netResources;
}

/** One host's history as a ring of columns. Rows are in strictly increasing `ts` order. */
export class HostSeries implements SampleList {
  private readonly ring: ColumnRing;
  private readonly retentionS: number;
  private latest: Sample | undefined;

  constructor(capacity: number = HEADROOM, retentionS: number = HISTORY_MAX_S, ring?: ColumnRing) {
    this.ring = ring ?? new ColumnRing(capacity);
    this.retentionS = retentionS;
  }

  /** A series holding `samples` (in `ts` order), for tests and the JSON history fallback. */
  static fromSamples(samples: readonly Sample[], retentionS: number = HISTORY_MAX_S): HostSeries {
    const series = new HostSeries(samples.length + HEADROOM, retentionS);
    for (const sample of samples) series.append(sample);
    return series;
  }

  /**
   * A series holding the rows of a `/api/v2/history` host at or after `cutoff`, copied
   * column by column: no row object is built.
   */
  static fromColumnar(
    message: HostColumnSeries,
    strings: readonly string[],
    cutoff: number,
    retentionS: number = HISTORY_MAX_S,
  ): HostSeries {
    return new HostSeries(0, retentionS, ringFromColumnar(message, strings, cutoff));
  }

  get length(): number {
    return this.ring.count;
  }

  /**
   * Sequence number of row 0. It grows by one per evicted row, so `firstSeq + index` names
   * a row for as long as the series lives, whatever is appended or evicted meanwhile.
   */
  get firstSeq(): number {
    return this.ring.first;
  }

  /** Row index of sequence number `seq`, or -1 once the row is evicted. */
  indexOfSeq(seq: number): number {
    const index = seq - this.ring.first;
    return this.ring.inside(index) ? index : -1;
  }

  /** Bytes held by the typed-array columns. */
  get byteLength(): number {
    return this.ring.byteLength;
  }

  /** Timestamp (Unix seconds) of row `index`; NaN outside the series. */
  tsAt(index: number): number {
    const { ring } = this;
    return ring.inside(index) ? (ring.ts[ring.slot(index)] ?? Number.NaN) : Number.NaN;
  }

  /** First row whose timestamp is at or after `timestamp`; `length` when there is none. */
  lowerBound(timestamp: number): number {
    const { ring } = this;
    let lo = 0;
    let hi = ring.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((ring.ts[ring.slot(mid)] ?? Infinity) < timestamp) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** The rows with `start <= ts <= end`, as a half-open index range. */
  window(start: number, end: number): readonly [number, number] {
    const lo = this.lowerBound(start);
    const hi = this.lowerBound(end);
    // Timestamps strictly increase: at most one row sits exactly on `end`.
    return [lo, Math.max(lo, this.tsAt(hi) === end ? hi + 1 : hi)];
  }

  /** One of the always-present sample metrics; NaN outside the series. */
  metric(name: MetricName, index: number): number {
    const { ring } = this;
    if (!ring.inside(index)) return Number.NaN;
    const column = isCore64(name) ? ring.core64[name] : ring.core32[name];
    return column[ring.slot(index)] ?? Number.NaN;
  }

  /** A diagnostic scalar by `DiagMetricId`; NaN when the row did not report it. */
  diagAt(id: number, index: number): number {
    const { ring } = this;
    if (!ring.inside(index)) return Number.NaN;
    return ring.diag.get(id)?.[ring.slot(index)] ?? Number.NaN;
  }

  /** A flat diagnostic counter (`diagnostics.counters`); NaN when not reported. */
  counter(field: DiagnosticField, index: number): number {
    return this.diagAt(counterMetricId(field), index);
  }

  /** A `diagnostics.vm` number; NaN when not reported. */
  vm(field: VmField, index: number): number {
    return this.diagAt(vmMetricId(field), index);
  }

  /** Names of the devices that reported a value in rows `[lo, hi)`, sorted. */
  deviceNames(lo: number, hi: number): string[] {
    const { ring } = this;
    const names: string[] = [];
    const end = Math.min(hi, ring.count);
    for (const [name, device] of ring.devices) {
      for (let i = Math.max(0, lo); i < end; i += 1) {
        if (!ring.devicePresent(device, ring.slot(i))) continue;
        names.push(name);
        break;
      }
    }
    return names.sort();
  }

  deviceIsVirtual(name: string): boolean {
    return this.ring.devices.get(name)?.isVirtual === true;
  }

  /** One device value; NaN when the device did not report it in that row. */
  deviceValue(name: string, field: DeviceField, index: number): number {
    const { ring } = this;
    if (!ring.inside(index)) return Number.NaN;
    return ring.devices.get(name)?.columns.get(field)?.[ring.slot(index)] ?? Number.NaN;
  }

  ioStallsAt(index: number): IoStalls | undefined {
    return this.ring.inside(index) ? this.ring.ioStalls.get(this.ring.first + index) : undefined;
  }

  stackStallsAt(index: number): StackStalls | undefined {
    return this.ring.inside(index) ? this.ring.stackStalls.get(this.ring.first + index) : undefined;
  }

  netResourcesAt(index: number): readonly NetworkResource[] | undefined {
    return this.ring.inside(index) ? this.ring.net.get(this.ring.first + index) : undefined;
  }

  /**
   * Row `index` as a `Sample`, built on demand; a negative index counts from the end.
   * The newest row is the sample that was appended, cold blocks included.
   */
  at(index: number): Sample | undefined {
    const { ring } = this;
    const row = index < 0 ? ring.count + index : index;
    if (!ring.inside(row)) return undefined;
    if (row === ring.count - 1 && this.latest?.ts === this.tsAt(row)) return this.latest;
    return readRow(ring, row);
  }

  /**
   * Add a newer sample in O(1), evicting rows that fell out of the retention. Returns false
   * for a sample that is not newer than the last row. Rows are never shifted.
   */
  append(sample: Sample): boolean {
    const { ring } = this;
    if (!Number.isFinite(sample.ts)) return false;
    if (ring.count > 0 && sample.ts <= this.tsAt(ring.count - 1)) return false;
    const cutoff = sample.ts - this.retentionS;
    while (ring.count > 0 && this.tsAt(0) < cutoff) ring.evictFirst();
    writeRow(ring, sample);
    this.latest = sample;
    return true;
  }

  /** Keep `sample` as the newest row's full form when it is that row. */
  adoptLatest(sample: Sample): void {
    if (this.ring.count > 0 && sample.ts === this.tsAt(this.ring.count - 1)) this.latest = sample;
  }
}

/** A host's latest-only state: replaced block by block, never kept per sample. */
export interface HostColdState {
  /** Every block received so far, as the JSON value `/api/stream` gives under that name. */
  readonly blocks: Readonly<Record<string, unknown>>;
  readonly sample: SampleCold;
  readonly hardware?: Hardware;
  readonly operatingHours?: HostOperatingHours;
}

/** The page's telemetry: one columnar series and one cold state per host. */
export class TelemetryStore {
  private readonly hosts = new Map<string, HostSeries>();
  private readonly coldStates = new Map<string, HostColdState>();
  private readonly retentionS: number;

  constructor(retentionS: number = HISTORY_MAX_S) {
    this.retentionS = retentionS;
  }

  /** Every host's series. The map is live: appends and hydration show through it. */
  get series(): ReadonlyMap<string, HostSeries> {
    return this.hosts;
  }

  get cold(): ReadonlyMap<string, HostColdState> {
    return this.coldStates;
  }

  /** Append a live sample in O(1); false when it is not newer than the host's last row. */
  append(hostId: string, sample: Sample): boolean {
    let series = this.hosts.get(hostId);
    if (series === undefined) {
      series = new HostSeries(HEADROOM, this.retentionS);
      this.hosts.set(hostId, series);
    }
    return series.append(sample);
  }

  latest(hostId: string): Sample | undefined {
    return this.hosts.get(hostId)?.at(-1);
  }

  /** Drop every host's history (the stream moved to another server epoch). */
  clear(): void {
    this.hosts.clear();
  }

  /** Replace the hosts a `/api/v2/history` response covers; returns its clock in seconds. */
  hydrateColumnar(response: ColumnarHistoryResponse): number {
    const now = Number(response.nowMs) / 1000;
    const cutoff = now - this.retentionS;
    // Decode every host before replacing any: a bad payload leaves the store as it was.
    const decoded = response.hosts.map((message) => {
      const id = response.strings[message.host];
      if (id === undefined) throw new TelemetryDecodeError("history host name is missing");
      const series = HostSeries.fromColumnar(message, response.strings, cutoff, this.retentionS);
      return [id, series] as const;
    });
    for (const [id, series] of decoded) this.replace(id, series);
    return now;
  }

  /** Replace the hosts a JSON `/api/history` response covers (the fallback path). */
  hydrateSamples(hosts: ReadonlyMap<string, readonly Sample[]>, now: number): void {
    const cutoff = now - this.retentionS;
    for (const [id, list] of hosts) {
      const kept = list.filter((sample) => sample.ts >= cutoff).sort((a, b) => a.ts - b.ts);
      this.replace(id, HostSeries.fromSamples(kept, this.retentionS));
    }
  }

  /** Merge newly received cold blocks into what the host already holds. */
  applyColdBlocks(hostId: string, blocks: Readonly<Record<string, unknown>>): HostColdState {
    const merged = { ...this.coldStates.get(hostId)?.blocks, ...blocks };
    const hardware = parseHardware(merged["hardware"]);
    const operatingHours = parseOperatingHours(merged["operating_hours"]);
    const state: HostColdState = {
      blocks: merged,
      sample: parseSampleCold(merged),
      ...(hardware === undefined ? {} : { hardware }),
      ...(operatingHours === undefined ? {} : { operatingHours }),
    };
    this.coldStates.set(hostId, state);
    return state;
  }

  /** Bytes held by every host's typed-array columns. */
  get byteLength(): number {
    let total = 0;
    for (const series of this.hosts.values()) total += series.byteLength;
    return total;
  }

  // A snapshot or live sample can arrive while the history request is in flight.
  private replace(hostId: string, next: HostSeries): void {
    const previous = this.hosts.get(hostId);
    if (previous !== undefined) {
      const last = next.length === 0 ? -Infinity : next.tsAt(next.length - 1);
      for (let i = previous.lowerBound(last); i < previous.length; i += 1) {
        const sample = previous.at(i);
        if (sample !== undefined) next.append(sample);
      }
      // The live sample of the newest row carries cold blocks a history row never has.
      const newest = previous.at(-1);
      if (newest !== undefined) next.adoptLatest(newest);
    }
    this.hosts.set(hostId, next);
  }
}
