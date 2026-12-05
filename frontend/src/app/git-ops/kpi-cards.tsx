// The row of KPI cards above the Git Ops filters. Each card is a button that
// filters the job list or opens Fleet policy.
import type { ReactElement } from "react";

import type { QuickSlotsInput } from "../../git-ops-view";
import styles from "../../git-ops.module.css";
import type { JobsFeed } from "../../git-ops/schemas";
import { cn } from "../cn";
import { buildKpiSpecs, type KpiCardAction, type KpiCardSpec } from "./kpi-specs";

export interface KpiCardsProps {
  readonly feed: JobsFeed;
  /** The Status filter; the card for that status shows as pressed. */
  readonly activeStatus: string;
  readonly quickSlots: QuickSlotsInput | null;
  readonly onAction: (action: KpiCardAction) => void;
}

function CardValue(props: { readonly spec: KpiCardSpec; readonly syncing: boolean }): ReactElement {
  const { spec } = props;
  if (spec.rows === undefined) return <strong>{props.syncing ? "—" : String(spec.value)}</strong>;
  return (
    <div className={styles.opsStatRows}>
      {spec.rows.map((row) => (
        <div key={row.label} className={styles.opsStatRow}>
          <span className={styles.opsStatRowLabel}>{row.label}</span>
          <strong className={styles.opsStatRowVal}>{row.value}</strong>
        </div>
      ))}
    </div>
  );
}

export function KpiCards(props: KpiCardsProps): ReactElement {
  // Until the collector reports, counts are unknown; slots come from host heartbeats.
  const syncing = props.feed.observed_at === null;
  return (
    <>
      {buildKpiSpecs(props.feed, props.quickSlots).map((spec) => (
        <button
          key={spec.id}
          type="button"
          className={cn(
            "host-card ops-stat",
            styles.opsStatCard,
            spec.tone === "warn" && styles.opsStatWarn,
            spec.tone === "danger" && styles.opsStatDanger,
          )}
          title={spec.tooltip}
          data-kpi-id={spec.id}
          data-kpi-status={spec.activeWhenStatus ?? undefined}
          aria-pressed={
            spec.activeWhenStatus === null
              ? undefined
              : props.activeStatus === spec.activeWhenStatus
          }
          onClick={() => {
            props.onAction(spec.action);
          }}
        >
          <div className={styles.opsStatHead}>
            <span>{spec.label}</span>
            <span className={styles.opsStatCue} aria-hidden="true">
              {spec.cue}
            </span>
          </div>
          <CardValue spec={spec} syncing={syncing} />
          <small>{spec.caption}</small>
        </button>
      ))}
    </>
  );
}
