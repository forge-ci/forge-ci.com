// Host-side operational telemetry: btrfs layer accounting (gh-runner#496),
// disk janitor status (gh-runner#561), and autonomous deploy mode (#475/#559).

import { binaryBytes, pct } from "./format";
import { formatRelativeAge } from "./time";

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

// ---------------------------------------------------------------- DOM helpers

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

type PillTone = "ok" | "active" | "warn" | "error" | "muted";

function statusPill(tone: PillTone, icon: string, label: string): HTMLElement {
  const pill = el("span", `status telemetry-pill telemetry-pill-${tone}`);
  pill.append(el("span", "status-icon", icon), el("span", undefined, label));
  return pill;
}

function formatGiB(value: number): string {
  return `${value.toFixed(value >= 100 ? 0 : 1)} GiB`;
}

function formatLayerName(name: string): string {
  return name.replace(/_/g, " ");
}

function formatAge(now: number, timestamp: number): string {
  return formatRelativeAge(now - timestamp);
}

// ---------------------------------------------------------------- Deploy mode

const DEPLOY_PHASE_LABELS: Record<DeployModePhase, string> = {
  idle: "Idle",
  armed: "Armed",
  draining: "Draining",
  resetting: "Resetting",
  switching: "Switching",
  rebooting: "Rebooting",
  verifying: "Verifying",
  rolling_back: "Rolling back",
  done: "Done",
  rolled_back: "Rolled back",
  failed: "Failed",
  expired: "Expired",
  cancelled: "Cancelled",
  unknown: "Unknown",
};

function deployModePresentation(phase: DeployModePhase): { tone: PillTone; icon: string } {
  switch (phase) {
    case "done":
      return { tone: "ok", icon: "●" };
    case "armed":
    case "draining":
    case "resetting":
    case "switching":
    case "rebooting":
    case "verifying":
      return { tone: "active", icon: "◐" };
    case "rolling_back":
      return { tone: "warn", icon: "▲" };
    case "failed":
    case "rolled_back":
    case "expired":
      return { tone: "error", icon: "▲" };
    case "idle":
    case "cancelled":
    case "unknown":
      return { tone: "muted", icon: "○" };
  }
}

/** Compact pill badge for deploy mode phase (never colour alone). */
export function renderDeployModePill(status: DeployModeStatus, prefix?: string): HTMLElement {
  const { tone, icon } = deployModePresentation(status.phase);
  const label = DEPLOY_PHASE_LABELS[status.phase];
  return statusPill(tone, icon, prefix === undefined ? label : `${prefix} · ${label}`);
}

function appendDeployMetaItems(list: HTMLElement, status: DeployModeStatus): void {
  if (status.ref !== null) {
    const item = el("span", "telemetry-meta-item");
    item.append(el("span", "telemetry-meta-label", "Ref"), el("code", undefined, status.ref));
    list.append(item);
  }
  if (status.deploy_id !== null) {
    const item = el("span", "telemetry-meta-item");
    item.append(el("span", "telemetry-meta-label", "ID"), el("code", undefined, status.deploy_id));
    list.append(item);
  }
  if (status.redeploy_mode !== null) {
    const item = el("span", "telemetry-meta-item");
    item.append(
      el("span", "telemetry-meta-label", "Mode"),
      el("span", "telemetry-meta-val", status.redeploy_mode),
    );
    list.append(item);
  }
  if (status.clear_probes > 0 || status.phase === "draining") {
    const item = el("span", "telemetry-meta-item");
    item.append(
      el("span", "telemetry-meta-label", "Clear probes"),
      el("span", "telemetry-meta-val", String(status.clear_probes)),
    );
    list.append(item);
  }
  if (status.needs_reboot) {
    list.append(el("span", "telemetry-tag telemetry-tag-warn", "Reboot required"));
  }
  if (status.held_external_drain) {
    list.append(el("span", "telemetry-tag", "External drain held"));
  }
  if (status.switch_attempts > 0) {
    const item = el("span", "telemetry-meta-item");
    item.append(
      el("span", "telemetry-meta-label", "Switches"),
      el("span", "telemetry-meta-val", String(status.switch_attempts)),
    );
    list.append(item);
  }
  if (status.rollback_attempts > 0) {
    const item = el("span", "telemetry-meta-item");
    item.append(
      el("span", "telemetry-meta-label", "Rollbacks"),
      el("span", "telemetry-meta-val", String(status.rollback_attempts)),
    );
    list.append(item);
  }
  if (status.cold_reset_components.length > 0) {
    const item = el("span", "telemetry-meta-item");
    item.append(
      el("span", "telemetry-meta-label", "Cold reset"),
      el("code", undefined, status.cold_reset_components.join(", ")),
    );
    list.append(item);
  }
}

/** Host card section for autonomous deploy mode; null when absent. */
export function renderDeployModeSection(
  status: DeployModeStatus | undefined,
  now: number,
): HTMLElement | null {
  if (status === undefined) return null;
  const section = el("section", "host-telemetry host-telemetry-deploy");
  section.dataset["telemetry"] = "deploy-mode";

  const head = el("div", "host-telemetry-head");
  const titleGroup = el("div", "host-telemetry-title-group");
  titleGroup.append(
    el("h3", "host-telemetry-title", "Deploy mode"),
    el("span", "host-telemetry-age", formatAge(now, status.updated_at)),
  );
  head.append(titleGroup, renderDeployModePill(status));
  section.append(head);

  const meta = el("div", "telemetry-meta-row");
  appendDeployMetaItems(meta, status);
  if (meta.childElementCount > 0) section.append(meta);

  if (status.reason !== null) {
    section.append(el("p", "telemetry-note", status.reason));
  }
  if (status.last_error !== null) {
    section.append(el("p", "telemetry-alert telemetry-alert-error", status.last_error));
  }
  return section;
}

/** Compact deploy-mode block for Git Ops Fleet table cells; null when absent. */
export function renderDeployModeInline(status: DeployModeStatus | undefined): HTMLElement | null {
  if (status === undefined) return null;
  const box = el("div", "fleet-deploy-mode");
  box.dataset["telemetry"] = "fleet-deploy-mode";

  const head = el("div", "fleet-deploy-mode-head");
  head.append(renderDeployModePill(status, "Deploy mode"));
  box.append(head);

  const meta = el("div", "telemetry-meta-row");
  appendDeployMetaItems(meta, status);
  if (meta.childElementCount > 0) box.append(meta);

  if (status.reason !== null) {
    box.append(el("div", "telemetry-note", `Reason · ${status.reason}`));
  }
  if (status.last_error !== null) {
    box.append(el("div", "telemetry-alert telemetry-alert-error", `Error · ${status.last_error}`));
  }
  return box;
}

// ---------------------------------------------------------------- Btrfs layers

function formatNullableBytes(value: number | null): string {
  return value === null ? "—" : binaryBytes(value);
}

/** Host card section for Btrfs shared vs exclusive layer accounting; null when absent. */
export function renderBtrfsLayersSection(
  accounting: BtrfsLayerAccounting | undefined,
  now: number,
): HTMLElement | null {
  if (accounting === undefined) return null;
  const { summary, filesystem, layers } = accounting;

  const section = el("section", "host-telemetry host-telemetry-btrfs");
  section.dataset["telemetry"] = "btrfs-layers";

  const head = el("div", "host-telemetry-head");
  const titleGroup = el("div", "host-telemetry-title-group");
  titleGroup.append(
    el("h3", "host-telemetry-title", "Btrfs layers"),
    el("code", "host-telemetry-path", filesystem.path),
    el("span", "host-telemetry-age", formatAge(now, accounting.observed_at)),
  );
  head.append(titleGroup);
  if (summary.over_budget) {
    head.append(statusPill("error", "▲", "Over budget"));
  } else if (summary.cache_budget_bytes !== null) {
    head.append(statusPill("ok", "●", "Within budget"));
  }
  section.append(head);

  const summaryGrid = el("dl", "telemetry-kv");
  const summaryStats: [string, string, string | undefined][] = [
    ["Exclusive", formatNullableBytes(summary.exclusive_bytes), undefined],
    ["Shared", formatNullableBytes(summary.shared_bytes), undefined],
    ["Free", binaryBytes(summary.free_bytes), `of ${binaryBytes(filesystem.total_bytes)}`],
  ];
  if (summary.cache_budget_bytes !== null) {
    summaryStats.push([
      "Budget",
      binaryBytes(summary.cache_budget_bytes),
      summary.total_bytes === null ? undefined : `${binaryBytes(summary.total_bytes)} tracked`,
    ]);
  }
  for (const [label, value, sub] of summaryStats) {
    const cell = el("div");
    cell.append(el("dt", "tile-label", label), el("dd", "telemetry-kv-val", value));
    if (sub !== undefined) cell.append(el("div", "telemetry-kv-sub", sub));
    summaryGrid.append(cell);
  }
  section.append(summaryGrid);

  const entries = Object.entries(layers).sort(([aName, a], [bName, b]) => {
    const aSize = a.total_bytes ?? (a.exclusive_bytes ?? 0) + (a.shared_bytes ?? 0);
    const bSize = b.total_bytes ?? (b.exclusive_bytes ?? 0) + (b.shared_bytes ?? 0);
    return bSize !== aSize ? bSize - aSize : aName.localeCompare(bName);
  });

  if (entries.length > 0) {
    const maxBytes = Math.max(
      1,
      ...entries.map(([, u]) =>
        Math.max(u.total_bytes ?? 0, (u.exclusive_bytes ?? 0) + (u.shared_bytes ?? 0)),
      ),
    );

    const legend = el("div", "btrfs-legend");
    const exclItem = el("span", "btrfs-legend-item");
    exclItem.append(
      el("span", "btrfs-swatch btrfs-swatch-exclusive"),
      el("span", undefined, "Exclusive"),
    );
    const sharedItem = el("span", "btrfs-legend-item");
    sharedItem.append(
      el("span", "btrfs-swatch btrfs-swatch-shared"),
      el("span", undefined, "Shared"),
    );
    legend.append(exclItem, sharedItem);
    section.append(legend);

    const tableEl = el("table", "btrfs-table");
    const thead = el("thead");
    const headRow = el("tr");
    for (const col of ["Layer", "Exclusive", "Shared", "Split"]) {
      const th = el("th", undefined, col);
      th.scope = "col";
      headRow.append(th);
    }
    thead.append(headRow);
    const tbody = el("tbody");
    for (const [name, usage] of entries) {
      const tr = el("tr");
      const nameCell = el("th");
      nameCell.scope = "row";
      nameCell.append(el("span", "btrfs-layer-name", formatLayerName(name)));
      if (usage.source !== "btrfs") {
        nameCell.append(el("span", "btrfs-source-tag", usage.source));
      }
      const exclCell = el("td", "telemetry-num", formatNullableBytes(usage.exclusive_bytes));
      const sharedCell = el("td", "telemetry-num", formatNullableBytes(usage.shared_bytes));

      const barCell = el("td", "btrfs-bar-cell");
      const track = el("div", "btrfs-bar-track");
      const exclVal = usage.exclusive_bytes ?? 0;
      const sharedVal = usage.shared_bytes ?? 0;
      const exclPct = Math.min(100, (exclVal / maxBytes) * 100);
      const sharedPct = Math.min(100 - exclPct, (sharedVal / maxBytes) * 100);
      track.title = `${formatLayerName(name)}: ${formatNullableBytes(usage.exclusive_bytes)} exclusive, ${formatNullableBytes(usage.shared_bytes)} shared (${usage.source})`;
      if (exclPct > 0) {
        const exclSeg = el("span", "btrfs-bar-seg btrfs-bar-exclusive");
        exclSeg.style.width = `${exclPct.toFixed(1)}%`;
        track.append(exclSeg);
      }
      if (sharedPct > 0) {
        const sharedSeg = el("span", "btrfs-bar-seg btrfs-bar-shared");
        sharedSeg.style.width = `${sharedPct.toFixed(1)}%`;
        track.append(sharedSeg);
      }
      barCell.append(track);
      tr.append(nameCell, exclCell, sharedCell, barCell);
      tbody.append(tr);
    }
    tableEl.append(thead, tbody);
    section.append(tableEl);
  }

  return section;
}

// ---------------------------------------------------------------- Disk janitor

const JANITOR_LABELS: Record<DiskJanitorState, string> = {
  ok: "OK",
  warn: "Warn",
  prune: "Prune",
  emergency: "Emergency",
};

function janitorPresentation(state: DiskJanitorState): { tone: PillTone; icon: string } {
  switch (state) {
    case "ok":
      return { tone: "ok", icon: "●" };
    case "warn":
    case "prune":
      return { tone: "warn", icon: "▲" };
    case "emergency":
      return { tone: "error", icon: "✖" };
  }
}

function janitorPill(state: DiskJanitorState): HTMLElement {
  const { tone, icon } = janitorPresentation(state);
  return statusPill(tone, icon, JANITOR_LABELS[state]);
}

function formatReclaimBreakdown(map: Readonly<Record<string, number>>): string | undefined {
  const parts = Object.entries(map)
    .filter(([, bytesVal]) => bytesVal > 0)
    .sort(([, a], [, b]) => b - a)
    .map(([k, v]) => `${formatLayerName(k)}: ${binaryBytes(v)}`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Host card section for disk janitor status; null when absent. */
export function renderDiskJanitorSection(
  janitor: DiskJanitorStatus | undefined,
  now: number,
): HTMLElement | null {
  if (janitor === undefined) return null;
  const section = el("section", "host-telemetry host-telemetry-janitor");
  section.dataset["telemetry"] = "disk-janitor";

  const head = el("div", "host-telemetry-head");
  const titleGroup = el("div", "host-telemetry-title-group");
  titleGroup.append(
    el("h3", "host-telemetry-title", "Disk janitor"),
    el("span", "host-telemetry-age", formatAge(now, janitor.observed_at)),
  );
  const badges = el("div", "host-telemetry-badges");
  if (janitor.dry_run) badges.append(el("span", "telemetry-tag", "Dry run"));
  badges.append(janitorPill(janitor.overall_state));
  head.append(titleGroup, badges);
  section.append(head);

  const summaryGrid = el("dl", "telemetry-kv");
  const reclaimedCell = el("div");
  const reclaimBreakdown = formatReclaimBreakdown(janitor.last_reclaim_bytes);
  reclaimedCell.append(
    el("dt", "tile-label", "Reclaimed"),
    el("dd", "telemetry-kv-val", binaryBytes(janitor.total_reclaimed_bytes)),
  );
  if (reclaimBreakdown !== undefined) {
    reclaimedCell.title = reclaimBreakdown;
    reclaimedCell.append(el("div", "telemetry-kv-sub", reclaimBreakdown));
  }
  const actionsCell = el("div");
  actionsCell.append(
    el("dt", "tile-label", "Actions"),
    el("dd", "telemetry-kv-val", String(janitor.actions_count)),
  );
  if (janitor.skipped_locked > 0) {
    actionsCell.append(
      el("div", "telemetry-kv-sub", `${String(janitor.skipped_locked)} locked skipped`),
    );
  }
  summaryGrid.append(reclaimedCell, actionsCell);
  section.append(summaryGrid);

  if (janitor.mounts.length > 0 || janitor.gates_squota !== null) {
    const list = el("ul", "janitor-mounts");
    for (const mount of janitor.mounts) {
      const li = el("li", "janitor-mount-row");
      const info = el("div", "janitor-mount-info");
      info.append(
        el("code", "janitor-mount-path", mount.path),
        el("span", "janitor-mount-meta", `${mount.tier} · ${mount.fs_type}`),
      );
      const usageParts: string[] = [];
      if (!mount.present) {
        usageParts.push("missing");
      } else {
        if (mount.used_pct !== null) usageParts.push(`${pct(mount.used_pct)} used`);
        if (mount.used_gib !== null && mount.total_gib !== null) {
          usageParts.push(`${formatGiB(mount.used_gib)} / ${formatGiB(mount.total_gib)}`);
        }
        if (mount.btrfs_unallocated_pct !== null) {
          usageParts.push(`${pct(mount.btrfs_unallocated_pct)} unalloc`);
        }
      }
      const right = el("div", "janitor-mount-right");
      if (usageParts.length > 0) {
        right.append(el("span", "janitor-mount-usage", usageParts.join(" · ")));
      }
      right.append(janitorPill(mount.state));
      li.append(info, right);
      if (mount.error !== null) {
        li.append(
          el("div", "telemetry-alert telemetry-alert-error janitor-mount-error", mount.error),
        );
      }
      list.append(li);
    }

    if (janitor.gates_squota !== null) {
      const sq = janitor.gates_squota;
      const li = el("li", "janitor-mount-row");
      const info = el("div", "janitor-mount-info");
      info.append(
        el("code", "janitor-mount-path", sq.path),
        el(
          "span",
          "janitor-mount-meta",
          sq.source === null ? "gates squota" : `gates · ${sq.source}`,
        ),
      );
      const usageParts: string[] = [];
      if (!sq.present) {
        usageParts.push("missing");
      } else {
        if (sq.used_pct !== null) usageParts.push(`${pct(sq.used_pct)} used`);
        if (sq.used_gib !== null && sq.limit_gib !== null) {
          usageParts.push(`${formatGiB(sq.used_gib)} / ${formatGiB(sq.limit_gib)}`);
        }
      }
      const right = el("div", "janitor-mount-right");
      if (usageParts.length > 0) {
        right.append(el("span", "janitor-mount-usage", usageParts.join(" · ")));
      }
      right.append(janitorPill(sq.state));
      li.append(info, right);
      list.append(li);
    }
    section.append(list);
  }

  if (janitor.warnings.length > 0 || janitor.errors.length > 0) {
    const alerts = el("ul", "telemetry-alerts");
    for (const err of janitor.errors) {
      alerts.append(el("li", "telemetry-alert telemetry-alert-error", err));
    }
    for (const warn of janitor.warnings) {
      alerts.append(el("li", "telemetry-alert telemetry-alert-warn", warn));
    }
    section.append(alerts);
  }

  return section;
}

/** Build all present operational telemetry sections for a host card. */
export function renderHostTelemetry(telemetry: HostTelemetrySnapshot, now: number): HTMLElement[] {
  const sections: HTMLElement[] = [];
  const deploy = renderDeployModeSection(telemetry.deploy_mode, now);
  if (deploy !== null) sections.push(deploy);
  const btrfs = renderBtrfsLayersSection(telemetry.btrfs_layers, now);
  if (btrfs !== null) sections.push(btrfs);
  const janitor = renderDiskJanitorSection(telemetry.disk_janitor, now);
  if (janitor !== null) sections.push(janitor);
  return sections;
}
