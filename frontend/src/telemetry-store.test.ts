// @vitest-environment happy-dom
// The columnar client history store and its Protobuf boundary (#230).
import { create, toBinary } from "@bufbuild/protobuf";
import { base64Encode } from "@bufbuild/protobuf/wire";
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseHistory, parseSample, type Sample } from "./api";
import { historyColumnar, historyJson } from "./app/fixtures/telemetry-history";
import { createStreamStore } from "./app/stream/store";
import { alignSeriesWithAxis, buildAlignedTimeAxis } from "./charts";
import {
  ColumnarHistoryResponseSchema,
  DiagMetricId,
  HostColdStateDeltaSchema,
  IoStallCategory,
  IoStallSource,
  NetworkResourceSource,
  PowerProfile,
  SamplePointSchema,
  SeedMode,
  StackStallSource,
  StreamFrameSchema,
  type ColumnarHistoryResponse,
} from "./generated/telemetry_pb";
import { coldBlocksFromDelta, sampleFromPoint } from "./telemetry-codec";
import {
  counterMetricId,
  HISTORY_MAX_S,
  HostSeries,
  sampleNetResources,
  sampleTs,
  TelemetryStore,
  vmMetricId,
} from "./telemetry-store";
import {
  decodeStreamFrame,
  fetchColumnarHistory,
  fetchTelemetryHistory,
  PROTOBUF_MEDIA_TYPE,
  StreamFrameGate,
} from "./telemetry-wire";

const HOSTS = ["dell-a", "dell-b", "dell-c", "dell-d", "admin-droplet"] as const;
const ROWS = 1440;
const STEP_MS = 5000;
const NOW_MS = 1_798_142_400_000;
const BASE_MS = NOW_MS - (ROWS - 1) * STEP_MS;
const DEVICES = ["nvme0n1", "sda"] as const;
// Every diagnostic scalar the schema names: 35 counters and 22 vm values.
const DIAG_IDS = Object.values(DiagMetricId).filter((id) => id !== DiagMetricId.UNSPECIFIED);

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The value the fixture gives diagnostic `id` of host `h` in row `i`; NaN is a gap. */
function diagValue(h: number, id: number, i: number): number {
  if (id === DiagMetricId.VM_DIRTY_MODE) return 1 + (i % 2);
  return (i + id) % 97 === 0 ? Number.NaN : Math.fround(h + id + i / 16);
}

function deviceColumn(h: number, d: number, f: number): number[] {
  return Array.from({ length: ROWS }, (_, i) =>
    i % 211 === d ? Number.NaN : Math.fround(h * 100 + d * 10 + f + i / 8),
  );
}

/** Five hosts, two hours at five seconds, every column filled. */
function richHistory(): ColumnarHistoryResponse {
  const strings = [...HOSTS, ...DEVICES, "ghcr.io", "crates.io"];
  const column = (fn: (i: number) => number): number[] =>
    Array.from({ length: ROWS }, (_, i) => fn(i));
  return create(ColumnarHistoryResponseSchema, {
    nowMs: BigInt(NOW_MS),
    seconds: HISTORY_MAX_S,
    strings,
    hosts: HOSTS.map((_, h) => ({
      host: h,
      baseTsMs: BigInt(BASE_MS + h),
      // Row 700 comes 3 ms late and row 701 3 ms early: deltas are signed.
      tsDeltaMs: Array.from({ length: ROWS }, (_, i) =>
        BigInt(i === 0 ? 0 : i === 700 ? STEP_MS + 3 : i === 701 ? STEP_MS - 3 : STEP_MS),
      ),
      cpuPct: column((i) => (i % 400) / 4),
      cpuCount: column(() => 96),
      load1: column((i) => i / 32),
      load5: column((i) => i / 64),
      load15: column((i) => i / 128),
      memTotalBytes: Array.from({ length: ROWS }, () => 540_431_955_284n),
      memUsedBytes: Array.from({ length: ROWS }, (_, i) => 100_000_000_001n + BigInt(i)),
      swapTotalBytes: Array.from({ length: ROWS }, () => 8_589_934_592n),
      swapUsedBytes: Array.from({ length: ROWS }, (_, i) => BigInt(i)),
      netRxBps: column((i) => i * 1024),
      netTxBps: column((i) => i * 512),
      diskReadBps: column((i) => i * 2048),
      diskWriteBps: column((i) => i * 4096),
      uptimeS: column((i) => 8_640_012.345678 + i * 5),
      diagColumns: Object.fromEntries(
        DIAG_IDS.map((id) => [id, { values: column((i) => diagValue(h, id, i)) }]),
      ),
      devices: DEVICES.map((_, d) => ({
        device: HOSTS.length + d,
        busyPct: deviceColumn(h, d, 0),
        queueDepth: deviceColumn(h, d, 1),
        awaitMs: deviceColumn(h, d, 2),
        readBps: deviceColumn(h, d, 3),
        writeBps: deviceColumn(h, d, 4),
        readIops: deviceColumn(h, d, 5),
        writeIops: deviceColumn(h, d, 6),
        readAwaitMs: deviceColumn(h, d, 7),
        writeAwaitMs: deviceColumn(h, d, 8),
        flushIops: deviceColumn(h, d, 9),
        flushAwaitMs: deviceColumn(h, d, 10),
        discardIops: deviceColumn(h, d, 11),
        discardBps: deviceColumn(h, d, 12),
        discardAwaitMs: deviceColumn(h, d, 13),
        inFlight: deviceColumn(h, d, 14),
        isVirtual: d === 1,
      })),
      stalls: [
        {
          index: 10,
          ioStalls: {
            source: IoStallSource.STACK,
            samples: 60,
            dThreadsAvg: 2.5,
            dThreadsMax: 9,
            categories: { fsync: 1.25, btrfsTxCommit: 0.75, other: 0.5 },
            topOffenders: [
              {
                comm: "rustc",
                category: IoStallCategory.BTRFS_TX_COMMIT,
                dThreadsAvg: 0.75,
                oDirectFds: 0,
                writeBps: 2_097_152,
              },
            ],
          },
        },
        {
          index: 1439,
          stackStalls: {
            source: StackStallSource.EBPF,
            categories: { fsync: 3, journal: 1 },
            cgroups: [
              {
                cgroupId: 18_446_744_073_709_551_615n,
                name: "gh-lane-1",
                categories: { fsync: 3 },
              },
            ],
          },
        },
      ],
      net: [
        {
          index: 20,
          resources: [
            {
              resource: HOSTS.length + DEVICES.length,
              rxBps: 1_048_576,
              cachedBps: 512,
              requests: 7,
              source: NetworkResourceSource.URL_CACHE,
            },
            { resource: HOSTS.length + DEVICES.length + 1, rxBps: 2048, cachedBps: 0 },
          ],
        },
        // An entry without resources is `net_resources: []`, not an absent list.
        { index: 21, resources: [] },
      ],
    })),
  });
}

function protobufResponse(body: Uint8Array): Response {
  return new Response(body.slice().buffer, {
    headers: { "Content-Type": PROTOBUF_MEDIA_TYPE, "X-Forge-Stream-Version": "abc:42" },
  });
}

function sample(ts: number, cpuPct = 10, extra: Partial<Sample> = {}): Sample {
  return {
    ts,
    cpu_pct: cpuPct,
    cpu_count: 8,
    load1: 1,
    load5: 1,
    load15: 1,
    mem_total_bytes: 16 * 2 ** 30,
    mem_used_bytes: 4 * 2 ** 30,
    swap_total_bytes: 0,
    swap_used_bytes: 0,
    net_rx_bps: 0,
    net_tx_bps: 0,
    disk_read_bps: 0,
    disk_write_bps: 0,
    uptime_s: 3600,
    ...extra,
  };
}

describe("columnar /api/v2/history hydration", () => {
  it("decodes five hosts of two hours straight into typed arrays within 6 MB", async () => {
    const encoded = toBinary(ColumnarHistoryResponseSchema, richHistory());
    const requested: string[] = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit): Promise<Response> => {
      requested.push(`${url} ${new Headers(init?.headers).get("Accept") ?? ""}`);
      return Promise.resolve(protobufResponse(encoded));
    });

    const result = await fetchColumnarHistory(HISTORY_MAX_S);
    expect(requested).toEqual([`/api/v2/history?seconds=7200 ${PROTOBUF_MEDIA_TYPE}`]);
    if (!result.supported) throw new Error("Protobuf history was not decoded");
    expect(result.version).toEqual({ epoch: "abc", sequence: 42 });

    const store = new TelemetryStore();
    expect(store.hydrateColumnar(result.history)).toBe(NOW_MS / 1000);
    expect([...store.series.keys()]).toEqual([...HOSTS]);

    HOSTS.forEach((host, h) => {
      const series = store.series.get(host);
      if (series === undefined) throw new Error(`${host} is missing`);
      expect(series.length).toBe(ROWS);
      // Delta-decoded timestamps, including the signed deltas around row 700.
      expect(series.tsAt(0)).toBe((BASE_MS + h) / 1000);
      expect(series.tsAt(699)).toBe((BASE_MS + h + 699 * STEP_MS) / 1000);
      expect(series.tsAt(700)).toBe((BASE_MS + h + 700 * STEP_MS + 3) / 1000);
      expect(series.tsAt(701)).toBe((BASE_MS + h + 701 * STEP_MS) / 1000);
      expect(series.tsAt(ROWS - 1)).toBe((BASE_MS + h + (ROWS - 1) * STEP_MS) / 1000);
      for (let i = 1; i < ROWS; i += 1) {
        if (series.tsAt(i) <= series.tsAt(i - 1)) throw new Error(`row ${String(i)} is not later`);
      }
      // Core columns: float32 rates, exact byte counts and uptime.
      expect(series.metric("cpu_pct", 399)).toBe(99.75);
      expect(series.metric("cpu_count", 5)).toBe(96);
      expect(series.metric("mem_used_bytes", 1439)).toBe(100_000_001_440);
      expect(series.metric("uptime_s", 2)).toBe(8_640_012.345678 + 10);
      // Every DiagMetricId column, with NaN where the row did not report.
      for (const id of DIAG_IDS) {
        for (const i of [0, 1, 96, 97, 500, 1439]) {
          expect(series.diagAt(id, i)).toBe(diagValue(h, id, i));
        }
      }
      expect(series.counter("cpu_on_pct", 96)).toBeNaN();
      expect(series.counter("cpu_on_pct", 95)).toBe(Math.fround(h + 1 + 95 / 16));
      expect(series.vm("dirty_bytes", 3)).toBe(Math.fround(h + 64 + 3 / 16));
      // Device series, by interned name.
      expect(series.deviceNames(0, ROWS)).toEqual(["nvme0n1", "sda"]);
      expect(series.deviceIsVirtual("sda")).toBe(true);
      expect(series.deviceIsVirtual("nvme0n1")).toBe(false);
      expect(series.deviceValue("sda", "in_flight", 8)).toBe(Math.fround(h * 100 + 10 + 14 + 1));
      expect(series.deviceValue("nvme0n1", "busy_pct", 211)).toBeNaN();
      expect(series.deviceValue("sda", "busy_pct", 212)).toBeNaN();
      expect(series.deviceNames(211, 212)).toEqual(["sda"]);
      // Sparse stalls and network resources, by row.
      expect(series.ioStallsAt(9)).toBeUndefined();
      expect(series.ioStallsAt(10)).toEqual({
        source: "stack",
        samples: 60,
        d_threads_avg: 2.5,
        d_threads_max: 9,
        categories: {
          fsync: 1.25,
          syncfs: 0,
          btrfs_tx_commit: 0.75,
          btrfs_meta_rsv: 0,
          xfs_meta_log: 0,
          wbt_throttle: 0,
          discard_trim: 0,
          direct_io_writeback: 0,
          page_fault_read: 0,
          other: 0.5,
        },
        topOffenders: [
          {
            comm: "rustc",
            category: "btrfs_tx_commit",
            d_threads_avg: 0.75,
            o_direct_fds: 0,
            write_bps: 2_097_152,
          },
        ],
      });
      expect(series.stackStallsAt(1439)).toEqual({
        source: "ebpf",
        categories: { fsync: 3, direct_io: 0, writeback: 0, journal: 1, other: 0 },
        cgroups: [
          {
            id: "18446744073709551615",
            name: "gh-lane-1",
            categories: { fsync: 3, direct_io: 0, writeback: 0, journal: 0, other: 0 },
          },
        ],
      });
      expect(series.netResourcesAt(19)).toBeUndefined();
      expect(series.netResourcesAt(20)).toEqual([
        { resource: "ghcr.io", rxBps: 1_048_576, cachedBps: 512, requests: 7, source: "url-cache" },
        { resource: "crates.io", rxBps: 2048, cachedBps: 0 },
      ]);
      expect(series.netResourcesAt(21)).toEqual([]);
    });

    // The whole history is typed arrays: 6 MB for five hosts, against 60-120 MB of objects.
    expect(store.byteLength).toBeGreaterThan(5 * ROWS * 8);
    expect(store.byteLength).toBeLessThanOrEqual(6 * 1024 * 1024);
  });

  it("builds a row object only when a view asks for one", () => {
    const store = new TelemetryStore();
    store.hydrateColumnar(richHistory());
    const series = store.series.get("dell-b");
    const row = series?.at(10);
    expect(row?.ts).toBe((BASE_MS + 1 + 10 * STEP_MS) / 1000);
    expect(row?.cpu_pct).toBe(2.5);
    expect(row?.diagnostics?.counters.cpu_on_pct).toBe(diagValue(1, DiagMetricId.CPU_ON_PCT, 10));
    expect(row?.diagnostics?.vm?.dirty_mode).toBe("ratio");
    expect(series?.at(11)?.diagnostics?.vm?.dirty_mode).toBe("bytes");
    expect(row?.diagnostics?.ioStalls?.d_threads_avg).toBe(2.5);
    expect(row?.diagnostics?.devices.get("sda")?.isVirtual).toBe(true);
    expect(row?.diagnostics?.devices.get("nvme0n1")?.queue_depth).toBe(
      Math.fround(100 + 1 + 10 / 8),
    );
    expect(series?.at(20)?.diagnostics?.netResources?.[0]?.resource).toBe("ghcr.io");
    expect(series?.at(-1)?.ts).toBe(series?.tsAt(ROWS - 1));
    expect(series?.at(ROWS)).toBeUndefined();
    // A gap is an absent counter in the row, as in the JSON history.
    expect(series?.at(96)?.diagnostics?.counters).not.toHaveProperty("cpu_on_pct");
  });

  it("maps every diagnostic and vm field of the JSON API to a DiagMetricId", () => {
    expect(counterMetricId("cpu_on_pct")).toBe(DiagMetricId.CPU_ON_PCT);
    expect(counterMetricId("disk_max_queue_depth")).toBe(DiagMetricId.DISK_MAX_QUEUE_DEPTH);
    expect(vmMetricId("dirty_bytes")).toBe(DiagMetricId.VM_DIRTY_BYTES);
    expect(vmMetricId("workingset_refault_file_ps")).toBe(
      DiagMetricId.VM_WORKINGSET_REFAULT_FILE_PS,
    );
  });

  it("drops rows older than the retention and rejects ragged columns", () => {
    const late = richHistory();
    late.nowMs = BigInt(NOW_MS + 100 * STEP_MS);
    const store = new TelemetryStore();
    store.hydrateColumnar(late);
    const series = store.series.get("dell-a");
    expect(series?.length).toBe(ROWS - 99);
    expect(series?.tsAt(0)).toBe((BASE_MS + 99 * STEP_MS) / 1000);
    // Sparse rows move with the columns.
    expect(series?.ioStallsAt(10)).toBeUndefined();
    expect(series?.netResourcesAt(0)).toBeUndefined();
    expect(series?.stackStallsAt(ROWS - 100)?.source).toBe("ebpf");

    const ragged = richHistory();
    ragged.hosts[0]?.cpuPct.pop();
    expect(() => new TelemetryStore().hydrateColumnar(ragged)).toThrow(/cpu_pct: 1439 values/);
  });
});

describe("wire format parity", () => {
  it("holds the same rows whether history came as Protobuf or as JSON", () => {
    const columnar = new TelemetryStore();
    const now = columnar.hydrateColumnar(historyColumnar());
    const legacy = parseHistory(historyJson());
    const json = new TelemetryStore();
    json.hydrateSamples(legacy.hosts, legacy.now);
    expect(now).toBe(legacy.now);
    expect([...columnar.series.keys()]).toEqual([...json.series.keys()]);
    let stalls = 0;
    let downloads = 0;
    for (const [host, series] of columnar.series) {
      const other = json.series.get(host);
      expect(series.length).toBe(other?.length);
      expect(series.length).toBeGreaterThan(70);
      for (let i = 0; i < series.length; i += 1) {
        const row = series.at(i);
        expect(row).toEqual(other?.at(i));
        if (row?.diagnostics?.ioStalls !== undefined) stalls += 1;
        if (row?.diagnostics?.netResources !== undefined) downloads += 1;
      }
      expect(series.deviceNames(0, series.length)).toEqual(other?.deviceNames(0, series.length));
    }
    expect(stalls).toBeGreaterThan(10);
    expect(downloads).toBeGreaterThan(30);
    expect(columnar.byteLength).toBe(json.byteLength);
  });
});

describe("live appends", () => {
  it("appends in place, evicts past two hours and keeps charts aligned", () => {
    const store = new TelemetryStore();
    const start = 1_000_000;
    const ticks = 2000; // 2h46m at 5 s: the ring wraps several hundred rows.
    for (let i = 0; i < ticks; i += 1) {
      const point = create(SamplePointSchema, {
        tsMs: BigInt((start + i * 5) * 1000),
        cpuPct: i % 100,
        cpuCount: 8,
        load1: 1,
        memTotalBytes: 16n * 2n ** 30n,
        memUsedBytes: BigInt(i),
        diagnostics:
          i % 2 === 0
            ? { psi: { ioSomePct: i % 50 }, netResources: { resources: [] } }
            : { cpu: { cpuOnPct: 1 } },
      });
      expect(store.append("dell-a", sampleFromPoint(point))).toBe(true);
      if (i % 3 === 0) store.append("dell-b", sample(start + i * 5 + 2, i % 7));
    }
    const a = store.series.get("dell-a");
    const b = store.series.get("dell-b");
    if (a === undefined || b === undefined) throw new Error("series missing");
    const last = start + (ticks - 1) * 5;
    // Exactly the rows of the last two hours, oldest first, strictly increasing.
    expect(a.length).toBe(HISTORY_MAX_S / 5 + 1);
    expect(a.tsAt(0)).toBe(last - HISTORY_MAX_S);
    expect(a.tsAt(a.length - 1)).toBe(last);
    for (let i = 1; i < a.length; i += 1) {
      if (a.tsAt(i) - a.tsAt(i - 1) !== 5) throw new Error(`row ${String(i)} is misplaced`);
    }
    expect(a.firstSeq).toBe(ticks - a.length);
    // Rows and their sparse entries stay together across the wrap.
    const firstTick = ticks - a.length;
    expect(a.metric("mem_used_bytes", 0)).toBe(firstTick);
    expect(a.metric("cpu_pct", 7)).toBe((firstTick + 7) % 100);
    for (let i = 0; i < a.length; i += 1) {
      const even = (firstTick + i) % 2 === 0;
      if (Number.isNaN(a.counter("psi_io_some_pct", i)) === even) throw new Error("psi gap moved");
      if (Number.isNaN(a.counter("cpu_on_pct", i)) !== even) throw new Error("cpu gap moved");
      if ((a.netResourcesAt(i) === undefined) === even) throw new Error("net entry moved");
    }
    // A sample that is not newer is dropped.
    expect(store.append("dell-a", sample(last))).toBe(false);
    expect(store.append("dell-a", sample(last - 5))).toBe(false);
    // The ring stopped growing: a steady cadence costs a fixed number of bytes.
    const bytes = store.byteLength;
    for (let i = 0; i < 500; i += 1) store.append("dell-a", sample(last + 5 + i * 5));
    expect(store.byteLength).toBe(bytes);
    expect(a.length).toBe(HISTORY_MAX_S / 5 + 1);

    const end = a.tsAt(a.length - 1);
    const axis = buildAlignedTimeAxis([a, b], end - 60, end);
    expect(axis.xs).toEqual([...axis.xs].sort((x, y) => x - y));
    expect(new Set(axis.xs).size).toBe(axis.xs.length);
    expect(axis.xs.at(0)).toBe(end - 60);
    expect(axis.xs.at(-1)).toBe(end);
    const cpu = alignSeriesWithAxis(axis, (series, index) => series.metric("cpu_pct", index));
    const mapping = axis.hosts[0];
    if (mapping === undefined) throw new Error("mapping missing");
    axis.xs.forEach((x, j) => {
      const row = a.lowerBound(x);
      if (a.tsAt(row) === x) expect(cpu[1]?.[j]).toBe(a.metric("cpu_pct", row));
    });
    // Host B stopped before this window: its line is all gaps, not stale values.
    expect(Array.from(cpu[2] ?? [], (value) => value === null)).not.toContain(false);

    // An axis built before more appends still names the same rows afterwards.
    const before = [...(cpu[1] ?? [])];
    for (let i = 0; i < 20; i += 1) store.append("dell-a", sample(end + 5 + i * 5, 77));
    expect(
      alignSeriesWithAxis(axis, (series, index) => series.metric("cpu_pct", index))[1],
    ).toEqual(before);
  });

  it("keeps the newest sample whole and serves older rows from columns", () => {
    const store = new TelemetryStore();
    const older = sample(100, 10, { runnerJobs: { count: 3, observedAt: 99 } });
    const newest = sample(105, 20, { runnerJobs: { count: 4, observedAt: 104 } });
    store.append("dell-a", older);
    store.append("dell-a", newest);
    expect(store.latest("dell-a")).toBe(newest);
    expect(store.series.get("dell-a")?.at(0)).toEqual(sample(100, 10));
    // A plain array and a columnar series read the same through the list helpers.
    const series = store.series.get("dell-a");
    if (series === undefined) throw new Error("series missing");
    expect(sampleTs(series, 1)).toBe(sampleTs([older, newest], 1));
    expect(sampleTs(series, -1)).toBeNaN();
    expect(sampleTs([older], -1)).toBeNaN();
    expect(sampleNetResources(series, 0)).toBeUndefined();
  });

  it("merges a history reload with the live rows that arrived meanwhile", () => {
    const store = new TelemetryStore();
    const live = sample(NOW_MS / 1000 + 5, 55, { runnerJobs: { count: 1, observedAt: 1 } });
    store.append("dell-a", sample(NOW_MS / 1000 - 5, 1));
    store.append("dell-a", live);
    store.hydrateColumnar(richHistory());
    const series = store.series.get("dell-a");
    expect(series?.length).toBe(ROWS + 1);
    expect(series?.at(-1)).toBe(live);
    expect(series?.tsAt(ROWS - 1)).toBe(NOW_MS / 1000);

    const json = new TelemetryStore();
    json.append("dell-a", live);
    json.hydrateSamples(
      new Map([
        ["dell-a", [sample(live.ts - HISTORY_MAX_S - 1), sample(live.ts - 10), sample(live.ts)]],
      ]),
      live.ts,
    );
    expect(json.series.get("dell-a")?.length).toBe(2);
    expect(json.latest("dell-a")).toBe(live);
  });
});

describe("JSON fallback", () => {
  const legacy = {
    now: 2000,
    seconds: 7200,
    hosts: {
      "dell-a": {
        ts: [1990, 1995],
        columns: Object.fromEntries(
          [
            "cpu_pct",
            "cpu_count",
            "load1",
            "load5",
            "load15",
            "mem_total_bytes",
            "mem_used_bytes",
            "swap_total_bytes",
            "swap_used_bytes",
            "net_rx_bps",
            "net_tx_bps",
            "disk_read_bps",
            "disk_write_bps",
            "uptime_s",
          ].map((field) => [field, [1, 2]]),
        ),
        diagnostics: [null, { devices: {}, cpu_on_pct: 12.5 }],
      },
    },
  };

  it.each([404, 406, 501])("loads /api/history when /api/v2/history answers %i", async (status) => {
    const requested: string[] = [];
    vi.stubGlobal("fetch", (url: string): Promise<Response> => {
      requested.push(url);
      if (url.startsWith("/api/v2/")) return Promise.resolve(new Response("", { status }));
      return Promise.resolve(
        new Response(JSON.stringify(legacy), {
          headers: { "Content-Type": "application/json", "X-Forge-Stream-Version": "abc:7" },
        }),
      );
    });
    const loaded = await fetchTelemetryHistory(HISTORY_MAX_S, undefined, { protobuf: true });
    expect(requested).toEqual(["/api/v2/history?seconds=7200", "/api/history?seconds=7200"]);
    if (loaded.format !== "json") throw new Error("expected the JSON history");
    expect(loaded.protobuf).toBe("unsupported");
    expect(loaded.version).toEqual({ epoch: "abc", sequence: 7 });
    const store = new TelemetryStore();
    store.hydrateSamples(loaded.history.hosts, loaded.history.now);
    const series = store.series.get("dell-a");
    expect(series?.length).toBe(2);
    expect(series?.tsAt(1)).toBe(1995);
    expect(series?.counter("cpu_on_pct", 0)).toBeNaN();
    expect(series?.counter("cpu_on_pct", 1)).toBe(12.5);
  });

  it("treats a reply that is not Protobuf as an unsupported server", async () => {
    vi.stubGlobal("fetch", (): Promise<Response> =>
      Promise.resolve(
        new Response("<!doctype html>", {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      ),
    );
    expect(await fetchColumnarHistory(HISTORY_MAX_S)).toEqual({ supported: false });
  });

  it("reports a failed Protobuf history and still loads JSON", async () => {
    const errors: unknown[] = [];
    vi.stubGlobal("fetch", (url: string): Promise<Response> =>
      Promise.resolve(
        url.startsWith("/api/v2/")
          ? protobufResponse(new Uint8Array([0xff, 0xff, 0xff]))
          : new Response(JSON.stringify(legacy)),
      ),
    );
    const loaded = await fetchTelemetryHistory(HISTORY_MAX_S, undefined, {
      protobuf: true,
      onProtobufError: (error) => errors.push(error),
    });
    expect(loaded.format).toBe("json");
    expect(loaded.format === "json" && loaded.protobuf).toBe("failed");
    expect(errors).toHaveLength(1);

    vi.stubGlobal("fetch", (): Promise<Response> =>
      Promise.resolve(new Response("", { status: 500 })),
    );
    await expect(fetchColumnarHistory(HISTORY_MAX_S)).rejects.toThrow("HTTP 500");
  });

  it("skips the Protobuf request once the server is known not to serve it", async () => {
    const requested: string[] = [];
    vi.stubGlobal("fetch", (url: string): Promise<Response> => {
      requested.push(url);
      return Promise.resolve(new Response(JSON.stringify(legacy)));
    });
    const loaded = await fetchTelemetryHistory(60, undefined, { protobuf: false });
    expect(requested).toEqual(["/api/history?seconds=60"]);
    expect(loaded.format === "json" && loaded.protobuf).toBe("skipped");
  });
});

describe("/api/v2/stream frames", () => {
  const point = create(SamplePointSchema, {
    tsMs: 1_798_142_400_500n,
    cpuPct: 37.5,
    cpuCount: 96,
    load1: 12.25,
    load5: 8.5,
    load15: 4.125,
    memTotalBytes: 540_431_955_284n,
    memUsedBytes: 123_456_789_012n,
    swapTotalBytes: 8_589_934_592n,
    swapUsedBytes: 0n,
    netRxBps: 1_250_000,
    netTxBps: 64_000.5,
    diskReadBps: 1_048_576,
    diskWriteBps: 73_400_320,
    uptimeS: 8_640_012.345678,
    ghRunnerSlots: 12,
    ghRunnerSlotsUpdatedAt: 1_798_142_399.5,
    ghJobsRunning: 4n,
    ghJobsUpdatedAt: 1_798_142_398.25,
    diagnostics: {
      cpu: { cpuOnPct: 41.25, cpuIowaitPct: 0, procsBlocked: 3, cpuBusyCores: 40 },
      psi: { ioSomePct: 1.5, memoryFullPct: 0.25 },
      power: { cpuPowerW: 250.5 },
      jobs: { ciRunning: 4, attestationRunning: 1, totalRunning: 5 },
      disk: { flushIops: 12.5, maxQueueDepth: 32 },
      vm: { dirtyBytes: 1_048_576n, dirtyLimitPct: 12.5, dirtyMode: 2, dirtyRatio: 20 },
      ioStalls: {
        source: IoStallSource.WCHAN,
        samples: 12,
        dThreadsAvg: 1.5,
        dThreadsMax: 4,
        categories: { fsync: 1.5 },
      },
      disks: [
        { device: "nvme0n1", busyPct: 62.5, queueDepth: 1.75, readBps: 0, writeBps: 4096 },
        {
          device: "dm-0",
          busyPct: 0,
          queueDepth: 0,
          readBps: 0,
          writeBps: 0,
          awaitMs: 2.5,
          isVirtual: true,
        },
      ],
      netResources: {
        resources: [{ resource: "ghcr.io", rxBps: 2048, cachedBps: 0, requests: 2 }],
      },
    },
  });
  // What the legacy JSON stream sends for the same sample.
  const legacy = {
    ts: 1_798_142_400.5,
    cpu_pct: 37.5,
    cpu_count: 96,
    load1: 12.25,
    load5: 8.5,
    load15: 4.125,
    mem_total_bytes: 540_431_955_284,
    mem_used_bytes: 123_456_789_012,
    swap_total_bytes: 8_589_934_592,
    swap_used_bytes: 0,
    net_rx_bps: 1_250_000,
    net_tx_bps: 64_000.5,
    disk_read_bps: 1_048_576,
    disk_write_bps: 73_400_320,
    uptime_s: 8_640_012.345678,
    gh_runner_slots: 12,
    gh_runner_slots_updated_at: 1_798_142_399.5,
    gh_jobs_running: 4,
    gh_jobs_updated_at: 1_798_142_398.25,
    diagnostics: {
      cpu_on_pct: 41.25,
      cpu_iowait_pct: 0,
      procs_blocked: 3,
      cpu_busy_cores: 40,
      psi_io_some_pct: 1.5,
      psi_memory_full_pct: 0.25,
      cpu_power_w: 250.5,
      jobs_ci_running: 4,
      jobs_attestation_running: 1,
      jobs_total_running: 5,
      disk_flush_iops: 12.5,
      disk_max_queue_depth: 32,
      vm: { dirty_bytes: 1_048_576, dirty_limit_pct: 12.5, dirty_mode: "bytes", dirty_ratio: 20 },
      io_stalls: {
        source: "wchan",
        samples: 12,
        d_threads_avg: 1.5,
        d_threads_max: 4,
        categories: {
          fsync: 1.5,
          syncfs: 0,
          btrfs_tx_commit: 0,
          btrfs_meta_rsv: 0,
          xfs_meta_log: 0,
          wbt_throttle: 0,
          discard_trim: 0,
          direct_io_writeback: 0,
          page_fault_read: 0,
          other: 0,
        },
        top_offenders: [],
      },
      devices: {
        nvme0n1: { busy_pct: 62.5, queue_depth: 1.75, read_bps: 0, write_bps: 4096 },
        "dm-0": {
          busy_pct: 0,
          queue_depth: 0,
          read_bps: 0,
          write_bps: 0,
          await_ms: 2.5,
          is_virtual: true,
        },
      },
      net_resources: [{ resource: "ghcr.io", rx_bps: 2048, cached_bps: 0, requests: 2 }],
    },
  };

  it("decodes a base64 SampleDelta to the sample the JSON stream carries", () => {
    const frame = create(StreamFrameSchema, {
      seq: 9n,
      payload: { case: "sample", value: { hostId: "dell-a", sample: point } },
    });
    const decoded = decodeStreamFrame(base64Encode(toBinary(StreamFrameSchema, frame)));
    expect(decoded.seq).toBe(9n);
    if (decoded.payload.case !== "sample" || decoded.payload.value.sample === undefined) {
      throw new Error("expected a sample frame");
    }
    expect(decoded.payload.value.hostId).toBe("dell-a");
    expect(sampleFromPoint(decoded.payload.value.sample)).toEqual(parseSample(legacy));
    expect(() => decodeStreamFrame("not base64 protobuf")).toThrow();
  });

  it("keeps cold blocks per host and replaces only the ones a delta carries", () => {
    const store = new TelemetryStore();
    const first = create(HostColdStateDeltaSchema, {
      hostId: "dell-a",
      power: { observedAt: 1000, profile: PowerProfile.ECO, cpuPowerW: 250.5, policyDrift: true },
      ghLanes: {
        lanes: [
          { name: "obs-rust", maxSlots: 6, busy: 4, seedMode: SeedMode.WARM, seedCompileS: 207 },
        ],
      },
      jsonBlocks: {
        admin_jobs: new TextEncoder().encode(
          JSON.stringify({ observed_at: 990, quick_busy: 2, quick_online: 4, units: [] }),
        ),
        operating_hours: new TextEncoder().encode("null"),
      },
    });
    const state = store.applyColdBlocks("dell-a", coldBlocksFromDelta(first));
    expect(state.sample.power).toMatchObject({
      observed_at: 1000,
      profile: "eco",
      cpu_power_w: 250.5,
      cpu_cap_w: null,
      policy_drift: true,
    });
    expect(state.sample.runnerLanes).toEqual([
      { name: "obs-rust", max: 6, busy: 4, seedMode: "warm", seedCompileS: 207 },
    ]);
    expect(Object.keys(state.blocks).sort()).toEqual([
      "admin_jobs",
      "gh_lanes",
      "operating_hours",
      "power",
    ]);

    // The next delta carries only the lanes: power is what the host already holds.
    const second = create(HostColdStateDeltaSchema, {
      hostId: "dell-a",
      ghLanes: { lanes: [{ name: "obs-rust", maxSlots: 6, busy: 5 }] },
    });
    const next = store.applyColdBlocks("dell-a", coldBlocksFromDelta(second));
    expect(next.sample.runnerLanes).toEqual([{ name: "obs-rust", max: 6, busy: 5 }]);
    expect(next.sample.power?.profile).toBe("eco");
    expect(store.cold.get("dell-a")).toBe(next);
    expect(store.cold.get("dell-b")).toBeUndefined();
  });

  it("reduces a connection's first frame as the snapshot and shares a cursor's verdict", () => {
    const stream = createStreamStore().getState();
    const gate = new StreamFrameGate();
    stream.adoptHistory({ epoch: "abc", sequence: 3 });

    // Connect: cold state and newest sample of each host, all under the connect cursor.
    const cold = gate.admit("abc:5", "sample", stream.receive);
    expect(cold.version).toEqual({ epoch: "abc", sequence: 5 });
    expect(cold.reloadHistory).toBe(true);
    const sameCursor = gate.admit("abc:5", "sample", stream.receive);
    expect(sameCursor.version).toEqual({ epoch: "abc", sequence: 5 });
    expect(sameCursor.applyHosts).toBe(true);
    expect(sameCursor.reloadHistory).toBe(false);

    // A published sample and its cold delta share the next cursor.
    expect(gate.admit("abc:6", "sample", stream.receive).version?.sequence).toBe(6);
    expect(gate.admit("abc:6", "sample", stream.receive).version?.sequence).toBe(6);
    // A replayed or duplicate cursor is dropped, with every frame under it.
    expect(gate.admit("abc:4", "sample", stream.receive).version).toBeNull();
    expect(gate.admit("abc:4", "sample", stream.receive).version).toBeNull();
    // A delta from another epoch is dropped until a new connection snapshots it.
    expect(gate.admit("def:1", "gitops", stream.receive).version).toBeNull();
    gate.opened();
    const restarted = gate.admit("def:1", "sample", stream.receive);
    expect(restarted.version).toEqual({ epoch: "def", sequence: 1 });
    expect(restarted.resetSamples).toBe(true);
    expect(gate.admit("def:1", "sample", stream.receive).resetSamples).toBe(false);
  });
});

describe("HostSeries.fromSamples", () => {
  it("round-trips a parsed JSON sample through the columns", () => {
    const row = sample(100, 12.5, {
      diagnostics: {
        counters: { cpu_on_pct: 40.5, procs_blocked: 3 },
        devices: new Map([["sda", { busy_pct: 50, isVirtual: false }]]),
        vm: { dirty_bytes: 4096, dirty_mode: "ratio" },
        netResources: [],
      },
    });
    const series = HostSeries.fromSamples([row, sample(105, 20)]);
    expect(series.at(0)).toEqual(row);
    expect(series.at(1)?.diagnostics).toBeUndefined();
    expect(series.window(100, 105)).toEqual([0, 2]);
    expect(series.window(101, 104)).toEqual([1, 1]);
    expect(series.window(0, 99)).toEqual([0, 0]);
  });
});
