// Typed access to the backend. Every response is parsed from `unknown`, so a
// malformed payload fails loudly here instead of drawing nonsense.

import { parseStreamVersion, type StreamVersion } from "./app/stream/version";
import { fetchWithTimeout } from "./async-runtime";
import type { components } from "./generated/api-types";
import { type Hardware, parseHardware } from "./hardware";
import {
  type BtrfsLayerAccounting,
  type DeployModeStatus,
  type DiskJanitorStatus,
  type DispatcherTelemetry,
  type HostPowerStatus,
  parseBtrfsLayers,
  parseDeployMode,
  parseDiskJanitor,
  parseDispatcherTelemetry,
  parsePowerStatus,
} from "./host-telemetry";
import { parseLanes, type RunnerLane } from "./lanes";
import { type HostOperatingHours, parseOperatingHours } from "./operating-hours";

export type {
  BtrfsLayerAccounting,
  BtrfsLayerFilesystem,
  BtrfsLayerSource,
  BtrfsLayerSummary,
  BtrfsLayerUsage,
  DeployModePhase,
  DeployModeStatus,
  DiskJanitorGatesSquota,
  DiskJanitorMount,
  DiskJanitorState,
  DiskJanitorStatus,
  DispatcherHold,
  DispatcherTelemetry,
  HostPowerStatus,
  LiveDriftCounts,
  LiveDriftSummary,
  MaterializeBaseStatus,
  MaterializeState,
  PowerProfile,
  ProjectQuotaEntry,
  ProjectQuotaFsType,
  ProjectQuotaStatus,
  RedeployMode,
  StaticLaneStatus,
  StaticLaneStatusKind,
} from "./host-telemetry";

export const METRIC_FIELDS = [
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
] as const;

export type MetricName = (typeof METRIC_FIELDS)[number];
const diagnosticFields = [
  "cpu_on_pct",
  "cpu_iowait_pct",
  "cpu_steal_pct",
  "cpu_ci_jobs_pct",
  "cpu_attestation_pct",
  "cpu_system_other_pct",
  "cpu_max_core_pct",
  "cpu_busy_cores",
  "cpu_temp_max_c",
  "cpu_power_w",
  "cpu_power_cap_w",
  "chassis_power_w",
  "cpu_freq_avg_mhz",
  "jobs_ci_running",
  "jobs_attestation_running",
  "jobs_total_running",
  "psi_cpu_some_pct",
  "psi_io_some_pct",
  "psi_io_full_pct",
  "psi_memory_some_pct",
  "cpu_user_pct",
  "cpu_system_pct",
  "cpu_idle_pct",
  "cpu_throttled_pct",
  "cgroup_throttled_periods_pct",
  "cgroup_throttled_units",
  "procs_running",
  "procs_blocked",
  "psi_cpu_full_pct",
  "psi_memory_full_pct",
  "disk_flush_iops",
  "disk_flush_await_ms",
  "disk_discard_iops",
  "disk_discard_await_ms",
  "disk_max_queue_depth",
] as const;
const deviceFields = [
  "busy_pct",
  "queue_depth",
  "await_ms",
  "read_bps",
  "write_bps",
  "read_iops",
  "write_iops",
  "read_await_ms",
  "write_await_ms",
  "flush_iops",
  "flush_await_ms",
  "discard_iops",
  "discard_bps",
  "discard_await_ms",
  "in_flight",
] as const;
const vmFields = [
  "dirty_bytes",
  "writeback_bytes",
  "dirty_limit_bytes",
  "dirty_limit_pct",
  "dirty_background_limit_bytes",
  "dirty_background_pct",
  "write_cache_bytes",
  "write_cache_util_pct",
  "dirty_limit_ram_pct",
  "write_cancel_pct",
  "dirty_ratio",
  "dirty_background_ratio",
  "dirty_expire_centisecs",
  "xfs_syncd_centisecs",
  "pswpin_ps",
  "pswpout_ps",
  "pgmajfault_ps",
  "compact_stall_ps",
  "allocstall_ps",
  "pgscan_direct_ps",
  "workingset_refault_file_ps",
  "shmem_bytes",
  "shmem_ram_pct",
  "anon_pages_bytes",
  "slab_bytes",
  "slab_reclaimable_bytes",
  "slab_unreclaimable_bytes",
  "gh_slice_anon_bytes",
  "gh_slice_file_bytes",
  "gh_slice_shmem_bytes",
  "gh_slice_slab_bytes",
  "gh_slice_zswapped_bytes",
] as const;
export type DirtyMode = "ratio" | "bytes";
export type VmDiagnostics = Partial<Record<(typeof vmFields)[number], number>> & {
  readonly dirty_mode?: DirtyMode;
};
export const stallCategories = [
  "fsync",
  "syncfs",
  "btrfs_tx_commit",
  "btrfs_meta_rsv",
  "xfs_meta_log",
  "wbt_throttle",
  "discard_trim",
  "direct_io_writeback",
  "page_fault_read",
  "other",
] as const;
type StallCategory = (typeof stallCategories)[number];
export interface StallOffender {
  readonly comm: string;
  readonly category: StallCategory;
  readonly d_threads_avg: number;
  readonly o_direct_fds?: number;
  readonly o_sync_fds?: number;
  readonly write_bps?: number;
}
export interface IoStalls {
  readonly source: "stack" | "wchan";
  readonly samples?: number;
  readonly d_threads_avg?: number;
  readonly d_threads_max?: number;
  readonly categories: Partial<Record<StallCategory, number>>;
  readonly topOffenders: readonly StallOffender[];
}
export const stackStallCategories = [
  "fsync",
  "direct_io",
  "writeback",
  "journal",
  "other",
] as const;
export type StackStallCounts = Partial<Record<(typeof stackStallCategories)[number], number>>;
export interface StackStalls {
  readonly source: "ebpf" | "proxy";
  readonly categories: StackStallCounts;
  readonly cgroups: readonly {
    readonly id: string;
    readonly name: string;
    readonly categories: StackStallCounts;
  }[];
}
export const DIAGNOSTIC_KEYS = diagnosticFields;
export const DEVICE_KEYS = deviceFields;
export const VM_KEYS = vmFields;
export type DiagnosticField = (typeof diagnosticFields)[number];
export type DeviceField = (typeof deviceFields)[number];
type DiagnosticValues = Partial<Record<DiagnosticField, number>>;
export type DeviceValues = Partial<Record<DeviceField, number>> & { readonly isVirtual?: boolean };

export type NetworkResourceSource =
  "url-cache" | "apt-cache" | "actions-cache" | "snapshot" | "proxy";

const NETWORK_RESOURCE_SOURCES = new Set<string>([
  "url-cache",
  "apt-cache",
  "actions-cache",
  "snapshot",
  "proxy",
]);

export interface NetworkResource {
  readonly resource: string;
  readonly rxBps: number;
  readonly cachedBps: number;
  readonly requests?: number;
  readonly source?: NetworkResourceSource;
}

export interface Diagnostics {
  readonly counters: DiagnosticValues;
  readonly devices: ReadonlyMap<string, DeviceValues>;
  readonly netResources?: readonly NetworkResource[];
  readonly vm?: VmDiagnostics;
  readonly ioStalls?: IoStalls;
  readonly stackStalls?: StackStalls;
}

function parseNetworkResources(value: unknown): NetworkResource[] | undefined {
  if (value === null || value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const out: NetworkResource[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    const resource = raw["resource"];
    const rxBps = raw["rx_bps"];
    const cachedRaw = raw["cached_bps"];
    const cachedBps = cachedRaw === undefined ? 0 : cachedRaw;
    if (
      typeof resource !== "string" ||
      resource.length === 0 ||
      typeof rxBps !== "number" ||
      !Number.isFinite(rxBps) ||
      rxBps < 0 ||
      typeof cachedBps !== "number" ||
      !Number.isFinite(cachedBps) ||
      cachedBps < 0
    ) {
      continue;
    }
    const reqsRaw = raw["requests"];
    const requests =
      typeof reqsRaw === "number" && Number.isSafeInteger(reqsRaw) && reqsRaw >= 0
        ? reqsRaw
        : undefined;
    const srcRaw = raw["source"];
    const source =
      typeof srcRaw === "string" && NETWORK_RESOURCE_SOURCES.has(srcRaw)
        ? (srcRaw as NetworkResourceSource)
        : undefined;
    out.push({
      resource,
      rxBps,
      cachedBps,
      ...(requests === undefined ? {} : { requests }),
      ...(source === undefined ? {} : { source }),
    });
  }
  return out;
}

function optionalNumbers<K extends string>(
  value: unknown,
  fields: readonly K[],
): Partial<Record<K, number>> {
  const result: Partial<Record<K, number>> = {};
  const raw = record(value, "diagnostic counters");
  for (const field of fields) {
    const v = raw[field];
    if (typeof v === "number" && Number.isFinite(v)) result[field] = v;
  }
  return result;
}

function ioStalls(value: unknown): IoStalls | undefined {
  if (value === null || value === undefined) return undefined;
  const raw = record(value, "I/O stalls");
  const source = raw["source"];
  if (source !== "stack" && source !== "wchan") return undefined;
  const topOffenders = Array.isArray(raw["top_offenders"])
    ? (raw["top_offenders"] as unknown[]).flatMap((value): StallOffender[] => {
        const offender = record(value, "I/O stall offender");
        const comm = offender["comm"];
        const category = stallCategories.find((name) => name === offender["category"]);
        const fields = optionalNumbers(offender, [
          "d_threads_avg",
          "o_direct_fds",
          "o_sync_fds",
          "write_bps",
        ]);
        if (
          typeof comm !== "string" ||
          category === undefined ||
          fields.d_threads_avg === undefined
        )
          return [];
        return [{ ...fields, comm, category, d_threads_avg: fields.d_threads_avg }];
      })
    : [];
  return {
    ...optionalNumbers(raw, ["samples", "d_threads_avg", "d_threads_max"]),
    source,
    categories: optionalNumbers(raw["categories"], stallCategories),
    topOffenders,
  };
}

function stackStalls(value: unknown): StackStalls | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = record(value, "D-state stacks");
  const source = raw["source"];
  if (source !== "ebpf" && source !== "proxy") return undefined;
  const cgroups = Array.isArray(raw["cgroups"])
    ? (raw["cgroups"] as unknown[]).slice(0, 16).flatMap((value) => {
        const group = record(value, "D-state cgroup");
        const id = group["id"];
        const name = group["name"];
        if (typeof id !== "string" || typeof name !== "string") return [];
        return [
          { id, name, categories: optionalNumbers(group["categories"], stackStallCategories) },
        ];
      })
    : [];
  return { source, categories: optionalNumbers(raw["categories"], stackStallCategories), cgroups };
}

function parseVmDiagnostics(value: unknown): VmDiagnostics | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = record(value, "vm diagnostics");
  const numbers = optionalNumbers(raw, vmFields);
  const mode = raw["dirty_mode"];
  return mode === "ratio" || mode === "bytes" ? { ...numbers, dirty_mode: mode } : numbers;
}

function diagnostics(value: unknown): Diagnostics | undefined {
  if (value === null || value === undefined) return undefined;
  const raw = record(value, "diagnostics");
  const devices = new Map(
    Object.entries(record(raw["devices"], "diagnostics.devices")).map(
      ([name, values]) =>
        [
          name,
          {
            ...optionalNumbers(values, deviceFields),
            isVirtual: record(values, "device")["is_virtual"] === true,
          },
        ] as const,
    ),
  );
  const netResources = parseNetworkResources(raw["net_resources"]);
  const vm = parseVmDiagnostics(raw["vm"]);
  const stalls = ioStalls(raw["io_stalls"]);
  const stacks = stackStalls(raw["stack_stalls"]);
  return {
    counters: optionalNumbers(raw, diagnosticFields),
    devices,
    ...(netResources === undefined ? {} : { netResources }),
    ...(vm === undefined ? {} : { vm }),
    ...(stalls === undefined ? {} : { ioStalls: stalls }),
    ...(stacks === undefined ? {} : { stackStalls: stacks }),
  };
}

export interface AttestationOutputLine {
  readonly stream: "stdout" | "stderr";
  readonly text: string;
  readonly tMs?: number;
}

export interface AttestationStageTimings {
  readonly lockMs?: number;
  readonly preparationMs?: number;
  readonly commandMs?: number;
  readonly postprocessingMs?: number;
  readonly workerMs?: number;
  readonly publicationMs?: number;
}

export interface AttestationRequest {
  readonly command: string;
  readonly crate: string | null;
  readonly elapsedS: number;
  readonly cpuPct: number;
  readonly session?: string;
  readonly kind?: "paired" | "gate";
  readonly action?: string;
  readonly target?: string;
  readonly repo?: string;
  readonly branch?: string;
  readonly commit?: string;
  readonly slot?: number;
  readonly stage?: string;
  readonly stageElapsedS?: number;
  readonly startedAt?: number;
  readonly timings?: AttestationStageTimings;
  readonly outputLinesTotal?: number;
  readonly outputTruncated?: boolean;
  readonly outputTail?: readonly AttestationOutputLine[];
}

export interface RecentAttestation {
  readonly session: string;
  readonly kind: "paired" | "gate";
  readonly action: string;
  readonly crate: string | null;
  readonly target: string | null;
  readonly repo?: string;
  readonly branch?: string;
  readonly commit?: string;
  readonly slot?: number;
  readonly exitCode: number;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly timings?: AttestationStageTimings;
  readonly outputLinesTotal: number;
  readonly outputTruncated: boolean;
  readonly outputTail: readonly AttestationOutputLine[];
}

export interface AttestationPipelineHealth {
  readonly workerVersion?: string;
  readonly statsConfigured?: boolean;
  readonly statsOrigin?: string;
  readonly outboxPending?: number;
  readonly lastDeliveryOkAt?: number;
  readonly lastDeliveryError?: string;
}

export interface Attestation {
  readonly running: number;
  readonly cpuPct: number;
  readonly requests: readonly AttestationRequest[];
  readonly observedAt: number;
  readonly pipeline?: AttestationPipelineHealth;
  /** The paired worker's warm-slot limit, when soldr publishes it. */
  readonly slots?: number;
  readonly recent?: readonly RecentAttestation[];
}

function finiteOpt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function strOpt(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseOutputTail(value: unknown): AttestationOutputLine[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: AttestationOutputLine[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const line = item as Record<string, unknown>;
    const stream = line["stream"];
    const text = line["text"];
    if ((stream !== "stdout" && stream !== "stderr") || typeof text !== "string") continue;
    const tMs = finiteOpt(line["t_ms"]);
    out.push(tMs === undefined ? { stream, text } : { stream, text, tMs });
  }
  return out;
}

function parseStageTimings(value: unknown): AttestationStageTimings | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const lockMs = finiteOpt(raw["lock_ms"]);
  const preparationMs = finiteOpt(raw["preparation_ms"]);
  const commandMs = finiteOpt(raw["command_ms"]);
  const postprocessingMs = finiteOpt(raw["postprocessing_ms"]);
  const workerMs = finiteOpt(raw["worker_ms"]);
  const publicationMs = finiteOpt(raw["publication_ms"]);
  if (
    lockMs === undefined &&
    preparationMs === undefined &&
    commandMs === undefined &&
    postprocessingMs === undefined &&
    workerMs === undefined &&
    publicationMs === undefined
  ) {
    return undefined;
  }
  return {
    ...(lockMs === undefined ? {} : { lockMs }),
    ...(preparationMs === undefined ? {} : { preparationMs }),
    ...(commandMs === undefined ? {} : { commandMs }),
    ...(postprocessingMs === undefined ? {} : { postprocessingMs }),
    ...(workerMs === undefined ? {} : { workerMs }),
    ...(publicationMs === undefined ? {} : { publicationMs }),
  };
}

function parsePipelineHealth(value: unknown): AttestationPipelineHealth | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const workerVersion = strOpt(raw["worker_version"]);
  const statsConfigured =
    typeof raw["stats_configured"] === "boolean" ? raw["stats_configured"] : undefined;
  const statsOrigin = strOpt(raw["stats_origin"]);
  const outboxPending = finiteOpt(raw["outbox_pending"]);
  const lastDeliveryOkAt = finiteOpt(raw["last_delivery_ok_at"]);
  const lastDeliveryError = strOpt(raw["last_delivery_error"]);
  if (
    workerVersion === undefined &&
    statsConfigured === undefined &&
    statsOrigin === undefined &&
    outboxPending === undefined &&
    lastDeliveryOkAt === undefined &&
    lastDeliveryError === undefined
  ) {
    return undefined;
  }
  return {
    ...(workerVersion === undefined ? {} : { workerVersion }),
    ...(statsConfigured === undefined ? {} : { statsConfigured }),
    ...(statsOrigin === undefined ? {} : { statsOrigin }),
    ...(outboxPending === undefined ? {} : { outboxPending }),
    ...(lastDeliveryOkAt === undefined ? {} : { lastDeliveryOkAt }),
    ...(lastDeliveryError === undefined ? {} : { lastDeliveryError }),
  };
}

function parseRecentAttestations(value: unknown): RecentAttestation[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: RecentAttestation[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const raw = item as Record<string, unknown>;
    const session = strOpt(raw["session"]);
    const action = strOpt(raw["action"]);
    const exitCode = finiteOpt(raw["exit_code"]);
    const startedAt = finiteOpt(raw["started_at"]);
    const finishedAt = finiteOpt(raw["finished_at"]);
    if (
      session === undefined ||
      action === undefined ||
      exitCode === undefined ||
      startedAt === undefined ||
      finishedAt === undefined
    ) {
      continue;
    }
    const kind = raw["kind"] === "gate" ? "gate" : "paired";
    const timings = parseStageTimings(raw["timings"]);
    const repo = strOpt(raw["repo"]);
    const branch = strOpt(raw["branch"]);
    const commit = strOpt(raw["commit"]);
    const slot = finiteOpt(raw["slot"]);
    out.push({
      session,
      kind,
      action,
      crate: typeof raw["crate"] === "string" ? raw["crate"] : null,
      target: typeof raw["target"] === "string" ? raw["target"] : null,
      ...(repo === undefined ? {} : { repo }),
      ...(branch === undefined ? {} : { branch }),
      ...(commit === undefined ? {} : { commit }),
      ...(slot === undefined ? {} : { slot }),
      exitCode,
      startedAt,
      finishedAt,
      ...(timings === undefined ? {} : { timings }),
      outputLinesTotal: finiteOpt(raw["output_lines_total"]) ?? 0,
      outputTruncated: raw["output_truncated"] === true,
      outputTail: parseOutputTail(raw["output_tail"]) ?? [],
    });
  }
  return out;
}

/** Attestation work a host reported, or undefined when absent or malformed. */
export function parseAttestation(value: unknown): Attestation | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  const { running, cpu_pct: cpuPct, observed_at: observedAt, requests } = r;
  if (
    typeof running !== "number" ||
    typeof cpuPct !== "number" ||
    typeof observedAt !== "number" ||
    !Array.isArray(requests)
  ) {
    return undefined;
  }
  const parsed = requests.flatMap((item: unknown): AttestationRequest[] => {
    if (typeof item !== "object" || item === null) return [];
    const q = item as Record<string, unknown>;
    const { command, crate, elapsed_s: elapsedS, cpu_pct: pct } = q;
    if (typeof command !== "string" || typeof elapsedS !== "number" || typeof pct !== "number") {
      return [];
    }
    const session = strOpt(q["session"]);
    const kind = q["kind"] === "paired" || q["kind"] === "gate" ? q["kind"] : undefined;
    const action = strOpt(q["action"]);
    const target = strOpt(q["target"]);
    const repo = strOpt(q["repo"]);
    const branch = strOpt(q["branch"]);
    const commit = strOpt(q["commit"]);
    const slot = finiteOpt(q["slot"]);
    const stage = strOpt(q["stage"]);
    const stageElapsedS = finiteOpt(q["stage_elapsed_s"]);
    const startedAt = finiteOpt(q["started_at"]);
    const timings = parseStageTimings(q["timings"]);
    const outputLinesTotal = finiteOpt(q["output_lines_total"]);
    const outputTruncated =
      typeof q["output_truncated"] === "boolean" ? q["output_truncated"] : undefined;
    const outputTail = parseOutputTail(q["output_tail"]);
    return [
      {
        command,
        crate: typeof crate === "string" ? crate : null,
        elapsedS,
        cpuPct: pct,
        ...(session === undefined ? {} : { session }),
        ...(kind === undefined ? {} : { kind }),
        ...(action === undefined ? {} : { action }),
        ...(target === undefined ? {} : { target }),
        ...(repo === undefined ? {} : { repo }),
        ...(branch === undefined ? {} : { branch }),
        ...(commit === undefined ? {} : { commit }),
        ...(slot === undefined ? {} : { slot }),
        ...(stage === undefined ? {} : { stage }),
        ...(stageElapsedS === undefined ? {} : { stageElapsedS }),
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(timings === undefined ? {} : { timings }),
        ...(outputLinesTotal === undefined ? {} : { outputLinesTotal }),
        ...(outputTruncated === undefined ? {} : { outputTruncated }),
        ...(outputTail === undefined ? {} : { outputTail }),
      },
    ];
  });
  const pipeline = parsePipelineHealth(r["pipeline"]);
  const recent = parseRecentAttestations(r["recent"]);
  const slots = finiteOpt(r["slots"]);
  return {
    running,
    cpuPct,
    observedAt,
    requests: parsed,
    ...(pipeline === undefined ? {} : { pipeline }),
    ...(slots === undefined ? {} : { slots }),
    ...(recent === undefined || recent.length === 0 ? {} : { recent }),
  };
}

export interface AdminRun {
  readonly finishedAt: number;
  readonly durationS: number;
  readonly result: string;
  readonly exitStatus: number | null;
}

export interface AdminUnit {
  readonly name: string;
  readonly active: string;
  readonly sub: string;
  readonly oneshot: boolean;
  readonly lastRun: AdminRun | null;
}

export interface AdminJobs {
  readonly observedAt: number;
  readonly quickOnline: number;
  readonly quickBusy: number;
  readonly units: readonly AdminUnit[];
}

function parseAdminUnit(value: unknown): AdminUnit {
  const unit = record(value, "admin unit");
  const rawRun = unit["last_run"];
  const run =
    rawRun === null || rawRun === undefined ? null : record(rawRun, "admin unit last run");
  return {
    name: str(unit["name"], "admin unit name"),
    active: str(unit["active"], "admin unit state"),
    sub: str(unit["sub"], "admin unit substate"),
    oneshot: unit["oneshot"] === true,
    lastRun:
      run === null
        ? null
        : {
            finishedAt: num(run["finished_at"], "admin run finish"),
            durationS: num(run["duration_s"], "admin run duration"),
            result: str(run["result"], "admin run result"),
            exitStatus:
              run["exit_status"] === null || run["exit_status"] === undefined
                ? null
                : num(run["exit_status"], "admin run exit status"),
          },
  };
}

function parseAdminJobs(value: unknown): AdminJobs | undefined {
  if (value === null || value === undefined) return undefined;
  const jobs = record(value, "admin jobs");
  const units = jobs["units"];
  if (!Array.isArray(units)) throw new PayloadError("admin jobs units must be an array");
  return {
    observedAt: num(jobs["observed_at"], "admin jobs observed time"),
    quickOnline: num(jobs["quick_online"], "Quick runners online"),
    quickBusy: num(jobs["quick_busy"], "Quick runners busy"),
    units: units.map(parseAdminUnit),
  };
}

export type Sample = Readonly<Record<MetricName | "ts", number>> & {
  readonly diagnostics?: Diagnostics;
  readonly runnerCapacity?: { readonly slots: number; readonly observedAt: number };
  readonly runnerJobs?: { readonly count: number; readonly observedAt: number };
  readonly attestation?: Attestation;
  readonly runnerLanes?: readonly RunnerLane[];
  readonly adminJobs?: AdminJobs;
  readonly btrfs_layers?: BtrfsLayerAccounting;
  readonly disk_janitor?: DiskJanitorStatus;
  readonly deploy_mode?: DeployModeStatus;
  readonly dispatcher_telemetry?: DispatcherTelemetry;
  readonly power?: HostPowerStatus;
  readonly operating_hours?: HostOperatingHours;
};

/** The latest-only blocks of a sample: sent once per change on `/api/v2/stream`. */
export type SampleCold = Pick<
  Sample,
  | "attestation"
  | "runnerLanes"
  | "adminJobs"
  | "btrfs_layers"
  | "disk_janitor"
  | "deploy_mode"
  | "dispatcher_telemetry"
  | "power"
>;

export interface HostInfo {
  readonly id: string;
  readonly label: string;
  readonly role: string;
  readonly location: string;
}

export interface HostStatus {
  readonly host: HostInfo;
  readonly online: boolean;
  readonly lastSeen: number | null;
  readonly latest: Sample | null;
  readonly adminJobs?: AdminJobs;
  readonly hardware?: Hardware;
  readonly btrfs_layers?: BtrfsLayerAccounting;
  readonly disk_janitor?: DiskJanitorStatus;
  readonly deploy_mode?: DeployModeStatus;
  readonly dispatcher_telemetry?: DispatcherTelemetry;
  readonly power?: HostPowerStatus;
  readonly operating_hours?: HostOperatingHours;
}

export interface History {
  readonly now: number;
  readonly hosts: ReadonlyMap<string, Sample[]>;
}

export { acceptStreamVersion, parseStreamVersion, type StreamVersion } from "./app/stream/version";

export function parseStreamSnapshot(data: string): {
  readonly now: number;
  readonly hosts: HostStatus[];
  readonly gitOpsVersion: string | null;
  readonly gitOpsJobs: unknown;
  readonly version: string | null;
  readonly buildId: string | null;
} {
  const payload = record(JSON.parse(data) as unknown, "stream snapshot");
  const version = payload["gitops_version"];
  const cursor = payload["version"];
  const build = payload["build_id"];
  return {
    now: num(payload["now"], "snapshot.now"),
    hosts: parseHosts(payload["hosts"]),
    gitOpsVersion: typeof version === "string" ? version : null,
    gitOpsJobs: payload["gitops_jobs"],
    version: typeof cursor === "string" ? cursor : null,
    buildId: typeof build === "string" ? build : null,
  };
}

export interface SampleEvent {
  readonly host: string;
  readonly sample: Sample;
  readonly hardware?: Hardware;
}

class PayloadError extends Error {
  override name = "PayloadError";
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PayloadError(`${what}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function num(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PayloadError(`${what}: expected a finite number`);
  }
  return value;
}

function str(value: unknown, what: string): string {
  if (typeof value !== "string") throw new PayloadError(`${what}: expected a string`);
  return value;
}

function numArray(value: unknown, what: string): number[] {
  if (!Array.isArray(value)) throw new PayloadError(`${what}: expected an array`);
  return value.map((v: unknown, i) => num(v, `${what}[${String(i)}]`));
}

/** The cold blocks of a sample payload, under the names `/api/stream` gives them. */
export function parseSampleCold(r: Readonly<Record<string, unknown>>): SampleCold {
  const attestation = parseAttestation(r["attestation"]);
  const lanes = parseLanes(r["gh_lanes"]);
  const adminJobs = parseAdminJobs(r["admin_jobs"]);
  const btrfsLayers = parseBtrfsLayers(r["btrfs_layers"]);
  const diskJanitor = parseDiskJanitor(r["disk_janitor"]);
  const deployMode = parseDeployMode(r["deploy_mode"]);
  const dispatcherTelemetry = parseDispatcherTelemetry(r["dispatcher_telemetry"]);
  const power = parsePowerStatus(r["power"]);
  return {
    ...(attestation === undefined ? {} : { attestation }),
    ...(adminJobs === undefined ? {} : { adminJobs }),
    ...(lanes === undefined ? {} : { runnerLanes: lanes }),
    ...(btrfsLayers === undefined ? {} : { btrfs_layers: btrfsLayers }),
    ...(diskJanitor === undefined ? {} : { disk_janitor: diskJanitor }),
    ...(deployMode === undefined ? {} : { deploy_mode: deployMode }),
    ...(dispatcherTelemetry === undefined ? {} : { dispatcher_telemetry: dispatcherTelemetry }),
    ...(power === undefined ? {} : { power }),
  };
}

export function parseSample(value: unknown): Sample {
  const r = record(value, "sample");
  const out: Partial<Record<MetricName | "ts", number>> = { ts: num(r["ts"], "sample.ts") };
  for (const field of METRIC_FIELDS) out[field] = num(r[field], `sample.${field}`);
  const count = r["gh_jobs_running"];
  const observedAt = r["gh_jobs_updated_at"];
  const diag = diagnostics(r["diagnostics"]);
  const slots = r["gh_runner_slots"];
  const slotsAt = r["gh_runner_slots_updated_at"];
  const capacity =
    typeof slots === "number" &&
    Number.isSafeInteger(slots) &&
    slots >= 0 &&
    typeof slotsAt === "number" &&
    Number.isFinite(slotsAt) &&
    slotsAt > 0
      ? { runnerCapacity: { slots, observedAt: slotsAt } }
      : {};
  const sample: Sample = {
    ...(out as Sample),
    ...(diag === undefined ? {} : { diagnostics: diag }),
    ...capacity,
    ...parseSampleCold(r),
  };
  if (
    typeof count === "number" &&
    Number.isSafeInteger(count) &&
    count >= 0 &&
    typeof observedAt === "number" &&
    Number.isFinite(observedAt) &&
    observedAt > 0
  ) {
    return { ...sample, runnerJobs: { count, observedAt } };
  }
  return sample;
}

function parseHostInfo(value: unknown): HostInfo {
  const r = record(value, "host");
  return {
    id: str(r["id"], "host.id"),
    label: str(r["label"], "host.label"),
    role: str(r["role"], "host.role"),
    location: str(r["location"], "host.location"),
  };
}

function hardwareOf(value: unknown): { hardware?: Hardware } {
  const hardware = parseHardware(value);
  return hardware === undefined ? {} : { hardware };
}

export function parseHosts(value: unknown): HostStatus[] {
  if (!Array.isArray(value)) throw new PayloadError("hosts: expected an array");
  return value.map((item: unknown) => {
    const r = record(item, "host status");
    const adminJobs = parseAdminJobs(r["admin_jobs"]);
    const btrfsLayers = parseBtrfsLayers(r["btrfs_layers"]);
    const diskJanitor = parseDiskJanitor(r["disk_janitor"]);
    const deployMode = parseDeployMode(r["deploy_mode"]);
    const dispatcherTelemetry = parseDispatcherTelemetry(r["dispatcher_telemetry"]);
    const power = parsePowerStatus(r["power"]);
    const operatingHours = parseOperatingHours(r["operating_hours"]);
    return {
      host: parseHostInfo(r["host"]),
      online: r["online"] === true,
      lastSeen: r["last_seen"] === null ? null : num(r["last_seen"], "last_seen"),
      latest: r["latest"] === null ? null : parseSample(r["latest"]),
      ...hardwareOf(r["hardware"]),
      ...(adminJobs === undefined ? {} : { adminJobs }),
      ...(btrfsLayers === undefined ? {} : { btrfs_layers: btrfsLayers }),
      ...(diskJanitor === undefined ? {} : { disk_janitor: diskJanitor }),
      ...(deployMode === undefined ? {} : { deploy_mode: deployMode }),
      ...(dispatcherTelemetry === undefined ? {} : { dispatcher_telemetry: dispatcherTelemetry }),
      ...(power === undefined ? {} : { power }),
      ...(operatingHours === undefined ? {} : { operating_hours: operatingHours }),
    };
  });
}

export function parseHistory(value: unknown): History {
  const r = record(value, "history");
  const hosts = new Map<string, Sample[]>();
  for (const [id, raw] of Object.entries(record(r["hosts"], "history.hosts"))) {
    const series = record(raw, `history.${id}`);
    const ts = numArray(series["ts"], `${id}.ts`);
    const columns = record(series["columns"], `${id}.columns`);
    const rawDiagnostics = series["diagnostics"];
    const diag = Array.isArray(rawDiagnostics) ? rawDiagnostics.map(diagnostics) : [];
    const cols = new Map<MetricName, number[]>(
      METRIC_FIELDS.map((f) => [f, numArray(columns[f], `${id}.${f}`)]),
    );
    hosts.set(
      id,
      ts.map((t, i) => {
        const s: Partial<Record<MetricName | "ts", number>> = { ts: t };
        for (const f of METRIC_FIELDS) s[f] = cols.get(f)?.[i] ?? 0;
        const row = diag[i];
        return row === undefined ? (s as Sample) : { ...(s as Sample), diagnostics: row };
      }),
    );
  }
  return { now: num(r["now"], "history.now"), hosts };
}

export function parseSampleEvent(data: string): SampleEvent {
  const r = record(JSON.parse(data) as unknown, "event");
  return {
    host: str(r["host"], "event.host"),
    sample: parseSample(r["sample"]),
    ...hardwareOf(r["hardware"]),
  };
}

let buildHeaderObserver: ((buildId: string) => void) | null = null;

export function setBuildHeaderObserver(observer: ((buildId: string) => void) | null): void {
  buildHeaderObserver = observer;
}

async function getJson(
  path: string,
  signal?: AbortSignal,
): Promise<{ readonly data: unknown; readonly version: StreamVersion | null }> {
  const response = await fetchWithTimeout(path, {
    headers: { Accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  observeBuildHeader(response);
  if (!response.ok) throw new Error(`${path}: HTTP ${String(response.status)}`);
  return {
    data: (await response.json()) as unknown,
    version: responseStreamVersion(response),
  };
}

/** Report the build a response came from to the page's build tracker. */
export function observeBuildHeader(response: Response): void {
  const buildId = response.headers.get("X-Forge-Build");
  if (buildId !== null) buildHeaderObserver?.(buildId);
}

export function responseStreamVersion(response: Response): StreamVersion | null {
  return parseStreamVersion(response.headers.get("X-Forge-Stream-Version"));
}

export async function fetchHosts(
  signal?: AbortSignal,
): Promise<{ readonly hosts: HostStatus[]; readonly version: StreamVersion | null }> {
  const { data, version } = await getJson("/api/hosts", signal);
  return { hosts: parseHosts(data), version };
}

export type SlotBreakdown = components["schemas"]["SlotBreakdown"];
export type HostSlots = components["schemas"]["HostSlots"];
export type LaneSlots = components["schemas"]["LaneSlots"];
export type StaticSlots = components["schemas"]["StaticSlots"];
export type FleetEfficiencySummary = components["schemas"]["FleetEfficiencySummary"];

function parseEfficiencyProfiles(value: unknown): Record<string, number> {
  if (value === undefined || value === null) return {};
  const raw = record(value, "efficiency.profiles");
  const out: Record<string, number> = {};
  for (const [key, count] of Object.entries(raw)) {
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
      out[key] = count;
    }
  }
  return out;
}

export function parseFleetEfficiency(value: unknown): FleetEfficiencySummary {
  const row = record(value, "fleet efficiency");
  const optNum = (key: string): number | null => {
    const v = row[key];
    return v === undefined || v === null ? null : num(v, `efficiency.${key}`);
  };
  return {
    observed_at: num(row["observed_at"], "efficiency.observed_at"),
    reporting_hosts: num(row["reporting_hosts"], "efficiency.reporting_hosts"),
    total_cpu_power_w:
      row["total_cpu_power_w"] === undefined
        ? 0
        : num(row["total_cpu_power_w"], "efficiency.total_cpu_power_w"),
    total_cpu_cap_w: optNum("total_cpu_cap_w"),
    total_baseline_tdp_w: optNum("total_baseline_tdp_w"),
    watts_saved_w: optNum("watts_saved_w"),
    avg_tdp_reduction_pct: optNum("avg_tdp_reduction_pct"),
    total_chassis_power_w: optNum("total_chassis_power_w"),
    circuit_max_continuous_w: optNum("circuit_max_continuous_w"),
    circuit_headroom_pct: optNum("circuit_headroom_pct"),
    circuit_headroom_warn_pct:
      row["circuit_headroom_warn_pct"] === undefined
        ? 20
        : num(row["circuit_headroom_warn_pct"], "efficiency.circuit_headroom_warn_pct"),
    circuit_headroom_warn:
      row["circuit_headroom_warn"] === undefined ? false : Boolean(row["circuit_headroom_warn"]),
    avg_peak_cpu_temp_c: optNum("avg_peak_cpu_temp_c"),
    profiles: parseEfficiencyProfiles(row["profiles"]),
  };
}

export async function fetchEfficiency(signal?: AbortSignal): Promise<FleetEfficiencySummary> {
  const { data } = await getJson("/api/efficiency", signal);
  return parseFleetEfficiency(data);
}

function nullableNumber(value: unknown, name: string): number | null {
  return value === null ? null : num(value, name);
}

function slotRows<T>(
  value: unknown,
  name: string,
  parse: (row: Record<string, unknown>) => T,
): T[] {
  if (!Array.isArray(value)) throw new PayloadError(`${name}: expected an array`);
  return value.map((row: unknown) => parse(record(row, name)));
}

function parseLaneSlots(row: Record<string, unknown>): LaneSlots {
  return {
    lane: str(row["lane"], "lane"),
    cap: num(row["cap"], "cap"),
    busy: num(row["busy"], "busy"),
    starting: num(row["starting"], "starting"),
    idle: num(row["idle"], "idle"),
    free: num(row["free"], "free"),
    queued: num(row["queued"], "queued"),
    room: num(row["room"], "room"),
    blocked: num(row["blocked"], "blocked"),
    blocked_reason:
      row["blocked_reason"] === null ? null : str(row["blocked_reason"], "blocked_reason"),
  };
}

const STATIC_STATUS_KINDS = new Set<string>([
  "standing",
  "unprovisioned",
  "ready_for_dynamic_jit",
  "exemption_stale",
]);

function optionalNullableString(value: unknown, name: string): string | null {
  return value === undefined || value === null ? null : str(value, name);
}

function parseStaticStatusKind(value: unknown): NonNullable<StaticSlots["status"]> | null {
  return typeof value === "string" && STATIC_STATUS_KINDS.has(value)
    ? (value as NonNullable<StaticSlots["status"]>)
    : null;
}

function parseStaticSlots(fixed: Record<string, unknown>): StaticSlots {
  const status = parseStaticStatusKind(fixed["status"]) ?? "standing";
  return {
    lane: str(fixed["lane"], "static.lane"),
    cap: nullableNumber(fixed["cap"], "static.cap"),
    busy: nullableNumber(fixed["busy"], "static.busy"),
    idle: nullableNumber(fixed["idle"] ?? null, "static.idle"),
    org: optionalNullableString(fixed["org"], "static.org"),
    online: nullableNumber(fixed["online"] ?? null, "static.online"),
    status,
    blocker: optionalNullableString(fixed["blocker"], "static.blocker"),
    reason: optionalNullableString(fixed["reason"], "static.reason"),
    preferred_path: optionalNullableString(fixed["preferred_path"], "static.preferred_path"),
    install_url: optionalNullableString(fixed["install_url"], "static.install_url"),
    discovered_installation_id: nullableNumber(
      fixed["discovered_installation_id"] ?? null,
      "static.discovered_installation_id",
    ),
  };
}

function parseHostSlots(row: Record<string, unknown>): HostSlots {
  const fixed = row["static"] === null ? null : record(row["static"], "static");
  const staticLanesRaw = row["static_lanes"];
  return {
    host: str(row["host"], "host"),
    dynamic_cap: nullableNumber(row["dynamic_cap"], "dynamic_cap"),
    busy: num(row["busy"], "busy"),
    starting: num(row["starting"], "starting"),
    idle: num(row["idle"], "idle"),
    free: nullableNumber(row["free"], "free"),
    lanes: slotRows(row["lanes"], "lanes", parseLaneSlots),
    static: fixed === null ? null : parseStaticSlots(fixed),
    static_lanes:
      staticLanesRaw === undefined
        ? []
        : slotRows(staticLanesRaw, "static_lanes", parseStaticSlots),
    mem_available_bytes: nullableNumber(row["mem_available_bytes"], "mem_available_bytes"),
    memory_psi_pct: nullableNumber(row["memory_psi_pct"], "memory_psi_pct"),
    io_psi_pct: nullableNumber(row["io_psi_pct"], "io_psi_pct"),
  };
}

export async function fetchSlotBreakdown(signal: AbortSignal): Promise<SlotBreakdown> {
  const { data } = await getJson("/api/utilization/slots", signal);
  const row = record(data, "slot breakdown");
  return {
    hosts: slotRows(row["hosts"], "slot hosts", parseHostSlots),
    fleet: slotRows(row["fleet"], "slot fleet", (lane) => ({
      lane: str(lane["lane"], "fleet.lane"),
      busy: nullableNumber(lane["busy"], "fleet.busy"),
      queued: nullableNumber(lane["queued"], "fleet.queued"),
      ...(lane["static"] === true ? { static: true } : {}),
      ...(lane["static_status"] !== undefined
        ? { static_status: parseStaticStatusKind(lane["static_status"]) }
        : {}),
      ...(lane["blocker"] !== undefined
        ? { blocker: optionalNullableString(lane["blocker"], "fleet.blocker") }
        : {}),
      ...(lane["reason"] !== undefined
        ? { reason: optionalNullableString(lane["reason"], "fleet.reason") }
        : {}),
      ...(lane["install_url"] !== undefined
        ? { install_url: optionalNullableString(lane["install_url"], "fleet.install_url") }
        : {}),
    })),
  };
}

export async function fetchHistory(
  seconds: number,
  signal?: AbortSignal,
): Promise<History & { readonly version: StreamVersion | null }> {
  const { data, version } = await getJson(`/api/history?seconds=${String(seconds)}`, signal);
  return { ...parseHistory(data), version };
}
