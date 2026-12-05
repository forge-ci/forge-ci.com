import type { ReactElement } from "react";

import { duration } from "../../format";
import type { HostGroupSummaryView, HostLaneView } from "../../git-ops-view";
import { cn } from "../cn";
import { BAR, BAR_FILL } from "../ui/dashboard";
import { styles } from "./styles";

function laneTone(lane: HostLaneView): string {
  if (lane.stale) return BAR_FILL.stale;
  return lane.nearCapacity ? BAR_FILL.warning : BAR_FILL.slots;
}

export function LaneChip({ lane }: { readonly lane: HostLaneView }): ReactElement {
  const max = Math.max(lane.max, 1);
  return (
    <span
      className={cn(styles.laneChip, lane.stale ? styles.laneStale : styles.laneFresh)}
      title={lane.tooltip}
      data-ops="lane-chip"
    >
      <span className={styles.laneGroup} data-ops="lane-primary">
        <span className={styles.laneName} data-ops="lane-name">
          {lane.lane}
        </span>
        <span className={`${BAR} ${laneTone(lane)}`}>
          <progress
            className={styles.laneBar}
            max={max}
            value={Math.min(lane.busy, max)}
            aria-label={lane.ariaLabel}
          />
        </span>
        <span className={styles.laneSlots} data-ops="lane-slots">
          {lane.slotsLabel}
        </span>
      </span>
      {(lane.starting > 0 || lane.queued > 0) && (
        <span className={styles.laneGroup}>
          {lane.starting > 0 && (
            <span className={`${styles.laneTag} ${styles.laneStarting}`}>
              {`+${String(lane.starting)} starting`}
            </span>
          )}
          {lane.queued > 0 && (
            <span className={`${styles.laneTag} ${styles.laneQueued}`}>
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
      <span
        className={cn(styles.heartbeat, stale ? "font-semibold text-ink" : "text-ink-secondary")}
        data-ops="heartbeat"
      >
        <span
          className={cn(styles.heartbeatDot, stale ? "bg-warning" : "bg-series-2")}
          aria-hidden="true"
        />
        {`heartbeat ${duration(view.heartbeatAgeS)}${stale ? " (stale)" : ""}`}
      </span>
    );
  }
  if (view.isDell) {
    return (
      <span className={`${styles.heartbeat} text-ink-secondary`} data-ops="heartbeat">
        Slots — · dispatcher unavailable
      </span>
    );
  }
  return <span className={styles.expandCue}>Expand to view jobs</span>;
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
      className={styles.hostSummary}
      data-ops="host-summary"
      data-group-key={`host:${view.host}`}
      aria-controls={props.contentId}
      aria-expanded={open}
      onClick={() => {
        props.onToggle(!open);
      }}
    >
      <span className={styles.hostHeaderRow}>
        <span className={styles.hostIdentity} data-ops="host-identity">
          <span className={styles.chevron} aria-hidden="true" />
          <strong className={styles.groupName}>{view.host}</strong>
          <span className={styles.countRunning}>
            {`${String(view.runningCount)} ${props.filtered ? "shown" : "running"}`}
          </span>
          {view.holdReason !== null && (
            <span className={styles.hostHold} title={`Dispatcher hold active: ${view.holdReason}`}>
              {view.holdReason}
            </span>
          )}
        </span>
        <span className={styles.hostIdentity}>
          <HostMeta view={view} />
        </span>
      </span>
      {view.lanes.length > 0 && (
        <span className={styles.laneStrip}>
          <span
            className={styles.laneStripLabel}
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
