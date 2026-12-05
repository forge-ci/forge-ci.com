// Host-side operational telemetry: btrfs layer accounting (gh-runner#496),
// disk janitor status (gh-runner#561), and autonomous deploy mode (#475/#559).

import { deployPill } from "./app/hosts/telemetry-model";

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

export interface HostTelemetrySnapshot {
  readonly btrfs_layers?: BtrfsLayerAccounting;
  readonly disk_janitor?: DiskJanitorStatus;
  readonly deploy_mode?: DeployModeStatus;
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

// ---------------------------------------------------------------- legacy DOM

/** Deploy phase pill for views that are not React yet. */
export function renderDeployModePill(status: DeployModeStatus, prefix?: string): HTMLElement {
  const view = deployPill(status, prefix);
  const pill = document.createElement("span");
  pill.className = `status telemetry-pill telemetry-pill-${view.tone}`;
  for (const text of [view.icon, view.label]) {
    const part = document.createElement("span");
    part.textContent = text;
    pill.append(part);
  }
  pill.firstElementChild?.classList.add("status-icon");
  return pill;
}
