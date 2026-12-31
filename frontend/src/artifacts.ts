import { fetchWithTimeout } from "./async-runtime";
import { duration, pct } from "./format";

export const ARTIFACT_STORAGE = Object.freeze({
  defaultRenderSpoolBytes: 10 * 1000 ** 3, // Render 10 GB disk spool
  defaultR2BudgetBytes: 8 * 1024 ** 3, // 8 GiB janitor cap
  r2FreeTierBytes: 10 * 1000 ** 3, // Cloudflare R2 10 GB free tier
} as const);
export const RELAY_RAM = Object.freeze({
  capBytes: 512 * 1024 ** 2, // Render Starter 512 MiB limit
  warnBytes: 384 * 1024 ** 2, // 75% (384 MiB) warning threshold
} as const);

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
      : ARTIFACT_STORAGE.defaultRenderSpoolBytes;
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
  const capBytes = RELAY_RAM.capBytes;
  const warnBytes = RELAY_RAM.warnBytes;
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
      : ARTIFACT_STORAGE.defaultR2BudgetBytes;
  const exactUsed = status.r2BytesUsed ?? status.lastJanitorSweep?.r2BytesAfter ?? null;
  const usedBytes = exactUsed ?? status.counters?.bytesUploadedTotal ?? null;
  const estimated = exactUsed === null && usedBytes !== null;
  const rawPct =
    usedBytes !== null && usedBytes >= 0 && capBytes > 0 ? (100 * usedBytes) / capBytes : null;
  const clampedPct = rawPct === null ? null : Math.max(0, Math.min(100, rawPct));
  const freeTierPct =
    usedBytes !== null && usedBytes >= 0 && ARTIFACT_STORAGE.r2FreeTierBytes > 0
      ? (100 * usedBytes) / ARTIFACT_STORAGE.r2FreeTierBytes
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
