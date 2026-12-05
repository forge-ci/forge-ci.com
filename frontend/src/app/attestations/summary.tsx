// Top of the Attestations tab: heading, health verdict and the headline cards.
import type { ReactElement } from "react";

import type { SystemHealthVerdict } from "../../attestation-model";
import { cn } from "../cn";
import type { KpiSpec, ViewFilter } from "./summary-model";

export function SummaryHeader(props: {
  readonly reporting: number;
  readonly workers: number;
  /** True while the 24h statistics are being fetched. */
  readonly loading: boolean;
  readonly onRefresh: () => void;
}): ReactElement {
  return (
    <>
      <div>
        <h2 className="attest-title">Attestations</h2>
        <p className="attest-subtitle">
          {props.workers > 0
            ? `Live paired-worker & remote-gate telemetry (${String(props.reporting)}/${String(props.workers)} reporting) paired with authoritative 24h Signal statistics.`
            : "Paired-worker & remote-gate pipeline diagnostics paired with 24h Signal statistics."}
        </p>
      </div>
      <div className="attest-header-actions">
        <button
          type="button"
          className="admin-details-button"
          disabled={props.loading}
          onClick={props.onRefresh}
        >
          Refresh 24h stats
        </button>
      </div>
    </>
  );
}

const VERDICT_ICONS = { nominal: "●", warn: "▲", degraded: "✕" } as const;

export function VerdictBanner({
  verdict,
}: {
  readonly verdict: SystemHealthVerdict;
}): ReactElement {
  return (
    <div className={`attest-verdict attest-verdict-${verdict.level}`} role="status">
      <div className="attest-verdict-head">
        <span className="attest-verdict-icon">{VERDICT_ICONS[verdict.level]}</span>
        <div className="attest-verdict-copy">
          <strong className="attest-verdict-title">{verdict.title}</strong>
          <span className="attest-verdict-summary">{verdict.summary}</span>
        </div>
      </div>
      {verdict.findings.length > 0 && (
        <ul className="attest-verdict-findings">
          {verdict.findings.map((finding) => (
            <li key={finding.text} className={`attest-finding attest-finding-${finding.severity}`}>
              {finding.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function KpiCard(props: {
  readonly spec: KpiSpec;
  readonly view: ViewFilter;
  readonly onToggleView: (view: ViewFilter) => void;
}): ReactElement {
  const { spec } = props;
  const className = cn(
    "host-card ops-stat",
    spec.tone === "danger" && "attest-stat-danger",
    spec.tone === "warn" && "attest-stat-warn",
  );
  const body = (
    <>
      <span className="attest-stat-label">{spec.label}</span>
      <strong className="attest-stat-value">{spec.value}</strong>
      <small className="attest-stat-caption">{spec.caption}</small>
    </>
  );
  const target = spec.filterView;
  if (target === undefined) return <div className={className}>{body}</div>;
  return (
    <button
      type="button"
      className={className}
      aria-pressed={props.view === target}
      onClick={() => {
        props.onToggleView(target);
      }}
    >
      {body}
    </button>
  );
}

/** A card with a view filters the tables to it; pressing it again shows all. */
export function KpiCards(props: {
  readonly specs: readonly KpiSpec[];
  readonly view: ViewFilter;
  readonly onToggleView: (view: ViewFilter) => void;
}): ReactElement {
  return (
    <>
      {props.specs.map((spec) => (
        <KpiCard key={spec.label} spec={spec} view={props.view} onToggleView={props.onToggleView} />
      ))}
    </>
  );
}
