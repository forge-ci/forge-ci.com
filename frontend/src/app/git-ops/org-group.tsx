// One organization in "By org": a one-line summary that opens a job table.
import type { ReactElement } from "react";

import type { OrgGroupView, OrgLaneCapacityView } from "../../git-ops-view";
import styles from "../../git-ops.module.css";
import { cn } from "../cn";
import { FlatJobsTable } from "./jobs-table";

const HEALTH_CLASS = {
  slow: styles.opsHealthSlow,
  waiting: styles.opsHealthWaiting,
  stale: styles.opsHealthStale,
  nominal: styles.opsHealthNominal,
} as const;

function laneTone(lane: OrgLaneCapacityView): string {
  if (lane.stale) return "ops-bar-stale";
  return lane.nearCapacity ? "ops-warning" : "ops-slots";
}

function OrgLanePill({ lane }: { readonly lane: OrgLaneCapacityView }): ReactElement {
  const max = Math.max(lane.max, 1);
  return (
    <span className={cn(styles.opsOrgLanePill, lane.stale && styles.opsStale)} title={lane.tooltip}>
      <span className={styles.opsOrgLaneHost}>{lane.shortHost}</span>
      <span className={`ops-bar ${laneTone(lane)}`}>
        <progress max={max} value={Math.min(lane.busy, max)} aria-label={lane.ariaLabel} />
      </span>
      <span className={styles.opsOrgLaneRatio}>{lane.ratioText}</span>
      {lane.starting > 0 && (
        <span className={`${styles.opsLaneTag} ${styles.opsLaneStarting}`}>
          {`+${String(lane.starting)}`}
        </span>
      )}
      {lane.stale && <span className={`${styles.opsLaneTag} ${styles.opsLaneStale}`}>stale</span>}
      {lane.holdReason !== null && (
        <span className={`${styles.opsLaneTag} ${styles.opsLaneQueued}`}>{lane.holdReason}</span>
      )}
    </span>
  );
}

function CountPills(props: {
  readonly group: OrgGroupView;
  readonly filtered: boolean;
}): ReactElement {
  const { group } = props;
  const idle = group.runningCount === 0 && group.queuedCount === 0;
  return (
    <>
      {group.runningCount > 0 && (
        <span className={styles.opsHostCount}>
          {`${String(group.runningCount)} ${props.filtered ? "shown" : "running"}`}
        </span>
      )}
      {group.queuedCount > 0 && (
        <span className={styles.opsOrgCountQueued}>{`${String(group.queuedCount)} queued`}</span>
      )}
      {idle && group.failedCount > 0 && (
        <span className={styles.opsOrgCountFailed}>{`${String(group.failedCount)} failed`}</span>
      )}
      {idle && group.finishedCount > 0 && (
        <span className={styles.opsHostCount}>{`${String(group.finishedCount)} finished`}</span>
      )}
    </>
  );
}

function Lanes({ group }: { readonly group: OrgGroupView }): ReactElement {
  return (
    <span className={styles.opsOrgLanes}>
      {group.lanes.map((lane) => (
        <OrgLanePill key={`${lane.host}/${lane.lane}`} lane={lane} />
      ))}
      {group.lanes.length === 0 && group.laneFallback === "hosted" && (
        <span className={styles.opsOrgLaneFallback}>GitHub hosted</span>
      )}
      {group.lanes.length === 0 && group.laneFallback === "unavailable" && (
        <span className={styles.opsOrgLaneFallback} title="Signal dispatcher capacity unavailable">
          lanes —
        </span>
      )}
    </span>
  );
}

function Health({ group }: { readonly group: OrgGroupView }): ReactElement | null {
  const health = group.health;
  if (health === null) return null;
  const severe = (health.kind === "slow" || health.kind === "waiting") && health.severe;
  return (
    <span
      className={cn(
        styles.opsOrgHealth,
        severe ? styles.opsHealthSevere : HEALTH_CLASS[health.kind],
      )}
      title={health.kind === "waiting" ? health.tooltip : undefined}
    >
      {health.text}
    </span>
  );
}

function Signals({ group }: { readonly group: OrgGroupView }): ReactElement {
  return (
    <span className={styles.opsOrgSignals}>
      <Health group={group} />
      {group.metricText !== null && <span className={styles.opsOrgMetric}>{group.metricText}</span>}
      {group.etaSummaryText !== null && (
        <span
          className={cn(
            styles.opsRuntimeEta,
            group.etaSummaryText === "past p95" && styles.opsEtaOverdue,
          )}
        >
          {group.etaSummaryText}
        </span>
      )}
    </span>
  );
}

export function OrgGroup(props: {
  readonly group: OrgGroupView;
  readonly filtered: boolean;
  readonly open: boolean;
  readonly completed: ReadonlyMap<string, string>;
  readonly onToggle: (open: boolean) => void;
}): ReactElement {
  const { group } = props;
  return (
    <details
      className={`${styles.opsHostGroup} ${styles.opsOrgGroup}`}
      data-group-key={group.key}
      open={props.open}
      onToggle={(event) => {
        if (event.currentTarget.open !== props.open) props.onToggle(event.currentTarget.open);
      }}
    >
      <summary className={styles.opsOrgSummary} data-group-key={group.key}>
        <span className={styles.opsOrgIdentity}>
          <span className={styles.opsHostChevron} aria-hidden="true" />
          <strong className={styles.opsOrgName}>{group.org}</strong>
          <CountPills group={group} filtered={props.filtered} />
        </span>
        <Lanes group={group} />
        <Signals group={group} />
      </summary>
      <FlatJobsTable rows={group.rows} completed={props.completed} />
    </details>
  );
}
