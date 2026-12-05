// The GitOps section: heading, sub-tabs with the GitHub sync pill, and the three panels.
import type { ReactElement } from "react";

import type { GitOpsViewSlug } from "../../dashboard-history";
import { TAB_TO_VIEW, VIEW_TO_TAB } from "../../git-ops/state";
import { formatRelativeAge } from "../../time";
import { cn } from "../cn";
import { mountTabs, type TabsController } from "../shell/tabs";
import { styles } from "./styles";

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

type SyncTone = "fresh" | "warn" | "stale";
const SYNC_PILL: Readonly<Record<SyncTone, string>> = {
  fresh: "text-ink-secondary",
  warn: "text-ink-secondary",
  stale: "font-semibold text-ink",
};
const SYNC_DOT: Readonly<Record<SyncTone, string>> = {
  fresh: "text-good",
  warn: "text-warning",
  stale: "text-danger",
};

function syncTone(ageS: number): SyncTone {
  if (ageS > STALE_SYNC_S) return "stale";
  return ageS > FRESH_SYNC_S ? "warn" : "fresh";
}

/** Age of the last GitHub Actions sync. Empty until the first jobs feed arrives. */
export function SyncPill(props: {
  readonly times: SyncTimes | null;
  readonly hidden: boolean;
}): ReactElement {
  const { times } = props;
  const box = cn(styles.syncPill, props.hidden ? "hidden" : "inline-flex");
  if (times === null) return <span className={box} data-ops="sync-pill" hidden={props.hidden} />;
  if (times.observed_at === null) {
    return (
      <span
        className={`${box} text-ink-secondary`}
        data-ops="sync-pill"
        title="Waiting for initial GitHub Actions collector snapshot"
        hidden={props.hidden}
      >
        <span>○</span>
        <span>GitHub sync: syncing…</span>
      </span>
    );
  }
  const ageS = Math.max(0, times.now - times.observed_at);
  const tone = syncTone(ageS);
  return (
    <span
      className={`${box} ${SYNC_PILL[tone]}`}
      data-ops="sync-pill"
      data-sync={tone}
      title="Age of the last GitHub Actions API sync (runs independently of the 5s host metrics stream)"
      hidden={props.hidden}
    >
      <span className={`${styles.syncDot} ${SYNC_DOT[tone]}`} aria-hidden="true">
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
  section.className = styles.section;
  section.dataset["ops"] = "git-ops";
  const jobsPanel = document.createElement("div");
  const hostsPanel = document.createElement("div");
  const historyPanel = document.createElement("div");
  const heading = document.createElement("h2");
  heading.className = styles.heading;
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
      className: styles.nav,
      tabClassName: styles.navTab,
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
