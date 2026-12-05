// The row of KPI cards above the Git Ops filters. Each card is a button that
// filters the job list or opens Fleet policy.
import type { ReactElement } from "react";

import type { QuickSlotsInput } from "../../git-ops-view";
import type { JobsFeed } from "../../git-ops/schemas";
import { cn } from "../cn";
import { STAT, STAT_NOTE, STAT_VALUE } from "../ui/dashboard";
import { buildKpiSpecs, type KpiCardAction, type KpiCardSpec } from "./kpi-specs";
import { styles } from "./styles";

export interface KpiCardsProps {
  readonly feed: JobsFeed;
  /** The Status filter; the card for that status shows as pressed. */
  readonly activeStatus: string;
  readonly quickSlots: QuickSlotsInput | null;
  readonly onAction: (action: KpiCardAction) => void;
}

function CardValue(props: { readonly spec: KpiCardSpec; readonly syncing: boolean }): ReactElement {
  const { spec } = props;
  if (spec.rows === undefined)
    return <strong className={STAT_VALUE}>{props.syncing ? "—" : String(spec.value)}</strong>;
  return (
    <div className={styles.statRows}>
      {spec.rows.map((row) => (
        <div key={row.label} className={styles.statRow}>
          <span className={styles.statRowLabel}>{row.label}</span>
          <strong className={styles.statRowValue}>{row.value}</strong>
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
            STAT,
            styles.statCard,
            spec.tone === "warn" && styles.statCardWarn,
            spec.tone === "danger" && styles.statCardDanger,
            spec.tone !== "warn" && spec.tone !== "danger" && styles.statCardPlain,
          )}
          title={spec.tooltip}
          data-ui="stat"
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
          <div className={styles.statHead}>
            <span>{spec.label}</span>
            <span className={styles.statCue} aria-hidden="true">
              {spec.cue}
            </span>
          </div>
          <CardValue spec={spec} syncing={syncing} />
          <small className={`${STAT_NOTE} ${styles.statCaption}`}>{spec.caption}</small>
        </button>
      ))}
    </>
  );
}
