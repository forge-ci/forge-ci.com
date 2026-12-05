// The GitOps section: heading, sub-tabs with the GitHub sync pill, and the three panels.
import type { ReactElement } from "react";

import type { GitOpsViewSlug } from "../../dashboard-history";
import { TAB_TO_VIEW, VIEW_TO_TAB } from "../../git-ops/state";
import styles from "../../git-ops.module.css";
import { formatRelativeAge } from "../../time";
import { cn } from "../cn";
import { mountTabs, type TabsController } from "../shell/tabs";

const FRESH_SYNC_S = 90;
const STALE_SYNC_S = 360;
const JOBS_TAB = "gitops-jobs";

/** When the GitHub Actions collector last synced, as the jobs feed reports it. */
export interface SyncTimes {
  readonly now: number;
  readonly observed_at: number | null;
}

export interface GitOpsShell {
  readonly jobsPanel: HTMLElement;
  readonly hostsPanel: HTMLElement;
  readonly historyPanel: HTMLElement;
  readonly tabs: TabsController;
  /** Update the sync pill from a jobs feed. */
  setSync(times: SyncTimes): void;
}

function syncTone(ageS: number): string {
  if (ageS > STALE_SYNC_S) return styles.opsSyncStale;
  return ageS > FRESH_SYNC_S ? styles.opsSyncWarn : styles.opsSyncFresh;
}

/** Age of the last GitHub Actions sync. Empty until the first jobs feed arrives. */
export function SyncPill(props: {
  readonly times: SyncTimes | null;
  readonly hidden: boolean;
}): ReactElement {
  const { times } = props;
  if (times === null) return <span className={styles.opsSyncPill} hidden={props.hidden} />;
  if (times.observed_at === null) {
    return (
      <span
        className={cn(styles.opsSyncPill, styles.opsSyncWarn)}
        title="Waiting for initial GitHub Actions collector snapshot"
        hidden={props.hidden}
      >
        <span>○</span>
        <span>GitHub sync: syncing…</span>
      </span>
    );
  }
  const ageS = Math.max(0, times.now - times.observed_at);
  return (
    <span
      className={cn(styles.opsSyncPill, syncTone(ageS))}
      title="Age of the last GitHub Actions API sync (runs independently of the 5s host metrics stream)"
      hidden={props.hidden}
    >
      <span className={styles.opsSyncDot} aria-hidden="true">
        {ageS > STALE_SYNC_S ? "▲" : "●"}
      </span>
      <span>{`GitHub sync ${formatRelativeAge(ageS)}`}</span>
    </span>
  );
}

export function buildGitOpsShell(
  root: HTMLElement,
  initialView: GitOpsViewSlug,
  onSelectView: (slug: GitOpsViewSlug) => void,
): GitOpsShell {
  const section = document.createElement("section");
  section.className = styles.gitOps;
  const jobsPanel = document.createElement("div");
  jobsPanel.className = styles.opsJobsPanel;
  const hostsPanel = document.createElement("div");
  const historyPanel = document.createElement("div");
  const heading = document.createElement("h2");
  heading.textContent = "GitOps";

  let times: SyncTimes | null = null;
  const tabs = mountTabs(
    [
      { id: JOBS_TAB, label: "Jobs", panel: jobsPanel },
      { id: "gitops-hosts", label: "Fleet policy", panel: hostsPanel },
      { id: "gitops-audit", label: "Audit", panel: historyPanel },
    ],
    document.createElement("div"),
    {
      initialId: VIEW_TO_TAB[initialView] ?? JOBS_TAB,
      ariaLabel: "GitOps views",
      className: styles.opsNav,
      // The pill describes the jobs feed, so it shows on the Jobs tab only.
      trailing: (activeId) => <SyncPill times={times} hidden={activeId !== JOBS_TAB} />,
      onSelect: (id) => {
        onSelectView(TAB_TO_VIEW[id] ?? "jobs");
      },
    },
  );
  section.append(heading, tabs.element, jobsPanel, hostsPanel, historyPanel);
  root.append(section);
  return {
    jobsPanel,
    hostsPanel,
    historyPanel,
    tabs,
    setSync: (next): void => {
      times = next;
      tabs.refresh();
    },
  };
}
