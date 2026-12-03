import { fetchWithTimeout, SingleFlightTask } from "./async-runtime";
import { duration, pct } from "./format";
import { morph } from "./live-dom";

export const DEFAULT_RENDER_SPOOL_BYTES = 10 * 1000 ** 3; // Render 10 GB disk spool
export const DEFAULT_R2_BUDGET_BYTES = 8 * 1024 ** 3; // 8 GiB janitor cap
export const R2_FREE_TIER_BYTES = 10 * 1000 ** 3; // Cloudflare R2 10 GB free tier
export const RENDER_RELAY_RAM_CAP_BYTES = 512 * 1024 ** 2; // Render Starter 512 MiB limit
export const RENDER_RELAY_RAM_WARN_BYTES = 384 * 1024 ** 2; // 75% (384 MiB) warning threshold

export type RelayStatus = "online" | "degraded" | "unconfigured";

export interface ArtifactCacheCounters {
  readonly uploadsStarted: number;
  readonly uploadsCompleted: number;
  readonly uploadsFailed: number;
  readonly streamLeasesGranted: number;
  readonly r2RedirectsGranted: number;
  readonly bytesUploadedTotal: number;
  readonly bytesStreamedTotal: number;
  readonly r2CommitErrors: number;
  readonly directR2UploadsCompleted: number;
  readonly directR2BytesUploaded: number;
  readonly directR2FallbacksToRelay: number;
}

export interface ArtifactCacheAlert {
  readonly code: string;
  readonly severity: string;
  readonly message: string;
}

export interface JanitorSweepResult {
  readonly dryRun: boolean;
  readonly r2ObjectsScanned: number;
  readonly r2ExpiredDeleted: number;
  readonly r2BudgetEvicted: number;
  readonly spoolsUnlinked: number;
  readonly r2BytesBefore: number | null;
  readonly r2BytesAfter: number | null;
  readonly r2BytesReclaimed: number | null;
  readonly durationMs: number | null;
  readonly finishedAt: number | string | null;
  readonly warnings: readonly string[];
}

export interface ArtifactCacheStatus {
  readonly configured: boolean;
  readonly reachable: boolean;
  readonly error: string | null;
  readonly serviceUrl: string | null;
  readonly status: RelayStatus;
  readonly uptimeSecs: number | null;
  readonly activeEntries: number | null;
  readonly activeStreamLeases: number | null;
  readonly spoolBytesLive: number | null;
  readonly spoolDiskTotalBytes: number | null;
  readonly spoolDiskUsedBytes: number | null;
  readonly spoolDiskFreeBytes: number | null;
  readonly spoolUtilizationPct: number | null;
  readonly maxR2Bytes: number | null;
  readonly r2BytesUsed: number | null;
  readonly r2TtlSecs: number | null;
  readonly processRssBytes: number | null;
  readonly counters: ArtifactCacheCounters | null;
  readonly lastJanitorSweep: JanitorSweepResult | null;
  readonly alerts: readonly ArtifactCacheAlert[];
  readonly fetchedAt: number;
}

export interface HitRatioSummary {
  readonly streamLeases: number;
  readonly r2Redirects: number;
  readonly totalDownloads: number;
  readonly streamSharePct: number | null;
  readonly r2SharePct: number | null;
  readonly label: string;
  readonly detail: string;
}

export interface DirectR2SplitSummary {
  readonly directUploads: number;
  readonly totalUploads: number;
  readonly relayUploads: number;
  readonly directSharePct: number | null;
  readonly directBytes: number;
  readonly fallbacksToRelay: number;
  readonly label: string;
  readonly summaryText: string;
  readonly detail: string;
}

export interface RelayRssMetrics {
  readonly rssBytes: number;
  readonly capBytes: number;
  readonly warnBytes: number;
  readonly pct: number;
  readonly warn: boolean;
  readonly valueText: string;
  readonly detailText: string;
}

export interface CapacityBarMetrics {
  readonly usedBytes: number | null;
  readonly capBytes: number;
  readonly pct: number | null;
  readonly valueText: string;
  readonly detailText: string;
  readonly warn?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function optNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function numOrZero(value: unknown): number {
  return optNum(value) ?? 0;
}

function optStr(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseCounters(value: unknown): ArtifactCacheCounters | null {
  const raw = asRecord(value);
  if (raw === null) return null;
  return {
    uploadsStarted: numOrZero(raw["uploads_started"]),
    uploadsCompleted: numOrZero(raw["uploads_completed"]),
    uploadsFailed: numOrZero(raw["uploads_failed"]),
    streamLeasesGranted: numOrZero(raw["stream_leases_granted"]),
    r2RedirectsGranted: numOrZero(raw["r2_redirects_granted"]),
    bytesUploadedTotal: numOrZero(raw["bytes_uploaded_total"]),
    bytesStreamedTotal: numOrZero(raw["bytes_streamed_total"]),
    r2CommitErrors: numOrZero(raw["r2_commit_errors"]),
    directR2UploadsCompleted: numOrZero(raw["direct_r2_uploads_completed"]),
    directR2BytesUploaded: numOrZero(raw["direct_r2_bytes_uploaded"]),
    directR2FallbacksToRelay: numOrZero(raw["direct_r2_fallbacks_to_relay"]),
  };
}

export function parseJanitorSweepResult(value: unknown): JanitorSweepResult | null {
  const raw = asRecord(value);
  if (raw === null) return null;
  const warningsRaw = raw["warnings"];
  const warnings = Array.isArray(warningsRaw)
    ? warningsRaw.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
  const finishedRaw = raw["finished_at"];
  const finishedAt =
    typeof finishedRaw === "number" && Number.isFinite(finishedRaw)
      ? finishedRaw
      : typeof finishedRaw === "string" && finishedRaw.length > 0
        ? finishedRaw
        : null;
  return {
    dryRun: raw["dry_run"] === true,
    r2ObjectsScanned: numOrZero(raw["r2_objects_scanned"]),
    r2ExpiredDeleted: numOrZero(raw["r2_expired_deleted"]),
    r2BudgetEvicted: numOrZero(raw["r2_budget_evicted"]),
    spoolsUnlinked: numOrZero(raw["spools_unlinked"]),
    r2BytesBefore: optNum(raw["r2_bytes_before"]),
    r2BytesAfter: optNum(raw["r2_bytes_after"]),
    r2BytesReclaimed: optNum(raw["r2_bytes_reclaimed"]),
    durationMs: optNum(raw["duration_ms"]),
    finishedAt,
    warnings,
  };
}

function parseAlerts(value: unknown): ArtifactCacheAlert[] {
  if (!Array.isArray(value)) return [];
  const alerts: ArtifactCacheAlert[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.length > 0) {
      alerts.push({ code: item, severity: "warning", message: item });
      continue;
    }
    const raw = asRecord(item);
    if (raw === null) continue;
    const code = optStr(raw["code"]) ?? "alert";
    const message = optStr(raw["message"]) ?? code;
    const severity = optStr(raw["severity"]) ?? "warning";
    alerts.push({ code, severity, message });
  }
  return alerts;
}

function parseStatusKind(value: unknown, configured: boolean): RelayStatus {
  if (!configured) return "unconfigured";
  if (value === "online" || value === "degraded" || value === "unconfigured") return value;
  return "degraded";
}

export function parseArtifactCacheStatus(value: unknown): ArtifactCacheStatus {
  const raw = asRecord(value);
  if (raw === null) {
    throw new Error("artifact cache status: expected an object");
  }
  const configured = raw["configured"] === true;
  return {
    configured,
    reachable: raw["reachable"] === true,
    error: optStr(raw["error"]),
    serviceUrl: optStr(raw["service_url"]),
    status: parseStatusKind(raw["status"], configured),
    uptimeSecs: optNum(raw["uptime_secs"]),
    activeEntries: optNum(raw["active_entries"]),
    activeStreamLeases: optNum(raw["active_stream_leases"]),
    spoolBytesLive: optNum(raw["spool_bytes_live"]),
    spoolDiskTotalBytes: optNum(raw["spool_disk_total_bytes"]),
    spoolDiskUsedBytes: optNum(raw["spool_disk_used_bytes"]),
    spoolDiskFreeBytes: optNum(raw["spool_disk_free_bytes"]),
    spoolUtilizationPct: optNum(raw["spool_utilization_pct"]),
    maxR2Bytes: optNum(raw["max_r2_bytes"]),
    r2BytesUsed: optNum(raw["r2_bytes_used"]),
    r2TtlSecs: optNum(raw["r2_ttl_secs"]),
    processRssBytes: optNum(raw["process_rss_bytes"]),
    counters: parseCounters(raw["counters"]),
    lastJanitorSweep: parseJanitorSweepResult(raw["last_janitor_sweep"]),
    alerts: parseAlerts(raw["alerts"]),
    fetchedAt: numOrZero(raw["fetched_at"]),
  };
}

const BINARY_UNITS = ["B", "KiB", "MiB", "GiB", "TiB"] as const;

/** Format artifact storage byte sizes in IEC binary units (KiB / MiB / GiB). */
export function formatArtifactBytes(value: number | null): string {
  if (value === null || !Number.isFinite(value) || value < 0) return "—";
  let scaled = value;
  let unit = 0;
  while (scaled >= 1024 && unit < BINARY_UNITS.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : scaled >= 100 ? 0 : 1;
  return `${scaled.toFixed(digits)} ${BINARY_UNITS[unit] ?? "B"}`;
}

/** Format Render decimal GB disk size (10 GB = 10_000_000_000 B). */
export function formatDecimalBytes(value: number | null): string {
  if (value === null || !Number.isFinite(value) || value < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let scaled = value;
  let unit = 0;
  while (scaled >= 1000 && unit < units.length - 1) {
    scaled /= 1000;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : scaled >= 100 ? 0 : 1;
  return `${scaled.toFixed(digits)} ${units[unit] ?? "B"}`;
}

/** Compute cut-through stream vs. R2 redirect hit ratio from relay counters. */
export function computeHitRatio(counters: ArtifactCacheCounters | null): HitRatioSummary {
  const streamLeases = counters?.streamLeasesGranted ?? 0;
  const r2Redirects = counters?.r2RedirectsGranted ?? 0;
  const totalDownloads = streamLeases + r2Redirects;
  if (totalDownloads <= 0) {
    return {
      streamLeases,
      r2Redirects,
      totalDownloads: 0,
      streamSharePct: null,
      r2SharePct: null,
      label: "No transfers yet",
      detail: "0 stream leases · 0 R2 redirects",
    };
  }
  const streamSharePct = (100 * streamLeases) / totalDownloads;
  const r2SharePct = (100 * r2Redirects) / totalDownloads;
  return {
    streamLeases,
    r2Redirects,
    totalDownloads,
    streamSharePct,
    r2SharePct,
    label: `${pct(streamSharePct)} stream`,
    detail: `${String(streamLeases)} stream · ${String(r2Redirects)} R2 (${pct(r2SharePct)})`,
  };
}

export function computeSpoolUsage(status: ArtifactCacheStatus): CapacityBarMetrics {
  const capBytes =
    status.spoolDiskTotalBytes !== null && status.spoolDiskTotalBytes > 0
      ? status.spoolDiskTotalBytes
      : DEFAULT_RENDER_SPOOL_BYTES;
  const usedBytes = status.spoolDiskUsedBytes ?? status.spoolBytesLive;
  const computedPct =
    status.spoolUtilizationPct ??
    (usedBytes !== null && capBytes > 0 ? Math.min(100, (100 * usedBytes) / capBytes) : null);
  const clampedPct = computedPct === null ? null : Math.max(0, Math.min(100, computedPct));
  const valueText =
    clampedPct === null
      ? "—"
      : `${pct(clampedPct)} (${formatDecimalBytes(usedBytes)} / ${formatDecimalBytes(capBytes)})`;
  const parts: string[] = [];
  if (status.spoolBytesLive !== null)
    parts.push(`Live ${formatArtifactBytes(status.spoolBytesLive)}`);
  if (status.spoolDiskFreeBytes !== null) {
    parts.push(`Free ${formatDecimalBytes(status.spoolDiskFreeBytes)}`);
  }
  return {
    usedBytes,
    capBytes,
    pct: clampedPct,
    valueText,
    detailText: parts.length > 0 ? parts.join(" · ") : "Render 10 GB spool disk",
  };
}

/** Compute direct-to-R2 bypass split from relay upload counters. */
export function computeDirectR2Split(counters: ArtifactCacheCounters | null): DirectR2SplitSummary {
  const directUploads = Math.max(0, counters?.directR2UploadsCompleted ?? 0);
  const completedUploads = Math.max(0, counters?.uploadsCompleted ?? 0);
  const totalUploads = Math.max(completedUploads, directUploads);
  const relayUploads = Math.max(0, totalUploads - directUploads);
  const directBytes = Math.max(0, counters?.directR2BytesUploaded ?? 0);
  const fallbacksToRelay = Math.max(0, counters?.directR2FallbacksToRelay ?? 0);

  if (totalUploads <= 0) {
    return {
      directUploads,
      totalUploads: 0,
      relayUploads: 0,
      directSharePct: null,
      directBytes,
      fallbacksToRelay,
      label: "No uploads yet",
      summaryText: "Direct R2: 0 / 0 uploads",
      detail: "Direct R2: 0 / 0 uploads",
    };
  }

  const directSharePct = (100 * directUploads) / totalUploads;
  const pctStr = pct(directSharePct);
  const summaryParts = [
    `Direct R2: ${String(directUploads)} / ${String(totalUploads)} uploads (${pctStr})`,
  ];
  if (directBytes > 0) {
    summaryParts.push(formatArtifactBytes(directBytes));
  }
  const summaryText = summaryParts.join(" · ");
  const detailParts = [summaryText];
  if (fallbacksToRelay > 0) {
    detailParts.push(
      `${String(fallbacksToRelay)} relay fallback${fallbacksToRelay === 1 ? "" : "s"}`,
    );
  }
  return {
    directUploads,
    totalUploads,
    relayUploads,
    directSharePct,
    directBytes,
    fallbacksToRelay,
    label: `${pctStr} direct R2`,
    summaryText,
    detail: detailParts.join(" · "),
  };
}

/** Compute Render relay memory (RSS) headroom vs. 512 MiB Starter container cap. */
export function computeRelayRss(status: ArtifactCacheStatus): RelayRssMetrics | null {
  if (status.processRssBytes === null || status.processRssBytes < 0) return null;
  const rssBytes = status.processRssBytes;
  const capBytes = RENDER_RELAY_RAM_CAP_BYTES;
  const warnBytes = RENDER_RELAY_RAM_WARN_BYTES;
  const rawPct = (100 * rssBytes) / capBytes;
  const clampedPct = Math.max(0, Math.min(100, rawPct));
  const warn = rssBytes >= warnBytes;
  return {
    rssBytes,
    capBytes,
    warnBytes,
    pct: clampedPct,
    warn,
    valueText: `Relay RAM: ${formatArtifactBytes(rssBytes)} / ${formatArtifactBytes(capBytes)}`,
    detailText: warn
      ? `${pct(rawPct)} of 512 MiB Render limit · warning ≥ 384 MiB`
      : `${pct(rawPct)} of 512 MiB Render limit (warn ≥ 384 MiB)`,
  };
}

export function computeR2Budget(status: ArtifactCacheStatus): CapacityBarMetrics {
  const capBytes =
    status.maxR2Bytes !== null && status.maxR2Bytes > 0
      ? status.maxR2Bytes
      : DEFAULT_R2_BUDGET_BYTES;
  const exactUsed = status.r2BytesUsed ?? status.lastJanitorSweep?.r2BytesAfter ?? null;
  const usedBytes = exactUsed ?? status.counters?.bytesUploadedTotal ?? null;
  const estimated = exactUsed === null && usedBytes !== null;
  const rawPct =
    usedBytes !== null && usedBytes >= 0 && capBytes > 0 ? (100 * usedBytes) / capBytes : null;
  const clampedPct = rawPct === null ? null : Math.max(0, Math.min(100, rawPct));
  const freeTierPct =
    usedBytes !== null && usedBytes >= 0 && R2_FREE_TIER_BYTES > 0
      ? (100 * usedBytes) / R2_FREE_TIER_BYTES
      : null;
  const valueText =
    usedBytes === null || rawPct === null
      ? `Cap ${formatArtifactBytes(capBytes)} · 10 GB free tier`
      : `${pct(rawPct)} (${formatArtifactBytes(usedBytes)} / ${formatArtifactBytes(capBytes)})`;
  const parts: string[] = [];
  if (freeTierPct !== null) {
    parts.push(`${pct(freeTierPct)} of 10 GB free tier`);
  } else {
    parts.push("10 GB free tier");
  }
  if (estimated) parts.push("Cumulative uploads vs. janitor cap");
  else parts.push(`${formatArtifactBytes(capBytes)} janitor cap`);
  if (status.r2TtlSecs !== null) parts.push(`TTL ${duration(status.r2TtlSecs)}`);
  return {
    usedBytes,
    capBytes,
    pct: clampedPct,
    valueText,
    detailText: parts.join(" · "),
  };
}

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

function statusBadge(status: ArtifactCacheStatus): HTMLElement {
  const kind =
    status.status === "online" ? "live" : status.status === "degraded" ? "stale" : "none";
  const icon = kind === "live" ? "●" : kind === "stale" ? "▲" : "○";
  const label =
    status.status === "online"
      ? "Online"
      : status.status === "degraded"
        ? status.reachable
          ? "Degraded"
          : "Degraded · Offline"
        : "Unconfigured";
  const pill = el("span", `status status-${kind}`);
  pill.append(el("span", "status-icon", icon), el("span", undefined, label));
  return pill;
}

function renderCapacityBar(label: string, metrics: CapacityBarMetrics): HTMLElement {
  const fillPct = metrics.pct ?? 0;
  const isWarn = metrics.warn ?? fillPct >= 85;
  const wrap = el("div", isWarn ? "artifact-bar artifact-bar-warning" : "artifact-bar");
  const head = el("div", "artifact-bar-head");
  head.append(el("span", "tile-label", label), el("span", "artifact-bar-value", metrics.valueText));
  const track = el("div", "artifact-bar-track");
  track.setAttribute("role", "meter");
  track.setAttribute("aria-label", label);
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", "100");
  track.setAttribute("aria-valuenow", fillPct.toFixed(0));
  const fill = el("div", isWarn ? "artifact-bar-fill artifact-bar-warn" : "artifact-bar-fill");
  fill.style.width = `${fillPct.toFixed(1)}%`;
  track.append(fill);
  wrap.append(head, track, el("div", "tile-detail", metrics.detailText));
  return wrap;
}

function metricTile(label: string, value: string, detail?: string): HTMLElement {
  const box = el("div", "tile");
  box.append(el("div", "tile-label", label), el("div", "tile-value", value));
  if (detail !== undefined) box.append(el("div", "tile-detail", detail));
  return box;
}

export function buildArtifactCacheContent(status: ArtifactCacheStatus): HTMLElement[] {
  const head = el("div", "host-head");
  head.append(el("h2", undefined, "Artifact Cache"), statusBadge(status));

  const subtitle = status.configured
    ? status.uptimeSecs !== null
      ? `Cut-through spool & R2 relay · up ${duration(status.uptimeSecs)}`
      : "Cut-through spool & R2 relay"
    : "Artifact cache relay is not configured on this instance.";
  const nodes: HTMLElement[] = [head, el("p", "chart-desc", subtitle)];

  if (!status.configured) return nodes;

  if (status.error !== null) {
    const err = el("p", "artifact-alert artifact-alert-error", status.error);
    err.setAttribute("role", "status");
    nodes.push(err);
  }

  if (status.alerts.length > 0) {
    const alertList = el("ul", "artifact-alerts");
    alertList.setAttribute("aria-label", "Active artifact cache SLO alerts");
    for (const alert of status.alerts) {
      const li = el(
        "li",
        alert.severity === "critical" ? "artifact-alert artifact-alert-error" : "artifact-alert",
        `${alert.severity.toUpperCase()} · ${alert.message}`,
      );
      alertList.append(li);
    }
    nodes.push(alertList);
  }

  const ratio = computeHitRatio(status.counters);
  const directSplit = computeDirectR2Split(status.counters);
  const relayRss = computeRelayRss(status);
  const hasLeaseAlert = status.alerts.some((a) => a.code.toLowerCase().includes("lease"));
  const leasesDetail =
    status.activeStreamLeases === null
      ? "Stream leases unavailable"
      : `${String(status.activeStreamLeases)} active stream lease${status.activeStreamLeases === 1 ? "" : "s"}${hasLeaseAlert ? " (stalled)" : ""}`;

  const uploadsValue =
    status.counters === null
      ? "—"
      : `${String(status.counters.uploadsCompleted)} / ${String(status.counters.uploadsStarted)}`;
  const uploadsDetail =
    status.counters === null
      ? "Summary counters unavailable"
      : `${String(status.counters.uploadsFailed)} failed · ${String(status.counters.r2CommitErrors)} R2 commit err`;

  const directValue = status.counters === null ? "—" : directSplit.label;
  const directDetail =
    status.counters === null ? "Summary counters unavailable" : directSplit.detail;

  const tiles = el("div", "tiles artifact-tiles");
  tiles.append(
    metricTile(
      "Active entries",
      status.activeEntries === null ? "—" : String(status.activeEntries),
      leasesDetail,
    ),
    metricTile("Cut-through hit ratio", ratio.label, ratio.detail),
    metricTile("Uploads", uploadsValue, uploadsDetail),
    metricTile("Direct-R2 bypass", directValue, directDetail),
  );
  nodes.push(tiles);

  const bars = el("div", "artifact-bars");
  bars.append(
    renderCapacityBar("Render spool (10 GB)", computeSpoolUsage(status)),
    renderCapacityBar("Cloudflare R2 budget (8 GiB cap)", computeR2Budget(status)),
  );
  if (relayRss !== null) {
    bars.append(
      renderCapacityBar("Render relay memory", {
        usedBytes: relayRss.rssBytes,
        capBytes: relayRss.capBytes,
        pct: relayRss.pct,
        valueText: relayRss.valueText,
        detailText: relayRss.detailText,
        warn: relayRss.warn,
      }),
    );
  }
  nodes.push(bars);

  const details = el("details", "artifact-details");
  details.append(el("summary", undefined, "Relay telemetry & last janitor sweep"));
  const dl = el("dl", "artifact-kv");
  const rows: (readonly [string, string])[] = [
    ["Bytes uploaded", formatArtifactBytes(status.counters?.bytesUploadedTotal ?? null)],
    ["Bytes streamed", formatArtifactBytes(status.counters?.bytesStreamedTotal ?? null)],
    ["Direct-R2 bypass", status.counters === null ? "—" : directSplit.summaryText],
    ["Direct-R2 bytes", formatArtifactBytes(status.counters?.directR2BytesUploaded ?? null)],
    [
      "Direct-R2 fallbacks",
      status.counters === null ? "—" : String(status.counters.directR2FallbacksToRelay),
    ],
    [
      "Stream leases granted",
      status.counters === null ? "—" : String(status.counters.streamLeasesGranted),
    ],
    [
      "R2 redirects granted",
      status.counters === null ? "—" : String(status.counters.r2RedirectsGranted),
    ],
    [
      "Last janitor sweep",
      status.lastJanitorSweep === null
        ? "None recorded"
        : `Scanned ${String(status.lastJanitorSweep.r2ObjectsScanned)} · expired ${String(status.lastJanitorSweep.r2ExpiredDeleted)} · evicted ${String(status.lastJanitorSweep.r2BudgetEvicted)} · spools ${String(status.lastJanitorSweep.spoolsUnlinked)}`,
    ],
  ];
  if (relayRss !== null) {
    rows.splice(7, 0, [
      "Relay RAM (RSS)",
      `${formatArtifactBytes(relayRss.rssBytes)} / ${formatArtifactBytes(relayRss.capBytes)} (${pct(relayRss.pct)})`,
    ]);
  }
  for (const [key, val] of rows) {
    const pair = el("div");
    pair.append(el("dt", "tile-label", key), el("dd", undefined, val));
    dl.append(pair);
  }
  details.append(dl);
  nodes.push(details);

  return nodes;
}

export async function fetchArtifactCacheStatus(
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<ArtifactCacheStatus | null> {
  const response = await fetchWithTimeout(
    "/api/artifacts/status",
    {
      headers: { Accept: "application/json" },
      ...(signal === undefined ? {} : { signal }),
    },
    timeoutMs,
  );
  if (response.status === 404 || response.status === 401) return null;
  if (!response.ok) throw new Error(`/api/artifacts/status: HTTP ${String(response.status)}`);
  return parseArtifactCacheStatus((await response.json()) as unknown);
}

export interface ArtifactCacheCardOptions {
  readonly onOpenFull?: () => void;
}

function summaryMetric(label: string, value: string, warn = false): HTMLElement {
  const item = el(
    "span",
    warn ? "artifact-summary-metric artifact-summary-metric-warn" : "artifact-summary-metric",
  );
  item.append(
    el("span", "artifact-summary-metric-label", `${label} `),
    el("strong", "artifact-summary-metric-value", value),
  );
  return item;
}

export function buildArtifactCacheSummary(
  status: ArtifactCacheStatus,
  showFullLink = false,
): HTMLElement[] {
  const row = el("div", "artifact-summary-row");
  const titleGroup = el("div", "artifact-summary-title");
  titleGroup.append(el("h2", undefined, "Artifact Cache"), statusBadge(status));
  row.append(titleGroup);

  const metrics = el("div", "artifact-summary-metrics");
  if (status.configured) {
    const r2 = computeR2Budget(status);
    const spool = computeSpoolUsage(status);
    const ratio = computeHitRatio(status.counters);
    metrics.append(
      summaryMetric("R2", r2.pct === null ? "—" : pct(r2.pct), (r2.pct ?? 0) >= 85),
      summaryMetric("Spool", spool.pct === null ? "—" : pct(spool.pct), (spool.pct ?? 0) >= 85),
      summaryMetric("Hits", ratio.label),
    );
    if (status.alerts.length > 0) {
      const alertBadge = el(
        "span",
        "artifact-summary-alert",
        `${String(status.alerts.length)} alert${status.alerts.length === 1 ? "" : "s"}`,
      );
      metrics.append(alertBadge);
    }
  }
  row.append(metrics);

  if (showFullLink) {
    const jump = el("button", "artifact-summary-link", "Full stats in GitOps →");
    jump.type = "button";
    jump.dataset["artifactOpenFull"] = "true";
    row.append(jump);
  }
  return [row];
}

/** Self-contained dashboard card that hides itself cleanly when unconfigured. */
export class ArtifactCacheCard {
  readonly element: HTMLElement;
  readonly summaryElement: HTMLElement;
  private readonly onOpenFull: (() => void) | undefined;
  private latest: ArtifactCacheStatus | null = null;
  private readonly refreshTask = new SingleFlightTask();

  constructor(options?: ArtifactCacheCardOptions) {
    this.onOpenFull = options?.onOpenFull;
    this.element = el("section", "host-card artifact-cache-card");
    this.element.id = "gitops-artifact-cache";
    this.element.setAttribute("aria-label", "Artifact Cache");
    this.element.hidden = true;

    this.summaryElement = el("section", "host-card artifact-cache-summary");
    this.summaryElement.setAttribute("aria-label", "Artifact Cache summary");
    this.summaryElement.hidden = true;
    this.summaryElement.addEventListener("click", (event) => {
      if (this.onOpenFull === undefined || !(event.target instanceof Element)) return;
      if (event.target.closest("[data-artifact-open-full]") !== null) {
        this.onOpenFull();
      }
    });
  }

  update(status: ArtifactCacheStatus | null): void {
    this.latest = status;
    if (status?.configured !== true) {
      this.element.hidden = true;
      this.summaryElement.hidden = true;
      return;
    }
    this.element.hidden = false;
    this.summaryElement.hidden = false;
    morph(this.element, ...buildArtifactCacheContent(status));
    morph(this.summaryElement, ...buildArtifactCacheSummary(status, this.onOpenFull !== undefined));
  }

  async refresh(timeoutMs?: number): Promise<void> {
    await this.refreshTask.run(async (signal) => {
      try {
        const next = await fetchArtifactCacheStatus(signal, timeoutMs);
        if (signal.aborted) return;
        this.update(next);
      } catch {
        // Keep previous card state on transient client error; hide if never configured.
        if (!signal.aborted && this.latest === null) {
          this.element.hidden = true;
          this.summaryElement.hidden = true;
        }
      }
    }, "drop-if-running");
  }

  dispose(): void {
    this.refreshTask.dispose();
  }
}
