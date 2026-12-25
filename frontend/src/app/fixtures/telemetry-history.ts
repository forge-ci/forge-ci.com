// One history window in both wire formats: the legacy JSON of `/api/history` and the
// `forge.telemetry.v1.ColumnarHistoryResponse` of `/api/v2/history` (#230). Both are built
// from the same rows, so a view must render them identically.
import { create } from "@bufbuild/protobuf";

import {
  DIAGNOSTIC_KEYS,
  stallCategories,
  VM_KEYS,
  type DeviceField,
  type DiagnosticField,
  type VmDiagnostics,
} from "../../api";
import {
  ColumnarHistoryResponseSchema,
  DiagMetricId,
  DirtyMode,
  IoStallCategory,
  IoStallSource,
  NetworkResourceSource,
  type ColumnarHistoryResponse,
} from "../../generated/telemetry_pb";
import { counterMetricId, vmMetricId } from "../../telemetry-store";
import { FIXTURE_NOW } from "./git-ops";
import { dashboardInventory } from "./hosts";

const GIB = 1024 ** 3;
const STEP_S = 5;
const ROWS = 120;

type VmNumbers = Omit<VmDiagnostics, "dirty_mode">;

interface Row {
  readonly ts: number;
  readonly cpuPct: number;
  readonly load1: number;
  readonly memUsedBytes: number;
  readonly netRxBps: number;
  readonly diskWriteBps: number;
  /** Null for a sample that reported no diagnostics at all. */
  readonly diagnostics: {
    readonly counters: Partial<Record<DiagnosticField, number>>;
    readonly vm?: VmNumbers;
    readonly devices: Readonly<Record<string, Partial<Record<DeviceField, number>>>>;
    readonly stalledThreads?: number;
    readonly downloadBps?: number;
  } | null;
}

const DEVICES = ["nvme0n1", "sda"] as const;
const VIRTUAL = "sda";
const RESOURCE = "ghcr.io";

/** Every value is a multiple of 1/8, which float32 and JSON both carry exactly. */
function rows(host: number, now: number): Row[] {
  // The third host starts late and reports no diagnostics: its lines begin mid-window.
  const first = host === 2 ? 40 : 0;
  const out: Row[] = [];
  for (let i = first; i < ROWS; i += 1) {
    // Twelve silent samples on the second host break its lines.
    if (host === 1 && i >= 60 && i < 72) continue;
    const wave = (i * (host + 3)) % 40;
    out.push({
      ts: now - (ROWS - 1 - i) * STEP_S,
      cpuPct: 20 + wave + host * 4,
      load1: 8 + wave / 8,
      memUsedBytes: (40 + host * 8) * GIB + i * 4096,
      netRxBps: 1_000_000 + wave * 8192,
      diskWriteBps: 64_000_000 + wave * 65_536,
      diagnostics:
        host === 2
          ? null
          : {
              counters: {
                cpu_user_pct: 10 + wave / 2,
                cpu_system_pct: 4 + wave / 8,
                cpu_iowait_pct: wave / 4,
                cpu_idle_pct: 60 - wave / 2,
                cpu_on_pct: 18 + wave,
                cpu_ci_jobs_pct: 12 + wave / 2,
                cpu_attestation_pct: 2 + wave / 8,
                cpu_system_other_pct: 3,
                cpu_max_core_pct: 60 + wave,
                cpu_temp_max_c: 55 + wave / 2,
                cpu_power_w: 180 + wave * 2,
                psi_cpu_some_pct: wave / 4,
                psi_cpu_full_pct: wave / 32,
                psi_memory_full_pct: wave / 64,
                psi_io_some_pct: wave / 2,
                psi_io_full_pct: wave / 8,
                psi_memory_some_pct: wave / 16,
                jobs_ci_running: 1 + (i % 4),
                jobs_attestation_running: i % 2,
                jobs_total_running: 1 + (i % 4) + (i % 2),
                disk_flush_iops: 8 + wave,
                disk_flush_await_ms: 2 + wave / 4,
                disk_max_queue_depth: 1 + (i % 8),
                // Reported on every other sample: the columns carry gaps.
                ...(i % 2 === 0 ? { procs_blocked: i % 6, cpu_throttled_pct: wave / 8 } : {}),
              },
              vm: {
                dirty_bytes: (1 + wave) * 1024 * 1024,
                writeback_bytes: 262_144,
                dirty_limit_bytes: 64 * 1024 * 1024,
                dirty_limit_pct: 2 + wave,
                write_cache_util_pct: 4 + wave,
                pgmajfault_ps: wave / 8,
                pswpin_ps: wave / 16,
                pswpout_ps: (i % 5) / 4,
                allocstall_ps: i % 3,
              },
              devices: Object.fromEntries(
                DEVICES.map((name, d) => [
                  name,
                  {
                    busy_pct: 10 + ((wave + d * 8) % 80),
                    queue_depth: 1 + d + wave / 8,
                    read_bps: (1 + d) * 1_048_576,
                    write_bps: (4 + wave) * 1_048_576,
                    await_ms: 1 + wave / 4,
                    flush_iops: 2 + d,
                  },
                ]),
              ),
              ...(i % 10 === 5 ? { stalledThreads: 1 + wave / 8 } : {}),
              ...(i % 4 === 1 ? { downloadBps: (1 + wave) * 131_072 } : {}),
            },
    });
  }
  return out;
}

function jsonDiagnostics(row: Row): Record<string, unknown> | null {
  const diag = row.diagnostics;
  if (diag === null) return null;
  return {
    ...diag.counters,
    vm: { ...diag.vm, dirty_mode: "bytes" },
    devices: Object.fromEntries(
      Object.entries(diag.devices).map(([name, values]) => [
        name,
        { ...values, is_virtual: name === VIRTUAL },
      ]),
    ),
    ...(diag.stalledThreads === undefined
      ? {}
      : {
          io_stalls: {
            source: "stack",
            samples: 60,
            d_threads_avg: diag.stalledThreads,
            d_threads_max: 9,
            // The server writes every category, as the Protobuf message does.
            categories: {
              ...Object.fromEntries(stallCategories.map((category) => [category, 0])),
              fsync: diag.stalledThreads,
              other: 0.5,
            },
            top_offenders: [{ comm: "rustc", category: "fsync", d_threads_avg: 0.75 }],
          },
        }),
    ...(diag.downloadBps === undefined
      ? {}
      : {
          net_resources: [
            {
              resource: RESOURCE,
              rx_bps: diag.downloadBps,
              cached_bps: 1024,
              requests: 3,
              source: "url-cache",
            },
          ],
        }),
  };
}

function jsonSeries(list: readonly Row[]): Record<string, unknown> {
  const column = (read: (row: Row) => number): number[] => list.map(read);
  return {
    ts: column((row) => row.ts),
    columns: {
      cpu_pct: column((row) => row.cpuPct),
      cpu_count: column(() => 64),
      load1: column((row) => row.load1),
      load5: column(() => 8),
      load15: column(() => 6),
      mem_total_bytes: column(() => 128 * GIB),
      mem_used_bytes: column((row) => row.memUsedBytes),
      swap_total_bytes: column(() => 8 * GIB),
      swap_used_bytes: column(() => 0),
      net_rx_bps: column((row) => row.netRxBps),
      net_tx_bps: column(() => 250_000),
      disk_read_bps: column(() => 4_194_304),
      disk_write_bps: column((row) => row.diskWriteBps),
      uptime_s: column((row) => 36_000 + row.ts),
    },
    diagnostics: list.map(jsonDiagnostics),
  };
}

function diagColumns(list: readonly Row[]): Record<number, { values: number[] }> {
  const out: Record<number, { values: number[] }> = {};
  const add = (id: number, read: (row: Row) => number | undefined): void => {
    const values = list.map((row) => read(row) ?? Number.NaN);
    if (values.some((value) => !Number.isNaN(value))) out[id] = { values };
  };
  for (const field of DIAGNOSTIC_KEYS) {
    add(counterMetricId(field), (row) => row.diagnostics?.counters[field]);
  }
  for (const field of VM_KEYS) add(vmMetricId(field), (row) => row.diagnostics?.vm?.[field]);
  // dirty_mode travels as its enum number in the VM_DIRTY_MODE column.
  add(DiagMetricId.VM_DIRTY_MODE, (row) =>
    row.diagnostics === null ? undefined : DirtyMode.BYTES,
  );
  return out;
}

/** The window as `/api/history` JSON. */
export function historyJson(now: number = FIXTURE_NOW): Record<string, unknown> {
  const hosts = dashboardInventory.slice(0, 3);
  return {
    now,
    seconds: 7200,
    hosts: Object.fromEntries(hosts.map((host, h) => [host.id, jsonSeries(rows(h, now))])),
  };
}

/** The same window as a `/api/v2/history` message. */
export function historyColumnar(now: number = FIXTURE_NOW): ColumnarHistoryResponse {
  const hosts = dashboardInventory.slice(0, 3);
  const strings = [...hosts.map((host) => host.id), ...DEVICES, RESOURCE];
  const intern = (text: string): number => strings.indexOf(text);
  return create(ColumnarHistoryResponseSchema, {
    nowMs: BigInt(now * 1000),
    seconds: 7200,
    strings,
    hosts: hosts.map((host, h) => {
      const list = rows(h, now);
      const column = (read: (row: Row) => number): number[] => list.map(read);
      const wide = (read: (row: Row) => number): bigint[] => list.map((row) => BigInt(read(row)));
      const device = (name: string, field: DeviceField): number[] =>
        column((row) => row.diagnostics?.devices[name]?.[field] ?? Number.NaN);
      return {
        host: intern(host.id),
        baseTsMs: BigInt((list[0]?.ts ?? now) * 1000),
        tsDeltaMs: list.map((row, i) => BigInt((row.ts - (list[i - 1]?.ts ?? row.ts)) * 1000)),
        cpuPct: column((row) => row.cpuPct),
        cpuCount: column(() => 64),
        load1: column((row) => row.load1),
        load5: column(() => 8),
        load15: column(() => 6),
        memTotalBytes: wide(() => 128 * GIB),
        memUsedBytes: wide((row) => row.memUsedBytes),
        swapTotalBytes: wide(() => 8 * GIB),
        swapUsedBytes: wide(() => 0),
        netRxBps: column((row) => row.netRxBps),
        netTxBps: column(() => 250_000),
        diskReadBps: column(() => 4_194_304),
        diskWriteBps: column((row) => row.diskWriteBps),
        uptimeS: column((row) => 36_000 + row.ts),
        diagColumns: diagColumns(list),
        devices:
          h === 2
            ? []
            : DEVICES.map((name) => ({
                device: intern(name),
                busyPct: device(name, "busy_pct"),
                queueDepth: device(name, "queue_depth"),
                readBps: device(name, "read_bps"),
                writeBps: device(name, "write_bps"),
                awaitMs: device(name, "await_ms"),
                flushIops: device(name, "flush_iops"),
                isVirtual: name === VIRTUAL,
              })),
        stalls: list.flatMap((row, index) =>
          row.diagnostics?.stalledThreads === undefined
            ? []
            : [
                {
                  index,
                  ioStalls: {
                    source: IoStallSource.STACK,
                    samples: 60,
                    dThreadsAvg: row.diagnostics.stalledThreads,
                    dThreadsMax: 9,
                    categories: { fsync: row.diagnostics.stalledThreads, other: 0.5 },
                    topOffenders: [
                      { comm: "rustc", category: IoStallCategory.FSYNC, dThreadsAvg: 0.75 },
                    ],
                  },
                },
              ],
        ),
        net: list.flatMap((row, index) =>
          row.diagnostics?.downloadBps === undefined
            ? []
            : [
                {
                  index,
                  resources: [
                    {
                      resource: intern(RESOURCE),
                      rxBps: row.diagnostics.downloadBps,
                      cachedBps: 1024,
                      requests: 3,
                      source: NetworkResourceSource.URL_CACHE,
                    },
                  ],
                },
              ],
        ),
      };
    }),
  });
}
