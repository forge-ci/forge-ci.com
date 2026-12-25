// forge.telemetry.v1 messages as the values the dashboard's views read (#230).
//
// A decoded message becomes the same `Sample` shape the legacy JSON parsers in api.ts give,
// so a view cannot tell which wire format a value came from. Nothing here fetches or decodes
// bytes: telemetry-wire.ts is the binary boundary.

import type { DescMessage, MessageShape } from "@bufbuild/protobuf";
import { reflect } from "@bufbuild/protobuf/reflect";
import { unknown } from "valibot";

import {
  DEVICE_KEYS,
  DIAGNOSTIC_KEYS,
  stackStallCategories,
  stallCategories,
  VM_KEYS,
  type DeviceField,
  type DeviceValues,
  type DiagnosticField,
  type Diagnostics,
  type IoStalls,
  type NetworkResource,
  type NetworkResourceSource,
  type Sample,
  type StackStallCounts,
  type StackStalls,
  type StallOffender,
  type VmDiagnostics,
} from "./api";
import { parseValidatedJson } from "./api-validate";
import {
  CpuDiagnosticsSchema,
  DirtyMode,
  DiskPointSchema,
  DiskTotalsSchema,
  IoStallAveragesSchema,
  IoStallSource,
  JobCountsSchema,
  NetworkResourceSource as WireNetworkSource,
  PowerPointSchema,
  PowerProfile,
  PsiDiagnosticsSchema,
  SeedMode,
  StackStallCountsSchema,
  StackStallSource,
  VmDiagnosticsSchema,
  type Diagnostics as WireDiagnostics,
  type DiskPoint,
  type HostColdStateDelta,
  type IoStallDiagnostics,
  type PowerStatus,
  type RunnerLaneList,
  type SamplePoint,
  type StackStallDiagnostics,
  type VmDiagnostics as WireVmDiagnostics,
} from "./generated/telemetry_pb";

const DIAGNOSTIC_FIELDS = new Set<string>(DIAGNOSTIC_KEYS);
const DEVICE_FIELDS = new Set<string>(DEVICE_KEYS);
const VM_FIELDS = new Set<string>(VM_KEYS);
const STALL_FIELDS = new Set<string>(stallCategories);
const STACK_FIELDS = new Set<string>(stackStallCategories);

const NETWORK_SOURCES: ReadonlyMap<number, NetworkResourceSource> = new Map([
  [WireNetworkSource.URL_CACHE, "url-cache"],
  [WireNetworkSource.APT_CACHE, "apt-cache"],
  [WireNetworkSource.ACTIONS_CACHE, "actions-cache"],
  [WireNetworkSource.SNAPSHOT, "snapshot"],
  [WireNetworkSource.PROXY, "proxy"],
]);

const POWER_PROFILES: ReadonlyMap<number, string> = new Map([
  [PowerProfile.PERFORMANCE, "performance"],
  [PowerProfile.BALANCED, "balanced"],
  [PowerProfile.ECO, "eco"],
  [PowerProfile.CUSTOM, "custom"],
  [PowerProfile.UNMANAGED, "unmanaged"],
]);

const SEED_MODES: ReadonlyMap<number, string> = new Map([
  [SeedMode.WARM, "warm"],
  [SeedMode.COLD, "cold"],
  [SeedMode.LEADER, "leader"],
  [SeedMode.ELECT, "elect"],
  [SeedMode.NOKEY, "nokey"],
]);

interface CopyOptions {
  /** The field names to copy, after `prefix` is put in front of the schema name. */
  readonly allowed: ReadonlySet<string>;
  readonly prefix?: string;
  /**
   * Also copy a field that is not set, which for a proto3 field without presence means its
   * value is zero.
   */
  readonly everyField?: boolean;
}

/** Copy the numeric scalar fields of `message` into `out` under `prefix` + their schema name. */
function copyNumbers<Desc extends DescMessage>(
  out: Partial<Record<string, number>>,
  schema: Desc,
  message: MessageShape<Desc> | undefined,
  options: CopyOptions,
): void {
  if (message === undefined) return;
  const reflected = reflect(schema, message);
  for (const field of reflected.fields) {
    const name = (options.prefix ?? "") + field.name;
    if (field.fieldKind !== "scalar" || !options.allowed.has(name)) continue;
    if (options.everyField !== true && !reflected.isSet(field)) continue;
    const value: unknown = reflected.get(field);
    if (typeof value === "number" && Number.isFinite(value)) out[name] = value;
    else if (typeof value === "bigint") out[name] = Number(value);
  }
}

export function networkSource(value: number | undefined): NetworkResourceSource | undefined {
  return value === undefined ? undefined : NETWORK_SOURCES.get(value);
}

/** One network resource, or undefined for an entry the JSON parser would also drop. */
export function networkResource(entry: {
  readonly resource: string;
  readonly rxBps: number;
  readonly cachedBps: number;
  readonly requests?: number | undefined;
  readonly source?: number | undefined;
}): NetworkResource | undefined {
  const { resource, rxBps, cachedBps, requests } = entry;
  if (
    resource.length === 0 ||
    !Number.isFinite(rxBps) ||
    rxBps < 0 ||
    !Number.isFinite(cachedBps) ||
    cachedBps < 0
  ) {
    return undefined;
  }
  const source = networkSource(entry.source);
  return {
    resource,
    rxBps,
    cachedBps,
    ...(requests === undefined ? {} : { requests }),
    ...(source === undefined ? {} : { source }),
  };
}

export function ioStallsFromProto(message: IoStallDiagnostics | undefined): IoStalls | undefined {
  if (message === undefined) return undefined;
  const source =
    message.source === IoStallSource.STACK
      ? "stack"
      : message.source === IoStallSource.WCHAN
        ? "wchan"
        : undefined;
  if (source === undefined) return undefined;
  const categories: IoStalls["categories"] = {};
  copyNumbers(categories, IoStallAveragesSchema, message.categories, {
    allowed: STALL_FIELDS,
    everyField: true,
  });
  const topOffenders = message.topOffenders.flatMap((offender): StallOffender[] => {
    const category = stallCategories[offender.category - 1];
    if (category === undefined) return [];
    return [
      {
        comm: offender.comm,
        category,
        d_threads_avg: offender.dThreadsAvg,
        ...(offender.oDirectFds === undefined ? {} : { o_direct_fds: offender.oDirectFds }),
        ...(offender.oSyncFds === undefined ? {} : { o_sync_fds: offender.oSyncFds }),
        ...(offender.writeBps === undefined ? {} : { write_bps: offender.writeBps }),
      },
    ];
  });
  return {
    samples: message.samples,
    d_threads_avg: message.dThreadsAvg,
    d_threads_max: message.dThreadsMax,
    source,
    categories,
    topOffenders,
  };
}

export function stackStallsFromProto(
  message: StackStallDiagnostics | undefined,
): StackStalls | undefined {
  if (message === undefined) return undefined;
  const source =
    message.source === StackStallSource.EBPF
      ? "ebpf"
      : message.source === StackStallSource.PROXY
        ? "proxy"
        : undefined;
  if (source === undefined) return undefined;
  const counts = (value: StackStallDiagnostics["categories"]): StackStallCounts => {
    const out: StackStallCounts = {};
    copyNumbers(out, StackStallCountsSchema, value, { allowed: STACK_FIELDS, everyField: true });
    return out;
  };
  return {
    source,
    categories: counts(message.categories),
    cgroups: message.cgroups.slice(0, 16).map((group) => ({
      id: group.cgroupId.toString(),
      name: group.name,
      categories: counts(group.categories),
    })),
  };
}

function vmFromProto(message: WireVmDiagnostics | undefined): VmDiagnostics | undefined {
  if (message === undefined) return undefined;
  const numbers: Partial<Record<(typeof VM_KEYS)[number], number>> = {};
  copyNumbers(numbers, VmDiagnosticsSchema, message, { allowed: VM_FIELDS });
  if (message.dirtyMode === DirtyMode.RATIO) return { ...numbers, dirty_mode: "ratio" };
  if (message.dirtyMode === DirtyMode.BYTES) return { ...numbers, dirty_mode: "bytes" };
  return numbers;
}

// DiskPoint fields without presence: a zero is a reading, not an absence.
const DEVICE_ALWAYS = new Set<string>(["busy_pct", "queue_depth", "read_bps", "write_bps"]);

function deviceFromProto(disk: DiskPoint): DeviceValues {
  const set: Partial<Record<DeviceField, number>> = {};
  copyNumbers(set, DiskPointSchema, disk, { allowed: DEVICE_FIELDS });
  const always: Partial<Record<DeviceField, number>> = {};
  copyNumbers(always, DiskPointSchema, disk, { allowed: DEVICE_ALWAYS, everyField: true });
  return { ...always, ...set, isVirtual: disk.isVirtual === true };
}

export function diagnosticsFromProto(message: WireDiagnostics): Diagnostics {
  const counters: Partial<Record<DiagnosticField, number>> = {};
  const allowed = DIAGNOSTIC_FIELDS;
  copyNumbers(counters, CpuDiagnosticsSchema, message.cpu, { allowed });
  copyNumbers(counters, PsiDiagnosticsSchema, message.psi, { allowed, prefix: "psi_" });
  copyNumbers(counters, PowerPointSchema, message.power, { allowed });
  copyNumbers(counters, JobCountsSchema, message.jobs, { allowed, prefix: "jobs_" });
  copyNumbers(counters, DiskTotalsSchema, message.disk, { allowed, prefix: "disk_" });
  const vm = vmFromProto(message.vm);
  const stalls = ioStallsFromProto(message.ioStalls);
  const stacks = stackStallsFromProto(message.stackStalls);
  const netResources = message.netResources?.resources.flatMap((entry) => {
    const resource = networkResource(entry);
    return resource === undefined ? [] : [resource];
  });
  return {
    counters,
    devices: new Map(message.disks.map((disk) => [disk.device, deviceFromProto(disk)])),
    ...(netResources === undefined ? {} : { netResources }),
    ...(vm === undefined ? {} : { vm }),
    ...(stalls === undefined ? {} : { ioStalls: stalls }),
    ...(stacks === undefined ? {} : { stackStalls: stacks }),
  };
}

/** The hot part of a live sample: every field `/api/stream` sends except the cold blocks. */
export function sampleFromPoint(point: SamplePoint): Sample {
  const slots = point.ghRunnerSlots;
  const slotsAt = point.ghRunnerSlotsUpdatedAt;
  const jobs = point.ghJobsRunning === undefined ? undefined : Number(point.ghJobsRunning);
  const jobsAt = point.ghJobsUpdatedAt;
  return {
    ts: Number(point.tsMs) / 1000,
    cpu_pct: point.cpuPct,
    cpu_count: point.cpuCount,
    load1: point.load1,
    load5: point.load5,
    load15: point.load15,
    mem_total_bytes: Number(point.memTotalBytes),
    mem_used_bytes: Number(point.memUsedBytes),
    swap_total_bytes: Number(point.swapTotalBytes),
    swap_used_bytes: Number(point.swapUsedBytes),
    net_rx_bps: point.netRxBps,
    net_tx_bps: point.netTxBps,
    disk_read_bps: point.diskReadBps,
    disk_write_bps: point.diskWriteBps,
    uptime_s: point.uptimeS,
    ...(point.diagnostics === undefined
      ? {}
      : { diagnostics: diagnosticsFromProto(point.diagnostics) }),
    ...(slots !== undefined && slotsAt !== undefined && Number.isFinite(slotsAt) && slotsAt > 0
      ? { runnerCapacity: { slots, observedAt: slotsAt } }
      : {}),
    ...(jobs !== undefined &&
    Number.isSafeInteger(jobs) &&
    jobsAt !== undefined &&
    Number.isFinite(jobsAt) &&
    jobsAt > 0
      ? { runnerJobs: { count: jobs, observedAt: jobsAt } }
      : {}),
  };
}

function powerBlock(power: PowerStatus): Record<string, unknown> {
  return {
    observed_at: power.observedAt,
    profile: POWER_PROFILES.get(power.profile),
    cpu_power_w: power.cpuPowerW,
    cpu_cap_w: power.cpuCapW,
    cpu_short_term_cap_w: power.cpuShortTermCapW,
    cpu_baseline_tdp_w: power.cpuBaselineTdpW,
    chassis_power_w: power.chassisPowerW,
    chassis_cap_w: power.chassisCapW,
    circuit_name: power.circuitName,
    circuit_max_continuous_w: power.circuitMaxContinuousW,
    socket_watts: power.socketWatts,
    avg_freq_mhz: power.avgFreqMhz,
    governor: power.governor,
    boost_enabled: power.boostEnabled,
    c_states_enabled: power.cStatesEnabled,
    cap_utilization_pct: power.capUtilizationPct,
    tdp_reduction_pct: power.tdpReductionPct,
    policy_drift: power.policyDrift,
  };
}

function lanesBlock(list: RunnerLaneList): Record<string, unknown>[] {
  return list.lanes.map((lane) => ({
    name: lane.name,
    max: lane.maxSlots,
    busy: lane.busy,
    seed_mode: lane.seedMode === undefined ? undefined : SEED_MODES.get(lane.seedMode),
    seed_compile_s: lane.seedCompileS,
  }));
}

/**
 * The cold blocks a `HostColdStateDelta` carries, as the JSON values `/api/stream` and
 * `/api/hosts` give under the same names, ready for the parsers those payloads already use.
 * A block the delta does not carry is absent: the receiver keeps what it holds.
 */
export function coldBlocksFromDelta(delta: HostColdStateDelta): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const decoder = new TextDecoder();
  for (const [name, encoded] of Object.entries(delta.jsonBlocks)) {
    out[name] = parseValidatedJson(decoder.decode(encoded), unknown(), `cold block ${name}`);
  }
  if (delta.power !== undefined) out["power"] = powerBlock(delta.power);
  if (delta.ghLanes !== undefined) out["gh_lanes"] = lanesBlock(delta.ghLanes);
  return out;
}
