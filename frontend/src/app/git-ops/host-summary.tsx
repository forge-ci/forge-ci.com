import type { ReactElement } from "react";

import { duration } from "../../format";
import type { HostGroupSummaryView, HostLaneView } from "../../git-ops-view";
import styles from "../../git-ops.module.css";
import { cn } from "../cn";

function laneTone(lane: HostLaneView): string {
  if (lane.stale) return "ops-bar-stale";
  return lane.nearCapacity ? "ops-warning" : "ops-slots";
}

export function LaneChip({ lane }: { readonly lane: HostLaneView }): ReactElement {
  const max = Math.max(lane.max, 1);
  return (
    <span className={cn(styles.opsLaneChip, lane.stale && styles.opsStale)} title={lane.tooltip}>
      <span className={styles.opsLanePrimary}>
        <span className={styles.opsLaneName}>{lane.lane}</span>
        <span className={`ops-bar ${laneTone(lane)}`}>
          <progress max={max} value={Math.min(lane.busy, max)} aria-label={lane.ariaLabel} />
        </span>
        <span className={styles.opsLaneSlots}>{lane.slotsLabel}</span>
      </span>
      {(lane.starting > 0 || lane.queued > 0) && (
        <span className={styles.opsLaneTags}>
          {lane.starting > 0 && (
            <span className={`${styles.opsLaneTag} ${styles.opsLaneStarting}`}>
              {`+${String(lane.starting)} starting`}
            </span>
          )}
          {lane.queued > 0 && (
            <span className={`${styles.opsLaneTag} ${styles.opsLaneQueued}`}>
              {`${String(lane.queued)} queued`}
            </span>
          )}
        </span>
      )}
    </span>
  );
}

function HostMeta({ view }: { readonly view: HostGroupSummaryView }): ReactElement {
  if (view.heartbeatAgeS !== null) {
    const stale = view.heartbeatState === "stale";
    return (
      <span className={cn(styles.opsHeartbeat, stale && styles.opsStale)}>
        <span className={styles.opsHeartbeatDot} aria-hidden="true" />
        {`heartbeat ${duration(view.heartbeatAgeS)}${stale ? " (stale)" : ""}`}
      </span>
    );
  }
  if (view.isDell) {
    return (
      <span className={`${styles.opsHeartbeat} ${styles.opsUnavailable}`}>
        Slots — · dispatcher unavailable
      </span>
    );
  }
  return <span className={styles.opsExpandCue}>Expand to view jobs</span>;
}

/** The host header. The whole header is one button (#145). */
export function HostSummary(props: {
  readonly view: HostGroupSummaryView;
  readonly filtered: boolean;
  readonly open: boolean;
  readonly contentId: string;
  readonly onToggle: (open: boolean) => void;
}): ReactElement {
  const { view, open } = props;
  return (
    <button
      type="button"
      className={styles.opsHostSummary}
      data-group-key={`host:${view.host}`}
      aria-controls={props.contentId}
      aria-expanded={open}
      onClick={() => {
        props.onToggle(!open);
      }}
    >
      <span className={styles.opsHostHeaderRow}>
        <span className={styles.opsHostIdentity}>
          <span className={styles.opsHostChevron} aria-hidden="true" />
          <strong className={styles.opsHostName}>{view.host}</strong>
          <span className={styles.opsHostCount}>
            {`${String(view.runningCount)} ${props.filtered ? "shown" : "running"}`}
          </span>
          {view.holdReason !== null && (
            <span
              className={styles.opsHostHold}
              title={`Dispatcher hold active: ${view.holdReason}`}
            >
              {view.holdReason}
            </span>
          )}
        </span>
        <span className={styles.opsHostMeta}>
          <HostMeta view={view} />
        </span>
      </span>
      {view.lanes.length > 0 && (
        <span className={styles.opsLaneStrip}>
          <span
            className={styles.opsLaneStripLabel}
            title="Per-org Signal dispatcher concurrency limits on this host. Lane caps are independent ceilings on a shared host."
          >
            Org lanes
          </span>
          {view.lanes.map((lane) => (
            <LaneChip key={lane.lane} lane={lane} />
          ))}
        </span>
      )}
    </button>
  );
}
