import type { GitOpsViewSlug } from "../dashboard-history";
import { mountTabs, type TabsController } from "../dashboard-tabs";
import { node } from "../git-ops-dom";
import styles from "../git-ops.module.css";
import { formatRelativeAge } from "../time";
import type { JobsFeed } from "./schemas";
import { TAB_TO_VIEW, VIEW_TO_TAB } from "./state";

const FRESH_SYNC_S = 90;
const STALE_SYNC_S = 360;

export interface GitOpsShell {
  readonly jobsPanel: HTMLElement;
  readonly hostsPanel: HTMLElement;
  readonly historyPanel: HTMLElement;
  readonly freshness: HTMLElement;
  readonly jobsTab: HTMLElement | null;
  readonly subTabs: TabsController | null;
}

export function renderFreshnessPill(el: HTMLElement, data: JobsFeed): void {
  if (data.observed_at === null) {
    el.className = `${styles.opsSyncPill} ${styles.opsSyncWarn}`;
    el.title = "Waiting for initial GitHub Actions collector snapshot";
    el.replaceChildren(node("span", "○"), node("span", "GitHub sync: syncing…"));
    return;
  }
  const ageS = Math.max(0, data.now - data.observed_at);
  const toneClass =
    ageS > STALE_SYNC_S
      ? styles.opsSyncStale
      : ageS > FRESH_SYNC_S
        ? styles.opsSyncWarn
        : styles.opsSyncFresh;
  const dot = node("span", ageS > STALE_SYNC_S ? "▲" : "●");
  dot.className = styles.opsSyncDot;
  dot.setAttribute("aria-hidden", "true");
  el.className = `${styles.opsSyncPill} ${toneClass}`;
  el.title =
    "Age of the last GitHub Actions API sync (runs independently of the 5s host metrics stream)";
  el.replaceChildren(dot, node("span", `GitHub sync ${formatRelativeAge(ageS)}`));
}

export function buildGitOpsShell(
  root: HTMLElement,
  initialView: GitOpsViewSlug,
  onSelectView: (slug: GitOpsViewSlug) => void,
): GitOpsShell {
  const section = node("section");
  section.className = styles.gitOps;
  const jobsPanel = node("div");
  jobsPanel.className = styles.opsJobsPanel;
  const hostsPanel = node("div");
  const historyPanel = node("div");
  const freshness = node("span");
  freshness.className = styles.opsSyncPill;

  let subTabs: TabsController | null = null;
  const initialTabId = VIEW_TO_TAB[initialView] ?? "gitops-jobs";
  const nav = mountTabs(
    [
      { id: "gitops-jobs", label: "Jobs", panel: jobsPanel },
      { id: "gitops-hosts", label: "Fleet policy", panel: hostsPanel },
      { id: "gitops-audit", label: "Audit", panel: historyPanel },
    ],
    node("div"),
    {
      initialId: initialTabId,
      onReady: (ctrl) => {
        subTabs = ctrl;
      },
      onSelect: (id) => {
        freshness.hidden = id !== "gitops-jobs";
        onSelectView(TAB_TO_VIEW[id] ?? "jobs");
      },
    },
  );
  freshness.hidden = initialTabId !== "gitops-jobs";
  nav.classList.add(styles.opsNav);
  nav.querySelector('[role="tablist"]')?.setAttribute("aria-label", "GitOps views");
  const rawJobsTab = nav.querySelector("#tab-gitops-jobs");
  const jobsTab = rawJobsTab instanceof HTMLElement ? rawJobsTab : null;
  nav.append(freshness);
  section.append(node("h2", "GitOps"), nav, jobsPanel, hostsPanel, historyPanel);
  root.append(section);
  return { jobsPanel, hostsPanel, historyPanel, freshness, jobsTab, subTabs };
}
