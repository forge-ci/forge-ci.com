// Host-side operational telemetry: btrfs layer accounting (gh-runner#496),
// disk janitor status (gh-runner#561), and autonomous deploy mode (#475/#559).

export type BtrfsLayerSource = "btrfs" | "qgroup" | "partial" | "empty" | "unavailable" | "missing";

export interface BtrfsLayerFilesystem {
  readonly path: string;
  readonly total_bytes: number;
  readonly used_bytes: number;
  readonly free_bytes: number;
}

export interface BtrfsLayerUsage {
  readonly source: BtrfsLayerSource;
  readonly total_bytes: number | null;
  readonly exclusive_bytes: number | null;
  readonly shared_bytes: number | null;
}

export interface BtrfsLayerSummary {
  readonly total_bytes: number | null;
  readonly exclusive_bytes: number | null;
  readonly shared_bytes: number | null;
  readonly free_bytes: number;
  readonly cache_budget_bytes: number | null;
  readonly over_budget: boolean;
}

export interface BtrfsLayerAccounting {
  readonly observed_at: number;
  readonly filesystem: BtrfsLayerFilesystem;
  readonly layers: Readonly<Record<string, BtrfsLayerUsage>>;
  readonly summary: BtrfsLayerSummary;
}

export type DiskJanitorState = "ok" | "warn" | "prune" | "emergency";

export interface DiskJanitorMount {
  readonly path: string;
  readonly tier: string;
  readonly fs_type: string;
  readonly present: boolean;
  readonly state: DiskJanitorState;
  readonly total_gib: number | null;
  readonly used_gib: number | null;
  readonly avail_gib: number | null;
  readonly used_pct: number | null;
  readonly target_pct: number | null;
  readonly btrfs_unallocated_gib: number | null;
  readonly btrfs_unallocated_pct: number | null;
  readonly error: string | null;
}

export interface DiskJanitorGatesSquota {
  readonly path: string;
  readonly present: boolean;
  readonly state: DiskJanitorState;
  readonly source: string | null;
  readonly used_gib: number | null;
  readonly limit_gib: number | null;
  readonly used_pct: number | null;
  readonly budget_pct: number | null;
}

export interface DiskJanitorStatus {
  readonly observed_at: number;
  readonly overall_state: DiskJanitorState;
  readonly dry_run: boolean;
  readonly mounts: readonly DiskJanitorMount[];
  readonly gates_squota: DiskJanitorGatesSquota | null;
  readonly last_reclaim_bytes: Readonly<Record<string, number>>;
  readonly total_reclaimed_bytes: number;
  readonly actions_count: number;
  readonly skipped_locked: number;
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
}

export type DeployModePhase =
  | "idle"
  | "armed"
  | "draining"
  | "resetting"
  | "switching"
  | "rebooting"
  | "verifying"
  | "rolling_back"
  | "done"
  | "rolled_back"
  | "failed"
  | "expired"
  | "cancelled"
  | "unknown";

export type RedeployMode = "auto" | "warm" | "cold";

export interface DeployModeStatus {
  readonly phase: DeployModePhase;
  readonly updated_at: number;
  readonly deploy_id: string | null;
  readonly ref: string | null;
  readonly redeploy_mode: RedeployMode | null;
  readonly cold_reset_components: readonly string[];
  readonly needs_reboot: boolean;
  readonly held_external_drain: boolean;
  readonly clear_probes: number;
  readonly switch_attempts: number;
  readonly rollback_attempts: number;
  readonly reason: string | null;
  readonly last_error: string | null;
  readonly started_at: number | null;
  readonly completed_at: number | null;
}

export type MaterializeState = "running" | "ready" | "failed";
export type ProjectQuotaFsType = "xfs" | "btrfs";
export type StaticLaneStatusKind =
  "standing" | "unprovisioned" | "ready_for_dynamic_jit" | "exemption_stale";
export type PowerProfile = "performance" | "balanced" | "eco" | "custom" | "unmanaged";

export interface HostPowerStatus {
  readonly observed_at: number;
  readonly profile: PowerProfile;
  readonly cpu_power_w: number | null;
  readonly cpu_cap_w: number | null;
  readonly cpu_short_term_cap_w: number | null;
  readonly cpu_baseline_tdp_w: number | null;
  readonly chassis_power_w: number | null;
  readonly chassis_cap_w: number | null;
  readonly circuit_name: string | null;
  readonly circuit_max_continuous_w: number | null;
  readonly socket_watts: readonly number[];
  readonly avg_freq_mhz: number | null;
  readonly governor: string | null;
  readonly boost_enabled: boolean | null;
  readonly c_states_enabled: boolean | null;
  readonly cap_utilization_pct: number | null;
  readonly tdp_reduction_pct: number | null;
  readonly policy_drift: boolean;
}

export interface DispatcherHold {
  readonly lane: string;
  readonly kind: string;
  readonly reason: string;
  readonly started_at: number;
  readonly deadline: number;
}

export interface MaterializeBaseStatus {
  readonly base: string;
  readonly state: MaterializeState;
  readonly started_at: number;
  readonly elapsed_s: number;
  readonly timeout_s: number;
  readonly attempts: number;
  readonly last_error: string;
}

export interface LiveDriftCounts {
  readonly not_applied: number;
  readonly unmanaged: number;
  readonly pending_reboot: number;
}

export interface LiveDriftSummary {
  readonly counts: LiveDriftCounts;
  readonly enforce: boolean;
  readonly timestamp: number | null;
  readonly elapsed_s: number | null;
}

export interface ProjectQuotaEntry {
  readonly id: number;
  readonly used_bytes: number;
  readonly limit_bytes: number | null;
}

export interface ProjectQuotaStatus {
  readonly timestamp: number;
  readonly fs_type: ProjectQuotaFsType;
  readonly projects: Readonly<Record<string, ProjectQuotaEntry>>;
}

export interface StaticLaneStatus {
  readonly lane: string;
  readonly org: string | null;
  readonly count: number | null;
  readonly online: number | null;
  readonly busy: number | null;
  readonly idle: number | null;
  readonly status: StaticLaneStatusKind;
  readonly blocker: string | null;
  readonly reason: string;
  readonly preferred_path: string | null;
  readonly install_url: string | null;
  readonly discovered_installation_id: number | null;
}

export interface DispatcherTelemetry {
  readonly observed_at: number;
  readonly gh_runner_revision: string | null;
  readonly policy_hash: string | null;
  readonly knob_hash: string | null;
  readonly holds: readonly DispatcherHold[];
  readonly host_hold_reason: string | null;
  readonly lane_hold_reasons: Readonly<Record<string, string>>;
  readonly materialize: readonly MaterializeBaseStatus[];
  readonly live_drift: LiveDriftSummary | null;
  readonly project_quotas: ProjectQuotaStatus | null;
  readonly static_lanes: readonly StaticLaneStatus[];
}

export interface HostTelemetrySnapshot {
  readonly btrfs_layers?: BtrfsLayerAccounting;
  readonly disk_janitor?: DiskJanitorStatus;
  readonly deploy_mode?: DeployModeStatus;
  readonly dispatcher_telemetry?: DispatcherTelemetry;
  readonly power?: HostPowerStatus;
}

const BTRFS_SOURCES = new Set<string>([
  "btrfs",
  "qgroup",
  "partial",
  "empty",
  "unavailable",
  "missing",
]);
const JANITOR_STATES = new Set<string>(["ok", "warn", "prune", "emergency"]);
const DEPLOY_PHASES = new Set<string>([
  "idle",
  "armed",
  "draining",
  "resetting",
  "switching",
  "rebooting",
  "verifying",
  "rolling_back",
  "done",
  "rolled_back",
  "failed",
  "expired",
  "cancelled",
  "unknown",
]);
const ACTIVE_DEPLOY_PHASES = new Set<DeployModePhase>([
  "armed",
  "draining",
  "resetting",
  "switching",
  "rebooting",
  "verifying",
  "rolling_back",
]);
const REDEPLOY_MODES = new Set<string>(["auto", "warm", "cold"]);

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function posFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function nonNegFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function nullableNonNegInt(value: unknown): number | null {
  return nonNegInt(value) ?? null;
}

function nullableNonNegFinite(value: unknown): number | null {
  return nonNegFinite(value) ?? null;
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nullableStr(value: unknown): string | null {
  return nonEmptyStr(value) ?? null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function parseJanitorState(value: unknown): DiskJanitorState | undefined {
  return typeof value === "string" && JANITOR_STATES.has(value)
    ? (value as DiskJanitorState)
    : undefined;
}

function parseBtrfsSource(value: unknown): BtrfsLayerSource | undefined {
  return typeof value === "string" && BTRFS_SOURCES.has(value)
    ? (value as BtrfsLayerSource)
    : undefined;
}

function parseDeployPhase(value: unknown): DeployModePhase | undefined {
  return typeof value === "string" && DEPLOY_PHASES.has(value)
    ? (value as DeployModePhase)
    : undefined;
}

function parseRedeployMode(value: unknown): RedeployMode | null {
  return typeof value === "string" && REDEPLOY_MODES.has(value) ? (value as RedeployMode) : null;
}

/** Parse btrfs_layers payload, returning undefined when absent or malformed. */
export function parseBtrfsLayers(value: unknown): BtrfsLayerAccounting | undefined {
  const raw = asObject(value);
  if (raw === undefined) return undefined;
  const observedAt = posFinite(raw["observed_at"]);
  const fsRaw = asObject(raw["filesystem"]);
  const sumRaw = asObject(raw["summary"]);
  if (observedAt === undefined || fsRaw === undefined || sumRaw === undefined) return undefined;

  const fsPath = nonEmptyStr(fsRaw["path"]);
  const fsTotal = nonNegInt(fsRaw["total_bytes"]);
  const fsUsed = nonNegInt(fsRaw["used_bytes"]);
  const fsFree = nonNegInt(fsRaw["free_bytes"]);
  const sumFree = nonNegInt(sumRaw["free_bytes"]);
  if (
    fsPath === undefined ||
    fsTotal === undefined ||
    fsUsed === undefined ||
    fsFree === undefined ||
    sumFree === undefined
  ) {
    return undefined;
  }

  const layersRaw = asObject(raw["layers"]);
  const layers: Record<string, BtrfsLayerUsage> = {};
  if (layersRaw !== undefined) {
    for (const [key, item] of Object.entries(layersRaw)) {
      const entry = asObject(item);
      if (entry === undefined) continue;
      const source = parseBtrfsSource(entry["source"]);
      if (source === undefined) continue;
      layers[key] = {
        source,
        total_bytes: nullableNonNegInt(entry["total_bytes"]),
        exclusive_bytes: nullableNonNegInt(entry["exclusive_bytes"]),
        shared_bytes: nullableNonNegInt(entry["shared_bytes"]),
      };
    }
  }

  return {
    observed_at: observedAt,
    filesystem: {
      path: fsPath,
      total_bytes: fsTotal,
      used_bytes: fsUsed,
      free_bytes: fsFree,
    },
    layers,
    summary: {
      total_bytes: nullableNonNegInt(sumRaw["total_bytes"]),
      exclusive_bytes: nullableNonNegInt(sumRaw["exclusive_bytes"]),
      shared_bytes: nullableNonNegInt(sumRaw["shared_bytes"]),
      free_bytes: sumFree,
      cache_budget_bytes: nullableNonNegInt(sumRaw["cache_budget_bytes"]),
      over_budget: sumRaw["over_budget"] === true,
    },
  };
}

function parseJanitorMount(value: unknown): DiskJanitorMount | undefined {
  const raw = asObject(value);
  if (raw === undefined) return undefined;
  const path = nonEmptyStr(raw["path"]);
  const tier = nonEmptyStr(raw["tier"]);
  const fsType = nonEmptyStr(raw["fs_type"]);
  const state = parseJanitorState(raw["state"]);
  if (
    path === undefined ||
    tier === undefined ||
    fsType === undefined ||
    state === undefined ||
    typeof raw["present"] !== "boolean"
  ) {
    return undefined;
  }
  return {
    path,
    tier,
    fs_type: fsType,
    present: raw["present"],
    state,
    total_gib: nullableNonNegFinite(raw["total_gib"]),
    used_gib: nullableNonNegFinite(raw["used_gib"]),
    avail_gib: nullableNonNegFinite(raw["avail_gib"]),
    used_pct: nullableNonNegFinite(raw["used_pct"]),
    target_pct: nullableNonNegFinite(raw["target_pct"]),
    btrfs_unallocated_gib: nullableNonNegFinite(raw["btrfs_unallocated_gib"]),
    btrfs_unallocated_pct: nullableNonNegFinite(raw["btrfs_unallocated_pct"]),
    error: nullableStr(raw["error"]),
  };
}

function parseGatesSquota(value: unknown): DiskJanitorGatesSquota | null {
  const raw = asObject(value);
  if (raw === undefined) return null;
  const path = nonEmptyStr(raw["path"]);
  const state = parseJanitorState(raw["state"]);
  if (path === undefined || state === undefined || typeof raw["present"] !== "boolean") {
    return null;
  }
  return {
    path,
    present: raw["present"],
    state,
    source: nullableStr(raw["source"]),
    used_gib: nullableNonNegFinite(raw["used_gib"]),
    limit_gib: nullableNonNegFinite(raw["limit_gib"]),
    used_pct: nullableNonNegFinite(raw["used_pct"]),
    budget_pct: nullableNonNegFinite(raw["budget_pct"]),
  };
}

/** Parse disk_janitor payload, returning undefined when absent or malformed. */
export function parseDiskJanitor(value: unknown): DiskJanitorStatus | undefined {
  const raw = asObject(value);
  if (raw === undefined) return undefined;
  const observedAt = posFinite(raw["observed_at"]);
  const overallState = parseJanitorState(raw["overall_state"]);
  if (observedAt === undefined || overallState === undefined) return undefined;

  const mountsRaw = Array.isArray(raw["mounts"]) ? (raw["mounts"] as unknown[]) : [];
  const mounts: DiskJanitorMount[] = [];
  for (const item of mountsRaw) {
    const parsed = parseJanitorMount(item);
    if (parsed !== undefined) mounts.push(parsed);
  }

  const reclaimRaw = asObject(raw["last_reclaim_bytes"]);
  const lastReclaim: Record<string, number> = {};
  if (reclaimRaw !== undefined) {
    for (const [key, val] of Object.entries(reclaimRaw)) {
      const bytesVal = nonNegInt(val);
      if (bytesVal !== undefined) lastReclaim[key] = bytesVal;
    }
  }

  return {
    observed_at: observedAt,
    overall_state: overallState,
    dry_run: raw["dry_run"] === true,
    mounts,
    gates_squota: parseGatesSquota(raw["gates_squota"]),
    last_reclaim_bytes: lastReclaim,
    total_reclaimed_bytes: nonNegInt(raw["total_reclaimed_bytes"]) ?? 0,
    actions_count: nonNegInt(raw["actions_count"]) ?? 0,
    skipped_locked: nonNegInt(raw["skipped_locked"]) ?? 0,
    warnings: stringList(raw["warnings"]),
    errors: stringList(raw["errors"]),
  };
}

/** Parse deploy_mode payload, returning undefined when absent or malformed. */
export function parseDeployMode(value: unknown): DeployModeStatus | undefined {
  const raw = asObject(value);
  if (raw === undefined) return undefined;
  const phase = parseDeployPhase(raw["phase"]);
  const updatedAt = posFinite(raw["updated_at"]);
  if (phase === undefined || updatedAt === undefined) return undefined;

  return {
    phase,
    updated_at: updatedAt,
    deploy_id: nullableStr(raw["deploy_id"]),
    ref: nullableStr(raw["ref"]),
    redeploy_mode: parseRedeployMode(raw["redeploy_mode"]),
    cold_reset_components: stringList(raw["cold_reset_components"]),
    needs_reboot: raw["needs_reboot"] === true,
    held_external_drain: raw["held_external_drain"] === true,
    clear_probes: nonNegInt(raw["clear_probes"]) ?? 0,
    switch_attempts: nonNegInt(raw["switch_attempts"]) ?? 0,
    rollback_attempts: nonNegInt(raw["rollback_attempts"]) ?? 0,
    reason: nullableStr(raw["reason"]),
    last_error: nullableStr(raw["last_error"]),
    started_at: posFinite(raw["started_at"]) ?? null,
    completed_at: posFinite(raw["completed_at"]) ?? null,
  };
}

export function isActiveDeployMode(status: DeployModeStatus): boolean {
  return ACTIVE_DEPLOY_PHASES.has(status.phase);
}

const MATERIALIZE_STATES = new Set<string>(["running", "ready", "failed"]);
const PROJECT_QUOTA_FS_TYPES = new Set<string>(["xfs", "btrfs"]);
const STATIC_LANE_STATUSES = new Set<string>([
  "standing",
  "unprovisioned",
  "ready_for_dynamic_jit",
  "exemption_stale",
]);
const POWER_PROFILES = new Set<string>(["performance", "balanced", "eco", "custom", "unmanaged"]);

function nullableSignedFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nullableBool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** Parse host power telemetry payload, returning undefined when absent or malformed. */
export function parsePowerStatus(value: unknown): HostPowerStatus | undefined {
  const raw = asObject(value);
  if (raw === undefined) return undefined;
  const observedAt = posFinite(raw["observed_at"]);
  const profile = raw["profile"];
  if (observedAt === undefined || typeof profile !== "string" || !POWER_PROFILES.has(profile)) {
    return undefined;
  }
  const rawSockets = raw["socket_watts"];
  const socketWatts: number[] = [];
  if (Array.isArray(rawSockets)) {
    for (const item of rawSockets as unknown[]) {
      const w = nonNegFinite(item);
      if (w !== undefined) socketWatts.push(w);
    }
  }
  return {
    observed_at: observedAt,
    profile: profile as PowerProfile,
    cpu_power_w: nullableNonNegFinite(raw["cpu_power_w"]),
    cpu_cap_w: nullableNonNegFinite(raw["cpu_cap_w"]),
    cpu_short_term_cap_w: nullableNonNegFinite(raw["cpu_short_term_cap_w"]),
    cpu_baseline_tdp_w: nullableNonNegFinite(raw["cpu_baseline_tdp_w"]),
    chassis_power_w: nullableNonNegFinite(raw["chassis_power_w"]),
    chassis_cap_w: nullableNonNegFinite(raw["chassis_cap_w"]),
    circuit_name: nullableStr(raw["circuit_name"]),
    circuit_max_continuous_w: nullableNonNegFinite(raw["circuit_max_continuous_w"]),
    socket_watts: socketWatts,
    avg_freq_mhz: nullableNonNegFinite(raw["avg_freq_mhz"]),
    governor: nullableStr(raw["governor"]),
    boost_enabled: nullableBool(raw["boost_enabled"]),
    c_states_enabled: nullableBool(raw["c_states_enabled"]),
    cap_utilization_pct: nullableNonNegFinite(raw["cap_utilization_pct"]),
    tdp_reduction_pct: nullableSignedFinite(raw["tdp_reduction_pct"]),
    policy_drift: raw["policy_drift"] === true,
  };
}

function parseDispatcherHolds(value: unknown): DispatcherHold[] {
  if (!Array.isArray(value)) return [];
  const out: DispatcherHold[] = [];
  for (const item of value as unknown[]) {
    const rec = asObject(item);
    if (rec === undefined) continue;
    const lane = nonEmptyStr(rec["lane"]);
    const kind = nonEmptyStr(rec["kind"]);
    const startedAt = nonNegFinite(rec["started_at"]);
    const deadline = nonNegFinite(rec["deadline"]);
    if (
      lane === undefined ||
      kind === undefined ||
      startedAt === undefined ||
      deadline === undefined
    ) {
      continue;
    }
    out.push({
      lane,
      kind,
      reason: typeof rec["reason"] === "string" ? rec["reason"] : "",
      started_at: startedAt,
      deadline,
    });
  }
  return out;
}

function parseLaneHoldReasons(value: unknown): Record<string, string> {
  const raw = asObject(value);
  if (raw === undefined) return {};
  const out: Record<string, string> = {};
  for (const [lane, reason] of Object.entries(raw)) {
    const text = nonEmptyStr(reason);
    if (lane.length > 0 && text !== undefined) out[lane] = text;
  }
  return out;
}

function parseMaterializeList(value: unknown): MaterializeBaseStatus[] {
  if (!Array.isArray(value)) return [];
  const out: MaterializeBaseStatus[] = [];
  for (const item of value as unknown[]) {
    const rec = asObject(item);
    if (rec === undefined) continue;
    const base = nonEmptyStr(rec["base"]);
    const state = rec["state"];
    const startedAt = nonNegInt(rec["started_at"]);
    const timeoutS = nonNegInt(rec["timeout_s"]);
    const attempts = nonNegInt(rec["attempts"]);
    if (
      base === undefined ||
      typeof state !== "string" ||
      !MATERIALIZE_STATES.has(state) ||
      startedAt === undefined ||
      timeoutS === undefined ||
      timeoutS < 1 ||
      attempts === undefined ||
      attempts < 1
    ) {
      continue;
    }
    out.push({
      base,
      state: state as MaterializeState,
      started_at: startedAt,
      elapsed_s: nonNegFinite(rec["elapsed_s"]) ?? 0,
      timeout_s: timeoutS,
      attempts,
      last_error: typeof rec["last_error"] === "string" ? rec["last_error"] : "",
    });
  }
  return out;
}

function parseLiveDrift(value: unknown): LiveDriftSummary | null {
  const rec = asObject(value);
  if (rec === undefined || typeof rec["enforce"] !== "boolean") return null;
  const counts = asObject(rec["counts"]);
  if (counts === undefined) return null;
  const notApplied = nonNegInt(counts["not_applied"]);
  const unmanaged = nonNegInt(counts["unmanaged"]);
  const pendingReboot = nonNegInt(counts["pending_reboot"]);
  if (notApplied === undefined || unmanaged === undefined || pendingReboot === undefined) {
    return null;
  }
  return {
    counts: {
      not_applied: notApplied,
      unmanaged,
      pending_reboot: pendingReboot,
    },
    enforce: rec["enforce"],
    timestamp: nullableNonNegInt(rec["timestamp"]),
    elapsed_s: nullableNonNegFinite(rec["elapsed_s"]),
  };
}

function parseProjectQuotas(value: unknown): ProjectQuotaStatus | null {
  const rec = asObject(value);
  if (rec === undefined) return null;
  const timestamp = nonNegFinite(rec["timestamp"]);
  const fsType = rec["fs_type"];
  const projectsRaw = asObject(rec["projects"]);
  if (
    timestamp === undefined ||
    typeof fsType !== "string" ||
    !PROJECT_QUOTA_FS_TYPES.has(fsType) ||
    projectsRaw === undefined
  ) {
    return null;
  }
  const projects: Record<string, ProjectQuotaEntry> = {};
  for (const [name, item] of Object.entries(projectsRaw)) {
    const row = asObject(item);
    if (row === undefined || name.length === 0) continue;
    const id = nonNegInt(row["id"]);
    if (id === undefined) continue;
    projects[name] = {
      id,
      used_bytes: nonNegInt(row["used_bytes"]) ?? 0,
      limit_bytes: nullableNonNegInt(row["limit_bytes"]),
    };
  }
  return {
    timestamp,
    fs_type: fsType as ProjectQuotaFsType,
    projects,
  };
}

function nullableHttpsUrl(value: unknown): string | null {
  const url = nonEmptyStr(value);
  return url !== undefined && url.startsWith("https://") && !/[\s<>"']/.test(url) ? url : null;
}

function parseStaticLanes(value: unknown): StaticLaneStatus[] {
  if (!Array.isArray(value)) return [];
  const out: StaticLaneStatus[] = [];
  for (const item of value as unknown[]) {
    const rec = asObject(item);
    if (rec === undefined) continue;
    const lane = nonEmptyStr(rec["lane"]);
    if (lane === undefined) continue;
    const rawStatus = rec["status"];
    const status: StaticLaneStatusKind =
      typeof rawStatus === "string" && STATIC_LANE_STATUSES.has(rawStatus)
        ? (rawStatus as StaticLaneStatusKind)
        : "standing";
    const installId = nonNegInt(rec["discovered_installation_id"]);
    out.push({
      lane,
      org: nullableStr(rec["org"]),
      count: nullableNonNegInt(rec["count"]),
      online: nullableNonNegInt(rec["online"]),
      busy: nullableNonNegInt(rec["busy"]),
      idle: nullableNonNegInt(rec["idle"]),
      status,
      blocker: nullableStr(rec["blocker"]),
      reason: typeof rec["reason"] === "string" ? rec["reason"] : "",
      preferred_path: nullableStr(rec["preferred_path"]),
      install_url: nullableHttpsUrl(rec["install_url"]),
      discovered_installation_id: installId !== undefined && installId >= 1 ? installId : null,
    });
  }
  return out;
}

/** Parse dispatcher_telemetry payload, returning undefined when absent or malformed. */
export function parseDispatcherTelemetry(value: unknown): DispatcherTelemetry | undefined {
  const raw = asObject(value);
  if (raw === undefined) return undefined;
  const observedAt = posFinite(raw["observed_at"]);
  if (observedAt === undefined) return undefined;
  return {
    observed_at: observedAt,
    gh_runner_revision: nullableStr(raw["gh_runner_revision"]),
    policy_hash: nullableStr(raw["policy_hash"]),
    knob_hash: nullableStr(raw["knob_hash"]),
    holds: parseDispatcherHolds(raw["holds"]),
    host_hold_reason: nullableStr(raw["host_hold_reason"]),
    lane_hold_reasons: parseLaneHoldReasons(raw["lane_hold_reasons"]),
    materialize: parseMaterializeList(raw["materialize"]),
    live_drift: parseLiveDrift(raw["live_drift"]),
    project_quotas: parseProjectQuotas(raw["project_quotas"]),
    static_lanes: parseStaticLanes(raw["static_lanes"]),
  };
}
