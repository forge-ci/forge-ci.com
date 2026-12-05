// The Git Ops Jobs activity view: everything below the filter bar.
import { useReducer, type ReactElement } from "react";

import type { GroupingMode } from "../../git-ops-view";
import type { JobsFeed } from "../../git-ops/schemas";
import {
  ByOrgSection,
  FinishedList,
  QueueSection,
  RunningByHostSection,
  type SectionProps,
} from "./activity-sections";
import { styles } from "./styles";
import type { ActivityDisclosure } from "./disclosure";

export interface ActivityViewProps {
  readonly feed: JobsFeed | null;
  /** The Status filter: active, queued, running, over_typical, finished or failed. */
  readonly statusFilter: string;
  readonly hasActiveQuery: boolean;
  readonly disclosure: ActivityDisclosure;
  /** Job key to conclusion for rows that just finished and are about to leave. */
  readonly completed: ReadonlyMap<string, string>;
  readonly onSetGroupMode: (mode: GroupingMode) => void;
}

export function ActivityView(props: ActivityViewProps): ReactElement {
  // Open state lives in the disclosure, outside React; a toggle bumps this to re-read it.
  const [, reread] = useReducer((count: number) => count + 1, 0);
  const { feed, statusFilter } = props;
  if (typeof feed?.observed_at !== "number") {
    return (
      <p className={styles.paragraph}>
        Syncing latest snapshot… Waiting for the GitHub Actions collector.
      </p>
    );
  }
  if (feed.jobs.length === 0 && props.hasActiveQuery) {
    return <p className={styles.paragraph}>No jobs match the current filters.</p>;
  }
  const section: SectionProps = {
    jobs: feed.jobs,
    lanes: feed.hosts ?? [],
    nowS: feed.now,
    statusFilter,
    hasActiveQuery: props.hasActiveQuery,
    disclosure: props.disclosure,
    completed: props.completed,
    onSetGroupMode: props.onSetGroupMode,
    onChange: reread,
  };
  if (props.disclosure.groupMode() === "org") return <ByOrgSection {...section} />;
  if (statusFilter === "finished" || statusFilter === "failed")
    return <FinishedList {...section} />;
  const hasQueue = feed.jobs.some((job) => job.state === "queued");
  return (
    <>
      {(statusFilter === "queued" || (statusFilter === "active" && hasQueue)) && (
        <QueueSection {...section} />
      )}
      {statusFilter !== "queued" && <RunningByHostSection {...section} />}
    </>
  );
}
