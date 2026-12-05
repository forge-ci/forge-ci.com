// One organization in "By org": a one-line summary that opens a job table.
import type { ReactElement } from "react";

import type { OrgGroupView, OrgLaneCapacityView } from "../../git-ops-view";
import { cn } from "../cn";
import { BAR, BAR_FILL } from "../ui/dashboard";
import { FlatJobsTable } from "./jobs-table";
import { styles } from "./styles";

const HEALTH_CLASS = {
  slow: styles.healthWarn,
  waiting: styles.healthWarn,
  stale: styles.healthStale,
  nominal: styles.healthNominal,
} as const;

function laneTone(lane: OrgLaneCapacityView): string {
  if (lane.stale) return BAR_FILL.stale;
  return lane.nearCapacity ? BAR_FILL.warning : BAR_FILL.slots;
}

function OrgLanePill({ lane }: { readonly lane: OrgLaneCapacityView }): ReactElement {
  const max = Math.max(lane.max, 1);
  return (
    <span
      className={cn(styles.orgLanePill, lane.stale ? styles.laneStale : styles.laneFresh)}
      title={lane.tooltip}
    >
      <span className={styles.laneName}>{lane.shortHost}</span>
      <span className={`${BAR} ${laneTone(lane)}`}>
        <progress
          className={styles.orgLaneBar}
          max={max}
          value={Math.min(lane.busy, max)}
          aria-label={lane.ariaLabel}
        />
      </span>
      <span className={styles.laneSlots}>{lane.ratioText}</span>
      {lane.starting > 0 && (
        <span className={`${styles.laneTag} ${styles.laneStarting}`}>
          {`+${String(lane.starting)}`}
        </span>
      )}
      {lane.stale && <span className={`${styles.laneTag} ${styles.laneTagStale}`}>stale</span>}
      {lane.holdReason !== null && (
        <span className={`${styles.laneTag} ${styles.laneQueued}`}>{lane.holdReason}</span>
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
        <span className={styles.countRunning}>
          {`${String(group.runningCount)} ${props.filtered ? "shown" : "running"}`}
        </span>
      )}
      {group.queuedCount > 0 && (
        <span className={styles.countQueued}>{`${String(group.queuedCount)} queued`}</span>
      )}
      {idle && group.failedCount > 0 && (
        <span className={styles.countFailed}>{`${String(group.failedCount)} failed`}</span>
      )}
      {idle && group.finishedCount > 0 && (
        <span className={styles.countRunning}>{`${String(group.finishedCount)} finished`}</span>
      )}
    </>
  );
}

function Lanes({ group }: { readonly group: OrgGroupView }): ReactElement {
  return (
    <span className={styles.orgLanes}>
      {group.lanes.map((lane) => (
        <OrgLanePill key={`${lane.host}/${lane.lane}`} lane={lane} />
      ))}
      {group.lanes.length === 0 && group.laneFallback === "hosted" && (
        <span className={styles.orgLaneFallback}>GitHub hosted</span>
      )}
      {group.lanes.length === 0 && group.laneFallback === "unavailable" && (
        <span className={styles.orgLaneFallback} title="Signal dispatcher capacity unavailable">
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
      className={severe ? styles.healthSevere : HEALTH_CLASS[health.kind]}
      title={health.kind === "waiting" ? health.tooltip : undefined}
    >
      {health.text}
    </span>
  );
}

function Signals({ group }: { readonly group: OrgGroupView }): ReactElement {
  return (
    <span className={styles.orgSignals}>
      <Health group={group} />
      {group.metricText !== null && <span className="text-ink-secondary">{group.metricText}</span>}
      {group.etaSummaryText !== null && (
        <span className={group.etaSummaryText === "past p95" ? styles.etaOverdue : styles.eta}>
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
      className={`group/org ${styles.group}`}
      data-ops="org-group"
      data-group-key={group.key}
      open={props.open}
      onToggle={(event) => {
        if (event.currentTarget.open !== props.open) props.onToggle(event.currentTarget.open);
      }}
    >
      <summary className={styles.orgSummary} data-ops="org-summary" data-group-key={group.key}>
        <span className={styles.orgIdentity}>
          <span className={styles.chevron} aria-hidden="true" />
          <strong className={styles.groupName}>{group.org}</strong>
          <CountPills group={group} filtered={props.filtered} />
        </span>
        <Lanes group={group} />
        <Signals group={group} />
      </summary>
      <FlatJobsTable rows={group.rows} completed={props.completed} grouped />
    </details>
  );
}
