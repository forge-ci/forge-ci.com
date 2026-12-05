// The Artifact Cache card (Git Ops > Jobs) and its one-line summary (Utilization).
import type { ReactElement } from "react";

import {
  computeDirectR2Split,
  computeHitRatio,
  computeR2Budget,
  computeRelayRss,
  computeSpoolUsage,
  formatArtifactBytes,
  type ArtifactCacheStatus,
  type CapacityBarMetrics,
} from "../../artifacts";
import { duration, pct } from "../../format";
import { cn } from "../cn";
import {
  CARD_HEAD,
  CHART_DESC,
  H2_ROW,
  PILL,
  STATUS_ICON,
  TILE_DETAIL,
  TILE_GRID,
  TILE_LABEL,
  TILE_VALUE,
} from "../ui/dashboard";

/** At this share of a budget a bar or metric turns to its warning color. */
const WARN_PCT = 85;

const BADGES = {
  online: ["live", "●"],
  degraded: ["stale", "▲"],
  unconfigured: ["none", "○"],
} as const;

function badgeLabel(status: ArtifactCacheStatus): string {
  if (status.status === "online") return "Online";
  if (status.status === "unconfigured") return "Unconfigured";
  return status.reachable ? "Degraded" : "Degraded · Offline";
}

function StatusBadge({ status }: { readonly status: ArtifactCacheStatus }): ReactElement {
  const [kind, icon] = BADGES[status.status];
  return (
    <span className={PILL} data-status={kind}>
      <span className={STATUS_ICON[kind]}>{icon}</span>
      <span>{badgeLabel(status)}</span>
    </span>
  );
}

function CapacityBar(props: {
  readonly label: string;
  readonly metrics: CapacityBarMetrics;
}): ReactElement {
  const { label, metrics } = props;
  const fillPct = metrics.pct ?? 0;
  const warn = metrics.warn ?? fillPct >= WARN_PCT;
  return (
    <div
      className={cn(
        "flex flex-col gap-[5px] rounded-lg border px-3 py-2.5",
        warn ? "border-warning bg-warning-tint" : "border-line bg-page",
      )}
      data-warn={warn ? "" : undefined}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className={TILE_LABEL}>{label}</span>
        <span className="text-[12px] font-semibold text-ink tabular-nums">{metrics.valueText}</span>
      </div>
      <div
        className="h-2 w-full overflow-hidden rounded-full bg-grid"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Number(fillPct.toFixed(0))}
      >
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-[160ms] ease-[ease]",
            warn ? "bg-warning" : "bg-series-1",
          )}
          style={{ width: `${fillPct.toFixed(1)}%` }}
        />
      </div>
      <div className={TILE_DETAIL}>{metrics.detailText}</div>
    </div>
  );
}

function Tile(props: {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
}): ReactElement {
  return (
    <div>
      <div className={TILE_LABEL}>{props.label}</div>
      <div className={TILE_VALUE}>{props.value}</div>
      <div className={TILE_DETAIL}>{props.detail}</div>
    </div>
  );
}

function leasesDetail(status: ArtifactCacheStatus): string {
  const leases = status.activeStreamLeases;
  if (leases === null) return "Stream leases unavailable";
  const stalled = status.alerts.some((alert) => alert.code.toLowerCase().includes("lease"));
  return `${String(leases)} active stream lease${leases === 1 ? "" : "s"}${stalled ? " (stalled)" : ""}`;
}

const NO_COUNTERS = "Summary counters unavailable";

function Tiles({ status }: { readonly status: ArtifactCacheStatus }): ReactElement {
  const { counters } = status;
  const ratio = computeHitRatio(counters);
  const direct = computeDirectR2Split(counters);
  return (
    <div className={`${TILE_GRID} mt-2.5 grid-cols-[repeat(auto-fit,minmax(180px,1fr))]`}>
      <Tile
        label="Active entries"
        value={status.activeEntries === null ? "—" : String(status.activeEntries)}
        detail={leasesDetail(status)}
      />
      <Tile label="Cut-through hit ratio" value={ratio.label} detail={ratio.detail} />
      <Tile
        label="Uploads"
        value={
          counters === null
            ? "—"
            : `${String(counters.uploadsCompleted)} / ${String(counters.uploadsStarted)}`
        }
        detail={
          counters === null
            ? NO_COUNTERS
            : `${String(counters.uploadsFailed)} failed · ${String(counters.r2CommitErrors)} R2 commit err`
        }
      />
      <Tile
        label="Direct-R2 bypass"
        value={counters === null ? "—" : direct.label}
        detail={counters === null ? NO_COUNTERS : direct.detail}
      />
    </div>
  );
}

function Bars({ status }: { readonly status: ArtifactCacheStatus }): ReactElement {
  const rss = computeRelayRss(status);
  return (
    <div className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(260px,1fr))] gap-3.5">
      <CapacityBar label="Render spool (10 GB)" metrics={computeSpoolUsage(status)} />
      <CapacityBar label="Cloudflare R2 budget (8 GiB cap)" metrics={computeR2Budget(status)} />
      {rss !== null && (
        <CapacityBar
          label="Render relay memory"
          metrics={{
            usedBytes: rss.rssBytes,
            capBytes: rss.capBytes,
            pct: rss.pct,
            valueText: rss.valueText,
            detailText: rss.detailText,
            warn: rss.warn,
          }}
        />
      )}
    </div>
  );
}

function telemetryRows(status: ArtifactCacheStatus): (readonly [string, string])[] {
  const { counters, lastJanitorSweep: sweep } = status;
  const count = (value: number | undefined): string => (value === undefined ? "—" : String(value));
  const rss = computeRelayRss(status);
  const rows: (readonly [string, string])[] = [
    ["Bytes uploaded", formatArtifactBytes(counters?.bytesUploadedTotal ?? null)],
    ["Bytes streamed", formatArtifactBytes(counters?.bytesStreamedTotal ?? null)],
    ["Direct-R2 bypass", counters === null ? "—" : computeDirectR2Split(counters).summaryText],
    ["Direct-R2 bytes", formatArtifactBytes(counters?.directR2BytesUploaded ?? null)],
    ["Direct-R2 fallbacks", count(counters?.directR2FallbacksToRelay)],
    ["Stream leases granted", count(counters?.streamLeasesGranted)],
    ["R2 redirects granted", count(counters?.r2RedirectsGranted)],
  ];
  if (rss !== null) {
    rows.push([
      "Relay RAM (RSS)",
      `${formatArtifactBytes(rss.rssBytes)} / ${formatArtifactBytes(rss.capBytes)} (${pct(rss.pct)})`,
    ]);
  }
  rows.push([
    "Last janitor sweep",
    sweep === null
      ? "None recorded"
      : `Scanned ${String(sweep.r2ObjectsScanned)} · expired ${String(sweep.r2ExpiredDeleted)} · evicted ${String(sweep.r2BudgetEvicted)} · spools ${String(sweep.spoolsUnlinked)}`,
  ]);
  return rows;
}

const ALERT = "m-0 rounded-md border bg-page px-2.5 py-1.5 text-[12px] text-ink";

function Alerts({ status }: { readonly status: ArtifactCacheStatus }): ReactElement {
  return (
    <>
      {status.error !== null && (
        <p className={cn(ALERT, "border-series-3")} role="status">
          {status.error}
        </p>
      )}
      {status.alerts.length > 0 && (
        <ul
          className="mt-2 mb-0 flex list-none flex-col gap-1.5 p-0"
          aria-label="Active artifact cache SLO alerts"
        >
          {status.alerts.map((alert) => (
            <li
              key={`${alert.code}:${alert.message}`}
              className={cn(
                ALERT,
                alert.severity === "critical" ? "border-series-3" : "border-warning",
              )}
            >
              {`${alert.severity.toUpperCase()} · ${alert.message}`}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function subtitle(status: ArtifactCacheStatus): string {
  if (!status.configured) return "Artifact cache relay is not configured on this instance.";
  return status.uptimeSecs === null
    ? "Cut-through spool & R2 relay"
    : `Cut-through spool & R2 relay · up ${duration(status.uptimeSecs)}`;
}

/** The full card. An unconfigured relay shows only the heading and why. */
export function ArtifactCacheContent({
  status,
}: {
  readonly status: ArtifactCacheStatus;
}): ReactElement {
  return (
    <>
      <div className={CARD_HEAD}>
        {/* The card sits in Git Ops and takes the size of its section heading. */}
        <h2 className={`${H2_ROW} text-[length:clamp(20px,2.2vw,24px)]`}>Artifact Cache</h2>
        <StatusBadge status={status} />
      </div>
      <p className={CHART_DESC}>{subtitle(status)}</p>
      {status.configured && (
        <>
          <Alerts status={status} />
          <Tiles status={status} />
          <Bars status={status} />
          <details className="mt-3 border-t border-line pt-2.5">
            <summary className="cursor-pointer text-[12.5px] text-ink-secondary">
              Relay telemetry & last janitor sweep
            </summary>
            <dl className="mt-2.5 mb-0 grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-2.5">
              {telemetryRows(status).map(([label, value]) => (
                <div key={label}>
                  <dt className={TILE_LABEL}>{label}</dt>
                  <dd className="mt-0.5 mb-0 ml-0 text-[13px] text-ink tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
          </details>
        </>
      )}
    </>
  );
}

function SummaryMetric(props: {
  readonly label: string;
  readonly value: string;
  readonly warn?: boolean;
}): ReactElement {
  return (
    <span className="text-ink-secondary">
      <span>{`${props.label} `}</span>
      <strong className={cn("font-semibold", props.warn === true ? "text-warning" : "text-ink")}>
        {props.value}
      </strong>
    </span>
  );
}

function SummaryMetrics({ status }: { readonly status: ArtifactCacheStatus }): ReactElement {
  const r2 = computeR2Budget(status).pct;
  const spool = computeSpoolUsage(status).pct;
  const alerts = status.alerts.length;
  return (
    <>
      <SummaryMetric label="R2" value={r2 === null ? "—" : pct(r2)} warn={(r2 ?? 0) >= WARN_PCT} />
      <SummaryMetric
        label="Spool"
        value={spool === null ? "—" : pct(spool)}
        warn={(spool ?? 0) >= WARN_PCT}
      />
      <SummaryMetric label="Hits" value={computeHitRatio(status.counters).label} />
      {alerts > 0 && (
        <span className="rounded-full border border-warning bg-warning-wash px-2 py-0.5 text-[12px] font-semibold text-ink">
          {`${String(alerts)} alert${alerts === 1 ? "" : "s"}`}
        </span>
      )}
    </>
  );
}

/** One line: status, three headline numbers, and optionally a link to the full card. */
export function ArtifactCacheSummary(props: {
  readonly status: ArtifactCacheStatus;
  /** When given, the summary ends with a button that opens the full card. */
  readonly onOpenFull?: (() => void) | undefined;
}): ReactElement {
  const { status } = props;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
      <div className="inline-flex items-center gap-2.5">
        <h2 className={`${H2_ROW} text-[14px]`}>Artifact Cache</h2>
        <StatusBadge status={status} />
      </div>
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2 text-[12.5px] tabular-nums">
        {status.configured && <SummaryMetrics status={status} />}
      </div>
      {props.onOpenFull !== undefined && (
        <button
          type="button"
          className="cursor-pointer rounded-md border border-line bg-page px-2.5 py-[5px] font-[family-name:inherit] text-[12.5px] leading-[inherit] font-medium text-ink [transition:border-color_0.14s_ease,color_0.14s_ease] hover:border-series-1 hover:text-series-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-series-1"
          data-artifact-open-full="true"
          onClick={props.onOpenFull}
        >
          Full stats in GitOps →
        </button>
      )}
    </div>
  );
}
