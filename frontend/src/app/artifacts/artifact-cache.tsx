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
    <span className={`status status-${kind}`}>
      <span className="status-icon">{icon}</span>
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
    <div className={cn("artifact-bar", warn && "artifact-bar-warning")}>
      <div className="artifact-bar-head">
        <span className="tile-label">{label}</span>
        <span className="artifact-bar-value">{metrics.valueText}</span>
      </div>
      <div
        className="artifact-bar-track"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Number(fillPct.toFixed(0))}
      >
        <div
          className={cn("artifact-bar-fill", warn && "artifact-bar-warn")}
          style={{ width: `${fillPct.toFixed(1)}%` }}
        />
      </div>
      <div className="tile-detail">{metrics.detailText}</div>
    </div>
  );
}

function Tile(props: {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
}): ReactElement {
  return (
    <div className="tile">
      <div className="tile-label">{props.label}</div>
      <div className="tile-value">{props.value}</div>
      <div className="tile-detail">{props.detail}</div>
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
    <div className="tiles artifact-tiles">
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
    <div className="artifact-bars">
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

function Alerts({ status }: { readonly status: ArtifactCacheStatus }): ReactElement {
  return (
    <>
      {status.error !== null && (
        <p className="artifact-alert artifact-alert-error" role="status">
          {status.error}
        </p>
      )}
      {status.alerts.length > 0 && (
        <ul className="artifact-alerts" aria-label="Active artifact cache SLO alerts">
          {status.alerts.map((alert) => (
            <li
              key={`${alert.code}:${alert.message}`}
              className={cn(
                "artifact-alert",
                alert.severity === "critical" && "artifact-alert-error",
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
      <div className="host-head">
        <h2>Artifact Cache</h2>
        <StatusBadge status={status} />
      </div>
      <p className="chart-desc">{subtitle(status)}</p>
      {status.configured && (
        <>
          <Alerts status={status} />
          <Tiles status={status} />
          <Bars status={status} />
          <details className="artifact-details">
            <summary>Relay telemetry & last janitor sweep</summary>
            <dl className="artifact-kv">
              {telemetryRows(status).map(([label, value]) => (
                <div key={label}>
                  <dt className="tile-label">{label}</dt>
                  <dd>{value}</dd>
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
    <span
      className={cn(
        "artifact-summary-metric",
        props.warn === true && "artifact-summary-metric-warn",
      )}
    >
      <span className="artifact-summary-metric-label">{`${props.label} `}</span>
      <strong className="artifact-summary-metric-value">{props.value}</strong>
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
        <span className="artifact-summary-alert">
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
    <div className="artifact-summary-row">
      <div className="artifact-summary-title">
        <h2>Artifact Cache</h2>
        <StatusBadge status={status} />
      </div>
      <div className="artifact-summary-metrics">
        {status.configured && <SummaryMetrics status={status} />}
      </div>
      {props.onOpenFull !== undefined && (
        <button
          type="button"
          className="artifact-summary-link"
          data-artifact-open-full="true"
          onClick={props.onOpenFull}
        >
          Full stats in GitOps →
        </button>
      )}
    </div>
  );
}
